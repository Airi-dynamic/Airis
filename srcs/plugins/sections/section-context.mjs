import {
  proseTree,
  parseSectionContext,
  sectionOverviewText,
  SECTION_CONTEXT_PHASES,
} from "./section-context-model.mjs";
import { detailOutput } from "../dsl/syntax/dsl-annotations.mjs";

export { parseSectionContext, sectionOverviewText, SECTION_CONTEXT_PHASES };
const sectionOutput = {
  text: (value) => ({ type: "text", value: String(value) }),
  join: (parts) =>
    parts.flat(Infinity).filter((part) => part !== null && part !== undefined && part !== false),
  element(tag, attributes = {}, children = []) {
    const { class: className, ...properties } = attributes;
    return {
      type: "sectionContextElement",
      data: {
        hName: tag,
        hProperties: { ...(className ? { className: className.split(" ") } : {}), ...properties },
      },
      children: sectionOutput.join(children),
    };
  },
};
const element = (tag, className, children, properties = {}) =>
  sectionOutput.element(tag, { class: className, ...properties }, children);

export function toSectionContext(section, contextDisclosureOutput, parsedProse) {
  const prose = (key) => {
    const tree = parsedProse?.[key] ?? proseTree(section.context[key], `section ${section.number}: ${key}`);
    // Fragment offsets are not document offsets. Keep precise source ranges in
    // the model, but never let incremental paragraph patching bind a generated
    // introduction paragraph to an unrelated top-level Markdown paragraph.
    const clearPosition = (node) => {
      delete node.position;
      for (const child of node.children ?? []) clearPosition(child);
    };
    clearPosition(tree);
    return tree.children;
  };
  const sourceDetail = (key) =>
    detailOutput(
      { sources: section.context.sources?.[key] },
      "context-source",
      sectionOutput,
      () => `${section.id}-context-${key}-source`,
    );
  const phase = (key, title, caption, index) => ({
    key,
    title,
    caption,
    index,
    content: prose(key),
    detail: sourceDetail(key),
  });
  const overview = prose("overview");
  const overviewDetail = sourceDetail("overview");
  return element(
    "div",
    "section-context context-host",
    [
      element(
        "div",
        "section-context-overview",
        overviewDetail.body.length
          ? [element("div", "section-context-overview-prose", overview), overviewDetail.body]
          : overview,
        overviewDetail.attributes,
      ),
      contextDisclosureOutput(
        {
          bodyId: `${section.id}-context-body`,
          label: "背景与后续",
          placement: "section",
          returnId: section.id,
          phases: [
            phase("upstream", "背景与来源", "本节涉及的前置条件、相关行为及其来源", 1),
            phase("downstream", "后续与影响", "本节所述行为的后续处理及其影响", 2),
          ],
        },
        sectionOutput,
      ),
    ],
    { id: `${section.id}-context`, "data-section-context": section.id, tabIndex: -1 },
  );
}
