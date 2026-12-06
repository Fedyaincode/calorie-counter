/* Тарелка — личный счётчик калорий на Gemini API.
 * Все данные хранятся только на устройстве: профиль и настройки — в localStorage,
 * блюда с фото — в IndexedDB. */
'use strict';

const MEALS = [
  { id: 'breakfast', name: 'Завтрак' },
  { id: 'lunch', name: 'Обед' },
  { id: 'dinner', name: 'Ужин' },
  { id: 'snack', name: 'Перекус' },
];
const DEFAULT_MODEL = 'gemini-3.8-flash';
const RING_LEN = 2 * Math.PI * 52;

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

/* ===================== Хранилище ===================== */

const Store = {
  get(key, fallback = null) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
};

const DB = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('tarelka', 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore('dishes', { keyPath: 'id' });
        store.createIndex('date', 'date');
      };
      req.onsuccess = () => { this._db = req.result; resolve(this._db); };
      req.onerror = () => reject(req.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('dishes', mode);
      const store = t.objectStore('dishes');
      const result = fn(store);
      t.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
      t.onerror = () => reject(t.error);
    });
  },
  byDate(date) { return this.tx('readonly', s => s.index('date').getAll(date)); },
  all() { return this.tx('readonly', s => s.getAll()); },
  get(id) { return this.tx('readonly', s => s.get(id)); },
  put(dish) { return this.tx('readwrite', s => { s.put(dish); }); },
  del(id) { return this.tx('readwrite', s => { s.delete(id); }); },
};

/* ===================== Утилиты ===================== */

const pad = n => String(n).padStart(2, '0');
const dateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => dateStr(new Date());
const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const shiftDate = (s, days) => { const d = parseDate(s); d.setDate(d.getDate() + days); return dateStr(d); };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const num = v => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) ? n : 0; };
const r0 = n => Math.round(n);
const r1 = n => Math.round(n * 10) / 10;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function autoMeal() {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return 'breakfast';
  if (h >= 11 && h < 16) return 'lunch';
  if (h >= 17 && h < 22) return 'dinner';
  return 'snack';
}

function sumItems(items) {
  return items.reduce((a, it) => ({
    kcal: a.kcal + num(it.kcal), protein: a.protein + num(it.protein),
    fat: a.fat + num(it.fat), carbs: a.carbs + num(it.carbs), grams: a.grams + num(it.grams),
  }), { kcal: 0, protein: 0, fat: 0, carbs: 0, grams: 0 });
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 4500 : 2500);
}

/* ===================== Норма КБЖУ ===================== */

// Формула Миффлина — Сан-Жеора × коэффициент активности, поправка на цель.
function computeTargets(p) {
  if (!p) return { kcal: 2000, protein: 100, fat: 67, carbs: 250 };
  if (p.manual && p.manualTargets?.kcal) return p.manualTargets;
  const bmr = 10 * p.weight + 6.25 * p.height - 5 * p.age + (p.sex === 'male' ? 5 : -161);
  let kcal = bmr * p.activity;
  if (p.goal === 'lose') kcal *= 0.83;
  if (p.goal === 'gain') kcal *= 1.1;
  const proteinPerKg = { lose: 2.0, maintain: 1.6, gain: 1.8 }[p.goal] ?? 1.6;
  const protein = p.weight * proteinPerKg;
  const fat = Math.max(p.weight * 0.9, (kcal * 0.25) / 9);
  const carbs = Math.max(0, (kcal - protein * 4 - fat * 9) / 4);
  return { kcal: r0(kcal / 10) * 10, protein: r0(protein), fat: r0(fat), carbs: r0(carbs) };
}

/* ===================== Изображения ===================== */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Не удалось открыть фото')); };
    img.src = url;
  });
}

function resizeTo(img, max, quality, square = false) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (square) {
    const side = Math.min(w, h);
    canvas.width = canvas.height = max;
    ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, max, max);
  } else {
    const k = Math.min(1, max / Math.max(w, h));
    canvas.width = r0(w * k); canvas.height = r0(h * k);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  }
  return canvas.toDataURL('image/jpeg', quality);
}

/* ===================== Gemini ===================== */

const SYSTEM_PROMPT = `Ты — опытный диетолог-нутрициолог. По фото и/или описанию определи блюдо, разложи его на отдельные составляющие и оцени пищевую ценность каждой.
Правила:
- Названия пиши по-русски, коротко и понятно ("Гречка отварная", "Куриная грудка запечённая").
- Для каждой позиции оцени массу порции в граммах (для напитков — в мл, считая 1 мл = 1 г). На фото ориентируйся на размер тарелки, приборов, рук, упаковки. Если пользователь указал вес или количество — используй его.
- Учитывай скрытые калории: масло при жарке, соусы, заправки, сахар. Если они вероятны и заметны — добавь отдельной позицией.
- Калории и БЖУ указывай для всей порции позиции, а не на 100 г. Опирайся на типичные справочные значения.
- Проверяй согласованность: ккал ≈ 4×белки + 9×жиры + 4×углеводы (±10%).
- Если видна этикетка с пищевой ценностью — используй её данные.
- dish_name — общее короткое название приёма пищи, например "Гречка с курицей и салатом".
- Если еды нет — is_food=false, items пустой.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_food: { type: 'BOOLEAN' },
    dish_name: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          grams: { type: 'NUMBER' },
          kcal: { type: 'NUMBER' },
          protein: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
        },
        required: ['name', 'grams', 'kcal', 'protein', 'fat', 'carbs'],
        propertyOrdering: ['name', 'grams', 'kcal', 'protein', 'fat', 'carbs'],
      },
    },
  },
  required: ['is_food', 'dish_name', 'items'],
  propertyOrdering: ['is_food', 'dish_name', 'items'],
};

function getModel() {
  const s = Store.get('settings', {});
  return (s.model === 'custom' ? s.customModel : s.model) || DEFAULT_MODEL;
}

async function analyzeFood({ photo, text, note }) {
  const { apiKey } = Store.get('settings', {});
  if (!apiKey) throw new Error('Добавьте API-ключ Gemini в настройках');

  const parts = [];
  if (photo) parts.push({ inline_data: { mime_type: 'image/jpeg', data: photo.split(',')[1] } });
  let prompt = photo ? 'Определи еду на фото и посчитай КБЖУ каждой позиции.' : `Посчитай КБЖУ: ${text}`;
  if (photo && text) prompt += `\nОписание от пользователя: ${text}`;
  if (note) prompt += `\nУточнение от пользователя (важно учесть): ${note}`;
  parts.push({ text: prompt });

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA, temperature: 0.2 },
  };

  let res;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(getModel())}:generateContent?key=${encodeURIComponent(apiKey)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    );
  } catch {
    throw new Error('Нет соединения с интернетом');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || '';
    if (res.status === 429) throw new Error('Лимит бесплатного тарифа — попробуйте через минуту');
    if (res.status === 400 && /api key/i.test(msg)) throw new Error('Неверный API-ключ');
    if (res.status === 403) throw new Error('Ключ не имеет доступа к Gemini API');
    if (res.status === 404) throw new Error(`Модель «${getModel()}» не найдена — выберите другую в настройках`);
    throw new Error(`Ошибка Gemini (${res.status})${msg ? ': ' + msg.slice(0, 120) : ''}`);
  }

  const out = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  let parsed;
  try { parsed = JSON.parse(out.replace(/^```json\s*|```$/g, '')); } catch { throw new Error('ИИ вернул непонятный ответ — попробуйте ещё раз'); }
  if (parsed.is_food === false || !parsed.items?.length) throw new Error('На фото не удалось найти еду');

  return {
    name: parsed.dish_name || 'Блюдо',
    items: parsed.items.map(it => ({
      name: it.name, grams: r0(num(it.grams)), kcal: r0(num(it.kcal)),
      protein: r1(num(it.protein)), fat: r1(num(it.fat)), carbs: r1(num(it.carbs)),
    })),
  };
}

async function runAnalysis(dish) {
  dish.status = 'pending'; dish.error = null;
  await DB.put(dish);
  refresh();
  try {
    const result = await analyzeFood({ photo: dish.photo, text: dish.sourceText, note: dish.note });
    const fresh = (await DB.get(dish.id)) || dish;
    Object.assign(fresh, result, { status: 'done', error: null });
    await DB.put(fresh);
    if (currentDish?.id === fresh.id) { currentDish = fresh; renderDishSheet(); }
    toast(`${fresh.name} — ${r0(sumItems(fresh.items).kcal)} ккал`);
  } catch (e) {
    const fresh = (await DB.get(dish.id)) || dish;
    fresh.status = 'error'; fresh.error = e.message;
    if (!fresh.items?.length) fresh.name = fresh.source === 'photo' ? 'Фото еды' : (fresh.sourceText || 'Блюдо').slice(0, 60);
    await DB.put(fresh);
    if (currentDish?.id === fresh.id) { currentDish = fresh; renderDishSheet(); }
    toast(e.message, true);
  }
  refresh();
}

/* ===================== Состояние ===================== */

let viewDate = todayStr();
let followToday = true;
let targetMeal = null;
let textMeal = null;
let currentDish = null;

/* ===================== Добавление еды ===================== */

function ensureKey() {
  if (Store.get('settings', {}).apiKey) return true;
  toast('Сначала добавьте API-ключ Gemini', true);
  openSettings();
  return false;
}

async function addPhoto(file) {
  const meal = targetMeal || autoMeal();
  targetMeal = null;
  if (!file || !ensureKey()) return;
  try {
    const img = await loadImage(file);
    const dish = {
      id: uid(), date: viewDate, meal, createdAt: Date.now(), source: 'photo',
      name: 'Распознаю…', items: [], status: 'pending',
      photo: resizeTo(img, 1024, 0.8),
      thumb: resizeTo(img, 144, 0.75, true),
    };
    runAnalysis(dish);
  } catch (e) {
    toast(e.message, true);
  }
}

async function addText(text, meal) {
  const dish = {
    id: uid(), date: viewDate, meal, createdAt: Date.now(), source: 'text',
    sourceText: text, name: text.slice(0, 60), items: [], status: 'pending',
  };
  runAnalysis(dish);
}

function startAdd(kind, meal = null) {
  targetMeal = meal;
  if (kind === 'camera') { if (ensureKey()) $('#input-camera').click(); }
  else if (kind === 'gallery') { if (ensureKey()) $('#input-gallery').click(); }
  else if (kind === 'text') openTextSheet(meal || autoMeal());
}

/* ===================== Главный экран ===================== */

async function refresh() {
  const dishes = (await DB.byDate(viewDate)).sort((a, b) => a.createdAt - b.createdAt);
  renderHeader();
  renderSummary(dishes);
  renderMeals(dishes);
}

function renderHeader() {
  const today = todayStr();
  const d = parseDate(viewDate);
  let label;
  if (viewDate === today) label = 'Сегодня';
  else if (viewDate === shiftDate(today, -1)) label = 'Вчера';
  else label = d.toLocaleDateString('ru-RU', { weekday: 'long' }).replace(/^./, c => c.toUpperCase());
  $('#date-label').textContent = label;
  $('#date-sub').textContent = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  $('#btn-next-day').disabled = viewDate >= today;
}

function renderSummary(dishes) {
  const t = computeTargets(Store.get('profile'));
  const eaten = sumItems(dishes.flatMap(d => d.items || []));
  const left = t.kcal - eaten.kcal;

  $('#kcal-left').textContent = r0(Math.abs(left));
  $('#kcal-left-label').textContent = left >= 0 ? 'ккал осталось' : 'ккал сверх нормы';
  $('#kcal-eaten').textContent = r0(eaten.kcal);
  $('#kcal-goal').textContent = t.kcal;

  const ring = $('#ring-value');
  const frac = t.kcal ? Math.min(1, eaten.kcal / t.kcal) : 0;
  ring.style.strokeDashoffset = RING_LEN * (1 - frac);
  ring.classList.toggle('over', left < 0);

  for (const [k, key] of [['p', 'protein'], ['f', 'fat'], ['c', 'carbs']]) {
    $(`#${k}-eaten`).textContent = r0(eaten[key]);
    $(`#${k}-goal`).textContent = t[key];
    const bar = $(`#${k}-bar`);
    bar.style.width = `${t[key] ? Math.min(100, (eaten[key] / t[key]) * 100) : 0}%`;
    bar.classList.toggle('over', eaten[key] > t[key] * 1.1);
  }
}

const ICON_TEXT = '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
const ICON_PLUS = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';

function renderMeals(dishes) {
  $('#meals').innerHTML = MEALS.map(m => {
    const list = dishes.filter(d => d.meal === m.id);
    const total = sumItems(list.flatMap(d => d.items || []));
    return `
      <section class="meal card" aria-label="${m.name}">
        <div class="meal-head">
          <h3>${m.name}</h3>
          ${list.length ? `<span class="meal-kcal">${r0(total.kcal)} ккал</span>` : ''}
          <button class="meal-add" data-meal-add="${m.id}" aria-label="Добавить в ${m.name.toLowerCase()}">${ICON_PLUS}</button>
        </div>
        ${list.length ? list.map(dishRow).join('') : '<div class="meal-empty">Пока ничего</div>'}
      </section>`;
  }).join('');
}

function dishRow(d) {
  const s = sumItems(d.items || []);
  const thumb = d.thumb ? `<img class="thumb" src="${d.thumb}" alt="">` : `<div class="thumb">${ICON_TEXT}</div>`;
  let meta, right;
  if (d.status === 'pending') {
    meta = '<div class="shimmer"></div>';
    right = '<div class="spinner"></div>';
  } else if (d.status === 'error' && !d.items?.length) {
    meta = `<div class="dish-meta">${esc(d.error || 'Ошибка')} · нажмите, чтобы повторить</div>`;
    right = '';
  } else {
    const n = d.items.length;
    meta = `<div class="dish-meta">${n} ${plural(n, 'позиция', 'позиции', 'позиций')} · <span class="p">Б ${r0(s.protein)}</span> · <span class="f">Ж ${r0(s.fat)}</span> · <span class="c">У ${r0(s.carbs)}</span></div>`;
    right = `<div class="dish-kcal">${r0(s.kcal)}<small>ккал</small></div>`;
  }
  return `
    <button class="dish ${d.status || ''}" data-dish="${d.id}">
      ${thumb}
      <div class="dish-main"><div class="dish-title">${esc(d.name)}</div>${meta}</div>
      ${right}
    </button>`;
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/* ===================== Шторки ===================== */

function openSheet(dlg) {
  dlg.classList.remove('closing');
  if (!dlg.open) dlg.showModal();
}

function closeSheet(dlg) {
  if (!dlg.open || dlg.classList.contains('closing')) return;
  dlg.classList.add('closing');
  setTimeout(() => {
    dlg.classList.remove('closing');
    dlg.close();
    dlg.dispatchEvent(new Event('sheetclosed'));
  }, 240);
}

$$('dialog.sheet').forEach(dlg => {
  dlg.addEventListener('click', e => {
    if (e.target === dlg && !dlg.dataset.locked) closeSheet(dlg);
    if (e.target.closest('[data-close]')) { e.preventDefault(); closeSheet(dlg); }
  });
  dlg.addEventListener('cancel', e => { e.preventDefault(); if (!dlg.dataset.locked) closeSheet(dlg); });
});

function mealChips(container, selected, onSelect) {
  container.innerHTML = MEALS.map(m =>
    `<button type="button" class="chip" data-meal="${m.id}" aria-pressed="${m.id === selected}">${m.name}</button>`).join('');
  container.onclick = e => {
    const b = e.target.closest('[data-meal]');
    if (!b) return;
    $$('.chip', container).forEach(c => c.setAttribute('aria-pressed', c === b));
    onSelect(b.dataset.meal);
  };
}

/* --- Текст --- */
function openTextSheet(meal) {
  textMeal = meal;
  mealChips($('#text-meal-chips'), meal, m => { textMeal = m; });
  $('#text-input').value = '';
  openSheet($('#sheet-text'));
  setTimeout(() => $('#text-input').focus(), 300);
}

$('#form-text').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#text-input').value.trim();
  if (!text || !ensureKey()) return;
  closeSheet($('#sheet-text'));
  addText(text, textMeal);
});

/* --- Выбор способа для конкретного приёма --- */
let addSheetMeal = null;
function openAddSheet(meal) {
  addSheetMeal = meal;
  $('#add-title').textContent = `Добавить: ${MEALS.find(m => m.id === meal).name.toLowerCase()}`;
  openSheet($('#sheet-add'));
}
$('#sheet-add').addEventListener('click', e => {
  const b = e.target.closest('[data-add]');
  if (!b) return;
  const kind = b.dataset.add;
  const meal = addSheetMeal;
  // Камеру/галерею открываем синхронно в обработчике тапа — иначе iOS заблокирует выбор файла.
  // Шторку закрываем мгновенно: пока открыт модальный диалог, остальная страница inert.
  if (kind === 'text') { closeSheet($('#sheet-add')); setTimeout(() => startAdd('text', meal), 250); }
  else { $('#sheet-add').close(); startAdd(kind, meal); }
});

/* --- Блюдо --- */
let saveTimer;
function saveCurrentDish() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (currentDish) DB.put(currentDish).then(refresh); }, 250);
}

async function openDish(id) {
  currentDish = await DB.get(id);
  if (!currentDish) return;
  $('#dish-note').value = currentDish.note || '';
  renderDishSheet();
  openSheet($('#sheet-dish'));
}

function renderDishSheet() {
  const d = currentDish;
  $('#dish-hero').innerHTML = d.photo ? `<img src="${d.photo}" alt="${esc(d.name)}">` : '';
  $('#dish-name').value = d.status === 'pending' ? 'Распознаю…' : d.name;
  mealChips($('#dish-meal-chips'), d.meal, m => { d.meal = m; saveCurrentDish(); });
  renderDishTotals();
  const pending = d.status === 'pending';
  $('#btn-recalc').disabled = pending;
  $('#btn-recalc').innerHTML = pending ? '<div class="spinner"></div> Считаю…' : 'Пересчитать';
  $('#dish-items').innerHTML = (d.items || []).map((it, i) => `
    <div class="item" data-i="${i}">
      <div class="item-top">
        <input data-f="name" value="${esc(it.name)}" aria-label="Название позиции">
        <button class="item-del" data-del="${i}" aria-label="Удалить позицию">
          <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>
      <div class="item-nums">
        <label>г<input data-f="grams" type="number" inputmode="decimal" value="${it.grams}"></label>
        <label>ккал<input data-f="kcal" type="number" inputmode="decimal" value="${it.kcal}"></label>
        <label>Б<input data-f="protein" type="number" inputmode="decimal" value="${it.protein}"></label>
        <label>Ж<input data-f="fat" type="number" inputmode="decimal" value="${it.fat}"></label>
        <label>У<input data-f="carbs" type="number" inputmode="decimal" value="${it.carbs}"></label>
      </div>
    </div>`).join('') || (pending ? '<div class="hint">Gemini анализирует…</div>' : (d.error ? `<div class="hint">${esc(d.error)}</div>` : ''));
}

function renderDishTotals() {
  const s = sumItems(currentDish.items || []);
  $('#dish-totals').innerHTML = `
    <div><b>${r0(s.kcal)}</b><span>ккал</span></div>
    <div class="t-p"><b>${r0(s.protein)}</b><span>белки</span></div>
    <div class="t-f"><b>${r0(s.fat)}</b><span>жиры</span></div>
    <div class="t-c"><b>${r0(s.carbs)}</b><span>углеводы</span></div>`;
}

$('#dish-name').addEventListener('input', e => {
  if (currentDish.status === 'pending') return;
  currentDish.name = e.target.value; saveCurrentDish();
});

$('#dish-items').addEventListener('input', e => {
  const input = e.target.closest('[data-f]');
  if (!input) return;
  const i = +input.closest('.item').dataset.i;
  const it = currentDish.items[i];
  const f = input.dataset.f;
  if (f === 'name') { it.name = input.value; }
  else if (f === 'grams') {
    // При смене веса пропорционально пересчитываем ккал и БЖУ позиции.
    const old = num(it.grams), next = num(input.value);
    if (old > 0 && next > 0) {
      const k = next / old;
      it.kcal = r0(it.kcal * k); it.protein = r1(it.protein * k); it.fat = r1(it.fat * k); it.carbs = r1(it.carbs * k);
      const row = input.closest('.item');
      for (const key of ['kcal', 'protein', 'fat', 'carbs']) $(`[data-f="${key}"]`, row).value = it[key];
    }
    it.grams = next;
  } else { it[f] = num(input.value); }
  renderDishTotals();
  saveCurrentDish();
});

$('#dish-items').addEventListener('click', e => {
  const b = e.target.closest('[data-del]');
  if (!b) return;
  currentDish.items.splice(+b.dataset.del, 1);
  renderDishSheet(); saveCurrentDish();
});

$('#btn-add-item').addEventListener('click', () => {
  currentDish.items = currentDish.items || [];
  currentDish.items.push({ name: 'Новая позиция', grams: 100, kcal: 0, protein: 0, fat: 0, carbs: 0 });
  if (currentDish.status !== 'pending') currentDish.status = 'done';
  renderDishSheet(); saveCurrentDish();
  const last = $$('#dish-items .item').pop();
  last?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('input[data-f="name"]', last)?.select();
});

$('#btn-recalc').addEventListener('click', async () => {
  if (!ensureKey()) return;
  clearTimeout(saveTimer);
  currentDish.note = $('#dish-note').value.trim();
  if (!currentDish.photo && !currentDish.sourceText) {
    // Блюдо без исходника (например, заведено вручную) — используем название и состав как описание.
    currentDish.sourceText = [currentDish.name, ...(currentDish.items || []).map(i => `${i.name} ${i.grams} г`)].join(', ');
  }
  runAnalysis(currentDish);
  renderDishSheet();
});

$('#dish-note').addEventListener('input', e => { currentDish.note = e.target.value; saveCurrentDish(); });

$('#btn-delete-dish').addEventListener('click', async () => {
  if (!confirm('Удалить это блюдо?')) return;
  clearTimeout(saveTimer);
  await DB.del(currentDish.id);
  currentDish = null;
  closeSheet($('#sheet-dish'));
  refresh();
});

$('#sheet-dish').addEventListener('sheetclosed', () => {
  if (currentDish) { clearTimeout(saveTimer); DB.put(currentDish).then(refresh); }
  currentDish = null;
});

/* --- Настройки --- */
const form = $('#form-settings');

function readProfileForm() {
  const fd = new FormData(form);
  return {
    sex: fd.get('sex'), age: num(fd.get('age')), height: num(fd.get('height')), weight: num(fd.get('weight')),
    activity: num(fd.get('activity')), goal: fd.get('goal'),
    manual: $('#manual-toggle').checked,
    manualTargets: { kcal: num(fd.get('mKcal')), protein: num(fd.get('mP')), fat: num(fd.get('mF')), carbs: num(fd.get('mC')) },
  };
}

function updateTargetsPreview() {
  const p = readProfileForm();
  const valid = p.age && p.height && p.weight;
  const t = valid ? computeTargets({ ...p, manual: false }) : null;
  $('#targets-preview').innerHTML = t ? `
    <div><b>${t.kcal}</b><span>ккал в день</span></div>
    <div class="t-p"><b>${t.protein}</b><span>белки, г</span></div>
    <div class="t-f"><b>${t.fat}</b><span>жиры, г</span></div>
    <div class="t-c"><b>${t.carbs}</b><span>углев., г</span></div>` :
    '<div style="grid-column:1/-1"><span>Заполните возраст, рост и вес — здесь появится ваша норма</span></div>';
  $('#targets-preview').style.opacity = p.manual ? .45 : 1;
  return t;
}

function openSettings() {
  const p = Store.get('profile');
  const s = Store.get('settings', {});
  const onboarding = !p;
  const dlg = $('#sheet-settings');
  dlg.dataset.locked = onboarding ? '1' : '';
  if (!onboarding) delete dlg.dataset.locked;
  $('#settings-title').textContent = onboarding ? 'Добро пожаловать' : 'Настройки';
  $('#onboarding-hint').hidden = !onboarding;
  $('#btn-settings-cancel').hidden = onboarding;
  $('#data-label').hidden = $('#data-actions').hidden = onboarding;

  if (p) {
    form.sex.value = p.sex; form.age.value = p.age; form.height.value = p.height; form.weight.value = p.weight;
    form.activity.value = String(p.activity); form.goal.value = p.goal;
    $('#manual-toggle').checked = !!p.manual;
    const mt = p.manual ? p.manualTargets : computeTargets({ ...p, manual: false });
    form.mKcal.value = mt.kcal; form.mP.value = mt.protein; form.mF.value = mt.fat; form.mC.value = mt.carbs;
  }
  form.apiKey.value = s.apiKey || '';
  form.model.value = s.model || DEFAULT_MODEL;
  form.customModel.value = s.customModel || '';
  $('#custom-model-field').hidden = form.model.value !== 'custom';
  $('#manual-fields').hidden = !$('#manual-toggle').checked;
  updateTargetsPreview();
  openSheet(dlg);
}

form.addEventListener('input', e => {
  if (e.target.name === 'model') $('#custom-model-field').hidden = e.target.value !== 'custom';
  if (e.target.id === 'manual-toggle') {
    $('#manual-fields').hidden = !e.target.checked;
    if (e.target.checked && !num(form.mKcal.value)) {
      const t = updateTargetsPreview();
      if (t) { form.mKcal.value = t.kcal; form.mP.value = t.protein; form.mF.value = t.fat; form.mC.value = t.carbs; }
    }
  }
  updateTargetsPreview();
});

form.addEventListener('submit', e => {
  e.preventDefault();
  const p = readProfileForm();
  if (!p.age || !p.height || !p.weight) { toast('Заполните возраст, рост и вес', true); return; }
  if (p.manual && !p.manualTargets.kcal) { toast('Укажите калории для ручной нормы', true); return; }
  Store.set('profile', p);
  Store.set('settings', { apiKey: form.apiKey.value.trim(), model: form.model.value, customModel: form.customModel.value.trim() });
  const dlg = $('#sheet-settings');
  delete dlg.dataset.locked;
  closeSheet(dlg);
  refresh();
  toast(form.apiKey.value.trim() ? 'Сохранено' : 'Сохранено. Не забудьте добавить API-ключ');
});

/* --- Экспорт / импорт --- */
$('#btn-export').addEventListener('click', async () => {
  const dishes = (await DB.all()).map(({ photo, ...rest }) => rest); // полноразмерные фото не экспортируем
  const blob = new Blob([JSON.stringify({ app: 'tarelka', version: 1, exportedAt: new Date().toISOString(), profile: Store.get('profile'), dishes }, null, 1)], { type: 'application/json' });
  const file = new File([blob], `tarelka-${todayStr()}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Резервная копия' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: file.name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

$('#btn-import').addEventListener('click', () => $('#input-import').click());
$('#input-import').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'tarelka' || !Array.isArray(data.dishes)) throw new Error();
    for (const d of data.dishes) await DB.put(d);
    if (data.profile) Store.set('profile', data.profile);
    toast(`Импортировано блюд: ${data.dishes.length}`);
    closeSheet($('#sheet-settings'));
    refresh();
  } catch { toast('Файл не похож на резервную копию', true); }
});

/* ===================== События главного экрана ===================== */

$('#btn-camera').addEventListener('click', () => startAdd('camera'));
$('#btn-gallery').addEventListener('click', () => startAdd('gallery'));
$('#btn-text').addEventListener('click', () => startAdd('text'));
$('#btn-settings').addEventListener('click', openSettings);

for (const id of ['#input-camera', '#input-gallery']) {
  $(id).addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; addPhoto(f); });
}

$('#meals').addEventListener('click', e => {
  const add = e.target.closest('[data-meal-add]');
  if (add) return openAddSheet(add.dataset.mealAdd);
  const row = e.target.closest('[data-dish]');
  if (row) openDish(row.dataset.dish);
});

$('#btn-prev-day').addEventListener('click', () => { viewDate = shiftDate(viewDate, -1); followToday = false; refresh(); });
$('#btn-next-day').addEventListener('click', () => {
  if (viewDate >= todayStr()) return;
  viewDate = shiftDate(viewDate, 1); followToday = viewDate === todayStr(); refresh();
});
$('#btn-today').addEventListener('click', () => { viewDate = todayStr(); followToday = true; refresh(); });

// Свайп влево/вправо по экрану — смена дня.
let touchX = null, touchY = null;
$('.page').addEventListener('touchstart', e => { touchX = e.touches[0].clientX; touchY = e.touches[0].clientY; }, { passive: true });
$('.page').addEventListener('touchend', e => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX, dy = e.changedTouches[0].clientY - touchY;
  touchX = null;
  if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
  if (dx > 0) $('#btn-prev-day').click(); else $('#btn-next-day').click();
}, { passive: true });

// После полуночи или возврата в приложение — снова показываем «сегодня».
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && followToday && viewDate !== todayStr()) { viewDate = todayStr(); refresh(); }
});

/* ===================== Старт ===================== */

(async function init() {
  // Анализы, прерванные закрытием приложения, помечаем как ошибку — их можно пересчитать.
  const all = await DB.all();
  for (const d of all) {
    if (d.status === 'pending') {
      d.status = 'error'; d.error = 'Анализ прервался';
      if (!d.items?.length) d.name = d.source === 'photo' ? 'Фото еды' : (d.sourceText || 'Блюдо').slice(0, 60);
      await DB.put(d);
    }
  }
  await refresh();
  if (!Store.get('profile')) openSettings();
  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
