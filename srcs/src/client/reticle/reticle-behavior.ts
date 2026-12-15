import { PUBLIC_CONFIG } from "../../shared/public-config";
import type { Point, Rect } from "./reticle-geometry";

export type CvAction =
  "follow" | "brake" | "click" | "hold" | "drag" | "select" | "scroll" | "keyboard" | "reacquire" | "mode";
export type CvOwnership =
  "disabled" | "background" | "search" | "manual" | "pinned" | "auto-lock" | "user-follow" | "autonomous";
export type AttentionIntent = "approach" | "skim" | "inspect" | "hesitate" | "veer" | "recheck" | "homeward";
export type CvPhase = CvAction | AttentionIntent | "survey" | "pause";
export type ObservationKind = "heading" | "link" | "code" | "figure" | "text" | "field";

export interface Observation<T> {
  key: T | string;
  target: T | null;
  rect: Rect;
  /** Destination for the free-size reticle, in viewport top-left coordinates. */
  point: Point;
  label: string;
  distance: number;
  kind: ObservationKind;
  cluster: string;
  /** Angular bucket around the pointer home. */
  sector: number;
}

export type IntentWeights = Record<AttentionIntent, number>;

export interface MotionIntent {
  revision: number;
  primary: Point;
  secondary: Point;
  weights: IntentWeights;
  desiredSpeedPxPerSec: number;
  tangentBias: number;
  tetherStrength: number;
  /** A one-shot velocity change, consumed once for this revision. */
  impulsePxPerSec: number;
}

export interface AttentionContext<T> {
  cluster: string;
  clusterSince: number;
  current: Observation<T> | null;
  next: Observation<T> | null;
  queue: readonly Observation<T>[];
  interest: number;
  confidence: number;
  sector: number;
  recentSectors: readonly number[];
}

export interface BehaviorFrame<T> {
  ownership: CvOwnership;
  phase: CvPhase;
  dominantIntent: AttentionIntent | null;
  label: string;
  status: string;
  observation: Observation<T> | null;
  nextObservation: Observation<T> | null;
  motion: MotionIntent | null;
  context: AttentionContext<T>;
  active: boolean;
}

const captions: Record<CvPhase, [string, string]> = {
  follow: ["POINTER", "FOLLOW"],
  brake: ["POINTER", "BRAKING"],
  click: ["INPUT", "CLICK"],
  hold: ["INPUT", "HOLD"],
  drag: ["REGION", "DRAG"],
  select: ["TEXT", "SELECT"],
  scroll: ["VIEWPORT", "SCROLL"],
  keyboard: ["INPUT", "KEYBOARD"],
  reacquire: ["VIEWPORT", "REACQUIRE"],
  mode: ["CV", "MODE CHANGE"],
  survey: ["LOCAL FIELD", "SURVEY"],
  pause: ["LOCAL FIELD", "LISTEN"],
  approach: ["NEARBY OBJECT", "APPROACH"],
  skim: ["LOCAL EDGE", "SKIM"],
  inspect: ["NEARBY OBJECT", "INSPECT"],
  hesitate: ["LOCAL FIELD", "RECONSIDER"],
  veer: ["NEARBY OBJECT", "REDIRECT"],
  recheck: ["KNOWN OBJECT", "RECHECK"],
  homeward: ["POINTER FIELD", "RETURN"],
};
const semanticWeight: Record<ObservationKind, number> = {
  heading: 1.28,
  figure: 1.2,
  code: 1.16,
  link: 1.1,
  text: 1,
  field: 0.72,
};
const zeroWeights = (): IntentWeights => ({
  approach: 0,
  skim: 0,
  inspect: 0,
  hesitate: 0,
  veer: 0,
  recheck: 0,
  homeward: 0,
});
const between = (random: () => number, min: number, max: number) => min + random() * (max - min);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const pointDistance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Pure attention planner: no DOM writes, timers, rAF, locks or bookmark state. */
export function createReticleBehavior<T>(clock = () => performance.now(), random = Math.random) {
  const c = PUBLIC_CONFIG.reader.reticleBehavior.autonomy;
  const locomotion = PUBLIC_CONFIG.reader.reticleBehavior.locomotion;
  let lastInput = clock(),
    feedbackUntil = 0,
    phase: CvPhase = "survey";
  let ownership: CvOwnership = "user-follow",
    nextReplanAt = 0,
    intentSince = 0;
  let current: Observation<T> | null = null,
    queue: Observation<T>[] = [];
  let cluster = "",
    clusterSince = 0,
    clusterUntil = 0,
    revision = 0,
    lastIntent: AttentionIntent = "homeward";
  let currentIntent: AttentionIntent = "homeward",
    intentSpeed = locomotion.driftSpeedMinPxPerSec,
    tangentBias = 0,
    impulsePxPerSec = 0;
  let nextImpulseAt = 0,
    lastSector = -1,
    sectorBag: number[] = [];
  const recentSectors: number[] = [];
  const memory = new Map<T | string, { seen: number; visits: number }>();

  const context = (): AttentionContext<T> => ({
    cluster,
    clusterSince,
    current,
    next: queue[0] ?? null,
    queue: [...queue],
    interest: current
      ? clamp(semanticWeight[current.kind] - (memory.get(current.key)?.visits ?? 0) * 0.04, 0.2, 1)
      : 0,
    confidence: current ? (current.kind === "field" ? 0.45 : 0.82) : 0.45,
    sector: current?.sector ?? -1,
    recentSectors: [...recentSectors],
  });
  const clearAttention = () => {
    current = null;
    queue = [];
    cluster = "";
    clusterSince = clusterUntil = 0;
    nextReplanAt = 0;
  };
  const remember = (key: T | string) => {
    const old = memory.get(key);
    memory.delete(key);
    memory.set(key, { seen: clock(), visits: (old?.visits ?? 0) + 1 });
    while (memory.size > c.memoryLimit) memory.delete(memory.keys().next().value!);
  };
  const score = (
    item: Observation<T>,
    now: number,
    preferredCluster: string,
    previous: T | string | null,
  ) => {
    const known = memory.get(item.key);
    const freshness = known ? clamp((now - known.seen) / c.revisitCooldownMs, 0, 1) : 1;
    const clusterAffinity = preferredCluster && item.cluster === preferredCluster ? 0.46 : 0;
    const repetition = item.key === previous ? 0.8 : (known?.visits ?? 0) * 0.12;
    const distanceCost = (item.distance / Math.max(1, c.leash.maxRadiusPx)) * 0.34;
    return (
      semanticWeight[item.kind] +
      freshness * 0.72 +
      clusterAffinity -
      distanceCost -
      repetition +
      random() * 0.24
    );
  };
  const refillSectorBag = () => {
    sectorBag = Array.from({ length: c.sectorCount }, (_, index) => index);
    for (let index = sectorBag.length - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1));
      [sectorBag[index], sectorBag[swap]] = [sectorBag[swap], sectorBag[index]];
    }
    if (sectorBag.length > 1 && sectorBag[0] === lastSector)
      [sectorBag[0], sectorBag[1]] = [sectorBag[1], sectorBag[0]];
  };
  const nextSector = () => {
    if (!sectorBag.length) refillSectorBag();
    const sector = sectorBag.shift()!;
    lastSector = sector;
    recentSectors.push(sector);
    if (recentSectors.length > c.sectorCount * 2) recentSectors.shift();
    return sector;
  };
  const sectorDistance = (a: number, b: number) => Math.min(Math.abs(a - b), c.sectorCount - Math.abs(a - b));
  const chooseQueue = (items: Observation<T>[], now: number, keepCluster: boolean) => {
    const all = [
      ...new Map(
        items.map((item, index) => [
          item.key,
          {
            ...item,
            sector: Number.isInteger(item.sector)
              ? ((item.sector % c.sectorCount) + c.sectorCount) % c.sectorCount
              : index % c.sectorCount,
          },
        ]),
      ).values(),
    ] as Observation<T>[];
    const preferred = keepCluster ? cluster : "";
    const desired = Math.round(between(random, c.queueMin, c.queueMax));
    const selected: Observation<T>[] = [];
    let previous: T | string | null = current?.key ?? null;
    while (selected.length < desired && all.length) {
      const sector = nextSector();
      const exact = all.filter((item) => item.sector === sector);
      const directional = exact.length
        ? exact
        : all.filter((item) => {
            const nearest = Math.min(...all.map((candidate) => sectorDistance(candidate.sector, sector)));
            return sectorDistance(item.sector, sector) === nearest;
          });
      const sameCluster = preferred ? directional.filter((item) => item.cluster === preferred) : [];
      const pool = sameCluster.length ? sameCluster : directional;
      let bestIndex = 0,
        bestScore = -Infinity;
      for (let index = 0; index < pool.length; index++) {
        const candidateScore = score(pool[index], now, preferred, previous);
        if (candidateScore > bestScore) {
          bestScore = candidateScore;
          bestIndex = index;
        }
      }
      const pick = pool[bestIndex],
        remove = all.findIndex((item) => item.key === pick.key);
      all.splice(remove, 1);
      selected.push(pick);
      previous = pick.key;
    }
    return selected;
  };
  const chooseIntent = (distance: number, age: number): AttentionIntent => {
    let options: AttentionIntent[];
    if (distance > 72) options = age > 1100 ? ["veer", "approach", "recheck"] : ["approach", "veer", "skim"];
    else if (distance > 28) options = ["skim", "approach", "hesitate", "veer"];
    else options = ["inspect", "skim", "recheck", "hesitate"];
    options = options.filter((intent) => intent !== currentIntent && intent !== lastIntent);
    return options[Math.min(options.length - 1, Math.floor(random() * options.length))] ?? "approach";
  };
  const weightsFor = (dominant: AttentionIntent): IntentWeights => {
    const w = zeroWeights();
    w[dominant] = 0.7;
    if (dominant === "approach") {
      w.skim = 0.18;
      w.inspect = 0.12;
    } else if (dominant === "skim") {
      w.approach = 0.22;
      w.inspect = 0.08;
    } else if (dominant === "inspect") {
      w.skim = 0.2;
      w.recheck = 0.1;
    } else if (dominant === "hesitate") {
      w.inspect = 0.18;
      w.veer = 0.12;
    } else if (dominant === "veer") {
      w.approach = 0.2;
      w.skim = 0.1;
    } else if (dominant === "recheck") {
      w.approach = 0.16;
      w.inspect = 0.14;
    } else {
      w.approach = 0.18;
      w.skim = 0.12;
    }
    return w;
  };
  const speedFor = (intent: AttentionIntent) => {
    if (intent === "inspect" || intent === "hesitate")
      return between(random, locomotion.driftSpeedMinPxPerSec, locomotion.driftSpeedMaxPxPerSec);
    if (intent === "veer")
      return between(random, locomotion.cruiseSpeedMaxPxPerSec, locomotion.burstSpeedMaxPxPerSec);
    if (intent === "skim")
      return between(
        random,
        locomotion.cruiseSpeedMinPxPerSec * 0.9,
        locomotion.cruiseSpeedMaxPxPerSec * 0.9,
      );
    if (intent === "homeward")
      return between(
        random,
        locomotion.cruiseSpeedMinPxPerSec * 0.75,
        locomotion.cruiseSpeedMaxPxPerSec * 0.8,
      );
    return between(random, locomotion.cruiseSpeedMinPxPerSec, locomotion.cruiseSpeedMaxPxPerSec);
  };
  const changeIntent = (next: AttentionIntent, now: number) => {
    lastIntent = currentIntent;
    currentIntent = next;
    phase = next;
    intentSince = now;
    revision += 1;
    intentSpeed = speedFor(next);
    const magnitude =
      next === "inspect"
        ? 0.28
        : next === "hesitate"
          ? 0.48
          : next === "skim"
            ? 0.82
            : next === "veer"
              ? 0.68
              : 0.4;
    tangentBias = (random() < 0.5 ? -1 : 1) * between(random, magnitude * 0.55, magnitude);
    const eligible = next !== "inspect" && next !== "hesitate" && next !== "homeward";
    impulsePxPerSec = 0;
    if (eligible && now >= nextImpulseAt && random() < c.impulseChance) {
      impulsePxPerSec = between(
        random,
        locomotion.impulseSpeedMinPxPerSec,
        locomotion.impulseSpeedMaxPxPerSec,
      );
      nextImpulseAt = now + between(random, c.impulseCooldownMinMs, c.impulseCooldownMaxMs);
    }
  };
  const activate = (items: Observation<T>[], now: number, position: Point) => {
    queue = chooseQueue(items, now, false);
    current = queue.shift() ?? null;
    if (!current) return false;
    cluster = current.cluster;
    clusterSince = now;
    clusterUntil = now + between(random, c.clusterHoldMinMs, c.clusterHoldMaxMs);
    changeIntent(chooseIntent(pointDistance(position, current.point), 0), now);
    nextReplanAt = now + between(random, c.replanMinMs, c.replanMaxMs);
    return true;
  };
  const advance = (items: Observation<T>[], now: number, position: Point) => {
    if (current) remember(current.key);
    const keepCluster = now < clusterUntil;
    const refreshed = new Map(items.map((item) => [item.key, item]));
    queue = queue
      .map((item) => refreshed.get(item.key) ?? item)
      .filter((item) => item.target === null || refreshed.has(item.key));
    if (queue.length < 2)
      queue.push(
        ...chooseQueue(
          items.filter((item) => !queue.some((queued) => queued.key === item.key)),
          now,
          keepCluster,
        ),
      );
    current = queue.shift() ?? chooseQueue(items, now, keepCluster)[0] ?? null;
    if (!current) return false;
    const leavingCluster = !keepCluster;
    if (leavingCluster || current.cluster !== cluster) {
      cluster = current.cluster;
      clusterSince = now;
      clusterUntil = now + between(random, c.clusterHoldMinMs, c.clusterHoldMaxMs);
    }
    changeIntent(
      leavingCluster ? "homeward" : chooseIntent(pointDistance(position, current.point), now - intentSince),
      now,
    );
    nextReplanAt = now + between(random, c.replanMinMs, c.replanMaxMs);
    return true;
  };

  return {
    get phase() {
      return phase;
    },
    get memorySize() {
      return memory.size;
    },
    interact(action: CvAction) {
      const now = clock();
      lastInput = now;
      feedbackUntil = now + Math.max(c.captionMs, action === "click" ? 400 : 300);
      clearAttention();
      phase = action;
      ownership = "user-follow";
    },
    remember,
    invalidate(key: T | string) {
      if (current?.key === key) current = null;
      queue = queue.filter((item) => item.key !== key);
      nextReplanAt = 0;
    },
    suspend() {
      const now = clock();
      clearAttention();
      lastInput = now;
      feedbackUntil = 0;
      phase = "pause";
      ownership = "background";
    },
    step(options: {
      ownership: CvOwnership;
      candidates: () => Observation<T>[];
      position: Point;
      moving?: boolean;
    }): BehaviorFrame<T> {
      const now = clock();
      ownership = options.ownership;
      const autonomous = ownership === "autonomous" && now - lastInput >= c.quietMs && now >= feedbackUntil;
      if (!autonomous) {
        clearAttention();
        if (now >= feedbackUntil) {
          if (ownership === "user-follow") phase = options.moving ? "follow" : "survey";
          else if (ownership === "background" || ownership === "disabled") phase = "pause";
        }
        const [label, status] = captions[phase];
        return {
          ownership,
          phase,
          dominantIntent: null,
          label,
          status,
          observation: null,
          nextObservation: null,
          motion: null,
          context: context(),
          active: false,
        };
      }
      const itemsNeeded = !current || now >= nextReplanAt;
      const items = itemsNeeded ? options.candidates() : [];
      if (!current && !activate(items, now, options.position)) {
        phase = "survey";
        const [label, status] = captions[phase];
        return {
          ownership,
          phase,
          dominantIntent: null,
          label,
          status,
          observation: null,
          nextObservation: null,
          motion: null,
          context: context(),
          active: false,
        };
      }
      if (current && now >= nextReplanAt) {
        const distance = pointDistance(options.position, current.point),
          age = now - intentSince;
        if (distance < 30 || age > 1450) advance(items, now, options.position);
        else {
          const refreshed = items.find((item) => item.key === current!.key);
          if (refreshed) current = refreshed;
          changeIntent(chooseIntent(distance, age), now);
          nextReplanAt = now + between(random, c.replanMinMs, c.replanMaxMs);
        }
      }
      if (!current) {
        phase = "homeward";
        const [label, status] = captions[phase];
        return {
          ownership,
          phase,
          dominantIntent: "homeward",
          label,
          status,
          observation: null,
          nextObservation: null,
          motion: null,
          context: context(),
          active: false,
        };
      }
      const [fallbackLabel, status] = captions[currentIntent],
        next = queue[0] ?? current;
      const motion: MotionIntent = {
        revision,
        primary: current.point,
        secondary: next.point,
        weights: weightsFor(currentIntent),
        desiredSpeedPxPerSec: intentSpeed,
        tangentBias,
        tetherStrength: 1,
        impulsePxPerSec,
      };
      return {
        ownership,
        phase,
        dominantIntent: currentIntent,
        label: current.label || fallbackLabel,
        status,
        observation: current,
        nextObservation: queue[0] ?? null,
        motion,
        context: context(),
        active: true,
      };
    },
  };
}
