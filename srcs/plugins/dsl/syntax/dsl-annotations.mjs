import { htmlOutput } from "../../../src/shared/wire/web-output.mjs";
import { hasDslAnnotations } from "./dsl-annotation-model.mjs";
export {
  createDslAnnotations,
  parseDslSource,
  addDslAnnotation,
  splitDslBlockLines,
  annotationsFromInline,
  hasDslAnnotations,
  cleanDslAnnotations,
} from "./dsl-annotation-model.mjs";
import { dslDetailOutput } from "../../../src/shared/dsl/dsl-detail-output.mjs";
import { nextDslSequence } from "./dsl-sequences.mjs";
import { annotatedTextOutput } from "./dsl-inline.mjs";
const textSource = (value) => (typeof value === "string" ? value : (value?.source ?? ""));

function splitSourceLocation(location) {
  const value = String(location ?? "");
  const lineOnly = /^(L?\d+(?:-L?\d+)?(?:[,/]L?\d+(?:-L?\d+)?)*)$/u.exec(value);
  if (lineOnly) return { file: "", line: lineOnly[1] };
  const fileAndLine = /^(.*):((?:L?\d+(?:-L?\d+)?)(?:[,/]L?\d+(?:-L?\d+)?)*)$/u.exec(value);
  return fileAndLine ? { file: fileAndLine[1], line: fileAndLine[2] } : { file: value, line: "" };
}

/** Grouped source locations share one projection for HTML and HAST. */
export function sourcesInlineOutput(annotations, extraClass = "", out = htmlOutput) {
  const sources = (annotations?.sources ?? []).map((source) => {
    const { file, line } = splitSourceLocation(source.location);
    const path = file
      .split("/")
      .flatMap((part, index) =>
        index ? [out.text("/"), out.element("wbr"), out.text(part)] : [out.text(part)],
      );
    return out.element("span", { class: "dsl-inline-source" }, [
      out.element("code", { class: "semantic-inline-code", "data-inline-code-role": "source" }, [
        file ? out.element("span", { class: "xt-file" }, path) : null,
        line ? out.element("span", { class: "xt-loc" }, [out.text((file ? ":" : "") + line)]) : null,
      ]),
      textSource(source.note)
        ? out.element("span", { class: "xt-note" }, [
            annotatedTextOutput(source.note, { role: "comment" }, out),
          ])
        : null,
    ]);
  });
  if (!sources.length) return out.join([]);
  const className = ["dsl-inline-sources", extraClass]
    .flatMap((value) => String(value ?? "").split(/\s+/u))
    .filter((value) => /^[A-Za-z0-9_-]+$/u.test(value))
    .join(" ");
  return out.element("span", { class: className }, sources);
}

/** 树形 DSL 的普通说明与源码位置属于不同视觉层，分别交给布局器。 */
export function noteInlineOutput(annotations, out = htmlOutput) {
  return annotations?.note
    ? out.element("span", { class: "dsl-inline-note xt-note" }, [
        annotatedTextOutput(annotations.note, { role: "comment" }, out),
      ])
    : out.join([]);
}

/** 每张树独立控制低频源码位置；默认折叠，避免长期占用正文宽度。 */
export function sourceToggleOutput(out = htmlOutput) {
  return out.element(
    "button",
    {
      type: "button",
      class: "xt-source-toggle",
      "data-tree-source-toggle": true,
      "aria-pressed": "false",
      "aria-label": "显示源码位置",
      title: "显示源码位置",
      "data-search-ignore": true,
    },
    [
      out.element("svg", { viewBox: "0 0 20 20", "aria-hidden": "true" }, [
        out.element("path", { d: "M2.8 10s2.6-4.3 7.2-4.3 7.2 4.3 7.2 4.3-2.6 4.3-7.2 4.3S2.8 10 2.8 10Z" }),
        out.element("circle", { cx: "10", cy: "10", r: "2.1" }),
        out.element("path", { class: "xt-source-toggle-slash", d: "M4 16 16 4" }),
      ]),
    ],
  );
}

/**
 * 详情正文保留在 owner 内供 aria-describedby 使用；客户端只把可视副本搬到
 * 视口级浮层，避免被滚动容器、Diagram scale transform 或 SVG 层裁切。
 */
export function detailOutput(
  annotations,
  prefix = "dsl-detail",
  out = htmlOutput,
  allocate = (namespace, name) => `${name}-${nextDslSequence(namespace)}`,
  options = {},
) {
  if (!hasDslAnnotations(annotations)) return { attributes: {}, body: out.join([]) };
  return dslDetailOutput(annotations, {
    ...options,
    id: allocate("detail", prefix),
    out,
    inline: (value) => annotatedTextOutput(value, {}, out),
  });
}
