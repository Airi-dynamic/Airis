import { readerCompanionUrl } from "../resources/reader-companion";
import { resources } from "../resources/resource-provider";
import { inflateContentText } from "../resources/content-gzip";
import { SharedReads } from "../resources/shared-read";
import type { MinimapRuntime } from "./minimap-runtime-contract";

declare const __AIRI_MINIMAP_RUNTIME_FILE__: string;
const runtimeURL = readerCompanionUrl(
  typeof __AIRI_MINIMAP_RUNTIME_FILE__ === "undefined" ? null : __AIRI_MINIMAP_RUNTIME_FILE__,
);
const reads = new SharedReads<MinimapRuntime>();
let runtime: MinimapRuntime | undefined;

/** HTTP and file pages use the same authenticated classic payload path.
 * Only the factory crosses this boundary; it owns no reader service. */
export async function loadMinimapRuntime(signal: AbortSignal): Promise<MinimapRuntime> {
  signal.throwIfAborted();
  if (runtime) return runtime;
  const inline = document.getElementById("reading-map-runtime");
  const url = runtimeURL ?? location.href + "#reading-map-runtime";
  return reads.read(url, signal, async (lifetime) => {
    const bytes = await resources.read(
      {
        url,
        digest: __AIRI_MINIMAP_RUNTIME_FILE__.slice(0, -3),
        encoding: "payload-script",
        cache: "parallel",
        ...(runtimeURL ? {} : { source: new TextEncoder().encode(inline?.textContent ?? "") }),
      },
      lifetime,
    );
    const source = await inflateContentText(bytes, lifetime);
    lifetime.throwIfAborted();
    const blob = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const script = document.createElement("script");
    try {
      const factory = await new Promise<MinimapRuntime>((resolve, reject) => {
        const cleanup = () => lifetime.removeEventListener("abort", abort);
        const abort = () => {
          cleanup();
          reject(lifetime.reason);
        };
        script.onload = () => {
          cleanup();
          const value = window.__airiMinimapRuntime;
          delete window.__airiMinimapRuntime;
          if (value) resolve(value);
          else reject(Error("地图运行时入口缺失"));
        };
        script.onerror = () => {
          cleanup();
          reject(Error("地图运行时加载失败"));
        };
        lifetime.addEventListener("abort", abort, { once: true });
        script.src = blob;
        document.head.append(script);
      });
      lifetime.throwIfAborted();
      return (runtime = factory);
    } finally {
      script.remove();
      URL.revokeObjectURL(blob);
    }
  });
}
