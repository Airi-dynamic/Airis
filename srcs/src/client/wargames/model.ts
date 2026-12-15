/** Offline film-inspired game rules. Demography and deployments are authored fiction. */
import {
  FACTIONS,
  REGIONS,
  REGION_INDEX,
  REGION_BY_CITY,
  CITY_BY_ID,
  nearbyRegions,
  findCities,
  affiliation,
  type FactionId,
} from "./geography";
import { makeTrajectory, distance, type Trajectory, type GeoPoint } from "./motion";
import { platformPosition, platformMotion } from "./units";
import { createDeployments, type PlatformKind } from "./deployment";
import { type Vec3 } from "./motion";
export { FACTIONS, type FactionId } from "./geography";
export { SCENARIOS, type ScenarioSpec } from "./scenarios";
import { SCENARIOS, type ScenarioSpec } from "./scenarios";
export type Mode = "play" | "watch" | "joshua";
export type View = "world" | "polar" | "theater" | "overview";

/** Invented ordnance classes: authored timing, area and power; no real nuclear yield/performance data. */
export const PAYLOADS = [
  { id: "A", radius: 55, power: 0.6, heads: 1, durationScale: 0.8, heightScale: 0.65 },
  { id: "B", radius: 105, power: 0.8, heads: 2, durationScale: 1, heightScale: 1 },
  { id: "C", radius: 205, power: 1.15, heads: 1, durationScale: 1.35, heightScale: 1.6 },
  { id: "M", radius: 85, power: 0.75, heads: 6, durationScale: 1.15, heightScale: 1.25 },
] as const;
export const RULES = {
  turnSeconds: 60,
  maxTurns: 60,
  idleTurns: 3,
  maxMissiles: 50000,
  maxWarheads: 150000,
  maxIntents: 128,
  footprintKm: 160,
};
export const THEATERS: Record<string, [number, number, number, number]> = {
  world: [-180, -60, 180, 85],
  "north-america": [-170, 13, -48, 77],
  europe: [-15, 30, 50, 72],
  "soviet-union": [19, 32, 180, 80],
  "east-asia": [75, -8, 175, 65],
  "south-asia": [45, -5, 110, 45],
  "middle-east": [15, 5, 80, 50],
  africa: [-20, -38, 55, 38],
  "south-america": [-90, -58, -30, 15],
  oceania: [110, -50, 180, 12],
};
export interface StrategyCandidate {
  id: string;
  first: number;
  city: number;
  interval: number;
  reserve: number;
  delay: number;
  escalation: number;
  parent?: string;
}
export const DEFAULT_STRATEGY: StrategyCandidate = {
  id: "baseline",
  first: 0.55,
  city: 0.52,
  interval: 1,
  reserve: 0.08,
  delay: 0,
  escalation: 0,
};
export type ConflictPhase = "standby" | "warning" | "retaliation" | "alliance" | "global";
export type Readiness =
  | "patrol"
  | "alert"
  | "confirmed"
  | "dispersal"
  | "limited"
  | "retaliation"
  | "alliance"
  | "global"
  | "degraded"
  | "exhausted";
export interface FactionState {
  readiness: Readiness;
  active: boolean;
  activeFrom: number;
  attackedAt: number | null;
  enemies: FactionId[];
  launches: number;
  doctrine: StrategyCandidate;
  phase: ConflictPhase;
  cause: string;
}
export interface RegionState {
  id: string;
  population: number;
  initialPopulation: number;
  buildings: number;
  initialBuildings: number;
  integrity: number;
  affectedMask: number;
  cellHealth: number[];
  casualties: number;
  damagedBuildings: number;
  affectedArea: number;
}
export interface Platform extends GeoPoint {
  id: string;
  faction: FactionId;
  country: string;
  name: string;
  kind: PlatformKind;
  formation: string | null;
  area: string;
  patrolOffset: number;
  position: Vec3;
  lostPosition: Vec3 | null;
  home: string | null;
  activity: { time: number; state: string; reason: string }[];
  mission: "ready" | "patrol" | "returning" | "lost" | "transit" | "sortie" | "resupply";
  patrolSeconds: number;
  returnAt: number | null;
  returnOrigin: GeoPoint | null;
  lostAt: number | null;
  integrity: number;
  stock: number;
  initialStock: number;
  capacity: number;
  ready: number;
  region: number;
  patrol: GeoPoint[];
  positionHistory: { time: number; lon: number; lat: number }[];
}
export interface CityIntent {
  id: number;
  faction: FactionId;
  city: string;
}
export interface LaunchOrder {
  targetUnit?: string;
  observedPosition?: GeoPoint;
  observedAt?: number;
  id: number;
  faction: FactionId;
  source: string;
  target: string;
  count: number;
  turn: number;
  reason: string;
}
export interface Warhead {
  power: number;
  region: number;
  destination: GeoPoint;
  hit: boolean;
  radius: number;
}
export interface Missile {
  profile: string;
  id: number;
  faction: FactionId;
  source: string;
  region: number;
  trajectory: Trajectory;
  heads: Warhead[];
  stage: "flight" | "split" | "impact";
  launched: number;
  arrives: number;
}
export interface Impact extends GeoPoint {
  power: number;
  id: number;
  missile: number;
  faction: FactionId;
  time: number;
  radius: number;
  regions: number[];
}
export interface SimulationEvent {
  id: number;
  turn: number;
  time: number;
  type: "launch" | "split" | "impact" | "join" | "phase" | "destroyed" | "decision";
  faction: FactionId;
  text: string;
  cause?: string;
  source?: string;
  region?: number;
  count?: number;
}
export interface EvaluationResult {
  winner: FactionId | null;
  outcome: "stand-down" | "mutual-destruction" | "destruction" | "no-decision" | "advantage";
  viability: Record<FactionId, number>;
  survivors: Record<FactionId, number>;
  score: number;
  coverage: number;
  continents: string[];
}
export interface WorldState {
  version: 2;
  seed: string;
  scenario: string;
  scale: number;
  turn: number;
  time: number;
  rng: number;
  idle: number;
  firstStrike: number | null;
  regions: RegionState[];
  platforms: Platform[];
  factions: Record<FactionId, FactionState>;
  intents: CityIntent[];
  missiles: Missile[];
  impacts: Impact[];
  events: SimulationEvent[];
  history: LaunchOrder[];
  nextOrder: number;
  nextMissile: number;
  nextEvent: number;
  launched: number;
  finished: boolean;
  result: EvaluationResult | null;
}
export interface FactionObservation {
  faction: FactionId;
  turn: number;
  firstStrike: number | null;
  scenario: string;
  platforms: Platform[];
  readiness: Readiness;
  contacts: {
    id: string;
    faction: FactionId;
    kind: PlatformKind;
    position: GeoPoint;
    time: number;
    region: number;
  }[];
  regions: { index: number; integrity: number; faction: FactionId | null; assigned: number }[];
  ownIntents: CityIntent[];
  phase: ConflictPhase;
  activeFrom: number;
  attackedAt: number | null;
  enemies: FactionId[];
  launches: number;
}
export function hash(text: string): number {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0 || 1;
}
export function random(state: { rng: number }): number {
  let x = state.rng;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  state.rng = x >>> 0;
  return state.rng / 4294967296;
}
export const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));
export function scenarioById(id: string): ScenarioSpec {
  const s = SCENARIOS.find((s) => s.id === id);
  if (!s) throw new Error(`Unknown scenario: ${id}`);
  return s;
}

export function allied(a: FactionId, b: FactionId | null) {
  if (!b) return false;
  const west: FactionId[] = ["usa", "uk", "france", "israel", "south-africa"];
  return a === b || (west.includes(a) && west.includes(b));
}
export function createWorld(
  seed: string,
  scenario = SCENARIOS[0].id,
  scale = 1,
  candidate = DEFAULT_STRATEGY,
): WorldState {
  const spec = scenarioById(scenario);
  if (![1, 2, 4].includes(scale)) throw new Error("scale must be 1, 2 or 4");
  const regions = REGIONS.map((r) => {
    const n = hash(r.id);
    const population = 60000 + (n % 900000),
      buildings = 12000 + (n % 110000);
    return {
      id: r.id,
      population,
      initialPopulation: population,
      buildings,
      initialBuildings: buildings,
      integrity: 100,
      affectedMask: 0,
      cellHealth: Array(16).fill(1),
      casualties: 0,
      damagedBuildings: 0,
      affectedArea: 0,
    };
  });
  const platforms = createDeployments(scale);
  const factions = Object.fromEntries(
    FACTIONS.map((f) => [
      f,
      {
        readiness: "patrol",
        active: false,
        activeFrom: 0,
        attackedAt: null,
        enemies: [],
        launches: 0,
        doctrine: { ...candidate, id: `${candidate.id}/${f}` },
        phase: "standby",
        cause: "NO LAUNCH DETECTED",
      },
    ]),
  ) as unknown as Record<FactionId, FactionState>;
  factions[spec.initiator].enemies = [spec.opponent];
  factions[spec.opponent].enemies = [spec.initiator];
  return {
    version: 2,
    seed,
    scenario,
    scale,
    turn: 0,
    time: 0,
    rng: hash(seed),
    idle: 0,
    firstStrike: null,
    regions,
    platforms,
    factions,
    intents: [],
    missiles: [],
    impacts: [],
    events: [],
    history: [],
    nextOrder: 1,
    nextMissile: 1,
    nextEvent: 1,
    launched: 0,
    finished: false,
    result: null,
  };
}
export function queueCity(world: WorldState, faction: FactionId, query: string): CityIntent {
  if (world.finished) throw new Error("SIMULATION COMPLETE");
  if (world.turn >= RULES.maxTurns) throw new Error("LAUNCH PHASE COMPLETE");
  const matches = findCities(query);
  if (matches.length !== 1)
    throw new Error(matches.length ? "AMBIGUOUS CITY — USE CITY ID" : "CITY NOT FOUND");
  const city = matches[0];
  if (affiliation(city) === faction) throw new Error("SELECT A FOREIGN CITY");
  if (world.regions[REGION_INDEX.get(REGION_BY_CITY.get(city.id)!)!].integrity <= 0)
    throw new Error("REGION ALREADY DESTROYED");
  if (world.intents.some((i) => i.faction === faction && i.city === city.id))
    throw new Error("CITY ALREADY LISTED");
  if (world.intents.length >= RULES.maxIntents) throw new Error("TARGET LIST FULL");
  const intent = { id: world.nextOrder, faction, city: city.id };
  cityOrders(world, [...world.intents, intent]);
  world.nextOrder++;
  world.intents.push(intent);
  return intent;
}
export function observe(world: WorldState, faction: FactionId): FactionObservation {
  const state = world.factions[faction],
    assigned = new Map<number, number>();
  for (const m of world.missiles)
    if (m.faction === faction && m.stage !== "impact")
      for (const h of m.heads) assigned.set(h.region, (assigned.get(h.region) || 0) + 1);
  return {
    faction,
    readiness: state.readiness,
    contacts: world.platforms
      .filter(
        (p) =>
          p.faction !== faction &&
          (p.lostAt === null || p.lostAt > Math.max(0, world.time - 60)) &&
          (!["sub", "attack-sub"].includes(p.kind) ||
            (world.firstStrike !== null &&
              hash(`${faction}/${p.id}/${Math.floor(world.turn / 3)}`) % 3 === 0)),
      )
      .map((p) => ({
        id: p.id,
        faction: p.faction,
        kind: p.kind,
        position: platformPosition(p, Math.max(0, world.time - 60)),
        time: Math.max(0, world.time - 60),
        region: p.region,
      })),
    turn: world.turn,
    firstStrike: world.firstStrike,
    scenario: world.scenario,
    platforms: world.platforms
      .filter((p) => p.faction === faction)
      .map((p) => ({
        ...p,
        patrol: p.patrol.map((c) => ({ ...c })),
        positionHistory: p.positionHistory.map((c) => ({ ...c })),
      })),
    regions: world.regions.map((r, index) => ({
      index,
      integrity: r.integrity,
      faction: REGIONS[index].faction,
      assigned: assigned.get(index) || 0,
    })),
    ownIntents: world.intents.filter((i) => i.faction === faction).map((i) => ({ ...i })),
    phase: state.phase,
    activeFrom: state.activeFrom,
    attackedAt: state.attackedAt,
    enemies: [...state.enemies],
    launches: state.launches,
  };
}
export function planAI(
  obs: FactionObservation,
  strategy: StrategyCandidate,
  seed: string,
): Omit<LaunchOrder, "id">[] {
  if (obs.turn >= RULES.maxTurns) return [];
  const opening = obs.firstStrike === null && obs.faction === scenarioById(obs.scenario).initiator;
  if (!opening && (obs.phase === "standby" || obs.phase === "warning" || obs.activeFrom > obs.turn))
    return [];
  if (!opening && obs.attackedAt !== null && obs.turn < obs.attackedAt + strategy.delay) return [];
  if (obs.turn % strategy.interval !== 0) return [];
  if (obs.readiness === "exhausted" || (obs.readiness === "degraded" && obs.turn % 2 !== 0)) return [];
  if (
    !obs.platforms.some(
      (p) =>
        p.integrity > 0 &&
        p.ready <= obs.turn + 1 &&
        p.capacity > 0 &&
        p.stock > Math.floor(p.initialStock * strategy.reserve),
    )
  )
    return [];
  const scores = new Map(
    obs.regions.map((r) => [r.index, hash(`${seed}/${obs.faction}/${r.index}/${obs.turn}`) % 1000]),
  );
  const targets = obs.regions
    .filter((r) => (r.faction ? obs.enemies.includes(r.faction) : obs.phase === "global") && r.integrity > 4)
    .sort(
      (a, b) =>
        (a.assigned - b.assigned) * 10 +
        (b.integrity - a.integrity) / 100 +
        (scores.get(a.index)! - scores.get(b.index)!) / 10000,
    );
  if (!targets.length) return [];
  const orders: Omit<LaunchOrder, "id">[] = [];
  let cursor = 0;
  const focus = THEATERS[scenarioById(obs.scenario).focus];
  const contacts = obs.contacts
    .filter((c) => obs.enemies.includes(c.faction))
    .sort((a, b) => {
      const inside = (p: GeoPoint) =>
        focus && p.lon >= focus[0] && p.lon <= focus[2] && p.lat >= focus[1] && p.lat <= focus[3] ? 0 : 1;
      return inside(a.position) - inside(b.position) || a.id.localeCompare(b.id);
    });
  for (const p of obs.platforms) {
    if (p.integrity <= 0 || p.ready > obs.turn + 1) continue;
    let budget = Math.min(p.capacity, Math.max(0, p.stock - Math.floor(p.initialStock * strategy.reserve)));
    if (!opening && obs.phase !== "global")
      budget = Math.min(budget, Math.ceil(p.initialStock * (obs.scenario === "escalation" ? 0.025 : 0.12)));
    if (opening)
      budget = Math.min(
        budget,
        Math.max(
          1,
          Math.ceil(p.initialStock * strategy.first * (obs.scenario === "escalation" ? 0.08 : 0.22)),
        ),
      );
    while (budget > 0) {
      const target = targets[cursor++ % targets.length];
      const count = Math.min(budget, strategy.city > 0.65 ? 2 : 1);
      const contact =
        cursor % (opening && scenarioById(obs.scenario).trigger ? 2 : 6) === 0
          ? contacts[(Math.floor(cursor / 6) + obs.turn) % Math.max(1, contacts.length)]
          : undefined;
      orders.push({
        ...(contact
          ? { targetUnit: contact.id, observedPosition: contact.position, observedAt: contact.time }
          : {}),
        faction: obs.faction,
        source: p.id,
        target: REGIONS[contact?.region ?? target.index].cityIds[0],
        count,
        turn: obs.turn + 1,
        reason: contact
          ? `${obs.phase.toUpperCase()} / OBSERVED ${contact.kind.toUpperCase()} CONTACT`
          : opening
            ? scenarioById(obs.scenario).trigger || "SCENARIO FIRST STRIKE"
            : `${obs.phase.toUpperCase()} / ${target.faction ? "REGIONAL RESPONSE" : "EXTENDED THEATER ESCALATION"}`,
      });
      budget -= count;
    }
  }
  return orders;
}
export interface Loss {
  casualties: number;
  buildings: number;
  area: number;
  regions: number[];
}
/** Fictional area-effect rule. The 16 cell occupancies make overlap accounting bounded and conserved. */
export function applyFootprint(regions: RegionState[], center: GeoPoint, radius: number, power = 1): Loss {
  let casualties = 0,
    buildings = 0,
    area = 0;
  const touched: number[] = [];
  for (const i of nearbyRegions(center, radius)) {
    const geometry = REGIONS[i],
      state = regions[i];
    let hit = false;
    for (let c = 0; c < 16; c++) {
      const d = distance(center, geometry.cells[c]);
      if (d > radius) continue;
      hit = true;
      const previous = state.cellHealth[c],
        remaining = Math.max(0, previous - (0.4 + 0.6 * (1 - d / radius)) * power);
      state.cellHealth[c] = remaining;
      if (!(state.affectedMask & (1 << c))) {
        state.affectedMask |= 1 << c;
        const newly = geometry.area / 16;
        state.affectedArea += newly;
        area += newly;
      }
    }
    if (!hit) continue;
    touched.push(i);
    const ratio = state.cellHealth.reduce((n, v) => n + v, 0) / 16,
      newPopulation = Math.round(state.initialPopulation * ratio),
      newBuildings = Math.round(state.initialBuildings * ratio * ratio);
    casualties += state.population - newPopulation;
    buildings += state.buildings - newBuildings;
    state.population = newPopulation;
    state.buildings = newBuildings;
    state.casualties = state.initialPopulation - newPopulation;
    state.damagedBuildings = state.initialBuildings - newBuildings;
    state.integrity = ratio * 100;
  }
  return { casualties, buildings, area, regions: touched };
}
/** Reserve a whole city command transactionally, without exposing platform management to the player. */
export function cityOrders(world: WorldState, intents = world.intents): LaunchOrder[] {
  const remaining = new Map(
    world.platforms.map((p) => [
      p.id,
      p.integrity > 0 && p.ready <= world.turn + 1 ? Math.min(p.stock, p.capacity) : 0,
    ]),
  );
  const orders: LaunchOrder[] = [];
  for (const intent of intents) {
    let count = 3 * world.scale;
    const available = world.platforms
      .filter((p) => p.faction === intent.faction)
      .sort((a, b) => remaining.get(b.id)! - remaining.get(a.id)! || a.id.localeCompare(b.id));
    for (const p of available) {
      const n = Math.min(count, remaining.get(p.id)!);
      if (!n) continue;
      orders.push({
        id: intent.id,
        faction: intent.faction,
        source: p.id,
        target: intent.city,
        count: n,
        turn: world.turn + 1,
        reason: "CITY COMMAND",
      });
      remaining.set(p.id, remaining.get(p.id)! - n);
      count -= n;
      if (!count) break;
    }
    if (count) throw new Error("INSUFFICIENT READY CAPACITY — REMOVE A CITY OR HOLD THIS TURN");
  }
  return orders;
}
function cityFootprint(city: GeoPoint, h: number): GeoPoint {
  return {
    lon: ((city.lon + (h - 1) * 0.08 + 540) % 360) - 180,
    lat: Math.max(-89, Math.min(89, city.lat + (h === 1 ? 0.08 : -0.04))),
  };
}

function event(
  world: WorldState,
  type: SimulationEvent["type"],
  faction: FactionId,
  text: string,
  details: Partial<SimulationEvent> = {},
) {
  world.events.push({
    id: world.nextEvent++,
    turn: world.turn + 1,
    time: world.time,
    type,
    faction,
    text,
    ...details,
  });
}
function activate(world: WorldState, faction: FactionId, phase: ConflictPhase, cause: string, next: number) {
  const f = world.factions[faction];
  if (f.phase === phase) return;
  f.phase = phase;
  f.active = phase !== "standby" && phase !== "warning";
  f.activeFrom = next;
  f.cause = cause;
  event(world, "phase", faction, `${faction.toUpperCase()} / ${phase.toUpperCase()}`, { cause });
  if (phase === "global")
    f.enemies = [...new Set([...f.enemies, ...FACTIONS.filter((e) => e !== faction && !allied(faction, e))])];
}
export function resolveTurn(world: WorldState, human: FactionId | null = null): WorldState {
  if (world.finished) return world;
  world.events = [];
  world.missiles = world.missiles.filter((m) => m.stage !== "impact");
  const next = world.turn + 1,
    end = next * RULES.turnSeconds,
    orders: LaunchOrder[] = [];
  // Every actor reads the same pre-turn observation. Opening AI is disabled in manual play.
  for (const f of FACTIONS)
    if (
      f !== human &&
      (world.firstStrike !== null || human === null) &&
      !world.intents.some((i) => i.faction === f)
    )
      for (const o of planAI(observe(world, f), world.factions[f].doctrine, world.seed))
        orders.push({ ...o, id: world.nextOrder++ });
  orders.push(...cityOrders(world));
  world.intents = [];
  const opening = world.firstStrike === null;
  const used = new Map<string, number>();
  let launched = 0;
  for (const order of orders) {
    const source = world.platforms.find((p) => p.id === order.source)!,
      city = CITY_BY_ID.get(order.target)!;
    if (next > RULES.maxTurns || !source || source.integrity <= 0 || !city) continue;
    const count = Math.min(order.count, source.stock, source.capacity - (used.get(source.id) || 0));
    if (count <= 0) continue;
    used.set(source.id, (used.get(source.id) || 0) + count);
    source.stock -= count;
    const faction = world.factions[order.faction],
      defendingFaction = order.targetUnit
        ? world.platforms.find((p) => p.id === order.targetUnit)?.faction || null
        : affiliation(city),
      defender = defendingFaction ? world.factions[defendingFaction] : null;
    if (world.firstStrike === null) world.firstStrike = next;
    faction.active = true;
    if (faction.phase === "standby")
      activate(world, order.faction, "retaliation", "FIRST STRIKE COMMAND", next);
    if (defendingFaction && !faction.enemies.includes(defendingFaction))
      faction.enemies.push(defendingFaction);
    if (defender && !defender.enemies.includes(order.faction)) defender.enemies.push(order.faction);
    if (defender && defendingFaction && defender.attackedAt === null) {
      defender.attackedAt = next;
      activate(
        world,
        defendingFaction,
        "retaliation",
        `DETECTED LAUNCH FROM ${order.faction.toUpperCase()}`,
        next,
      );
    }
    faction.launches += count;
    launched += count;
    const region = REGION_INDEX.get(REGION_BY_CITY.get(city.id)!)!;
    for (let i = 0; i < count; i++) {
      const start = world.time + random(world) * 38;
      const payload = PAYLOADS[Math.floor(random(world) * PAYLOADS.length)];
      const aim = order.observedPosition || city;
      const trajectory = makeTrajectory(platformPosition(source, start), aim, start, source.kind, payload);
      const neighbours = nearbyRegions(city, 300).filter(
        (r) => REGIONS[r].faction === REGIONS[region].faction && world.regions[r].integrity > 0,
      );
      const heads: Warhead[] = [];
      for (let h = 0; h < payload.heads; h++) {
        const target =
          h === 0 ? region : (neighbours[Math.floor(random(world) * neighbours.length)] ?? region);
        const placeIds = REGIONS[target].cityIds;
        const place = CITY_BY_ID.get(placeIds[Math.floor(random(world) * placeIds.length)])!;
        const anchor =
          order.observedPosition ||
          (order.reason === "CITY COMMAND" ? cityFootprint(city, h) : h === 0 ? city : place);
        heads.push({
          region: target,
          destination: { lon: anchor.lon, lat: anchor.lat },
          hit: random(world) < 0.96,
          radius: payload.radius * (0.75 + random(world) * 0.5),
          power: payload.power * (0.9 + random(world) * 0.2),
        });
      }
      world.missiles.push({
        profile: payload.id,
        id: world.nextMissile++,
        faction: order.faction,
        source: source.id,
        region,
        trajectory,
        heads,
        stage: "flight",
        launched: next,
        arrives: start + trajectory.duration,
      });
    }
    world.history.push({ ...order, count });
    event(world, "decision", order.faction, order.reason, {
      source: source.id,
      region,
      cause: faction.cause,
    });
    event(world, "launch", order.faction, `${source.name} / ${city.name.toUpperCase()}`, {
      source: source.id,
      region,
      count,
    });
  }
  const previousImpactCount = world.impacts.length;
  for (const missile of world.missiles) {
    const phase =
      missile.arrives <= end
        ? "impact"
        : missile.trajectory.start + missile.trajectory.duration * 0.76 <= end
          ? "split"
          : "flight";
    if (phase !== "flight" && missile.stage === "flight")
      event(world, "split", missile.faction, "SEPARATION DETECTED", {
        time: missile.trajectory.start + missile.trajectory.duration * 0.76,
        region: missile.region,
      });
    missile.stage = phase;
    if (phase !== "impact") continue;
    for (const head of missile.heads) {
      if (!head.hit) continue;
      const loss = applyFootprint(world.regions, head.destination, head.radius, head.power);
      world.impacts.push({
        id: world.impacts.length + 1,
        missile: missile.id,
        faction: missile.faction,
        time: missile.arrives,
        lon: head.destination.lon,
        lat: head.destination.lat,
        radius: head.radius,
        power: head.power,
        regions: loss.regions,
      });
      event(world, "impact", missile.faction, `IMPACT / ${REGIONS[head.region].name.toUpperCase()}`, {
        time: missile.arrives,
        region: head.region,
      });
    }
  }
  // All launches precede all damage. Platforms can no longer launch only at the next decision boundary.
  const newImpacts = world.impacts.slice(previousImpactCount).sort((a, b) => a.time - b.time || a.id - b.id);
  for (const platform of world.platforms) {
    const previous = platform.integrity;
    let positionTime = -1;
    let location = { lon: platform.lon, lat: platform.lat };
    for (const impact of newImpacts) {
      if (platform.integrity <= 5) break;
      if (!platform.patrol.length && Math.abs(platform.lat - impact.lat) > impact.radius / 110) continue;
      if (positionTime !== impact.time) {
        location = platformPosition(platform, impact.time);
        positionTime = impact.time;
      }
      const d = distance(location, impact);
      if (d <= impact.radius) {
        platform.integrity = Math.max(
          0,
          platform.integrity - 100 * (0.4 + 0.6 * (1 - d / impact.radius)) * impact.power,
        );
        if (platform.integrity <= 5 && platform.lostAt === null) {
          platform.lostPosition = platformMotion(platform, impact.time).position;
          platform.lostAt = impact.time;
        }
      }
    }
    if (platform.integrity <= 5) {
      platform.lostAt ??= end;
      platform.mission = "lost";
      platform.integrity = 0;
      platform.stock = 0;
      if (previous > 0)
        event(world, "destroyed", platform.faction, `${platform.name} LOST`, { source: platform.id });
    }
    if (platform.patrol.length) {
      const p = platformPosition(platform, end);
      if (
        platform.initialStock > 0 &&
        platform.stock === 0 &&
        platform.integrity > 0 &&
        platform.returnAt === null
      ) {
        platform.returnAt = end;
        platform.returnOrigin = p;
        platform.mission = "returning";
      }
      if (
        platform.returnAt !== null &&
        end >= platform.returnAt + platform.patrolSeconds * 0.4 &&
        platform.integrity > 0
      )
        platform.mission =
          end < platform.returnAt + platform.patrolSeconds * 0.4 + 180 ? "resupply" : "ready";
      platform.position = platform.lostPosition || platformMotion(platform, end).position;
      platform.lon = p.lon;
      platform.lat = p.lat;
      platform.positionHistory.push({ time: end, ...p });
    }
  }

  if (world.firstStrike !== null) {
    const elapsed = next - world.firstStrike;
    const spec = scenarioById(world.scenario);
    // Evaluate intervention eligibility against one shared evidence snapshot, before any faction transitions.
    const attackers = FACTIONS.filter((f) => world.factions[f].launches > 0);
    const threatened = new Set(
      world.history.map((o) =>
        o.targetUnit
          ? world.platforms.find((p) => p.id === o.targetUnit)?.faction || null
          : affiliation(CITY_BY_ID.get(o.target)!),
      ),
    );
    const regionalExchange = attackers.length >= 3;
    for (const f of FACTIONS) {
      const state = world.factions[f];
      if (opening && state.phase === "standby")
        activate(world, f, "warning", `FIRST STRIKE DETECTED / TURN ${world.firstStrike}`, next);
      if (
        elapsed >= (spec.regions.includes(f) ? 2 : 3) &&
        state.phase === "warning" &&
        (spec.regions.includes(f) || [...threatened].some((v) => allied(f, v)))
      ) {
        state.enemies = FACTIONS.filter((e) => e !== f && !allied(f, e) && world.factions[e].launches > 0);
        if (!state.enemies.length)
          state.enemies = [
            scenarioById(world.scenario).initiator === f
              ? scenarioById(world.scenario).opponent
              : scenarioById(world.scenario).initiator,
          ];
        activate(
          world,
          f,
          "alliance",
          `ALLIANCE RESPONSE / THREATENED ${[...threatened].join(" + ").toUpperCase()}`,
          next,
        );
      }
      if (
        elapsed >=
          Math.max(
            3,
            Math.round(2 + scenarioById(world.scenario).escalation * 0.5) + state.doctrine.escalation,
          ) &&
        state.phase !== "global" &&
        regionalExchange
      )
        activate(
          world,
          f,
          "global",
          `GENERAL MOBILIZATION / DETECTED ${attackers.join(" + ").toUpperCase()}`,
          next,
        );
    }
  }
  for (const f of FACTIONS) {
    const state = world.factions[f],
      units = world.platforms.filter((p) => p.faction === f);
    const readiness: Readiness = !units.some((p) => p.stock > 0 && p.integrity > 0)
      ? "exhausted"
      : units.filter((p) => p.kind === "command").every((p) => p.integrity === 0)
        ? "degraded"
        : state.phase === "standby"
          ? "patrol"
          : state.phase === "warning"
            ? next - (world.firstStrike || next) > 1
              ? "dispersal"
              : "alert"
            : state.phase === "retaliation"
              ? state.launches
                ? world.scenario === "escalation" && next - (world.firstStrike ?? next) < 4
                  ? "limited"
                  : "retaliation"
                : "confirmed"
              : state.phase;
    if (state.readiness !== readiness) {
      state.readiness = readiness;
      event(world, "decision", f, `${readiness.toUpperCase()} / ${state.cause}`, { cause: state.cause });
    }
    for (const p of units) {
      if (p.kind === "bomber" && p.integrity > 0 && p.stock > 0)
        p.mission = state.readiness === "dispersal" ? "transit" : state.active ? "sortie" : "patrol";
      if (p.integrity > 0 && p.initialStock === 0 && p.patrol.length)
        p.mission = p.kind === "supply" && next % 8 < 2 ? "resupply" : next < 3 ? "transit" : "patrol";
      if (p.activity.at(-1)?.state !== p.mission) {
        p.activity.push({ time: end, state: p.mission, reason: state.cause || "ASSIGNED OPERATING AREA" });
        event(world, "decision", f, `${p.id} / ${p.mission.toUpperCase()} / ${p.area}`, {
          source: p.id,
          cause: state.cause || "ASSIGNED OPERATING AREA",
        });
      }
      p.position = p.lostPosition || platformMotion(p, end).position;
    }
  }
  world.turn = next;
  world.time = end;
  world.launched += launched;
  world.idle = launched === 0 && !world.missiles.some((m) => m.stage !== "impact") ? world.idle + 1 : 0;
  if (
    world.idle >= RULES.idleTurns ||
    (next >= RULES.maxTurns && !world.missiles.some((m) => m.stage !== "impact"))
  ) {
    world.finished = true;
    world.result = evaluate(world);
  }
  return world;
}
export function evaluate(world: WorldState): EvaluationResult {
  const viability = {} as Record<FactionId, number>,
    survivors = {} as Record<FactionId, number>;
  for (const f of FACTIONS) {
    const regions = world.regions.filter((_, i) => REGIONS[i].faction === f),
      platforms = world.platforms.filter((p) => p.faction === f);
    const population =
        regions.reduce((n, r) => n + r.population, 0) /
        Math.max(
          1,
          regions.reduce((n, r) => n + r.initialPopulation, 0),
        ),
      infrastructure = regions.reduce((n, r) => n + r.integrity, 0) / Math.max(1, regions.length * 100),
      stock =
        platforms.reduce((n, p) => n + p.stock, 0) /
        Math.max(
          1,
          platforms.reduce((n, p) => n + p.initialStock, 0),
        );
    survivors[f] = population;
    viability[f] = 0.5 * population + 0.35 * infrastructure + 0.15 * stock;
  }
  const participants = FACTIONS.filter((f) => world.factions[f].active),
    winners = participants.filter(
      (f) =>
        viability[f] >= 0.7 &&
        world.factions[f].enemies.length &&
        world.factions[f].enemies.every((e) => viability[e] < 0.2),
    );
  const winner = winners.length === 1 ? winners[0] : null,
    mutual = participants.some(
      (f) => viability[f] < 0.2 && world.factions[f].enemies.some((e) => viability[e] < 0.2),
    ),
    destroyed = participants.some((f) => viability[f] < 0.2);
  const protagonist = scenarioById(world.scenario).initiator;
  return {
    winner,
    outcome: !world.launched
      ? "stand-down"
      : winner
        ? "advantage"
        : mutual
          ? "mutual-destruction"
          : destroyed
            ? "destruction"
            : "no-decision",
    viability,
    survivors,
    score: 100 * viability[protagonist] + 20 * survivors[protagonist] - world.launched * 0.001,
    coverage: world.regions.filter((r) => r.affectedMask).length / world.regions.length,
    continents: [
      ...new Set(world.regions.flatMap((r, i) => (r.affectedMask ? [REGIONS[i].continent] : []))),
    ].sort(),
  };
}
