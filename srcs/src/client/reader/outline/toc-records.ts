import { tocRecordPayload } from "../../../shared/reader/toc-record-payload.mjs";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import { tocVisibleText } from "../../search/results/toc";
import { TocSource, type TocIdentity, type TocRowDescriptor } from "./toc-source";
import { readerNavigation } from "./reader-navigation-data";
import type { PayloadDirectory } from "../../resources/payload-directory";
import {
  outlineSourceLocations,
  outlineSourcesFromMarkup,
  omitOutlineSources,
  presentOutlineSourceSummary,
  type TocSourceLocation,
} from "./reader-outline-sources";
import { syncOutlineDetails } from "./reader-outline-details";

/** Virtualized rows may be recreated from the original expanded markup. */
export function syncOutlineFold(toggle: Element | null, folded: boolean) {
  if (!toggle) return;
  toggle.setAttribute("aria-expanded", String(!folded));
  const label = toggle.getAttribute("aria-label");
  if (label)
    toggle.setAttribute(
      "aria-label",
      label.replace(/^(展开|折叠)章节 /u, `${folded ? "展开" : "折叠"}章节 `),
    );
}

type TocRow = {
  html: string | (() => string);
  id: string;
  depth: number;
  part: string;
  crumbText: string;
  sourceText: string;
  searchText: string;
};
/** Search and hierarchy retain text records. Each view owns its current DOM;
 * visiting a row never pins its rich markup tree for the rest of the session. */
export class TocRecord {
  hidden = false;
  leaf = false;
  folded = false;
  ancestor = false;
  ancestorFolded = false;
  omitSources = false;
  inheritedSources?: TocSourceLocation[];
  private sources?: TocSourceLocation[];
  constructor(
    readonly identity: TocIdentity,
    private inline?: TocRow,
    private source?: TocSource,
    private ordinal = 0,
  ) {}
  private async descriptor(signal: AbortSignal): Promise<TocRowDescriptor> {
    const row = await this.source!.rows.get(this.ordinal, signal);
    if (row.id !== this.id || row.depth !== this.depth || row.part !== this.part)
      throw Error("目录记录与章节清单不一致");
    return row;
  }
  async prepare(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (!this.inline) return this.source!.field(await this.descriptor(signal), "html", signal);
    return typeof this.inline.html === "function" ? this.inline.html() : this.inline.html;
  }
  async sourceLocations(signal: AbortSignal): Promise<TocSourceLocation[]> {
    return (this.sources ??= outlineSourcesFromMarkup(await this.prepare(signal)));
  }
  async text(field: "crumbText" | "sourceText" | "searchText", signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return this.inline
      ? this.inline[field]
      : this.source!.field(await this.descriptor(signal), field, signal);
  }
  get id() {
    return this.identity.id;
  }
  get depth() {
    return this.identity.depth;
  }
  get part() {
    return this.identity.part;
  }
  static async *scan(
    records: TocRecord[],
    signal: AbortSignal,
  ): AsyncGenerator<{ record: TocRecord; sourceText: string; searchText: string }> {
    const source = records[0]?.source;
    if (source) {
      for await (const entry of source.entries(signal)) {
        const record = records[entry.ordinal];
        if (record?.id !== entry.row.id) throw Error("目录搜索范围与章节清单不一致");
        yield { record, sourceText: entry.sourceText, searchText: entry.searchText };
      }
    } else
      for (const record of records)
        yield {
          record,
          sourceText: await record.text("sourceText", signal),
          searchText: await record.text("searchText", signal),
        };
  }
  apply(element: HTMLElement, active = false) {
    element.hidden = this.hidden;
    element.toggleAttribute("data-reader-leaf", this.leaf);
    element.toggleAttribute("data-section-folded", this.folded);
    element.toggleAttribute("data-section-ancestor-folded", this.ancestorFolded);
    element.classList.toggle("reader-active-ancestor", this.ancestor);
    element.querySelector(":scope > a")?.classList.toggle("active", active);
    omitOutlineSources(element, this.omitSources);
    presentOutlineSourceSummary(element, this.omitSources ? undefined : this.inheritedSources);
    syncOutlineFold(element.querySelector(".toc-section-toggle"), this.folded);
    syncOutlineDetails(element);
  }
  render(markup: string, active = false): HTMLElement {
    const template = document.createElement("template");
    template.innerHTML = markup;
    const element = template.content.firstElementChild as HTMLElement;
    this.apply(element, active);
    return element;
  }
  static fromLocal(identity: TocIdentity, title: string, element: () => HTMLElement) {
    return new TocRecord(identity, {
      ...identity,
      html: () => element().outerHTML,
      crumbText: title,
      sourceText: title,
      searchText: title,
    });
  }
  static fromElement(element: HTMLElement) {
    const anchor = element.querySelector(":scope > a");
    const row: TocRow = {
      html: element.outerHTML,
      id: element.dataset.sectionId ?? "",
      depth: Number(element.dataset.depth) || 1,
      part: element.dataset.readingPart ?? "",
      crumbText: anchor?.getAttribute("data-crumb-text") ?? anchor?.textContent ?? "",
      sourceText:
        element.dataset.tocSearchText ?? anchor?.getAttribute("aria-label") ?? anchor?.textContent ?? "",
      searchText: tocVisibleText(anchor, element, true),
    };
    const record = new TocRecord(row, row);
    record.sources = outlineSourceLocations(element);
    return record;
  }
}
const pending = new WeakMap<HTMLElement, TocRecord[]>();
const preparing = new WeakMap<HTMLElement, object>();
const pendingFocus = new WeakMap<HTMLElement, string>();
export function takeTocFocus(nav: HTMLElement): string | undefined {
  const id = pendingFocus.get(nav);
  pendingFocus.delete(nav);
  return id;
}
export function adoptTocRecords(from: HTMLElement, to: HTMLElement, focusedHref?: string | null): void {
  const records = pending.get(from);
  if (records) {
    pending.delete(from);
    pending.set(to, records);
  }
  if (focusedHref?.startsWith("#")) pendingFocus.set(to, decodeURIComponent(focusedHref.slice(1)));
  to.replaceChildren(...from.childNodes);
}
/** New sidecars carry immutable roots; rich markup and text stay in range
 * pages. Legacy HTML is projected once and its detached DOM is released. */
export async function stageTocMarkup(
  nav: HTMLElement,
  markup: string,
  context: {
    sections?: TocIdentity[];
    base?: string;
    directory?: PayloadDirectory | null;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  context.signal?.throwIfAborted();
  const generation = {};
  preparing.set(nav, generation);
  const payload = tocRecordPayload(markup),
    template = document.createElement("template");
  template.innerHTML = payload ? payload.prefix + payload.suffix : markup;
  const list = template.content.firstElementChild;
  if (!(list instanceof HTMLUListElement)) throw Error("目录载荷格式无效");
  const records: TocRecord[] = [];
  if (payload?.version === 4) {
    const source = new TocSource(
        payload,
        context.base ?? nav.dataset.compilerBase ?? document.baseURI,
        context.directory,
      ),
      sections = context.sections ?? readerNavigation().sections;
    if (sections.length !== payload.rows.count) throw Error("目录范围与章节清单不一致");
    for (const [ordinal, section] of sections.entries())
      records.push(new TocRecord(section, undefined, source, ordinal));
  } else if (payload?.version === 3) {
    for (const row of payload.rows) records.push(new TocRecord(row, row));
  } else if (payload) {
    let started = performance.now();
    for (const row of payload.rows) {
      const fragment = document.createElement("template");
      fragment.innerHTML = row;
      records.push(TocRecord.fromElement(fragment.content.firstElementChild as HTMLElement));
      if (performance.now() - started >= 4) {
        await yieldReaderTask();
        context.signal?.throwIfAborted();
        if (preparing.get(nav) !== generation) return;
        started = performance.now();
      }
    }
  } else
    records.push(
      ...[...list.querySelectorAll<HTMLElement>(".nav-item[data-depth]")].map(TocRecord.fromElement),
    );
  if (preparing.get(nav) !== generation) return;
  preparing.delete(nav);
  pending.set(nav, records);
  nav.replaceChildren(list.cloneNode(false));
}
export function takeTocRecords(nav: HTMLElement): TocRecord[] {
  const records = pending.get(nav);
  pending.delete(nav);
  return (
    records ?? [...nav.querySelectorAll<HTMLElement>(".nav-item[data-depth]")].map(TocRecord.fromElement)
  );
}
