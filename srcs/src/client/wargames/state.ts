import { FACTIONS, REGIONS, CITY_BY_ID } from "./geography";
import {
  SCENARIOS,
  RULES,
  PAYLOADS,
  type WorldState,
  type Mode,
  type View,
  type FactionId,
  type Missile,
} from "./model";
import { theaterBounds } from "./projection";
import { PLATFORM_KINDS } from "./units";
import type { SearchState } from "./search";
import type { ToyLaunch } from "../portal/toys/portal-toy-registry";
export type Screen = "catalog" | "side" | "targets" | "situation";
export interface GameSession {
  kind: "wargames";
  runId: string;
  revision: number;
  computedThrough: number;
  version: 2;
  launch: ToyLaunch;
  step: number;
  mode: Mode;
  side: FactionId;
  world: WorldState;
  search: SearchState | null;
  view: View;
  theater: string;
  speed: number;
  autoplay: boolean;
  screen: Screen;
  inputMode: "command" | "observe";
  effects: boolean;
  commandHistory: string[];
  playedEvaluations: number;
  playback?: { time: number; trails: Missile[] };
}
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const integer = (v: unknown, min: number, max: number) => number(v, min, max) && Number.isInteger(v);
function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Invalid WOPR state: ${message}`);
}
function candidate(c: any) {
  assert(
    object(c) &&
      typeof c.id === "string" &&
      c.id.length < 160 &&
      number(c.first, 0.1, 1) &&
      number(c.city, 0.05, 0.95) &&
      integer(c.interval, 1, 3) &&
      number(c.reserve, 0, 0.4) &&
      integer(c.delay, 0, 3) &&
      integer(c.escalation, -2, 4),
    "strategy",
  );
}
function missile(m: any, w: WorldState, platforms: Set<string>) {
  assert(
    object(m) &&
      PAYLOADS.some((p) => p.id === m.profile) &&
      integer(m.id, 1, w.nextMissile - 1) &&
      FACTIONS.includes(m.faction) &&
      platforms.has(m.source) &&
      integer(m.region, 0, REGIONS.length - 1) &&
      ["flight", "split", "impact"].includes(m.stage) &&
      object(m.trajectory),
    "track",
  );
  const p = m.trajectory;
  for (const g of [p.origin, p.destination])
    assert(object(g) && number(g.lon, -180, 180) && number(g.lat, -90, 90), "track position");
  assert(
    number(p.start, 0, w.time) &&
      number(p.duration, 1, 2000) &&
      number(p.height, 0, 2000) &&
      Math.abs(m.arrives - p.start - p.duration) < 0.00001,
    "track time",
  );
  assert(Array.isArray(m.heads) && m.heads.length >= 1 && m.heads.length <= 6, "payload");
  for (const h of m.heads)
    assert(
      object(h) &&
        integer(h.region, 0, REGIONS.length - 1) &&
        object(h.destination) &&
        number(h.destination.lon, -180, 180) &&
        number(h.destination.lat, -90, 90) &&
        number(h.radius, 1, 400) &&
        number(h.power, 0.2, 2) &&
        typeof h.hit === "boolean",
      "payload values",
    );
}
function result(r: any) {
  assert(
    object(r) &&
      (r.winner === null || FACTIONS.includes(r.winner)) &&
      ["stand-down", "mutual-destruction", "destruction", "no-decision", "advantage"].includes(r.outcome) &&
      object(r.viability) &&
      object(r.survivors) &&
      number(r.coverage, 0, 1) &&
      number(r.score, -10000, 1000) &&
      Array.isArray(r.continents),
    "result",
  );
  for (const f of FACTIONS) assert(number(r.viability[f], 0, 1) && number(r.survivors[f], 0, 1), "survival");
}
export function validateWorld(w: any): asserts w is WorldState {
  assert(
    object(w) && w.version === 2 && typeof w.seed === "string" && w.seed.length <= 512,
    "world version / seed",
  );
  assert(
    SCENARIOS.some((s) => s.id === w.scenario) &&
      [1, 2, 4].includes(w.scale) &&
      integer(w.turn, 0, 100) &&
      w.time === w.turn * RULES.turnSeconds &&
      integer(w.rng, 0, 0xffffffff),
    "clock / scenario",
  );
  assert(w.firstStrike === null || integer(w.firstStrike, 1, w.turn), "trigger");
  assert(Array.isArray(w.regions) && w.regions.length === REGIONS.length, "regions");
  w.regions.forEach((r: any, i: number) => {
    assert(
      object(r) &&
        r.id === REGIONS[i].id &&
        integer(r.initialPopulation, 1, 10000000) &&
        integer(r.initialBuildings, 1, 1000000) &&
        integer(r.population, 0, r.initialPopulation) &&
        integer(r.buildings, 0, r.initialBuildings) &&
        r.casualties === r.initialPopulation - r.population &&
        r.damagedBuildings === r.initialBuildings - r.buildings &&
        number(r.integrity, 0, 100) &&
        integer(r.affectedMask, 0, 65535) &&
        number(r.affectedArea, 0, REGIONS[i].area + 0.001) &&
        Array.isArray(r.cellHealth) &&
        r.cellHealth.length === 16 &&
        r.cellHealth.every((v: unknown) => number(v, 0, 1)),
      "regional accounting",
    );
    const ratio = r.cellHealth.reduce((n: number, x: number) => n + x, 0) / 16;
    assert(
      Math.abs(r.integrity - ratio * 100) < 0.00001 &&
        r.population === Math.round(r.initialPopulation * ratio) &&
        r.buildings === Math.round(r.initialBuildings * ratio * ratio),
      "regional conservation",
    );
  });
  assert(Array.isArray(w.platforms) && w.platforms.length >= 561 && w.platforms.length <= 5000, "platforms");
  const platforms = new Set<string>();
  for (const p of w.platforms) {
    assert(
      object(p) &&
        typeof p.id === "string" &&
        !platforms.has(p.id) &&
        FACTIONS.includes(p.faction) &&
        typeof p.name === "string" &&
        p.name.length < 120 &&
        PLATFORM_KINDS.includes(p.kind) &&
        Array.isArray(p.position) &&
        p.position.length === 3 &&
        p.position.every((v: unknown) => number(v, -8000, 8000)) &&
        Array.isArray(p.activity) &&
        p.activity.length <= 101 &&
        (p.lostPosition === null || (Array.isArray(p.lostPosition) && p.lostPosition.length === 3)) &&
        number(p.lon, -180, 180) &&
        number(p.lat, -90, 90) &&
        number(p.integrity, 0, 100) &&
        ["ready", "patrol", "returning", "lost", "sortie", "transit", "resupply"].includes(p.mission) &&
        (p.home === null || typeof p.home === "string") &&
        number(p.patrolSeconds, 60, 3600) &&
        (p.lostAt === null || number(p.lostAt, 0, w.time)) &&
        (p.returnAt === null || number(p.returnAt, 0, w.time)) &&
        (p.returnOrigin === null ||
          (object(p.returnOrigin) &&
            number(p.returnOrigin.lon, -180, 180) &&
            number(p.returnOrigin.lat, -90, 90))) &&
        integer(p.stock, 0, 10000) &&
        integer(p.initialStock, p.stock, 10000) &&
        integer(p.capacity, 0, 10000) &&
        integer(p.region, 0, REGIONS.length - 1) &&
        Array.isArray(p.patrol) &&
        p.patrol.length <= 2 &&
        Array.isArray(p.positionHistory) &&
        p.positionHistory.length <= 101,
      "platform",
    );
    for (const q of [...p.patrol, ...p.positionHistory])
      assert(object(q) && number(q.lon, -180, 180) && number(q.lat, -90, 90), "patrol");
    platforms.add(p.id);
  }
  for (const p of w.platforms) {
    assert(
      p.home === null ||
        w.platforms.some(
          (base: any) => base.id === p.home && base.kind === "airbase" && base.faction === p.faction,
        ),
      "aircraft home",
    );
    assert((p.returnAt === null) === (p.returnOrigin === null), "return position");
  }
  assert(object(w.factions), "factions");
  for (const f of FACTIONS) {
    const s = w.factions[f];
    assert(
      object(s) &&
        typeof s.active === "boolean" &&
        integer(s.activeFrom, 0, 100) &&
        ["standby", "warning", "retaliation", "alliance", "global"].includes(s.phase) &&
        typeof s.cause === "string" &&
        s.cause.length < 300 &&
        (s.attackedAt === null || integer(s.attackedAt, 1, w.turn)) &&
        Array.isArray(s.enemies) &&
        s.enemies.every((e: any) => FACTIONS.includes(e) && e !== f) &&
        integer(s.launches, 0, RULES.maxMissiles),
      "faction",
    );
    candidate(s.doctrine);
  }
  for (const k of ["nextOrder", "nextMissile", "nextEvent", "launched", "idle"])
    assert(integer(w[k], 0, 1000000), k);
  assert(Array.isArray(w.intents) && w.intents.length <= RULES.maxIntents, "intents");
  for (const i of w.intents)
    assert(
      object(i) &&
        integer(i.id, 1, w.nextOrder - 1) &&
        FACTIONS.includes(i.faction) &&
        CITY_BY_ID.has(i.city),
      "city intent",
    );
  assert(Array.isArray(w.missiles) && w.missiles.length <= RULES.maxMissiles, "tracks");
  const ids = new Set();
  for (const m of w.missiles) {
    missile(m, w as WorldState, platforms);
    assert(!ids.has(m.id), "duplicate track");
    ids.add(m.id);
  }
  assert(Array.isArray(w.impacts) && w.impacts.length <= RULES.maxWarheads, "impacts");
  for (const p of w.impacts)
    assert(
      object(p) &&
        integer(p.id, 1, RULES.maxWarheads) &&
        number(p.time, 0, w.time) &&
        number(p.lon, -180, 180) &&
        number(p.lat, -90, 90) &&
        number(p.radius, 1, 400) &&
        number(p.power, 0.2, 2) &&
        Array.isArray(p.regions) &&
        p.regions.every((i: unknown) => integer(i, 0, REGIONS.length - 1)),
      "impact",
    );
  assert(
    Array.isArray(w.events) &&
      w.events.length < 150000 &&
      Array.isArray(w.history) &&
      w.history.length < 100000,
    "history",
  );
  for (const e of w.events)
    assert(
      object(e) &&
        integer(e.id, 1, w.nextEvent - 1) &&
        number(e.time, 0, w.time) &&
        typeof e.text === "string" &&
        e.text.length < 300 &&
        FACTIONS.includes(e.faction) &&
        ["launch", "split", "impact", "join", "phase", "destroyed", "decision"].includes(e.type),
      "event",
    );
  for (const o of w.history)
    assert(
      object(o) &&
        integer(o.id, 1, w.nextOrder - 1) &&
        platforms.has(o.source) &&
        CITY_BY_ID.has(o.target) &&
        FACTIONS.includes(o.faction) &&
        integer(o.count, 1, 10000) &&
        integer(o.turn, 1, 60) &&
        typeof o.reason === "string",
      "order history",
    );
  assert(typeof w.finished === "boolean" && w.finished === (w.result !== null), "phase");
  if (w.result) result(w.result);
}
export function validateSession(s: any): asserts s is GameSession {
  if (object(s) && s.kind === "wargames" && s.version === 1)
    throw new Error("WOPR V1 SAVE USES INCOMPATIBLE RULES — START A V2 SESSION");
  assert(
    object(s) && s.kind === "wargames" && s.version === 2 && object(s.launch) && s.launch.id === "wargames",
    "session",
  );
  validateWorld(s.world);
  assert(
    typeof s.runId === "string" && integer(s.revision, 0, 100000000) && s.computedThrough === s.world.time,
    "message clock",
  );
  if (typeof s.theater === "string" && s.theater.startsWith("@"))
    assert(FACTIONS.includes(s.theater.slice(1) as FactionId), "force camera");
  else theaterBounds(s.theater);
  assert(
    ["play", "watch", "joshua"].includes(s.mode) &&
      ["usa", "ussr"].includes(s.side) &&
      ["world", "polar", "theater", "overview"].includes(s.view) &&
      typeof s.theater === "string" &&
      number(s.speed, 0.25, 1024) &&
      ["catalog", "side", "targets", "situation"].includes(s.screen) &&
      typeof s.autoplay === "boolean" &&
      typeof s.effects === "boolean" &&
      s.step === s.world.turn &&
      typeof s.launch.seed === "string" &&
      SCENARIOS.some((x) => x.id === s.launch.preset),
    "controls",
  );
  assert(
    Array.isArray(s.commandHistory) &&
      s.commandHistory.length <= 200 &&
      s.commandHistory.every((v: unknown) => typeof v === "string" && v.length <= 4096),
    "command history",
  );
  assert(["command", "observe"].includes(s.inputMode), "input mode");
  if (s.playback !== undefined) {
    assert(
      object(s.playback) &&
        number(s.playback.time, Math.max(0, s.world.time - 60), s.world.time) &&
        Array.isArray(s.playback.trails) &&
        s.playback.trails.length <= RULES.maxMissiles,
      "playback",
    );
    const platforms = new Set<string>(s.world.platforms.map((p: any) => p.id));
    for (const m of s.playback.trails) missile(m, s.world, platforms);
  }
  if (s.mode !== "joshua") {
    assert(
      s.search === null && s.world.seed === s.launch.seed && s.world.scenario === s.launch.preset,
      "world identity",
    );
    return;
  }
  const p = s.search;
  assert(
    object(p) &&
      p.version === 2 &&
      p.seed === s.launch.seed &&
      p.scale === s.world.scale &&
      integer(p.evaluations, 0, 8192) &&
      integer(p.target, 512, 8192) &&
      p.evaluations <= p.target &&
      integer(p.actualRuns, 0, p.evaluations + 1) &&
      integer(p.rng, 0, 0xffffffff) &&
      typeof p.finished === "boolean" &&
      integer(s.playedEvaluations, 0, p.evaluations),
    "search",
  );
  assert(
    Array.isArray(p.populations) &&
      p.populations.length === 8 &&
      Array.isArray(p.results) &&
      p.results.length === p.evaluations &&
      object(p.cache) &&
      Object.keys(p.cache).length <= 8192,
    "search collections",
  );
  for (const population of p.populations) {
    assert(Array.isArray(population) && population.length === 16, "population");
    population.forEach(candidate);
  }
  for (const r of p.results) {
    assert(
      object(r) &&
        SCENARIOS.some((s) => s.id === r.scenario) &&
        typeof r.title === "string" &&
        integer(r.generation, 0, 64) &&
        typeof r.cached === "boolean" &&
        integer(r.turns, 0, 100),
      "evaluation",
    );
    candidate(r.candidate);
    result(r.result);
  }
  for (const c of Object.values(p.cache)) {
    assert(object(c) && integer(c.turns, 0, 100), "cache");
    result(c.result);
  }
  if (p.current !== null) validateWorld(p.current);
  if (p.currentCandidate !== null) candidate(p.currentCandidate);
}
