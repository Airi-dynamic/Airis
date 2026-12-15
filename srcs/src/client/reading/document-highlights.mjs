import { bytePosition } from "../../shared/source/code-windows.mjs";
const encoder = new TextEncoder();
/** One bounded semantic answer per caret/symbol, with immutable excerpt coordinate evidence. */
export function documentHighlightProvider({ monaco, query, inspect, record, isDisposed }) {
  const answers = new Map();
  let mappings;
  async function excerptMappings() {
    if (!mappings) {
      const context = record.host?.closest("[data-symbols-map]");
      if (!context) return [];
      const nodes = [...record.host.querySelectorAll("[data-symbol-line]")];
      mappings = (async () => {
        const rows = [];
        for (let at = 0; at < nodes.length; at += 64) {
          const result = await query({
            op: "excerptMappings",
            map: JSON.parse(context.dataset.symbolsMap),
            lines: nodes
              .slice(at, at + 64)
              .map((node) => ({ line: Number(node.dataset.symbolLine), text: node.textContent })),
          });
          for (const [i, line] of result.lines.entries())
            rows.push({
              local: at + i + 1 - record.start,
              text: nodes[at + i].textContent,
              segments: line.segments,
            });
        }
        return rows;
      })().catch((error) => {
        mappings = null;
        throw error;
      });
    }
    return mappings;
  }
  async function answer(resolved) {
    const request = {
      op: "reader",
      featureOp: "documentHighlights",
      index: resolved.index,
      variant: resolved.variant,
      file: resolved.file,
      offset: resolved.tokenStart ?? resolved.sourceOffset,
    };
    const key = JSON.stringify(request),
      old = answers.get(key);
    if (old) return old;
    const pending = (async () => {
      const result = await query(request);
      if (["result", "queried-empty", "failed"].includes(result.status)) return result;
      const items = [];
      // Only authenticated same-symbol relations are a semantic fallback. Native
      // selection matching remains available separately for ordinary unbound code.
      for (const symbol of resolved.symbols) {
        for (const action of ["references", "definitions", "declarations"]) {
          if (!symbol.available?.[action]) continue;
          let after;
          do {
            const page = await query({
              op: "relations",
              index: resolved.index,
              variant: resolved.variant,
              symbol: symbol.symbol,
              action,
              after,
            });
            for (const item of page.items)
              if (item.file === resolved.file) items.push({ ...item, kind: "text" });
            after = page.after;
          } while (after);
        }
      }
      return { status: items.length ? "result" : "not-covered", items };
    })();
    answers.set(key, pending);
    while (answers.size > 16) answers.delete(answers.keys().next().value);
    pending.catch(() => {
      if (answers.get(key) === pending) answers.delete(key);
    });
    return pending;
  }
  return {
    async provideDocumentHighlights(model, position, token) {
      if (model !== record.model || isDisposed()) return null;
      const variant = record.variant ?? record.binding?.variant;
      const stale = () =>
        token.isCancellationRequested ||
        isDisposed() ||
        record.editor.getModel() !== model ||
        (record.variant ?? record.binding?.variant) !== variant;
      try {
        const resolved = await inspect(record, position, token);
        if (stale() || !resolved?.index || resolved.variants || resolved.sourceOffset === undefined)
          return null;
        const result = await answer(resolved);
        if (stale()) return null;
        if (result.status !== "result") return [];
        const ranges = [];
        const text = record.binding?.text ?? model.getValue();
        const size = encoder.encode(text).length;
        const rows = record.binding ? null : await excerptMappings();
        for (const item of result.items) {
          if (item.file !== resolved.file) continue;
          let from, to;
          if (record.binding) {
            if (item.start < record.binding.start || item.end > record.binding.start + size) continue;
            from = bytePosition(text, item.start - record.binding.start);
            to = bytePosition(text, item.end - record.binding.start);
          } else {
            const row = rows.find(
              (row) =>
                row.local > 0 &&
                row.local <= model.getLineCount() &&
                row.segments.some(([a, b, start]) => start <= item.start && item.end <= start + b - a),
            );
            if (!row) continue;
            const [a, , start] = row.segments.find(
              ([a, b, start]) => start <= item.start && item.end <= start + b - a,
            );
            const localFrom = bytePosition(row.text, a + item.start - start),
              localTo = bytePosition(row.text, a + item.end - start);
            from = { lineNumber: row.local, column: localFrom.column };
            to = { lineNumber: row.local, column: localTo.column };
          }
          ranges.push({
            range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
            kind: ["write", "writtenReference"].includes(item.kind)
              ? monaco.languages.DocumentHighlightKind.Write
              : ["read", "reference"].includes(item.kind)
                ? monaco.languages.DocumentHighlightKind.Read
                : monaco.languages.DocumentHighlightKind.Text,
          });
        }
        return stale()
          ? null
          : [...new Map(ranges.map((item) => [JSON.stringify(item.range), item])).values()];
      } catch {
        return null;
      }
    },
  };
}
