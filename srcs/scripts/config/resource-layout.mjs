/** Authored resource declarations share one root. Runtime locations and frozen
 * source evidence have different lifetimes and are never declaration aliases. */
import fs from "node:fs";
import path from "node:path";

export const RESOURCE_ROOT = "config/resources";
export const RESOURCE_DIRECTORIES = Object.freeze({
  sources: RESOURCE_ROOT + "/sources",
  dependencies: RESOURCE_ROOT + "/dependencies",
  indexes: RESOURCE_ROOT + "/indexes",
});
export const RESOURCE_RUNTIME = RESOURCE_ROOT + "/runtime.local.json";

/** 框架自带检查夹具的来源声明随框架发布，与站点声明同属一个命名空间。 */
export const FRAMEWORK_RESOURCE_DIRECTORIES = Object.freeze({
  sources: "srcs/playground/resources/sources",
});

export function resourceDirectory(root, kind) {
  if (!Object.hasOwn(RESOURCE_DIRECTORIES, kind)) throw Error("unknown resource kind: " + kind);
  return path.join(root, RESOURCE_DIRECTORIES[kind]);
}

/** 站点目录在前；框架目录只有该类资源存在框架声明时才出现。 */
export function resourceDirectories(root, kind) {
  const directories = [resourceDirectory(root, kind)];
  if (Object.hasOwn(FRAMEWORK_RESOURCE_DIRECTORIES, kind))
    directories.push(path.join(root, FRAMEWORK_RESOURCE_DIRECTORIES[kind]));
  return directories;
}

/** 同一 id 只能由站点或框架之一声明；都没有时返回站点位置，由读取方报告缺失。 */
export function resourceDeclarationFile(root, kind, id) {
  const files = resourceDirectories(root, kind).map((directory) => path.join(directory, id + ".yaml"));
  const present = files.filter((file) => fs.existsSync(file));
  if (present.length > 1) throw Error(`资源 ${id} 同时由站点与框架声明：${present.join("、")}`);
  return present[0] ?? files[0];
}
