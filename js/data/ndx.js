/**
 * 纳斯达克100 场内外全景
 *
 * 这份名单是「编译进包的静态原料」，不是运行时扫出来的：
 * 纯前端 PWA 没法在线上遍历几千只基金再判断跟踪哪条指数，所以先按
 * 基金全称里的「纳斯达克100 / 纳指100 / 纳斯达克」筛出候选，再用天天基金
 * 的 INDEXCODE 字段核对，只留下 INDEXCODE = NDX100 的份额（剔除了纳指科技、
 * 纳指生物科技和华宝纳斯达克精选这类主动基金）。
 *
 * 截至 2026-11 共 72 只份额：13 只场内（12 ETF + 1 LOF）、60 个场外份额
 * （含 161130 这只 LOF 的场外申购通道，所以两边有 1 只重叠）。
 *
 * 两个口径必须说清楚：
 *  1. 场内溢价 = 场内价 ÷ 基金最新单位净值 − 1。QDII 的净值是 T+1 披露的，
 *     不是交易所实时 IOPV；遇到隔夜大涨大跌，这个数会和真实估算净值有偏差。
 *     腾讯行情里自带溢价率字段，但我们仍用「价 ÷ 净值」现算，避免它和
 *     展示出来的净值对不上。
 *  2. 场外限额取天天基金「单日累计购买上限」。同一只基金在直销、银行、
 *     券商的上限可能不同，这里给的是天天基金代销口径。
 */

import { getQuotes } from './quotes.js';

/**
 * 场外状态与限额走「基金申购状态一览」的 JSONP 接口，而不是逐只查基金详情：
 *
 *   fundmobapi 的 FundMNNBasicInformation 在浏览器里会被风控拦成
 *   「网络繁忙」（Origin / Sec-Fetch 头一带上就 61136403），60 多个请求
 *   逐个失败，页面永远停在「查询中」。
 *
 *   Fund_JJJZ_Data.aspx 是天天基金申购状态页自己用的 JSONP，脚本注入不受
 *   CORS 与 Origin 检查影响；一次把 2.7 万只基金全拿回来，本地只筛纳指 100
 *   的 72 个代码。实测原始 4.2MB、gzip 约 490KB、约 3.5 秒。
 *
 * 代价是要在客户端解析 2.7 万行；换来的是「一次请求 + 全部字段」，
 * 比 72 个请求彼此限流可靠得多。筛选后只把 72 行写进 localStorage。
 */
/**
 * 注意 page 的语义是「页码, 每页条数」，不是「起始行, 结束行」。
 * 传 page=10001,10000 不会报错，而是静默返回第 1 页 —— 越界页码不会失败，
 * 只会给你重复数据，所以必须靠「本页条数 < 每页条数」判断到底。
 */
const TABLE_URL = (ts, page, limit, varName = 'reData') =>
  'https://fund.eastmoney.com/Data/Fund_JJJZ_Data.aspx'
  + `?t=8&page=${page},${limit}&js=${encodeURIComponent(varName)}&sort=fcode,asc&_=${ts}`;

let tableSeq = 0;

/**
 * 分片大小。
 *
 * 一次要 2.9MB，弱网/代理下很容易整包失败，而且失败了等于什么都没拿到。
 * 拆成 3 片后单片约 1MB，失败只影响那一片，可以单独重试；
 * 首片就挂则立即放弃，不会让用户干等三片。
 */
const CHUNK = 10000;

/**
 * 取数状态，供 UI 做诊断展示。
 * 报「取数失败」时用户能自己看到是超时、被拦还是返回空。
 */
export const tableStatus = {
  lastError: '',
  lastOkAt: 0,
  chunks: 0,
  rows: 0,
};

/** 申购状态/限额一天最多变几次，30 分钟缓存足够 */
const INFO_TTL = 30 * 60 * 1000;

/**
 * 全表单次下载的超时。
 *
 * 2.9MB 明文（gzip 约 490KB），东财平时 3~5 秒能返回；给 20 秒是留足慢网余量，
 * 又不至于卡住半分钟没反馈。超时后会自动重试一次，所以最坏等待约 41 秒。
 */
const TABLE_TIMEOUT = 20 * 1000;
const CACHE_KEY = 'stk.ndx.info.v2';

/* ==================== 场内：12 ETF + 1 LOF ==================== */

/**
 * series 指向对应的场外系列（没有场外份额的就留空）。
 * link 用来区分「ETF 联接」与「同门独立基金」——国泰 160213 不是 513100 的联接，
 * 只是同一家公司跟踪同一条指数的独立场外基金，标签不能写成「联接」。
 */
export const NDX_ETFS = [
  { code: '513100', id: 'sh513100', name: '纳指ETF国泰', short: '纳指ETF国泰', mgr: '国泰基金', kind: 'ETF', exch: '上交所', series: 'guotai', link: '同门' },
  { code: '513110', id: 'sh513110', name: '纳指ETF华泰柏瑞', short: '华泰柏瑞纳指', mgr: '华泰柏瑞基金', kind: 'ETF', exch: '上交所', series: 'huatai', link: '联接' },
  { code: '513300', id: 'sh513300', name: '纳斯达克ETF华夏', short: '纳指ETF华夏', mgr: '华夏基金', kind: 'ETF', exch: '上交所', series: 'huaxia', link: '联接' },
  { code: '513390', id: 'sh513390', name: '纳指100ETF博时', short: '纳指100ETF博时', mgr: '博时基金', kind: 'ETF', exch: '上交所', series: 'bosera', link: '联接' },
  { code: '513870', id: 'sh513870', name: '纳指ETF富国', short: '纳指ETF富国', mgr: '富国基金', kind: 'ETF', exch: '上交所', series: '', link: '' },
  { code: '159501', id: 'sz159501', name: '纳指ETF嘉实', short: '纳指ETF嘉实', mgr: '嘉实基金', kind: 'ETF', exch: '深交所', series: 'harvest', link: '联接' },
  { code: '159513', id: 'sz159513', name: '纳斯达克100ETF大成', short: '纳指100ETF大成', mgr: '大成基金', kind: 'ETF', exch: '深交所', series: 'dacheng', link: '联接' },
  { code: '159632', id: 'sz159632', name: '纳斯达克ETF华安', short: '纳指ETF华安', mgr: '华安基金', kind: 'ETF', exch: '深交所', series: 'huaan', link: '联接' },
  { code: '159659', id: 'sz159659', name: '纳斯达克100ETF招商', short: '纳指100ETF招商', mgr: '招商基金', kind: 'ETF', exch: '深交所', series: 'cmb', link: '联接' },
  { code: '159660', id: 'sz159660', name: '纳指ETF汇添富', short: '纳指ETF汇添富', mgr: '汇添富基金', kind: 'ETF', exch: '深交所', series: 'htf', link: '联接' },
  { code: '159696', id: 'sz159696', name: '纳指ETF易方达', short: '纳指ETF易方达', mgr: '易方达基金', kind: 'ETF', exch: '深交所', series: 'efund', link: '联接' },
  { code: '159941', id: 'sz159941', name: '纳指ETF广发', short: '纳指ETF广发', mgr: '广发基金', kind: 'ETF', exch: '深交所', series: 'gf', link: '联接' },
  { code: '161130', id: 'sz161130', name: '纳斯达克100LOF', short: '纳指100LOF', mgr: '易方达基金', kind: 'LOF', exch: '深交所', series: 'efund', link: '本尊' },
];

/* ==================== 场外：17 个系列 / 60 个份额 ==================== */

/**
 * cls 直接写展示用的份额标签，不做二次推断：
 * 「A美元现汇」这种如果拆成字母 + 币种再拼，易方达的「A(美元现汇)」
 * 与汇添富的「美元现汇」就会拼出两种写法，列表里看着很乱。
 */
export const NDX_OTC_SERIES = [
  {
    key: 'wanjia', name: '万家纳斯达克100指数发起式(QDII)', short: '万家纳指100',
    mgr: '万家基金', etf: '', link: '',
    funds: [
      { code: '019441', cls: 'A', ccy: 'CNY' },
      { code: '019442', cls: 'C', ccy: 'CNY' },
    ],
  },
  {
    key: 'huaxia', name: '华夏纳斯达克100ETF发起式联接(QDII)', short: '华夏纳指100联接',
    mgr: '华夏基金', etf: '513300', link: '联接',
    funds: [
      { code: '015299', cls: 'A', ccy: 'CNY' },
      { code: '015300', cls: 'C', ccy: 'CNY' },
      { code: '015518', cls: 'A美元', ccy: 'USD' },
    ],
  },
  {
    key: 'huaan', name: '华安纳斯达克100ETF联接(QDII)', short: '华安纳指100联接',
    mgr: '华安基金', etf: '159632', link: '联接',
    funds: [
      { code: '040046', cls: 'A', ccy: 'CNY' },
      { code: '014978', cls: 'C', ccy: 'CNY' },
      { code: '040048', cls: 'A美元现汇', ccy: 'USD' },
      { code: '040047', cls: 'A美元现钞', ccy: 'USD' },
    ],
  },
  {
    key: 'huatai', name: '华泰柏瑞纳斯达克100ETF发起式联接(QDII)', short: '华泰柏瑞纳指100联接',
    mgr: '华泰柏瑞基金', etf: '513110', link: '联接',
    funds: [
      { code: '019524', cls: 'A', ccy: 'CNY' },
      { code: '019525', cls: 'C', ccy: 'CNY' },
      { code: '022664', cls: 'I', ccy: 'CNY' },
    ],
  },
  {
    key: 'nanfang', name: '南方纳斯达克100指数发起(QDII)', short: '南方纳指100',
    mgr: '南方基金', etf: '', link: '',
    funds: [
      { code: '016452', cls: 'A', ccy: 'CNY' },
      { code: '016453', cls: 'C', ccy: 'CNY' },
      { code: '021000', cls: 'I', ccy: 'CNY' },
    ],
  },
  {
    key: 'bosera', name: '博时纳斯达克100ETF发起式联接(QDII)', short: '博时纳指100联接',
    mgr: '博时基金', etf: '513390', link: '联接',
    funds: [
      { code: '016055', cls: 'A人民币', ccy: 'CNY' },
      { code: '016057', cls: 'C人民币', ccy: 'CNY' },
      { code: '024237', cls: 'I人民币', ccy: 'CNY' },
      { code: '016056', cls: 'A美元现汇', ccy: 'USD' },
      { code: '016058', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'harvest', name: '嘉实纳斯达克100ETF发起联接(QDII)', short: '嘉实纳指100联接',
    mgr: '嘉实基金', etf: '159501', link: '联接',
    funds: [
      { code: '016532', cls: 'A人民币', ccy: 'CNY' },
      { code: '016533', cls: 'C人民币', ccy: 'CNY' },
      { code: '021838', cls: 'I人民币', ccy: 'CNY' },
      { code: '016534', cls: 'A美元现汇', ccy: 'USD' },
      { code: '016535', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'guotai', name: '国泰纳斯达克100指数', short: '国泰纳指100',
    mgr: '国泰基金', etf: '513100', link: '同门',
    funds: [
      { code: '160213', cls: '单一份额', ccy: 'CNY' },
    ],
  },
  {
    key: 'dacheng', name: '大成纳斯达克100ETF联接(QDII)', short: '大成纳指100联接',
    mgr: '大成基金', etf: '159513', link: '联接',
    funds: [
      { code: '000834', cls: 'A', ccy: 'CNY' },
      { code: '008971', cls: 'C', ccy: 'CNY' },
    ],
  },
  {
    key: 'tianhong', name: '天弘纳斯达克100指数发起(QDII)', short: '天弘纳指100',
    mgr: '天弘基金', etf: '', link: '',
    funds: [
      { code: '018043', cls: 'A', ccy: 'CNY' },
      { code: '018044', cls: 'C', ccy: 'CNY' },
      { code: '022525', cls: 'D', ccy: 'CNY' },
    ],
  },
  {
    key: 'baoying', name: '宝盈纳斯达克100指数发起(QDII)', short: '宝盈纳指100',
    mgr: '宝盈基金', etf: '', link: '',
    funds: [
      { code: '019736', cls: 'A人民币', ccy: 'CNY' },
      { code: '019737', cls: 'C人民币', ccy: 'CNY' },
      { code: '019738', cls: 'A美元现汇', ccy: 'USD' },
      { code: '019739', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'gf', name: '广发纳斯达克100ETF联接(QDII)', short: '广发纳指100联接',
    mgr: '广发基金', etf: '159941', link: '联接',
    funds: [
      { code: '270042', cls: 'A人民币', ccy: 'CNY' },
      { code: '006479', cls: 'C人民币', ccy: 'CNY' },
      { code: '021778', cls: 'F人民币', ccy: 'CNY' },
      { code: '000055', cls: 'A美元', ccy: 'USD' },
      { code: '006480', cls: 'C美元', ccy: 'USD' },
    ],
  },
  {
    key: 'ccb', name: '建信纳斯达克100指数(QDII)', short: '建信纳指100',
    mgr: '建信基金', etf: '', link: '',
    funds: [
      { code: '539001', cls: 'A人民币', ccy: 'CNY' },
      { code: '012752', cls: 'C人民币', ccy: 'CNY' },
      { code: '023422', cls: 'D人民币', ccy: 'CNY' },
      { code: '012751', cls: 'A美元现汇', ccy: 'USD' },
      { code: '012753', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'cmb', name: '招商纳斯达克100ETF发起式联接(QDII)', short: '招商纳指100联接',
    mgr: '招商基金', etf: '159659', link: '联接',
    funds: [
      { code: '019547', cls: 'A', ccy: 'CNY' },
      { code: '019548', cls: 'C', ccy: 'CNY' },
    ],
  },
  {
    key: 'morgan', name: '摩根纳斯达克100指数(QDII)', short: '摩根纳指100',
    mgr: '摩根基金', etf: '', link: '',
    funds: [
      { code: '019172', cls: 'A人民币', ccy: 'CNY' },
      { code: '019173', cls: 'C人民币', ccy: 'CNY' },
      { code: '019174', cls: 'A美元现汇', ccy: 'USD' },
      { code: '019175', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'efund', name: '易方达纳斯达克100ETF联接(QDII-LOF)', short: '易方达纳指100联接(LOF)',
    mgr: '易方达基金', etf: '159696', link: '联接',
    funds: [
      { code: '161130', cls: 'A人民币', ccy: 'CNY', listed: true },
      { code: '012870', cls: 'C人民币', ccy: 'CNY' },
      { code: '003722', cls: 'A美元现汇', ccy: 'USD' },
      { code: '012871', cls: 'C美元现汇', ccy: 'USD' },
    ],
  },
  {
    key: 'htf', name: '汇添富纳斯达克100ETF发起式联接(QDII)', short: '汇添富纳指100联接',
    mgr: '汇添富基金', etf: '159660', link: '联接',
    funds: [
      { code: '018966', cls: 'A人民币', ccy: 'CNY' },
      { code: '018967', cls: 'C人民币', ccy: 'CNY' },
      { code: '021773', cls: 'E人民币', ccy: 'CNY' },
      { code: '018968', cls: '美元现汇', ccy: 'USD' },
      { code: '018969', cls: '美元现钞', ccy: 'USD' },
    ],
  },
];

/** 系列 → 其中的份额，展开时把系列字段带进去，UI 不用再查一次 */
export const NDX_OTC_ALL = NDX_OTC_SERIES.flatMap(s =>
  s.funds.map(f => ({ ...f, series: s })));

/** 全部代码（含两边重叠的 161130，去重后 72 个） */
export const NDX_ALL_CODES = [...new Set([
  ...NDX_ETFS.map(x => x.code),
  ...NDX_OTC_ALL.map(x => x.code),
])];

/* ==================== 多周期跟踪误差 ==================== */

/**
 * 近 1 月 / 近 1 季 / 近 1 年 的年化跟踪误差（%），脚本生成，别手改。
 * 生成命令：python scripts/gen-ndx-te.py
 *
 * 天天基金只披露单一「年化跟踪误差」，没有月/季分项，所以这三个值
 * 是从净值序列与纳斯达克100 指数现算的：日频跟踪偏离度的标准差 × √250，
 * 窗口分别为 21 / 63 / 250 个交易日，并用 MAD×3 剔除净值滞后的假偏离。
 *
 * 对标：513100 算出来 1.01%，天天基金官方年化值也是 1.01%；
 * 8 只抽样里 6 只差 <0.1 个百分点，513300 / 019172 因历史错位较多差 0.3~0.5。
 * 月/季/年三个值同源同算法，横向比较可靠；跨基金与官方值对比时留个余量。
 */
export const NDX_TE_DATE = '2026-10-28';
export const NDX_TE_SPAN = { m: 21, q: 63, y: 250 };
export const NDX_TE = {
  '000055': { m: 0.12, q: 0.24, y: 0.31 },
  '000834': { m: 0.8, q: 0.66, y: 0.96 },
  '003722': { m: 1.31, q: 1.09, y: 1.1 },
  '006479': { m: 0.72, q: 0.67, y: 1.0 },
  '006480': { m: 0.17, q: 0.25, y: 0.32 },
  '008971': { m: 0.83, q: 0.66, y: 0.96 },
  '012751': { m: 2.66, q: 1.86, y: 1.77 },
  '012752': { m: 2.75, q: 2.15, y: 1.99 },
  '012753': { m: 2.61, q: 1.83, y: 1.77 },
  '012870': { m: 1.48, q: 1.36, y: 1.45 },
  '012871': { m: 1.28, q: 1.08, y: 1.05 },
  '014978': { m: 0.8, q: 0.7, y: 0.95 },
  '015299': { m: 1.82, q: 1.73, y: 2.35 },
  '015300': { m: 1.84, q: 1.74, y: 2.32 },
  '015518': { m: 1.47, q: 1.16, y: 1.04 },
  '016055': { m: 1.67, q: 1.42, y: 1.46 },
  '016056': { m: 1.36, q: 1.09, y: 1.05 },
  '016057': { m: 1.69, q: 1.42, y: 1.45 },
  '016058': { m: 1.55, q: 1.14, y: 1.02 },
  '016452': { m: 1.34, q: 1.22, y: 1.39 },
  '016453': { m: 1.34, q: 1.22, y: 1.39 },
  '016532': { m: 1.48, q: 1.36, y: 1.45 },
  '016533': { m: 1.48, q: 1.36, y: 1.46 },
  '016534': { m: 1.31, q: 1.12, y: 1.09 },
  '016535': { m: 1.36, q: 1.13, y: 1.12 },
  '018043': { m: 1.54, q: 1.4, y: 1.41 },
  '018044': { m: 1.54, q: 1.4, y: 1.42 },
  '018966': { m: 1.5, q: 1.56, y: 1.52 },
  '018967': { m: 1.52, q: 1.57, y: 1.58 },
  '018968': { m: 1.36, q: 1.25, y: 1.21 },
  '018969': { m: 1.37, q: 1.35, y: 1.24 },
  '019172': { m: 1.77, q: 1.76, y: 1.75 },
  '019173': { m: 1.78, q: 1.76, y: 1.72 },
  '019174': { m: 1.59, q: 1.48, y: 1.34 },
  '019175': { m: 1.57, q: 1.48, y: 1.32 },
  '019441': { m: 1.89, q: 1.51, y: 1.58 },
  '019442': { m: 1.5, q: 1.51, y: 1.58 },
  '019524': { m: 1.39, q: 1.48, y: 1.49 },
  '019525': { m: 1.69, q: 1.47, y: 1.5 },
  '019547': { m: 2.34, q: 1.64, y: 1.68 },
  '019548': { m: 2.34, q: 1.64, y: 1.72 },
  '019736': { m: 1.65, q: 1.47, y: 1.56 },
  '019737': { m: 1.66, q: 1.48, y: 1.56 },
  '021000': { m: 1.34, q: 1.22, y: 1.4 },
  '021773': { m: 1.51, q: 1.57, y: 1.52 },
  '021778': { m: 0.72, q: 0.68, y: 1.0 },
  '021838': { m: 1.48, q: 1.36, y: 1.45 },
  '022525': { m: 1.57, q: 1.41, y: 1.42 },
  '022664': { m: 1.69, q: 1.48, y: 1.46 },
  '023422': { m: 2.73, q: 2.14, y: 2.0 },
  '024237': { m: 1.7, q: 1.42, y: 1.47 },
  '040046': { m: 0.79, q: 0.7, y: 0.95 },
  '040047': { m: 0.3, q: 0.29, y: 0.27 },
  '040048': { m: 0.3, q: 0.29, y: 0.27 },
  '159501': { m: 0.66, q: 0.65, y: 0.99 },
  '159513': { m: 0.67, q: 0.64, y: 0.95 },
  '159632': { m: 0.74, q: 0.67, y: 1.01 },
  '159659': { m: 0.72, q: 0.69, y: 1.07 },
  '159660': { m: 0.65, q: 0.65, y: 1.0 },
  '159696': { m: 0.65, q: 0.65, y: 0.97 },
  '159941': { m: 0.72, q: 0.68, y: 1.0 },
  '160213': { m: 0.99, q: 0.83, y: 1.15 },
  '161130': { m: 1.47, q: 1.35, y: 1.45 },
  '270042': { m: 0.71, q: 0.67, y: 1.0 },
  '513100': { m: 0.67, q: 0.65, y: 1.01 },
  '513110': { m: 0.7, q: 0.67, y: 0.98 },
  '513300': { m: 1.18, q: 1.15, y: 1.85 },
  '513390': { m: 0.7, q: 0.68, y: 1.01 },
  '513870': { m: 0.64, q: 0.64, y: 0.97 },
  '539001': { m: 2.74, q: 2.15, y: 1.99 },
};

/* ==================== 取数 ==================== */

const numOrNull = v => {
  if (v == null || v === '' || v === '--') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const j = raw ? JSON.parse(raw) : null;
    if (j && j.map && typeof j.map === 'object') return j;
  } catch { /* 坏数据当没有 */ }
  return { at: 0, map: {} };
}

function writeCache(cache) {
  cache.at = Date.now();
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch { /* 隐私模式 / 配额满：内存里还有一份，不影响本次使用 */ }
}

/**
 * 行结构（与申购状态页的表格列一一对应）：
 * 0 代码 / 1 简称 / 2 类型 / 3 最新净值 / 4 净值日期(MM-DD) /
 * 5 申购状态 / 6 赎回状态 / 7 下一开放日 / 8 购买起点 /
 * 9 日累计限定金额 / 10 未知 / 11 申购标志 / 12 费率
 */
function pickRow(r) {
  return {
    code: r[0],
    name: r[1] || '',
    type: r[2] || '',
    dwjz: numOrNull(r[3]),
    fsrq: r[4] || '',
    sgzt: r[5] || '',
    shzt: r[6] || '',
    nextOpen: r[7] || '',
    minsg: numOrNull(r[8]),
    maxsg: numOrNull(r[9]),
    rate: r[12] && r[12] !== '--' ? r[12] : '',
  };
}

/**
 * 注入 JSONP 脚本，读 `window.reData` 后立刻删掉全局变量。
 * 不用 getJSON：这个接口返回的是 `var reData = {...}`，不是 fetch 能直接
 * 解析的 JSON，而且脚本通道正好绕开跨域预检。
 */
function loadTableOnce(page, limit) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('no document'));
      return;
    }

    const varName = `_reData${++tableSeq}`;
    const s = document.createElement('script');
    let settled = false;
    let timer = 0;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.onload = null;
      s.onerror = null;
      s.remove();
      try { delete window[varName]; } catch { window[varName] = undefined; }
      fn(val);
    };

    timer = setTimeout(() => finish(reject, new Error('timeout')), TABLE_TIMEOUT);

    s.onload = () => {
      let data = null;
      try { data = window[varName]; } catch { data = null; }
      if (data && Array.isArray(data.datas)) finish(resolve, data.datas);
      else finish(reject, new Error('empty'));
    };
    s.onerror = () => finish(reject, new Error('script error（被拦截或网络不可达）'));
    s.referrerPolicy = 'no-referrer';
    s.src = TABLE_URL(Date.now(), page, limit, varName);
    document.head.appendChild(s);
  });
}

/**
 * 带一次重试的取表。
 *
 * 东财这个 JSONP 偶发「下载到一半断开」「返回空 reData」，重试一次基本都能过；
 * 不重试的话用户只能自己去点刷新，而刷新又被 loadingI 挡住，看起来就是「坏了」。
 * 重试间隔 1.2 秒，避开同一次抖动。
 */
async function fetchTable() {
  let all = [];
  let chunks = 0;

  // 2.8 万行、每片 1 万行，正常 3 片就够；留 8 页余量给以后基金变多
  for (let page = 1; page <= 8; page += 1) {
    let rows = null;
    let lastErr = null;

    // 每片单独重试一次：某一片抖动不该把已经拿到的前几片一起废掉
    for (let attempt = 0; attempt < 2 && !rows; attempt += 1) {
      try {
        rows = await loadTableOnce(page, CHUNK);
        chunks += 1;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise(r => setTimeout(r, 1000));
      }
    }

    if (!rows) {
      tableStatus.lastError = lastErr ? lastErr.message : 'unknown';
      throw lastErr || new Error('unknown');
    }

    all = all.concat(rows);
    // 不满一页说明已经到表尾。不能用页码越界来跳出：越界页会重复返回第 1 页。
    if (rows.length < CHUNK) break;
  }

  tableStatus.lastError = '';
  tableStatus.lastOkAt = Date.now();
  tableStatus.chunks = chunks;
  tableStatus.rows = all.length;
  return all;
}

/** 并发进入时共用同一次下载，别把流量打两遍 */
let tablePromise = null;

/**
 * 批量取基金信息（申购状态 / 限额 / 起购 / 净值）
 * @param {string[]} codes
 * @param {{force?:boolean, onInfo?:(code:string, info:object)=>void}} [opt]
 * @returns {Promise<Map<string, object>>} 拉取失败退回缓存时，返回的 Map 上带 stale=true
 */
export async function getFundInfos(codes, opt = {}) {
  const cache = readCache();
  const out = new Map();
  const fresh = !opt.force && Date.now() - (cache.at || 0) < INFO_TTL;

  if (fresh && Object.keys(cache.map).length > 0) {
    for (const code of codes) {
      const c = cache.map[code];
      if (c) out.set(code, c);
    }
    return out;
  }

  let rows;
  try {
    if (!tablePromise) {
      tablePromise = fetchTable().finally(() => { tablePromise = null; });
    }
    rows = await tablePromise;
  } catch {
    // 全表拉不到时退回旧缓存；限额是日频数据，差半小时通常还是对的。
    // 但要给调用方一个明确信号：这批数据不是这次拉的，别当成刷新成功。
    for (const code of codes) {
      const c = cache.map[code];
      if (c && !out.has(code)) out.set(code, c);
    }
    out.stale = true;
    out.error = tableStatus.lastError || 'unknown';
    return out;
  }

  const want = new Set(codes);
  const next = { ...cache.map };
  for (const r of rows) {
    if (!Array.isArray(r) || !want.has(r[0])) continue;
    const info = pickRow(r);
    next[r[0]] = info;
    out.set(r[0], info);
    try { opt.onInfo?.(r[0], info); } catch { /* UI 更新失败不影响数据 */ }
  }

  writeCache({ map: next });

  // 表里没有的代码（新上市、改名）保留旧缓存，别把行清空
  for (const code of codes) {
    const c = cache.map[code];
    if (c && !out.has(code)) out.set(code, c);
  }
  return out;
}

/** 场内报价：价格、涨跌、成交额、净值、溢价率 */
export async function getNdxQuotes() {
  const map = await getQuotes(NDX_ETFS.map(x => x.id), { maxAge: 0 });
  return NDX_ETFS.map(meta => {
    const q = map.get(meta.id);
    const ok = !!q && q.valid && !q.suspended && q.price > 0;
    // 优先用 navAlt（第 81 格）：它和基金公司披露的单位净值一致（513100 是
    // 1.9663，第 78 格给的是 1.9660 的估算口径）。用它算溢价，右侧展示的
    // 净值才能和天天基金对得上；78 只在 81 缺失时兜底。
    const nav = ok ? (q.navAlt > 0 ? q.navAlt : q.nav) : null;
    // 用「价 ÷ 净值」现算，而不是直接搬腾讯的溢价字段：
    // 两者通常只差 0.01 个百分点，但自己算能保证和右侧展示的净值严格一致。
    const premium = ok && nav > 0 ? (q.price / nav - 1) * 100 : null;
    return {
      ...meta,
      ok,
      price: ok ? q.price : null,
      pct: ok ? q.pct : null,
      amount: ok ? q.amount : 0,
      time: ok ? q.time : '',
      nav,
      premium,
      digits: ok ? q.digits : 3,
    };
  });
}
