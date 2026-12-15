import { PUBLIC_CONFIG } from "../../shared/public-config";

/* 微动画的统一出入场：所有「瞬间出现」的界面都经这里补一段进入过渡。
 *
 * 只动 opacity 与独立的 translate，不碰布局：hidden 照旧同步切换，读取
 * `.hidden` 或几何的调用方看到的状态与过去完全一致；退出保持即时，因为替换
 * 进来的内容本身会进场，旧内容再淡出只会让两块内容在同一处叠影。
 * 时长、位移全部取自 appearance.motion，系统减少动态时直接跳过。
 *
 * 是否在视口内要读几何。提交路径里同步读会把刚写入的整页布局提前算一遍，
 * 所以一律攒到下一帧的 rAF 里统一读：那一帧本来就要布局，读几何不再额外付费，
 * 动画也恰好从这一帧开始，读者看不到未过渡的那一帧。 */

const motion = PUBLIC_CONFIG.appearance.motion as { enterMs: number; travelPx: number };
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const running = new WeakMap<Element, Animation>();
const EASE = "cubic-bezier(.2,.8,.2,1)";
/** 构建期截图、缩略图与侧栏排版沙箱复制的是同一套 DOM，它们不需要过渡。 */
const SANDBOX =
  "[data-reading-render-sandbox],[data-minimap-root],[data-minimap-sidebar],[data-sidebar-layout]";

const quiet = () =>
  reduced.matches || document.hidden || !!(window as any).__airiReadingStaticCapture || motion.enterMs <= 0;

type EnterOptions = {
  /** 进场位移方向：侧向面板沿各自的边；"none" 只淡入，用于会被别处量几何的内容。 */
  from?: "below" | "left" | "right" | "none";
  /** 起始不透明度。已经可见、只是换成定稿排版的内容不能先消失再出现。 */
  opacity?: number;
};

const queue = new Map<Element, EnterOptions>();
let frame = 0;

function flush(): void {
  frame = 0;
  const pending = [...queue];
  queue.clear();
  if (quiet()) return;
  // 先读完全部几何再起动画，避免读写交错。
  const visible = pending.filter(([el]) => {
    if (!el.isConnected || (el instanceof HTMLElement && el.hidden)) return false;
    const rect = el.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.top < innerHeight &&
      rect.right > 0 &&
      rect.left < innerWidth
    );
  });
  for (const [el, { from = "below", opacity = 0 }] of visible) {
    running.get(el)?.cancel();
    const travel = motion.travelPx * (from === "none" ? 0 : from === "left" ? -2 : from === "right" ? 2 : 1);
    const offset = from === "left" || from === "right" ? `${travel}px 0` : `0 ${travel}px`;
    const animation = el.animate(
      [
        { opacity, translate: offset },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: motion.enterMs, easing: EASE },
    );
    running.set(el, animation);
    void animation.finished
      .catch(() => {})
      .then(() => {
        if (running.get(el) === animation) running.delete(el);
      });
  }
}

export function playEnter(el: Element, options: EnterOptions = {}): void {
  if (quiet() || el.closest(SANDBOX)) return;
  queue.set(el, options);
  frame ||= requestAnimationFrame(flush);
}

/** 与 `el.hidden = !present` 等价，只在从隐藏变为显示时补进场。 */
export function setPresent(el: HTMLElement, present: boolean, options?: EnterOptions): void {
  const entering = present && el.hidden;
  el.hidden = !present;
  if (!present) {
    queue.delete(el);
    running.get(el)?.cancel();
  } else if (entering) playEnter(el, options);
}

const settled = new WeakSet<Element>();
/** DSL 块首次在读者眼前完成排版：原始排版换成定稿排版时柔和收束，而不是跳变。
 * 只淡入不位移——图内标注、准星与阅读锚点都按块的实时几何定位。同一个元素只
 * 收束一次；后续字体或宽度重排属于连续调整，不再重放进场。 */
export function settleLayout(el: Element): void {
  if (settled.has(el) || !el.closest("#content-wrap")) return;
  settled.add(el);
  playEnter(el, { from: "none", opacity: 0.5 });
}
