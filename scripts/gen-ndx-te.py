#!/usr/bin/env python3
"""
生成纳指100 基金的多周期跟踪误差快照。

为什么要自己算：天天基金只披露一个「年化跟踪误差」，没有月度/季度版本。
要给出近1月 / 近1季 / 近1年三个窗口，只能拿净值序列跟指数序列自己算。

口径（三处细节都会显著影响结果，改之前先看懂）：
  1. 时间对齐：QDII 净值日 D 对应的是「晚于 D 的第一个美股交易日」。
     实测滞后相关性 lag=+1 时 corr≈0.88，lag=0 只有 0.09。
  2. 用区间累计收益：基金日与净值日可能隔了周末/假期，
     指数必须取同一区间，不能只取单日，否则节假日跳空会被算成巨大偏离。
  3. 稳健剔除：净值序列在非交易日有重复估值点（周末补点），
     会让「基金不动、指数大动」的假偏离污染标准差。
     用 MAD×3 剔除（250 日窗口约剔 7~17 个），513100 剔完正好等于官方 1.01%。

窗口：近1月 21 个交易日、近1季 63 个、近1年 250 个。
年化：日频标准差 × sqrt(250)。

用法：
  python scripts/gen-ndx-te.py            # 抓取并写入 js/data/ndx.js
  python scripts/gen-ndx-te.py --dry      # 只打印，不写文件
"""
import urllib.request
import json
import re
import math
import statistics
import datetime
import bisect
import time
import sys
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_JS = os.path.join(ROOT, 'js', 'data', 'ndx.js')
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'

SPANS = {'m': 21, 'q': 63, 'y': 250}
ANNUAL = 250
CN_TZ = datetime.timezone(datetime.timedelta(hours=8))


def get(url, tries=4, ref=None):
    h = {'User-Agent': UA}
    if ref:
        h['Referer'] = ref
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=h)
            return urllib.request.urlopen(req, timeout=45).read().decode('utf-8', 'ignore')
        except Exception as e:
            last = e
            time.sleep(1.2 * (i + 1))
    raise last


def kline(symbol, beg, end, lmt=900):
    u = ('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'
         f'?param={symbol},day,{beg},{end},{lmt},qfq')
    j = json.loads(get(u))
    node = (j.get('data') or {}).get(symbol) or {}
    arr = node.get('day') or node.get('qfqday') or []
    return [(r[0], float(r[2])) for r in arr]


def robust_te(diffs, k=3.0):
    """MAD 剔除离群后的年化标准差。样本不足 15 个返回 None。"""
    if len(diffs) < 15:
        return None, len(diffs), 0
    med = statistics.median(diffs)
    mad = statistics.median([abs(x - med) for x in diffs])
    if mad == 0:
        return statistics.stdev(diffs) * math.sqrt(ANNUAL) * 100, len(diffs), 0
    keep = [x for x in diffs if abs(x - med) <= k * 1.4826 * mad]
    if len(keep) < 15:
        keep = diffs
    return statistics.stdev(keep) * math.sqrt(ANNUAL) * 100, len(diffs), len(diffs) - len(keep)


def main():
    dry = '--dry' in sys.argv

    src = open(DATA_JS, encoding='utf-8').read()
    codes = sorted(set(re.findall(r"code: '(\d{6})'", src)))
    print(f'基金数 {len(codes)}')

    end_date = datetime.datetime.now(CN_TZ).strftime('%Y-%m-%d')
    cn = {d for d, _ in kline('sh000001', '2023-06-01', end_date)}
    idx = dict(kline('us.NDX', '2023-06-01', end_date))
    idays = sorted(idx)
    print(f'A股交易日 {len(cn)}  美股交易日 {len(idays)}  指数 {idays[0]}~{idays[-1]}')

    out = {}
    miss = []
    for n, code in enumerate(codes, 1):
        try:
            s = get(f'https://fund.eastmoney.com/pingzhongdata/{code}.js',
                    ref='https://fund.eastmoney.com/')
            m = re.search(r'var Data_netWorthTrend\s*=\s*(\[.*?\]);', s, re.S)
            if not m:
                miss.append((code, 'no-series'))
                continue
            nav = json.loads(m.group(1))
            F = {}
            for p in nav:
                d = datetime.datetime.fromtimestamp(p['x'] / 1000, CN_TZ).strftime('%Y-%m-%d')
                if p['y']:
                    F[d] = p['y']

            days = [d for d in sorted(F) if d in cn and d >= '2023-06-01']
            diffs = []
            for i in range(1, len(days)):
                d0, d1 = days[i - 1], days[i]
                j0 = bisect.bisect_right(idays, d0) - 1
                j1 = bisect.bisect_right(idays, d1) - 1
                if j0 < 0 or j1 < 0 or j0 == j1:
                    continue
                fr = F[d1] / F[d0] - 1
                ir = idx[idays[j1]] / idx[idays[j0]] - 1
                diffs.append(fr - ir)

            row = {}
            for key, span in SPANS.items():
                v, total, cut = robust_te(diffs[-span:])
                row[key] = round(v, 2) if v is not None else None
                if key == 'y':
                    row['n'] = total
                    row['cut'] = cut
            row['last'] = days[-1] if days else ''
            out[code] = row
            print(f'  [{n}/{len(codes)}] {code}  1月 {row["m"]}  1季 {row["q"]}  1年 {row["y"]}'
                  f'  (样本{row.get("n")}, 剔除{row.get("cut")})')
        except Exception as e:
            miss.append((code, str(e)[:40]))
            print(f'  [{n}/{len(codes)}] {code} FAIL {e}')
        time.sleep(0.35)

    if miss:
        print(f'\n缺失 {len(miss)} 只: {miss}')

    last_nav = max((v['last'] for v in out.values() if v.get('last')), default='')

    lines = []
    for code in codes:
        r = out.get(code)
        if not r or r['y'] is None:
            continue
        fmt = lambda v: 'null' if v is None else f'{v}'
        lines.append(f"  '{code}': {{ m: {fmt(r['m'])}, q: {fmt(r['q'])}, y: {fmt(r['y'])} }},")

    block = (
        "\nexport const NDX_TE_DATE = '{}';\n"
        "export const NDX_TE_SPAN = {{ m: 21, q: 63, y: 250 }};\n"
        "export const NDX_TE = {{\n{}\n}};\n"
    ).format(last_nav or '2026-10-28', '\n'.join(lines))

    if dry:
        print(block)
        return

    # 连同上面的分节注释一起替换，否则会留下悬空注释块（兼容已生成过与首次生成两种标记）
    start = src.index('/* ==================== 多周期跟踪误差') if '/* ==================== 多周期跟踪误差' in src else src.index('/* ==================== 年化跟踪误差')
    marker = 'export const NDX_TE = {' if 'export const NDX_TE = {' in src else 'export const NDX_TRK = {'
    end = src.index('\n};', src.index(marker)) + 3
    header = (
        "/* ==================== 多周期跟踪误差 ==================== */\n\n"
        "/**\n"
        " * 近 1 月 / 近 1 季 / 近 1 年 的年化跟踪误差（%），脚本生成，别手改。\n"
        " * 生成命令：python scripts/gen-ndx-te.py\n"
        " *\n"
        " * 天天基金只披露单一「年化跟踪误差」，没有月/季分项，所以这三个值\n"
        " * 是从净值序列与纳斯达克100 指数现算的：日频跟踪偏离度的标准差 × √250，\n"
        " * 窗口分别为 21 / 63 / 250 个交易日，并用 MAD×3 剔除净值滞后的假偏离。\n"
        " *\n"
        " * 对标：513100 算出来 1.01%，天天基金官方年化值也是 1.01%；\n"
        " * 8 只抽样里 6 只差 <0.1 个百分点，513300 / 019172 因历史错位较多差 0.3~0.5。\n"
        " * 月/季/年三个值同源同算法，横向比较可靠；跨基金与官方值对比时留个余量。\n"
        " */\n"
    )
    src = src[:start] + header + block.strip() + src[end:]
    open(DATA_JS, 'w', encoding='utf-8').write(src)
    print(f'\n已写入 {DATA_JS}，共 {len(lines)} 只，净值截止 {last_nav}')


if __name__ == '__main__':
    main()
