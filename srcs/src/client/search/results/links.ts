import type { SearchHit, SearchOptions } from "../engine/types";
export function buildGlobalResultUrl(
  indexUrl: URL,
  documentPath: string,
  slug: string,
  query: string,
  options?: SearchOptions,
  hit?: SearchHit,
): string {
  const target = new URL(`${documentPath}.html`, indexUrl);
  if (!["http:", "https:", "file:"].includes(target.protocol) || target.origin !== indexUrl.origin)
    throw new Error("文档地址无效");
  target.searchParams.set("find", query);
  target.searchParams.set("folded", options ? (options.includeFolded ? "1" : "0") : "1");
  if (options?.caseSensitive) target.searchParams.set("case", "1");
  if (options?.wholeWord) target.searchParams.set("word", "1");
  if (options?.approximate) target.searchParams.set("near", "1");
  if (hit?.segment?.id) {
    target.searchParams.set("segment", hit.segment.id);
    target.searchParams.set("at", String(hit.ranges[0][0]));
    target.searchParams.set("until", String(hit.ranges[0][1]));
    target.searchParams.set("match", hit.segment.txt.slice(...hit.ranges[0]));
    if (hit.doc?.version) target.searchParams.set("revision", hit.doc.version);
  }
  target.hash = slug;
  return target.href;
}
export function buildLocalDirectoryIndexUrl(
  pageUrl: URL,
  directoryName: string,
  indexFile: string,
): URL | null {
  if (pageUrl.protocol !== "file:" || !directoryName || !indexFile) return null;
  const segments = pageUrl.pathname.split("/");
  let found = -1;
  for (let i = 0; i < segments.length - 1; i++) {
    let name = segments[i];
    try {
      name = decodeURIComponent(name);
    } catch {
      /* raw */
    }
    if (name === directoryName) found = i;
  }
  if (found < 0) return null;
  const url = new URL(pageUrl.href);
  url.search = "";
  url.hash = "";
  url.pathname = `${segments.slice(0, found + 1).join("/")}/${encodeURIComponent(indexFile)}`;
  return url;
}
export function findLocalDirectoryIndexFile<T extends { name: string; webkitRelativePath?: string }>(
  files: Iterable<T>,
  indexFile: string,
): { file: T; directoryName: string } | null {
  for (const file of files) {
    const segments = (file.webkitRelativePath || file.name).split("/").filter(Boolean);
    if (segments.length === 2 && segments[1] === indexFile) return { file, directoryName: segments[0] };
  }
  return null;
}
