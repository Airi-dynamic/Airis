import { logicalStructureKind } from "../../../src/shared/logical/logical-structure-policy.mjs";
import { placedUnitDeliveryParts } from "../../article/units/unit-delivery.mjs";
import { searchOwnerInsertionId } from "../../../src/shared/search/search-owner-id.mjs";
import { sourceOwnerIds } from "../../../scripts/authoring/source/source-id-index.mjs";
import { logicalNativeTextPolicy } from "../../../src/shared/logical/logical-text-policy.mjs";
import { logicalNativeNodePolicy, logicalContextReadingUnit } from "../program/logical-native-policy.mjs";
import { captureReadingLayout } from "../../../render/reader/reading-presentation.mjs";
import {
  logicalSourceChildren,
  logicalSourceAttributes,
  literalFormattingTags,
  nativeFormattingTextUnits,
  inlineRecipe,
} from "../logical-formatting-fields.mjs";

/** Generated detail rows are complete label/value fields, not new reader
 * ranges. Keep their root and exact placed HTML while leaving independently
 * addressed, interactive or layout-bearing children on the ordinary path.
 * Native structures keep their existing specialized formatting policy. */
function nativeDetailRow(source, part, structure, budget) {
  const classes = (source.attrs?.find((row) => row.name === "class")?.value ?? "").split(/\s+/u),
    location = source.sourceCodeLocation;
  if (
    source.tagName !== "span" ||
    !classes.includes("dsl-detail-row") ||
    structure !== null ||
    !location ||
    part?.kind !== "literal" ||
    location.endOffset > part.to ||
    location.endOffset - location.startOffset > Math.min(4096, budget)
  )
    return false;
  const ownId = source.attrs?.find((row) => row.name === "id")?.value,
    aliases = sourceOwnerIds(
      part.text.slice(location.startOffset - part.from, location.endOffset - part.from),
    ),
    ownOwnerAt = location.startTag?.endOffset - 1;
  if (
    aliases.length > (ownId === undefined ? 0 : 1) ||
    aliases.some((id) => id !== ownId) ||
    part.edits.some(
      (edit) => edit.at >= location.startOffset && edit.at < location.endOffset && edit.at !== ownOwnerAt,
    )
  )
    return false;
  const pending = [...logicalSourceChildren(source)];
  let textUnits = 0;
  while (pending.length) {
    const node = pending.pop(),
      attributes = logicalSourceAttributes(node, part.edits),
      policy = logicalNativeNodePolicy(node, { structure, diagram: structure === "diagram" });
    if (
      (node.tagName && !literalFormattingTags.has(node.tagName)) ||
      node.compiledOwnerIds?.length ||
      node.compiledFormattingOwnerIds?.length ||
      attributes.some((row) =>
        [
          "id",
          "data-reader-section",
          "href",
          "tabindex",
          "contenteditable",
          "data-dsl-detail-owner",
          "data-dsl-detail-trigger",
          "data-context-stage",
          "data-context-collapse",
        ].includes(row.name),
      ) ||
      !policy.nativeText ||
      policy.presentation ||
      policy.layoutRoot ||
      policy.geometryMask ||
      policy.bodyBoundary ||
      policy.recordKind ||
      policy.diagramLayer
    )
      return false;
    // The old view already charges pruned fields by their markup length and
    // ordinary Text by its value. Keep that same layout contribution rather
    // than estimating the newly combined field from all its wrapper markup.
    textUnits += node.compiledPruned
      ? node.sourceCodeLocation.endOffset - node.sourceCodeLocation.startOffset
      : (node.value?.length ?? 0);
    pending.push(...logicalSourceChildren(node));
  }
  return { textUnits };
}

const readerBlockShell = (node) =>
  node.attrs?.some((row) => row.name === "class" && row.value.split(/\s+/u).includes("reader-block-shell"));

export function logicalUnitNeedsStructure(unit) {
  // Build-owned disclosures retain their real control descriptors even when
  // the complete member fits in one literal. An opaque copy would preserve
  // its pixels while losing the inner reader-block's folding identity.
  if (
    unit.value.nativeDiagrams ||
    readerBlockShell(unit.value.root) ||
    unit.value.root.attrs?.some((row) => row.name === "data-diagram")
  )
    return true;
  const parts = unit.delivery.parts;
  return !(
    parts.length === 1 &&
    parts[0].from === 0 &&
    parts[0].to === unit.htmlUnits &&
    parts[0].kind === "literal" &&
    unit.htmlUnits <= unit.delivery.budgetBytes
  );
}

/** Walk the compact, accepted HTML5 unit tree and the canonical shard cuts
 * together. A closed Context can expose many independently addressed shards
 * without first joining or reparsing its complete HTML. Pruned inline trees
 * keep their exact bounded literal recipe, including native owner insertions. */
export class LogicalUnitView {
  #parts;
  #part;
  #records = new WeakMap();
  #structure = null;
  #inlineBudget;
  #formattingAliases;
  #contextUnit = false;
  sourceRoot;
  constructor(unit, placement, structure = unit.value.shard) {
    this.sourceRoot = structure;
    this.#inlineBudget = unit.delivery.budgetBytes;
    this.#formattingAliases = unit.value.nativeFormattingAliases === 1;
    this.#structure = logicalStructureKind(
      (name) => unit.value.root.attrs?.find((row) => row.name === name)?.value,
    );
    this.#parts = placedUnitDeliveryParts(unit.delivery, placement);
    const classes = unit.value.root.attrs?.find((row) => row.name === "class")?.value.split(/\s+/u) ?? [];
    if (structure && classes.includes("context-host")) {
      const bytes = unit.delivery.parts.reduce(
        (size, part) => size + (part.kind === "literal" ? Buffer.byteLength(part.text) : part.rawBytes),
        0,
      );
      // Keep the complete bounded source/prose component on one native
      // recipe, including its code artifacts and real disclosure controls.
      // Authored card collections and independent renderers keep their ranges.
      this.#contextUnit =
        bytes <= unit.delivery.budgetBytes * 2 && logicalContextReadingUnit(structure, true) === true;
    }
    if (!structure && !logicalUnitNeedsStructure(unit)) {
      const part = this.#parts.next().value;
      this.root = {
        logicalKind: "markup",
        part,
        from: 0,
        to: unit.htmlUnits,
        ...(unit.value.readingLayout
          ? {
              logicalTextUnits: unit.value.readingLayout.units,
              logicalTextBreaks: unit.value.readingLayout.breaks,
            }
          : {}),
      };
    } else {
      this.root = this.#view(structure);
    }
  }
  source(node) {
    return this.#records.get(node)?.source;
  }
  #at(position) {
    while (!this.#part || this.#part.to <= position) {
      const next = this.#parts.next();
      if (next.done) throw Error("Logical unit lost its native delivery interval");
      this.#part = next.value;
      if (this.#part.kind === "shard")
        this.#part.edits = this.#part.placement.map(([at, text]) => ({ at: at + this.#part.from, text }));
    }
    if (position < this.#part.from) throw Error("Logical unit delivery traversal moved backwards");
    return this.#part;
  }
  #view(
    source,
    within = null,
    inheritedStructure = this.#structure,
    diagramScope = false,
    formatting = false,
  ) {
    if (!source) throw Error("Logical unit has no accepted shard tree");
    const structure = logicalStructureKind(
      (name) => source.attrs?.find((row) => row.name === name)?.value,
      inheritedStructure,
    );
    const diagram = diagramScope || source.attrs?.some((row) => row.name === "data-diagram");
    const location = source.sourceCodeLocation,
      part = within ?? (location ? this.#at(location.startOffset) : this.#part);
    if (
      !within &&
      part?.kind === "shard" &&
      location?.startOffset === part.from &&
      location.endOffset <= part.to
    ) {
      const node = { logicalKind: "shard", part };
      // A transport may group siblings. A marker on its first child must not
      // leak into the following siblings; each source enters its own scope.
      this.#records.set(node, {
        sources: [source],
        structure: inheritedStructure,
        diagram: diagramScope,
        formatting,
      });
      return node;
    }
    const staticBlock = ["p", "pre"].includes(source.tagName);
    let inlineUnits =
      this.#formattingAliases && location && part && location.endOffset <= part.to
        ? nativeFormattingTextUnits(source, diagram ? "diagram" : structure, this.#inlineBudget, staticBlock)
        : null;
    const recipe = inlineUnits !== null ? inlineRecipe(source, part.edits ?? []) : undefined;
    if (staticBlock && recipe && part.kind === "literal")
      recipe.aliases.push(
        ...sourceOwnerIds(part.text.slice(location.startOffset - part.from, location.endOffset - part.from)),
      );
    if (staticBlock && recipe && Buffer.byteLength(recipe.markup) > this.#inlineBudget) inlineUnits = null;
    const detailRow =
      formatting &&
      this.#formattingAliases &&
      nativeDetailRow(source, part, diagram ? "diagram" : structure, this.#inlineBudget);
    if (
      inlineUnits !== null ||
      detailRow ||
      source.compiledPruned ||
      (within &&
        !structure &&
        (["p", "pre", "summary", "h1", "h2", "h3", "h4", "h5", "h6", "button"].includes(source.tagName) ||
          (!diagram &&
            !source.compiledNativeDiagrams &&
            !readerBlockShell(source) &&
            logicalNativeTextPolicy(
              source.tagName,
              (name) => source.attrs?.find((row) => row.name === name)?.value,
              source.attrs?.map((row) => row.name),
            ) === "component")))
    ) {
      if (!location || !part || location.endOffset > part.to)
        throw Error(
          `Logical pruned ${source.tagName ?? source.nodeName} at ${location?.startOffset}:${location?.endOffset} crosses native ${part?.kind} at ${part?.from}:${part?.to}`,
        );
      const layout = captureReadingLayout(source);
      const node = {
        // These bounded units publish their placed fragments directly. A
        // slice of a giant physical delivery would need its entire body and
        // placement table merely to show one label.
        logicalKind:
          inlineUnits !== null || detailRow ? "markup" : part.kind === "shard" ? "slice" : "markup",
        part,
        from: location.startOffset,
        to: location.endOffset,
        ...(layout
          ? { logicalTextUnits: layout.units, logicalTextBreaks: layout.breaks }
          : inlineUnits !== null
            ? { logicalTextUnits: inlineUnits }
            : detailRow
              ? { logicalTextUnits: detailRow.textUnits }
              : {}),
        ...(source.tagName
          ? { tagName: source.tagName, attrs: logicalSourceAttributes(source, part.edits) }
          : {}),
      };
      this.#records.set(node, {
        source,
        within,
        structure,
        diagram,
        // Detail children can already be pruned. Their original placed part
        // owns the complete markup; cloning that compact AST would lose text.
        ...(inlineUnits !== null ? { recipe } : {}),
      });
      return node;
    }
    const node = {
      nodeName: source.nodeName,
      ...(source.tagName
        ? {
            tagName: source.tagName,
            namespaceURI: source.namespaceURI,
            attrs: logicalSourceAttributes(source, part?.edits ?? []),
          }
        : {}),
      ...(source.value !== undefined ? { value: source.value } : {}),
      ...(source.data !== undefined ? { data: source.data } : {}),
    };
    // The projection streams children separately. Keep the accepted AST's
    // renderer boundary decision without adding it to the persisted wire.
    const contextUnit = logicalContextReadingUnit(source);
    if (contextUnit !== undefined) node.compiledContextUnit = contextUnit;
    // Apply to the actual source root, including when a physical shard first
    // supplied a transport wrapper. The wrapper is not a second component.
    if (source === this.sourceRoot && this.#contextUnit) node.compiledContextUnit = true;
    this.#records.set(node, {
      source,
      within,
      structure,
      diagram,
      // A complete enclosing formatting root already owns these descendants'
      // layout. A standalone detail row keeps its original range boundaries.
      formatting: formatting || logicalNativeNodePolicy(node).layoutRoot,
    });
    return node;
  }
  *children(node) {
    if (node.logicalKind === "shard") {
      const record = this.#records.get(node);
      for (const source of record.sources)
        yield this.#view(source, node.part, record.structure, record.diagram, record.formatting);
      return;
    }
    if (node.logicalKind) return;
    const { source, within, structure, diagram, formatting } = this.#records.get(node),
      children = logicalSourceChildren(source);
    for (let index = 0; index < children.length; index++) {
      const projected = this.#view(children[index], within, structure, diagram, formatting);
      if (projected.logicalKind === "shard") {
        const sources = this.#records.get(projected).sources;
        while (sources.at(-1).sourceCodeLocation.endOffset < projected.part.to) {
          const next = children[++index];
          if (!next?.sourceCodeLocation || next.sourceCodeLocation.endOffset > projected.part.to)
            throw Error("Logical shard cut intersects an accepted child boundary");
          sources.push(next);
        }
      }
      yield projected;
    }
  }
  *fragments(node) {
    const recipe = this.#records.get(node)?.recipe;
    if (recipe !== undefined) {
      yield recipe.markup;
      return;
    }
    let from = node.from;
    for (const edit of node.part.edits) {
      if (edit.at < from) continue;
      if (edit.at >= node.to) break;
      yield node.part.text.slice(from - node.part.from, edit.at - node.part.from);
      yield edit.text;
      from = edit.at;
    }
    yield node.part.text.slice(from - node.part.from, node.to - node.part.from);
  }
  *aliases(node) {
    if (node.logicalKind === "shard") {
      yield node.part.id;
      yield* node.part.owners;
    } else if (node.logicalKind === "markup") {
      const recipe = this.#records.get(node)?.recipe;
      if (recipe !== undefined) {
        // Keep the canonical source's lexical aliases as well as current
        // placed DOM IDs. Re-serializing Text can spell quotes differently;
        // do not discover legacy source addresses from those new bytes.
        yield* recipe.aliases;
        return;
      }
      yield* sourceOwnerIds(node.part.text.slice(node.from - node.part.from, node.to - node.part.from));
      for (const edit of node.part.edits) {
        if (edit.at < node.from) continue;
        if (edit.at >= node.to) break;
        const id = searchOwnerInsertionId(edit.text);
        if (id) yield id;
      }
    } else if (node.logicalKind === "slice") {
      const visit = function* (source) {
        if (source.compiledOwnerIds) yield* source.compiledOwnerIds;
        else {
          const id = source.attrs?.find((row) => row.name === "id")?.value;
          if (id) yield id;
          for (const child of logicalSourceChildren(source)) yield* visit(child);
        }
      };
      yield* visit(this.#records.get(node).source);
      for (const edit of node.part.edits) {
        if (edit.at < node.from) continue;
        if (edit.at >= node.to) break;
        const id = searchOwnerInsertionId(edit.text);
        if (id) yield id;
      }
    }
  }
}
