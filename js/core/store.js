/**
 * 自选与偏好持久化
 *
 * 存储结构：
 * { v:1, items:[{id,name,kind,market,digits,flow,at}], prefs:{theme,sort,lastTab} }
 *
 * 容错：
 *  - 版本不符 → 备份原数据到 stk.watch.v0.bak 后重置
 *  - setItem 抛错（Safari 隐私模式）→ 降级为内存态，UI 提示
 */

import { DEFAULT_WATCH, INDEX_POOL, getSymbol, registerSymbols } from '../data/symbols.js';

const KEY = 'stk.watch.v1';
const BAK = 'stk.watch.v0.bak';
const VERSION = 1;
const MAX_ITEMS = 50;

/**
 * 指数页默认展示的品种
 * 顺序＝新装用户的展示顺序；老用户只按「新增品种」增量补入
 */
const DEFAULT_INDEXES = [
  'usNDX', 'usINX', 'sh000001', 'usDJI', 'hkHSTECH',
  'hf_XAU', 'fx_cnygold', 'hf_OIL', 'usDXY',
  'em_N225', 'em_KS11', 'fx_susdcnh',
];

/**
 * 增量播种标记
 *
 * 自选 / 指数页都存在 localStorage 里，光改 DEFAULT_* 对老用户无效——
 * 他们升级后看到的还是旧清单。这里给个版本号：每次新增内置品种就 +1，
 * 老数据第一次跑到新版本时把新增项补进去、把被替换的品种摘掉，只做一次。
 */
const SEED = 2;
const SEED_ADD = ['hf_XAU', 'fx_cnygold', 'hf_OIL', 'usDXY'];
const SEED_DROP = ['hf_GC'];   // v1.17 起黄金改用「现货 + 人民币账户金」，COMEX 不再默认

/** 候选池里允许出现在指数页的 id（顺序即抽屉里的顺序） */
const POOL_IDS = INDEX_POOL.map(s => s.id);
const POOL_SET = new Set(POOL_IDS);

/** 可选皮肤。classic = 不设 data-skin，走 tokens.css 的原版变量 */
export const SKIN_OPTIONS = [
  { value: 'snowmiku', label: '雪初音' },
  { value: 'manga',    label: '漫画' },
  { value: 'classic',  label: '原版' },
];
const SKIN_VALUES = new Set(SKIN_OPTIONS.map(x => x.value));

const DEFAULT_PREFS = {
  // v1.38 起默认雪初音。她是雪白底，所以明暗也跟着改成浅色（昼版）。
  // 老数据靠 migratePrefs() 做一次性迁移，见下。
  theme: 'light',     // light | dark | auto —— 两套皮肤各有昼/夜版，原版沿用旧语义
  skin: 'snowmiku',   // snowmiku | manga | classic
  sort: 'pctDesc',    // pctDesc | chgDesc | flowDesc | nameAsc
  lastTab: 'board',
};

/**
 * v1.38 皮肤迁移：老数据里根本没有 skin 字段。
 * 这批用户第一次升级时统一给「雪初音·昼」——如果只补 skin 而留着老的
 * theme:'dark'，他们会直接落进雪夜深色版，跟设计时那套雪白冰蓝不是一回事。
 * 已经写过 skin 的用户完全尊重原值，不再动第二次。
 */
function migratePrefs(raw) {
  const p = { ...DEFAULT_PREFS, ...(raw || {}) };
  if (!raw || !('skin' in raw)) {
    p.skin = 'snowmiku';
    p.theme = 'light';
  }
  if (!SKIN_VALUES.has(p.skin)) p.skin = 'snowmiku';
  return p;
}

let state = null;
let persistable = true;
const listeners = new Set();

function blank() {
  return {
    v: VERSION,
    indexIds: DEFAULT_INDEXES.slice(),
    items: DEFAULT_WATCH.map((id, i) => {
      const s = getSymbol(id);
      return { id, name: s.name, kind: s.kind, market: s.market, digits: s.digits, flow: !!s.flow, at: i };
    }),
    nteam: [],            // 「国家队」独立自选清单，默认空，用户自行增删
    prefs: { ...DEFAULT_PREFS },
    seed: SEED,
  };
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  const s = getSymbol(raw.id);
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : s.name,
    kind: s.kind,
    market: s.market,
    digits: Number.isFinite(raw.digits) ? raw.digits : s.digits,
    flow: !!(raw.flow ?? s.flow),
    at: Number.isFinite(raw.at) ? raw.at : 0,
  };
}

/** 启动时调用一次 */
export function initStore() {
  if (state) return state;

  let parsed = null;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  if (parsed && parsed.v !== VERSION) {
    // 旧版本：备份后重置
    try { localStorage.setItem(BAK, JSON.stringify(parsed)); } catch { /* 忽略 */ }
    parsed = null;
  }

  if (parsed && Array.isArray(parsed.items)) {
    const rawItems = parsed.items;
    const items = rawItems.map(normalizeItem).filter(Boolean);
    const seen = new Set();
    const nteam = Array.isArray(parsed.nteam)
      ? parsed.nteam.map(normalizeItem).filter(Boolean)
      : [];
    const nteamSeen = new Set();
    state = {
      v: VERSION,
      indexIds: sanitizeIndexIds(parsed.indexIds),
      items: items.filter(it => (seen.has(it.id) ? false : (seen.add(it.id), true))).slice(0, MAX_ITEMS),
      nteam: nteam.filter(it => (nteamSeen.has(it.id) ? false : (nteamSeen.add(it.id), true))).slice(0, MAX_ITEMS),
      prefs: migratePrefs(parsed.prefs),
      // 必须把播种标记读回来：漏了这一步 seedOnce() 每次启动都会以为「没播过」，
      // 于是被用户删掉的 SEED_ADD 品种每次重进都会复活
      seed: Number.isFinite(parsed.seed) ? parsed.seed : 0,
    };
    // 两种「空」要区别对待：
    //   raw 里有条目但全部失效（品种下线）→ 退回默认，否则用户看到一片空白
    //   raw 本来就是空数组（用户自己删光的）→ 尊重，不再塞回默认清单
    if (!state.items.length && rawItems.length) state.items = blank().items;
  } else {
    state = blank();
  }

  if (parsed) seedOnce();

  registerSymbols(state.items);
  registerSymbols(state.nteam);
  persist();
  return state;
}

/** 老数据升级时补入新内置品种（只跑一次，靠 state.seed 记住） */
function seedOnce() {
  if (state.seed === SEED) return;

  for (const id of SEED_DROP) {
    state.items = state.items.filter(it => it.id !== id);
    state.indexIds = state.indexIds.filter(x => x !== id);
  }

  const have = new Set(state.items.map(it => it.id));
  let at = state.items.length;
  for (const id of SEED_ADD) {
    if (have.has(id) || state.items.length >= MAX_ITEMS) continue;
    const s = getSymbol(id);
    if (!s || !s.id) continue;
    state.items.push({
      id, name: s.name, kind: s.kind, market: s.market,
      digits: s.digits, flow: !!s.flow, at: at++,
    });
    have.add(id);
  }

  const idx = new Set(state.indexIds);
  for (const id of SEED_ADD) if (POOL_SET.has(id)) idx.add(id);
  state.indexIds = sanitizeIndexIds([...idx]);

  state.seed = SEED;
}

/** 过滤掉不再存在的品种；老数据没有这个字段时补默认值 */
function sanitizeIndexIds(raw) {
  if (!Array.isArray(raw)) return DEFAULT_INDEXES.slice();
  const seen = new Set();
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !POOL_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  // 全部被删光会让页面空掉，这种情况下退回默认
  return out.length ? out : DEFAULT_INDEXES.slice();
}

function persist() {
  if (!persistable) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    persistable = false;
    // 不能只悄悄降级：手机无痕/存储受限时用户改了半天，一刷新全没，
    // 至少当场喊一声，让 TA 明白为什么「不保存」
    import('../ui/toast.js').then(m => m.toast('本机无法保存数据（隐私模式或存储受限），改动刷新后会丢失', 4200)).catch(() => {});
  }
}

function emit(type) {
  for (const fn of listeners) {
    try { fn(type, state); } catch (e) { console.error(e); }
  }
}

/** 订阅变更 */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getItems() {
  return state ? state.items.slice() : [];
}

export function getIds() {
  return state ? state.items.map(it => it.id) : [];
}

export function getItem(id) {
  return state ? state.items.find(it => it.id === id) || null : null;
}

export function hasItem(id) {
  return !!getItem(id);
}

export function getPrefs() {
  return state ? { ...state.prefs } : { ...DEFAULT_PREFS };
}

/**
 * 添加自选
 * @returns {{ok:boolean, reason?:string}}
 */
export function addItem(sym) {
  initStore();
  if (!sym || !sym.id) return { ok: false, reason: '无效标的' };
  if (hasItem(sym.id)) return { ok: false, reason: '已在自选' };
  if (state.items.length >= MAX_ITEMS) return { ok: false, reason: `最多 ${MAX_ITEMS} 个自选` };

  const s = getSymbol(sym.id);
  const item = {
    id: sym.id,
    name: sym.name || s.name,
    kind: sym.kind || s.kind,
    market: sym.market || s.market,
    digits: sym.digits ?? s.digits,
    flow: !!(sym.flow ?? s.flow),
    at: Date.now(),
  };
  state.items.push(item);
  registerSymbols([item]);
  persist();
  emit('add');
  return { ok: true };
}

export function removeItem(id) {
  initStore();
  const i = state.items.findIndex(it => it.id === id);
  if (i < 0) return false;
  state.items.splice(i, 1);
  persist();
  emit('remove');
  return true;
}

/**
 * 取出并移除，返回被删条目以便「撤销」。
 * 排序是按字段实时计算的，所以撤销时直接 addItem 回去即可归位。
 * @returns {{item:object, index:number}|null}
 */
export function takeItem(id) {
  initStore();
  const i = state.items.findIndex(it => it.id === id);
  if (i < 0) return null;
  const [item] = state.items.splice(i, 1);
  persist();
  emit('remove');
  return { item, index: i };
}

/**
 * 把默认清单补回来（已存在的跳过，不覆盖用户现有内容）
 * 空自选现在是「用户主动删空」的合法状态，所以得留一条退路
 * @returns {number} 操作后的自选数量
 */
export function restoreDefaultItems() {
  initStore();
  const have = new Set(state.items.map(it => it.id));
  let at = state.items.length;
  for (const it of blank().items) {
    if (have.has(it.id) || state.items.length >= MAX_ITEMS) continue;
    state.items.push({ ...it, at: at++ });
    have.add(it.id);
  }
  registerSymbols(state.items);
  registerSymbols(state.nteam);
  persist();
  emit('add');
  return state.items.length;
}

/** 指数页当前展示的品种 */
export function getIndexIds() {
  initStore();
  return state.indexIds.slice();
}

/** 指数页候选池（顺序固定） */
export function getIndexPool() {
  return POOL_IDS.slice();
}

export function hasIndex(id) {
  initStore();
  return state.indexIds.includes(id);
}

/**
 * 设置指数页展示项（会按候选池顺序重排，保证每次进来顺序一致）
 * @param {string[]} ids
 */
export function setIndexIds(ids) {
  initStore();
  const next = sanitizeIndexIds(ids);
  state.indexIds = next;
  persist();
  emit('indices');
  return next;
}

/** 勾选 / 取消勾选单个品种；至少保留 1 个 */
export function toggleIndex(id) {
  initStore();
  if (!POOL_SET.has(id)) return state.indexIds.slice();

  const has = state.indexIds.includes(id);
  if (has && state.indexIds.length <= 1) return state.indexIds.slice();

  const set = new Set(state.indexIds);
  if (has) set.delete(id);
  else set.add(id);

  // 按候选池顺序归位，而不是追加到末尾
  return setIndexIds(POOL_IDS.filter(x => set.has(x)));
}

export function setPref(key, value) {
  initStore();
  if (!(key in DEFAULT_PREFS)) return;
  state.prefs[key] = value;
  persist();
  emit('prefs');
}

/** 应用到 <html> 的 data-theme */
export function applyTheme() {
  const theme = getPrefs().theme;
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') {
    root.setAttribute('data-theme', theme);
  } else {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    root.setAttribute('data-theme', mq.matches ? 'light' : 'dark');
  }
}

/**
 * 应用到 <html> 的 data-skin。
 * classic = 移除属性，让 tokens.css 的原版变量生效。
 * URL 上的 ?skin= 优先级最高，留作开发时预览实验皮肤用。
 */
export function applySkin() {
  const root = document.documentElement;
  const urlSkin = new URLSearchParams(location.search).get('skin');
  if (urlSkin) {
    // classic 在 URL 上也要真的「不设属性」，跟首屏脚本、设置项保持一致
    if (urlSkin === 'classic') root.removeAttribute('data-skin');
    else root.setAttribute('data-skin', urlSkin);
    return;
  }
  const skin = getPrefs().skin;
  if (skin && skin !== 'classic') root.setAttribute('data-skin', skin);
  else root.removeAttribute('data-skin');
}

/** 是否可持久化（隐私模式下会是 false） */
export function canPersist() {
  return persistable;
}

/* ---------- 「国家队」独立自选清单（与自选完全隔离） ---------- */

export function getNTeam() {
  initStore();
  return state.nteam.slice();
}

export function hasNTeam(id) {
  initStore();
  return state.nteam.some(it => it.id === id);
}

/**
 * 添加到国家队清单
 * @param {object} sym  Symbol 形状
 * @returns {{ok:boolean, reason?:string}}
 */
export function addNTeam(sym) {
  initStore();
  if (!sym || !sym.id) return { ok: false, reason: '无效标的' };
  if (hasNTeam(sym.id)) return { ok: false, reason: '已在国家队' };
  if (state.nteam.length >= MAX_ITEMS) return { ok: false, reason: `最多 ${MAX_ITEMS} 个` };

  const s = getSymbol(sym.id);
  const item = {
    id: sym.id,
    name: sym.name || s.name,
    kind: sym.kind || s.kind,
    market: sym.market || s.market,
    digits: sym.digits ?? s.digits,
    flow: !!(sym.flow ?? s.flow),
    at: Date.now(),
  };
  state.nteam.push(item);
  registerSymbols([item]);
  persist();
  emit('nteam');
  return { ok: true };
}

/** 取出并移除，返回被删条目以便「撤销」 */
export function takeNTeam(id) {
  initStore();
  const i = state.nteam.findIndex(it => it.id === id);
  if (i < 0) return null;
  const [item] = state.nteam.splice(i, 1);
  persist();
  emit('nteam');
  return { item, index: i };
}
