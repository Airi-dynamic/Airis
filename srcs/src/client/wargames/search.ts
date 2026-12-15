import {
  SCENARIOS,
  DEFAULT_STRATEGY,
  clamp,
  createWorld,
  hash,
  random,
  resolveTurn,
  type WorldState,
  type StrategyCandidate,
  type EvaluationResult,
} from "./model";

export interface SearchResult {
  scenario: string;
  title: string;
  candidate: StrategyCandidate;
  generation: number;
  result: EvaluationResult;
  cached: boolean;
  turns: number;
}
export interface SearchState {
  version: 2;
  seed: string;
  scale: number;
  rng: number;
  decisive?: number;
  evaluations: number;
  actualRuns: number;
  target: number;
  populations: StrategyCandidate[][];
  results: SearchResult[];
  cache: Record<string, { result: EvaluationResult; turns: number }>;
  current: WorldState | null;
  currentCandidate: StrategyCandidate | null;
  finished: boolean;
}
export function mutate(parent: StrategyCandidate, rng: { rng: number }, id: string): StrategyCandidate {
  return {
    id,
    parent: parent.id,
    first: Math.round(clamp(parent.first + (random(rng) - 0.5) * 0.5, 0.1, 1) * 100) / 100,
    city: Math.round(clamp(parent.city + (random(rng) - 0.5) * 0.6, 0.05, 0.95) * 100) / 100,
    interval: Math.round(clamp(parent.interval + Math.round((random(rng) - 0.5) * 2), 1, 3)),
    reserve: Math.round(clamp(parent.reserve + (random(rng) - 0.5) * 0.25, 0, 0.4) * 100) / 100,
    delay: Math.round(clamp(parent.delay + Math.round((random(rng) - 0.5) * 2), 0, 3)),
    escalation: Math.round(clamp(parent.escalation + Math.round((random(rng) - 0.5) * 4), -2, 4)),
  };
}
export function createSearch(seed: string, scale: number): SearchState {
  const state: SearchState = {
    version: 2,
    seed,
    scale,
    rng: hash(`${seed}/search`),
    evaluations: 0,
    actualRuns: 0,
    target: 512,
    populations: [],
    results: [],
    cache: {},
    current: null,
    currentCandidate: null,
    finished: false,
  };
  state.populations = SCENARIOS.map((s) =>
    Array.from({ length: 16 }, (_, i) =>
      i === 0
        ? { ...DEFAULT_STRATEGY, id: `${s.id}:0:0` }
        : mutate(DEFAULT_STRATEGY, state, `${s.id}:0:${i}`),
    ),
  );
  return state;
}
function key(s: SearchState, scenario: string, c: StrategyCandidate) {
  const { id: _id, parent: _parent, ...parameters } = c;
  return `${s.seed}/${scenario}/${s.scale}/${JSON.stringify(parameters)}`;
}
/** Elites preserve measured success; diverse survivors avoid collapsing to a single doctrine. */
export function nextGeneration(s: SearchState, family: number, generation: number): StrategyCandidate[] {
  const ranked = s.results
    .filter((r) => r.scenario === SCENARIOS[family].id && r.generation === generation - 1)
    .sort((a, b) => b.result.score - a.result.score || a.candidate.id.localeCompare(b.candidate.id));
  const elites = ranked.slice(0, 4).map((r) => r.candidate);
  const diverse = ranked
    .slice(4)
    .filter(
      (r, i, a) =>
        i ===
        a.findIndex(
          (o) =>
            Math.floor(o.candidate.city * 3) === Math.floor(r.candidate.city * 3) &&
            o.candidate.interval === r.candidate.interval,
        ),
    )
    .slice(0, 4)
    .map((r) => r.candidate);
  const parents = [...elites, ...diverse];
  return Array.from({ length: 16 }, (_, i) =>
    i < 4
      ? { ...elites[i], id: `${SCENARIOS[family].id}:${generation}:${i}`, parent: elites[i].id }
      : mutate(parents[(i - 4) % parents.length], s, `${SCENARIOS[family].id}:${generation}:${i}`),
  );
}
export function advanceSearch(s: SearchState): void {
  if (s.finished) return;
  const family = s.evaluations % 8,
    index = Math.floor(s.evaluations / 8) % 16,
    generation = Math.floor(s.evaluations / 128),
    spec = SCENARIOS[family];
  if (!s.current) {
    if (index === 0 && generation > 0) s.populations[family] = nextGeneration(s, family, generation);
    const candidate = s.populations[family][index];
    s.currentCandidate = candidate;
    const cached = s.cache[key(s, spec.id, candidate)];
    if (cached) {
      s.results.push({
        scenario: spec.id,
        title: spec.title,
        candidate,
        generation,
        result: cached.result,
        turns: cached.turns,
        cached: true,
      });
      s.evaluations++;
      s.currentCandidate = null;
      s.finished = s.evaluations >= s.target;
      return;
    }
    s.current = createWorld(`${s.seed}/${spec.id}`, spec.id, s.scale, candidate);
    s.actualRuns++;
  }
  resolveTurn(s.current);
  if (s.current.finished) {
    const result = s.current.result!;
    s.cache[key(s, spec.id, s.currentCandidate!)] = { result, turns: s.current.turn };
    s.results.push({
      scenario: spec.id,
      title: spec.title,
      candidate: s.currentCandidate!,
      generation,
      result,
      turns: s.current.turn,
      cached: false,
    });
    s.evaluations++;
    s.finished = s.evaluations >= s.target;
    // Keep the final world until the presentation layer has consumed its impact events.
  }
}
export function releaseSearchWorld(s: SearchState): void {
  if (s.current?.finished && !s.finished) {
    s.current = null;
    s.currentCandidate = null;
  }
}
export function continueSearch(s: SearchState): void {
  if (!s.finished) throw new Error("Search is still running");
  s.target += 512;
  s.finished = false;
  s.current = null;
  s.currentCandidate = null;
}
