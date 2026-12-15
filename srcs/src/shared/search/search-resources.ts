/** Build-time path metadata, shared by Astro and the standalone renderer.
 *
 *  两个索引都在页面之上，层数只能从页面路径数出来：站点构建里文档直接位于集合目录
 *  内，集合可以嵌套（`team/main`），所以「从集合索引再上跳一层」只对一级集合碰巧
 *  成立；CLI 的 `--site` 还允许输入目录带子目录，页面就更深一层。 */
function pageDepth(currentSlug: string): number {
  // 末段是文件名，不算一层；介绍页没有集合前缀，是 0 层。
  return Math.max(0, currentSlug.split("/").filter(Boolean).length - 1);
}

/** 集合索引与页面同属一个集合目录，所以要从页面深度里减掉集合本身的层数。 */
export function relativeCollectionIndex(
  currentSlug: string,
  collection: string | null,
  indexFile: string,
): string {
  const collectionDepth = collection ? collection.split("/").filter(Boolean).length : 0;
  return "../".repeat(Math.max(0, pageDepth(currentSlug) - collectionDepth)) + encodeURIComponent(indexFile);
}

/** 站点根索引在产物根，也就是页面之上 pageDepth 层。 */
export function relativeSiteIndex(currentSlug: string, indexFile: string): string {
  return "../".repeat(pageDepth(currentSlug)) + encodeURIComponent(indexFile);
}

/** Resources travel with their HTML; no hard-coded host, port or mount prefix. */
export function resolveSearchResources(
  page: URL,
  configured: URL,
  relativeIndex?: string,
  relativeSiteIndex?: string,
) {
  const file = page.protocol === "file:";
  const localHttp =
    ["http:", "https:"].includes(page.protocol) &&
    /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(page.hostname);
  /* 只有随页面一起搬走、且仍落在同一协议与主机上的相对索引才可信；其余一律退回
     配置的地址，免得重命名或镜像部署把页面指向别人的索引。 */
  const portable = (relative?: string) => {
    if (!relative || relative.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(relative)) return null;
    const candidate = new URL(relative, page);
    const sameSite = candidate.protocol === page.protocol && candidate.host === page.host;
    return sameSite && (file || localHttp || configured.origin === page.origin) ? candidate : null;
  };
  const collection = portable(relativeIndex) ?? new URL(configured.href);
  collection.search = "";
  collection.hash = "";
  /* 根索引与页面、集合索引同在集合目录之内，所以这条相对路径相对「配置的集合索引」
     同样成立，跨主机时仍能正确落到站点根。形状先限成若干 `../` 加一个文件名：否则
     退路会被一个主机名（`\\evil/…`）带跑，而它本该只是找不到根索引时的兜底。 */
  const climb = /^(?:\.\.\/)*[^/]+$/u.test(relativeSiteIndex ?? "") ? (relativeSiteIndex as string) : null;
  const site =
    portable(relativeSiteIndex) ??
    (climb ? new URL(climb, configured) : new URL(`../${collection.pathname.split("/").at(-1)}`, collection));
  return { collection, site, mode: file ? "file" : localHttp ? "local-http" : "http" };
}
