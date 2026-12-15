import { gunzipSync } from "fflate";
import { inflateContentText } from "../../resources/content-gzip";
import { loadPayload } from "../../resources/payloads";
import { readInlineContent } from "../../reading/windows/inline-content";
import { stageTocMarkup } from "./toc-records";

/** The compiler names the sidecar relative to the page that carries it. A
 * development patch records the draft page as data-compiler-base. */
export function tocPayloadSource(
  nav: HTMLElement,
  base = document.baseURI,
): { url: string; digest: string; physical: boolean } {
  const file = nav.dataset.shardFile;
  const digest = nav.dataset.shardDigest;
  if (!file || !digest || !/^(?:content-shards|toc-ranges)\/[a-f0-9]{64}\.bin$/u.test(file))
    throw Error("目录载荷清单无效");
  const resource = nav.dataset.tocResource;
  if (
    resource !== undefined &&
    !/^(?:content-shards|toc-ranges)\/[a-f0-9]{64}\.bin(?:#airi-payload=\d+,\d+)?$/u.test(resource)
  )
    throw Error("目录载荷清单无效");
  return {
    url: new URL(resource ?? file, nav.dataset.compilerBase ?? base).href,
    digest,
    physical: resource !== undefined || file.startsWith("toc-ranges/"),
  };
}
export async function tocPayloadText(packed: Uint8Array): Promise<string> {
  const small =
    packed.length >= 18 &&
    packed.length <= 8192 &&
    new DataView(packed.buffer, packed.byteOffset + packed.length - 4, 4).getUint32(0, true) <= 65536;
  return small ? new TextDecoder().decode(gunzipSync(packed)) : inflateContentText(packed);
}
/** Bind the immutable directory roots before navigation starts. Current
 * windows prepare their authored markup through the same authenticated reader. */
export async function hydrateTocPayload(base = document.baseURI): Promise<void> {
  const nav = document.querySelector<HTMLElement>('nav[data-toc-payload="1"]');
  if (!nav) return;
  if (document.getElementById("airi-logical-outline")) {
    delete nav.dataset.tocPayload;
    return;
  }
  const inline = nav.nextElementSibling;
  if (inline?.hasAttribute("data-toc-content")) {
    await stageTocMarkup(nav, await readInlineContent(inline, new AbortController().signal));
    delete nav.dataset.tocPayload;
    return;
  }
  const { url, digest, physical } = tocPayloadSource(nav, base);
  await stageTocMarkup(
    nav,
    await tocPayloadText(
      await loadPayload(url, digest, new AbortController().signal, physical ? null : undefined, "parallel"),
    ),
  );
  delete nav.dataset.tocPayload;
}
