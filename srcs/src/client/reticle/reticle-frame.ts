import type { MotionFrame } from "./reticle-motion";
import { DEFAULTS } from "../reader/preferences/defaults";

export type ReticleFrame = Readonly<{ x: number; y: number; width: number; height: number }>;

type Motion = { lock: boolean; speed: number; roam: MotionFrame | undefined };

const rc = DEFAULTS.reticleBehavior;
const zero = { x: 0, y: 0, width: 0, height: 0 };
const changed = (a: number, b: number) => Math.abs(a - b) > 0.01;
const distance = (a: ReticleFrame, b: ReticleFrame) =>
  Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.width - b.width),
    Math.abs(a.height - b.height),
  );

/** One numerical timeline for the frame, its guides and the annotation view.
 * The reader chooses the destination and mode. All integration and cancellation
 * happens here, independently of DOM targets or which input device owns them. */
export function createReticleFrame(
  motionAt: (now: number) => Motion | "reduce" | "pause",
  paint: (frame: ReticleFrame, changes: { moved: boolean; resized: boolean }) => void,
) {
  let current: ReticleFrame | null = null;
  let goal: ReticleFrame | null = null;
  let velocity: ReticleFrame = zero;
  let pointerSpeed = 0;
  let lockTravelAt = 0;
  let frame = 0;
  let lastTime = 0;
  let handoff = false;

  function commit(next: ReticleFrame, refresh = false) {
    const moved = !current || changed(next.x, current.x) || changed(next.y, current.y);
    const resized = !current || changed(next.width, current.width) || changed(next.height, current.height);
    if (!moved && !resized && !refresh) return;
    current = {
      x: !current || moved ? next.x : current.x,
      y: !current || moved ? next.y : current.y,
      width: !current || resized ? next.width : current.width,
      height: !current || resized ? next.height : current.height,
    };
    paint(current, { moved, resized });
  }
  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    lastTime = 0;
    handoff = false;
  }
  function stop() {
    pause();
    goal = current;
    velocity = zero;
  }
  function settle(destination: ReticleFrame, refresh = false) {
    commit(destination, refresh);
    velocity = zero;
    lastTime = 0;
    handoff = false;
  }

  function advance(now: number) {
    frame = 0;
    if (!goal || !current) return;
    const input = motionAt(now);
    if (input === "pause") return pause();
    if (input === "reduce") return settle(goal);
    const { lock, speed, roam } = input;
    if (lock && now - lockTravelAt >= rc.lockTransitionMs) return settle(goal);

    const dt = lastTime ? Math.min(34, Math.max(1, now - lastTime)) : 16.67;
    lastTime = now;
    const seconds = dt / 1000;
    const config = rc.locomotion;
    const positionOmega =
      speed *
      (config.followPositionOmegaBase +
        Math.min(config.followPositionOmegaScale, pointerSpeed * config.followPositionOmegaSpeedCoeff));
    const sizeOmega =
      speed *
      (config.followSizeOmegaBase +
        Math.min(config.followSizeOmegaScale, pointerSpeed * config.followSizeOmegaSpeedCoeff));
    pointerSpeed *= Math.exp(-dt / 220);

    // Lock convergence is monotone. Autonomous position is already integrated.
    // Only free follow and size changes need the damped spring.
    const start = current,
      destination = goal;
    const sample = (axis: keyof ReticleFrame): SpringSample => {
      const value = start[axis];
      const end = destination[axis];
      if (lock) return { value: value + (end - value) * (1 - Math.exp(-seconds * 30)), velocity: 0 };
      const position = axis === "x" || axis === "y";
      if (position && roam) return { value: roam.point[axis], velocity: roam.velocity[axis] };
      return springAdvance(
        value,
        velocity[axis],
        end,
        position ? positionOmega : sizeOmega,
        position ? config.followPositionDamping : config.followSizeDamping,
        seconds,
      );
    };
    const x = sample("x"),
      y = sample("y"),
      width = sample("width"),
      height = sample("height");
    velocity = { x: x.velocity, y: y.velocity, width: width.velocity, height: height.velocity };
    const next = { x: x.value, y: y.value, width: width.value, height: height.value };
    if (!roam && distance(next, goal) <= 0.14 && distance(velocity, zero) <= 2.5) return settle(goal);
    commit(next);
    frame = requestAnimationFrame(advance);
  }

  function aim(next: ReticleFrame, animate: boolean, viewportMoved: boolean) {
    if (goal && distance(next, goal) <= 0.01 && !viewportMoved) return false;
    goal = next;
    if (!animate || !current || viewportMoved || next.width < 1 || next.height < 1) {
      pause();
      settle(next, viewportMoved);
      return false;
    }
    if (!frame) {
      const now = performance.now();
      lastTime = now - 16.67;
      advance(now);
    }
    return true;
  }
  return {
    get current() {
      return current;
    },
    get velocity() {
      return velocity;
    },
    get moving() {
      return !!frame;
    },
    get handingOff() {
      return handoff;
    },
    aim,
    stop,
    pause,
    beginLock(intentAt: number) {
      lockTravelAt = intentAt;
      velocity = zero;
    },
    followPointer(speed: number) {
      pointerSpeed = pointerSpeed * 0.52 + speed * 0.48;
    },
    resume() {
      if (frame) return;
      lastTime = 0;
      frame = requestAnimationFrame(advance);
    },
    seed(next: ReticleFrame, fromSearch = false) {
      stop();
      commit(next);
      goal = null;
      handoff = fromSearch;
    },
  };
}

type SpringSample = { value: number; velocity: number };
const springAdvance = (
  value: number,
  velocity: number,
  goal: number,
  omega: number,
  dampingRatio: number,
  seconds: number,
): SpringSample => {
  const displacement = value - goal;
  if (dampingRatio >= 0.999) {
    /* 临界阻尼闭式解：尺寸变化只柔和收敛，不产生呼吸式越界。 */
    const decay = Math.exp(-omega * seconds);
    const c = velocity + omega * displacement;
    return {
      value: goal + (displacement + c * seconds) * decay,
      velocity: (velocity - omega * c * seconds) * decay,
    };
  }
  /* 欠阻尼闭式解保留上一帧速度。解析积分不会把偶发丢帧放大成 Euler
     数值爆炸，也使 60Hz 与 120Hz 下的加速、越界和回摆节奏一致。 */
  const decayRate = dampingRatio * omega;
  const dampedOmega = omega * Math.sqrt(1 - dampingRatio * dampingRatio);
  const decay = Math.exp(-decayRate * seconds);
  const cos = Math.cos(dampedOmega * seconds);
  const sin = Math.sin(dampedOmega * seconds);
  const b = (velocity + decayRate * displacement) / dampedOmega;
  const wave = displacement * cos + b * sin;
  const waveVelocity = -displacement * dampedOmega * sin + b * dampedOmega * cos;
  return {
    value: goal + decay * wave,
    velocity: decay * (waveVelocity - decayRate * wave),
  };
};
