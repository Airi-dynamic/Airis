/** 全文索引的跨构建缓存。
 *
 * astro 每次构建都会清空 outDir（node_modules/astro/dist/core/build/static-build.js
 * 里无条件的 `emptyDir(settings.config.outDir)`，只有 vite.build.emptyOutDir === false
 * 能关掉它，而本仓库刻意不关：dist 被清空才能保证删掉的文档不会以孤儿页残留、
 * 进而被上传出去）。代价是索引阶段的内容寻址包连同 manifest 每次都被删掉重算 ——
 * 实测 changed=0 的增量构建里这一步仍要 136s（team/main 单集合 113s、105 MB），
 * 产出与上一次逐字节相同。缓存把这段重算换成一次文件复制。
 *
 * 缓存键必须覆盖索引产物的全部输入，缺一项就是静默发布陈旧索引：
 * - 每页最终 HTML 的 data-page-version（整页 sha256）。外置搜索种子与正文分片的
 *   digest 都写在页内标签上，所以旁挂载荷的变化也由它透传，不必另外入键。
 *   页面增删同样由这组 (相对路径, 摘要) 组合覆盖。
 * - 索引算法自身，取 scripts/search/build-search-index.mjs 的 import 闭包（build-site 算好
 *   后经环境变量注入）。**刻意不用 Markdown 管线指纹**：渲染器改一次，管线指纹就变，
 *   而产出的页面文本可能一字未改 —— 拿它当键会让整份索引缓存白白作废。
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { ioConcurrency, mapPool } from "../../compiler/execution/execution-access.mjs";

const ASSET_DIR = "search-assets";
/* 页面摘要写在 <html> 标签上，只在 <!DOCTYPE html> 之后 —— 读页首足够，
   而这些页单个可达 9.5 MB，整读只为取 64 个十六进制字符纯属浪费。 */
const HEAD_BYTES = 4096;
const PAGE_VERSION_RE = /<html\b[^>]*\sdata-page-version="([a-f0-9]{64})"/u;

/**
 * 各页最终 HTML 的摘要，也就是索引阶段的全部输入。
 *
 * 任一页缺摘要就返回 null（调用方据此跳过缓存）：那说明这批产物不是
 * postbuild 盖过章的完整页（便携 CLI 与测试直接调 buildCollectionIndex 就是如此），
 * 此时没有能覆盖输入的键，宁可全量重算也不能拿一个盖不住的键去命中。
 */
export async function pageVersions(files, collectionDir) {
  const pages = await mapPool(files, ioConcurrency(files.length), async (file) => {
    const handle = await open(file, "r");
    let head;
    try {
      const buffer = Buffer.allocUnsafe(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
      head = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
    const version = PAGE_VERSION_RE.exec(head)?.[1];
    if (!version) return null;
    return [path.relative(collectionDir, file).split(path.sep).join("/"), version];
  });
  /* 缺摘要就整体作废，判定放在池子跑完之后：并发下「哪一页先读到」不再固定，若在回调里
     提前返回，结论就会随调度而变。这里先收齐再判，于是同一批产物永远得到同一个结论。 */
  return pages.some((page) => page === null) ? null : pages;
}

async function copyPool(files, from, to) {
  await mapPool(files, ioConcurrency(files.length), (file) =>
    copyFile(path.join(from, file), path.join(to, file)),
  );
}

async function entryFiles(dir, indexFile) {
  const files = [indexFile];
  try {
    for (const name of await readdir(path.join(dir, ASSET_DIR))) files.push(`${ASSET_DIR}/${name}`);
  } catch {
    /* 没有包的集合（空集合、或全部内容都进了 meta）不产生 search-assets */
  }
  return files;
}

export function searchIndexCacheKey({ collection, indexFile, fingerprint, pages }) {
  const hash = createHash("sha256");
  hash.update("search-index-cache/v1").update("\0");
  for (const part of [collection, indexFile, fingerprint]) hash.update(part).update("\0");
  // 页面顺序来自目录遍历，排序后入摘要，让键只随内容变化。
  for (const [relative, version] of [...pages].sort((left, right) => left[0].localeCompare(right[0], "en"))) {
    hash.update(relative).update("\0").update(version).update("\0");
  }
  return hash.digest("hex");
}

/**
 * 指纹缺失时返回 null —— 便携 CLI 与手工直跑 build-search-index 都没有管线指纹，
 * 此时宁可照旧全量重算，也不拿一个盖不住算法变化的键去命中缓存。
 */
export function searchIndexCache({ root, fingerprint, indexFile }) {
  if (!fingerprint) return null;
  const dirFor = (collection, key) => path.join(root, collection, key);

  return {
    async restore(collection, collectionDir, pages) {
      const from = dirFor(collection, searchIndexCacheKey({ collection, indexFile, fingerprint, pages }));
      // manifest 是命中的充要标记：保存走「临时目录 + rename」，所以缓存目录要么
      // 完整、要么不存在，不会出现只有一半包的中间态。
      try {
        await stat(path.join(from, indexFile));
      } catch {
        return false;
      }
      const files = await entryFiles(from, indexFile);
      if (files.some((file) => file.startsWith(`${ASSET_DIR}/`))) {
        await mkdir(path.join(collectionDir, ASSET_DIR), { recursive: true });
      }
      await copyPool(files, from, collectionDir);
      return true;
    },

    async save(collection, collectionDir, pages) {
      const key = searchIndexCacheKey({ collection, indexFile, fingerprint, pages });
      const collectionRoot = path.join(root, collection);
      await mkdir(collectionRoot, { recursive: true });
      const staging = await mkdtemp(path.join(collectionRoot, "next-"));
      try {
        const files = await entryFiles(collectionDir, indexFile);
        if (files.some((file) => file.startsWith(`${ASSET_DIR}/`))) {
          await mkdir(path.join(staging, ASSET_DIR), { recursive: true });
        }
        await copyPool(files, collectionDir, staging);
        await rm(dirFor(collection, key), { recursive: true, force: true });
        await rename(staging, dirFor(collection, key));
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
      // 只留最新一代：每代都是一份完整的包集合（team/main 105 MB），留历史代
      // 会让 .cache 随构建次数线性膨胀，而回退到上一代索引没有使用场景。
      for (const name of await readdir(collectionRoot)) {
        if (name !== key) await rm(path.join(collectionRoot, name), { recursive: true, force: true });
      }
    },
  };
}
