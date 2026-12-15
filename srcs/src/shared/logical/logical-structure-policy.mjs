import { diagramFormattingMember } from "../figures/diagram-records.mjs";

/** Generated structures retain native DOM/CSS. Their ordinary logical node
 * tree supplies row and ancestor ranges; no second component reader exists. */
export function logicalStructureKind(attribute, inherited = null) {
  const kind = attribute("data-native-structure");
  return ["filetree", "list", "bytelayout", "timeline", "matrix"].includes(kind) ? kind : inherited;
}
/** Native units retain their existing renderers. Timeline installs its shared
 * layout summary before this entry point measures the requested event rows. */
export const nativeStructureLayoutSelector =
  '.bytelayout[data-native-structure="bytelayout"],.timeline[data-native-structure="timeline"],.matrix[data-native-structure="matrix"],.filetree[data-native-structure="filetree"]';
export function logicalStructureRow(tag, attribute, structure) {
  if (structure === "matrix")
    return (attribute("class") ?? "").split(/\s+/u).some((name) => ["xt-head", "mx-r"].includes(name));
  if (structure === "timeline")
    // Phase details stack independently. A moment still owns its timestamp
    // and complete parallel description, so its descendants are covered.
    // Multi-lane timelines participate as a complete native island until the
    // shared geometry can describe their parallel lane heights and widths.
    return (attribute("class") ?? "")
      .split(/\s+/u)
      .some((name) =>
        ["timeline-multi", "xt-head", "tl-moment", "tl-phase", "tl-detail", "tl-branch"].includes(name),
      );
  if (structure === "bytelayout")
    return (attribute("class") ?? "")
      .split(/\s+/u)
      .some((name) =>
        [
          "bl-modebar",
          "bl-group-head",
          "bl-strip",
          "bl-column-head",
          "bl-row",
          "bl-bit-layout",
          "bl-packed-unit",
          "bl-compose",
          "bl-abi",
          "bl-total",
        ].includes(name),
      );
  if (structure === "list")
    return (
      (tag === "li" && attribute("data-native-list-atomic") != null) ||
      (tag === "span" && (attribute("class") ?? "").split(/\s+/u).includes("reader-list-line"))
    );
  if (structure !== "filetree") return false;
  const classes = (attribute("class") ?? "").split(/\s+/u);
  return (tag === "span" && classes.includes("ft-row")) || classes.includes("lg-row");
}

/** Complete native formatting contexts eligible for a bounded placed recipe.
 * Both the accepted-source analyser and exporter use this same classification. */
export function nativeFormattingTextRoot(tag, attribute, structure) {
  if (structure === "diagram") return diagramFormattingMember(attribute);
  // A native label owns its spelling and formatting, not a logical object for
  // every semantic-code token, word break or decorative icon. The exporter
  // still checks the complete field for state/controls before closing it.
  if (nativeInlineFormattingRoot(tag, attribute)) return true;
  if (structure === "filetree") return logicalStructureRow(tag, attribute, structure);
  const classes = (attribute("class") ?? "").split(/\s+/u);
  if (["timeline", "matrix", "filetree"].includes(structure))
    return logicalStructureRow(tag, attribute, structure);
  if (structure === "list") return tag === "p" || (tag === "span" && classes.includes("reader-list-line"));
  return (
    structure === "bytelayout" &&
    (logicalStructureRow(tag, attribute, structure) || classes.some((name) => inlineByteFields.has(name)))
  );
}
export function nativeInlineFormattingRoot(tag, attribute) {
  return tag === "span" || tag === "code" || (tag === "svg" && attribute("aria-hidden") === "true");
}
const inlineByteFields = new Set([
  "xt-code",
  "xt-ret",
  "xt-note",
  "xt-loc",
  "bl-size",
  "bl-seg-name",
  "bl-group-head",
  "bl-mode-badge",
]);
