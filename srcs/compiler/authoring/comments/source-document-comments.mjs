/** Compile authored explanations against witnessed source bytes. The source
 * model remains immutable; comments are a separate, authenticated display layer. */
import { analyzeCodeDisplay } from "../../../scripts/authoring/comments/code-annotation-model.mjs";
import { comparableLines } from "../../../render/code/excerpt-lines.mjs";
import { mapExcerptLines, prepareSourceLines } from "../../source/bindings/source-excerpt-mapping.mjs";
import { NavigationCodecGraph } from "../../navigation/records/navigation-codec.mjs";
import { fatalPreparationFailure } from "./gate-policy.mjs";

const clean = (text) =>
  text
    .trim()
    .replace(/^(?:\/\/[\s@]*|\/\*[\s@]*|#[\s@]*|<!--[\s@]*)/u, "")
    .replace(/(?:\*\/|-->)$/u, "")
    .trim();
export function excerptDocumentComments(
  unit,
  frozen,
  prepared = prepareSourceLines(frozen.displayText ?? frozen.text, unit.excerpt.lang),
) {
  const excerpt = unit.excerpt,
    source = frozen.displayText ?? frozen.text;
  const analysis = analyzeCodeDisplay({
    text: excerpt.value,
    language: excerpt.lang,
    meta: excerpt.meta,
  });
  const mappings = mapExcerptLines(excerpt.value, source, unit.lines, excerpt.lang, prepared, excerpt.meta);
  const shown = comparableLines(analysis.sourceText, excerpt.lang, {
    ignoreTrailingWhitespace: true,
  });
  const explicit = new Map(analysis.annotations.map((row) => [row.line, row.text]));
  const originals = prepared.rows;
  const result = [];
  for (let at = 0; at < shown.length; at++) {
    const row = shown[at];
    const text = clean(explicit.get(at) ?? row.commentKey ?? "");
    if (!text || row.protectedLiteral || /^(?:\.\.\.|…|lines=\d+)$/u.test(text)) continue;
    let target = at;
    // Standalone explanations describe the following witnessed code line.
    if (!mappings[target]?.[1].segments.length) {
      while (++target < shown.length && !mappings[target]?.[1].segments.length) {
        if (shown[target].kind === "code" && shown[target].codeKey.trim()) break;
      }
    }
    const segment = mappings[target]?.[1].segments[0];
    if (!segment) continue;
    const offset = segment[2];
    let low = 0,
      high = prepared.offsets.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (prepared.offsets[mid] <= offset) low = mid + 1;
      else high = mid;
    }
    const line = low - 1;
    if (line < 0) continue;
    // Native comments remain visible in the untouched source. Do not repeat them.
    if (
      originals
        .slice(Math.max(0, line - (target - at)), line + 1)
        .some((original) => clean(original.commentKey ?? "") === text)
    )
      continue;
    const raw = originals[line].raw.replace(/\r$/u, "");
    result.push({
      offset: prepared.offsets[line] + Buffer.byteLength(raw),
      text,
    });
  }
  return result;
}

export async function collectDocumentComments(plan, readSource) {
  const files = new Map(),
    prepared = new Map();
  for (const unit of plan?.units ?? []) {
    if (!unit.source || !unit.lines || !unit.excerpt || unit.unverified) continue;
    try {
      const frozen = await readSource({
        source: unit.source,
        lines: unit.lines,
      });
      const sourceKey = JSON.stringify([frozen.identity, unit.excerpt.lang]);
      if (!prepared.has(sourceKey))
        prepared.set(sourceKey, prepareSourceLines(frozen.displayText ?? frozen.text, unit.excerpt.lang));
      const rows = excerptDocumentComments(unit, frozen, prepared.get(sourceKey));
      if (!rows.length) continue;
      const { project, file } = frozen.identity;
      const key = JSON.stringify([project, file]);
      if (!files.has(key)) files.set(key, { project, file, rows: [] });
      files.get(key).rows.push(...rows);
    } catch (error) {
      if (fatalPreparationFailure(error)) throw error;
      // A missing or ambiguous source never receives guessed comment positions.
      if (!/excerpt |source |source:|source$|Git|git|ENOENT|range|binding/u.test(error.message)) throw error;
    }
  }
  return [...files.values()];
}

/** Current explanations are an independent native table. Frozen semantic and
 * source roots remain reusable when only an author's explanation changes. */
export async function captureDocumentCommentTable(cache, files) {
  if (!files.length) return null;
  const graph = new NavigationCodecGraph(cache),
    grouped = new Map();
  for (const file of files)
    for (const row of file.rows) {
      const key = JSON.stringify([file.file, Math.floor(row.offset / 32768)]);
      if (!grouped.has(key)) grouped.set(key, new Map());
      const rows = grouped.get(key),
        identity = JSON.stringify([row.offset, row.text]);
      rows.set(identity, row);
    }
  const buckets = [];
  for (const [key, rows] of grouped) {
    const table = await graph.table([...rows].sort(([a], [b]) => a.localeCompare(b)));
    buckets.push([key, table]);
  }
  return graph.table(buckets, { resources: true });
}
