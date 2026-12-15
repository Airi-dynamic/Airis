/** Shared SSR directory: navigation and progressively disclosed evidence are separate. */
import type { TocEntry } from "./types";
import OutlineNav, { OutlineLink } from "./OutlineNav";
import { symbolBreakGroups, symbolBreakParts } from "../shared/navigation/symbol-breaks.mjs";
const symbolText = (value: string) =>
  symbolBreakGroups(value).flatMap((group: string, index: number) => {
    const segment = (
      <span className="symbol-group" key={index}>
        {symbolBreakParts(group).flatMap((part: string, at: number) => {
          const unit = (
            <span className="symbol-part" key={at}>
              {part}
            </span>
          );
          return at ? [<wbr key={`break-${at}`} />, unit] : [unit];
        })}
      </span>
    );
    return index ? [<wbr key={`group-${index}`} />, segment] : [segment];
  });
import { annotatedTextHast, dslInlineText, renderDslInline } from "../../plugins/dsl/syntax/dsl-inline.mjs";
import { tokenizeSemanticCode } from "../shared/dsl/semantic-code.mjs";
import { toHtml } from "hast-util-to-html";
import type { ElementContent } from "hast";
import { createReaderNavigation, numberReaderOutline } from "../shared/navigation/reader-navigation.mjs";
import { outlineRowProps } from "../shared/reader/outline-row.mjs";
import {
  sectionSourceLocations,
  summarizeSourceLocations,
} from "../shared/source/source-location-summary.mjs";

/** Use section-title classification without changing label formatting or code tooltips. */
function topicHtml(value: string) {
  const highlight = (node: ElementContent): ElementContent[] => {
    if (node.type === "text")
      return tokenizeSemanticCode(node.value).map((token: { kind: string; value: string }): ElementContent =>
        token.kind === "plain"
          ? { type: "text", value: token.value }
          : {
              type: "element",
              tagName: "span",
              properties: { className: ["code-sem", `code-sem-${token.kind}`] },
              children: [{ type: "text", value: token.value }],
            },
      );
    if (node.type === "element" && node.tagName !== "code") node.children = node.children.flatMap(highlight);
    return [node];
  };
  return {
    __html: toHtml({
      type: "root",
      children: annotatedTextHast(value, { links: false, role: "label" }).flatMap(highlight),
    }),
  };
}
export function TocRow({
  entry: t,
  section,
}: {
  entry: TocEntry;
  section?: { part: string; parent: string | null };
}) {
  const structured = !!(t.number && t.topic);
  const frame = outlineRowProps(t.slug, t.depth, section);
  const headingStyle = { color: `var(--heading-h${Math.min(Math.max(t.depth, 1), 6)})` };
  const id = `toc-details-${t.slug}`;
  const secondary = (t.secondarySymbols ?? t.symbols ?? []).filter((s) => s !== t.primarySymbol);
  const locations = t.depth > 1 ? sectionSourceLocations(t.files, t.locations) : [];
  const sources = summarizeSourceLocations(locations);
  const files = sources.map(({ file }) => file);
  const lines = [...new Set(sources.flatMap(({ lines }) => lines))];
  const sourceRows = sources.map(({ file, lines }) => (
    <span key={file} className="toc-source-location">
      <code className="toc-section-file" title={file}>
        {file}
      </code>
      {lines.length > 0 && (
        <span className="toc-source-ranges" aria-label="行号范围">
          {lines.map((line) => (
            <code key={line} className="toc-section-line">
              {line}
            </code>
          ))}
        </span>
      )}
    </span>
  ));
  const inline = (value: string) => ({
    __html: renderDslInline(value, { links: false, role: "label" }),
  });
  return (
    <li
      key={t.slug}
      {...frame.item}
      data-toc-search-text={[
        t.number,
        dslInlineText(t.topic ?? t.text ?? ""),
        dslInlineText(t.summary ?? ""),
        t.primarySymbol,
        ...secondary,
        ...files,
        ...lines,
      ]
        .filter(Boolean)
        .join(" ")}
      data-toc-files={JSON.stringify(files)}
      data-toc-lines={JSON.stringify(lines)}
      data-toc-locations={JSON.stringify(locations)}
    >
      {
        <button
          {...frame.fold}
          data-section-toggle={t.slug}
          aria-expanded="true"
          aria-controls={`${t.slug}-body`}
          aria-label={`折叠章节 ${t.number ?? dslInlineText(t.topic ?? t.text ?? t.slug)}`}
        >
          <i aria-hidden="true" />
        </button>
      }
      {structured ? (
        <>
          <OutlineLink
            {...frame.link}
            number={t.number}
            topic={{ dangerouslySetInnerHTML: topicHtml(t.topic!) }}
            headingStyle={headingStyle}
            aria-keyshortcuts={
              t.summary || t.primarySymbol || secondary.length || sources.length ? "Alt+Enter" : undefined
            }
            aria-label={`${t.number} · ${dslInlineText(t.topic!)}`}
            data-crumb-text={`${t.number} · ${dslInlineText(t.topic!)}`}
          >
            {t.summary && (
              <span
                className="toc-section-summary toc-row-summary"
                dangerouslySetInnerHTML={inline(t.summary)}
              />
            )}
            {t.primarySymbol && (
              <span className="toc-section-symbols" data-symbol-role="primary" aria-label="主要符号">
                <code className="toc-section-symbol" title={t.primarySymbol}>
                  {symbolText(t.primarySymbol)}
                </code>
              </span>
            )}
            {secondary.length > 0 && (
              <span
                className="toc-section-symbols toc-row-secondary"
                data-symbol-role="secondary"
                aria-label="次要符号"
              >
                {secondary.map((symbol) => (
                  <code key={symbol} className="toc-section-symbol" title={symbol}>
                    {symbolText(symbol)}
                  </code>
                ))}
              </span>
            )}
            {sourceRows.length > 0 && (
              <span
                className="toc-source-locations toc-row-files"
                aria-label="源码文件"
                data-search-ignore=""
              >
                {sourceRows}
              </span>
            )}
            <span className="toc-symbol-match" data-search-ignore="" hidden />
          </OutlineLink>
          <div id={id} className="toc-details" hidden>
            <span className="toc-detail-number">
              {t.number} · {dslInlineText(t.topic!)}
            </span>
            {t.summary && (
              <span className="toc-section-summary" dangerouslySetInnerHTML={inline(t.summary)} />
            )}
            {t.primarySymbol && (
              <span
                className="toc-section-symbols reader-info-primary"
                data-symbol-role="primary"
                data-search-ignore=""
                aria-label="主要符号"
              >
                <code className="toc-section-symbol" title={t.primarySymbol}>
                  {symbolText(t.primarySymbol)}
                </code>
              </span>
            )}
            {secondary.length > 0 && (
              <span className="toc-section-symbols" data-symbol-role="secondary" aria-label="次要符号">
                {secondary.map((symbol) => (
                  <code key={symbol} className="toc-section-symbol" title={symbol}>
                    {symbolText(symbol)}
                  </code>
                ))}
              </span>
            )}
            {sourceRows.length > 0 && (
              <span className="toc-source-locations" aria-label="源码文件">
                {sourceRows}
              </span>
            )}
          </div>
        </>
      ) : (
        <OutlineLink
          {...frame.link}
          number={t.number}
          topic={{ dangerouslySetInnerHTML: topicHtml(t.text ?? "") }}
          headingStyle={headingStyle}
          data-crumb-text={
            t.number && t.number !== t.text ? `${t.number} · ${dslInlineText(t.text)}` : dslInlineText(t.text)
          }
        />
      )}
    </li>
  );
}
export function TocOutline({
  items,
  navigation = createReaderNavigation(items, {}),
  resident = false,
}: {
  items: TocEntry[];
  navigation?: ReturnType<typeof createReaderNavigation>;
  resident?: boolean;
}) {
  const sections = new Map<string, { id: string; part: string; parent: string | null }>(
    navigation.sections.map((row: { id: string; part: string; parent: string | null }) => [row.id, row]),
  );
  return (
    <OutlineNav
      aria-label="正文目录"
      data-reader-outline={resident ? undefined : ""}
      data-resident-outline={resident ? "" : undefined}
      data-reader-surface="outline"
    >
      <ul>
        {items.map((t) => (
          <TocRow key={t.slug} entry={t} section={sections.get(t.slug)} />
        ))}
      </ul>
    </OutlineNav>
  );
}

export default function TocNav({
  tocItems,
  sources = {},
  logicalOutline,
}: {
  tocItems: TocEntry[];
  sources?: object;
  logicalOutline?: object;
}) {
  tocItems = numberReaderOutline(tocItems);
  const navigation = createReaderNavigation(tocItems, sources);
  return (
    <>
      <TocOutline items={tocItems} navigation={navigation} />
      {logicalOutline && (
        <script
          id="airi-logical-outline"
          type="application/json"
          data-search-ignore=""
          dangerouslySetInnerHTML={{ __html: JSON.stringify(logicalOutline).replaceAll("<", "\\u003c") }}
        />
      )}
      <script
        id="reader-navigation"
        type="application/json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(navigation).replace(/</g, "\\u003c") }}
      />
    </>
  );
}
