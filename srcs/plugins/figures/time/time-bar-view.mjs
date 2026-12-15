import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";

/** A single native interval owns its exact scale mark, caption and details. */
export function timeControlBody(node, detail, out, extra = []) {
  return [
    out.element("div", { class: "tm-range", "aria-hidden": "true" }, [
      out.element("span", { class: "tm-range-values" }, [
        out.element("span", {}, [out.text(node.startLabel)]),
        out.element("span", {}, [out.text(node.endLabel)]),
      ]),
      out.element("span", { class: "tm-range-mark" }, []),
    ]),
    out.element("div", { class: "tm-range-caption" }, [
      node.timeLabel && node.timing.kind !== "interval"
        ? out.element("small", { class: "tm-time" }, [out.text(node.timeLabel)])
        : null,
      out.element("div", { class: "dg-node-label" }, [annotatedTextOutput(node.label, {}, out)]),
      ...extra,
    ]),
    detail.body,
  ];
}
