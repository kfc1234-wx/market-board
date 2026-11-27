/**
 * 下拉刷新
 * 仅在滚动容器到顶时接管手势，避免与原生橡皮筋冲突。
 */

export function createPullRefresh({ scroller, indicator, onRefresh }) {
  const THRESHOLD = 64;
  const MAX_PULL = 96;

  let startX = 0;
  let startY = 0;
  let touchId = null;
  let pulling = false;
  let mode = null; // 'pending' | 'pull'
  let dist = 0;
  let busy = false;

  const show = text => {
    indicator.classList.add('is-visible');
    indicator.querySelector('.pull__text').textContent = text;
  };
  const hide = () => {
    indicator.classList.remove('is-visible', 'is-loading');
    indicator.style.transform = '';
  };

  const onCancel = () => {
    pulling = false;
    mode = null;
    touchId = null;
    dist = 0;
    if (!busy) hide();
  };

  const onStart = e => {
    if (busy) return;
    if (scroller.scrollTop > 0) return;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchId = t.identifier;
    startX = t.clientX;
    startY = t.clientY;
    pulling = true;
    mode = 'pending';
    dist = 0;
  };

  const onMove = e => {
    if (!pulling || busy) return;
    if (e.touches.length !== 1) { onCancel(); return; }
    let t = e.touches[0];
    if (touchId != null && t.identifier !== touchId) { onCancel(); return; }
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;

    if (mode === 'pending') {
      if (Math.abs(dx) > 8 && Math.abs(dx) >= Math.abs(dy)) {
        onCancel();
        return;
      }
      if (dy > 6) mode = 'pull';
      else if (dy < -6) { onCancel(); return; }
      else return;
    }

    if (dy <= 0 || scroller.scrollTop > 0) {
      onCancel();
      return;
    }

    dist = Math.min(MAX_PULL, dy * 0.45);
    if (dist > 8) {
      show(dist >= THRESHOLD ? '松手刷新' : '下拉刷新');
      indicator.style.transform = `translateY(${dist - 8}px)`;
    } else {
      hide();
    }
  };

  const onEnd = async () => {
    if (!pulling || busy) { pulling = false; mode = null; touchId = null; return; }
    pulling = false;
    mode = null;
    touchId = null;

    if (dist < THRESHOLD) {
      hide();
      dist = 0;
      return;
    }

    busy = true;
    indicator.classList.add('is-loading');
    indicator.querySelector('.pull__text').textContent = '刷新中';
    indicator.style.transform = 'translateY(24px)';

    try {
      await onRefresh?.();
    } finally {
      busy = false;
      dist = 0;
      hide();
    }
  };

  scroller.addEventListener('touchstart', onStart, { passive: true });
  scroller.addEventListener('touchmove', onMove, { passive: true });
  scroller.addEventListener('touchend', onEnd, { passive: true });
  scroller.addEventListener('touchcancel', onCancel, { passive: true });

  return {
    destroy() {
      scroller.removeEventListener('touchstart', onStart);
      scroller.removeEventListener('touchmove', onMove);
      scroller.removeEventListener('touchend', onEnd);
      scroller.removeEventListener('touchcancel', onCancel);
    },
  };
}
