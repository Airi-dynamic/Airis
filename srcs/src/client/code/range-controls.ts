const running = new WeakMap<HTMLInputElement, Animation>();
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

/** 原生滑块的拇指会直接跳到新值。这里让填充与拇指一起从屏上的旧位置滑过去：
 * 填充读 --range-shown，拇指用 --range-lag 把跳走的距离先补回来再归零。
 * 档位少的滑块走带回弹的吸附，连续滑块只做很短的跟手缓动。 */
function glide(input: HTMLInputElement, from: number, to: number, discrete: boolean): void {
  if (reduced.matches || (window as any).__airiReadingStaticCapture || !input.isConnected) return;
  if (Math.abs(from - to) < 1e-4) return;
  const thumb = parseFloat(getComputedStyle(input).getPropertyValue("--range-thumb-size")) || 17;
  const span = Math.max(0, input.clientWidth - thumb);
  running.get(input)?.cancel();
  const animation = input.animate(
    [
      { "--range-shown": String(from), "--range-lag": `${(from - to) * span}px` },
      { "--range-shown": String(to), "--range-lag": "0px" },
    ],
    discrete
      ? { duration: 300, easing: "cubic-bezier(.34,1.56,.64,1)" }
      : { duration: 110, easing: "cubic-bezier(.2,.8,.2,1)" },
  );
  running.set(input, animation);
  void animation.finished
    .catch(() => {})
    .then(() => {
      if (running.get(input) === animation) running.delete(input);
    });
}

/** Native ranges retain pointer behavior; paint follows their actual value and
 * bounds, including programmatic preference restoration. */
export function syncRangeControl(input: HTMLInputElement | null, animate = false): void {
  if (!input) return;
  const min = Number(input.min || 0),
    max = Number(input.max || 100);
  const ratio = max > min ? Math.max(0, Math.min(1, (Number(input.value) - min) / (max - min))) : 0.5;
  const step = Number(input.step || 1);
  const intervals = step > 0 ? Math.round((max - min) / step) : Infinity;
  if (animate) {
    const shown = running.has(input)
      ? Number.parseFloat(getComputedStyle(input).getPropertyValue("--range-shown"))
      : Number.parseFloat(input.style.getPropertyValue("--range-ratio"));
    if (Number.isFinite(shown)) glide(input, shown, ratio, intervals >= 1 && intervals <= 7);
  }
  input.style.setProperty("--range-ratio", String(ratio));
  if (intervals < 1 || intervals > 7) {
    input.style.removeProperty("--range-ticks");
    return;
  }
  const marks = Array.from({ length: intervals + 1 }, (_, index) => {
    const position = index / intervals;
    return `radial-gradient(circle at calc(var(--range-thumb-size) / 2 + (100% - var(--range-thumb-size)) * ${position}) 50%, var(--range-tick) 0 2px, transparent 2.5px)`;
  }).join(",");
  if (input.style.getPropertyValue("--range-ticks") !== marks)
    input.style.setProperty("--range-ticks", marks);
}

/** Snap restored preferences and keyboard changes to the same native steps. */
export function snapRangeValue(value: number, range: { min: number; max: number; step: number }): number {
  const snapped = range.min + Math.round((value - range.min) / range.step) * range.step;
  return Number(Math.max(range.min, Math.min(range.max, snapped)).toFixed(6));
}

/** Keep readouts compact. */
export const formatRangeValue = (value: number): string => String(Number(value.toFixed(1)));

export function initRangeControls(): void {
  document
    .querySelectorAll<HTMLInputElement>('input[type="range"]')
    .forEach((input) => syncRangeControl(input));
  document.addEventListener(
    "input",
    (event) => {
      if (event.target instanceof HTMLInputElement && event.target.type === "range")
        syncRangeControl(event.target, true);
    },
    { capture: true },
  );
}
