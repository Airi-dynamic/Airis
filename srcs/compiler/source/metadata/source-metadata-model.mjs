/** Pure author-coordinate provenance projection. No durable object or source I/O. */
import { implicitSourceUnits, resolveImplicitSourceBindings } from "../bindings/source-implicit.mjs";
import { applyContextSourceBinding } from "../bindings/context-source-binding.mjs";
import { materializeMarkdownSyntax } from "../../document/syntax/markdown-syntax.mjs";
import { sourceBlockChunks, registerSourceProjection } from "../bindings/source-projection.mjs";
export {
  captureSourceProjection,
  relocateSourceProjection,
  sourceBindingAt,
  hasSourceBindings,
} from "../bindings/source-projection.mjs";
const replaceBlocks = (md, changes) => [...sourceBlockChunks(md, changes)].join("");
export function resolveSourceMetadata(
  md,
  metadata,
  {
    inlineOnly = false,
    tree,
    syntax,
    allowUnverified = false,
    onWork,
    units: sourceUnits,
    implicitBindings,
  } = {},
) {
  if (!tree && syntax?.source === md) tree = materializeMarkdownSyntax(syntax, { sourceOutline: true });
  const units = sourceUnits ?? implicitSourceUnits(md, tree, { onWork });
  const implicit = new Map(
    (metadata && !inlineOnly
      ? (implicitBindings ??
        resolveImplicitSourceBindings(md, metadata, { allowUnbound: true, units, onWork }))
      : []
    ).map(({ node, id }) => [node, id]),
  );
  const used = new Set(),
    bindings = new Map(),
    changes = [],
    resolved = [],
    diagnostics = [];
  for (const unit of units) {
    const { node } = unit;
    const binding = { header: null, cards: [] };
    const associations = [
      ...node.value.matchAll(/^([ \t]*)(source|@source):[ \t]*ref:([^\s]+)[ \t]*$/gmu),
    ].map((match) => ({ field: match[2], id: match[3] }));
    if (implicit.has(node)) associations.unshift({ field: "source", id: implicit.get(node) });
    for (const { field, id } of associations) {
      if (inlineOnly && field !== "@source") continue;
      const entry = metadata?.references?.[id];
      if (!entry) {
        if (!allowUnverified) throw Error(`missing source reference: ${id}`);
        binding.unverified = true;
        (binding.unverifiedReferences ??= []).push(id);
        diagnostics.push({
          reason: "missing-source-reference",
          ...(unit.source === undefined ? {} : { source: unit.source }),
          ...(unit.lines === undefined ? {} : { range: unit.lines }),
          ...(unit.excerpt ? { markdownLine: unit.excerpt.position.start.line } : {}),
          id,
          detail: `来源尚未核对：ref:${id}`,
        });
        continue;
      }
      if (
        entry.kind !== (field === "source" ? "context" : "card") ||
        (field === "source" && /^lines:/mu.test(node.value))
      ) {
        if (!allowUnverified) throw Error(`conflicting source reference: ${id}`);
        binding.unverified = true;
        (binding.unverifiedReferences ??= []).push(id);
        diagnostics.push({
          reason: "conflicting-source-reference",
          ...(unit.source === undefined ? {} : { source: unit.source }),
          ...(unit.lines === undefined ? {} : { range: unit.lines }),
          ...(unit.excerpt ? { markdownLine: unit.excerpt.position.start.line } : {}),
          id,
          detail: `来源尚未核对：ref:${id} 与作者声明不一致`,
        });
        continue;
      }
      if (field === "source") {
        const target = entry.targets[0];
        binding.header = {
          source: target.source,
          lines: target.lines,
          ...(entry.rangeHeaderIndex === undefined ? {} : { rangeHeaderIndex: entry.rangeHeaderIndex }),
        };
      } else
        binding.cards.push({
          id,
          targets: entry.targets.map(({ source, lines, note }) => ({
            source,
            lines,
            ...(note === undefined ? {} : { note }),
          })),
        });
      used.add(id);
    }
    if (binding.header || binding.cards.length || binding.unverified) {
      bindings.set(node.position.start.offset, binding);
      const value = applyContextSourceBinding(node.value, binding);
      if (value !== node.value) changes.push({ node, value });
    }
    resolved.push({
      ...unit,
      source: binding.header?.source ?? unit.source,
      lines: binding.header?.lines ?? unit.lines,
      unverified: binding.unverified ?? false,
      referenceIds: associations.map((item) => item.id),
    });
  }
  let expanded;
  const plan = {
    source: md,
    units: resolved,
    bindings,
    used: [...used],
    diagnostics,
    sourceChunks() {
      return sourceBlockChunks(md, changes);
    },
    expandedMarkdown() {
      return (expanded ??= changes.length ? replaceBlocks(md, changes) : md);
    },
  };
  registerSourceProjection(plan, changes);
  return plan;
}

export function expandSourceMetadata(md, metadata, options) {
  if (!metadata && !/^\s*(?:source|@source):[ \t]*ref:/mu.test(md)) return { markdown: md, used: [] };
  const plan = resolveSourceMetadata(md, metadata, options);
  return { markdown: plan.expandedMarkdown(), used: plan.used };
}
