import { PUBLIC_CONFIG } from "../../shared/public-config";
import type { Point, Rect } from "./reticle-geometry";
import type { AttentionIntent, IntentWeights, MotionIntent } from "./reticle-behavior";

export interface KinematicState {
  point: Point;
  velocity: Point;
  acceleration: Point;
  timestamp: number;
}

export interface MotionFrame extends KinematicState {
  dominantIntent: AttentionIntent;
  speed: number;
  curvature: number;
  stretch: number;
  skewDeg: number;
  leashDistance: number;
}

export interface ContinuousMotionInput {
  now: number;
  home: Point;
  leashRadius: number;
  bounds: Rect;
  intent: MotionIntent;
  speedScale?: number;
}

type BlendedIntent = Omit<MotionIntent, "revision" | "impulsePxPerSec">;
const intentNames: AttentionIntent[] = [
  "approach",
  "skim",
  "inspect",
  "hesitate",
  "veer",
  "recheck",
  "homeward",
];
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const length = (point: Point) => Math.hypot(point.x, point.y);
const normalized = (point: Point, fallback: Point = { x: 1, y: 0 }) => {
  const size = length(point);
  return size > 0.0001 ? { x: point.x / size, y: point.y / size } : fallback;
};
const limited = (point: Point, max: number) => {
  const size = length(point);
  return size > max && size ? { x: (point.x * max) / size, y: (point.y * max) / size } : point;
};
const ease = (value: number) => {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
};
const between = (random: () => number, min: number, max: number) => min + random() * (max - min);
const dominant = (weights: IntentWeights): AttentionIntent =>
  intentNames.reduce((best, item) => (weights[item] > weights[best] ? item : best), "approach");
const copyIntent = (intent: MotionIntent): BlendedIntent => ({
  primary: { ...intent.primary },
  secondary: { ...intent.secondary },
  weights: { ...intent.weights },
  desiredSpeedPxPerSec: intent.desiredSpeedPxPerSec,
  tangentBias: intent.tangentBias,
  tetherStrength: intent.tetherStrength,
});
const blendIntent = (from: BlendedIntent, to: BlendedIntent, t: number): BlendedIntent => ({
  primary: { x: mix(from.primary.x, to.primary.x, t), y: mix(from.primary.y, to.primary.y, t) },
  secondary: { x: mix(from.secondary.x, to.secondary.x, t), y: mix(from.secondary.y, to.secondary.y, t) },
  weights: Object.fromEntries(
    intentNames.map((name) => [name, mix(from.weights[name], to.weights[name], t)]),
  ) as IntentWeights,
  desiredSpeedPxPerSec: mix(from.desiredSpeedPxPerSec, to.desiredSpeedPxPerSec, t),
  tangentBias: mix(from.tangentBias, to.tangentBias, t),
  tetherStrength: mix(from.tetherStrength, to.tetherStrength, t),
});

/** Continuous, jerk-limited steering field. It never owns DOM or semantic locks. */
export function createContinuousMotion(random: () => number = Math.random) {
  const c = PUBLIC_CONFIG.reader.reticleBehavior.locomotion;
  const leash = PUBLIC_CONFIG.reader.reticleBehavior.autonomy.leash;
  let state: KinematicState | null = null,
    active = false,
    revision = -1;
  let fromIntent: BlendedIntent | null = null,
    toIntent: BlendedIntent | null = null,
    blendStarted = 0,
    blendDuration = c.intentBlendMinMs;
  let wander = { x: 1, y: 0 },
    wanderGoal = { x: 1, y: 0 },
    nextWanderAt = 0;
  let accumulator = 0,
    simulationTime = 0;

  const applyImpulse = (intent: MotionIntent, speedScale: number) => {
    const magnitude = intent.impulsePxPerSec ?? 0;
    if (!state || magnitude <= 0) return;
    const approach = normalized(
      { x: intent.primary.x - state.point.x, y: intent.primary.y - state.point.y },
      normalized(state.velocity),
    );
    const sign = Math.sign(intent.tangentBias || 1),
      tangent = { x: -approach.y * sign, y: approach.x * sign };
    const lateral = 0.38 + intent.weights.veer * 0.42 + intent.weights.skim * 0.18;
    const direction = normalized({
      x: approach.x * (1 - lateral) + tangent.x * lateral,
      y: approach.y * (1 - lateral) + tangent.y * lateral,
    });
    state.velocity = limited(
      {
        x: state.velocity.x + direction.x * magnitude * speedScale,
        y: state.velocity.y + direction.y * magnitude * speedScale,
      },
      c.burstSpeedMaxPxPerSec * speedScale,
    );
  };

  const effectiveIntent = (now: number): BlendedIntent => {
    if (!fromIntent || !toIntent) return toIntent ?? fromIntent!;
    return blendIntent(fromIntent, toIntent, ease((now - blendStarted) / Math.max(1, blendDuration)));
  };
  const refreshWander = (now: number) => {
    if (now < nextWanderAt) return;
    const angle = random() * Math.PI * 2;
    wanderGoal = { x: Math.cos(angle), y: Math.sin(angle) };
    nextWanderAt = now + between(random, c.wanderCorrelationMinMs, c.wanderCorrelationMaxMs);
  };
  const constrain = (home: Point, radius: number, bounds: Rect) => {
    if (!state) return;
    state.point.x = clamp(state.point.x, bounds.left, bounds.left + bounds.width);
    state.point.y = clamp(state.point.y, bounds.top, bounds.top + bounds.height);
    if (
      (state.point.x === bounds.left && state.velocity.x < 0) ||
      (state.point.x === bounds.left + bounds.width && state.velocity.x > 0)
    )
      state.velocity.x = 0;
    if (
      (state.point.y === bounds.top && state.velocity.y < 0) ||
      (state.point.y === bounds.top + bounds.height && state.velocity.y > 0)
    )
      state.velocity.y = 0;
    const offset = { x: state.point.x - home.x, y: state.point.y - home.y },
      distance = length(offset);
    if (distance <= radius) return;
    const outward = normalized(offset);
    state.point = { x: home.x + outward.x * radius, y: home.y + outward.y * radius };
    const radialSpeed = state.velocity.x * outward.x + state.velocity.y * outward.y;
    if (radialSpeed > 0) {
      state.velocity.x -= outward.x * radialSpeed;
      state.velocity.y -= outward.y * radialSpeed;
    }
    const radialAcceleration = state.acceleration.x * outward.x + state.acceleration.y * outward.y;
    if (radialAcceleration > 0) {
      state.acceleration.x -= outward.x * radialAcceleration;
      state.acceleration.y -= outward.y * radialAcceleration;
    }
  };
  const integrate = (
    intentAt: (now: number) => BlendedIntent,
    startedAt: number,
    home: Point,
    radius: number,
    bounds: Rect,
    seconds: number,
    speedScale: number,
  ) => {
    if (!state) return;
    const maxAcceleration = c.autonomousMaxAccelerationPxPerSec2 * speedScale * speedScale;
    const maxJerk = c.autonomousMaxJerkPxPerSec3 * speedScale * speedScale;
    const maxSpeed = c.burstSpeedMaxPxPerSec * speedScale;
    const step = Math.min(1 / 120, seconds),
      steps = Math.max(1, Math.ceil(seconds / step)),
      dt = seconds / steps;
    for (let index = 0; index < steps; index++) {
      const substepNow = startedAt + (index + 1) * dt * 1000,
        intent = intentAt(substepNow);
      refreshWander(substepNow);
      wander = {
        x: mix(wander.x, wanderGoal.x, 1 - Math.exp(-dt * 2.2)),
        y: mix(wander.y, wanderGoal.y, 1 - Math.exp(-dt * 2.2)),
      };
      wander = normalized(wander);
      const primaryVector = { x: intent.primary.x - state.point.x, y: intent.primary.y - state.point.y };
      const secondaryVector = {
        x: intent.secondary.x - state.point.x,
        y: intent.secondary.y - state.point.y,
      };
      const primaryDirection = normalized(primaryVector, wander),
        secondaryDirection = normalized(secondaryVector, primaryDirection);
      const weights = intent.weights,
        near = clamp(1 - length(primaryVector) / 42, 0, 1);
      const lookAhead = 0.08 + weights.veer * 0.3 + near * 0.22;
      const tangent = {
        x: -primaryDirection.y * Math.sign(intent.tangentBias || 1),
        y: primaryDirection.x * Math.sign(intent.tangentBias || 1),
      };
      const seekWeight = 0.72 + weights.approach * 0.5 + weights.recheck * 0.25 - weights.inspect * 0.28;
      const tangentWeight =
        Math.abs(intent.tangentBias) * (0.2 + weights.skim * 0.72 + weights.hesitate * 0.25 + near * 0.18);
      const wanderWeight = 0.08 + weights.veer * 0.24 + weights.hesitate * 0.3 + weights.inspect * 0.12;
      const homeDirection = normalized(
        { x: home.x - state.point.x, y: home.y - state.point.y },
        primaryDirection,
      );
      let steering = {
        x:
          primaryDirection.x * seekWeight +
          secondaryDirection.x * lookAhead +
          tangent.x * tangentWeight +
          wander.x * wanderWeight,
        y:
          primaryDirection.y * seekWeight +
          secondaryDirection.y * lookAhead +
          tangent.y * tangentWeight +
          wander.y * wanderWeight,
      };
      steering.x += homeDirection.x * weights.homeward * 1.35;
      steering.y += homeDirection.y * weights.homeward * 1.35;
      const offset = { x: state.point.x - home.x, y: state.point.y - home.y },
        distance = length(offset),
        soft = radius * leash.softStartRatio;
      if (distance > soft) {
        const barrier = clamp((distance - soft) / Math.max(1, radius - soft), 0, 1),
          inward = normalized({ x: -offset.x, y: -offset.y });
        steering = {
          x: steering.x + inward.x * barrier * barrier * (1.8 + intent.tetherStrength),
          y: steering.y + inward.y * barrier * barrier * (1.8 + intent.tetherStrength),
        };
      }
      const direction = normalized(steering, normalized(state.velocity, wander));
      const desiredSpeed = clamp(
        intent.desiredSpeedPxPerSec * speedScale,
        c.driftSpeedMinPxPerSec * speedScale,
        maxSpeed,
      );
      const desiredVelocity = { x: direction.x * desiredSpeed, y: direction.y * desiredSpeed };
      const response = weights.veer > weights.inspect ? 6.2 : 4.6;
      const desiredAcceleration = limited(
        {
          x: (desiredVelocity.x - state.velocity.x) * response,
          y: (desiredVelocity.y - state.velocity.y) * response,
        },
        maxAcceleration,
      );
      const accelerationDelta = limited(
        { x: desiredAcceleration.x - state.acceleration.x, y: desiredAcceleration.y - state.acceleration.y },
        maxJerk * dt,
      );
      state.acceleration.x += accelerationDelta.x;
      state.acceleration.y += accelerationDelta.y;
      state.velocity.x += state.acceleration.x * dt;
      state.velocity.y += state.acceleration.y * dt;
      state.velocity = limited(state.velocity, maxSpeed);
      state.point.x += state.velocity.x * dt;
      state.point.y += state.velocity.y * dt;
      constrain(home, radius, bounds);
    }
  };

  const api = {
    sync(point: Point, velocity: Point = { x: 0, y: 0 }, now = performance.now()) {
      state = {
        point: { ...point },
        velocity: { ...velocity },
        acceleration: { x: 0, y: 0 },
        timestamp: now,
      };
      active = true;
      nextWanderAt = now;
      revision = -1;
      fromIntent = toIntent = null;
      accumulator = 0;
      simulationTime = now;
    },
    suspend() {
      active = false;
      revision = -1;
      fromIntent = toIntent = null;
    },
    get active() {
      return active;
    },
    step(input: ContinuousMotionInput): MotionFrame {
      if (!state || !active) api.sync(input.home, { x: 0, y: 0 }, input.now);
      const scale = clamp(input.speedScale ?? 1, 0.4, 2.2);
      if (input.intent.revision !== revision) {
        const existing = toIntent ? effectiveIntent(input.now) : copyIntent(input.intent);
        applyImpulse(input.intent, scale);
        fromIntent = existing;
        toIntent = copyIntent(input.intent);
        revision = input.intent.revision;
        blendStarted = input.now;
        blendDuration = between(random, c.intentBlendMinMs, c.intentBlendMaxMs);
      }
      const beforeVelocity = { ...state!.velocity };
      const elapsed = clamp((input.now - state!.timestamp) / 1000, 0, 0.034),
        fixedStep = 1 / 120;
      const intent = effectiveIntent(input.now);
      accumulator += elapsed;
      while (accumulator + 1e-9 >= fixedStep) {
        integrate(
          effectiveIntent,
          simulationTime,
          input.home,
          input.leashRadius,
          input.bounds,
          fixedStep,
          scale,
        );
        simulationTime += fixedStep * 1000;
        accumulator -= fixedStep;
      }
      state!.timestamp = input.now;
      const speed = length(state!.velocity),
        previousSpeed = length(beforeVelocity);
      const curvature =
        speed > 1 && previousSpeed > 1
          ? clamp(
              (beforeVelocity.x * state!.velocity.y - beforeVelocity.y * state!.velocity.x) /
                (speed * previousSpeed),
              -1,
              1,
            )
          : 0;
      const stretch = clamp(
        (speed / (c.burstSpeedMaxPxPerSec * scale)) * c.skinStretchMax,
        0,
        c.skinStretchMax,
      );
      const skewDeg = clamp(
        curvature * c.skinSkewMaxDeg * 2 + (speed ? state!.velocity.y / speed : 0) * c.skinSkewMaxDeg * 0.2,
        -c.skinSkewMaxDeg,
        c.skinSkewMaxDeg,
      );
      return {
        ...state!,
        point: { ...state!.point },
        velocity: { ...state!.velocity },
        acceleration: { ...state!.acceleration },
        dominantIntent: dominant(intent.weights),
        speed,
        curvature,
        stretch,
        skewDeg,
        leashDistance: Math.hypot(state!.point.x - input.home.x, state!.point.y - input.home.y),
      };
    },
  };
  return api;
}

/** Finite visual handoff used by the shared search annotation. */
export function createRectMotion(initial: Rect | null, paint: (rect: Rect) => void) {
  let current = initial,
    from = initial,
    goal = initial,
    raf = 0,
    started = 0;
  const duration = PUBLIC_CONFIG.appearance.motion.enterMs;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const step = (now: number) => {
    raf = 0;
    if (!goal || !from) return;
    const t = reduced.matches ? 1 : Math.min(1, (now - started) / duration),
      progress = 1 - (1 - t) ** 3;
    current = {
      left: from.left + (goal.left - from.left) * progress,
      top: from.top + (goal.top - from.top) * progress,
      width: from.width + (goal.width - from.width) * progress,
      height: from.height + (goal.height - from.height) * progress,
    };
    paint(current);
    if (t < 1) raf = requestAnimationFrame(step);
  };
  return {
    get current() {
      return current;
    },
    to(next: Rect, immediate = false) {
      if (immediate) {
        cancelAnimationFrame(raf);
        raf = 0;
        current = from = goal = next;
        paint(next);
        return;
      }
      const unchanged =
        goal &&
        Math.abs(goal.left - next.left) < 0.01 &&
        Math.abs(goal.top - next.top) < 0.01 &&
        Math.abs(goal.width - next.width) < 0.01 &&
        Math.abs(goal.height - next.height) < 0.01;
      goal = next;
      if (unchanged && current) {
        paint(current);
        return;
      }
      if (!current || reduced.matches) {
        current = from = next;
        paint(next);
        return;
      }
      if (!raf) {
        from = current;
        started = performance.now();
        step(started);
      }
    },
    stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
