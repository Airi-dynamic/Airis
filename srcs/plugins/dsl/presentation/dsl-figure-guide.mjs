import { blockTitleOutput } from "./dsl-display-title.mjs";

export function guidePanelOutput(title, legend, out) {
  const el = out.element;
  return el(
    "div",
    {
      class: "cb-guide-panel reader-help-panel",
      role: "note",
      "aria-label": title + "的符号说明",
    },
    [
      el(
        "dl",
        { class: "lg-body" },
        legend.map(([sample, description]) =>
          el("div", { class: "lg-row" }, [
            el("dt", { class: "lg-sample" }, [sample]),
            el("dd", { class: "lg-desc" }, [out.text(description)]),
          ]),
        ),
      ),
    ],
  );
}

/** A figure guide owns display structure only; each dialect supplies its own
 * semantic legend and already interpreted title. HTML and HAST stay identical. */
export function figureGuideOutput(heading, legend, out, { captionClass, headClass = "cb-head" }) {
  const { title, children } = blockTitleOutput(heading, out);
  const el = out.element;
  const span = (cls, children) => el("span", { class: cls }, children);
  return el("figcaption", { class: "cb-caption " + captionClass }, [
    el("details", { class: "cb-guide" }, [
      el("summary", { class: headClass }, [
        span("cb-head-title", children),
        el("span", { class: "cb-head-action", "aria-hidden": "true", "data-search-ignore": true }, [
          el("span", {}, [out.text("符号说明")]),
          el("i"),
        ]),
      ]),
      guidePanelOutput(title, legend, out),
    ]),
  ]);
}
