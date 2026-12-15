/** Lower the shared document structure to accessible mdast headings. */
import { dslInlineNodes, dslInlineText } from "../dsl/syntax/dsl-inline.mjs";
export { collectStructuredSections } from "../sections/structured-section-collection.mjs";
import { toSectionContext } from "../sections/section-context.mjs";
import { contextDisclosureOutput } from "../sections/context-output.mjs";
import { readerMetadataLabelOutput } from "./reader-metadata-label.mjs";
import { hastOutput } from "../domain/web-output.mjs";
import {
  sectionSourceLocations,
  summarizeSourceLocations,
} from "../../src/shared/source/source-location-summary.mjs";
import { analyzeStructuredDocument, isMirrorHeading } from "../sections/structured-document-model.mjs";
import { planStructuredDocument } from "../../compiler/document/document-plan.mjs";
export {
  parseStructuredSection,
  collectStructuredDiagnostics,
} from "../sections/structured-document-model.mjs";

function span(className, children, properties = {}) {
  return {
    type: "sectionSpan",
    data: { hName: "span", hProperties: { className: className.split(" "), ...properties } },
    children,
  };
}

function text(value) {
  return { type: "text", value };
}

function toDocumentHeading(title) {
  return {
    type: "heading",
    depth: 1,
    data: { hProperties: { className: ["document-title"] } },
    children: [{ type: "text", value: title }],
  };
}

function toHeading(section) {
  const tokenChildren = (tokens, className) => {
    const children = [];
    tokens.forEach((token, index) => {
      if (index) children.push(text(" "));
      children.push({
        type: "inlineCode",
        value: token,
        data: {
          hProperties: {
            className: [className],
            ...(className === "section-file"
              ? { "data-inline-code-role": "source" }
              : className === "section-line"
                ? { "data-inline-code-role": "location" }
                : {}),
          },
        },
      });
    });
    return children;
  };
  const symbolGroup = (role, symbols) => {
    if (!symbols.length) return [];
    const group = span(`section-symbols section-${role}-symbols`, tokenChildren(symbols, "section-symbol"));
    group.data.hProperties["data-symbol-role"] = role;
    group.data.hProperties["aria-label"] = role === "primary" ? "本节讲解" : "相关符号";
    return [group];
  };
  // Source/range associations are explicit; independent lists must never be zipped.
  const sourceLocations = summarizeSourceLocations(sectionSourceLocations(section.files, section.locations));
  const field = (kind, body, className = "") => {
    const label = readerMetadataLabelOutput(kind, "section-identity-label", hastOutput, {
      "data-search-ignore": "",
    });
    return span(`section-identity-field ${className}`.trim(), [
      {
        type: "sectionSpan",
        data: { hName: label.tagName, hProperties: label.properties, hChildren: label.children },
        children: [],
      },
      ...body,
    ]);
  };
  const primary = symbolGroup("primary", section.primarySymbol ? [section.primarySymbol] : []);
  const symbolFields = primary.length ? [field("primary", primary)] : [];
  const sources = sourceLocations.map(({ file, lines }) =>
    span("section-source-pair", [
      ...tokenChildren([file], "section-file"),
      ...(lines.length
        ? [
            span("section-source-comment", [
              span("section-source-separator", [text("//")], { "data-search-ignore": "" }),
              ...tokenChildren([lines.join("、")], "section-line"),
            ]),
          ]
        : []),
    ]),
  );
  const identity = [
    ...(symbolFields.length ? [span("section-symbol-row", symbolFields)] : []),
    ...(sources.length ? [field("file", [span("section-files", sources)], "section-source-row")] : []),
  ];
  const evidence = field("secondary", symbolGroup("secondary", section.secondarySymbols), "section-evidence");
  evidence.data.hProperties.id = `${section.id}-evidence`;
  evidence.data.hProperties["data-reader-evidence"] = "";
  evidence.data.hProperties["data-search-folded"] = "";
  const hasRelated = section.secondarySymbols.length > 0;
  if (hasRelated) {
    evidence.data.hProperties["aria-hidden"] = "true";
    evidence.data.hProperties.inert = true;
    const trigger = (node) =>
      Object.assign(node.data.hProperties, {
        "data-section-related-trigger": "",
        role: "button",
        tabIndex: 0,
        "aria-controls": `${section.id}-evidence`,
        "aria-expanded": "false",
      });
    const preview = span(
      "section-secondary-preview",
      section.secondarySymbols.flatMap((symbol, index) => [
        ...(index ? [text("、")] : []),
        ...tokenChildren([symbol], "section-symbol"),
      ]),
      { "data-search-ignore": "", "data-symbol-role": "secondary" },
    );
    const related = field("secondary", [preview], "section-related-trigger");
    if (symbolFields.length) symbolFields.push(related);
    else identity.unshift(span("section-symbol-row", [related]));
    symbolFields.forEach(trigger);
    if (!symbolFields.length) trigger(related);
  }
  // The heading names the chapter; its summary is block content of the
  // section head, announced after the heading rather than inside its name.
  const accessibleText = [
    section.number,
    ...section.symbols,
    ...sourceLocations.map(({ file }) => file),
    ...section.lines,
    dslInlineText(section.topic),
  ].join(" · ");

  return {
    type: "heading",
    depth: section.depth,
    data: {
      sectionTopic: dslInlineText(section.topic),
      hProperties: {
        id: section.id,
        className: ["structured-section"],
        "data-section-number": section.number,
        ...(section.readingPart ? { "data-reading-part": section.readingPart } : {}),
        "aria-label": accessibleText,
      },
    },
    children: [
      span("section-number", [text(section.number)]),
      text(" "),
      span("section-heading-main", [
        span("section-title-line", [
          span("section-topic", dslInlineNodes(section.topic, { semantic: true })),
        ]),
        ...(identity.length || section.secondarySymbols.length
          ? [
              span(
                "section-metadata",
                [
                  ...(identity.length ? [span("section-identity", identity)] : []),
                  ...(section.secondarySymbols.length ? [evidence] : []),
                ],
                hasRelated ? { "data-section-related": `${section.id}-evidence` } : {},
              ),
            ]
          : []),
      ]),
    ],
  };
}

/** A summary is a block of the section head, never phrasing inside the <hN>. */
function toSummary(section) {
  return {
    type: "sectionSummary",
    data: {
      hName: "div",
      hProperties: { className: ["section-summary"], "data-section-summary": section.id },
    },
    children: dslInlineNodes(section.summary),
  };
}

import { readUnitCompileScope } from "../../compiler/kernel/unit-plan-runtime.mjs";
import { repositoryDocumentTitle } from "../../src/shared/wire/document-identity.mjs";

function lowerSectionNodes(nodes, analysis, file, sectionProse) {
  return nodes.flatMap((node) => {
    const record = analysis.byNode.get(node);
    if (!record) return node;
    if (record.mirror) return [];
    if (record.documentTitle) return toDocumentHeading(record.documentTitle);
    const { section } = record;
    if (!section) return node;
    for (const warning of section.symbolWarnings ?? []) file.message?.(warning, node);
    return [
      toHeading(section),
      ...(section.context
        ? [toSectionContext(section, contextDisclosureOutput, sectionProse.get(section.context))]
        : section.summary
          ? [toSummary(section)]
          : []),
    ];
  });
}

export function lowerEmbeddedStructuredSections(nodes, file, prefix) {
  if (!nodes.some((node) => node.type === "code" && node.lang === "section")) return nodes;
  const sectionProse = new WeakMap();
  const analysis = analyzeStructuredDocument({ children: nodes }, file, { embedded: true, sectionProse });
  const sections = analysis.sections.map((record) => {
    const section = record.section;
    section.id = prefix + section.id;
    return [section.id, section];
  });
  file.data.structuredSections = [...(file.data.structuredSections ?? []), ...sections];
  return lowerSectionNodes(nodes, analysis, file, sectionProse);
}

export default function remarkStructuredSections() {
  return (tree, file) => {
    const scope = readUnitCompileScope(file);
    if (scope) {
      file.data.documentPlan = scope.plan;
      file.data.structuredSections = scope.plan.sections;
      // 片段内的镜像同样不编译；其他原生标题留给片段校验，使其回退到整篇编译并报错。
      tree.children = tree.children.filter((node, index) => !isMirrorHeading(tree.children, index));
      return;
    }
    // Validation and rendering share these fragment ASTs for this invocation.
    const sectionProse = new WeakMap();
    const analysis = analyzeStructuredDocument(tree, file, { sectionProse });
    // Navigation consumes the same validated semantic model as the headings,
    // including review source identities; do not parse DSL bodies a second time.
    const plan = planStructuredDocument(tree, file, analysis);
    file.data.documentPlan = plan;
    file.data.structuredSections = plan.sections;
    const filenameTitle = file.data?.reviewVersion ? null : repositoryDocumentTitle(file.path);
    tree.children = [
      ...(filenameTitle !== null ? [toDocumentHeading(filenameTitle)] : []),
      ...lowerSectionNodes(tree.children, analysis, file, sectionProse),
    ];
  };
}
