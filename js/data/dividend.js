/**
 * 股息率（TTM）数据层
 *
 * 数据源：东方财富 datacenter 的「分红送配」报表 RPT_SHAREBONUS_DET，
 * 响应头 Access-Control-Allow-Origin: *，浏览器直连。
 *
 * 口径（与雪球 / 东财的「股息率 TTM」一致）：
 *   先按**报告期**取 TTM —— 找到该股最后一期已实施分红，再合并它往前
 *   12 个月内的各期，最后 ÷ 当前股价。
 * 每股派现 = Σ(PRETAX_BONUS_RMB / 10)，PRETAX_BONUS_RMB 是「每 10 股派现金额（含税）」。
 * 送股 / 转增不产生现金，不计入（BONUS_IT_RATIO / IT_RATIO 忽略）。
 *
 * 为什么不能按「除权日近 365 天」简单相加：银行改中期 + 年度两次派现后，
 * 12 个月里会落下 3 次（2025 中报、2025 年报、2026 中报），
 * 农业银行会被算成 5.06%，而全市场口径是 3.46%（0.13 + 0.1297，不含 2025 中报）。
 *
 * 两个出口：
 *   getDividend(id)        单只，详情页用
 *   getDividends(ids)      批量，区间明细页一次要几十只，逐只请求会把网络打满
 *
 * 批量走 datacenter 的 `in (...)` 过滤语法，实测 40 只 / 2 年窗口
 * 一次 20KB 上下、200ms 内就能全部取回，比逐只请求快一个数量级。
 *
 * 缓存只存「与股价无关」的每股派现 / 笔数 / 最新除权日，
 * 收益率在读取时用调用方给的现价现算——否则缓存里会冻结上一次的价格，
 * 而且批量路径（可能没有价格）与单只路径（有价格）会互相污染。
 */

import { getJSON } from './http.js';

const API = 'https://datacenter.eastmoney.com/securities/api/data/v1/get';
const TTL = 60 * 60 * 1000; // 股息数据日频，缓存 1 小时
/**
 * 取数窗口：报表到派现之间常隔几个月（年报 3 月披露、6~7 月才除权），
 * 要按「报告期」算 TTM 就得多要一年历史，否则最新一期的上一期拿不到。
 */
const FETCH_WINDOW = 730 * 24 * 3600 * 1000;
/** 兜底：极少数记录缺 REPORT_DATE，退回「除权日近 12 个月」判断 */
const EX_WINDOW = 365 * 24 * 3600 * 1000;
const CHUNK = 40; // 2 年窗口下每只约 4~8 条，40×8 仍在 pageSize 500 以内

/** @type {Map<string, {t:number, dps:number, count:number, date:string} | {t:number, none:true}>} */
const cache = new Map();

const isA = id => /^(sh|sz|bj)\d{6}$/.test(id);

/** yyyy-mm-dd（本地时区即可，只用于和除权日比大小） */
function dateStr(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 'YYYY-MM-DD' 往前推一年。报告期都是月末，直接减年不会有月末溢出问题 */
function yearBefore(s) {
  const [y, m, d] = String(s).split('-');
  const yy = Number(y) - 1;
  return Number.isFinite(yy) ? `${yy}-${m}-${d}` : '';
}

/** 缓存命中项 → 对外的 {yield, dps, count, date}；无分红返回 null */
function materialize(hit, price) {
  if (!hit || hit.none) return null;
  const p = Number(price);
  return {
    dps: hit.dps,
    count: hit.count,
    date: hit.date,
    yield: Number.isFinite(p) && p > 0 ? +((hit.dps / p) * 100).toFixed(2) : null,
  };
}

/**
 * 拉一批代码的分红记录，返回 Map<纯代码, {dps,count,date}>
 * 网络/解析失败返回 null（调用方据此决定「不写缓存」，避免把暂时性失败
 * 当成「这只票不分红」钉死在缓存里）
 */
async function fetchChunk(codes) {
  const cutoff = dateStr(Date.now() - FETCH_WINDOW);
  const inList = codes.map(c => `"${c}"`).join(',');
  // 两个条件并置：东财的 filter 语法是相邻括号做 AND
  const filter = `(SECURITY_CODE in (${inList}))(EX_DIVIDEND_DATE>='${cutoff}')`;

  const url = `${API}?reportName=RPT_SHAREBONUS_DET`
    + '&columns=SECURITY_CODE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB,ASSIGN_PROGRESS,REPORT_DATE'
    + '&pageNumber=1&pageSize=500&sortColumns=EX_DIVIDEND_DATE&sortTypes=-1'
    + `&filter=${encodeURIComponent(filter)}`;

  try {
    const json = await getJSON(url, { timeout: 10000, retries: 1 });
    if (json && (json.code === 9201 || (json.result === null && json.success === false))) {
      return new Map();
    }
    const rows = json?.result?.data;
    if (!Array.isArray(rows)) return null;

    const exCutoff = Date.now() - EX_WINDOW;
    /** @type {Map<string, Array<{report:string, ex:string, dps:number}>>} */
    const byCode = new Map();

    for (const r of rows) {
      // 只认「实施分配」；「预案」「股东大会通过」等尚未落地的现金不能算
      if (!String(r.ASSIGN_PROGRESS || '').includes('实施')) continue;

      const bonus10 = Number(r.PRETAX_BONUS_RMB);
      if (!Number.isFinite(bonus10) || bonus10 <= 0) continue;

      const code = String(r.SECURITY_CODE || '');
      const ex = String(r.EX_DIVIDEND_DATE || '').slice(0, 10);
      if (!code || !ex) continue;

      const list = byCode.get(code) || [];
      list.push({
        report: String(r.REPORT_DATE || '').slice(0, 10),
        ex,
        dps: bonus10 / 10,
      });
      byCode.set(code, list);
    }

    const out = new Map();
    for (const [code, list] of byCode) {
      // TTM 按「报告期」合并：定位最新一期，再把它往前 12 个月内的各期加总。
      // （不能按除权日 365 天全加——银行中期+年度一年派三次的时候会多算一期，
      //  农业银行会从 3.46% 被算成 5.06%）
      const reports = list.map(x => x.report).filter(Boolean).sort();
      const latest = reports[reports.length - 1];

      // 以最新除权日判断近一年是否仍在派现（用报告期会在次次年 4~7 月误杀年报单次分红股）
      const latestEx = list.map(x => x.ex).filter(Boolean).sort().pop();
      if (latestEx) {
        const ageDays = (Date.now() - new Date(latestEx.replace(/-/g, '/')).getTime()) / 86400000;
        if (!Number.isFinite(ageDays) || ageDays > 460) continue;
      }

      const start = latest ? yearBefore(latest) : '';

      let dps = 0;
      let count = 0;
      let date = '';
      for (const it of list) {
        const keep = (start && it.report)
          ? it.report > start
          : new Date(it.ex.replace(/-/g, '/')).getTime() >= exCutoff;
        if (!keep) continue;
        dps += it.dps;
        count += 1;
        if (it.ex > date) date = it.ex;
      }
      if (!count) continue;
      out.set(code, { dps, count, date });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 批量取股息率（TTM）。
 * @param {string[]} ids 腾讯 code（sh600519 / sz000001）
 * @param {{prices?: Map<string,number>|Record<string,number>}} [opt]
 * @returns {Promise<Map<string, ({yield:number|null, dps:number, count:number, date:string}|null)>>}
 *   值 null = 近 12 个月没有已实施分红；键不存在 = 这次没取到（网络失败），可稍后重试
 */
export async function getDividends(ids, opt = {}) {
  const out = new Map();
  const list = [...new Set((ids || []).filter(isA))];
  if (!list.length) return out;

  const prices = opt.prices || {};
  const priceOf = id => (prices instanceof Map ? prices.get(id) : prices[id]);

  const now = Date.now();
  const todo = [];
  for (const id of list) {
    const hit = cache.get(id);
    if (hit && now - hit.t < TTL) out.set(id, materialize(hit, priceOf(id)));
    else todo.push(id);
  }
  if (!todo.length) return out;

  const chunks = [];
  for (let i = 0; i < todo.length; i += CHUNK) chunks.push(todo.slice(i, i + CHUNK));

  await Promise.all(chunks.map(async chunk => {
    const got = await fetchChunk(chunk.map(id => id.slice(2)));
    if (!got) return; // 整片失败：不写缓存、不塞结果，留给下次重试

    const t = Date.now();
    for (const id of chunk) {
      const acc = got.get(id.slice(2));
      if (acc && acc.count > 0) {
        const rec = { t, dps: +acc.dps.toFixed(4), count: acc.count, date: acc.date };
        cache.set(id, rec);
        out.set(id, materialize(rec, priceOf(id)));
      } else {
        // 负缓存：市场里不分红的票不少，别每次打开都重查一遍
        cache.set(id, { t, none: true });
        out.set(id, null);
      }
    }
  }));

  return out;
}

/**
 * 取一只 A 股的股息率（TTM）。
 * @param {string} id 腾讯 code（sh600519 / sz000001）
 * @param {{price?:number}} [opt] 当前价；不传则只给累计每股派现，由调用方算
 * @returns {Promise<{yield:number, dps:number, count:number, date:string}|null>}
 *   失败或非个股返回 null
 */
export async function getDividend(id, opt = {}) {
  if (!isA(id)) return null;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.t < TTL) return materialize(hit, opt.price);
  const m = await getDividends([id], { prices: { [id]: opt.price } });
  return m.has(id) ? m.get(id) : null;
}

/** 下拉刷新时清掉，让下次强制重取 */
export function invalidateDividend(id) {
  if (id) cache.delete(id);
  else cache.clear();
}
