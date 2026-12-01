/**
 * 国家队追踪页（六大宽基汇金核心 ETF 聚合 + 自选追踪池双模式）
 *
 * 默认视图（broad）：
 *  - Hero 总览卡：六大宽基 17 只中央汇金核心 ETF 合计净流向（仅展示 流入 − 流出）、
 *    今日/昨日/近5日/近10日/近20日/近30日六档周期切换、放量信号与 12 日微缩走势，
 *    点击整卡进入「六大宽基合计 · 近30日状况」。
 *  - 六大宽基列表（沪深300 / 上证50 / 中证500 / 中证1000 / 创业板指 / 科创50）：
 *    展示指数涨跌、量能比、双向净流条、连入/连出天数与净额/成交额；
 *    支持默认与按净流向排序；点击任一行直接进入该宽基「近30日状况」。
 *  - 底部保留「全 A 涨跌分布」。
 *
 * 切换视图（custom）：
 *  - 右上点「自选池」可切回原本的自定义跟踪清单与成交量/资金量比照页。
 */

import { h, clear } from '../util/dom.js';
import {
  fmtPrice, fmtPct, fmtSignedBig, fmtVolume, dirClass, pillClass, shortDate,
} from '../util/format.js';
import { getNTeam, takeNTeam, addNTeam, subscribe } from '../core/store.js';
import { getSymbol, kindLabel, kindClass, codeText } from '../data/symbols.js';
import { getQuotes, invalidate } from '../data/quotes.js';
import { getFlow, getLiveFlow } from '../data/flows.js';
import { getKline } from '../data/series.js';
import { tickTo, setText } from './ticker.js';
import { actionSheet, toast, snackbar } from './toast.js';
import { effectiveState, stateText } from '../market/session.js';
import { Distribution } from './distribution.js';
import { NTeamSum } from './ntsum.js';
import { NTeamDetail } from './ntdetail.js';

const QUOTE_MS = 15 * 1000;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 中央汇金核心持仓对应的六大宽基维度与 17 只代表性 ETF */
export const BROAD_GROUPS = [
  { key: 'hs300', name: '沪深300', tag: '大盘', idx: 'sh000300', etfs: ['sh510300', 'sh510310', 'sh510330', 'sz159919'] },
  { key: 'sz50', name: '上证50', tag: '大盘', idx: 'sh000016', etfs: ['sh510050', 'sh510100'] },
  { key: 'zz500', name: '中证500', tag: '中盘', idx: 'sh000905', etfs: ['sh510500', 'sh512500', 'sz159922'] },
  { key: 'zz1000', name: '中证1000', tag: '小盘', idx: 'sh000852', etfs: ['sh512100', 'sz159845', 'sh560010', 'sz159629'] },
  { key: 'cyb', name: '创业板指', tag: '成长', idx: 'sz399006', etfs: ['sz159915', 'sz159977'] },
  { key: 'kc50', name: '科创50', tag: '成长', idx: 'sh000688', etfs: ['sh588000', 'sh588080'] },
];

const BROAD_ETFS = [...new Set(BROAD_GROUPS.flatMap(g => g.etfs))];
const BROAD_INDICES = BROAD_GROUPS.map(g => g.idx);
const BROAD_WINDOWS = [
  { key: 'today', label: '今日', days: 1 },
  { key: 'yest', label: '昨日', days: 1 },
  { key: 'd5', label: '近5日', days: 5 },
  { key: 'd10', label: '近10日', days: 10 },
  { key: 'd20', label: '近20日', days: 20 },
  { key: 'd30', label: '近30日', days: 30 },
];

/** 从腾讯时间字段 YYYYMMDDHHmmss / YYYY-MM-DD 提取 YYYY-MM-DD */
function parseQuoteDate(timeStr) {
  const s = String(timeStr || '');
  const m8 = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (m8) return `${m8[1]}-${m8[2]}-${m8[3]}`;
  const m10 = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m10 ? m10[1] : '';
}

function calcStreak(days) {
  let streak = 0;
  let up = true;
  for (let i = days.length - 1; i >= 0; i--) {
    const v = days[i].net;
    if (!Number.isFinite(v)) continue;
    const isUp = v >= 0;
    if (streak === 0) { up = isUp; streak = 1; }
    else if (isUp === up) streak++;
    else break;
  }
  return { up, days: streak };
}

function splitBig(v) {
  if (!Number.isFinite(v)) return { main: '--', unit: '' };
  if (v === 0) return { main: '0', unit: '' };
  const s = fmtSignedBig(v, 1);
  const m = /^([+-]?[\d.,]+)([^\d.,]*)$/.exec(s);
  return m ? { main: m[1], unit: m[2] || '' } : { main: s, unit: '' };
}

export class NTeam {
  constructor(opt = {}) {
    this.listEl = opt.listEl;
    this.summaryEl = opt.summaryEl;
    this.volVal = opt.volVal;
    this.volNote = opt.volNote;
    this.flowVal = opt.flowVal;
    this.flowNote = opt.flowNote;
    this.statusEl = opt.statusEl;
    this.editBtn = opt.editBtn;
    this.modeBtn = opt.modeBtn;
    this.onOpen = opt.onOpen || (() => {});
    this.onAdd = opt.onAdd || (() => {});

    this.viewMode = 'broad';   // 'broad' | 'custom'
    this.broadWin = 'today';   // BROAD_WINDOWS key
    this.sortMode = 'default'; // 'default' | 'net'

    this.quotes = new Map();
    this.flows = new Map();
    this.liveFlow = new Map();
    this.liveAt = 0;
    this.kbars = new Map();
    this.nodes = new Map();
    this.signature = null;

    this.active = false;
    this.editing = false;
    this.timer = 0;
    this.flowTimer = 0;
    this.flowLoading = false;
    this._flowPending = null;
    this.kLoading = false;
    this._kPending = null;

    this.broadRaf = 0;
    this.sumRaf = 0;
    this.distSlot = null;
    this.dist = null;
    this.sumPanel = null;
    this.detailPanel = null;
    this.broadDom = null;

    this.onVisible = () => { if (!document.hidden) this.dist?.resume(); };
    document.addEventListener('visibilitychange', this.onVisible);

    this.editBtn?.addEventListener('click', () => this.toggleEdit());
    this.modeBtn?.addEventListener('click', () => this.toggleViewMode());
    this.summaryEl?.addEventListener('click', e => {
      const cell = e.target.closest('[data-sum]');
      if (cell) this.openSum(cell.dataset.sum);
    });
    this.unsubStore = subscribe(type => {
      if (type === 'nteam' && this.viewMode === 'custom') this.rerender();
    });
  }

  start() {
    this.active = true;
    this.syncHeaderControls();
    this.rerender();
    this.refreshNow();
    this.scheduleQuotes();
    this.scheduleFlowRefresh();
    this.dist?.start();
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    clearTimeout(this.flowTimer);
    this.dist?.stop();
    this.closeSum();
    this.closeDetail();
    if (this.editing) this.toggleEdit(false);
  }

  syncHeaderControls() {
    const isCustom = this.viewMode === 'custom';
    if (this.modeBtn) {
      this.modeBtn.textContent = isCustom ? '宽基' : '自选池';
      this.modeBtn.setAttribute('aria-label', isCustom ? '切回六大宽基' : '切换到自选追踪池');
    }
    if (this.editBtn) this.editBtn.hidden = !isCustom;
    if (this.summaryEl) this.summaryEl.hidden = !isCustom || !getNTeam().length;
  }

  toggleViewMode() {
    if (this.editing) this.toggleEdit(false);
    this.closeSum();
    this.closeDetail();
    this.viewMode = this.viewMode === 'broad' ? 'custom' : 'broad';
    this.signature = null;
    this.syncHeaderControls();
    this.rerender();
    this.refreshNow();
  }

  refreshNow() {
    invalidate();
    if (!this.flowLoading) this.flows.clear();
    this.liveFlow.clear();
    if (!this.kLoading) this.kbars.clear();
    this.rerender();
    this.dist?.load(true);
    return Promise.all([
      this.refreshQuotes(true),
      this.loadFlows(true),
      this.loadKlines(true),
    ]);
  }

  toggleEdit(force) {
    if (this.viewMode !== 'custom') return;
    this.editing = typeof force === 'boolean' ? force : !this.editing;
    this.listEl?.classList.toggle('is-editing', this.editing);
    if (this.editBtn) {
      this.editBtn.textContent = this.editing ? '完成' : '编辑';
      this.editBtn.classList.toggle('is-active', this.editing);
    }
  }

  /* ---------------- 主渲染 ---------------- */

  rerender() {
    if (this.viewMode === 'broad') {
      this.syncHeaderControls();
      if (this.signature !== '__BROAD__') {
        this.signature = '__BROAD__';
        this.buildBroad();
      }
      this.paintBroad();
      this.paintDetail();
      this.setStatus(this.liveText());
      return;
    }

    const items = getNTeam();
    const sig = items.map(it => it.id).join('|');
    this.syncHeaderControls();
    if (!items.length) this.closeSum();

    if (sig === this.signature) { this.paintCustom(); this.paintSum(); return; }
    this.signature = sig;
    this.buildCustom(items);
    this.paintCustom();
    this.paintSummary();
    this.paintSum();
    this.setStatus(this.liveText());
  }

  /* ---------------- 宽基模式 DOM & 绘制 ---------------- */

  buildBroad() {
    if (!this.listEl) return;
    clear(this.listEl);
    this.nodes.clear();

    const winLabel = h('span.ntb-winbtn__lbl', { text: '今日' });
    const winBtn = h('button.ntb-winbtn', {
      type: 'button',
      'aria-label': '切换统计周期',
      onpointerdown: e => e.stopPropagation(),
      onclick: async e => {
        e.stopPropagation();
        const picked = await actionSheet({
          title: '选择统计周期',
          actions: BROAD_WINDOWS.map(w => ({
            label: w.key === this.broadWin ? `${w.label} ✓` : w.label,
            value: w.key,
          })),
        });
        if (!picked || picked === this.broadWin) return;
        this.broadWin = picked;
        this.paintBroad();
      },
    }, [
      winLabel,
      h('span', {
        html: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
          + '<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" '
          + 'stroke-linecap="round" stroke-linejoin="round"/></svg>',
      }),
    ]);

    const heroStamp = h('div.ntb-stamp', { text: '加载中…' });
    const heroNet = h('div.ntb-big.num');
    const heroSignal = h('span.ntb-signal', { text: '--' });
    const heroAmt = h('div.ntb-hero__amt-sub.num', { text: '总额 --' });
    const scaleIn = h('div.ntb-scale__in', { style: { width: '50%' } });
    const scaleOut = h('div.ntb-scale__out', { style: { width: '50%' } });
    const scaleInTxt = h('span.is-up', { text: '净流入 --' });
    const scaleOutTxt = h('span.is-dn', { text: '净流出 --' });

    const heroCard = h('section.ntb-card.ntb-hero', {
      role: 'button',
      tabindex: '0',
      'aria-label': '查看六大宽基合计近30日状况',
      onclick: () => this.openBroadDetail('all'),
    }, [
      h('div.ntb-hero__head', {}, [
        h('div.ntb-hero__title-col', {}, [
          h('span.ntb-card__title', { text: '国家队护盘资金天平' }),
          heroStamp,
        ]),
        winBtn,
      ]),
      h('div.ntb-hero__bal-main', {}, [
        h('div.ntb-hero__left', {}, [
          h('div.ntb-hero__cap', { text: '六大宽基合计（流入 − 流出）' }),
          heroNet,
        ]),
        h('div.ntb-hero__right-meta', {}, [
          heroSignal,
          heroAmt,
        ]),
      ]),
      h('div.ntb-scale', {}, [
        h('div.ntb-scale__track', {}, [scaleIn, scaleOut]),
        h('div.ntb-scale__foot.num', {}, [
          scaleInTxt,
          h('span.ntb-hero__more', { text: '30日详情 ›' }),
          scaleOutTxt,
        ]),
      ]),
    ]);

    const wfRowsEl = h('div.ntb-wf-rows');
    const wfCard = h('section.ntb-card.ntb-wf-card', {}, [
      h('div.ntb-wf-head', {}, [
        h('span.ntb-card__title', { text: '六大宽基净流向对比' }),
        h('span.ntb-wf-hint', { text: '左绿流出 · 右红流入' }),
      ]),
      wfRowsEl,
    ]);

    const sortBtn = h('button.ntb-sort', {
      type: 'button',
      text: '按净额 ⇅',
      onclick: () => {
        this.sortMode = this.sortMode === 'default' ? 'net' : 'default';
        this.paintBroad();
      },
    });
    const rowsEl = h('div.ntb-rows');

    const listCard = h('section.ntb-card', {}, [
      h('div.ntb-list__head', {}, [
        h('div', {}, [
          h('div.ntb-card__title', { text: '指数联动与连入天数' }),
          h('div.ntb-list__sub', { text: '点任意宽基看近30日 · 涨跌 / 净流向' }),
        ]),
        sortBtn,
      ]),
      rowsEl,
      h('p.ntb-note', {
        text: '口径：净流向 = 主动买入 − 主动卖出（后台聚合 17 只汇金核心宽基 ETF）；点上方瀑布条或列表行均可看近 30 日走势。',
      }),
    ]);

    this.broadDom = {
      winLabel, heroStamp, heroNet, heroSignal, heroAmt,
      scaleIn, scaleOut, scaleInTxt, scaleOutTxt, wfRowsEl, sortBtn, rowsEl,
    };
    this.listEl.appendChild(h('div.ntb-wrap', {}, [heroCard, wfCard, listCard]));
    this.listEl.appendChild(this.mountDist());
  }

  scheduleBroadPaint() {
    if (this.broadRaf) return;
    this.broadRaf = requestAnimationFrame(() => {
      this.broadRaf = 0;
      if (!this.active) return;
      if (this.viewMode === 'broad') this.paintBroad();
      this.paintDetail();
      this.setStatus(this.liveText());
    });
  }

  /**
   * 从已缓存的报价 / 实时资金流 / 日频历史 / K 线，合成 6 大宽基及合计的近 30 交易日数据。
   * 全部使用真实接口返回并统一日期对齐，不写任何假数据。
   */
  buildBroadDataset() {
    const todayLiveDate = (() => {
      for (const id of [...BROAD_ETFS, ...BROAD_INDICES]) {
        const d = parseQuoteDate(this.quotes.get(id)?.time);
        if (d) return d;
      }
      return '';
    })();

    // 从历史资金流 & 指数日线收集交易日历
    const dateSet = new Set();
    for (const id of BROAD_ETFS) {
      const rows = this.flows.get(id)?.rows;
      if (Array.isArray(rows)) {
        for (const r of rows) if (r?.date) dateSet.add(r.date);
      }
    }
    if (!dateSet.size) {
      for (const idx of BROAD_INDICES) {
        const bars = this.kbars.get(idx);
        if (Array.isArray(bars)) {
          for (const b of bars.slice(-30)) if (b?.date) dateSet.add(b.date);
        }
      }
    }
    if (todayLiveDate && (this.liveFlow.size > 0 || this.quotes.size > 0)) {
      dateSet.add(todayLiveDate);
    }

    const dates = [...dateSet].sort().slice(-30);

    // 预构建每只 ETF 的按日索引：flowByDate / amtByDate
    const etfMaps = new Map();
    for (const id of BROAD_ETFS) {
      const fMap = new Map();
      const rows = this.flows.get(id)?.rows;
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r?.date && Number.isFinite(r.net)) fMap.set(r.date, r.net);
        }
      }
      const aMap = new Map();
      const bars = this.kbars.get(id);
      if (Array.isArray(bars)) {
        for (const b of bars) {
          if (b?.date && Number.isFinite(b.volume) && Number.isFinite(b.close)) {
            aMap.set(b.date, b.volume * 100 * b.close);
          }
        }
      }
      if (todayLiveDate) {
        const lv = this.liveFlow.get(id);
        if (lv && Number.isFinite(lv.net)) fMap.set(todayLiveDate, lv.net);
        const q = this.quotes.get(id);
        if (q && q.valid && Number.isFinite(q.amount) && q.amount > 0) aMap.set(todayLiveDate, q.amount);
      }
      etfMaps.set(id, { fMap, aMap });
    }

    const series = {};
    const groupRows = [];

    for (const g of BROAD_GROUPS) {
      const days = [];
      for (const d of dates) {
        let net = 0, hasNet = false;
        let amt = 0, hasAmt = false;
        for (const id of g.etfs) {
          const m = etfMaps.get(id);
          if (m.fMap.has(d)) { net += m.fMap.get(d); hasNet = true; }
          if (m.aMap.has(d)) { amt += m.aMap.get(d); hasAmt = true; }
        }
        if (hasNet || hasAmt) {
          days.push({ date: d, net: hasNet ? net : NaN, amt: hasAmt ? amt : NaN });
        }
      }

      series[g.key] = {
        key: g.key,
        name: g.name,
        scope: `聚合 ${g.etfs.length} 只汇金核心 ETF：${g.etfs.map(codeText).join(' / ')}（每日 流入 − 流出）`,
        days,
      };
      groupRows.push({ group: g, days });
    }

    // 合成六大宽基合计每日序列
    const allDays = [];
    for (const d of dates) {
      let net = 0, hasNet = false;
      let amt = 0, hasAmt = false;
      for (const gr of groupRows) {
        const hit = gr.days.find(x => x.date === d);
        if (!hit) continue;
        if (Number.isFinite(hit.net)) { net += hit.net; hasNet = true; }
        if (Number.isFinite(hit.amt)) { amt += hit.amt; hasAmt = true; }
      }
      if (hasNet || hasAmt) allDays.push({ date: d, net: hasNet ? net : NaN, amt: hasAmt ? amt : NaN });
    }
    series.all = {
      key: 'all',
      name: '六大宽基合计',
      scope: `聚合全部 6 大宽基 · ${BROAD_ETFS.length} 只中央汇金核心 ETF（每日 流入 − 流出）`,
      days: allDays,
    };

    return {
      keys: ['all', ...BROAD_GROUPS.map(g => g.key)],
      dates,
      todayLiveDate,
      series,
      groupRows,
    };
  }

  /** 按当前窗口提取宽基列表行指标 */
  windowMetrics(group, days, win) {
    const idxQ = this.quotes.get(group.idx);
    const idxBars = this.kbars.get(group.idx);
    const hasBars = Array.isArray(idxBars) && idxBars.length >= 2;

    let subDays = [];
    if (win === 'today') subDays = days.slice(-1);
    else if (win === 'yest') subDays = days.slice(-2, -1);
    else {
      const n = BROAD_WINDOWS.find(w => w.key === win)?.days || 1;
      subDays = days.slice(-n);
    }

    const netVals = subDays.filter(d => Number.isFinite(d.net)).map(d => d.net);
    let net = netVals.length ? netVals.reduce((s, v) => s + v, 0) : NaN;
    if (win === 'today' && !Number.isFinite(net)) {
      let liveNet = 0, cnt = 0;
      for (const id of group.etfs) {
        const lv = this.liveFlow.get(id);
        if (lv && Number.isFinite(lv.net)) { liveNet += lv.net; cnt++; }
      }
      if (cnt > 0) net = liveNet;
    }

    const amtVals = subDays.filter(d => Number.isFinite(d.amt)).map(d => d.amt);
    let amt = amtVals.length ? amtVals.reduce((s, v) => s + v, 0) : NaN;
    if (win === 'today') {
      let liveAmt = 0, cnt = 0;
      for (const id of group.etfs) {
        const q = this.quotes.get(id);
        if (q && q.valid && Number.isFinite(q.amount) && q.amount > 0) { liveAmt += q.amount; cnt++; }
      }
      if (cnt > 0) amt = liveAmt;
    }

    // 相对近期日均成交额的量能倍数
    let volx = NaN;
    const baseSlice = days.slice(-7, -2).filter(d => Number.isFinite(d.amt) && d.amt > 0);
    const fallbackBase = days.filter(d => Number.isFinite(d.amt) && d.amt > 0);
    const baseArr = baseSlice.length >= 3 ? baseSlice : fallbackBase.slice(-5);
    if (Number.isFinite(amt) && amt > 0 && baseArr.length > 0 && subDays.length > 0) {
      const avgDaily = baseArr.reduce((s, d) => s + d.amt, 0) / baseArr.length;
      if (avgDaily > 0) volx = amt / (avgDaily * subDays.length);
    }

    // 对应指数涨跌幅
    let pct = NaN;
    if (win === 'today') {
      if (idxQ && idxQ.valid && Number.isFinite(idxQ.pct)) pct = idxQ.pct;
      else if (hasBars) {
        const b1 = idxBars[idxBars.length - 1], b0 = idxBars[idxBars.length - 2];
        if (b0.close > 0) pct = ((b1.close - b0.close) / b0.close) * 100;
      }
    } else if (win === 'yest' && idxBars && idxBars.length >= 3) {
      const b1 = idxBars[idxBars.length - 2], b0 = idxBars[idxBars.length - 3];
      if (b0.close > 0) pct = ((b1.close - b0.close) / b0.close) * 100;
    } else if (hasBars) {
      const n = BROAD_WINDOWS.find(w => w.key === win)?.days || 5;
      const baseIdx = Math.max(0, idxBars.length - 1 - n);
      const baseClose = idxBars[baseIdx]?.close;
      const curClose = (idxQ && idxQ.valid && idxQ.price > 0) ? idxQ.price : idxBars[idxBars.length - 1].close;
      if (baseClose > 0 && curClose > 0) pct = ((curClose - baseClose) / baseClose) * 100;
    }

    return {
      key: group.key,
      name: group.name,
      tag: group.tag,
      net,
      amt,
      volx,
      pct,
      streak: calcStreak(days),
    };
  }

  paintBroad() {
    if (this.viewMode !== 'broad' || !this.broadDom) return;
    const dom = this.broadDom;
    const ds = this.buildBroadDataset();
    const win = this.broadWin;
    const winLabel = BROAD_WINDOWS.find(w => w.key === win)?.label || '今日';
    dom.winLabel.textContent = winLabel;

    let rows = ds.groupRows.map(gr => this.windowMetrics(gr.group, gr.days, win));
    const netReady = rows.filter(r => Number.isFinite(r.net));
    const amtReady = rows.filter(r => Number.isFinite(r.amt) && r.amt > 0);
    const sumNet = netReady.length ? netReady.reduce((s, r) => s + r.net, 0) : NaN;
    const sumAmt = amtReady.length ? amtReady.reduce((s, r) => s + r.amt, 0) : NaN;

    const inN = netReady.filter(r => r.net >= 0).length;
    const outN = netReady.length - inN;

    // 整体量能比
    const allDays = ds.series.all?.days || [];
    const winDaysCount = win === 'today' || win === 'yest' ? 1 : (BROAD_WINDOWS.find(w => w.key === win)?.days || 1);
    const baseSlice = allDays.slice(-7, -2).filter(d => Number.isFinite(d.amt) && d.amt > 0);
    const baseArr = baseSlice.length >= 3 ? baseSlice : allDays.filter(d => Number.isFinite(d.amt) && d.amt > 0).slice(-5);
    let totalVolx = NaN;
    if (Number.isFinite(sumAmt) && sumAmt > 0 && baseArr.length > 0) {
      const avgD = baseArr.reduce((s, d) => s + d.amt, 0) / baseArr.length;
      if (avgD > 0) totalVolx = sumAmt / (avgD * winDaysCount);
    }

    // 顶部状态时间戳
    if (this.flowLoading) {
      const done = BROAD_ETFS.filter(id => this.flows.has(id)).length;
      dom.heroStamp.textContent = `${winLabel} · 同步流向 ${done}/${BROAD_ETFS.length}`;
    } else if (win === 'today') {
      const t = this.liveAt ? new Date(this.liveAt).toTimeString().slice(0, 8) : (ds.todayLiveDate ? shortDate(ds.todayLiveDate) : '');
      dom.heroStamp.textContent = t ? `实时口径 · ${t}` : '今日实时口径';
    } else if (win === 'yest') {
      const yd = allDays.length >= 2 ? shortDate(allDays[allDays.length - 2].date) : '';
      dom.heroStamp.textContent = yd ? `昨日 · ${yd}` : '昨日口径';
    } else {
      dom.heroStamp.textContent = `${winLabel}累计 · 日频口径`;
    }

    // Hero 净流向大数字
    clear(dom.heroNet);
    if (Number.isFinite(sumNet)) {
      const { main, unit } = splitBig(sumNet);
      dom.heroNet.className = 'ntb-big num ' + (sumNet > 0 ? 'is-up' : sumNet < 0 ? 'is-dn' : '');
      dom.heroNet.appendChild(h('span', { text: main }));
      if (unit) dom.heroNet.appendChild(h('span.ntb-big__unit', { text: unit }));
    } else {
      dom.heroNet.className = 'ntb-big num';
      dom.heroNet.textContent = this.flowLoading ? '计算中…' : '--';
    }

    // 信号标签 & 成交额 & 多空天平
    let sigTxt = '等待数据', sigCls = '';
    if (Number.isFinite(sumNet)) {
      if (sumNet > 0 && Number.isFinite(totalVolx) && totalVolx >= 1.5 && inN >= 4) {
        sigTxt = '放量护盘'; sigCls = 'is-up';
      } else if (sumNet > 0 && inN >= 4) {
        sigTxt = '偏多净流入'; sigCls = 'is-up';
      } else if (sumNet > 0) {
        sigTxt = '结构偏多'; sigCls = 'is-up';
      } else if (sumNet < 0) {
        sigTxt = '弱势流出'; sigCls = 'is-dn';
      } else {
        sigTxt = '多空均衡';
      }
    }
    const volSuffix = Number.isFinite(totalVolx) ? ` · ${totalVolx.toFixed(2)}×` : '';
    dom.heroSignal.textContent = sigTxt + volSuffix;
    dom.heroSignal.className = 'ntb-signal ' + sigCls;
    dom.heroAmt.textContent = Number.isFinite(sumAmt)
      ? `总额 ${fmtSignedBig(sumAmt, 1).replace(/^\+/, '')}`
      : '总额 --';

    const pctIn = netReady.length ? Math.round((inN / netReady.length) * 100) : 50;
    dom.scaleIn.style.width = `${pctIn}%`;
    dom.scaleOut.style.width = `${100 - pctIn}%`;
    dom.scaleInTxt.textContent = netReady.length ? `净流入 ${inN} 大宽基` : '净流入 --';
    dom.scaleOutTxt.textContent = netReady.length ? `净流出 ${outN} 大宽基` : '净流出 --';

    // 排序按钮 & 瀑布对比 + 三列清单
    dom.sortBtn.textContent = this.sortMode === 'default' ? '按净额 ⇅' : '按净额 ✓';
    if (this.sortMode === 'net') {
      rows = [...rows].sort((a, b) => {
        const ha = Number.isFinite(a.net), hb = Number.isFinite(b.net);
        if (ha !== hb) return ha ? -1 : 1;
        return (b.net || 0) - (a.net || 0);
      });
    }

    const maxAbs = Math.max(1e6, ...netReady.map(r => Math.abs(r.net)));
    clear(dom.wfRowsEl);
    clear(dom.rowsEl);

    for (const r of rows) {
      const hasNet = Number.isFinite(r.net);
      const up = hasNet && r.net >= 0;
      const dirCls = hasNet ? (up ? 'is-up' : 'is-dn') : '';
      const pctCls = Number.isFinite(r.pct) ? dirClass(r.pct) : 'text-flat';
      const barPct = hasNet ? Math.min(48, Math.max(4, (Math.abs(r.net) / maxAbs) * 48)) : 0;

      const wfFill = hasNet && r.net !== 0
        ? h('i.ntb-wf-fill ' + dirCls, {
            style: up ? { left: '50%', width: barPct + '%' } : { right: '50%', width: barPct + '%' },
          })
        : null;

      dom.wfRowsEl.appendChild(h('button.ntb-wf-row', {
        type: 'button',
        onclick: () => this.openBroadDetail(r.key),
      }, [
        h('span.ntb-wf-name', { text: r.name }),
        h('div.ntb-wf-track', {}, [h('i.ntb-wf-axis'), wfFill]),
        h('span.ntb-wf-val.num ' + dirCls, { text: hasNet ? fmtSignedBig(r.net, 1) : '--' }),
      ]));

      const stTxt = r.streak.days > 0 ? `${r.streak.up ? '连入' : '连出'}${r.streak.days}d` : '';
      const stCls = r.streak.days > 0 ? (r.streak.up ? 'is-up' : 'is-dn') : '';
      const volxEl = Number.isFinite(r.volx) && r.volx >= 1.5
        ? h('span.ntb-volx.is-hot', { text: `${r.volx.toFixed(2)}×` })
        : null;

      dom.rowsEl.appendChild(h('button.ntb-row.ntb-row--b', {
        type: 'button',
        onclick: () => this.openBroadDetail(r.key),
      }, [
        h('div.ntb-row__l', {}, [
          h('i.ntb-row__bar ' + dirCls),
          h('div.ntb-row__b-info', {}, [
            h('span.ntb-row__name', { text: r.name }),
            stTxt ? h('span.ntb-streak.ntb-streak--inline.num ' + stCls, { text: stTxt }) : null,
            volxEl,
          ]),
        ]),
        h('div.ntb-row__b-right.num', {}, [
          h('span.ntb-row__b-pct ' + pctCls, { text: Number.isFinite(r.pct) ? fmtPct(r.pct) : '--' }),
          h('span.ntb-row__net.ntb-row__b-net ' + dirCls, { text: hasNet ? fmtSignedBig(r.net, 1) : '--' }),
          h('span.ntb-row__chev', { text: '›' }),
        ]),
      ]));
    }
  }

  /* ---------------- 宽基近 30 日趋势详情页 ---------------- */

  ensureDetail() {
    if (this.detailPanel) return this.detailPanel;
    this.detailPanel = new NTeamDetail({
      onClose: () => this.closeDetail(),
    });
    return this.detailPanel;
  }

  openBroadDetail(key = 'all') {
    const ds = this.buildBroadDataset();
    this.ensureDetail().show(key, ds, { loading: this.flowLoading || this.kLoading });
    const needFlows = BROAD_ETFS.some(id => !this.flows.has(id));
    if (needFlows) this.loadFlows();
    if (this.kbars.size < BROAD_ETFS.length) this.loadKlines();
  }

  paintDetail() {
    if (!this.detailPanel?.open) return;
    const ds = this.buildBroadDataset();
    this.detailPanel.update(ds, { loading: this.flowLoading || this.kLoading });
  }

  closeDetail() {
    this.detailPanel?.hide();
  }

  /* ---------------- 自选追踪池模式（保留原能力） ---------------- */

  buildCustom(items) {
    if (!this.listEl) return;
    clear(this.listEl);
    this.nodes.clear();

    if (!items.length) {
      this.listEl.appendChild(h('div.nte-empty', {}, [
        h('p.nte-empty__title', { text: '国家队自选清单还是空的喵' }),
        h('p.nte-empty__sub', { text: '去搜索页把想额外追踪的标的加进来，点右上「宽基」可随时回到六大宽基总览' }),
        h('button.btn.btn--primary', {
          type: 'button',
          text: '去添加',
          onclick: () => this.onAdd(),
        }),
      ]));
      this.listEl.appendChild(this.mountDist());
      return;
    }

    for (const item of items) {
      const sym = getSymbol(item.id);
      const row = h('div.row', {
        dataset: { id: item.id },
        class: item.kind === 'etf' ? 'row--etf' : '',
      });

      const del = h('button.row__del', {
        type: 'button',
        'aria-label': '从国家队删除',
        html: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">'
          + '<path d="M4 8h8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
        onpointerdown: e => e.stopPropagation(),
        onclick: e => { e.stopPropagation(); this.deleteItem(item); },
      });
      row.appendChild(del);

      const head = h('div.row__head', {}, [
        h('span.row__name', { text: item.name || sym.name }),
        h(`span.badge.${kindClass(sym).trim()}`, { text: kindLabel(sym) }),
      ]);

      const sub = h('div.row__sub');
      const main = h('div.row__main', {}, [head, sub]);

      const price = h('div.row__price', { text: '--' });
      const pct = h('span.pill.pill--flat', { text: '--' });
      const right = h('div.row__right', {}, [price, pct]);

      row.appendChild(main);
      row.appendChild(right);

      this.bindRow(row, item);
      this.listEl.appendChild(row);
      this.nodes.set(item.id, { row, price, pct, sub });
    }

    this.listEl.appendChild(h('button.row-add', {
      type: 'button',
      html: '<span class="row-add__ico">'
        + '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">'
        + '<ellipse cx="12" cy="16.4" rx="5.2" ry="4.3" fill="currentColor"/>'
        + '<ellipse cx="5.9" cy="11.1" rx="2.1" ry="2.5" fill="currentColor"/>'
        + '<ellipse cx="10.1" cy="7.2" rx="2.1" ry="2.6" fill="currentColor"/>'
        + '<ellipse cx="13.9" cy="7.2" rx="2.1" ry="2.6" fill="currentColor"/>'
        + '<ellipse cx="18.1" cy="11.1" rx="2.1" ry="2.5" fill="currentColor"/></svg>'
        + '</span><span>添加标的</span>',
      onclick: () => this.onAdd(),
    }));

    this.listEl.appendChild(this.mountDist());
  }

  mountDist() {
    if (!this.distSlot) {
      this.distSlot = h('div.dist-slot');
      this.dist = new Distribution(this.distSlot, { onOpen: id => this.onOpen(id) });
    }
    return this.distSlot;
  }

  deleteItem(item) {
    const taken = takeNTeam(item.id);
    if (!taken) return;
    const name = item.name || getSymbol(item.id).name;
    snackbar({
      text: `已删除「${name}」`,
      actionLabel: '撤销',
      onAction: () => {
        const res = addNTeam(taken.item);
        if (!res.ok) toast(res.reason || '撤销失败');
      },
    });
  }

  bindRow(row, item) {
    let timer = 0;
    let longPressed = false;
    let startX = 0, startY = 0, moved = false;
    const clearTimer = () => { clearTimeout(timer); timer = 0; };

    row.addEventListener('pointerdown', e => {
      longPressed = false; moved = false;
      startX = e.clientX; startY = e.clientY;
      clearTimer();
      if (this.editing) return;
      timer = setTimeout(async () => {
        longPressed = true;
        const act = await actionSheet({
          title: item.name,
          actions: [
            { label: '查看详情', value: 'open' },
            { label: '从国家队删除', value: 'remove', danger: true },
          ],
        });
        if (act === 'open') this.onOpen(item.id);
        else if (act === 'remove') this.deleteItem(item);
      }, 550);
    });
    row.addEventListener('pointermove', e => {
      if (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8) { moved = true; clearTimer(); }
    });
    row.addEventListener('pointerup', () => {
      clearTimer();
      if (this.editing) return;
      if (!longPressed && !moved) this.onOpen(item.id);
    });
    row.addEventListener('pointercancel', clearTimer);
    row.addEventListener('pointerleave', clearTimer);
  }

  /* ---------------- 行情 / 实时与历史资金流 ---------------- */

  activeQuoteIds() {
    const base = [...BROAD_INDICES, ...BROAD_ETFS];
    if (this.viewMode === 'custom') {
      return [...new Set([...base, ...this.nodes.keys()])];
    }
    return base;
  }

  activeFlowIds() {
    if (this.viewMode === 'custom') {
      return [...new Set([...BROAD_ETFS, ...getNTeam().map(it => it.id)])];
    }
    return BROAD_ETFS;
  }

  async refreshQuotes(force = false) {
    const ids = this.activeQuoteIds();
    this.refreshLiveFlow(force).catch(() => {});

    const map = await getQuotes(ids, force ? { maxAge: 0 } : undefined);
    if (!this.active) return;
    for (const [id, q] of map) this.quotes.set(id, q);

    if (this.viewMode === 'broad') {
      this.paintBroad();
    } else {
      this.paintCustom();
      this.paintSummary();
      this.paintSum();
    }
    this.paintDetail();
    this.setStatus(this.liveText());
  }

  async refreshLiveFlow(force = false) {
    const ids = this.activeFlowIds();
    if (!ids.length) return;
    const map = await getLiveFlow(ids, force ? { force: true } : undefined);
    if (!this.active || !map.size) return;
    for (const [id, v] of map) this.liveFlow.set(id, v);
    this.liveAt = Date.now();
    if (this.viewMode === 'broad') {
      this.paintBroad();
    } else {
      this.paintCustom();
      this.paintSummary();
      this.paintSum();
    }
    this.paintDetail();
  }

  netOf(id, flow) {
    const lv = this.liveFlow.get(id);
    if (lv && Number.isFinite(lv.net)) return lv.net;
    const today = flow?.stats?.today;
    return Number.isFinite(today?.net) ? today.net : NaN;
  }

  paintCustom() {
    for (const [id, node] of this.nodes) {
      const item = getSymbol(id);
      const q = this.quotes.get(id);
      const flow = this.flows.get(id);

      if (!q || !q.valid) {
        setText(node.price, '--');
        setText(node.pct, '--');
        node.pct.className = 'pill pill--flat';
        this.renderSub(node.sub, item, null, flow);
        continue;
      }
      const digits = Math.min(q.digits ?? item.digits ?? 2, 4);
      tickTo(node.price, q.price, v => fmtPrice(v, digits));
      tickTo(node.pct, q.pct, v => fmtPct(v));
      node.price.className = 'row__price ' + dirClass(q.pct);
      node.pct.className = 'pill ' + pillClass(q.pct);
      this.renderSub(node.sub, item, q, flow);
    }
  }

  renderSub(el, item, q, flow) {
    clear(el);
    el.appendChild(h('span', { text: codeText(item.id) }));

    if (item.kind === 'etf') {
      const net = this.netOf(item.id, flow);
      if (Number.isFinite(net)) {
        el.appendChild(h('span.row__sep', { text: '·' }));
        el.appendChild(h('span.row__flow ' + dirClass(net), { text: `净流入 ${fmtSignedBig(net)}` }));
      }
    } else if (q) {
      el.appendChild(h('span.row__sep', { text: '·' }));
      el.appendChild(h('span', { text: stateText(effectiveState(q, item.market)) }));
    }

    if (q && q.valid && q.volume > 0) {
      el.appendChild(h('span.row__sep', { text: '·' }));
      el.appendChild(h('span.row__vol', { text: `量 ${fmtVolume(q.volume)}` }));
    }
  }

  paintSummary() {
    if (!this.summaryEl || this.viewMode !== 'custom') return;
    const items = getNTeam();
    if (!items.length) { this.summaryEl.hidden = true; return; }

    let vol = 0, volN = 0;
    let flowSum = 0, flowN = 0;
    for (const it of items) {
      const q = this.quotes.get(it.id);
      if (q && q.valid && q.volume > 0) { vol += q.volume; volN++; }
      if (it.kind !== 'etf') continue;
      const f = this.flows.get(it.id);
      const net = this.netOf(it.id, f);
      if (Number.isFinite(net)) { flowSum += net; flowN++; }
    }

    this.volVal.textContent = vol > 0 ? fmtVolume(vol) : '--';
    this.volNote.textContent = volN ? `今日合计成交量 · ${volN}/${items.length} 只` : '今日合计成交量';

    if (flowN > 0) {
      this.flowVal.textContent = fmtSignedBig(flowSum);
      this.flowVal.className = 'nte-sum__val ' + dirClass(flowSum);
      this.flowNote.textContent = this.liveFlow.size > 0
        ? '资金量汇总 · ETF 净流入 · 实时'
        : '资金量汇总 · ETF 净流入';
    } else {
      this.flowVal.textContent = '--';
      this.flowVal.className = 'nte-sum__val';
      this.flowNote.textContent = '资金量汇总 · 暂无可统计的 ETF';
    }

    this.summaryEl.hidden = false;
  }

  /* ---------------- 自选池汇总比照（ntsum） ---------------- */

  ensureSum() {
    if (this.sumPanel) return this.sumPanel;
    this.sumPanel = new NTeamSum({
      onClose: () => this.closeSum(),
      onWin: () => this.paintSum(),
    });
    return this.sumPanel;
  }

  openSum(mode) {
    const items = getNTeam();
    if (!items.length) return;
    this.ensureSum().show(mode);
    if (this.kbars.size < items.length) this.loadKlines();
    this.paintSum();
  }

  closeSum() {
    this.sumPanel?.hide();
  }

  async loadKlines(force = false) {
    if (this.kLoading) {
      this._kPending = { force: !!(this._kPending?.force || force) };
      return;
    }
    const baseIds = [...BROAD_INDICES, ...BROAD_ETFS];
    const extraIds = this.viewMode === 'custom' ? getNTeam().map(it => it.id) : [];
    const queue = [...new Set([...baseIds, ...extraIds])].filter(id => force || !this.kbars.has(id));
    if (!queue.length) return;
    this.kLoading = true;
    const worker = async () => {
      while (queue.length) {
        if (!this.active) return;
        const id = queue.shift();
        try {
          const bars = await getKline(id, 'day');
          if (!this.active) return;
          this.kbars.set(id, Array.isArray(bars) && bars.length ? bars : null);
        } catch {
          if (!this.active) return;
          this.kbars.set(id, null);
        }
        if (this.viewMode === 'broad') this.scheduleBroadPaint();
        else this.paintSum();
      }
    };
    try {
      await Promise.all([worker(), worker(), worker(), worker()]);
    } finally {
      this.kLoading = false;
      if (this.viewMode === 'broad') this.scheduleBroadPaint();
      else this.paintSum();
      const pend = this._kPending;
      this._kPending = null;
      if (pend && this.active) this.loadKlines(pend.force);
    }
  }

  paintSum() {
    if (!this.sumPanel?.open) return;
    if (this.sumRaf) return;
    this.sumRaf = requestAnimationFrame(() => {
      this.sumRaf = 0;
      if (!this.sumPanel?.open) return;
      const { rows, meta } = this.sumData();
      this.sumPanel.update(rows, meta);
    });
  }

  sumData() {
    const mode = this.sumPanel?.mode || 'vol';
    const win = this.sumPanel?.win || 'd5';
    const items = getNTeam();

    let cal = [];
    for (const it of items) {
      const b = this.kbars.get(it.id);
      if (Array.isArray(b) && b.length > cal.length) cal = b.map(x => x.date);
    }

    const wantDays = win === 'today' || win === 'yesterday' ? 1 : (WIN_N[win] || 5);
    const dates = win === 'today'
      ? cal.slice(-1)
      : win === 'yesterday'
        ? cal.slice(-2, -1)
        : cal.slice(-wantDays);
    const today = localDate();

    const rows = [];
    for (const it of items) {
      const bars = (this.kbars.get(it.id) || [])
        .filter(b => b && b.date && Number.isFinite(b.close));
      const flowRows = this.flows.get(it.id)?.rows;
      const flow = Array.isArray(flowRows) ? flowRows : [];

      let value = NaN;
      let series = [];

      if (mode === 'vol') {
        const byDate = new Map(bars.map(b => [b.date, Number(b.volume) || 0]));
        series = dates.filter(d => byDate.has(d)).map(d => ({ date: d, v: byDate.get(d) }));
        if (series.length) value = series.reduce((s, d) => s + d.v, 0);

        if (win === 'today' && dates[0] === today) {
          const q = this.quotes.get(it.id);
          if (q && q.valid && q.volume > 0) {
            value = q.volume;
            series = [{ date: dates[0], v: q.volume }];
          }
        }
      } else {
        const byDate = new Map(flow.map(r => [r.date, Number(r.net) || 0]));
        series = dates.filter(d => byDate.has(d)).map(d => ({ date: d, v: byDate.get(d) }));
        if (series.length) value = series.reduce((s, d) => s + d.v, 0);

        if (win === 'today' && dates[0] === today) {
          const lv = this.liveFlow.get(it.id);
          if (lv && Number.isFinite(lv.net)) {
            value = lv.net;
            series = [{ date: dates[0], v: lv.net }];
          }
        }
      }

      rows.push({
        id: it.id,
        name: it.name || getSymbol(it.id).name,
        kind: it.kind,
        value,
        series,
        days: series.length,
        wantDays,
      });
    }

    return {
      rows,
      meta: {
        start: dates[0] || '',
        end: dates[dates.length - 1] || '',
        tradeDays: dates.length,
        loading: this.kLoading || this.flowLoading,
      },
    };
  }

  /* ---------------- 资金流序列加载 ---------------- */

  async loadFlows(force = false) {
    if (this.flowLoading) {
      this._flowPending = { force: !!(this._flowPending?.force || force) };
      return;
    }
    const ids = this.activeFlowIds();
    if (!ids.length) return;
    this.flowLoading = true;
    if (this.viewMode === 'broad') this.scheduleBroadPaint();
    try {
      for (const id of ids) {
        if (!this.active) break;
        const res = await getFlow(id, force ? { force: true } : undefined);
        if (!this.active) break;
        this.flows.set(id, res);
        if (this.viewMode === 'broad') {
          this.scheduleBroadPaint();
        } else {
          this.paintCustom();
          this.paintSummary();
          this.paintSum();
        }
        await new Promise(r => setTimeout(r, 60));
      }
    } finally {
      this.flowLoading = false;
      if (this.viewMode === 'broad') this.scheduleBroadPaint();
      else this.paintSum();
      const pend = this._flowPending;
      this._flowPending = null;
      if (pend && this.active) this.loadFlows(pend.force);
    }
  }

  scheduleFlowRefresh() {
    clearTimeout(this.flowTimer);
    this.flowTimer = setTimeout(async () => {
      if (!this.active) return;
      if (!document.hidden) await this.loadFlows(false);
      if (!this.active) return;
      this.scheduleFlowRefresh();
    }, 95_000);
  }

  scheduleQuotes() {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      if (!this.active) return;
      if (!document.hidden) await this.refreshQuotes(false);
      if (!this.active) return;
      this.scheduleQuotes();
    }, QUOTE_MS);
  }

  liveText() {
    if (this.viewMode === 'broad') return '6大宽基 · 17只ETF';
    const items = getNTeam();
    if (!items.length) return '自选为空';
    return `自选 ${items.length} 只`;
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.textContent = text;
  }

  repaintTheme() {
    this.paint();
    this.detailPanel?.repaintTheme();
  }

  repaint() {
    if (this.viewMode === 'broad') this.paintBroad();
    else this.paintCustom();
    this.paintDetail();
  }

  paint() { this.repaint(); }

  destroy() {
    this.stop();
    if (this.broadRaf) cancelAnimationFrame(this.broadRaf);
    if (this.sumRaf) cancelAnimationFrame(this.sumRaf);
    this.sumPanel?.destroy();
    this.detailPanel?.destroy();
    this.dist?.destroy?.();
    document.removeEventListener('visibilitychange', this.onVisible);
    this.unsubStore?.();
  }
}

const WIN_N = { d5: 5, d10: 10, d30: 30 };

function localDate(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
