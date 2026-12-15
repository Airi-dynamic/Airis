import { logicalPresentation } from "../../../src/shared/logical/logical-presentation-policy.mjs";
import {
  logicalStructureKind,
  logicalStructureRow,
} from "../../../src/shared/logical/logical-structure-policy.mjs";
import { logicalNativeTextPolicy } from "../../../src/shared/logical/logical-text-policy.mjs";
import { logicalSourceChildren } from "../logical-formatting-fields.mjs";

const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value;

/** Context prose can share one native unit; an actual nested renderer keeps
 * its own preparation, state and mount lifecycle on the existing range path.
 * Complete hosts are admitted only after the delivery owner bounds their
 * size. Their native code artifacts and lists need no independent reader
 * range; their controls still retain the original logical descriptors. */
export function logicalContextReadingUnit(source, complete = false) {
  if (typeof source.compiledContextUnit === "boolean") return source.compiledContextUnit;
  const classes = (attr(source, "class") ?? "").split(/\s+/u),
    wholeContext = complete && classes.includes("context-host");
  if (!(
    wholeContext ||
    (source.tagName === "details" &&
      attr(source, "data-context-card") !== undefined &&
      classes.some((name) => ["ctx-context-item-card", "ctx-overview-card", "ctx-common"].includes(name))) ||
    (source.tagName === "ul" && classes.includes("ctx-case-list"))
  ))
    return undefined;
  const pending = wholeContext ? [source] : [...logicalSourceChildren(source)];
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName === "svg" && attr(node, "aria-hidden") === "true") continue;
    const presentation = logicalPresentation(node.tagName, (name) => attr(node, name));
    if (
      (presentation && (!wholeContext || presentation.mount === "component")) ||
      (!wholeContext && attr(node, "data-code-artifact") !== undefined) ||
      // Sequence cards each own a position in the reading flow. A case grid
      // retains its shared geometry locally without pinning the other phases.
      (wholeContext &&
        /(?:^|\s)(?:ctx-collection-list|ctx-case-list)(?:\s|$)/u.test(attr(node, "class") ?? "")) ||
      (wholeContext &&
        !["ul", "ol", "dl"].includes(node.tagName) &&
        logicalNativeTextPolicy(
          node.tagName,
          (name) => attr(node, name),
          node.attrs?.map((row) => row.name),
        ) === "component")
    )
      return false;
    pending.push(...logicalSourceChildren(node));
  }
  return true;
}

/** These decisions concern the native component, not its page names. Both
 * live export and a persisted program use this one lowering; placement merely
 * supplies the current keys, references and source-span lengths. */
export function logicalNativeNodePolicy(source, parent = {}) {
  const classes = (attr(source, "class") ?? "").split(/\s+/u),
    structure = logicalStructureKind((name) => attr(source, name), parent.structure ?? null),
    diagramRoot = attr(source, "data-diagram") !== undefined,
    diagram = diagramRoot || Boolean(parent.diagram),
    presentation = logicalPresentation(source.tagName, (name) => attr(source, name)),
    // A Context relation is one native card, including its disclosure and
    // prose. A parallel result grid owns the maximum row height of its cases;
    // its side-by-side cards cannot contribute separate vertical advances.
    contextUnit = logicalContextReadingUnit(source),
    layoutCovered = Boolean(parent.layoutCovered || parent.layoutRoot),
    layoutRoot =
      !layoutCovered &&
      ((presentation?.mount === "component" && presentation.renderer !== "diagram") ||
        contextUnit ||
        (source.logicalKind !== undefined && source.logicalKind !== "shard") ||
        logicalStructureRow(source.tagName, (name) => attr(source, name), structure) ||
        (diagram &&
          ["data-dg-node", "data-dg-group", "data-dg-edge-label"].some(
            (name) => attr(source, name) !== undefined,
          )) ||
        ["p", "pre", "summary", "h1", "h2", "h3", "h4", "h5", "h6", "button"].includes(source.tagName) ||
        classes.some((name) =>
          ["section-head", "ctx-toolbar", "ctx-entry-slot", "reader-block-tools"].includes(name),
        )),
    readingCovered = Boolean(parent.readingCovered || parent.readingRoot),
    readingRoot = !readingCovered && (diagramRoot || layoutRoot),
    layoutIgnored = Boolean(
      parent.layoutIgnored ||
      (diagram &&
        logicalNativeTextPolicy(source.tagName, (name) => attr(source, name), [], "diagram") === "ignore") ||
      classes.includes("reader-block-tools") ||
      ["script", "style", "template", "noscript", "link"].includes(source.tagName),
    ),
    geometryMask =
      !readingCovered &&
      !readingRoot &&
      (source.tagName === "details" ||
        attr(source, "data-section-body") !== undefined ||
        attr(source, "data-context-body") !== undefined ||
        attr(source, "hidden") !== undefined);
  return {
    structure,
    diagram,
    diagramRoot,
    presentation,
    layoutCovered,
    layoutRoot,
    readingCovered,
    readingRoot,
    layoutIgnored,
    geometryMask,
    geometryHidden:
      geometryMask &&
      (attr(source, "hidden") !== undefined ||
        (source.tagName === "details" && attr(source, "open") === undefined)),
    bodyBoundary: source.tagName === "section" || attr(source, "data-section-body") !== undefined,
    diagramLayer:
      diagram &&
      classes.some((name) => ["dg-nodes", "dg-groups", "dg-labels", "dg-relations"].includes(name)),
    recordKind:
      diagram && (source.logicalKind === undefined || source.logicalTextUnits !== undefined)
        ? ([
            ["node", "data-dg-node"],
            ["group", "data-dg-group"],
            ["label", "data-dg-edge-label"],
            ["edge", "data-dg-edge-record"],
          ].find(([, attribute]) => attr(source, attribute) !== undefined)?.[0] ?? null)
        : null,
    nativeText:
      logicalNativeTextPolicy(
        source.tagName,
        (name) => attr(source, name),
        source.attrs?.map((row) => row.name),
        diagram ? "diagram" : structure,
      ) !== "component",
  };
}
