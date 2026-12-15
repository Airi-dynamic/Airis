import { createWorld, queueCity, resolveTurn, type FactionId } from "./model";
import { createSearch, advanceSearch, releaseSearchWorld, continueSearch } from "./search";
import { validateSession, type GameSession } from "./state";
const scope = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (v: unknown) => void;
};
let session: GameSession;
let run = 0;
let revision = 0;
scope.onmessage = (event) => {
  const { id, type, ...args } = event.data;
  try {
    if (type === "init") {
      if (args.restored) {
        validateSession(args.restored);
        session = structuredClone(args.restored);
      } else {
        const launch = args.launch,
          mode = String(launch.parameters.mode || "watch") as GameSession["mode"],
          scale = Number(launch.parameters.scale || 1),
          side = String(launch.parameters.side || "usa") as FactionId;
        session = {
          kind: "wargames",
          runId: String(++run),
          revision: 0,
          computedThrough: 0,
          version: 2,
          launch,
          step: 0,
          mode,
          side,
          world: createWorld(launch.seed, launch.preset, scale),
          search: mode === "joshua" ? createSearch(launch.seed, scale) : null,
          view: "world",
          theater: "north-america",
          speed: args.speed ?? 32,
          autoplay: true,
          screen: launch.parameters.mode || launch.initialStep ? "situation" : "catalog",
          inputMode: launch.parameters.mode || launch.initialStep ? "observe" : "command",
          effects: true,
          commandHistory: [],
          playedEvaluations: 0,
        };
      }
    } else if (type === "queue-city") {
      if (session.mode !== "play" || session.autoplay) throw new Error("CITY COMMAND REQUIRES MANUAL PLAY");
      queueCity(session.world, session.side, args.city);
    } else if (type === "remove-city")
      session.world.intents = session.world.intents.filter(
        (i) => i.faction !== session.side || (args.city !== "all" && i.city !== args.city),
      );
    else if (type === "advance") {
      if (args.hold) session.world.intents = [];
      if (session.search) {
        releaseSearchWorld(session.search);
        advanceSearch(session.search);
        if (session.search.current) {
          if (session.world !== session.search.current) session.runId = String(++run);
          session.world = session.search.current;
        }
      } else resolveTurn(session.world, session.mode === "play" && !session.autoplay ? session.side : null);
      session.step = session.world.turn;
    } else if (type === "continue") {
      if (!session.search) throw new Error("REQUIRES JOSHUA");
      if (session.search.target >= 8192) throw new Error("SEARCH LIMIT REACHED");
      continueSearch(session.search);
    } else if (type === "controls") {
      const c = args.controls;
      if (c.speed !== undefined && (!Number.isFinite(c.speed) || c.speed < 0.25 || c.speed > 1024))
        throw new Error("RATE MUST BE 0.25–1024");
      for (const k of [
        "view",
        "theater",
        "speed",
        "autoplay",
        "screen",
        "side",
        "effects",
        "commandHistory",
        "playedEvaluations",
      ] as const)
        if (c[k] !== undefined) (session as any)[k] = c[k];
    } else if (type !== "snapshot") throw new Error(`UNKNOWN WOPR MESSAGE ${type}`);
    session.revision = ++revision;
    session.computedThrough = session.world.time;
    const search = session.search;
    scope.postMessage({
      id,
      type: "state",
      session:
        type === "snapshot"
          ? session
          : {
              ...session,
              playback: type === "init" ? session.playback : undefined,
              search: search
                ? {
                    evaluations: search.evaluations,
                    actualRuns: search.actualRuns,
                    target: search.target,
                    finished: search.finished,
                    results: search.results.slice(-12),
                    decisive: search.results.filter((r) => r.result.winner !== null).length,
                    cached: search.evaluations - search.results.filter((r) => !r.cached).length,
                    currentCandidate: search.currentCandidate,
                  }
                : null,
            },
    });
    if (type === "init") delete session.playback;
  } catch (error) {
    scope.postMessage({ id, type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
