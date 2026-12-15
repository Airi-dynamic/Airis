/** Web presentation retained before compact shard planning discards text.
 * Runs carry actual display text and existing token colours; no tokenizer,
 * author DSL or second HTML tree is involved. */
import { CODE_TOKEN_CLASS_SOURCE } from "../code/code-palette.mjs";
const tokenClass = new RegExp("(?:^|\\s)(" + CODE_TOKEN_CLASS_SOURCE + ")(?=\\s|$)");
const attr = (node, key) => node.attrs?.find((item) => item.name === key)?.value;
const excluded = (node) =>
  ["script", "style", "template"].includes(node.tagName) ||
  attr(node, "hidden") !== undefined ||
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/iu.test(attr(node, "style") ?? "");
export const readingLayoutExcluded = (node) =>
  // Visibility suppresses paint, but its line boxes still occupy space.
  // Layout cannot reuse the presentation/search visibility predicate above.
  ["script", "style", "template"].includes(node.tagName) ||
  attr(node, "hidden") !== undefined ||
  /(?:^|;)\s*display\s*:\s*none/iu.test(attr(node, "style") ?? "") ||
  node.tagName === "svg" ||
  (attr(node, "class") ?? "")
    .split(/\s+/u)
    .some((name) => ["dsl-detail-description", "dsl-detail-data"].includes(name));

/** Visible characters and native line breaks survive compacting the source
 * tree. They are cold layout inputs, never a measured pixel height. Search's
 * ignore rules do not apply: a toolbar label still occupies visible space. */
export function captureReadingLayout(root, preformatted = root.tagName === "pre") {
  let units = 0,
    breaks = 0,
    codeLines = 0;
  const pending = [{ node: root, preformatted }];
  while (pending.length) {
    const { node, preformatted } = pending.pop();
    // The detail renderer keeps accessible text and popover data in the DOM,
    // but neither participates in the owner's normal-flow line box.
    const classes = (attr(node, "class") ?? "").split(/\s+/u);
    if (readingLayoutExcluded(node)) continue;
    if (node.compiledReadingLayout) {
      units += node.compiledReadingLayout.units;
      breaks += node.compiledReadingLayout.breaks;
      continue;
    }
    if (node.compiledPruned) return null;
    if (preformatted && node.tagName === "span" && classes.includes("line")) codeLines++;
    if (node.nodeName === "#text") {
      units += preformatted ? node.value.length : node.value.replace(/\s+/gu, " ").length;
      if (preformatted) breaks += node.value.split("\n").length - 1;
    } else if (node.tagName === "br") breaks++;
    else {
      const folded = node.tagName === "details" && attr(node, "open") === undefined;
      for (const child of node.childNodes ?? [])
        if (!folded || child.tagName === "summary")
          pending.push({ node: child, preformatted: preformatted || node.tagName === "pre" });
    }
  }
  return { units, breaks: Math.max(breaks, codeLines - 1) };
}

export function captureReadingRuns(root) {
  const result = [];
  const add = (text, color) => {
    if (!text) return;
    const prior = result.at(-1);
    if (prior && JSON.stringify(prior[1]) === JSON.stringify(color)) prior[0] += text;
    else result.push([text, color]);
  };
  const walk = (node, color = null) => {
    if (excluded(node)) return;
    if (node.compiledReadingRuns) {
      for (const [text, own] of node.compiledReadingRuns) add(text, own ?? color);
      return;
    }
    const token = tokenClass.exec(attr(node, "class") ?? "")?.[1];
    if (token) color = token;
    const style = attr(node, "style") ?? "";
    const light = /--shiki-instrument-light\s*:\s*(#[a-f\d]{3,8})/iu.exec(style)?.[1];
    const dark = /--shiki-instrument-dark\s*:\s*(#[a-f\d]{3,8})/iu.exec(style)?.[1];
    if (light && dark) color = [light, dark];
    if (node.nodeName === "#text") add(node.value, color);
    else if (node.tagName === "br") add("\n", color);
    else for (const child of node.childNodes ?? []) walk(child, color);
  };
  // Source display artifacts are the authoritative Light+/Dark+ token table,
  // also used by the read-only Monaco view. Use their display-text coordinates.
  const pre = root.tagName === "pre" ? root : root.tagName === "code" ? root.parentNode : null;
  const artifactText = pre?.tagName === "pre" && attr(pre, "data-code-artifact");
  if (artifactText) {
    try {
      const artifact = JSON.parse(artifactText);
      walk(root);
      const text = result.map(([value]) => value).join("");
      const lines = text.split("\n");
      if (artifact.abi === "airi-code/3" && lines.length === artifact.lines.length) {
        result.length = 0;
        for (let i = 0; i < lines.length; i++) {
          const tokens = artifact.lines[i];
          if (!tokens.length) add(lines[i], null);
          for (let at = 0; at < tokens.length; at += 2)
            add(
              lines[i].slice(tokens[at], tokens[at + 2] ?? lines[i].length),
              artifact.palette[tokens[at + 1]]?.slice(0, 2) ?? null,
            );
          if (i + 1 < lines.length) add("\n", null);
        }
        return result;
      }
      return result;
    } catch {
      /* Ordinary HTML retains existing token spans. */
    }
  }
  walk(root);
  return result;
}

/** Split presentation out of prepared analysis into its own authenticated CAS
 * product. The compact tree keeps only local source positions. */
export function detachReadingPresentation(analysis) {
  const records = [];
  const visit = (node) => {
    if (node.compiledReadingRuns) {
      records.push([node.sourceCodeLocation.startOffset, node.compiledReadingRuns]);
      delete node.compiledReadingRuns;
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(analysis.shard);
  return { version: 1, htmlUnits: analysis.htmlUnits, records };
}

export function restoreReadingPresentation(analysis, presentation) {
  if (
    presentation?.version !== 1 ||
    presentation.htmlUnits !== analysis.htmlUnits ||
    !Array.isArray(presentation.records)
  )
    throw Error("invalid reading presentation binding");
  const records = new Map(presentation.records);
  const visit = (node) => {
    const runs = records.get(node.sourceCodeLocation?.startOffset);
    if (runs) {
      if (!Array.isArray(runs) || runs.some((run) => !Array.isArray(run) || typeof run[0] !== "string"))
        throw Error("invalid reading presentation runs");
      node.compiledReadingRuns = runs;
      records.delete(node.sourceCodeLocation.startOffset);
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(analysis.shard);
  if (records.size) throw Error("unbound reading presentation positions");
}
