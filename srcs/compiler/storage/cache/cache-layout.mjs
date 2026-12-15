import { lstat, mkdir, readlink, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectSettings as projectConfig } from "../../../scripts/config/project-settings.mjs";

/**
 * cache-layout.mjs —— 构建缓存相对路径的唯一来源。
 *
 * 缓存刻意留在 srcs/ 之外：prettier/eslint 一类按目录遍历的工具会在 srcs/ 里扫到它，
 * 检查一遍要走上百万个文件。相对路径本身仍以 project.yaml 的 site.buildCacheDir 为准
 * （见项目根注释里的定容说明），这里只导出「相对根」：审计脚本、单测夹具都在自建根下
 * 复用同一段相对路径，所以由调用方给出自己的根，而不是固定拼上仓库根。
 */
export const BUILD_CACHE_DIR = projectConfig.site.buildCacheDir;

/** 本模块所在目录的上一级，也就是 srcs/ —— 我们自己的 node_modules 就在那儿。 */
const siteDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** 拼出构建缓存下的路径：cachePath(root, "symbols", "tools")。 */
export function cachePath(root, ...parts) {
  return path.join(root, BUILD_CACHE_DIR, ...parts);
}

/**
 * 让缓存里生成的模块能解析到 srcs/node_modules。
 *
 * 编译器把渲染器 bundle 写进缓存目录（`renderer-*.mjs`），而 esbuild 用
 * `packages: "external"` 刻意保留了 `react/jsx-runtime`、`react-dom/server`、`parse5`、
 * `diff` 这些裸导入，靠 Node 从文件位置向上找 node_modules 解析。缓存原先住在 srcs/ 之内，
 * 向上走一层就撞见 srcs/node_modules；挪到仓库根之后这条链断了，于是要有一条指回去的链接。
 * 这里用符号链接而不是把依赖内联进 bundle：内联等于让渲染器自带第二份 react，那是改渲染
 * 行为；链接只是把 Node 本来就会做的那步补上。prettier 实测不跟随符号链接，所以它也不会
 * 把 make format 拖回「遍历缓存」的老路。
 *
 * 幂等，可重复调用；srcs/node_modules 还不存在时（尚未 make build ACTION=install）什么也不做，让缺失的
 * 依赖照常报出它自己的错。
 */
export async function ensureCacheNodeModules(root) {
  const link = cachePath(root, "node_modules");
  const target = path.relative(path.dirname(link), path.join(siteDirectory, "node_modules"));
  if (!(await lstat(path.join(siteDirectory, "node_modules")).catch(() => null))) return null;
  const existing = await readlink(link).catch(() => null);
  if (existing === target) return link;
  if (existing !== null) return link; // 已是指向别处的链接：不替调用方决定该指向谁
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(target, link, "dir").catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  return link;
}
