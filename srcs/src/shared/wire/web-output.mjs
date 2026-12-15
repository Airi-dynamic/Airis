import { escapeHtml as escape } from "../escape-html.mjs";
/** Small output algebra shared by browser-safe label lowering and server DSLs.
 * HAST output never parses generated HTML. Compatibility HTML is an encoding
 * of the same operations, not an independent renderer. */
const voids = new Set(["br", "wbr", "hr", "img", "input"]);
const svgLeaves = new Set(["path", "circle", "line", "polygon"]);
export const htmlOutput = Object.freeze({
  text: escape,
  join: (parts) =>
    parts
      .flat(Infinity)
      .filter((part) => part !== null && part !== undefined && part !== false)
      .join(""),
  element(tag, properties = {}, children = []) {
    const attributes = Object.entries(properties)
      .filter(([, value]) => value !== null && value !== undefined && value !== false)
      .map(
        ([key, value]) =>
          " " +
          key +
          (value === true ? "" : '="' + escape(Array.isArray(value) ? value.join(" ") : value) + '"'),
      )
      .join("");
    const content = htmlOutput.join(children);
    if (svgLeaves.has(tag) && !content) return "<" + tag + attributes + "/>";
    return "<" + tag + attributes + ">" + (voids.has(tag) ? "" : content + "</" + tag + ">");
  },
});
