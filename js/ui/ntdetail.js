/**
 * 国家队 · 宽基 ETF 近 30 日资金状况页（全屏覆盖层）
 *
 * 入口：点击主屏 Hero 汇总卡（「六大宽基合计」）或任一宽基指数行。
 * 功能：
 *  - 顶部横滑胶囊一键切换：六大合计 / 沪深300 / 上证50 / 中证500 / 中证1000 / 创业板指 / 科创50
 *  - 汇总磨砂卡：近 30 交易日累计净流向、流入/流出天数胜率条、6 档周期（今日/昨日/近5日/近10日/近20日/近30日）
 *  - 双模式趋势图：每日红绿柱 + MA5 折线 / 30 日累计净流曲线，支持触摸与悬停联动十字准线
 *  - 每日净流向明细列表（倒序），点行反向高亮图表
 */

import { h, clear } from '../util/dom.js';
import { fmtSignedBig, shortDate } from '../util/format.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 把正负人民币元数值拆成主数字与单位，供大字排版使用 */
function splitBigParts(v) {
  if (!Number.isFinite(v)) return { main: '--', unit: '' };
  if (v === 0) return { main: '0', unit: '' };
  const s = fmtSignedBig(v, 1);
  const m = /^([+-]?[\d.,]+)([^\d.,]*)$/.exec(s);
  return m ? { main: m[1], unit: m[2] || '' } : { main: s, unit: '' };
}

export class NTeamDetail {
  /**
   * @param {{onClose?:()=>void, onSelectKey?:(key:string)=>void}} [opt]
   */
  constructor(opt = {}) {
    this.onClose = opt.onClose || (() => {});
    this.onSelectKey = opt.onSelectKey || (() => {});

    this.activeKey = 'all';
    this.chartMode = 'bar';
    this.activeIdx = 0;
    this.dataset = null;
    this.meta = {};
    this._currentDays = [];
    this._svgRect = null;

    this.titleEl = h('div.ntd__title', { text: '' });
    this.badgeEl = h('span.ntd__badge', { text: '近30交易日' });

    const back = h('button.ntd__back', {
      type: 'button',
      'aria-label': '返回',
      html: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">'
        + '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" '
        + 'stroke-linecap="round" stroke-linejoin="round"/></svg><span>返回</span>',
      onclick: () => this.onClose(),
    });

    this.tabsEl = h('div.ntd__tabs');
    this.heroNetEl = h('div.ntd__big.num');
    this.winBadgeEl = h('span.ntd__win');
    this.inBarEl = h('div.ntd__bar-in');
    this.outBarEl = h('div.ntd__bar-out');
    this.daysTxtEl = h('div.ntd__days.num');
    this.kpisEl = h('div.ntd__kpis');
    this.scopeEl = h('div.ntd__scope');

    this.btnBar = h('button.ntd__seg-btn.is-on', {
      type: 'button',
      text: '每日柱状',
      onclick: () => this.setChartMode('bar'),
    });
    this.btnCum = h('button.ntd__seg-btn', {
      type: 'button',
      text: '累计曲线',
      onclick: () => this.setChartMode('cum'),
    });
    this.legendEl = h('div.ntd__legend');
    this.readoutEl = h('div.ntd__readout.num');

    this.svgEl = document.createElementNS(SVG_NS, 'svg');
    this.svgEl.setAttribute('viewBox', '0 0 360 162');
    this.svgEl.setAttribute('class', 'ntd__svg');

    this.listEl = h('div.ntd__list');
    this.listRows = [];

    this.bindChartPointer();

    this.bodyEl = h('div.ntd__body', {}, [
      this.tabsEl,
      h('section.ntd__card.ntd__hero', {}, [
        h('div.ntd__hero-top', {}, [
          h('div', {}, [
            h('div.ntd__sub', { text: '近 30 交易日累计净流向' }),
            this.heroNetEl,
          ]),
          this.winBadgeEl,
        ]),
        h('div.ntd__winwrap', {}, [
          h('div.ntd__track', {}, [this.inBarEl, this.outBarEl]),
          this.daysTxtEl,
        ]),
        this.kpisEl,
        this.scopeEl,
      ]),
      h('section.ntd__card', {}, [
        h('div.ntd__chart-head', {}, [
          h('div.ntd__card-title', { text: '近 30 日资金走势' }),
          h('div.ntd__seg', {}, [this.btnBar, this.btnCum]),
        ]),
        this.legendEl,
        this.readoutEl,
        this.svgEl,
      ]),
      h('section.ntd__card', {}, [
        h('div.ntd__chart-head', {}, [
          h('div.ntd__card-title', { text: '每日净流向明细' }),
          h('span.ntd__hint', { text: '点行联动上方图表' }),
        ]),
        this.listEl,
      ]),
    ]);

    this.el = h('div.ntd', { hidden: true }, [
      h('div.ntd__bar', {}, [back, this.titleEl, this.badgeEl]),
      this.bodyEl,
    ]);
    document.body.appendChild(this.el);

    this._onHash = () => {
      if (this.open) this.hide();
    };
    window.addEventListener('hashchange', this._onHash);
  }

  get open() {
    return !this.el.hidden;
  }

  show(key, dataset, meta = {}) {
    this.activeKey = key || 'all';
    this.dataset = dataset;
    this.meta = meta;
    this.activeIdx = -1;
    this.el.hidden = false;
    this.bodyEl.scrollTop = 0;
    this.render();
  }

  hide() {
    this.el.hidden = true;
  }

  update(dataset, meta = {}) {
    this.dataset = dataset;
    this.meta = meta;
    if (!this.open) return;
    this.render();
  }

  setChartMode(mode) {
    if (mode === this.chartMode) return;
    this.chartMode = mode;
    this.btnBar.classList.toggle('is-on', mode === 'bar');
    this.btnCum.classList.toggle('is-on', mode === 'cum');
    this.updateChartAndHighlight();
  }

  repaintTheme() {
    if (this.open) this.updateChartAndHighlight();
  }

  bindChartPointer() {
    const pick = e => {
      const days = this._currentDays;
      if (!days || !days.length) return;
      const rect = this.svgEl.getBoundingClientRect();
      if (!rect.width) return;
      const xSvg = ((e.clientX - rect.left) / rect.width) * 360;
      const padL = 8, plotW = 360 - 8 - 38;
      const rel = Math.max(0, Math.min(plotW - 0.001, xSvg - padL));
      const idx = Math.max(0, Math.min(days.length - 1, Math.floor((rel / plotW) * days.length)));
      if (idx !== this.activeIdx) {
        this.activeIdx = idx;
        this.updateChartAndHighlight();
      }
    };
    this.svgEl.addEventListener('pointerdown', e => pick(e));
    this.svgEl.addEventListener('pointermove', e => {
      if (e.pointerType === 'mouse' || e.buttons > 0) pick(e);
    });
  }

  render() {
    const seriesMap = this.dataset?.series;
    if (!seriesMap) return;
    const keys = this.dataset.keys || ['all'];
    if (!seriesMap[this.activeKey]) this.activeKey = 'all';
    const cur = seriesMap[this.activeKey];
    const days = Array.isArray(cur?.days) ? cur.days : [];
    this._currentDays = days;

    if (days.length && (this.activeIdx < 0 || this.activeIdx >= days.length)) {
      this.activeIdx = days.length - 1;
    }

    this.titleEl.textContent = `${cur?.name || '六大宽基合计'} · 近30日状况`;
    this.badgeEl.textContent = days.length ? `近${days.length}交易日` : (this.meta.loading ? '加载中…' : '暂无数据');
    this.scopeEl.textContent = cur?.scope || '';

    clear(this.tabsEl);
    for (const k of keys) {
      const s = seriesMap[k];
      if (!s) continue;
      const on = k === this.activeKey;
      const btn = h('button.ntd__tab' + (on ? '.is-on' : ''), {
        type: 'button',
        text: s.name,
        onclick: () => {
          if (this.activeKey === k) return;
          this.activeKey = k;
          this.activeIdx = -1;
          this.onSelectKey(k);
          this.render();
        },
      });
      this.tabsEl.appendChild(btn);
      if (on && btn.scrollIntoView) {
        requestAnimationFrame(() => btn.scrollIntoView({ inline: 'nearest', block: 'nearest' }));
      }
    }

    // 30日汇总指标 + 胜率条
    clear(this.heroNetEl);
    if (!days.length) {
      this.heroNetEl.textContent = this.meta.loading ? '加载中…' : '--';
      this.heroNetEl.className = 'ntd__big num';
      this.winBadgeEl.textContent = this.meta.loading ? '拉取中' : '--';
      this.winBadgeEl.className = 'ntd__win';
      this.inBarEl.style.width = '50%';
      this.outBarEl.style.width = '50%';
      clear(this.daysTxtEl);
      clear(this.kpisEl);
      clear(this.listEl);
      this.listEl.appendChild(h('div.ntd__empty', {
        text: this.meta.loading ? '正在汇总 17 只汇金核心 ETF 近 30 日资金流…' : '暂无历史资金流数据，请下拉刷新重试',
      }));
      this.svgEl.innerHTML = '';
      clear(this.readoutEl);
      return;
    }

    const validDays = days.filter(d => Number.isFinite(d.net));
    const sum30 = validDays.reduce((s, d) => s + d.net, 0);
    const { main, unit } = splitBigParts(sum30);
    this.heroNetEl.className = 'ntd__big num ' + (sum30 > 0 ? 'is-up' : sum30 < 0 ? 'is-dn' : '');
    this.heroNetEl.appendChild(h('span', { text: main }));
    if (unit) this.heroNetEl.appendChild(h('span.ntd__unit', { text: unit }));

    const inDays = validDays.filter(d => d.net >= 0).length;
    const outDays = validDays.length - inDays;
    const winPct = validDays.length ? Math.round((inDays / validDays.length) * 100) : 0;

    this.winBadgeEl.textContent = `净流入占 ${winPct}%`;
    this.winBadgeEl.className = 'ntd__win ' + (sum30 >= 0 ? 'is-up' : 'is-dn');
    this.inBarEl.style.width = `${winPct}%`;
    this.outBarEl.style.width = `${100 - winPct}%`;

    clear(this.daysTxtEl);
    this.daysTxtEl.appendChild(h('span.is-up', { text: `${inDays} 天净流入` }));
    this.daysTxtEl.appendChild(h('span.is-dn', { text: `${outDays} 天净流出` }));

    // 六档周期 KPI：今日 / 昨日 / 近5日 / 近10日 / 近20日 / 近30日
    const sliceStat = n => {
      const sub = days.slice(-n).filter(d => Number.isFinite(d.net));
      if (!sub.length) return { net: NaN, sub: '--' };
      const net = sub.reduce((a, b) => a + b.net, 0);
      const ic = sub.filter(d => d.net >= 0).length;
      return { net, sub: `${ic}入 · ${sub.length - ic}出` };
    };
    const todayD = days[days.length - 1];
    const yestD = days.length >= 2 ? days[days.length - 2] : null;
    const cards = [
      { label: '今日', val: todayD?.net, sub: todayD ? shortDate(todayD.date) : '--' },
      { label: '昨日', val: yestD?.net, sub: yestD ? shortDate(yestD.date) : '--' },
      { label: '近5日', ...sliceStat(5) },
      { label: '近10日', ...sliceStat(10) },
      { label: '近20日', ...sliceStat(20) },
      { label: '近30日', ...sliceStat(30) },
    ];
    clear(this.kpisEl);
    for (const c of cards) {
      const cls = Number.isFinite(c.val) ? (c.val > 0 ? 'is-up' : c.val < 0 ? 'is-dn' : '') : '';
      this.kpisEl.appendChild(h('div.ntd__kpi', {}, [
        h('div.ntd__kpi-k', { text: c.label }),
        h('div.ntd__kpi-v.num ' + cls, { text: Number.isFinite(c.val) ? fmtSignedBig(c.val, 1) : '--' }),
        h('div.ntd__kpi-s.num', { text: c.sub }),
      ]));
    }

    // 每日明细列表（最新在前）
    const maxAbs = Math.max(1, ...validDays.map(d => Math.abs(d.net)));
    clear(this.listEl);
    this.listRows = new Array(days.length);
    for (let i = days.length - 1; i >= 0; i--) {
      const d = days[i];
      const has = Number.isFinite(d.net);
      const up = has && d.net >= 0;
      const pct = has ? Math.min(50, Math.max(4, (Math.abs(d.net) / maxAbs) * 50)) : 0;

      const fill = has && d.net !== 0
        ? h('i.ntd__row-fill ' + (up ? 'is-up' : 'is-dn'), {
            style: up ? { left: '50%', width: pct + '%' } : { right: '50%', width: pct + '%' },
          })
        : null;

      const amtText = Number.isFinite(d.amt) && d.amt > 0 ? fmtSignedBig(d.amt, 0).replace(/^\+/, '') : '--';
      const row = h('button.ntd__row', {
        type: 'button',
        onclick: () => {
          this.activeIdx = i;
          this.updateChartAndHighlight();
        },
      }, [
        h('span.ntd__row-date.num', { text: shortDate(d.date) }),
        h('span.ntd__row-track', {}, [h('i.ntd__row-axis'), fill]),
        h('span.ntd__row-net.num ' + (has ? (up ? 'is-up' : 'is-dn') : ''), {
          text: has ? fmtSignedBig(d.net, 1) : '--',
        }),
        h('span.ntd__row-amt.num', { text: amtText }),
      ]);
      this.listEl.appendChild(row);
      this.listRows[i] = row;
    }

    this.updateChartAndHighlight();
  }

  updateChartAndHighlight() {
    const days = this._currentDays;
    if (!days || !days.length) return;
    if (this.activeIdx < 0 || this.activeIdx >= days.length) this.activeIdx = days.length - 1;

    this.btnBar.classList.toggle('is-on', this.chartMode === 'bar');
    this.btnCum.classList.toggle('is-on', this.chartMode === 'cum');

    const ma5 = days.map((_, i) => {
      const sub = days.slice(Math.max(0, i - 4), i + 1).filter(d => Number.isFinite(d.net));
      if (!sub.length) return 0;
      return sub.reduce((a, b) => a + b.net, 0) / sub.length;
    });
    let acc = 0;
    const cum = days.map(d => (acc += (Number.isFinite(d.net) ? d.net : 0)));

    clear(this.legendEl);
    if (this.chartMode === 'bar') {
      this.legendEl.appendChild(h('span.ntd__lg-item', {}, [h('i.ntd__lg-box.is-up'), h('span', { text: '净流入' })]));
      this.legendEl.appendChild(h('span.ntd__lg-item', {}, [h('i.ntd__lg-box.is-dn'), h('span', { text: '净流出' })]));
      this.legendEl.appendChild(h('span.ntd__lg-item', {}, [h('i.ntd__lg-line'), h('span', { text: 'MA5' })]));
    } else {
      const cls = cum[cum.length - 1] >= 0 ? 'is-up' : 'is-dn';
      this.legendEl.appendChild(h('span.ntd__lg-item', {}, [
        h('i.ntd__lg-line ' + cls),
        h('span', { text: `近 ${days.length} 日累计净流曲线` }),
      ]));
    }

    this.drawSvg(days, ma5, cum);

    const cur = days[this.activeIdx];
    const has = Number.isFinite(cur.net);
    const up = has && cur.net >= 0;
    const thirdLabel = this.chartMode === 'bar' ? 'MA5' : '累计';
    const thirdVal = this.chartMode === 'bar' ? ma5[this.activeIdx] : cum[this.activeIdx];
    const thirdCls = this.chartMode === 'bar' ? 'is-accent' : (thirdVal >= 0 ? 'is-up' : 'is-dn');
    const amtTxt = Number.isFinite(cur.amt) && cur.amt > 0 ? fmtSignedBig(cur.amt, 1).replace(/^\+/, '') : '--';

    clear(this.readoutEl);
    this.readoutEl.appendChild(h('span', {}, [document.createTextNode('日期 '), h('strong', { text: shortDate(cur.date) })]));
    this.readoutEl.appendChild(h('span', {}, [
      document.createTextNode('当日 '),
      h('strong.' + (has ? (up ? 'is-up' : 'is-dn') : ''), { text: has ? fmtSignedBig(cur.net, 1) : '--' }),
    ]));
    this.readoutEl.appendChild(h('span', {}, [
      document.createTextNode(thirdLabel + ' '),
      h('strong.' + thirdCls, { text: fmtSignedBig(thirdVal, 1) }),
    ]));
    this.readoutEl.appendChild(h('span', {}, [document.createTextNode('额 '), h('strong', { text: amtTxt })]));

    for (let i = 0; i < this.listRows.length; i++) {
      if (this.listRows[i]) this.listRows[i].classList.toggle('is-active', i === this.activeIdx);
    }
  }

  drawSvg(days, ma5, cum) {
    const W = 360, H = 162, padL = 8, padR = 40, padT = 14, padB = 22;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const step = plotW / days.length;
    const axisLabel = v => {
      if (v === 0) return '0';
      const s = fmtSignedBig(v, 0);
      return s;
    };

    let html = '';
    if (this.chartMode === 'bar') {
      const vals = days.map(d => (Number.isFinite(d.net) ? Math.abs(d.net) : 0));
      const maxAbs = Math.max(1e6, ...vals, ...ma5.map(Math.abs));
      const zeroY = padT + plotH / 2;
      const scaleY = (plotH / 2 - 4) / maxAbs;
      const barW = Math.max(4, step * 0.62);

      html += `
        <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2 3"/>
        <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${W - padR}" y2="${zeroY.toFixed(1)}" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="3 3"/>
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2 3"/>
        <text x="${W - 4}" y="${padT + 4}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${axisLabel(maxAbs)}</text>
        <text x="${W - 4}" y="${(zeroY + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">0</text>
        <text x="${W - 4}" y="${padT + plotH}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${axisLabel(-maxAbs)}</text>`;

      days.forEach((d, i) => {
        const cx = padL + i * step + step / 2;
        const v = Number.isFinite(d.net) ? d.net : 0;
        const hBar = Math.max(2, Math.abs(v) * scaleY);
        const y = v >= 0 ? zeroY - hBar : zeroY;
        const color = v >= 0 ? 'var(--up)' : 'var(--down)';
        const sel = i === this.activeIdx;
        html += `<g>
          ${sel ? `<rect x="${(cx - step / 2).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" rx="3" fill="var(--accent-weak)"/>
                   <line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${padT + plotH}" stroke="var(--accent)" stroke-opacity="0.45" stroke-dasharray="2 2"/>` : ''}
          <rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${hBar.toFixed(1)}" rx="2" fill="${color}" fill-opacity="${sel ? '1' : '0.82'}"/>
        </g>`;
      });

      const pts = ma5.map((v, i) => `${(padL + i * step + step / 2).toFixed(1)},${(zeroY - v * scaleY).toFixed(1)}`).join(' ');
      const ax = padL + this.activeIdx * step + step / 2;
      const ay = zeroY - ma5[this.activeIdx] * scaleY;
      html += `<polyline fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/>
               <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="3.2" fill="var(--bg-elev)" stroke="var(--accent)" stroke-width="1.8"/>`;
    } else {
      const minV = Math.min(0, ...cum), maxV = Math.max(0, ...cum);
      const span = Math.max(1e6, maxV - minV);
      const yOf = v => padT + ((maxV - v) / span) * plotH;
      const zeroY = yOf(0);
      const strokeCol = cum[cum.length - 1] >= 0 ? 'var(--up)' : 'var(--down)';

      html += `<defs><linearGradient id="ntdCumGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.02"/>
      </linearGradient></defs>
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2 3"/>
      <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${W - padR}" y2="${zeroY.toFixed(1)}" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="2 3"/>
      <text x="${W - 4}" y="${padT + 4}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${axisLabel(maxV)}</text>
      <text x="${W - 4}" y="${(zeroY + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">0</text>
      <text x="${W - 4}" y="${padT + plotH}" text-anchor="end" font-size="8.5" fill="currentColor" fill-opacity="0.5">${axisLabel(minV)}</text>`;

      const coords = cum.map((v, i) => [padL + i * step + step / 2, yOf(v)]);
      const poly = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const area = `${coords[0][0].toFixed(1)},${zeroY.toFixed(1)} ${poly} ${coords[coords.length - 1][0].toFixed(1)},${zeroY.toFixed(1)}`;
      const [ax, ay] = coords[this.activeIdx] || coords[coords.length - 1];
      html += `<polygon points="${area}" fill="url(#ntdCumGrad)"/>
               <polyline fill="none" stroke="${strokeCol}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${poly}"/>
               <line x1="${ax.toFixed(1)}" y1="${padT}" x2="${ax.toFixed(1)}" y2="${padT + plotH}" stroke="var(--accent)" stroke-opacity="0.55" stroke-dasharray="2 2"/>
               <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="4" fill="var(--bg-elev)" stroke="${strokeCol}" stroke-width="2.2"/>`;
    }

    const ticks = days.length <= 4
      ? days.map((_, i) => i)
      : [...new Set([0, Math.floor((days.length - 1) / 3), Math.floor(((days.length - 1) * 2) / 3), days.length - 1])];
    for (const i of ticks) {
      const cx = padL + i * step + step / 2;
      html += `<text x="${cx.toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="9" fill="currentColor" fill-opacity="0.55">${shortDate(days[i].date)}</text>`;
    }
    this.svgEl.innerHTML = html;
  }

  destroy() {
    window.removeEventListener('hashchange', this._onHash);
    this.el.remove();
  }
}
