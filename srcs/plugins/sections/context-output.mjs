import { readerCopy } from "../../src/shared/reader/reader-copy.mjs";
import { CONTEXT_PHASES } from "./context-model.mjs";
import { detailOutput } from "../dsl/syntax/dsl-annotations.mjs";
import { annotatedTextOutput, dslInlineText } from "../dsl/syntax/dsl-inline.mjs";
import { htmlOutput } from "../domain/web-output.mjs";
import { createDocumentWebIdentities } from "../dsl/syntax/dsl-sequences.mjs";
import { renderSemanticCode, semanticCodeNodes } from "../../src/shared/dsl/semantic-code.mjs";
import { outlineNumber, outlineNumberColumns } from "../../src/shared/reader/outline-number.mjs";
import { readerMetadataLabelOutput } from "../markdown/reader-metadata-label.mjs";

/** Shared stage and disclosure presentation for code and chapter Contexts.
 * Encoders supply HTML, HAST or mdast elements; content stays owned by its domain. */
export function contextPhaseOutput(
  { key, title, caption: _caption, content, semantic = false, detail, id },
  out = htmlOutput,
) {
  const el = out.element,
    text = out.text;
  const span = (cls, children, props = {}) => el("span", { class: cls, ...props }, children);
  return el(
    "details",
    {
      id,
      open: true,
      class: "ctx-phase ctx-phase--" + key + (semantic ? " ctx-phase--semantic" : ""),
      "data-context-phase": true,
      ...detail?.attributes,
    },
    [
      el("summary", { class: "ctx-phase-head" }, [
        span("ctx-phase-index", [], { "aria-hidden": "true" }),
        span("ctx-phase-title", [text(title)]),
        detail?.body,
        span("ctx-phase-chevron", [], { "aria-hidden": "true" }),
      ]),
      el("div", { class: "ctx-phase-content" + (semantic ? " ctx-phase-content--semantic" : "") }, [content]),
    ],
  );
}

export function contextEntryOutput({ bodyId, label }, out = htmlOutput) {
  return out.element(
    "button",
    {
      type: "button",
      class: "ctx-collapse ctx-entry",
      "data-context-collapse": true,
      "aria-label": label,
      "aria-expanded": "false",
      "aria-controls": bodyId,
    },
    [
      out.element("span", { class: "ctx-lineage-icon", "aria-hidden": "true" }),
      out.element("span", { class: "ctx-chevron", "aria-hidden": "true" }),
    ],
  );
}

export function contextDisclosureOutput(
  {
    bodyId,
    label,
    phases,
    returnId,
    returnSelector,
    placement = "source",
    proseClass = "ctx-prose ctx-prose--structured",
  },
  out = htmlOutput,
) {
  const el = out.element,
    text = out.text;
  const collapse = (position) =>
    position === "head"
      ? contextEntryOutput({ bodyId, label }, out)
      : el(
          "button",
          {
            type: "button",
            class: "ctx-collapse" + (position === "head" ? " ctx-entry" : ""),
            "data-context-collapse": true,
            "data-context-return": position !== "head",
            "aria-label": position === "head" ? label : "收起" + label,
            "aria-expanded": "false",
            "aria-controls": bodyId,
          },
          [
            el("span", {
              class:
                position === "head"
                  ? "ctx-lineage-icon"
                  : position === "foot"
                    ? "ctx-chevron ctx-chevron--fold"
                    : "ctx-chevron",
              "aria-hidden": "true",
            }),
            ...(position === "head" ? [] : [el("span", {}, [text("收起" + label)])]),
          ],
        );
  const stages = phases.map((phase) => ({ ...phase, id: `${bodyId}-phase-${phase.key}` }));
  return el(
    "div",
    {
      class: "ctx-context ctx-context--" + placement,
      "data-context-return-id": returnId,
      "data-context-return-selector": returnSelector,
    },
    [
      el("div", { class: "ctx-entry-slot" }, [collapse("head")]),
      el(
        "div",
        {
          class: "ctx-body",
          style: `--ctx-number-columns:${outlineNumberColumns(stages.flatMap((phase) => phase.outline ?? []))}`,
          "data-context-body": true,
          "data-context-phase-count": stages.length,
          // A small heading index survives native prose eviction. Navigation
          // uses authored addresses, never a second hidden copy of the prose.
          "data-context-outline": JSON.stringify(
            stages.map((phase) => ({
              id: phase.id,
              title: phase.title,
              key: phase.key,
              children: phase.outline ?? [],
            })),
          ),
          "data-search-folded": true,
          id: bodyId,
          hidden: true,
        },
        [
          el(
            "div",
            { class: proseClass },
            stages.map((phase) => contextPhaseOutput(phase, out)),
          ),
          el("div", { class: "ctx-foot", "data-search-ignore": true }, [collapse("foot")]),
        ],
      ),
    ],
  );
}

/** One structural lowering for compatibility HTML and production HAST. Prose
 * is supplied by the region executor; this module does not parse Markdown. */
export function contextOutput(
  model,
  { out = htmlOutput, prose, identities = createDocumentWebIdentities() },
) {
  const el = out.element,
    text = out.text,
    join = out.join;
  const bodyId = identities("context", "ctx-content");
  let outline,
    itemIndex = 0,
    phaseItemIndex = 0,
    currentNumber = "";
  const itemAddress = (title) => {
    const id = `${bodyId}-item-${++itemIndex}`;
    currentNumber = outlineNumber([++phaseItemIndex]);
    outline.push({
      id,
      title: typeof title === "string" ? title : dslInlineText(title),
      number: currentNumber,
    });
    return { id, "data-context-number": currentNumber };
  };
  const span = (cls, children, props = {}) => el("span", { class: cls, ...props }, children);
  const codeTitle = (value) => annotatedTextOutput(value, { role: "code" }, out);
  const sources = (items) => detailOutput({ sources: items }, "context-source", out, identities);
  const chevron = (cls) => span(cls, [], { "aria-hidden": "true" });
  const heading = (cls, children) => span(cls, children, { role: "heading", "aria-level": "6" });
  const card = (item) => {
    const detail = sources(item.sources);
    return el("li", { class: "ctx-context-item" }, [
      el(
        "details",
        {
          ...itemAddress(item.title),
          open: true,
          class: "ctx-context-item-card",
          "data-context-card": true,
          ...detail.attributes,
        },
        [
          el("summary", { class: "ctx-context-item-head ctx-card-summary" }, [
            span("ctx-context-item-marker", [text(currentNumber)], {
              "aria-hidden": "true",
            }),
            heading("ctx-context-item-title", [codeTitle(item.title)]),
            detail.body,
            chevron("ctx-card-chevron"),
          ]),
          el("div", { class: "ctx-context-item-body" }, [prose(item.body)]),
        ],
      ),
    ]);
  };
  const collection = (value) =>
    el(
      value.type === "sequence" ? "ol" : "ul",
      {
        class: "ctx-collection-list ctx-collection-list--" + value.type,
        "aria-label": value.type === "sequence" ? "有序上下文" : "并列上下文",
      },
      value.items.map(card),
    );
  const overview = (value) => {
    const detail = sources(value.sources);
    return el(
      "details",
      {
        ...itemAddress("职责概述"),
        open: true,
        class: "ctx-overview-card",
        "data-context-card": true,
        ...detail.attributes,
      },
      [
        el("summary", { class: "ctx-overview-head ctx-card-summary" }, [
          heading("ctx-overview-title", [text("职责概述")]),
          detail.body,
          chevron("ctx-card-chevron"),
          span("ctx-context-item-marker", [text(currentNumber)], { "aria-hidden": "true" }),
        ]),
        el("div", { class: "ctx-overview-body" }, [prose(value.body)]),
      ],
    );
  };
  const caseItem = (item) => {
    const detail = sources(item.sources);
    return el("li", { class: "ctx-case-item" }, [
      el(
        "details",
        {
          ...itemAddress(item.title),
          open: true,
          class: "ctx-case ctx-case--" + item.type,
          "data-context-card": true,
          "aria-label": item.label + "：" + item.title.source,
          ...detail.attributes,
        },
        [
          el("summary", { class: "ctx-case-head ctx-card-summary" }, [
            span("ctx-case-kind", [text(item.label)]),
            heading("ctx-case-title", [codeTitle(item.title)]),
            detail.body,
            chevron("ctx-card-chevron"),
            span("ctx-context-item-marker", [text(currentNumber)], { "aria-hidden": "true" }),
          ]),
          el("div", { class: "ctx-case-body" }, [prose(item.body)]),
        ],
      ),
    ]);
  };
  const downstream = (value) => {
    const items =
      value.type === "cases"
        ? el("ul", { class: "ctx-case-list", "aria-label": "结果情形" }, value.cases.map(caseItem))
        : collection(value);
    if (!value.common) return items;
    const item = value.common,
      detail = sources(item.sources);
    return join([
      items,
      el(
        "details",
        {
          ...itemAddress(item.title),
          open: true,
          class: "ctx-common",
          "data-context-card": true,
          "aria-label": item.title.source,
          ...detail.attributes,
        },
        [
          el("summary", { class: "ctx-common-head ctx-card-summary" }, [
            heading("ctx-common-title", [codeTitle(item.title)]),
            detail.body,
            chevron("ctx-card-chevron"),
            span("ctx-context-item-marker", [text(currentNumber)], { "aria-hidden": "true" }),
          ]),
          el("div", { class: "ctx-common-body" }, [prose(item.body)]),
        ],
      ),
    ]);
  };
  const phases = CONTEXT_PHASES.filter((phase) => model.phases[phase.key]).map((phase) => {
    outline = [];
    phaseItemIndex = 0;
    const semantic = model.semantics?.[phase.key],
      plain = model.plainPhases[phase.key];
    const detail = semantic ? { attributes: {}, body: join([]) } : sources(plain.sources);
    const content = semantic
      ? ["external_entry", "upstream"].includes(phase.key)
        ? collection(semantic)
        : phase.key === "overview"
          ? overview(semantic)
          : downstream(semantic)
      : prose(plain.body, { unorderedListsAsOrdered: phase.key === "upstream" });
    return {
      key: phase.key,
      index: CONTEXT_PHASES.findIndex((x) => x.key === phase.key) + 1,
      title: phase.label,
      caption: phase.caption,
      content,
      semantic: Boolean(semantic),
      detail,
      outline,
    };
  });
  const locations = () => {
    if (!model.references.length)
      return span("ctx-location", [el("code", { class: "ctx-path" }, [text(model.source)])]);
    const sides = new Map();
    for (const ref of model.references) {
      if (!ref.path) continue;
      if (!sides.has(ref.path)) sides.set(ref.path, new Set());
      sides.get(ref.path).add(ref.side);
    }
    const nodes = [...sides].map(([path, owners]) =>
      span("ctx-location", [
        owners.size === 1 ? span("ctx-source-side", [text([...owners][0] === "before" ? "旧" : "新")]) : null,
        el("code", { class: "ctx-path" }, [text(path)]),
      ]),
    );
    return nodes.length > 1 ? span("ctx-locations", nodes) : join(nodes);
  };
  const symbolText = (value) => (out === htmlOutput ? renderSemanticCode(value) : semanticCodeNodes(value));
  const symbol = (role, values) => {
    if (!values.length) return null;
    const primary = role === "primary";
    const contents = primary
      ? [symbolText(values[0])]
      : values.flatMap((value, index) => [
          ...(index ? [text("、")] : []),
          el("span", { "data-related-symbol": "" }, [symbolText(value)]),
        ]);
    const badge = span(
      "ctx-symbol",
      [
        readerMetadataLabelOutput(role, "ctx-symbol-label", out, { "data-search-ignore": "" }),
        el(
          "code",
          { class: "ctx-symbol-name semantic-inline-code", title: primary ? values[0] : null },
          contents,
        ),
      ],
      primary
        ? { "data-symbol-role": role }
        : { role: "button", tabindex: 0, "data-section-related-trigger": "", "aria-expanded": "false" },
    );
    return primary
      ? badge
      : span("ctx-symbol-related", [badge], { "data-symbol-role": role, "data-section-related": "overflow" });
  };
  const symbols = [
    symbol("primary", model.primarySymbol ? [model.primarySymbol] : []),
    symbol("secondary", model.secondarySymbols),
  ];
  return join([
    el("div", { class: "ctx-source" }, [
      readerMetadataLabelOutput("file", "ctx-source-label", out, { title: readerCopy.sourceLocation }),
      locations(),
      symbols.some(Boolean) ? span("ctx-symbols", symbols) : null,
    ]),
    contextDisclosureOutput(
      {
        bodyId,
        label: "代码上下文",
        phases,
        returnSelector: "pre",
        proseClass: "ctx-prose ctx-prose--structured" + (model.semantics ? " ctx-prose--semantic" : ""),
      },
      out,
    ),
  ]);
}
