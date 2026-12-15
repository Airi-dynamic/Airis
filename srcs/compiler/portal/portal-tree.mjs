/** 门户终端 `tree` 的载荷：集合 → 文档 → 章节。
 *
 * 为什么不塞进 portal manifest：整站章节有上万条（实测 13221 个节点，压缩前约
 * 644KB JSON），内联进 index.html 会让入口页从 79KB 涨到约 700KB，而这些数据只有
 * 真的敲了 `tree` 才用得上。这里产出一份独立的门户可选资源，由
 * portal-optional-runtime 在首次用到时按需取回。
 *
 * 打包方式与 client-artifacts 里 info/wargames 两个 kind 逐字同构：gzip + base64
 * 塞进一个经典 <script> 赋值到 window.__airiPortalOptional —— 门户要在 file:// 下
 * 可用，fetch 读不了本地 JSON，只能用这种能直接注入的写法。
 */
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { keyOf } from "../storage/content-identity.mjs";
import { documentOutline } from "../../render/reader/document-outline.mjs";
import { loadCollectionConfig } from "../../scripts/config-runtime.mjs";
import { catalogDocuments } from "../../scripts/page/document-catalog.mjs";
import { PORTAL_TREE_VERSION, treeSlug } from "../../src/shared/terminal/portal-tree.mjs";

/** 门户文档的来源路径：`<srcRoot>/<collection>/*.md`。预检要比结构键、出树要拿
 *  大纲、渲染要按同样的顺序摆目录，三处必须对同一批文件说话，所以只在这里推一次。 */
export function portalSources(sourceRoot, collection, { audience = "local" } = {}) {
  const directory = path.join(sourceRoot, collection);
  return catalogDocuments(directory, loadCollectionConfig(directory), { audience }).map(({ name }) => ({
    id: name.slice(0, -3),
    path: path.join(directory, name),
  }));
}

/**
 * 逐篇读大纲，同一篇只读一次，并给出整份集合的结构指纹。
 *
 * 指纹用来判断门户要不要重渲染：树的标签就是章节结构，标题没动而结构动了同样得
 * 重渲染，否则树上会留着旧标签而正文已经是新的。门户重渲染本来就是整份的，逐
 * 文档记哈希换不来更细的动作，只会把状态撑大一圈。
 */
export function createPortalOutlines(
  sourceRoot,
  readText,
  { session, hash, algorithmKey, audience = "local" } = {},
) {
  const cache = new Map();
  const pending = new Map();
  const counters = { portalOutlinesBuilt: 0, portalOutlinesReused: 0 };
  const load = (document, slug) => {
    if (!pending.has(slug)) {
      const task = (async () => {
        let built = false;
        const build = async () => {
          built = true;
          return documentOutline(await readText(document.path));
        };
        const value =
          session && hash && algorithmKey
            ? (
                await session.node(
                  "portal-document-outline",
                  1,
                  { hash: await hash(document.path) },
                  [algorithmKey],
                  build,
                  {
                    verify: (rows) =>
                      Array.isArray(rows) &&
                      rows.every(
                        (row) =>
                          Number.isInteger(row.depth) &&
                          row.depth >= 1 &&
                          row.depth <= 6 &&
                          typeof row.label === "string" &&
                          Number.isInteger(row.line) &&
                          row.line > 0,
                      ),
                  },
                )
              ).value
            : await build();
        counters[built ? "portalOutlinesBuilt" : "portalOutlinesReused"]++;
        cache.set(slug, value);
        return value;
      })();
      pending.set(slug, task);
      task.catch(() => pending.delete(slug));
    }
    return pending.get(slug);
  };
  const outlinesFor = async (collection) =>
    Promise.all(
      portalSources(sourceRoot, collection, { audience }).map(async (document) => {
        const slug = treeSlug(collection, document.id);
        return cache.has(slug) ? cache.get(slug) : load(document, slug);
      }),
    );
  return {
    counters,
    outlinesFor,
    keyFor: async (collection) => keyOf("portal-outline/v1", await outlinesFor(collection)),
    outlineFor: (collection, id) => cache.get(treeSlug(collection, id)),
    /* 出树前把整份集合都读一遍：投影缺了大纲是构建期的漏配，不该等到渲染才发现。 */
    async prepare(systems, { retainedCollections = new Set(), retainedProjection } = {}) {
      for (const system of systems) {
        if (!retainedCollections.has(system.collection)) {
          await outlinesFor(system.collection);
          continue;
        }
        // Partial builds retain both the published document list and its outline.
        // Reading an unselected checkout would mix two different generations.
        for (const document of system.documents) {
          const slug = treeSlug(system.collection, document.id);
          const outline = retainedProjection?.docs?.[slug];
          if (!Array.isArray(outline)) throw Error(`已提交门户树缺少文档大纲: ${slug}`);
          cache.set(
            slug,
            outline.map(([depth, label]) => ({ depth, label })),
          );
        }
      }
    },
  };
}

/**
 * `outlineFor(collection, id)` 返回该文档的大纲（render/reader/document-outline.mjs 的
 * 输出）。用回调而不是「一张按某种键排好的表」，是为了让键格式只由本模块说一次：
 * 调用方不需要知道载荷里文档叫什么，那是这里和客户端之间的事。
 */
export function portalTreeProjection(systems, outlineFor) {
  const docs = {};
  for (const system of systems) {
    for (const document of system.documents) {
      const slug = treeSlug(system.collection, document.id);
      const outline = outlineFor(system.collection, document.id);
      /* 少了哪一篇的大纲就是构建期的漏配，不能退化成「这篇没有章节」——那样门户
         会安静地显示一棵残缺的树，而读者没有任何线索去怀疑它。 */
      if (!outline) throw new Error(`门户树缺少文档大纲: ${slug}`);
      /* 章节写成 [depth, label] 二元组：一篇文档上千个节点，字段名重复一千多次
         比数据本身还大。 */
      docs[slug] = outline.map((node) => [node.depth, node.label]);
    }
  }
  return { v: PORTAL_TREE_VERSION, docs };
}

export function portalTreeAsset(projection) {
  const packed = gzipSync(Buffer.from(JSON.stringify(projection)), { level: 6, mtime: 0 }).toString("base64");
  return `window.__airiPortalOptional??=Object.create(null);window.__airiPortalOptional.tree={abi:1,source:${JSON.stringify(packed)}};`;
}

/** Recover the previous portal projection without executing its JavaScript.
 * `read` must return digest-verified content-store bytes. Both the page and the
 * optional asset must belong to the same committed output receipt. */
export async function readCommittedPortalTree({ outputs, output, read }) {
  const page = outputs?.[output] && (await read(outputs[output]));
  if (!page) throw Error("已提交门户页面缺失或损坏；不能重建未选集合的大纲");
  const optional = /<script\s+type="application\/json"\s+id="portal-optional-assets">([^<]*)<\/script>/u.exec(
    page.toString("utf8"),
  );
  let asset;
  try {
    asset = JSON.parse(optional?.[1]).tree;
  } catch {
    throw Error("已提交门户树资源声明无效");
  }
  if (!/^_assets\/[a-f0-9]{64}\.js$/u.test(asset ?? "") || !outputs[asset])
    throw Error("已提交门户树资源未绑定到产物收据");
  const bytes = await read(outputs[asset]);
  if (!bytes) throw Error("已提交门户树资源缺失或损坏");
  const packed =
    /^window\.__airiPortalOptional\?\?=Object\.create\(null\);window\.__airiPortalOptional\.tree=\{abi:1,source:("[A-Za-z0-9+/=]+")\};$/u.exec(
      bytes.toString("utf8"),
    );
  let projection;
  try {
    if (!packed) throw Error("invalid asset");
    projection = JSON.parse(gunzipSync(Buffer.from(JSON.parse(packed[1]), "base64")).toString("utf8"));
  } catch {
    throw Error("已提交门户树载荷无法解析");
  }
  if (
    projection?.v !== PORTAL_TREE_VERSION ||
    !projection.docs ||
    Array.isArray(projection.docs) ||
    typeof projection.docs !== "object"
  )
    throw Error("已提交门户树版本或文档映射无效");
  for (const [slug, nodes] of Object.entries(projection.docs)) {
    if (
      !Array.isArray(nodes) ||
      nodes.some(
        (node) =>
          !Array.isArray(node) ||
          node.length !== 2 ||
          !Number.isInteger(node[0]) ||
          node[0] < 1 ||
          node[0] > 6 ||
          typeof node[1] !== "string",
      )
    )
      throw Error(`已提交门户树节点形状无效: ${slug}`);
  }
  return projection;
}
