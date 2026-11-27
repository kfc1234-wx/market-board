/**
 * 纳指100 场内外页
 *
 * 一页回答两个问题：
 *   1. 场内买，贵不贵？—— 13 只 ETF/LOF 的价格、净值、溢价率
 *   2. 场外买，还买不买得到？—— 60 个份额的申购状态与单日上限
 *
 * 这两件事必须放在同一页：QDII 溢价之所以能长期挂着，往往就是因为场外
 * 申购被限额/暂停，套利资金进不来。拆成两页看，只会看到「溢价很高」和
 * 「限额很低」两个孤立事实，拼不出因果。
 *
 * 交互取舍：
 *  - 场内行点进详情页（复用已有 K 线/分时），不在这里重复画图
 *  - 场外行点按复制代码，方便粘到券商/基金 App；行内「↔ 159513」可跳到对应场内
 *  - 场外列表默认按「能不能买 → 额度大小 → 系列」排序，而不是按名称，
 *    因为打开这页的人第一眼要找的是「还有哪个能买」
 */

import { h, clear } from '../util/dom.js';
import { fmtPct, fmtPrice, fmtBig, shortDate, dirClass } from '../util/format.js';
import { invalidate } from '../data/quotes.js';
import { marketState, shortTime, quoteAgeMinutes, wallClock } from '../market/session.js';
import { toast } from './toast.js';
import {
  NDX_ETFS, NDX_OTC_ALL, NDX_OTC_SERIES, NDX_ALL_CODES,
  NDX_TE, NDX_TE_DATE,
  tableStatus,
  getNdxQuotes, getFundInfos,
} from '../data/ndx.js';

/**
 * 场内有报价时 5 秒一轮（和自选看板一致）；行情停了才退回 5 分钟兜底。
 *
 * 原来写的是 15 秒，用户反馈「溢价不实时更新」——盘口一秒能跳好几下，
 * 15 秒的刷新在肉眼上就是「盯着看不动」。13 个代码合并成一次请求，
 * 5 秒一轮和看板同频，不会额外打接口。
 */
const QUOTE_MS = 5 * 1000;
const CLOSED_MS = 5 * 60 * 1000;
/** 最新报价在这么久以内，就当作还在交易（覆盖集合竞价、尾盘延时成交） */
const LIVE_MIN = 12;
/**
 * 集合竞价窗口（北京时间）：09:15–09:30、14:57–15:05。
 * marketState 只认连续竞价时段，这两段会被判成「已收盘」，
 * 但那会儿撮合价已经在跳，溢价也该跟着动。
 */
const AUCTION = [[555, 570], [897, 905]];

/** 场外限额是日频数据，半小时查一次足够 */
const INFO_MS = 30 * 60 * 1000;

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'buy', label: '可申购' },
  { key: 'halt', label: '暂停' },
  { key: 'closed', label: '封闭' },
  { key: 'undisclosed', label: '未披露' },
  { key: 'cny', label: '人民币' },
  { key: 'usd', label: '美元' },
];

const ET_SORTS = [
  { key: 'premium', label: '溢价' },
  { key: 'amount', label: '成交额' },
  { key: 'pct', label: '涨跌幅' },
  { key: 'trk', label: '误差' },
];

/** 跟踪误差的三个观察窗口，对应 21 / 63 / 250 个交易日（见 scripts/gen-ndx-te.py） */
const TE_SPANS = [
  { key: 'm', label: '1月' },
  { key: 'q', label: '1季' },
  { key: 'y', label: '1年' },
];

/** 取某只基金在指定窗口的年化跟踪误差；没数据返回 null，别返回 0 */
function teOf(code, span) {
  const row = NDX_TE[code];
  const v = row ? row[span] : null;
  return Number.isFinite(v) ? v : null;
}

const SERIES_BY_KEY = Object.fromEntries(NDX_OTC_SERIES.map(s => [s.key, s]));

const isBuy = s => !!s && (s.includes('限大额') || s.includes('开放申购'));

const isHalt = s => !!s && s.includes('暂停');
const isClosed = s => !!s && s.includes('封闭');

/** 额度：小于 1 保留两位（美元份额常见 0.01），上千加千分位 */
function money(v) {
  if (!Number.isFinite(v)) return '--';
  if (v < 1) return v.toFixed(2);
  if (v < 1000) return String(Math.round(v));
  return v.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}

const clock = ts => {
  const d = new Date(ts || Date.now());
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * 有效日累计上限。
 *
 * 接口把「未披露」写成 0，所以 0 既不是「零额度」也不是「不限」，
 * 只能老实说「未披露」。这里收口成一个函数，将来接第二个数据源时
 * 只改这一处，不用把判断散到排序和统计里。
 */
function effLimit(info) {
  const api = info && Number.isFinite(info.maxsg) ? info.maxsg : null;
  return { max: api };
}

const USD_TO_CNY = 7.2;
const capCny = (max, ccy) => (ccy === 'USD' ? max * USD_TO_CNY : max);

function isUnlimited(info) {
  if (!info) return false;
  const s = info.sgzt || '';
  if (!isBuy(s) || isClosed(s) || isHalt(s) || s.includes('场内')) return false;
  const e = effLimit(info);
  if (e.max != null && e.max >= 1e8) return true;
  return !s.includes('限大额') && (e.max == null || e.max <= 0);
}

function limitText(info, ccy) {
  if (!info) return '—';
  const s = info.sgzt || '';
  if (isClosed(s) || isHalt(s)) return '不可买';
  if (s.includes('场内')) return '场内交易';

  const e = effLimit(info);
  if (e.max != null && e.max > 0) {
    if (e.max >= 1e8) return '不限';
    const unit = (e.ccy || ccy) === 'USD' ? '美元' : '元';
    return `${money(e.max)}${unit}/日`;
  }
  // 0 / null：接口没给金额。开放申购且不是「限大额」才算真的不限。
  if (isBuy(s) && !s.includes('限大额')) return '不限';
  return '额度未披露';
}

/**
 * 是否属于「可买、但接口没给金额」的那一类。
 *
 * 判断依据直接用 limitText 的结果，而不是拿 maxsg 再推一遍：
 * 「不限」在接口里同样可能写成 0 或 1e8，两套口径各写一遍迟早会分叉，
 * 变成 chip 上有数、表里却找不到对应行。
 */
const isUndisclosed = (info, ccy) => limitText(info, ccy) === '额度未披露';

function statusKind(info) {
  if (!info) return 'pending';
  const s = info.sgzt || '';
  if (isBuy(s)) return 'buy';
  if (isClosed(s)) return 'closed';
  if (isHalt(s)) return 'halt';
  return 'other';
}

function median(arr) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* 继续走 execCommand 兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export class Ndx {
  constructor({ bodyEl, statusEl, refreshBtn, onOpen }) {
    this.bodyEl = bodyEl;
    this.statusEl = statusEl;
    this.refreshBtn = refreshBtn;
    this.onOpen = onOpen;

    /** @type {Array<any>} 场内报价，按元数据顺序 */
    this.etfRows = NDX_ETFS.map(m => ({ ...m, ok: false }));
    /** @type {Map<string, any>} 基金信息（场内 + 场外） */
    this.info = new Map();
    this.filter = 'all';
    this.etfSort = 'premium';
    this.teSpan = 'y';

    this.active = false;
    this.timer = 0;
    this.heroTimer = 0;
    this.metaTimer = 0;
    this.loadingQ = false;
    this.loadingI = false;
    this.infoError = false;
    /** 追加在状态栏末尾的提示，由 paintStatus 统一渲染，避免被并发刷新覆盖 */
    this.statusNote = '';
    this.atQ = 0;
    this.atI = 0;

    /** @type {Map<string, any>} 代码 → 场内行的可变节点 */
    this.etfNodes = new Map();
    /** 上一轮的价格 / 溢价，用来判断「这一轮到底变没变」，变了才闪一下 */
    this.prevTick = new Map();
    /** 上一轮的中位溢价，同上 */
    this.prevMedian = null;
    /** @type {Map<string, any>} 代码 → 场外行的可变节点 */
    this.otcNodes = new Map();

    this.onVisible = () => {
      if (!this.active || document.hidden) return;
      if (Date.now() - this.atQ > 30_000) this.loadQuotes();
      if (Date.now() - this.atI > INFO_MS) this.loadInfos();
    };
    document.addEventListener('visibilitychange', this.onVisible);

    this.build();
  }

  /* ==================== 骨架 ==================== */

  build() {
    if (!this.bodyEl) return;
    clear(this.bodyEl);
    this.teBtns = [];

    this.bodyEl.appendChild(this.buildHero());
    this.bodyEl.appendChild(this.buildEtfCard());
    this.bodyEl.appendChild(this.buildOtcCard());
    this.bodyEl.appendChild(this.buildNote());

    if (this.refreshBtn) {
      this.refreshBtn.onclick = () => this.refreshNow();
    }

    this.paintOtc();
    this.paintEtf();
    this.paintHero();
  }

  buildHero() {
    this.heroEtfCount = h('span', { text: `${NDX_ETFS.length} 只场内` });
    this.heroOtcCount = h('span', { text: `${NDX_OTC_ALL.length} 个场外` });

    this.heroMedian = h('strong.nx-hero__median', { text: '--' });
    this.heroMedianSub = h('span.nx-hero__sub', { text: '等待场内报价' });
    this.heroBuy = h('strong.nx-hero__buy-v', { text: '--' });
    this.heroBuySub = h('span.nx-hero__sub', { text: '场外申购状态查询中' });

    this.segBuy = h('i.nx-split__seg.nx-split__seg--buy');
    this.segHalt = h('i.nx-split__seg.nx-split__seg--halt');
    this.segClosed = h('i.nx-split__seg.nx-split__seg--closed');

    this.lgBuy = h('span.nx-legend__item.nx-legend__item--buy', { text: '可申购 --' });
    this.lgHalt = h('span.nx-legend__item.nx-legend__item--halt', { text: '暂停 --' });
    this.lgClosed = h('span.nx-legend__item.nx-legend__item--closed', { text: '封闭 --' });
    this.lgPending = h('span.nx-legend__item.nx-legend__item--pending', { text: '' });

    this.heroRead = h('p.nx-hero__read', { text: '正在取场内报价与场外限额…' });

    return h('section.nx-hero', {}, [
      h('div.nx-hero__eyebrow', {}, [
        h('span', { text: 'NASDAQ-100 · 场内外全景' }),
        h('span.nx-hero__counts', {}, [this.heroEtfCount, h('i', { text: '·' }), this.heroOtcCount]),
      ]),
      h('div.nx-hero__main', {}, [
        h('div.nx-hero__big', {}, [
          h('span.nx-hero__k', { text: '场内中位溢价' }),
          this.heroMedian,
          this.heroMedianSub,
        ]),
        h('div.nx-hero__side', {}, [
          h('span.nx-hero__k', { text: '场外还能买' }),
          this.heroBuy,
          this.heroBuySub,
        ]),
      ]),
      h('div.nx-split', {}, [this.segBuy, this.segHalt, this.segClosed]),
      h('div.nx-legend', {}, [this.lgBuy, this.lgHalt, this.lgClosed, this.lgPending]),
      this.heroRead,
      h('p.nx-hero__warn', { text: '溢价不是收益：高溢价买入后，即使指数不跌，溢价回落也会直接吃掉本金。' }),
    ]);
  }

  buildEtfCard() {
    this.etfSub = h('span.nx-card__sub', { text: `${NDX_ETFS.length} 只 · 净值口径` });
    this.etfList = h('div.nx-etf-list');

    this.etfSortBtns = new Map();
    const sorts = h('div.nx-sorts', { role: 'group', 'aria-label': '场内排序' },
      ET_SORTS.map(s => {
        const btn = h('button' + (s.key === this.etfSort ? '.is-on' : ''), {
          type: 'button',
          text: s.label,
          'aria-pressed': s.key === this.etfSort ? 'true' : 'false',
          onclick: () => this.setEtfSort(s.key),
        });
        this.etfSortBtns.set(s.key, btn);
        return btn;
      }));

    this.etfCard = h('section.nx-card', {}, [
      h('header.nx-card__head', {}, [
        h('div.nx-card__titlewrap', {}, [
          h('h2.nx-card__title', { text: '场内溢价' }),
          this.etfSub,
        ]),
        sorts,
      ]),
      this.buildTeSwitcher(),
      h('div.nx-etfhead', {}, [
        h('span', { text: '名称 / 代码' }),
        h('span', { text: '现价' }),
        h('span', { text: '溢价 / 净值 / 误差' }),
      ]),
      this.etfList,
      h('p.nx-card__foot', {}, [
        h('span', {
          text: '溢价率 = 场内价 ÷ 基金最新单位净值 − 1。QDII 净值 T+1 披露，'
            + '隔夜大涨大跌时会与交易所实时 IOPV 有偏差。「误差」为年化跟踪误差，'
            + '可切近 1 月 / 近 1 季 / 近 1 年，越低越贴近指数。',
        }),
        h('button.nx-jump', {
          type: 'button',
          text: '场外限额 ↓',
          onclick: () => this.jumpTo(this.otcCard),
        }),
      ]),
    ]);
    return this.etfCard;
  }

  buildOtcCard() {
    this.otcSub = h('span.nx-card__sub', { text: `${NDX_OTC_ALL.length} 个份额 · 查询中` });
    this.otcList = h('div.nx-otc-list');
    this.otcSum = h('div.nx-otc-sum');

    this.chipEls = new Map();
    const chips = h('div.nx-chips', { role: 'group', 'aria-label': '场外筛选' },
      FILTERS.flatMap(f => {
        const btn = h('button.nx-chip' + (f.key === this.filter ? '.is-on' : ''), {
          type: 'button',
          text: f.label,
          dataset: { f: f.key },
          'aria-pressed': f.key === this.filter ? 'true' : 'false',
          onclick: () => this.setFilter(f.key),
        });
        this.chipEls.set(f.key, btn);
        // 两行排布，不靠 flex 自动折行：
        // 五个状态 chip 在 320 屏只差十几像素就要折行，一旦折了，
        // 折下来的那个会和「币种」标签挤在一起，看着像漏排。
        // 「未披露」是可申购的子集，单独放到第二行、挂「额度」标签，
        // 免得和第一行的四个状态被读成并列关系。
        if (f.key === 'undisclosed') {
          return [h('i.nx-chips__break'), h('span.nx-chips__label', { text: '额度' }), btn];
        }
        if (f.key === 'cny') {
          return [h('span.nx-chips__label.nx-chips__label--sep', { text: '币种' }), btn];
        }
        return [btn];
      }));

    this.otcCard = h('section.nx-card', {}, [
      h('header.nx-card__head', {}, [
        h('div.nx-card__titlewrap', {}, [
          h('h2.nx-card__title', { text: '场外 QDII 限额' }),
          this.otcSub,
        ]),
        h('button.nx-jump.nx-jump--up', {
          type: 'button',
          text: '↑ 场内',
          'aria-label': '回到场内溢价',
          onclick: () => this.jumpTo(this.etfCard),
        }),
      ]),
      this.buildTeSwitcher(),
      chips,
      this.otcSum,
      this.otcList,
      h('p.nx-card__foot', {
        text: '点按一行复制基金代码。限额为天天基金「单日累计购买上限」，'
          + '直销 / 银行 / 券商的额度可能不同，下单前以各渠道的下单页为准。'
          + '接口没给金额的份额标「未披露」，可点上方「未披露」筛选单看。'
          + '「误差」为年化跟踪误差，可切近 1 月 / 近 1 季 / 近 1 年。',
      }),
    ]);
    return this.otcCard;
  }

  buildNote() {
    this.diagEl = h('p.nx-note__diag', { hidden: true });
    this.noteEl = h('details.nx-note', {}, [
      h('summary', { text: '口径、名单与数据来源' }),
      this.diagEl,
      h('p', {
        html: '<b>场内</b>：覆盖沪深两市跟踪纳斯达克100 的 12 只 ETF 与 1 只 LOF（161130），'
          + '不含纳指科技、纳指生物科技与主动型 QDII。溢价率按最新单位净值现算，'
          + '不是交易所实时 IOPV。',
      }),
      h('p', {
        html: '<b>场外</b>：覆盖 17 个系列共 60 个份额（A/C/D/E/F/I、美元现汇/现钞），'
          + '含 161130 这只 LOF 的场外申购通道，所以它同时出现在两张表里。'
          + '只保留 INDEXCODE = NDX100 的基金。',
      }),
      h('p', {
        html: '<b>联接 / 同门</b>：场内行里的「联接」指对应 ETF 的联接基金，场外申购的资金最终会买进那只 ETF；'
          + '「同门」指同一家公司跟踪同指数的独立场外基金（如国泰 160213），不是申赎套利通道。',
      }),
      h('p', {
        html: '<b>跟踪误差</b>：三个窗口都是年化值，'
          + '<b>近1月 / 近1季 / 近1年</b>分别取 21 / 63 / 250 个交易日，'
          + '算法是「基金净值日收益 − 纳斯达克100 指数同区间收益」的标准差 × √250。'
          + `按截至 ${NDX_TE_DATE} 的净值序列计算，脚本生成、随包发布，不参与轮询。`,
      }),
      h('p', {
        html: '<b>为什么自己算</b>：天天基金只披露一个年化跟踪误差，没有月/季分项。'
          + '自算值与你看到的官方年化值基本对得上（513100 都是 1.01%），'
          + '但个别基金因历史净值滞后较多会差 0.3~0.5 个百分点；'
          + '页面里月/季/年同源同算法，横向比较可靠，跨来源对比时留个余量。',
      }),
      h('p', {
        html: '<b>美元份额误差更低</b>：美元现汇/现钞份额的净值与基准都以美元计价，'
          + '少了汇率这一层波动，所以常年低于同门的人民币份额（如 0.31% vs 0.96%），这是正常差异。',
      }),
      h('p', {
        html: '<b>限额</b>：来自天天基金申购状态里的「单日累计购买上限」。'
          + '「限大额 10 元」表示单日累计最多买 10 元；「额度未披露」表示接口没有给出具体上限，'
          + '不代表不限购，可用筛选里的「未披露」单看这些份额；暂停申购的份额标「不可买」。',
      }),
      h('p', {
        html: '<b>为什么有些份额看不到额度</b>：I / D / E 类份额和大多数美元份额，'
          + '天天基金只标「限大额」，金额字段是空的（接口给 0）。这类份额本身是针对特定销售渠道发行的，'
          + '额度按渠道单独设定，通常只在基金公司直销 App 或具体代销渠道的下单页显示，公开页面查不到。'
          + '本页不去猜，也不把人往外站带 —— 就写「未披露」，'
          + '用上方筛选里的「<b>未披露</b>」可以把这些份额单独挑出来；具体额度得到对应渠道的下单页才看得到。',
      }),
      h('p', {
        html: '<b>数据</b>：场内价格 / 净值来自腾讯行情；净值日期、申购状态、限额、起购来自天天基金。'
          + '限额缓存 30 分钟；场内 5 秒一轮（含集合竞价），报价停了才退到 5 分钟。'
          + '公开接口可能有延迟或中断，本页只做信息聚合，不构成投资建议。',
      }),
    ]);
    return this.noteEl;
  }

  /**
   * 取数失败时把现场信息摆出来，并自动展开说明卡。
   *
   * 之前失败只写「取数失败」四个字，用户没法判断是超时、被广告拦截、
   * 还是接口改了；这几种情况处理方式完全不同，所以得让他看得见。
   */
  renderDiag(err) {
    if (!this.diagEl) return;
    const sw = (() => {
      try {
        if (!('serviceWorker' in navigator)) return '不支持';
        return navigator.serviceWorker.controller ? '已接管' : '未接管';
      } catch { return '未知'; }
    })();
    const online = typeof navigator !== 'undefined' && navigator.onLine === false ? '离线' : '在线';
    const okAt = tableStatus.lastOkAt
      ? new Date(tableStatus.lastOkAt).toLocaleTimeString('zh-CN', { hour12: false })
      : '本次会话没有成功过';
    const lastOk = this.atI ? clock(this.atI) : '无';
    const rows = [
      ['失败原因', err || '未知'],
      ['网络', `${online} · Service Worker ${sw}`],
      ['缓存', `${this.info.size} 条 · 界面更新于 ${lastOk}`],
      ['上次成功拉表', okAt],
    ];
    this.diagEl.textContent = '';
    for (const [k, v] of rows) {
      this.diagEl.appendChild(h('span.nx-note__diagrow', {}, [
        h('b', { text: k }),
        h('span', { text: v }),
      ]));
    }
    this.diagEl.hidden = false;
    if (this.noteEl) this.noteEl.open = true;
  }

  jumpTo(el) {
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ==================== 取数 ==================== */

  async loadQuotes() {
    if (this.loadingQ) return;
    this.loadingQ = true;
    try {
      const rows = await getNdxQuotes();
      this.etfRows = rows;
      this.atQ = Date.now();
      this.paintEtf();
      this.updateOtcLinks();
      this.scheduleHero();
      this.paintStatus();
    } catch {
      if (!this.atQ) this.setStatus('场内行情暂时取不到');
    } finally {
      this.loadingQ = false;
    }
  }

  async loadInfos(force = false) {
    // 之前这里是静默 return：用户在加载途中点刷新，什么反馈都没有，
    // 只会觉得「点了没反应 / 坏了」。改成明确告诉他还在跑。
    if (this.loadingI) {
      toast('场外限额正在加载，稍等一下喵', 1500);
      return;
    }
    this.loadingI = true;
    this.infoError = false;
    this.statusNote = '';
    this.slowI = false;
    // 全表约 490KB，慢网要好几秒。超过 4 秒还没回来就在状态栏说明在干什么，
    // 免得用户以为卡死。
    //
    // 这里只能写短标记：顶栏在 320 屏从标题到「刷新」只剩 235px，
    // 「13 只场内 · 60 个场外 · 已收盘」本身就占 200px，再挂一句
    // 「场外限额加载中（约 500KB）…」会直接压到刷新按钮底下（实测溢出到 454px）。
    // 体积这类细节放场外卡片副标题，那行本来就是放动作提示的。
    const slow = setTimeout(() => {
      if (!this.loadingI) return;
      this.slowI = true;
      this.setStatus('限额加载中');
      this.paintOtcMeta();
    }, 4000);
    try {
      const map = await getFundInfos(NDX_ALL_CODES, {
        force,
        onInfo: (code, info) => {
          if (!this.active) return;
          this.info.set(code, info);
          this.applyInfo(code);
          this.scheduleHero();
        },
      });
      // getFundInfos 失败时会保留旧缓存，这里合并而不是整体替换，
      // 免得一次网络抖动把已经显示出来的限额清空
      for (const [code, info] of map) this.info.set(code, info);
      // atI 只在真拿到数据时才写。之前写在判断外层，失败也会记成「刚刷新过」，
      // 于是 30 分钟内再进页面都不会自动重试，看起来就是一直坏着。
      if (map.size) this.atI = Date.now();
      if (!this.active) return;
      if (!map.stale && this.diagEl) {
        this.diagEl.hidden = true;
        this.diagEl.textContent = '';
      }
      this.paintEtf();
      this.paintOtc();
      this.scheduleHero();
      if (!map.size) {
        this.infoError = true;
        this.atI = 0;
        this.renderDiag(map.error);
        this.paintOtc();
        this.scheduleHero();
      } else if (map.stale) {
        // 这次没拉到新表，用的是本地缓存。不能假装刷新成功，
        // 但也不用清空——旧限额通常还是对的，只是不是最新。
        this.statusNote = '数据未更新';
        this.renderDiag(map.error);
        toast('限额没刷新成功，稍后再试喵', 2200);
      }
      // 统一在分支之后重绘：note 是这里才写进去的，先绘会被旧值覆盖
      this.paintStatus();
    } catch (e) {
      this.infoError = true;
      this.atI = 0;
      if (!this.active) return;
      this.renderDiag(e && e.message);
      this.paintOtc();
      this.scheduleHero();
      this.paintStatus();
    } finally {
      clearTimeout(slow);
      this.loadingI = false;
      if (this.slowI) {
        this.slowI = false;
        if (this.statusNote === '限额加载中') this.statusNote = '';
        if (this.active) this.paintStatus();
      }
      if (this.active) this.paintOtcMeta();
    }
  }

  /* ==================== 生命周期 ==================== */

  start() {
    this.active = true;
    // 第一轮拉完再排下一轮：schedule() 要看「最新报价有多新」来决定 5 秒还是 5 分钟，
    // 刚进页面还没数据时判断不出来，会误排成 5 分钟（集合竞价段尤其明显）。
    this.loadQuotes().finally(() => {
      if (this.active) this.schedule();
    });
    if (!this.atI || Date.now() - this.atI > INFO_MS) this.loadInfos();
    else {
      this.paintOtc();
      this.paintHero();
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    clearTimeout(this.heroTimer);
    clearTimeout(this.metaTimer);
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      if (!this.active) return;
      if (!document.hidden) await this.loadQuotes();
      if (!this.active) return;
      this.schedule();
    }, this.isLive() ? QUOTE_MS : CLOSED_MS);
  }

  /**
   * 还在交易吗？
   *
   * 只看 marketState 会漏掉两个窗口：9:15–9:25 集合竞价（撮合价在跳，
   * 但时段判断是 closed）、15:00 之后的收盘结算尾巴。所以补一条
   * 「最新一条报价是不是新鲜的」——报价时间一直在走，就说明市场还活着。
   * 注意溢价依赖的就是这一路报价，报价不新鲜时再快刷也没有新数。
   */
  isLive() {
    if (marketState('CN') === 'open') return true;
    // 集合竞价：时段判断说是收盘，但撮合价在动
    const wc = wallClock('Asia/Shanghai');
    if (wc.weekday >= 1 && wc.weekday <= 5
      && AUCTION.some(([a, b]) => wc.minutes >= a && wc.minutes < b)) return true;

    let newest = '';
    for (const r of this.etfRows) if (r.time && r.time > newest) newest = r.time;
    if (!newest) return false;
    const age = quoteAgeMinutes(newest, 'CN');
    return age != null && age > -2 && age < LIVE_MIN;
  }

  refreshNow() {
    invalidate();
    toast('正在刷新场内外数据…', 1200);
    return Promise.all([this.loadQuotes(), this.loadInfos(true)]);
  }

  repaint() {
    this.paintHero();
    this.paintEtf();
    this.paintOtc();
  }

  destroy() {
    this.stop();
    document.removeEventListener('visibilitychange', this.onVisible);
  }

  /* ==================== 场内 ==================== */

  /** 「1年 1.01%」；缺数据显示「1年 --」，不能显示成 0.00% */
  teText(code) {
    const span = TE_SPANS.find(x => x.key === this.teSpan) || TE_SPANS[2];
    const v = teOf(code, this.teSpan);
    return v == null ? `${span.label} --` : `${span.label} ${v.toFixed(2)}%`;
  }

  buildTeSwitcher() {
    return h('div.nx-tespan', { role: 'group', 'aria-label': '跟踪误差周期' }, [
      h('span.nx-tespan__label', { text: '误差周期' }),
      ...TE_SPANS.map(s => {
        const btn = h('button.nx-tespan__btn' + (s.key === this.teSpan ? '.is-on' : ''), {
          type: 'button',
          text: s.label,
          dataset: { te: s.key },
          'aria-pressed': s.key === this.teSpan ? 'true' : 'false',
          onclick: () => this.setTeSpan(s.key),
        });
        this.teBtns.push({ key: s.key, el: btn });
        return btn;
      }),
      // 误差是构建时快照，不刷新，所以把「算到哪天」摆在旁边：
      // 用户看到 10-28 就知道这两天的行情还没进去，不会误以为是实时值。
      h('span.nx-tespan__asof', { text: `截至 ${shortDate(NDX_TE_DATE)}` }),
    ]);
  }

  setTeSpan(key) {
    if (key === this.teSpan) return;
    this.teSpan = key;
    for (const { key: k, el } of this.teBtns) {
      el.classList.toggle('is-on', k === key);
      el.setAttribute('aria-pressed', k === key ? 'true' : 'false');
    }
    this.paintEtf();
    this.paintOtc();
  }

  setEtfSort(key) {
    if (key === this.etfSort) return;
    this.etfSort = key;
    for (const [k, el] of this.etfSortBtns) {
      el.classList.toggle('is-on', k === key);
      el.setAttribute('aria-pressed', k === key ? 'true' : 'false');
    }
    this.paintEtf();
  }

  sortEtf(rows) {
    const val = r => {
      if (this.etfSort === 'amount') return r.amount || 0;
      if (this.etfSort === 'pct') return Number.isFinite(r.pct) ? r.pct : -999;
      // 跟踪误差越低越好：取负值，让默认降序排成「低误差在前」
      if (this.etfSort === 'trk') {
        const v = teOf(r.code, this.teSpan);
        return v == null ? -999 : -v;
      }
      return Number.isFinite(r.premium) ? r.premium : -999;
    };
    return rows.slice().sort((a, b) => {
      const d = val(b) - val(a);
      if (d) return d;
      return a.code.localeCompare(b.code);
    });
  }

  paintEtf() {
    if (!this.etfList) return;
    const rows = this.sortEtf(this.etfRows);
    clear(this.etfList);
    this.etfNodes.clear();

    const maxPrem = Math.max(...rows.map(r => Number.isFinite(r.premium) ? Math.abs(r.premium) : 0), 1);

    for (const row of rows) {
      const nodes = {};
      const kind = row.kind === 'LOF' ? 'lof' : 'etf';
      const otc = h('i.nx-etf__otc', { text: '' });
      nodes.otc = otc;

      const name = h('span.nx-etf__name', {}, [
        h('span.nx-etf__nm', { text: row.short || row.name }),
        h(`i.nx-tag.nx-tag--${kind}`, { text: row.kind }),
      ]);

      const sub = h('span.nx-etf__sub', {}, [
        otc,
        h('span.nx-dot', { text: '·' }),
        h('span', { text: `${row.code} · ${row.mgr}` }),
      ]);

      const prem = h('strong.nx-etf__prem', { text: '--' });
      const badge = h('i.nx-etf__badge', { text: '' });
      nodes.prem = prem;
      nodes.badge = badge;

      const navVal = h('b.nx-etf__nav', { text: '--' });
      const navDate = h('em.nx-etf__date', { text: '' });
      const trk = h('span.nx-etf__trk', { text: '误差 --' });
      nodes.nav = navVal;
      nodes.navDate = navDate;
      nodes.trk = trk;

      const bar = h('b');
      nodes.bar = bar;

      const right = h('span.nx-etf__right', {}, [
        h('span.nx-etf__premline', {}, [prem, badge]),
        h('span.nx-etf__navline', {}, [
          h('span', { text: '净值 ' }),
          navVal,
          navDate,
        ]),
        trk,
      ]);

      const priceEl = h('span.nx-etf__price', { text: row.ok ? fmtPrice(row.price, row.digits) : '--' });
      const pctEl = h('span.nx-etf__pct', {
        text: row.ok ? fmtPct(row.pct) : '--',
        class: 'nx-etf__pct ' + dirClass(row.ok ? row.pct : NaN),
      });
      const amtEl = h('span.nx-etf__amt', { text: `成交 ${fmtBig(row.amount, row.amount >= 1e8 ? 1 : 0)}` });
      nodes.price = priceEl;
      nodes.pct = pctEl;
      nodes.amt = amtEl;

      const btn = h('button.nx-etf', {
        type: 'button',
        dataset: { id: row.id },
        'aria-label': `${row.name} ${row.code} 详情`,
        onclick: () => this.onOpen?.(row.id),
      }, [
        h('span.nx-etf__main', {}, [name, sub]),
        h('span.nx-etf__mid', {}, [priceEl, pctEl, amtEl]),
        right,
        h('i.nx-etf__bar', {}, [bar]),
      ]);

      this.etfNodes.set(row.id, { ...nodes, row });
      this.etfList.appendChild(btn);
      this.paintEtfRow(row, this.etfNodes.get(row.id), maxPrem);
    }

    const ok = rows.filter(r => r.ok).length;
    const stamp = rows.map(r => r.time).find(Boolean);
    // 320 屏卡片标题右侧还有「溢价/成交额/涨跌/误差」四个按钮，副标题只剩 ~150px。
    // 全都报到时「13 只 · 13 只有报价 · 10-30 16:14」会被省略号吃掉**时间**——
    // 而那正是这行的重点。全都有报价时不写第二个数字，把时间留住。
    const miss = ok < NDX_ETFS.length ? `${ok} 只有报价 · ` : '';
    this.etfSub.textContent = `${NDX_ETFS.length} 只 · ${miss}${stamp ? shortTime(stamp) : '净值口径'}`;
  }

  /** 单行刷新：报价与基金信息到得比整表重绘更频繁，只改可变节点 */
  paintEtfRow(row, nodes, maxPrem) {
    if (!nodes) return;
    const p = Number.isFinite(row.premium) ? row.premium : null;
    // 折价不是「负的高溢价」：QDII 偶尔会折价，用蓝色单独标出来，
    // 免得一个 -16% 的折价被染成红色「极高」。
    const discount = p != null && p < 0;
    const high = p != null && p > 0 && p >= 10;
    const hot = p != null && p > 0 && p >= 15;

    const premTxt = p != null ? fmtPct(p, 2) : '--';
    const priceTxt = row.ok ? fmtPrice(row.price, row.digits) : '--';
    // 只有真变了才闪：一眼就能看出这一轮到底有没有新数，
    // 也免得「没变」被误当成「没刷新」。注意要放在 className 赋值之后，
    // 否则下面重写 className 时会把 is-tick 抹掉。
    const prev = this.prevTick.get(row.code);
    const premMoved = !!prev && prev.prem !== premTxt;
    const priceMoved = !!prev && prev.price !== priceTxt;
    this.prevTick.set(row.code, { prem: premTxt, price: priceTxt });

    nodes.prem.textContent = premTxt;
    if (nodes.price) nodes.price.textContent = priceTxt;
    nodes.prem.className = 'nx-etf__prem'
      + (hot ? ' is-hot' : high ? ' is-high' : discount ? ' is-discount' : '')
      + (premMoved ? ' is-tick' : '');
    if (nodes.price && priceMoved) nodes.price.classList.add('is-tick');

    nodes.badge.textContent = hot ? '极高' : high ? '高' : (discount && p <= -3 ? '折价' : '');
    nodes.badge.className = 'nx-etf__badge'
      + (hot ? ' is-hot' : high ? ' is-high' : discount ? ' is-discount' : '');

    const w = p != null ? Math.min(100, Math.max(1, (Math.abs(p) / maxPrem) * 100)) : 0;
    nodes.bar.style.width = w + '%';
    nodes.bar.className = hot ? 'is-hot' : high ? 'is-high' : discount ? 'is-discount' : '';

    nodes.bar.parentElement.style.visibility = w > 0 ? '' : 'hidden';

    // 净值日期来自基金信息，报价接口只给净值本身
    const info = this.info.get(row.code);
    nodes.nav.textContent = row.nav ? row.nav.toFixed(4) : '--';
    nodes.navDate.textContent = info && info.fsrq ? ` ${shortDate(info.fsrq)}` : '';
    nodes.trk.textContent = '误差 ' + this.teText(row.code);

    this.paintEtfOtc(row, nodes);
  }

  /** 场内行上的「场外能不能买」小标：溢价再高，场外关了也套不进去 */
  paintEtfOtc(row, nodes) {
    const brief = this.otcBrief(row);
    nodes.otc.textContent = brief.text;
    nodes.otc.className = 'nx-etf__otc' + (brief.kind === 'buy' ? ' is-buy'
      : brief.kind === 'pending' ? ' is-pending'
        : brief.kind === 'closed' ? ' is-closed' : ' is-halt');
  }

  otcBrief(meta) {
    if (!meta.series) return { text: '无场外', kind: 'none' };
    const s = SERIES_BY_KEY[meta.series];
    if (!s) return { text: '无场外', kind: 'none' };

    const infos = s.funds.map(f => this.info.get(f.code)).filter(Boolean);
    if (!infos.length) return { text: '场外查询中', kind: 'pending' };

    const buy = infos.filter(i => isBuy(i.sgzt));
    if (buy.length) {
      let hasUnlim = false;
      let max = null;
      let maxCny = 0;
      let unit = '元';
      for (const f of s.funds) {
        const i = this.info.get(f.code);
        if (!i || !isBuy(i.sgzt)) continue;
        if (isUnlimited(i)) { hasUnlim = true; break; }
        const e = effLimit(i);
        if (e.max == null || e.max <= 0 || e.max >= 1e8) continue;
        const cny = capCny(e.max, f.ccy);
        if (max == null || cny > maxCny) {
          max = e.max;
          maxCny = cny;
          unit = f.ccy === 'USD' ? '美元' : '元';
        }
      }
      const text = hasUnlim ? '场外不限购' : max != null ? `场外 ${money(max)}${unit}/日` : '场外可买';
      return { text, kind: 'buy' };
    }
    if (infos.some(i => isClosed(i.sgzt))) return { text: '场外封闭', kind: 'closed' };

    const prefix = meta.link === '同门' ? '同门场外' : '场外';
    return { text: prefix + '暂停', kind: 'halt' };
  }

  /* ==================== 场外 ==================== */

  setFilter(key) {
    if (key === this.filter) return;
    this.filter = key;
    for (const [k, el] of this.chipEls) {
      el.classList.toggle('is-on', k === key);
      el.setAttribute('aria-pressed', k === key ? 'true' : 'false');
    }
    this.paintOtc();
  }

  matchFilter(row) {
    const info = this.info.get(row.code);
    const kind = statusKind(info);
    switch (this.filter) {
      case 'buy': return kind === 'buy';
      case 'halt': return kind === 'halt';
      case 'closed': return kind === 'closed';
      case 'undisclosed': return isUndisclosed(info, row.ccy);
      case 'cny': return row.ccy === 'CNY';
      case 'usd': return row.ccy === 'USD';
      default: return true;
    }
  }

  sortOtc(rows) {
    const rank = r => {
      const kind = statusKind(this.info.get(r.code));
      if (kind === 'buy') return 0;
      if (kind === 'halt') return 1;
      if (kind === 'closed') return 2;
      return 3;   // 还在查询
    };
    // 同一系列里按 A/C/D/E/F/I 排，美元份额排在人民币份额之后
    const clsRank = cls => {
      const base = { A: 0, C: 1, D: 2, E: 3, F: 4, I: 5 }[String(cls)[0]] ?? 6;
      return base + (String(cls).includes('美元') ? 10 : 0);
    };
    const seriesRank = key => NDX_OTC_SERIES.findIndex(s => s.key === key);

    return rows.slice().sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;

      const ia = this.info.get(a.code), ib = this.info.get(b.code);

      // 可申购的按额度从高到低；暂停/封闭的额度没有意义，直接按系列聚在一起
      if (ra === 0) {
        const ea = effLimit(ia), eb = effLimit(ib);
        const ma = isUnlimited(ia) ? Infinity : (ea.max != null && ea.max > 0 ? capCny(ea.max, a.ccy) : -1);
        const mb = isUnlimited(ib) ? Infinity : (eb.max != null && eb.max > 0 ? capCny(eb.max, b.ccy) : -1);
        if (mb !== ma) return mb - ma;
      }

      const sa = seriesRank(a.series.key), sb = seriesRank(b.series.key);
      if (sa !== sb) return sa - sb;

      const ca = clsRank(a.cls), cb = clsRank(b.cls);
      if (ca !== cb) return ca - cb;
      return a.code.localeCompare(b.code);
    });
  }

  paintOtc() {
    if (!this.otcList) return;
    const rows = this.sortOtc(NDX_OTC_ALL.filter(r => this.matchFilter(r)));
    clear(this.otcList);
    this.otcNodes.clear();

    if (!rows.length) {
      this.otcList.appendChild(h('div.nx-empty', {}, [
        h('p.nx-empty__t', { text: '这个筛选下没有份额' }),
        h('p.nx-empty__s', { text: '换个筛选看看，或下拉刷新一次' }),
      ]));
    } else {
      for (const row of rows) {
        const nodes = this.makeOtcRow(row);
        this.otcNodes.set(row.code, nodes);
        this.otcList.appendChild(nodes.el);
      }
    }

    this.paintOtcMeta();
  }

  makeOtcRow(row) {
    const info = this.info.get(row.code);
    const isLit = row.listed || row.code === '161130';

    const cls = h('i.nx-cls' + (row.ccy === 'USD' ? '.nx-cls--usd' : ''), { text: row.cls });
    const lof = isLit ? h('i.nx-tag.nx-tag--lof', { text: 'LOF' }) : null;
    const name = h('span.nx-otc__name', {}, [
      h('span.nx-otc__nm', { text: row.series.short }),
      cls,
      lof,
    ]);

    const codeEl = h('span.nx-otc__code', { text: row.code });
    const meta = h('span.nx-otc__sub', { text: `${row.series.mgr} · 起购 --` });
    const nav = h('span.nx-otc__nav', { text: '净值 --' });
    const navVal = h('b', { text: '--' });
    const navPct = h('em', { text: '' });
    const navDate = h('em', { text: '' });
    const trk = h('b.nx-otc__ter', { text: '' });
    clear(nav);
    nav.appendChild(document.createTextNode('净值 '));
    nav.appendChild(navVal);
    nav.appendChild(navPct);
    nav.appendChild(navDate);
    nav.appendChild(trk);

    const link = row.series.etf
      ? h('button.nx-link', {
        type: 'button',
        dataset: { id: row.series.etf },
        text: `↔ ${row.series.etf}`,
        onclick: e => {
          e.stopPropagation();
          const etf = NDX_ETFS.find(x => x.code === row.series.etf);
          if (etf) this.onOpen?.(etf.id);
        },
      })
      : null;

    const pill = h('span.nx-pill.nx-pill--pending', { text: '查询中' });
    // 纯文本，不做链接：额度给不出来就写「未披露」，
    // 不把用户往外部网页带 —— 点一下整行仍然只是复制代码。
    const limit = h('strong.nx-otc__limit', { text: '—' });

    const el = h('div.nx-otc', {
      role: 'button',
      tabindex: '0',
      dataset: { code: row.code },
      'aria-label': `${row.series.short} ${row.cls} ${row.code}，点按复制代码`,
      onclick: () => this.copyCode(row.code),
      onkeydown: e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.copyCode(row.code);
        }
      },
    }, [
      h('span.nx-otc__main', {}, [
        name,
        h('span.nx-otc__line', {}, [codeEl, h('i.nx-dot', { text: '·' }), meta]),
        nav,
      ]),
      h('span.nx-otc__right', {}, [pill, limit, link].filter(Boolean)),
    ]);

    const nodes = { el, pill, limit, meta, navVal, navPct, navDate, trk, link, row };
    this.fillOtcRow(nodes, info);
    return nodes;
  }

  fillOtcRow(nodes, info) {
    const row = nodes.row;
    // 跟踪误差是编译进包的静态快照，不依赖 4MB 的限额表；先显示出来
    const te = this.teText(row.code);
    nodes.trk.textContent = te ? ` · ${te}` : '';
    const kind = statusKind(info);

    if (!info && this.infoError) {
      nodes.pill.textContent = '取数失败';
      nodes.pill.className = 'nx-pill nx-pill--halt';
      nodes.limit.textContent = '—';
      nodes.limit.className = 'nx-otc__limit is-off';
      return;
    }

    nodes.pill.textContent = info ? (info.sgzt || '—') : '查询中';
    nodes.pill.className = 'nx-pill nx-pill--' + kind;

    const txt = limitText(info, row.ccy);
    nodes.limit.textContent = txt;
    // 「未披露」不是一串额度，别用强调色，降成小字灰蓝，和真给了数的行区分开
    const unknown = txt === '额度未披露';
    nodes.limit.className = 'nx-otc__limit'
      + (unknown ? ' is-unknown'
        : kind === 'buy' ? ' is-buy'
          : kind === 'pending' ? ' is-pending' : ' is-off');

    if (info) {
      const min = info.minsg != null && info.minsg > 0
        ? `${money(info.minsg)}${row.ccy === 'USD' ? '美元' : '元'}起`
        : '起购 --';
      nodes.meta.textContent = `${row.series.mgr} · ${min}`;

      nodes.navVal.textContent = info.dwjz != null ? info.dwjz.toFixed(4) : '--';
      nodes.navPct.textContent = '';
      nodes.navPct.className = '';
      nodes.navDate.textContent = info.fsrq ? ` ${shortDate(info.fsrq)}` : '';
    }

    if (nodes.link) {
      const etf = this.etfRows.find(e => e.code === row.series.etf);
      const p = etf && Number.isFinite(etf.premium) ? ` ${fmtPct(etf.premium, 2)}` : '';
      nodes.link.textContent = `↔ ${row.series.etf}${p}`;
    }
  }

  applyInfo(code) {
    // 场外行
    const nodes = this.otcNodes.get(code);
    if (nodes) this.fillOtcRow(nodes, this.info.get(code));

    // 场内行（净值日期 + 对应场外状态）
    const etf = this.etfRows.find(r => r.code === code);
    if (etf) {
      const en = this.etfNodes.get(etf.id);
      if (en) this.paintEtfRow(etf, en, this.currentMaxPrem());
    }

    // 场外份额的状态会改变对应场内行的「场外暂停/可买」小标
    for (const meta of NDX_ETFS) {
      const s = SERIES_BY_KEY[meta.series];
      if (!s || !s.funds.some(f => f.code === code)) continue;
      const en = this.etfNodes.get(meta.id);
      if (en) this.paintEtfOtc(meta, en);
    }

    this.scheduleOtcMeta();
  }

  currentMaxPrem() {
    return Math.max(...this.etfRows.map(r => Number.isFinite(r.premium) ? Math.abs(r.premium) : 0), 1);
  }

  /** 场外行里的「↔ 159513 +8.7%」跟着场内报价走；报价 15s 一轮，
   *  不能只在建行时算一次，否则溢价会停在首屏那个数。 */
  updateOtcLinks() {
    for (const nodes of this.otcNodes.values()) {
      if (!nodes.link) continue;
      const etf = this.etfRows.find(e => e.code === nodes.row.series.etf);
      const p = etf && Number.isFinite(etf.premium) ? ` ${fmtPct(etf.premium, 2)}` : '';
      nodes.link.textContent = `↔ ${nodes.row.series.etf}${p}`;
    }
  }

  async copyCode(code) {
    const ok = await copyText(code);
    toast(ok ? `已复制 ${code}` : '复制失败，长按代码手动复制', 1600);
  }

  /* ==================== 汇总 ==================== */

  scheduleHero() {
    clearTimeout(this.heroTimer);
    this.heroTimer = setTimeout(() => {
      if (!this.active) return;
      this.paintHero();
      this.paintOtcMeta();
    }, 180);
  }

  scheduleOtcMeta() {
    clearTimeout(this.metaTimer);
    this.metaTimer = setTimeout(() => {
      if (!this.active) return;
      this.paintOtcMeta();
    }, 180);
  }

  otcStats() {
    const out = {
      buy: 0, halt: 0, closed: 0, other: 0, pending: 0,
      hasUnlimited: false, maxBuy: null, maxBuyCny: 0, maxBuyCcy: 'CNY', maxBuyCode: '',
    };
    for (const row of NDX_OTC_ALL) {
      const info = this.info.get(row.code);
      const kind = statusKind(info);
      if (kind === 'pending') { out.pending += 1; continue; }
      if (kind === 'buy') {
        out.buy += 1;
        if (isUnlimited(info)) {
          out.hasUnlimited = true;
          continue;
        }
        const e = effLimit(info);
        if (e.max != null && e.max > 0 && e.max < 1e8) {
          const cny = capCny(e.max, row.ccy);
          if (out.maxBuy == null || cny > out.maxBuyCny) {
            out.maxBuy = e.max;
            out.maxBuyCny = cny;
            out.maxBuyCcy = row.ccy;
            out.maxBuyCode = row.code;
          }
        }
      } else if (kind === 'closed') out.closed += 1;
      else if (kind === 'halt') out.halt += 1;
      else out.other += 1;
    }
    return out;
  }

  /** 「最高 10 元/日」里的币种跟着最大额度那只走，不能固定写元 */
  maxBuyText(st, withPerDay = false) {
    if (st.hasUnlimited) return '不限';
    if (st.maxBuy == null) return '额度未披露';
    return money(st.maxBuy) + ' ' + (st.maxBuyCcy === 'USD' ? '美元' : '元') + (withPerDay ? '/日' : '');
  }

  paintHero() {
    const valid = this.etfRows.filter(r => r.ok && Number.isFinite(r.premium));
    const prems = valid.map(r => r.premium);
    const mid = median(prems);
    const top = valid.slice().sort((a, b) => b.premium - a.premium)[0];
    const upCount = prems.filter(p => p > 0).length;

    if (mid == null) {
      this.heroMedian.textContent = '--';
      this.heroMedian.className = 'nx-hero__median';
      this.heroMedianSub.textContent = '等待场内报价';
      this.prevMedian = null;
    } else {
      const moved = this.prevMedian != null && Math.abs(this.prevMedian - mid) > 1e-9;
      this.prevMedian = mid;
      this.heroMedian.textContent = fmtPct(mid);
      this.heroMedian.className = 'nx-hero__median'
        + (mid > 0 && mid >= 10 ? ' is-high'
          : mid > 0 && mid >= 5 ? ' is-warm'
            : mid < 0 ? ' is-discount' : '');
      // 中位数是「13 只里中间那个」，只有一半以上的行换了它才会动——
      // 不动不代表没刷新。真变了才闪一下。
      if (moved) this.heroMedian.classList.add('is-tick');
      this.heroMedianSub.textContent = top
        ? `最高 ${fmtPct(top.premium)} · ${top.name}`
        : `共 ${valid.length} 只有效`;
    }

    const st = this.otcStats();
    this.heroBuy.textContent = st.buy;
    this.heroBuySub.textContent = this.infoError
      ? '限额取数失败'
      : st.pending
        ? `查询中 ${st.pending} 个`
        : st.buy
          ? `最高 ${this.maxBuyText(st, true)}`
          : '全部暂停或封闭';

    const setSeg = (el, n) => {
      el.style.flex = n > 0 ? `${n} 1 0` : '0 0 0';
      el.hidden = n <= 0;
    };
    setSeg(this.segBuy, st.buy);
    setSeg(this.segHalt, st.halt);
    setSeg(this.segClosed, st.closed);

    this.lgBuy.textContent = `可申购 ${st.buy}`;
    this.lgHalt.textContent = `暂停 ${st.halt}`;
    this.lgClosed.textContent = `封闭 ${st.closed}`;
    this.lgPending.textContent = st.pending ? `查询中 ${st.pending}` : '';

    // 一句话把两块数据连起来：溢价高不高、场外进不进得去
    if (mid != null && !st.pending) {
      const allUp = upCount === valid.length;
      const premPart = allUp
        ? `场内 ${valid.length} 只全部溢价，中位 ${fmtPct(mid)}`
        : `场内 ${valid.length} 只中 ${upCount} 只溢价、${valid.length - upCount} 只折价，中位 ${fmtPct(mid)}`;
      const maxPart = top ? `，最高 ${fmtPct(top.premium)}（${top.name}）` : '';
      const otcPart = st.buy
        ? `。场外 ${NDX_OTC_ALL.length} 个份额里 ${st.buy} 个还能买、${st.halt} 个暂停`
          + (st.hasUnlimited ? '，有不限购可买份额' : st.maxBuy != null ? `，可买份额单日上限最高 ${this.maxBuyText(st)}` : '，具体额度未披露')
        : `。场外 ${NDX_OTC_ALL.length} 个份额已全部暂停或封闭`;
      const tail = st.buy && !st.hasUnlimited && st.maxBuy != null && st.maxBuyCny <= 100
        ? '——申购通道收窄，溢价短期难靠场外申购抹平。'
        : '——场外额度与场内溢价一起看，才知道溢价有没有被抹平的条件。';
      this.heroRead.textContent = premPart + maxPart + otcPart + tail;
    } else if (mid != null && this.infoError) {
      this.heroRead.textContent = `场内中位溢价 ${fmtPct(mid)}，场外限额取数失败，下拉可重试。`;
    } else if (mid != null) {
      this.heroRead.textContent = `场内中位溢价 ${fmtPct(mid)}，场外限额仍在查询…`;
    } else {
      this.heroRead.textContent = '正在取场内报价与场外限额…';
    }

    this.heroEtfCount.textContent = `${NDX_ETFS.length} 只场内`;
    this.heroOtcCount.textContent = `${NDX_OTC_ALL.length} 个场外`;
    this.paintStatus();
  }

  paintOtcMeta() {
    const st = this.otcStats();
    if (this.otcSub) {
      // 动作提示放这里而不是状态栏：状态栏在 320 屏只剩一行，
      // 「下拉或点刷新重试」会被裁掉，等于没说。
      const stamp = this.atI ? ` · ${clock(this.atI)} 更新` : '';
      const undisclosed = this.undisclosedCount();
      // 「未披露」是可申购的子集，单看 chip 上的数字容易被读成与「可申购」并列，
      // 所以在标题下把这层关系说破，省得用户以为漏了 9 个份额。
      this.otcSub.textContent = this.infoError
        ? `${NDX_OTC_ALL.length} 个份额 · 取数失败，点刷新重试`
        : st.pending
          ? `${NDX_OTC_ALL.length} 个份额 · 查询中 ${st.pending}`
            + (this.slowI ? ' · 约 500KB，慢网要几秒' : '')
          : this.filter === 'undisclosed'
            ? `${undisclosed} 个份额 · 可买但接口未给金额`
            : `${NDX_OTC_ALL.length} 个份额 · 可买 ${st.buy} · 暂停 ${st.halt}${stamp}`;
    }

    if (this.otcSum) {
      clear(this.otcSum);
      this.otcSum.appendChild(h('span', {}, [
        h('b.nx-otc-sum__buy', { text: st.buy }),
        h('span', { text: ' 可申购' }),
      ]));
      this.otcSum.appendChild(h('span', {}, [
        h('b', { text: st.halt }),
        h('span', { text: ' 暂停' }),
      ]));
      if (st.closed) {
        this.otcSum.appendChild(h('span', {}, [
          h('b', { text: st.closed }),
          h('span', { text: ' 封闭' }),
        ]));
      }
      if (st.pending) {
        this.otcSum.appendChild(h('span', {}, [
          h('b', { text: st.pending }),
          h('span', { text: ' 查询中' }),
        ]));
      }
      this.otcSum.appendChild(h('em', {
        text: st.buy
          ? (st.hasUnlimited || st.maxBuy != null ? `可买最高 ${this.maxBuyText(st, true)}` : '可买额度未披露')
          : '场外已无可申购份额',
      }));
    }

    // 筛选 chip 上的数量
    const counts = {
      all: NDX_OTC_ALL.length,
      buy: st.buy,
      halt: st.halt,
      closed: st.closed,
      undisclosed: this.undisclosedCount(),
      cny: NDX_OTC_ALL.filter(r => r.ccy === 'CNY').length,
      usd: NDX_OTC_ALL.filter(r => r.ccy === 'USD').length,
    };
    for (const f of FILTERS) {
      const el = this.chipEls.get(f.key);
      if (el) el.textContent = `${f.label} ${counts[f.key] ?? 0}`;
    }
  }

  /** 「可买、但接口不给金额」的份额数，chip 与标题共用一处口径 */
  undisclosedCount() {
    return NDX_OTC_ALL.filter(r => isUndisclosed(this.info.get(r.code), r.ccy)).length;
  }

  paintStatus() {
    if (!this.statusEl) return;
    const st = marketState('CN');
    const state = st === 'open' ? '盘中' : st === 'break' ? '午间休市' : '已收盘';
    const alarm = this.infoError
      ? '限额失败'
      : !this.atI ? '限额查询中' : '';
    const note = this.statusNote;
    // 顶栏这一行在 320 屏从标题到「刷新」只有 235px：
    // 「13 只场内 · 60 个场外 · 已收盘」正好 202px，后面再拼任何一句都会
    // 钻到刷新按钮底下（实测溢出到 454px，字被裁成半个）。
    // 有告警/备注时只显示「告警 · 状态」——份额数量 hero 里本来就有，
    // 而告警才是此刻唯一需要看见的东西。
    this.statusEl.textContent = (alarm || note)
      ? `${alarm || note} · ${state}`
      : `${NDX_ETFS.length} 只场内 · ${NDX_OTC_ALL.length} 个场外 · ${state}`;
    this.statusEl.dataset.live = st === 'open' && this.atQ ? '1' : '0';
  }

  /**
   * 写状态栏。
   *
   * 不能直接改 textContent：刷新时行情和限额是两个并发请求，
   * 谁后回来谁调 paintStatus，直接写会被对方覆盖（「刷新失败」刚显示就被抹掉）。
   * 改成写备注字段，由 paintStatus 统一拼装。
   */
  setStatus(text) {
    this.statusNote = text || '';
    this.paintStatus();
  }
}
