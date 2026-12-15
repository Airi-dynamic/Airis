import { positionWebProjection } from "../../document/page/web-projection-position.mjs";
import { bindSearchNormalization } from "../../search/projection/search-text-analysis.mjs";
const element = (tagName, attrs = [], childNodes = []) => ({
  nodeName: tagName,
  tagName,
  namespaceURI: "http://www.w3.org/1999/xhtml",
  attrs,
  childNodes,
});
/** A search adapter view, never a second reading tree. */
export function searchWebUnit(
  result,
  { offset = 0, parent = null, onOwner, proof = null, defer = false, onMaterialize, placeAttributes } = {},
) {
  const virtual = positionWebProjection(result.root, offset, parent);
  if (placeAttributes) virtual.attrs = placeAttributes(virtual.attrs);
  const materialize = () => {
    const owners = result.owners.map((owner, index) => {
      const positioned = positionWebProjection(owner, offset);
      if (placeAttributes) positioned.attrs = placeAttributes(positioned.attrs);
      onOwner?.(positioned, index);
      return positioned;
    });
    const children = result.events.map((event, slot) => {
      let child;
      const attrs = event.visibility ? [{ name: "style", value: "visibility:" + event.visibility }] : [];
      if (event.kind === "heading") {
        child = element(event.tag, [...attrs, { name: "id", value: event.id }]);
        child.compiledHeadingText = event.text;
      } else {
        if (event.folded)
          attrs.push({ name: "hidden", value: "" }, { name: "data-search-folded", value: "" });
        const text = {
          nodeName: "#text",
          value: event.text,
          compiledSearch: {
            owner: owners[event.owner],
            path: event.path,
            metadata: event.metadata,
            folds: event.folds,
            slot,
          },
        };
        bindSearchNormalization(text, event, virtual, { value: result, proof, slot });
        child = element("div", attrs, [text]);
        text.parentNode = child;
      }
      child.parentNode = virtual;
      if (placeAttributes) child.attrs = placeAttributes(child.attrs);
      return child;
    });
    Object.defineProperty(virtual, "childNodes", {
      value: children,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    onMaterialize?.();
    return children;
  };
  if (defer)
    Object.defineProperty(virtual, "childNodes", { get: materialize, configurable: true, enumerable: true });
  else materialize();
  return virtual;
}
