import { loadPayload } from "../../resources/payloads";
import { gunzip } from "fflate";

/** CSSOM keeps relative URLs relative to the original stylesheet. A copied
 * stylesheet must retain that base in an iframe as well as a native image. */
export function absoluteReaderCssUrls(css: string, base: string): string {
  return css.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/g, (all, _quote, url) => {
    if (/^(data:|blob:|#)/i.test(url)) return all;
    try {
      return `url("${new URL(url, base).href}")`;
    } catch {
      return all;
    }
  });
}
const fontPayloadDigest = (path: string) => /([a-f0-9]{64})\.bin$/u.exec(path)?.[1];

/** Framework preview variables name content-verified font payloads. The raw
 * reader sheet and its native copy can spell that same resource with relative
 * or absolute URLs; its verified digest is independent of that delivery base. */
export function readerFontPreviewIdentity(name: string, value: string) {
  if (!/^--reader-font-[a-f0-9]{64}$/u.test(name)) return value;
  const token = /^\s*url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s"'()\\]+))\s*\)\s*$/iu.exec(value),
    address = token && (token[1] ?? token[2] ?? token[3]);
  if (!address || (/^[a-z][a-z\d+.-]*:/iu.test(address) && !/^(?:https?|file):\/\//iu.test(address)))
    return value;
  const digest = fontPayloadDigest(address.split(/[?#]/u, 1)[0]);
  return digest ? (["font-payload", digest] as const) : value;
}
// Retain the compact WOFF2 bytes, not a UTF-16 base64 expansion. The same
// bounded cache can then serve adjacent strips without cycling its inventory.
const cache = new Map<string, Uint8Array>();
let cacheBytes = 0;
const LIMIT = 2 * 1024 * 1024;
const remember = (key: string, data: Uint8Array) => {
  const old = cache.get(key);
  if (old) cacheBytes -= old.byteLength;
  cache.delete(key);
  if (data.byteLength > LIMIT) return;
  cache.set(key, data);
  cacheBytes += data.byteLength;
  while (cacheBytes > LIMIT) {
    const key = cache.keys().next().value!;
    cacheBytes -= cache.get(key)!.byteLength;
    cache.delete(key);
  }
};
const decode = (bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> => {
  signal?.throwIfAborted();
  if (typeof DecompressionStream !== "undefined")
    return new Response(
      new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"), { signal }),
    )
      .arrayBuffer()
      .then((value) => new Uint8Array(value));
  return new Promise<Uint8Array>((resolve, reject) => {
    const abort = () => {
      stop();
      reject(signal?.reason);
    };
    const stop = gunzip(bytes, (error, result) => {
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result);
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
};
const asData = (bytes: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return "data:font/woff2;base64," + btoa(binary);
};
type Face = {
  start: number;
  end: number;
  text: string;
  url?: string;
  ranges: Array<[number, number]> | null;
};
let parsedCss = "",
  parsedFaces: Face[] = [];
function facesIn(css: string) {
  if (css === parsedCss) return parsedFaces;
  parsedCss = css;
  parsedFaces = [...css.matchAll(/@font-face\s*\{[^}]*\}/gi)]
    .filter((m) => m[0].includes("Reader Noto Sans SC"))
    .map((m) => {
      const range = /unicode-range\s*:\s*([^;}]+)/i.exec(m[0])?.[1];
      return {
        start: m.index!,
        end: m.index! + m[0].length,
        text: m[0],
        url: /url\(\s*["']?([^)'"\s]+)["']?\s*\)/.exec(m[0])?.[1],
        ranges: range
          ? range.split(",").map((raw) => {
              const token = raw.trim().replace(/^U\+/i, "").toLowerCase();
              const pair = token.includes("?")
                ? [token.replaceAll("?", "0"), token.replaceAll("?", "f")]
                : token.split("-");
              return [parseInt(pair[0], 16), parseInt(pair[1] || pair[0], 16)] as [number, number];
            })
          : null,
      };
    });
  return parsedFaces;
}
/** Embed precisely the faces used by this snapshot. Range membership uses
 * sorted code points, and CSS is assembled once rather than copied per face. */
export async function inlineReaderPreviewFonts(
  css: string,
  text: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!css.includes("Reader Noto Sans SC")) return css;
  const points = [...new Set([...text].map((char) => char.codePointAt(0)!))].sort((a, b) => a - b);
  const faces = facesIn(css),
    needed = (face: Face) =>
      !face.ranges ||
      face.ranges.some(([start, end]) => {
        let lo = 0,
          hi = points.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (points[mid] < start) lo = mid + 1;
          else hi = mid;
        }
        return lo < points.length && points[lo] <= end;
      });
  const wanted = new Set(faces.filter(needed)),
    urls = [
      ...new Set(
        [...wanted].map((f) => f.url).filter((url): url is string => !!url && !url.startsWith("data:")),
      ),
    ];
  const embedded = new Map<string, string>();
  let next = 0;
  const load = async (url: string) => {
    let bytes = cache.get(url);
    if (bytes) {
      cache.delete(url);
      cache.set(url, bytes);
    } else {
      const hash = /([a-f0-9]{64})\.woff2(?:$|[?#])/.exec(url)?.[1];
      if (!hash) {
        const address = new URL(url, document.baseURI);
        if (!/^https?:$/.test(address.protocol) || address.origin !== location.origin)
          throw Error("Reader preview font requires a local delivery");
        const response = await fetch(address, { signal });
        if (!response.ok) throw Error("Reader preview font unavailable");
        bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > 1024 * 1024) throw Error("Reader preview font exceeds subset budget");
      } else {
        const property = new RegExp(
          "--reader-font-" + hash + "\\s*:\\s*url\\(\\s*[\"']?([^\\)\"'\\s]+)",
        ).exec(css)?.[1];
        if (!property) throw Error("Reader preview font payload is missing");
        const address = new URL(property, new URL(url, document.baseURI)),
          digest = fontPayloadDigest(address.pathname);
        if (!digest) throw Error("Reader preview font payload address is invalid");
        bytes = await decode(
          await loadPayload(address.href, digest, signal ?? new AbortController().signal),
          signal,
        );
      }
      signal?.throwIfAborted();
      remember(url, bytes);
    }
    embedded.set(url, asData(bytes));
  };
  // Fixed lanes bound network/decompression work and share duplicates in a strip.
  await Promise.all(
    Array.from({ length: Math.min(4, urls.length) }, async () => {
      while (next < urls.length) {
        signal?.throwIfAborted();
        await load(urls[next++]);
      }
    }),
  );
  signal?.throwIfAborted();
  const output: string[] = [];
  let end = 0;
  for (const face of faces) {
    output.push(css.slice(end, face.start));
    if (wanted.has(face))
      output.push(
        face.url && embedded.has(face.url) ? face.text.replace(face.url, embedded.get(face.url)!) : face.text,
      );
    end = face.end;
  }
  output.push(css.slice(end));
  return output.join("").replace(/--reader-font-[a-f0-9]{64}\s*:\s*url\([^)]*\)\s*;?/g, "");
}
