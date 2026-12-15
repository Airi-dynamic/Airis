import { createMinimapNativeSandbox } from "./minimap-native-sandbox";
import { ASYNC_LAYOUT_SELECTOR, containsLayoutOwner } from "../../reading/layout/layout-participants";
import {
  mountReadingFragment,
  type createReadingFragmentTree,
  type ReadingLiveFragment,
  type ReadingRenderResource,
  type ReadingRenderProfile,
} from "../../reading/windows/reading-render-fragment";
import { namespaceMirror } from "./minimap-dom-ids";
import { canonicalizeOwnershipLinkEdges } from "../../reader/navigation/ownership-links";
import { nativeFontDependencies } from "./minimap-font-dependencies";
import {
  createReadingFragmentBatchItem,
  attachReadingFragmentBatch,
  readyReadingFragmentBatch,
  layoutReadingFragmentBatch,
  readReadingFragmentBatchMetrics,
  commitReadingFragmentBatch,
  collectReadingFragmentBatch,
} from "../../reading/windows/reading-render-fragment";

type FontPlan = Parameters<typeof nativeFontDependencies>[1];
type LayoutJob = { resource: ReadingRenderResource; profile: ReadingRenderProfile; proofTicket?: number };
type NativeSandbox = ReturnType<typeof createMinimapNativeSandbox>;
type ProofTree = {
  resource: ReadingRenderResource;
  profile: ReadingRenderProfile;
  item: ReturnType<typeof createReadingFragmentBatchItem>;
  sandbox: NativeSandbox;
};
let sandbox: ReturnType<typeof createMinimapNativeSandbox> | undefined,
  live: ReadingLiveFragment | undefined,
  lifetime = new AbortController();
const batchSandboxes: ReturnType<typeof createMinimapNativeSandbox>[] = [];
const occupiedSandboxes = new Set<NativeSandbox>(),
  proofTrees = new Map<number, ProofTree>();
let nextProofTicket = 0;
const scope = () => (sandbox ??= createMinimapNativeSandbox());
const acquireBatchSandbox = (css: string) => {
  let current = batchSandboxes.find((value) => !occupiedSandboxes.has(value));
  if (!current) {
    current = createMinimapNativeSandbox(css, { sharedStyles: true });
    batchSandboxes.push(current);
  }
  occupiedSandboxes.add(current);
  return current;
};
const sameProfile = (a: ReadingRenderProfile, b: ReadingRenderProfile) =>
  a.width === b.width &&
  a.theme === b.theme &&
  ["fontScale", "codeFontScale", "dslFontScale"].every(
    (name) => a[name as keyof ReadingRenderProfile] === b[name as keyof ReadingRenderProfile],
  );
function releaseProofTrees() {
  for (const { item, sandbox } of proofTrees.values()) {
    item.dispose();
    occupiedSandboxes.delete(sandbox);
  }
  proofTrees.clear();
}

/** Proof already needs this native tree. Keep only safe bounded islands until
 * the host knows the precise layout key; a layout hit never renders the tree. */
function retainProofTree(
  resource: ReadingRenderResource,
  profile: ReadingRenderProfile,
  tree: ReturnType<typeof createReadingFragmentTree>,
  styles: FontPlan,
  boundaries: FontPlan,
  css: string,
) {
  if (
    css !== scope().css ||
    [profile.fontScale, profile.codeFontScale ?? 1, profile.dslFontScale ?? 1].some((value) => value !== 1) ||
    containsLayoutOwner(tree.article, ASYNC_LAYOUT_SELECTOR) ||
    tree.host.querySelector("style,link,img")
  )
    return null;
  const item = createReadingFragmentBatchItem(resource, profile, lifetime.signal, tree);
  let current: NativeSandbox | undefined;
  try {
    current = acquireBatchSandbox(css);
    current.configure(profile);
    current.body.append(item.host);
    const fonts = nativeFontDependencies(item.host, styles),
      boundary = nativeFontDependencies(item.host, boundaries),
      ticket = ++nextProofTicket;
    proofTrees.set(ticket, { resource, profile, item, sandbox: current });
    return { fonts, boundary, ticket };
  } catch (error) {
    item.dispose();
    if (current) occupiedSandboxes.delete(current);
    throw error;
  }
}

function takeProofTree(job: LayoutJob) {
  const ticket = job.proofTicket,
    value = ticket === undefined ? undefined : proofTrees.get(ticket);
  if (!value) return undefined;
  proofTrees.delete(ticket!);
  // Resident descriptors retain their identity; an explicit CDP resend creates
  // a new object and must still match every byte of the complete descriptor.
  // A ticket alone never authenticates a replacement resource or its controls.
  if (
    sameProfile(value.profile, job.profile) &&
    (value.resource === job.resource || JSON.stringify(value.resource) === JSON.stringify(job.resource))
  )
    return value;
  value.item.dispose();
  occupiedSandboxes.delete(value.sandbox);
  return undefined;
}

/** Each fragment keeps its own shadow tree and original stylesheet cascade.
 * All attaches precede font/geometry reads; optical and text layout group their
 * existing read/write phases. Complex components retain their owning renderer. */
async function renderMany(jobs: LayoutJob[], styles: FontPlan) {
  const css = scope().css,
    signal = lifetime.signal,
    values = new Array<Awaited<ReturnType<typeof minimapNativeLayout.render>>>(jobs.length);
  const prepared: {
      i: number;
      job: LayoutJob;
      item: ReturnType<typeof createReadingFragmentBatchItem>;
      sandbox?: ReturnType<typeof createMinimapNativeSandbox>;
      proofTreeReused?: boolean;
    }[] = [],
    fallback: { i: number; job: LayoutJob }[] = [];
  let failure: unknown,
    failed = false;
  const errors: unknown[] = [];
  live?.dispose();
  live = undefined;
  try {
    for (const [i, job] of jobs.entries()) {
      const retained = takeProofTree(job),
        item = retained?.item ?? createReadingFragmentBatchItem(job.resource, job.profile, signal);
      // Root-local styles may affect their native components and keep the same
      // single-owner setup/cleanup as interactive and procedural fragments.
      if (containsLayoutOwner(item.article, ASYNC_LAYOUT_SELECTOR) || item.host.querySelector("style,link")) {
        item.dispose();
        if (retained) occupiedSandboxes.delete(retained.sandbox);
        fallback.push({ i, job });
      } else prepared.push({ i, job, item, sandbox: retained?.sandbox, proofTreeReused: !!retained });
    }
    for (const row of prepared) {
      // Reuse empty islands across bounded waves. Their stylesheet and copied
      // author environment stay owned by this source page, just like scope().
      row.sandbox ??= acquireBatchSandbox(css);
      row.sandbox.configure(row.job.profile);
      attachReadingFragmentBatch(row.item, row.sandbox.body);
    }
    await readyReadingFragmentBatch(
      prepared.map((row) => row.item),
      signal,
    );
    await layoutReadingFragmentBatch(
      prepared.map((row) => row.item),
      signal,
    );
    const metrics = prepared.map((row) => readReadingFragmentBatchMetrics(row.item));
    for (const row of prepared) commitReadingFragmentBatch(row.item);
    const fragments = prepared.map((row, i) => collectReadingFragmentBatch(row.item, metrics[i]));
    for (const fragment of fragments) {
      fragment.element.style.position = "absolute";
      fragment.element.style.left = "0";
      fragment.element.style.top = -fragment.origin + "px";
      canonicalizeOwnershipLinkEdges(fragment.element);
      namespaceMirror(fragment.element, true);
    }
    for (const [i, row] of prepared.entries()) {
      const fragment = fragments[i];
      values[row.i] = Object.assign(
        {
          fontDependencies: nativeFontDependencies(fragment.element, styles),
          markup: fragment.element.outerHTML,
          height: fragment.height,
          origin: fragment.origin,
          box: fragment.box,
          shards: fragment.shards,
          components: fragment.components,
          headings: fragment.headings,
          subflows: fragment.subflows,
        },
        row.proofTreeReused ? { proofTreeReused: true } : {},
      );
    }
  } catch (error) {
    failure = error;
    failed = true;
  } finally {
    for (const row of prepared) {
      try {
        row.item.dispose();
      } catch (error) {
        errors.push(error);
      }
      if (row.sandbox) occupiedSandboxes.delete(row.sandbox);
    }
  }
  if (failed) throw failure;
  if (errors.length) throw new AggregateError(errors, "Native layout batch cleanup failed");
  for (const { i, job } of fallback) {
    signal.throwIfAborted();
    values[i] = await minimapNativeLayout.render(job.resource, job.profile, styles);
  }
  return values;
}
export const minimapNativeLayout = {
  context() {
    return { css: scope().css };
  },
  renderMany,
  retainProofTree,
  releaseProofTrees,
  async render(resource: ReadingRenderResource, profile: ReadingRenderProfile, styles: FontPlan) {
    const current = scope();
    current.configure(profile);
    live?.dispose();
    live = await mountReadingFragment(resource, profile, lifetime.signal, new Map(), undefined, current.body);
    live.element.style.position = "absolute";
    live.element.style.left = "0";
    live.element.style.top = -live.origin + "px";
    canonicalizeOwnershipLinkEdges(live.element);
    namespaceMirror(live.element, true);
    return {
      fontDependencies: nativeFontDependencies(live.element, styles),
      markup: live.element.outerHTML,
      height: live.height,
      origin: live.origin,
      box: live.box,
      shards: live.shards,
      components: live.components,
      headings: live.headings,
      subflows: live.subflows,
    };
  },
  dispose() {
    lifetime.abort();
    live?.dispose();
    live = undefined;
    releaseProofTrees();
    for (const current of batchSandboxes) current.dispose();
    batchSandboxes.length = 0;
    occupiedSandboxes.clear();
    sandbox?.dispose();
    sandbox = undefined;
    lifetime = new AbortController();
  },
};
declare global {
  interface Window {
    minimapNativeLayout: typeof minimapNativeLayout;
  }
}
window.minimapNativeLayout = minimapNativeLayout;
