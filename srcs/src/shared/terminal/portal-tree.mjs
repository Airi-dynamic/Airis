/** 门户结构载荷的契约：构建期（compiler/portal/portal-tree.mjs）与浏览器端
 *  （src/client/portal/portal-tree.ts）必须对键格式和版本号有完全一样的理解。
 *
 * 放在 .mjs 而不是 .ts：构建侧是直接被 node 跑起来的普通模块，读不了 TypeScript；
 * 与 page-meta 拆出 .mjs 是同一个理由。
 */

/** 载荷版本。读到别的版本说明视图与数据不是同一套，宁可报不可用，也不要按旧形状
 *  猜出一棵错的树；改载荷结构时才在这里升版本。 */
export const PORTAL_TREE_VERSION = 1;

/** 门户里每个文档的载荷键：集合 id 加不带 .md 的文件名，与 manifest 的 id 同源。 */
export const treeSlug = (collection, id) => `${collection}/${id}`;
