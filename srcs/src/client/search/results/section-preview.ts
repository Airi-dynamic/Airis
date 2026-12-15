import { readerSectionPreview } from "../../reader/reader-sidebar";
import { cloneOutlinePreview } from "../../reader/reader-preview";
import { readShardContent } from "../../reading/windows/shard-content";
import { readInlineContent } from "../../reading/windows/inline-content";
import { tocRecordPayload } from "../../../shared/reader/toc-record-payload.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { payloadDirectoryFromMarker } from "../../resources/payload-directory";
import { tocPayloadSource } from "../../reader/outline/toc-payload";
import { TocSource } from "../../reader/outline/toc-source";
import { SharedReads } from "../../resources/shared-read";

type Outline = { source?: TocSource; rows?: Map<string, string>; markup?: string; bytes: number };
const documents = new Map<string, Outline>();
const preparing = new SharedReads<Outline>();
let retained = 0,
  generation = 0;
const attribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** A destination preview reads the shell only through its outline. The
 * destination's own payload directory resolves its immutable range pages. */
async function loadOutline(url: URL, lifetime: AbortSignal): Promise<Outline> {
  const signal = AbortSignal.any([
    lifetime,
    AbortSignal.timeout(PUBLIC_CONFIG.reader.search.requestTimeoutMs),
  ]);
  const response = await fetch(url, { signal });
  if (!response.ok || new URL(response.url).origin !== url.origin) throw Error("目录资源不可用");
  const reader = response.body?.getReader();
  let html = "";
  if (reader) {
    const decode = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        html += decode.decode(value, { stream: true });
        const start = html.indexOf('id="pane-left"');
        if (start >= 0 && html.indexOf("</aside>", start) >= 0) break;
      }
    } finally {
      await reader.cancel();
    }
  } else html = await response.text();
  const start = html.indexOf('id="pane-left"'),
    end = html.indexOf("</aside>", start);
  if (start < 0 || end < 0) throw Error("目录资源不可用");
  const template = document.createElement("template");
  template.innerHTML = html.slice(0, end + "</aside>".length);
  const nav = template.content.querySelector<HTMLElement>("nav[data-reader-outline],#pane-left nav");
  if (!nav) throw Error("目录资源不可用");
  const base = nav.dataset.compilerBase ?? response.url;
  const directory = payloadDirectoryFromMarker(
    template.content.querySelector<HTMLElement>("#airi-payload-directory"),
    response.url,
  );
  let markup: string;
  if (nav.dataset.shardFile && nav.dataset.shardDigest) {
    const source = tocPayloadSource(nav, response.url);
    markup = await readShardContent(source.url, source.digest, signal, source.physical ? null : directory);
  } else {
    const inline = nav.nextElementSibling;
    markup = inline?.matches("[data-window-content],[data-toc-content]")
      ? await readInlineContent(inline, signal)
      : nav.innerHTML;
  }
  const payload = tocRecordPayload(markup);
  if (payload?.version === 4)
    return { source: new TocSource(payload, base, directory), bytes: markup.length * 2 };
  if (!payload) return { markup, bytes: markup.length * 2 };
  return {
    rows: new Map(
      payload.rows.flatMap((row: string | { html: string; id: string }) => {
        if (typeof row !== "string") return [[attribute(row.id), row.html]];
        const id = /\bdata-section-id="([^"]*)"/.exec(row)?.[1];
        return id === undefined ? [] : [[id, row]];
      }),
    ),
    bytes: markup.length * 2,
  };
}

const clear = () => {
  generation++;
  documents.clear();
  retained = 0;
};
addEventListener("compiler:patch-committed", clear);
addEventListener("pagehide", clear);

export async function searchSectionPreview(
  id: string,
  page?: string,
  signal = new AbortController().signal,
): Promise<HTMLElement | null> {
  signal.throwIfAborted();
  const url = new URL(page ?? location.href, location.href);
  url.search = url.hash = "";
  if (url.origin !== location.origin || !id) return null;
  if (url.pathname === location.pathname) return readerSectionPreview(id, signal);
  let outline = documents.get(url.href);
  if (!outline) {
    const epoch = generation;
    outline = await preparing.read(JSON.stringify([url.href, epoch]), signal, async (shared) => {
      const value = await loadOutline(url, shared);
      shared.throwIfAborted();
      if (epoch === generation && value.bytes <= 2 * 1024 ** 2) {
        documents.set(url.href, value);
        retained += value.bytes;
        while (retained > 2 * 1024 ** 2 || documents.size > 12) {
          const oldest = documents.keys().next().value!;
          retained -= documents.get(oldest)!.bytes;
          documents.delete(oldest);
        }
      }
      return value;
    });
  } else {
    documents.delete(url.href);
    documents.set(url.href, outline);
  }
  const template = document.createElement("template");
  if (outline.source) {
    const row = await outline.source.find(id, signal);
    if (!row) return null;
    const markup = await outline.source.field(row, "html", signal);
    signal.throwIfAborted();
    template.innerHTML = markup;
  } else template.innerHTML = outline.rows ? (outline.rows.get(attribute(id)) ?? "") : outline.markup!;
  signal.throwIfAborted();
  return cloneOutlinePreview(
    template.content.querySelector<HTMLElement>(`.nav-item[data-section-id="${CSS.escape(id)}"]`),
  );
}
