import { cssUsesNavigationBindings } from "./reading-projection-policy.mjs";
/** Compiler-owned navigation bindings are not inputs of the static layout
 * renderer. Project actual native input bytes, rather than lying about the
 * identity of a different DOM. Published document bytes are never modified. */
import { parse, parseFragment } from "parse5";
import { gzipSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { unwrapPayload, wrapPayload } from "../../scripts/page/payload-script.mjs";
import { placeShardContent } from "../../src/shared/wire/shard-placement.mjs";
import { decodeInlinePayload } from "../../src/shared/wire/inline-payload.mjs";
import { inlineAppShardEstimatedHeight } from "../../render/content/shard-placeholder.mjs";
import { semanticModuleClosure } from "../semantic/evidence/semantic-module-closure.mjs";
import { payloadPackReference } from "../../src/shared/wire/payload-pack.mjs";
const bindings = new Set(["data-symbols-index", "data-symbols-map"]);
const hashPattern = /^[a-f0-9]{64}$/u;
const attr = (node, name) => node.attrs?.find((item) => item.name === name)?.value;
function adjacentElement(node, direction) {
  const siblings = node.parentNode?.childNodes ?? [],
    at = siblings.indexOf(node);
  for (let i = at + direction; i >= 0 && i < siblings.length; i += direction)
    if (siblings[i].tagName) return siblings[i];
}

function bindingRef(value) {
  try {
    const ref = JSON.parse(value);
    return (
      ref &&
      hashPattern.test(ref.hash) &&
      hashPattern.test(ref.data) &&
      Number.isSafeInteger(ref.bytes) &&
      ref.bytes >= 0 &&
      Object.keys(ref).every((key) => ["hash", "data", "bytes"].includes(key))
    );
  } catch {
    return false;
  }
}
function editAttribute(node, name, value, edits) {
  const location = node.sourceCodeLocation?.attrs?.[name];
  if (!location) return;
  edits.push([
    location.startOffset,
    location.endOffset,
    value === null
      ? ""
      : name + '="' + String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '"',
  ]);
}
function applyEdits(source, edits) {
  let at = 0,
    result = "";
  for (const [from, to, text] of edits.sort((a, b) => a[0] - b[0])) {
    if (from < at || to < from || to > source.length) throw Error("overlapping native input projection");
    result += source.slice(at, from) + text;
    at = to;
  }
  return result + source.slice(at);
}
async function projectionVersion() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  return (
    await semanticModuleClosure(["srcs/compiler/reader/reading-projection-inputs.mjs"], {
      root,
      packageLocks: ["srcs/package-lock.json"],
    })
  ).identity;
}

export async function prepareReadingProjectionInputs({ html, css, session, signal }) {
  const work = { nativeInputShardsComputed: 0, nativeInputShardsReused: 0, nativeInputBindings: 0 };
  if (cssUsesNavigationBindings(css))
    return { html, status: "original", reason: "stylesheet-reads-navigation-bindings", work };
  const version = await projectionVersion(),
    active = new Set();
  const check = () => signal?.throwIfAborted();
  async function project(source, document = false) {
    check();
    const tree = (document ? parse : parseFragment)(source, { sourceCodeLocationInfo: true });
    const pending = [tree],
      nodes = [],
      byId = new Map(),
      edits = [];
    let count = 0;
    while (pending.length) {
      const node = pending.pop();
      nodes.push(node);
      if (attr(node, "id")) byId.set(attr(node, "id"), node);
      if (
        cssUsesNavigationBindings(attr(node, "style") ?? "") ||
        (node.tagName === "style" &&
          cssUsesNavigationBindings((node.childNodes ?? []).map((x) => x.value ?? "").join("")))
      )
        return { safe: false, reason: "embedded-style-reads-navigation-bindings" };
      pending.push(...(node.childNodes ?? []));
      if (node.content) pending.push(node.content);
    }
    for (const node of nodes) {
      // The deployable HTML stamp includes navigation roots and runtime bundle
      // hashes. It is still required on the published page, never on its native
      // layout input. Keeping it here would reintroduce the dependency indirectly.
      if (document && node.tagName === "html" && hashPattern.test(attr(node, "data-page-version") ?? ""))
        editAttribute(node, "data-page-version", "", edits);
      for (const name of bindings)
        if (bindingRef(attr(node, name))) {
          editAttribute(node, name, "", edits);
          count++;
        }
      // The capture bootstrap does not consume the legacy minimap manifest;
      // prepareReadingPageDelivery retains and updates the original separately.
      // Keep the element and nonempty script state, not its unrelated resources.
      if (
        node.tagName === "script" &&
        attr(node, "id") === "reading-map-manifest" &&
        attr(node, "type") === "application/json"
      ) {
        const loc = node.sourceCodeLocation;
        if (loc?.startTag && loc.endTag) edits.push([loc.startTag.endOffset, loc.endTag.startOffset, "{}"]);
      }
      const digest = attr(node, "data-shard-digest");
      const next = adjacentElement(node, 1),
        inlineNext = next?.tagName === "script" && attr(next, "data-window-content") !== undefined;
      if (attr(node, "data-shard") !== undefined && hashPattern.test(digest ?? "") && !inlineNext) {
        const placement = JSON.parse(attr(node, "data-shard-placement") ?? "[]");
        const projected = await shard(digest, placement);
        if (!projected.safe) return projected;
        editAttribute(node, "data-shard-digest", projected.digest, edits);
        const file = attr(node, "data-shard-file");
        if (file !== undefined) {
          const packed = payloadPackReference(file);
          if (!packed && !file.includes(digest)) return { safe: false, reason: "unrecognized-shard-address" };
          // Native capture reads its projected logical CAS directly. The public
          // packed address remains untouched in the published document.
          editAttribute(
            node,
            "data-shard-file",
            packed
              ? packed.file.slice(0, packed.file.lastIndexOf("/") + 1) + projected.digest + ".bin"
              : file.replaceAll(digest, projected.digest),
            edits,
          );
        }
        editAttribute(node, "data-shard-placement", null, edits);
        normalizeEstimate(node, projected, edits);
        count += projected.bindings;
      }
      if (node.tagName === "script" && attr(node, "data-window-content") !== undefined) {
        const loc = node.sourceCodeLocation;
        if (!loc?.startTag || !loc.endTag) return { safe: false, reason: "unclosed-inline-layout-input" };
        const body = decodeInlinePayload(
          JSON.parse((node.childNodes ?? []).map((x) => x.value ?? "").join("")),
          gunzipSync,
        );
        if (typeof body !== "string") return { safe: false, reason: "unrecognized-inline-layout-input" };
        const ownerId = attr(node, "data-window-content"),
          previous = adjacentElement(node, -1);
        const owner = ownerId
          ? byId.get(ownerId)
          : attr(previous ?? {}, "data-shard") !== undefined
            ? previous
            : undefined;
        if (!owner) return { safe: false, reason: "inline-layout-owner-not-found" };
        const placement = JSON.parse(owner ? (attr(owner, "data-shard-placement") ?? "[]") : "[]");
        const placed = placeShardContent(body, placement),
          projected = await project(placed);
        if (!projected.safe) return projected;
        edits.push([
          loc.startTag.endOffset,
          loc.endTag.startOffset,
          JSON.stringify(projected.html).replaceAll("<", "\\u003c"),
        ]);
        if (owner) {
          editAttribute(owner, "data-shard-placement", null, edits);
          normalizeEstimate(owner, description(projected.html), edits);
        }
        count += projected.bindings;
      }
    }
    check();
    return { safe: true, html: applyEdits(source, edits), bindings: count };
  }
  function description(source) {
    const bytes = Buffer.byteLength(source);
    return {
      bytes,
      estimatedHeight: Math.max(120, Math.round(inlineAppShardEstimatedHeight(source) ?? bytes / 36)),
    };
  }
  function normalizeEstimate(node, value, edits) {
    // These are the generated skeleton's estimates, not authored box styles.
    editAttribute(node, "data-shard-bytes", value.bytes, edits);
    if (/^min-height:\d+px;?$/u.test(attr(node, "style") ?? ""))
      editAttribute(node, "style", "min-height:" + value.estimatedHeight + "px", edits);
  }
  async function shard(digest, placement) {
    check();
    const key = JSON.stringify([digest, placement]);
    if (active.has(key)) throw Error("cyclic native layout input");
    active.add(key);
    try {
      const value = await session.node(
        "reading-native-shard",
        1,
        { version, digest, placement, node: process.versions.node, zlib: process.versions.zlib },
        [],
        async () => {
          work.nativeInputShardsComputed++;
          const bytes = await session.store.get(digest);
          if (!bytes) throw Error("Missing native layout source " + digest);
          const source = gunzipSync(unwrapPayload(bytes), { maxOutputLength: 64 * 1024 ** 2 }).toString(
            "utf8",
          );
          // Placement is in the original UTF-16 source coordinate space. Apply it
          // before removing metadata; reusing old offsets after projection is wrong.
          const result = await project(placeShardContent(source, placement));
          if (!result.safe) return result;
          const encoded = wrapPayload(gzipSync(Buffer.from(result.html), { level: 6, mtime: 0 }));
          return {
            safe: true,
            digest: await session.store.put(encoded),
            bindings: result.bindings,
            ...description(result.html),
          };
        },
        {
          signal,
          onCache: (row) => {
            if (row.status === "reused") work.nativeInputShardsReused++;
          },
          restore: async (value) =>
            value?.safe === false ||
            (value?.safe === true &&
              hashPattern.test(value.digest) &&
              Boolean(await session.store.get(value.digest))),
        },
      );
      return value.value;
    } finally {
      active.delete(key);
    }
  }
  const result = await project(html, true);
  check();
  if (!result.safe) return { html, status: "original", reason: result.reason, work };
  work.nativeInputBindings = result.bindings;
  return { html: result.html, status: "projected", work };
}
