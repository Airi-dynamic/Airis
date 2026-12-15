import { portalProfile } from "../../../scripts/portal/portal-profile.mjs";
export type PortalMount = {
  collection: string;
  documents?: ReadonlyArray<{ id: string }>;
};
export type VirtualFile = {
  path: string;
  type: "workspace" | "document" | "scene";
  collection?: string;
  documentId?: string;
};
/*
 * 一个集合的可解析名字：集合 id 本身（`team/main`）与它的最后一段（`main`）。**推导**
 * 出来的，不是手写名单 —— 手写别名会随改名留下旧名（集合从 `team/peripheral` 改名后
 * 仍能 `cd peripheral`），而推导给不出那个名字，因为它已经不在这棵树里了。
 */
export function mountNames(mount: PortalMount): string[] {
  const leaf = mount.collection.split("/").filter(Boolean).pop() ?? mount.collection;
  return [...new Set([mount.collection, leaf])];
}

export function ambiguousShortcuts(mounts: PortalMount[]): Map<string, string[]> {
  const owners = new Map<string, Set<string>>();
  for (const mount of mounts)
    for (const name of mountNames(mount)) {
      const key = name.toLowerCase(),
        found = owners.get(key) || new Set<string>();
      found.add(mount.collection);
      owners.set(key, found);
    }
  return new Map(
    [...owners].filter(([, owners]) => owners.size > 1).map(([name, owners]) => [name, [...owners]]),
  );
}
export const PORTAL_DOC_ROOT: string = portalProfile.docRoot;
export const PORTAL_HOME: string = portalProfile.home;
/**
 * 浏览器本地工作区里唯一可写的地方：光追场景文件。文档树是只读的 —— 判据是**路径**
 * 而不是命令名，否则「可写」这件事就变成一张随命令增删而漂移的名单。
 */
export const SCENE_DIRECTORY = `${PORTAL_HOME}/scenes`;
export const SCENE_EXTENSION = ".json";
/**
 * 场景名会被拼进路径、也要能当 `--scene` 的参数：只留保守的一小撮字符，**不含点** ——
 * 于是 `pool.txt` 不会被当成「名字里带点的场景」，而是干脆被判否。
 */
export const SCENE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

/** Keep portal links inside the generated site on both web and local files. */
export function isSafePortalUrl(value: string, pageUrl: string | URL): boolean {
  try {
    const page = new URL(pageUrl);
    const target = new URL(value, page);
    if (page.protocol === "http:" || page.protocol === "https:") {
      return (target.protocol === "http:" || target.protocol === "https:") && target.origin === page.origin;
    }
    if (page.protocol !== "file:" || target.protocol !== "file:" || target.host !== page.host) return false;
    const outputRoot = new URL("./", page);
    return target.pathname.startsWith(outputRoot.pathname);
  } catch {
    return false;
  }
}

const STATIC_DIRECTORIES = new Set([
  "/",
  "/home",
  PORTAL_HOME,
  SCENE_DIRECTORY,
  "/usr",
  "/usr/share",
  "/usr/share/doc",
  PORTAL_DOC_ROOT,
]);

/** Resolve dot segments without claiming that the resulting path exists. */
export function normalizeVirtualPath(value: string, cwd: string): string {
  if (!value || value === ".") return cwd;
  if (value === "~" || value.startsWith("~/")) value = `${PORTAL_HOME}${value.slice(1)}`;
  const absolute = value.startsWith("/") ? value : `${cwd}/${value}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function mountPath(collection: string): string {
  return `${PORTAL_DOC_ROOT}/${collection}`;
}

/** 名字本身合法（不含路径）。 */
export function validSceneName(name: string): boolean {
  return SCENE_NAME_PATTERN.test(name);
}

/** 任意写法 → 场景名：`pool`、`pool.json`、`scenes/pool.json` 指同一个文件。给参数用。 */
export function sceneName(value: string): string | null {
  const leaf = value.trim().split("/").filter(Boolean).pop() ?? "";
  const name = leaf.endsWith(SCENE_EXTENSION) ? leaf.slice(0, -SCENE_EXTENSION.length) : leaf;
  return validSceneName(name) ? name : null;
}
/**
 * 完整路径是否落在场景目录下、且是本目录里的一个场景文件。**写命令的准入判据**：
 * 文档树与 home 里的其它路径都返回 null，于是它们天然只读 —— 不需要另一张命令名单。
 */
export function scenePathName(path: string): string | null {
  const prefix = `${SCENE_DIRECTORY}/`;
  if (!path.startsWith(prefix)) return null;
  const leaf = path.slice(prefix.length);
  return leaf.includes("/") ? null : sceneName(leaf);
}

export function scenePath(name: string): string {
  return `${SCENE_DIRECTORY}/${name}${SCENE_EXTENSION}`;
}

/**
 * 挂载点自身以及它在文档根下的各级中间目录 —— 集合 id 就是 src 下的相对路径
 * （`team/main`），所以 `/usr/share/doc/site/team` 是一个真实可 `cd` 的目录，
 * 目录树与文档的归属结构一致。DOC_ROOT 以上的层级不在其中：那是静态目录。
 */
export function mountDirectories(mounts: PortalMount[]): Set<string> {
  const rootDepth = PORTAL_DOC_ROOT.split("/").filter(Boolean).length;
  const directories = new Set<string>();
  for (const mount of mounts) {
    const parts = mountPath(mount.collection).split("/").filter(Boolean);
    for (let take = parts.length; take > rootDepth; take -= 1)
      directories.add(`/${parts.slice(0, take).join("/")}`);
  }
  return directories;
}

/** `path` 的直接子目录（按名字排序）；路径不是目录时返回空数组。 */
export function childDirectories(path: string, mounts: PortalMount[]): string[] {
  const prefix = path === "/" ? "/" : `${path.replace(/\/$/u, "")}/`;
  const children = new Set<string>();
  for (const directory of [...STATIC_DIRECTORIES, ...mountDirectories(mounts)]) {
    if (!directory.startsWith(prefix)) continue;
    const rest = directory.slice(prefix.length);
    if (rest) children.add(rest.split("/")[0]);
  }
  return [...children].sort((left, right) => left.localeCompare(right, "en"));
}

/**
 * 快捷方式不得遮蔽不属于自己的目录。`team/team` 的末段恰好是
 * `/usr/share/doc/site/team` 这个真实目录 —— 此后 `cd team` 进哪个目录就取决于
 * 解析顺序，而不是目录树。返回被遮蔽的名字，由调用方决定报错还是告警。
 */
export function shadowedDirectories(mounts: PortalMount[]): string[] {
  const directories = mountDirectories(mounts);
  const own = new Set(mounts.map((mount) => mountPath(mount.collection).toLowerCase()));
  const shadowed = new Set<string>();
  for (const mount of mounts)
    for (const name of mountNames(mount)) {
      const path = `${PORTAL_DOC_ROOT}/${name}`.toLowerCase();
      if (directories.has(path) && !own.has(path)) shadowed.add(name);
    }
  return [...shadowed];
}

export function isVirtualDirectory(path: string, mounts: PortalMount[]): boolean {
  return STATIC_DIRECTORIES.has(path) || mountDirectories(mounts).has(path);
}

/**
 * Resolve a cd/ls directory argument. A collection's derived names are shell
 * bookmarks, so `cd main` still works after the user navigates to /usr.
 */
export function resolveVirtualDirectory(value: string, cwd: string, mounts: PortalMount[]): string | null {
  const raw = value.trim();
  const shortcuts = mounts.filter((mount) =>
    mountNames(mount).some((alias) => alias.toLowerCase() === raw.toLowerCase()),
  );
  if (shortcuts.length === 1) return mountPath(shortcuts[0].collection);
  if (shortcuts.length > 1) return null;

  const normalized = normalizeVirtualPath(raw, cwd);
  if (isVirtualDirectory(normalized, mounts)) return normalized;

  /* `/usr/share/doc/airi/<快捷方式>`：集合 id 可以带 `/`，所以要把整段尾巴交给
     别名表，而不是只取第一段。 */
  const underRoot = normalized.startsWith(`${PORTAL_DOC_ROOT}/`)
    ? normalized.slice(PORTAL_DOC_ROOT.length + 1)
    : "";
  if (underRoot) {
    const aliasedMounts = mounts.filter((mount) =>
      mountNames(mount).some((alias) => alias.toLowerCase() === underRoot.toLowerCase()),
    );
    if (aliasedMounts.length === 1) return mountPath(aliasedMounts[0].collection);
  }
  return null;
}

/** A damaged or stale cwd must never leave the prompt in a nonexistent directory. */
export function recoverVirtualCwd(cwd: string, mounts: PortalMount[]): string {
  return isVirtualDirectory(cwd, mounts) ? cwd : PORTAL_DOC_ROOT;
}

/** Resolve the real document objects and browser-local workspace files advertised by ls. */
export function resolveVirtualFile(value: string, cwd: string, mounts: PortalMount[]): VirtualFile | null {
  const raw = value.trim();
  let normalized: string;
  if (!raw.startsWith("/") && !raw.startsWith(".")) {
    /* 名字可以带 `/`（集合 id 就是 `team/main`），所以按整段前缀匹配并取最长的那个：
       `team/main/01-map.md` 走集合路径，`core/01-map.md` 走别名，而短别名 `team`
       不会把 `team/main/...` 截成 `team/main/main/...`。整名相等时它是目录本身而不是
       文件，于是仍走原来的 normalizeVirtualPath —— 解析不出文档，结果与从前一致。 */
    const folded = raw.toLowerCase();
    const match = mounts
      .flatMap((mount) => mountNames(mount).map((name) => ({ mount, name })))
      .filter(({ name }) => folded.startsWith(`${name.toLowerCase()}/`))
      .sort((left, right) => right.name.length - left.name.length)[0];
    normalized = match
      ? normalizeVirtualPath(`${mountPath(match.mount.collection)}/${raw.slice(match.name.length + 1)}`, cwd)
      : normalizeVirtualPath(raw, cwd);
  } else normalized = normalizeVirtualPath(raw, cwd);

  if (normalized === `${PORTAL_HOME}/notes.txt` || normalized === `${PORTAL_HOME}/bookmarks.txt`)
    return { path: normalized, type: "workspace" };
  // 场景文件的**存在性**由存储决定，这里只管形状：写一个还不存在的文件也要能解析出路径。
  if (scenePathName(normalized) !== null) return { path: normalized, type: "scene" };

  for (const mount of mounts) {
    const root = mountPath(mount.collection);
    if (!normalized.startsWith(`${root}/`)) continue;
    const candidate = normalized.slice(root.length + 1).replace(/\.(?:html|md)$/iu, "");
    const document = mount.documents?.find((item) => item.id === candidate);
    if (document)
      return {
        path: `${root}/${document.id}.html`,
        type: "document",
        collection: mount.collection,
        documentId: document.id,
      };
  }
  return null;
}
