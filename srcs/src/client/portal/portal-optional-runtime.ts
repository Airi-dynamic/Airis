/** Classic, content-addressed optional portal scripts also work under file://.
 * The HTML names every asset relative to itself; no deployment origin is baked in. */
export type PortalOptionalKind = "info" | "toy" | "wargames" | "tree";
export type PortalOptionalAsset = {
  abi: number;
  source?: string;
  create?: (...args: any[]) => any;
};
type Registry = Partial<Record<PortalOptionalKind, PortalOptionalAsset>>;
type PortalWindow = Window & { __airiPortalOptional?: Registry };
const ABI = 1;
const jobs = new Map<PortalOptionalKind, Promise<PortalOptionalAsset>>();
const prefetches = new Map<PortalOptionalKind, HTMLLinkElement>();
let paths: Partial<Record<PortalOptionalKind, string>> | null = null;

function pathOf(kind: PortalOptionalKind): string {
  if (!paths) {
    const node = document.getElementById("portal-optional-assets");
    const parsed = JSON.parse(node?.textContent ?? "null");
    if (parsed?.v !== ABI) throw Error("门户可选资源清单缺失或版本不兼容");
    paths = parsed;
  }
  const relative = paths![kind];
  if (!relative || !/^_assets\/[a-f0-9]{64}\.js$/u.test(relative)) throw Error(`门户资源路径无效: ${kind}`);
  return new URL(relative, document.baseURI).href;
}

export function loadPortalOptional(kind: PortalOptionalKind): Promise<PortalOptionalAsset> {
  const ready = (window as PortalWindow).__airiPortalOptional?.[kind];
  if (ready?.abi === ABI) return Promise.resolve(ready);
  const existing = jobs.get(kind);
  if (existing) return existing;
  const job = new Promise<PortalOptionalAsset>((resolve, reject) => {
    const script = document.createElement("script");
    let timer = 0;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      script.onload = script.onerror = null;
      script.remove();
      if (error) reject(error);
      else {
        const asset = (window as PortalWindow).__airiPortalOptional?.[kind];
        if (asset?.abi === ABI) resolve(asset);
        else reject(Error(`门户资源版本不兼容: ${kind}`));
      }
    };
    script.onload = () => finish();
    script.onerror = () => finish(Error(`门户资源载入失败: ${kind}`));
    timer = window.setTimeout(() => finish(Error(`门户资源载入超时: ${kind}`)), 20000);
    try {
      script.src = pathOf(kind);
      document.head.append(script);
    } catch (error) {
      finish(error instanceof Error ? error : Error(String(error)));
    }
  }).catch((error) => {
    jobs.delete(kind);
    throw error;
  });
  jobs.set(kind, job);
  return job;
}

export const portalOptionalReady = (kind: PortalOptionalKind): boolean =>
  (window as PortalWindow).__airiPortalOptional?.[kind]?.abi === ABI;

/** Warm the browser's byte cache without evaluating a multi-megabyte optional
 * script on the input thread. Script injection later reuses the URL/cache;
 * a failed or unsupported file: prefetch is harmless and never blocks a command. */
export function prefetchPortalOptional(kind: PortalOptionalKind): void {
  if (prefetches.has(kind) || portalOptionalReady(kind)) return;
  try {
    const link = document.createElement("link");
    link.rel = "prefetch";
    link.as = "script";
    link.setAttribute("fetchpriority", "low");
    link.href = pathOf(kind);
    document.head.append(link);
    prefetches.set(kind, link);
  } catch {
    // Optional resources are checked and reported only when first used.
  }
}

/** Decode only when the corresponding feature is actually opened. Prewarm
 * downloads the packed script but never parses a multi-megabyte application. */
export async function decodePortalSource(kind: "info" | "wargames" | "tree"): Promise<string> {
  const asset = await loadPortalOptional(kind);
  if (typeof asset.source !== "string") throw Error(`门户资源内容无效: ${kind}`);
  if (typeof DecompressionStream === "undefined") throw Error("浏览器不支持可选资源解压");
  const packed = Uint8Array.from(atob(asset.source), (character) => character.charCodeAt(0));
  return new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}
