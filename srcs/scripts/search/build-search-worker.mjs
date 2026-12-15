/** 单页搜索解析：供 build-search-index 主线程（串行回退）与 worker 线程共用。
 *
 * 只回传后续合并所需的字段；projectSearch 产出的 refs 是 parse5 AST 节点（带
 * parentNode/childNodes 循环引用），结构化克隆会失败，因此必须在发回前剥离。
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parse } from "parse5";
import { parentPort, workerData } from "node:worker_threads";
import {
  projectSearch,
  SEARCH_PROJECTION_VERSION,
  hasSearchMetadata,
} from "../../src/shared/search/search-projection.mjs";
import { readPageSearch, htmlSearchAdapter } from "./search-html-adapter.mjs";
import { searchMetadata } from "./search-metadata.mjs";

const attr = htmlSearchAdapter.attr;
function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.childNodes ?? []) {
    const result = find(child, predicate);
    if (result) return result;
  }
  return null;
}

export function processSearchFile(file, collectionDir) {
  const html = readFileSync(file, "utf8");
  /* 种子已被搬进旁挂载荷（externalizeSearchSeed），按页面自身目录解析相对路径。
     没有这个回调 readPageSearch 会直接报错 —— 那是刻意的：静默拿到空种子会让
     全站索引缺掉整页而构建照样通过。 */
  const snapshot = readPageSearch(html, (seed) => readFileSync(path.join(path.dirname(file), seed)));
  const relative = path
    .relative(collectionDir, file)
    .split(path.sep)
    .join("/")
    .replace(/\.html$/u, "");
  return projectSearchPage(html, relative, snapshot);
}

/** Structured postbuild projection; no re-reading or decompressing its seed. */
import { projectStructuredSearchPage } from "../../compiler/search/projection/page-search-record.mjs";

export function projectSearchPage(html, relative, snapshot, { compact = false } = {}) {
  const includeInSite = !/<html\b[^>]*data-search-include-in-site="false"/u.test(html);
  // Unknown projection versions cannot claim complete facet metadata.
  const metadataOk = !snapshot || hasSearchMetadata(snapshot.projection);
  const article = snapshot
    ? null
    : find(parse(html), (node) => (attr(node, "class") ?? "").split(/\s+/).includes("content"));
  if (!snapshot && !article) return { includeInSite, metadataOk, blocks: [] };
  const h1 = article && find(article, (node) => node.tagName === "h1");
  const title = /<title>([^<]*)<\/title>/u.exec(html)?.[1];
  const n = /^(\d{2})-/u.exec(path.posix.basename(relative))?.[1] ?? null;
  const t = h1
    ? htmlSearchAdapter.heading(h1)
    : title
      ? htmlSearchAdapter.heading(parse(`<span>${title}</span>`))
      : relative;
  const pageVersion = /<html\b[^>]*data-page-version="([a-f0-9]{64})"/u.exec(html)?.[1];
  // The compiler template receives the freshly generated seed. Its section
  // table is already the exact first-use table that packSearchProjection would
  // recreate after expanding every block; keep it compact from the start.
  if (compact && snapshot?.projection === SEARCH_PROJECTION_VERSION && pageVersion)
    return projectStructuredSearchPage(snapshot, { relative, title: t, version: pageVersion, includeInSite });
  const blocks = snapshot
    ? snapshot.b.map(({ o, a, s, ...rest }) => ({ ...rest, ...snapshot.sections[s] }))
    : [...projectSearch(article, htmlSearchAdapter)]
        .filter(Boolean)
        .map((block) => ({ ...block, ...searchMetadata(block.refs.find(Boolean), attr) }));
  if (!blocks.length) return { includeInSite, metadataOk, blocks: [] };
  const version =
    pageVersion ??
    createHash("sha256")
      .update(JSON.stringify(blocks.map((block) => [block.id, block.txt])))
      .digest("hex");
  return {
    relative,
    n,
    t,
    version,
    includeInSite,
    metadataOk,
    blocks: blocks.map((block) => ({
      slug: block.slug,
      d: block.d,
      crumb: block.crumb,
      ...(block.title !== undefined ? { title: block.title } : {}),
      txt: block.txt,
      id: block.id,
      folded: Boolean(block.folded),
      kind: block.kind,
      source: block.source ?? null,
      ...(block.role ? { role: block.role } : {}),
    })),
  };
}

// 判据必须是「我拿到了搜索工作」，不能是「我是某个 worker 线程」。独立 CLI 把整个仓打成
// 一个 bundle，而高亮并行池的 worker 正是 import 这个 bundle 来引导自己的 —— 于是本文件的
// 顶层代码也会在它那边执行。原先写 `if (parentPort)` 等于断言「任何 worker 都是搜索 worker」，
// 在池子出现后立刻变成 workerData.files 读 undefined。绑住自己的 workerData 约定才不会再错。
if (parentPort && workerData?.files) {
  parentPort.postMessage(workerData.files.map((file) => processSearchFile(file, workerData.collectionDir)));
}
