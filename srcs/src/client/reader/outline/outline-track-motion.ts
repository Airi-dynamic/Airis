import { rebaseTrackDistance, type OutlineTrack } from "./outline-track";
export const outlineMotionDuration = 300;
/** The dash's leading edge arrives first and its trailing edge follows, so a near move stretches. */
export const outlineLeadDuration = 200;
export function outlineMotionEase(t: number) {
  if (t <= 0 || t >= 1) return t;
  // Nimbus's cubic-bezier(.32,.72,0,1), solved without DOM/computed-style reads.
  let lo = 0,
    hi = 1;
  for (let i = 0; i < 12; i++) {
    const u = (lo + hi) / 2,
      v = 1 - u,
      x = 3 * v * v * u * 0.32 + u * u * u;
    if (x < t) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2,
    v = 1 - u;
  return 3 * v * v * u * 0.72 + 3 * v * u * u + u * u * u;
}

type Bounds = { start: number; end: number };
/** One dash travels by arc length, including S-curves. No animation-time layout reads. */
export class OutlineTrackMotion {
  private layout?: OutlineTrack;
  private current?: Bounds;
  private motion?: { from: Bounds; to: Bounds; started: number };
  private frame = 0;
  private disposed = false;
  private id = "";
  private index = -1;
  private reduced = matchMedia("(prefers-reduced-motion: reduce)");
  constructor(private path: SVGPathElement) {
    this.reduced.addEventListener("change", this.onPreference);
    document.addEventListener("visibilitychange", this.onVisibility);
  }
  private onPreference = () => {
    if (this.reduced.matches && this.motion) {
      this.current = this.motion.to;
      this.stop();
      this.paint();
    }
  };
  private onVisibility = () => {
    if (document.hidden && this.motion) {
      this.current = this.motion.to;
      this.stop();
      this.paint();
    }
  };
  private sample(now: number) {
    if (!this.motion) return;
    const elapsed = now - this.motion.started,
      { from, to } = this.motion;
    const trail = Math.min(1, Math.max(0, elapsed / outlineMotionDuration)),
      lead = Math.min(1, Math.max(0, elapsed / outlineLeadDuration));
    // Moving down, the end leads; moving up, the start leads. Both converge on the goal.
    const down = to.start >= from.start;
    const es = outlineMotionEase(down ? trail : lead),
      ee = outlineMotionEase(down ? lead : trail);
    const start = from.start + (to.start - from.start) * es;
    this.current = trail === 1 ? to : { start, end: Math.max(start, from.end + (to.end - from.end) * ee) };
    if (trail === 1) this.motion = undefined;
  }
  private rebase(bounds: Bounds, layout: OutlineTrack): Bounds | undefined {
    const start = rebaseTrackDistance(bounds.start, this.layout!, layout);
    const end = rebaseTrackDistance(bounds.end, this.layout!, layout);
    return start === null || end === null ? undefined : { start, end };
  }
  update(layout: OutlineTrack, id: string, index: number) {
    if (this.disposed) return;
    const now = performance.now();
    this.sample(now);
    if (this.layout?.d !== layout.d) {
      if (this.current && this.layout) this.current = this.rebase(this.current, layout);
      if (this.motion && this.layout) {
        const from = this.rebase(this.motion.from, layout),
          to = this.rebase(this.motion.to, layout);
        if (from && to) this.motion = { ...this.motion, from, to };
        else this.stop();
      }
      this.path.setAttribute("d", layout.d);
    }
    this.layout = layout;
    const segment = layout.segments.get(id);
    if (!segment) {
      this.stop();
      this.current = undefined;
      this.id = "";
      this.index = -1;
      this.paint();
      return;
    }
    const goal = { start: segment.start, end: segment.start + segment.length };
    if (id !== this.id) {
      const local =
        this.current &&
        this.index >= 0 &&
        Math.abs(index - this.index) <= 6 &&
        !this.reduced.matches &&
        !document.hidden;
      this.stop();
      if (local) this.motion = { from: { ...this.current! }, to: goal, started: now };
      else this.current = goal;
    } else if (this.motion) this.motion.to = goal;
    else this.current = goal;
    this.id = id;
    this.index = index;
    this.paint();
    this.schedule();
  }
  private paint() {
    this.path.style.opacity = this.current ? "1" : "0";
    if (!this.current || !this.layout) return;
    this.path.style.strokeDasharray = `${Math.max(0, this.current.end - this.current.start)} ${this.layout.length + 1}`;
    this.path.style.strokeDashoffset = String(-this.current.start);
  }
  private schedule() {
    if (this.disposed || document.hidden || this.frame || !this.motion) return;
    this.frame = requestAnimationFrame((now) => {
      this.frame = 0;
      this.sample(now);
      this.paint();
      this.schedule();
    });
  }
  private stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.motion = undefined;
  }
  dispose() {
    this.disposed = true;
    this.stop();
    this.reduced.removeEventListener("change", this.onPreference);
    document.removeEventListener("visibilitychange", this.onVisibility);
  }
}
