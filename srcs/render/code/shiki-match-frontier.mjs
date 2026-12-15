/** Oniguruma evaluates every rule against the remaining physical line before
 * choosing the earliest match. A distant identifier inside a comment can
 * therefore dominate even when the comment opener already wins near the
 * cursor. Obtain a real match from delimiter-led rules first, then exclude
 * later candidate starts while keeping the complete input and all lookahead.
 * No line truncation, synthetic newline, timeout or partial tokens are used. */
export function createFrontierScanner(engine, sources, lineLength) {
  const native = engine.createScanner(sources),
    candidates = sources.filter((source) => /^(?:\()?[/"'`;,:]|^(?:\()?\\[(){}[\].*+?/-]/u.test(source)),
    // A noncapturing wrapper preserves group numbers, anchors and captures.
    // Resets, subexpression calls, quoting and inline modes need separate
    // handling; their scanners keep the original execution. In particular an
    // extended-mode trailing comment must not consume the added closing group.
    compatible = !sources.some((source) => /\\[KgQ]|\(\?[A-Za-z0-9-]/u.test(source)),
    frontiers = new Map();
  let seed;
  return {
    findNextMatchSync(string, start, options) {
      const text = typeof string === "string" ? string : string.content;
      if (!compatible || !candidates.length || typeof text !== "string" || text.length <= lineLength)
        return native.findNextMatchSync(string, start, options);
      seed ??= engine.createScanner(candidates);
      const known = seed.findNextMatchSync(string, start, options),
        limit = known?.captureIndices[0]?.start;
      // This is an execution-budget choice, never a source-size restriction.
      // Long fixed lookbehinds can cost more than the original scanner.
      if (limit === undefined || limit > 1024) return native.findNextMatchSync(string, start, options);
      let characters = 1;
      for (const _character of text.slice(0, limit)) characters++;
      let scanner = frontiers.get(characters);
      if (!scanner) {
        scanner = engine.createScanner(sources.map((source) => `(?<![\\s\\S]{${characters}})(?:${source})`));
        frontiers.set(characters, scanner);
        if (frontiers.size > 4) {
          const oldest = frontiers.keys().next().value;
          frontiers.get(oldest).dispose?.();
          frontiers.delete(oldest);
        }
      }
      return scanner.findNextMatchSync(string, start, options);
    },
    dispose() {
      native.dispose?.();
      seed?.dispose?.();
      for (const scanner of frontiers.values()) scanner.dispose?.();
      frontiers.clear();
    },
  };
}
