import { decodeMinimapProfileTable } from "../../shared/minimap/minimap-profile-table.mjs";
import {
  loadMinimapFragmentPayload,
  type MinimapFragmentReference,
} from "./capture/minimap-fragment-payload";
import { resources } from "../resources/resource-provider";
import { gunzipSync } from "fflate";
import { inflateContentText } from "../resources/content-gzip";
import { namespaceMirror } from "./capture/minimap-dom-ids";
import { decodeBase64 } from "../resources/base64";
import { CODE_PROJECTION_CSS } from "../code/code-projection.mjs";
import { releaseMinimapSubflows } from "./minimap-subflows";
import {
  bindMinimapElement,
  bindMinimapShards,
  minimapPlacementIdentity,
} from "../../shared/minimap/minimap-placement.mjs";
import type { ReadingLiveFragment } from "../reading/windows/reading-render-fragment";
type NativeImage = { top: number; height: number; levels: string[] };
type PreparedReference = { digest: string; placement?: string[] };
export type PreparedFragment = {
  markup: string;
  height: number;
  origin: number;
  box?: { height: number; before: number; after: number };
  components?: number[];
  shards?: ReadingLiveFragment["shards"];
  subflows?: ReadingLiveFragment["subflows"];
  headings?: [string, number][];
  images: NativeImage[];
};
const entries = new Map<string, PreparedFragment>();
let retained = 0;
const pristineTrees = new WeakMap<HTMLElement, string>();
/** A native layout pass may edit folds or deterministic component styles.
 * That tree no longer proves byte equality with the delivered bootstrap. */
export function invalidateBootstrapFragment(fragment: ReadingLiveFragment): void {
  pristineTrees.delete(fragment.element);
  fragment.preparedIdentity = undefined;
}
export async function readPreparedFragment(
  ref: MinimapFragmentReference & { inline?: boolean },
  signal: AbortSignal,
): Promise<PreparedFragment> {
  signal.throwIfAborted();
  const known = entries.get(ref.digest);
  if (known) return known;
  const inline = document.getElementById("reading-live-" + ref.digest);
  const bytes = inline
    ? await resources.read(
        {
          url: location.href + "#reading-live-" + ref.digest,
          digest: ref.digest,
          encoding: "payload-script",
          source: decodeBase64(inline.textContent ?? ""),
        },
        signal,
      )
    : await loadMinimapFragmentPayload(ref, signal);
  signal.throwIfAborted();
  // Tiny immutable fragments cost less than dispatching a worker. Large blocks
  // keep decompression off the main thread.
  const text =
    bytes.byteLength >= 18 &&
    bytes.byteLength <= 32768 &&
    new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - 4, 4).getUint32(0, true) <= 131072
      ? new TextDecoder().decode(gunzipSync(bytes))
      : await inflateContentText(bytes, signal);
  signal.throwIfAborted();
  const value = JSON.parse(text) as PreparedFragment;
  value.images = [];
  if (!entries.has(ref.digest)) {
    entries.set(ref.digest, value);
    retained += value.markup.length * 2;
  }
  while (retained > 16 * 1024 ** 2 && entries.size > 1) {
    const id = entries.keys().next().value!;
    retained -= entries.get(id)!.markup.length * 2;
    entries.delete(id);
  }
  return value;
}
export function restorePreparedFragment(value: PreparedFragment, placement?: string[]): ReadingLiveFragment {
  const template = document.createElement("template");
  template.innerHTML = value.markup;
  return restorePreparedElement(value, template.content.firstElementChild as HTMLElement, placement);
}
function restorePreparedElement(
  value: PreparedFragment,
  element: HTMLElement,
  placement?: string[],
): ReadingLiveFragment {
  if (!element) throw Error("Missing prepared native fragment");
  bindMinimapElement(element, placement);
  // Old native products carried this identical stylesheet in every fragment.
  // Reattaching it invalidates all existing mirrors in the shared style scope.
  for (const style of element.querySelectorAll("style"))
    if (style.textContent?.startsWith(CODE_PROJECTION_CSS)) {
      style.textContent = style.textContent.slice(CODE_PROJECTION_CSS.length);
      if (!style.textContent) style.remove();
    }
  namespaceMirror(element);
  element.style.position = "absolute";
  element.style.left = "0";
  return {
    element,
    content: element.querySelector<HTMLElement>("[data-minimap-content-root]") ?? undefined,
    height: value.height,
    origin: value.origin,
    box: value.box,
    components: value.components,
    shards: bindMinimapShards(value.shards, placement),
    headings: value.headings,
    subflows: value.subflows,
    dispose: () => element.remove(),
  };
}
/** The initial band needs no resource round trip. Its immutable tree text is
 * parsed only for requested rows; earlier products carry native templates. */
export function restoreBootstrapFragment(
  reference: PreparedReference | undefined,
  existing?: ReadingLiveFragment,
): ReadingLiveFragment | null {
  if (!reference) return null;
  const { digest, placement } = reference;
  const template = document.getElementById("reading-live-dom-" + digest);
  if (!(template instanceof HTMLTemplateElement)) return null;
  const tree = template.dataset.nativeTree
    ? document.getElementById("reading-live-tree-" + template.dataset.nativeTree)
    : template;
  const lazy = tree instanceof HTMLScriptElement && tree.type === "application/x-airi-minimap-tree";
  if (!(tree instanceof HTMLTemplateElement) && !lazy) return null;
  try {
    const metadata = JSON.parse(template.dataset.nativeMetadata ?? "{}"),
      identity = template.dataset.nativeTree
        ? template.dataset.nativeTree + "/" + JSON.stringify(placement ?? [])
        : undefined;
    if (existing && identity && pristineTrees.get(existing.element) === identity) {
      releaseMinimapSubflows(existing.element);
      const element = existing.element,
        target = document.createElement("span").style;
      target.cssText = metadata.rootStyle ?? "";
      target.position = "absolute";
      target.left = "0";
      for (const name of ["top", "visibility", "content-visibility", "contain-intrinsic-size"])
        if (element.style.getPropertyValue(name))
          target.setProperty(
            name,
            element.style.getPropertyValue(name),
            element.style.getPropertyPriority(name),
          );
      for (const name of [...element.style])
        if (!target.getPropertyValue(name)) element.style.removeProperty(name);
      for (const name of [...target])
        if (
          element.style.getPropertyValue(name) !== target.getPropertyValue(name) ||
          element.style.getPropertyPriority(name) !== target.getPropertyPriority(name)
        )
          element.style.setProperty(name, target.getPropertyValue(name), target.getPropertyPriority(name));
      for (const name of ["height", "origin", "box", "components", "headings", "subflows"] as const)
        (existing as any)[name] = metadata[name];
      existing.shards = bindMinimapShards(metadata.shards, placement);
      existing.preparedIdentity = minimapPlacementIdentity(reference);
      return existing;
    }
    let element: HTMLElement | undefined;
    if (lazy) {
      const parsed = document.createElement("template");
      parsed.innerHTML = new TextDecoder().decode(gunzipSync(decodeBase64(tree.textContent ?? "")));
      element = parsed.content.firstElementChild as HTMLElement | undefined;
    } else if (tree instanceof HTMLTemplateElement)
      element = tree.content.firstElementChild?.cloneNode(true) as HTMLElement | undefined;
    if (!element) return null;
    if (metadata.rootStyle !== undefined) element.style.cssText = metadata.rootStyle;
    const fragment = {
      ...restorePreparedElement(metadata, element, placement),
      preparedIdentity: minimapPlacementIdentity(reference),
    };
    if (identity) pristineTrees.set(element, identity);
    return fragment;
  } catch {
    return null;
  }
}
let manifests = new WeakMap<HTMLElement, any[]>();
addEventListener("compiler:patch-committed", () => {
  manifests = new WeakMap();
});
export function readLiveProfiles(): any[] {
  const marker = document.getElementById("reading-live-layout");
  if (!marker) return [];
  const known = manifests.get(marker);
  if (known) return known;
  try {
    const profiles = decodeMinimapProfileTable(marker.textContent ?? "{}");
    manifests.set(marker, profiles);
    return profiles;
  } catch {
    return [];
  }
}
