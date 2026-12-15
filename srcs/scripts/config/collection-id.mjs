/* 集合 id 的形状：就是 docs 下的相对路径 —— 一段或多段，每段非空、不是 `.`／`..`、
   不以 `.` 开头；反斜杠不是分隔符，出现即非法。集合可以嵌套（`team/main`、
   `test/dsl`），目录结构本身就是归属关系的表达，所以这里不能只认一段。

   单独成模块，是因为两条路径都要用同一条判据：根配置校验走 project-config.mjs，
   而独立 CLI 不加载 project.yaml —— 它必须能在仓库外、只有 bundle 的情况下
   运行，抄一份判据就会各自漂移。 */
export function isCollectionId(value) {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  return value
    .split("/")
    .every(
      (part) =>
        part.length > 0 && part !== "." && part !== ".." && !part.startsWith(".") && !part.includes("\\"),
    );
}
