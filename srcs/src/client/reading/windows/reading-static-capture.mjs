import { measureVirtualBox, applyVirtualBox, releaseVirtualBox } from "../../virtual/virtual-box";
import { placeShardContent } from "../../../shared/wire/shard-placement.mjs";
import { initCustomBlockTextLayout } from "../../figures/layout/custom-block-text-layout";
import { prepareReaderTypography } from "../../reader/preferences/reader-typography";
import { initNumericLayouts, disposeNumericLayouts } from "../../figures/layout/numeric-layout";
import { initChains, disposeChains } from "../../figures/chain";
import {
  initOwnershipLinks,
  disposeOwnershipLinks,
  flushPendingOwnershipLayouts,
} from "../../reader/navigation/ownership-links";
import { waitForDslLayout, collectDslLayoutIssues } from "../../dsl/dsl-lifecycle";
import { waitForLayoutFonts } from "../layout/layout-font-readiness";
import { readingFontSignature } from "./reading-render-native";
import { DEFAULTS } from "../../reader/preferences/defaults";
import { readingComponentScales } from "../layout/reading-presentation";
import { prepareCodeProjections, CODE_PROJECTION_CSS } from "../../code/code-projection.mjs";
import { initContextNavigation } from "../../reader/navigation/context-navigation";
import { createReadingSkeletonWindow } from "./reading-skeleton-window";
window.__airiReadingStaticCapture = true;
const work = (window.__airiReadingCosts = {}),
  stamp = (key, at) => {
    work[key] = (work[key] ?? 0) + performance.now() - at;
  };
const hasVisible = (root, selector) =>
  [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)].some(
    (node) => node.getClientRects().length > 0,
  );
const article = document.querySelector(".content"),
  roots = [...article.querySelectorAll("[data-shard]")].filter(
    (root) => !root.closest("[hidden],details:not([open])"),
  ),
  live = new Set(),
  unmeasured = new Set(),
  shards = new Map(),
  headingHeights = new Map(),
  components = new Map();
const headings = [...article.querySelectorAll("[data-rich-heading]")].filter(
    (el) => !el.closest("[hidden],details:not([open])"),
  ),
  activeHeadings = new Set(),
  anchorHeadings = [...article.querySelectorAll("h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]")].filter(
    (el) => !el.closest("[hidden],details:not([open])"),
  );
function reserveHeading(el, height) {
  const style = getComputedStyle(el),
    inset =
      style.boxSizing === "border-box"
        ? 0
        : ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
            (sum, key) => sum + (parseFloat(style[key]) || 0),
            0,
          );
  el.style.minHeight = Math.max(0, height - inset) + "px";
}
let headingEntries;
function windowNodes(nodes, from, to) {
  if (window.__airiReadingWindowSkeleton) nodes = nodes.filter((node) => node.isConnected);
  let lo = 0,
    hi = nodes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nodes[mid].getBoundingClientRect().bottom < from) lo = mid + 1;
    else hi = mid;
  }
  const result = [];
  for (let i = lo; i < nodes.length; i++) {
    const rect = nodes[i].getBoundingClientRect();
    if (rect.top > to) break;
    if (rect.height && rect.bottom >= from) result.push(nodes[i]);
  }
  return result;
}
const rootIndex = new Map(roots.map((root, index) => [root, index])),
  rasterSources = new Map(),
  anchorOffsets = new Map(),
  rasterEligible = new WeakSet();
window.__airiReadingRasterSources = rasterSources;
const prefetch = (root) => {
  const index = rootIndex.get(root);
  if (index !== undefined) window.__airiReadingPrefetch?.(roots.slice(index, index + 16));
};
const marker = document.getElementById("airi-rich-headings");
const headingReady = marker?.dataset.shardDigest
  ? (window.__airiReadingRead
      ? window.__airiReadingRead(marker, true)
      : fetch("/json/" + marker.dataset.shardDigest).then((r) => r.json())
    ).then((value) => (headingEntries = value.entries))
  : Promise.resolve();
for (const [key, value] of [
  ["--topbar-h", DEFAULTS.metrics.topbarH],
  ["--rail-w", DEFAULTS.metrics.railW],
  ["--thumb-min", DEFAULTS.metrics.thumbMinH],
])
  document.documentElement.style.setProperty(key, value + "px");
const codeStyle = document.createElement("style");
codeStyle.textContent = CODE_PROJECTION_CSS;
document.head.append(codeStyle);
prepareCodeProjections(article);
initContextNavigation(article);
async function warmHeadings(from, height) {
  await headingReady;
  const origin = article.getBoundingClientRect().top + scrollY;
  const nearby = windowNodes(headings, origin + from - scrollY - 512, origin + from + height - scrollY + 512);
  // Hydrate the whole bounded group before reading any native geometry.
  for (const heading of nearby)
    if (heading.dataset.richHeadingReady !== "1") {
      const entry = headingEntries?.[Number(heading.dataset.richHeading)],
        placeholder = heading.querySelector("[data-rich-heading-placeholder]");
      if (entry && placeholder) {
        placeholder.outerHTML = entry[1];
        heading.style.removeProperty("min-height");
        heading.dataset.richHeadingReady = "1";
        activeHeadings.add(heading);
      }
    }
  for (const heading of nearby)
    if (heading.dataset.richHeadingReady === "1") {
      headingHeights.set(heading.id, heading.getBoundingClientRect().height);
      activeHeadings.add(heading);
    }
  const retiring = [];
  for (const heading of activeHeadings) {
    if (!heading.isConnected) continue;
    const r = heading.getBoundingClientRect(),
      top = r.top + scrollY - origin;
    if (top + r.height < from - 1024 || top > from + height + 1024) {
      const main = heading.querySelector(":scope>.section-heading-main"),
        style = getComputedStyle(heading),
        inset =
          style.boxSizing === "border-box"
            ? 0
            : ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
                (sum, key) => sum + (parseFloat(style[key]) || 0),
                0,
              );
      retiring.push({ heading, main, height: Math.max(0, r.height - inset) });
    }
  }
  if (!window.__airiReadingRetainFlow)
    for (const { heading, main, height } of retiring) {
      if (main) {
        heading.style.minHeight = height + "px";
        main.replaceChildren();
        main.setAttribute("data-rich-heading-placeholder", "");
        delete heading.dataset.richHeadingReady;
      }
      activeHeadings.delete(heading);
    }
}

const settleStaticLayouts = async (root) => {
  // Initializers already await fonts and publish their layout commit. Static
  // capture has no user-driven animations. Flush queued ownership work, force
  // native flow once, and wait only for participants that remain pending.
  await waitForLayoutFonts(root);
  flushPendingOwnershipLayouts();
  const issues = collectDslLayoutIssues(root);
  if (issues.failed.length) throw Error("Static DSL layout failed (" + issues.failed.length + ")");
  if (issues.pending.length) await waitForDslLayout(root);
};
const has = (root, selector) => root.matches(selector) || root.querySelector(selector);
async function mountBatch(pending) {
  const last = rootIndex.get(pending.at(-1));
  if (last !== undefined) prefetch(roots[last + 1]);
  let at = performance.now();
  // Load one bounded group before mutating flow. Native font/layout work then
  // sees all insertions together instead of one forced page layout per shard.
  const rows = await Promise.all(
    pending.map(async (root) => {
      const prepared = window.__airiReadingUsePrepared
        ? await window.__airiReadingReadPrepared?.(root)
        : undefined;
      if (prepared !== undefined) return { root, text: prepared, prepared: true };
      const inline = root.nextElementSibling;
      const text = inline?.matches("[data-window-content]")
        ? JSON.parse(inline.textContent)
        : await (window.__airiReadingRead
            ? window.__airiReadingRead(root, false)
            : fetch("/shard/" + root.dataset.shardDigest).then((r) => {
                if (!r.ok) throw Error("Missing screenshot shard");
                return r.text();
              }));
      return { root, text };
    }),
  );
  stamp("load", at);
  at = performance.now();
  for (const { root, text, prepared } of rows) {
    // Calibration already committed this exact DOM and its flow box. Keep the
    // native placeholder during the pixel pass; inject the committed DOM only
    // into the inert SVG scene. Missing cache entries take the full native path.
    if (
      window.__airiReadingRasterProxies &&
      prepared &&
      rasterEligible.has(root) &&
      shards.has(root.id || root.dataset.shard) &&
      anchorOffsets.has(root)
    ) {
      rasterSources.set(root, text);
      continue;
    }
    root.dataset.readingRenderSandbox = "";
    releaseVirtualBox(root);
    root.innerHTML = prepared ? text : placeShardContent(text, root.dataset.shardPlacement);
    window.__airiReadingApplyState?.(root);
    root.style.minHeight = "";
    live.add(root);
    unmeasured.add(root);
    if (!prepared) prepareCodeProjections(root);
    else root.querySelectorAll(".ctx-stage-nav").forEach((nav) => nav.remove());
    article.dispatchEvent(new CustomEvent("airi:content-materialized", { detail: { root } }));
  }
  stamp("insert", at);
  at = performance.now();
  article.getBoundingClientRect();
  stamp("fontLayout", at);
  at = performance.now();
  await waitForLayoutFonts(article);
  stamp("fonts", at);
  at = performance.now();
  // Read visibility before any DSL initializer writes layout. Interleaving
  // these reads with concurrent graph commits forced a page reflow per root.
  const fresh = rows
    .filter((row) => !row.prepared)
    .map((row) => ({
      ...row,
      diagram: hasVisible(row.root, "[data-diagram]"),
      visual: hasVisible(
        row.root,
        ".callchain,.filetree,.ownership,.timeline,.swimlane,.gauge,.bl-bit-layout,.bl-group,[data-chain],.own-canvas.has-links,[data-diagram]",
      ),
    }));
  if (fresh.some(({ root }) => has(root, ".callchain,.filetree,.ownership,.timeline,.swimlane")))
    await initCustomBlockTextLayout(article, { once: true, roots: fresh.map((row) => row.root) });
  await Promise.all(
    fresh.map(async ({ root, diagram, visual }) => {
      if (has(root, ".gauge,.bl-bit-layout,.bl-group")) await initNumericLayouts(root);
      if (has(root, "[data-chain]")) await initChains(root);
      if (has(root, ".own-canvas.has-links")) initOwnershipLinks(root);
      if (diagram) await window.__airiDiagramMount?.(root);
      if (visual) await settleStaticLayouts(root);
      prepareReaderTypography(root);
    }),
  );
  stamp("dsl", at);
  // Nested diagram/Context paint depends on native clipping of its internal
  // boxes. Keep that path until its scene model is independently exact; plain
  // flow and code shards can already reuse their entire committed boundary.
  for (const { root } of fresh)
    if (!has(root, ".custom-block,.source-context,svg,canvas")) rasterEligible.add(root);
  // Save only after participants commit. Runtime scene preparation also keeps
  // plain shards; the bounded compressed cache may decline any individual item.
  if (window.__airiReadingStorePrepared)
    for (const { root } of fresh)
      if (
        window.__airiReadingCacheAll ||
        has(
          root,
          ".callchain,.filetree,.ownership,.timeline,.swimlane,.gauge,.bl-bit-layout,.bl-group,[data-chain],[data-diagram]",
        )
      )
        await window.__airiReadingStorePrepared(root);
}
const resident = [...article.querySelectorAll(".custom-block,.source-context")].filter(
    (el) => !el.closest("[data-shard]"),
  ),
  prepared = new WeakSet(),
  residents = new Map();
// Binary search disjoint flow roots, then visit only their bounded descendants.
// Nested blocks keep their original resident indices and initialization order.
const residentRoots = [],
  residentGroups = new Map(),
  residentOwner = new Map();
for (let index = 0; index < resident.length; index++) {
  const el = resident[index],
    parent = el.parentElement?.closest(".custom-block,.source-context"),
    owner = residentOwner.get(parent) ?? el;
  residentOwner.set(el, owner);
  if (owner === el) {
    residentRoots.push(el);
    residentGroups.set(el, []);
  }
  residentGroups.get(owner).push(index);
}
// A shrinking preceding window can move an unvisited resident behind the
// scan. Keep explicit completion, excluding initially hidden fold content.
const pendingResidentRoots = new Set(residentRoots.filter((el) => el.getClientRects().length));
async function warmResidents(from, height) {
  const origin = article.getBoundingClientRect().top + scrollY;
  const groups = windowNodes(
    residentRoots,
    origin + from - scrollY - 512,
    origin + from + height - scrollY + 512,
  );
  const visible = [];
  // Read the complete bounded window before a component mutates its columns.
  // Parent entries own their nested DSLs; preserve that ownership while batching
  // independent roots into the same typography and native-layout commit.
  for (const group of groups)
    for (const i of residentGroups.get(group)) {
      const el = resident[i],
        r = el.getBoundingClientRect(),
        y = r.top + scrollY - origin;
      if (y + r.height < from - 512 || y > from + height + 512) continue;
      visible.push({ i, el });
    }
  const fresh = [],
    owners = new Set();
  for (const { el } of visible) {
    if (prepared.has(el)) continue;
    let nested = false;
    for (let p = el.parentElement; p && p !== article; p = p.parentElement)
      if (owners.has(p)) {
        nested = true;
        break;
      }
    if (nested) continue;
    owners.add(el);
    fresh.push({
      el,
      diagram: hasVisible(el, "[data-diagram]"),
      visual: hasVisible(
        el,
        ".callchain,.filetree,.ownership,.timeline,.swimlane,.gauge,.bl-bit-layout,.bl-group,[data-chain],.own-canvas.has-links,[data-diagram]",
      ),
    });
  }
  for (const { el } of fresh) el.dataset.readingRenderSandbox = "";
  if (fresh.some(({ el }) => has(el, ".callchain,.filetree,.ownership,.timeline,.swimlane")))
    await initCustomBlockTextLayout(article, { once: true, roots: fresh.map((row) => row.el) });
  await Promise.all(
    fresh.map(async ({ el, diagram, visual }) => {
      if (has(el, ".gauge,.bl-bit-layout,.bl-group")) await initNumericLayouts(el);
      if (has(el, "[data-chain]")) await initChains(el);
      if (has(el, ".own-canvas.has-links")) initOwnershipLinks(el);
      if (diagram) await window.__airiDiagramMount?.(el);
      if (visual) await settleStaticLayouts(el);
      prepareReaderTypography(el);
    }),
  );
  for (const { el } of fresh) {
    prepared.add(el);
    pendingResidentRoots.delete(el);
    for (const child of el.querySelectorAll(".custom-block,.source-context")) prepared.add(child);
  }
  for (const { i, el } of visible) residents.set(i, el.getBoundingClientRect().height);
  return fresh.length;
}
window.restoreReadingCapture = (seed) => {
  for (const [id, heights] of seed.components ?? []) components.set(id, heights);
  for (const [id, box] of seed.shards ?? []) {
    const root = document.getElementById(id);
    if (root?.matches("[data-shard]")) {
      applyVirtualBox(root, box);
      root.replaceChildren();
      shards.set(id, box);
    }
  }
  for (const [id, height] of seed.headings ?? []) {
    const root = document.getElementById(id);
    if (root) {
      reserveHeading(root, height);
      headingHeights.set(id, height);
    }
  }
  for (const [i, height] of seed.residents ?? []) {
    const el = resident[i];
    if (el) {
      const style = getComputedStyle(el),
        inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
          (sum, key) => sum + (parseFloat(style[key]) || 0),
          0,
        );
      el.style.containIntrinsicSize = "auto " + Math.max(0, height - inset) + "px";
      residents.set(i, height);
    }
  }
};
const skeleton = window.__airiReadingWindowSkeleton
  ? createReadingSkeletonWindow(article, (node) => ![...live].some((root) => node.contains(root)))
  : null;
window.readReadingCaptureState = () => ({
  pendingResidentRoots: pendingResidentRoots.size,
  components: [...components],
  residents: [...residents],
  headings: [...headingHeights],
  shards: [...shards],
  rootBoxes: window.__airiReadingDebug
    ? [...article.children].map((node, index) => [
        node.id || node.dataset.readerSection || index,
        node.getBoundingClientRect().height,
        getComputedStyle(node).marginTop,
        getComputedStyle(node).marginBottom,
      ])
    : undefined,
});
window.settleReadingFlow = async () => {
  await settleStaticLayouts(article);
  article.getBoundingClientRect();
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
let frozenFlow = null;
window.freezeReadingFlow = async () => {
  await window.settleReadingFlow();
  // Font subsets loaded by later shards may have marked offscreen numeric
  // controllers dirty. Commit them now instead of letting scroll visibility
  // trigger their last typography pass in the middle of pixel capture.
  await initNumericLayouts(article);
  await window.settleReadingFlow();
  for (const root of live) {
    const id = root.id || root.dataset.shard;
    shards.set(id, measureVirtualBox(root));
    components.set(
      id,
      [...root.querySelectorAll(".custom-block,.source-context")].map(
        (el) => el.getBoundingClientRect().height,
      ),
    );
  }
  for (const heading of activeHeadings) {
    const style = getComputedStyle(heading),
      r = heading.getBoundingClientRect(),
      inset =
        style.boxSizing === "border-box"
          ? 0
          : ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
              (sum, key) => sum + (parseFloat(style[key]) || 0),
              0,
            );
    headingHeights.set(heading.id, Math.max(0, r.height - inset));
  }
  const box = article.getBoundingClientRect();
  const anchors = [...article.querySelectorAll("[id]")].flatMap((node) => {
    const r = node.getBoundingClientRect();
    return r.height ? [[node.id, r.top - box.top, r.height]] : [];
  });
  frozenFlow = {
    ...window.readReadingCaptureState(),
    componentScales: readingComponentScales(),
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    mapWidth: document.getElementById("reading-map")?.getBoundingClientRect().width ?? 0,
    left: box.left,
    top: box.top + scrollY,
    width: box.width,
    total: box.height,
    anchors,
    mounted: live.size,
    fontSignature: readingFontSignature(article),
  };
};
window.prepareReadingStrip = async (from, height, { measureOnly = false } = {}) => {
  if (frozenFlow)
    return {
      ...frozenFlow,
      anchors: measureOnly ? [] : frozenFlow.anchors.filter(([, y, h]) => y < from + height && y + h >= from),
    };
  const article = document.querySelector(".content");
  // Find the current bounded window in the resident skeleton. No pin-all path.
  let at = performance.now();
  skeleton?.update(from, height);
  stamp("skeleton", at);
  const origin = article.getBoundingClientRect().top + scrollY;
  scrollTo(0, Math.max(0, origin + from - 64));
  for (let pass = 0; pass <= roots.length + headings.length + residentRoots.length + 1; pass++) {
    at = performance.now();
    const restored = skeleton?.update(from, height) ?? 0;
    stamp("skeleton", at);
    at = performance.now();
    await warmHeadings(from, height);
    stamp("headings", at);
    at = performance.now();
    const residentChanges = await warmResidents(from, height);
    stamp("residents", at);
    const connected = window.__airiReadingWindowSkeleton ? roots.filter((root) => root.isConnected) : roots;
    let lo = 0,
      hi = connected.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (connected[mid].getBoundingClientRect().bottom + scrollY < origin + from - 512) lo = mid + 1;
      else hi = mid;
    }
    if (connected[lo]) prefetch(connected[lo]);
    let changed = residentChanges > 0;
    for (let i = lo; i < connected.length;) {
      const batch = [];
      while (i < connected.length && batch.length < 64) {
        const root = connected[i],
          r = root.getBoundingClientRect();
        if (r.top + scrollY > origin + from + height + 512) break;
        i++;
        if (
          r.height &&
          r.bottom + scrollY >= origin + from - 512 &&
          !root.childNodes.length &&
          !rasterSources.has(root)
        )
          batch.push(root);
      }
      if (!batch.length) break;
      await mountBatch(batch);
      changed = true;
    }
    if (!changed && !restored) break;
  }
  at = performance.now();
  await document.fonts.ready;
  for (const heading of activeHeadings) if (heading.isConnected) prepareReaderTypography(heading);
  stamp("fontReady", at);
  at = performance.now();
  const captureOrigin = article.getBoundingClientRect().top;
  const images = [...article.querySelectorAll("img")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.bottom >= captureOrigin + from - 512 && r.top < captureOrigin + from + height + 512;
  });
  // Browser lazy loading does not activate in an offscreen layout frame.
  // Start only the images belonging to this bounded capture strip.
  for (const image of images) image.loading = "eager";
  await Promise.all(
    images.map((e) =>
      e.decode().catch(() => {
        throw Error("Unresolved screenshot image " + e.src);
      }),
    ),
  );
  if (window.__airiReadingPixelSeams) {
    // ResizeObservers publish CSS geometry on the following animation frame.
    // Read only after the bounded window has survived two equal frames.
    let previous = "",
      stable = 0;
    for (let frame = 0; frame < 10 && stable < 2; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const key = [
        article.getBoundingClientRect().height,
        ...[...live].map((root) => root.getBoundingClientRect().height),
      ].join("/");
      stable = key === previous ? stable + 1 : 0;
      previous = key;
    }
    if (stable < 2) throw Error("Native reading layout did not settle");
  }
  stamp("images", at);
  at = performance.now();
  const rect = article.getBoundingClientRect(),
    top = rect.top + scrollY;
  scrollTo(0, Math.max(0, top + from - 64));
  const anchors = [];
  if (window.__airiReadingCacheAll)
    for (const root of unmeasured) {
      const base = root.getBoundingClientRect().top;
      anchorOffsets.set(
        root,
        [...root.querySelectorAll("[id]")].flatMap((el) => {
          const r = el.getBoundingClientRect();
          return r.height ? [[el.id, r.top - base, r.height]] : [];
        }),
      );
    }
  for (const [root] of rasterSources) {
    const r = root.getBoundingClientRect(),
      base = r.top + scrollY - top;
    if (!root.isConnected || !r.height || base + r.height < from - 512 || base > from + height + 512) {
      rasterSources.delete(root);
      continue;
    }
    if (!measureOnly)
      for (const [id, offset, h] of anchorOffsets.get(root) ?? []) {
        const y = base + offset;
        if (y < from + height && y + h >= from) anchors.push([id, y, h]);
      }
  }
  if (!measureOnly)
    for (const root of live)
      for (const el of root.querySelectorAll("[id]")) {
        const r = el.getBoundingClientRect(),
          y = r.top + scrollY - top;
        if (r.height && y < from + height && y + r.height >= from) anchors.push([el.id, y, r.height]);
      }
  if (!measureOnly)
    for (const el of [
      ...windowNodes(anchorHeadings, top + from - scrollY, top + from + height - scrollY),
      ...windowNodes(roots, top + from - scrollY, top + from + height - scrollY),
    ]) {
      const r = el.getBoundingClientRect(),
        y = r.top + scrollY - top;
      if (r.height && y < from + height && y + r.height >= from) anchors.push([el.id, y, r.height]);
    }
  const measured = window.__airiReadingRetainFlow
    ? []
    : [...live]
        .filter((root) => root.getBoundingClientRect().bottom + scrollY < top + from - 512)
        .map((root) => [root, measureVirtualBox(root)]);
  const evicting = new Map(measured);
  for (const root of live)
    if (unmeasured.has(root) || evicting.has(root)) {
      const id = root.id || root.dataset.shard;
      shards.set(id, evicting.get(root) ?? measureVirtualBox(root));
      components.set(
        id,
        [...root.querySelectorAll(".custom-block,.source-context")].map(
          (el) => el.getBoundingClientRect().height,
        ),
      );
      unmeasured.delete(root);
    }
  for (const [root, h] of measured) {
    article.dispatchEvent(new CustomEvent("airi:content-evicting", { detail: { root } }));
    window.__airiDiagramUnmount?.(root);
    disposeChains(root);
    disposeNumericLayouts(root);
    disposeOwnershipLinks(root);
    applyVirtualBox(root, h);
    root.replaceChildren();
    live.delete(root);
  }
  const box = article.getBoundingClientRect();
  stamp("geometry", at);
  work.calls = (work.calls ?? 0) + 1;
  return {
    pendingResidentRoots: pendingResidentRoots.size,
    componentScales: readingComponentScales(),
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    mapWidth: document.getElementById("reading-map")?.getBoundingClientRect().width ?? 0,
    ...(measureOnly ? {} : window.readReadingCaptureState()),
    left: box.left,
    top: box.top + scrollY,
    width: box.width,
    total: box.height,
    anchors,
    mounted: live.size,
    fontSignature: readingFontSignature(article),
  };
};
