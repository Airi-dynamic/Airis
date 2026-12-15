import {
  LogicalRange,
  type LogicalRangeCache,
  type LogicalRangePage,
  type LogicalRangeRef,
} from "../../logical/logical-range";
import { resources } from "../../resources/resource-provider";
import { decodeBase64 } from "../../resources/base64";
import { inflateContentText } from "../../resources/content-gzip";
import { readShardContent } from "../../reading/windows/shard-content";

/** Native metadata uses ordinary authenticated LogicalRange pages in both
 * external and embedded delivery. Keep the immutable base with this reader;
 * a compiler patch cannot redirect a pending directory through a new marker. */
export function nativeMinimapRange<T>(
  root: LogicalRangeRef,
  options: {
    base?: string;
    cache?: LogicalRangeCache;
    localPage?: (ref: LogicalRangeRef, signal: AbortSignal) => Promise<LogicalRangePage<T> | null>;
  } = {},
): LogicalRange<T> {
  const base = new URL(
    options.base ?? document.getElementById("reading-live-layout")?.dataset.resourceBase ?? document.baseURI,
    document.baseURI,
  ).href;
  return new LogicalRange<T>(root, base, options.cache, null, async (ref, signal) => {
    const local = await options.localPage?.(ref, signal);
    if (local) return local;
    const embedded = document.getElementById("reading-live-" + ref.digest);
    if (!embedded) {
      // Interactive geometry/tile reads use the provider's existing race of
      // authenticated persistent and HTTP-cache bytes. A slow local database
      // must not serialize a camera behind an already cached HTTP response.
      const text = await readShardContent(new URL(ref.file, base).href, ref.digest, signal, null, "parallel");
      signal.throwIfAborted();
      return JSON.parse(text) as LogicalRangePage<T>;
    }
    const bytes = await resources.read(
      {
        url: location.href + "#reading-live-" + ref.digest,
        digest: ref.digest,
        encoding: "payload-script",
        source: decodeBase64(embedded.textContent ?? ""),
      },
      signal,
    );
    const text = await inflateContentText(bytes, signal);
    signal.throwIfAborted();
    return JSON.parse(text) as LogicalRangePage<T>;
  });
}
