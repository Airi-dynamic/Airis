import path from "node:path";
import { readFile } from "node:fs/promises";
import { writeIfChanged } from "../playground-files.mjs";
import { preparePlaygroundReview } from "../playground-review.mjs";
import { maintainAuthoring } from "../../../compiler/authoring/authoring-maintenance.mjs";

/** Ordinary source documents are exact copies of the versioned resources.
 * Their accepted source digest remains the inventory's original identity;
 * generated placement does not rewrite DSL or grant compilation admission. */
export async function prepareDslResourceSources(root, selection, signal) {
  if (selection.sources.includes("srcs/playground/dsl/review.md"))
    await preparePlaygroundReview(root, signal);
  const collections = new Set();
  for (const source of selection.sources) {
    signal.throwIfAborted();
    const document = selection.sourceDocuments?.[source];
    if (!document) throw Error("DSL 资源未声明普通编译文档：" + source);
    collections.add(path.posix.dirname(document));
    await writeIfChanged(path.join(root, document), await readFile(path.join(root, source)));
  }
  for (const directory of collections) {
    signal.throwIfAborted();
    const resource = path.join(root, "srcs/playground/dsl/collections", path.posix.basename(directory));
    await writeIfChanged(
      path.join(root, directory, "collection.yaml"),
      await readFile(path.join(resource, "collection.yaml")),
    );
  }
}

/** Inventory must observe the same post-maintenance bytes as compilation.
 * Resource aliases promise exact bytes; report a broken alias before any
 * expensive source work instead of discovering it in final composition. */
export async function maintainDslSources(root, selection, signal) {
  signal?.throwIfAborted();
  await maintainAuthoring({ root });
  for (const [source, document] of Object.entries(selection?.sourceDocuments ?? {})) {
    signal?.throwIfAborted();
    const [authored, placed] = await Promise.all([
      readFile(path.join(root, source)),
      readFile(path.join(root, document)),
    ]);
    if (!authored.equals(placed))
      throw Error(
        `DSL 来源维护后与原文不一致：${source} → ${document}。请使资源的标题及章节镜像符合对应文档身份，再重新保存；尚未开始来源编译。`,
      );
  }
}
