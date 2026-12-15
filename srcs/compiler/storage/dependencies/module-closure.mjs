/** Relative module closure for implementation fingerprints. Missing resolution
 * candidates remain in the result so their later appearance changes identity. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { relativeModuleSpecifiers } from "../../../platform/module-specifiers.mjs";
import { moduleDependencyCandidates } from "../../../platform/module-resolution.mjs";

/* 只跟相对路径：裸包名不在闭包内，改由 package-lock.json 之类的一整份依赖清单覆盖。 */

/** 逐层展开：同一层的模块互不依赖，读盘可以并发；层与层之间才有先后。 */
export async function importClosure(
  entries,
  {
    read = readFile,
    strict = false,
    omit = [],
    scan = (source, file) => relativeModuleSpecifiers(source.toString("utf8"), file),
  } = {},
) {
  const omitted = new Set(omit.map((file) => path.resolve(file)));
  const reached = new Map();
  let frontier = [...new Set(entries.map((entry) => path.normalize(entry)))].filter(
    (file) => !omitted.has(path.resolve(file)),
  );
  for (const file of frontier) reached.set(file, null);
  while (frontier.length) {
    const sources = await mapPool(frontier, ioConcurrency(frontier.length), async (file) => {
      try {
        return await read(file);
      } catch (error) {
        if (strict && !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
        /* 读不到的依赖也要留在闭包里：路径本身要进摘要（出现/消失同样改变结果）。 */
        return null;
      }
    });
    const next = [];
    for (const [index, file] of frontier.entries()) {
      const source = sources[index];
      reached.set(file, source);
      // 只有能读到的文本才有 import 可解析；.json 与二进制自然没有出边。
      if (!source || !/\.(mjs|js|ts|tsx)$/u.test(file)) continue;
      for (const specifier of scan(source, file)) {
        /* 无扩展名与 .js 说明符按 esbuild/TypeScript 的候选解析（"../src/render-doc" 实为 .tsx）；
           只收字面路径会记下一个不存在的文件，真正的模块及其全部依赖就此漏出指纹。 */
        for (const target of moduleDependencyCandidates(path.resolve(path.dirname(file), specifier))) {
          if (reached.has(target) || omitted.has(path.resolve(target))) continue;
          reached.set(target, null);
          next.push(target);
        }
      }
    }
    frontier = next;
  }
  /* 按路径排序返回：闭包的展开顺序此后不再进入任何下游结果，指纹只随内容变化。 */
  return new Map(
    [...reached.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}
