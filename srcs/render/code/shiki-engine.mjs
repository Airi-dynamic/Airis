import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import { buildPerformance } from "../../scripts/build-performance.mjs";
import { createFrontierScanner } from "./shiki-match-frontier.mjs";

/** Four themes repeat identical lexical regex queries. Cache only deterministic
 * Oniguruma matches, never theme colors or grammar state. Cleared per code block. */
export async function createReaderRegexEngine() {
  const limits = buildPerformance.shiki;
  const engine = await createOnigurumaEngine(import("shiki/wasm"));
  const lines = new Map(),
    patterns = new Map();
  let entries = 0,
    nextPattern = 0;
  const stats = { hits: 0, misses: 0 };
  const clone = (match) => match && { ...match, captureIndices: match.captureIndices.map((c) => ({ ...c })) };
  return {
    stats,
    clear() {
      lines.clear();
      entries = 0;
    },
    createString: engine.createString.bind(engine),
    createScanner(sources) {
      const signature = JSON.stringify(sources);
      let id = patterns.get(signature);
      if (id === undefined) {
        id = nextPattern++;
        if (patterns.size < limits.patterns) patterns.set(signature, id);
      }
      const scanner = createFrontierScanner(engine, sources, limits.lineLength);
      return {
        ...scanner,
        dispose: scanner.dispose?.bind(scanner),
        findNextMatchSync(string, start, options) {
          const text = typeof string === "string" ? string : string.content;
          if (typeof text !== "string" || text.length > limits.lineLength)
            return scanner.findNextMatchSync(string, start, options);
          let matches = lines.get(text);
          if (!matches) {
            if (lines.size >= limits.lines) {
              const oldest = lines.keys().next().value;
              entries -= lines.get(oldest).size;
              lines.delete(oldest);
            }
            matches = new Map();
            lines.set(text, matches);
          }
          const key = id + ":" + start + ":" + JSON.stringify(options ?? 0);
          if (matches.has(key)) {
            stats.hits++;
            return clone(matches.get(key));
          }
          stats.misses++;
          const match = scanner.findNextMatchSync(string, start, options);
          if (matches.size < limits.matchesPerLine && entries < limits.entries) {
            matches.set(key, clone(match));
            entries++;
          }
          return match;
        },
      };
    },
  };
}
