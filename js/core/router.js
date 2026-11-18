/** 极简 hash 路由
 *  #/board | #/indices | #/ndx | #/bonds | #/nteam | #/hao | #/search | #/settings | #/s/<id>
 *  用 hash 而非 history：静态托管零配置，刷新不会 404
 */

/**
 * 兜底白名单：调用方没传 tabs 时才用。
 *
 * 这里原本写死了一份，和 main.js 的 TAB_NAMES 各记一份——当年加新页
 * 时漏改这一处，路由就把 #/xxx 当成未知页回退到自选，页面永远进不去。
 * 改成由 createRouter 的第二个参数注入，清单只留一处。
 */
const FALLBACK_TABS = ['board', 'indices', 'ndx', 'bonds', 'nteam', 'hao', 'search', 'settings'];

export function createRouter(onChange, tabs = FALLBACK_TABS) {
  const parse = () => {
    const raw = (location.hash || '').replace(/^#/, '');
    const parts = raw.split('/').filter(Boolean);
    if (parts[0] === 's' && parts[1]) {
      return { name: 'detail', id: decodeURIComponent(parts[1]) };
    }
    const name = parts[0] || 'board';
    return { name: tabs.includes(name) ? name : 'board' };
  };

  let last = null;
  const fire = () => {
    const route = parse();
    // 未知路由（比如删掉「行情分析」后留下的旧书签 #/analysis）回落到自选时，
    // 顺手把地址也改回来——否则地址栏写着一个并不存在的页面，刷新还会再回落一次
    const raw = (location.hash || '').replace(/^#\/?/, '').split('/')[0];
    if (route.name !== 'detail' && raw && raw !== route.name) {
      history.replaceState(null, '', '#/' + route.name);
    }
    last = route;
    onChange(route);
  };

  window.addEventListener('hashchange', fire);

  return {
    start: fire,
    current: () => last || parse(),
    go(path) {
      const target = '#' + path;
      if (location.hash === target) fire();
      else location.hash = target;
    },
    destroy() {
      window.removeEventListener('hashchange', fire);
    },
  };
}
