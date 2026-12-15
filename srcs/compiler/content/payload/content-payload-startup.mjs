import { gunzipSync } from "node:zlib";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";

// The range writer normally uses 32-way, 32 KiB pages. Four entry levels
// cover the current large book's first layout path without making bootstrap
// work grow with document size. Deeper paths keep ordinary demand lookup.
const entryLevels = 4;

/** Supply physical addresses for a bounded entry neighbourhood. Only the
 * leftmost path is opened; sibling references come from its authenticated
 * branch pages, without opening their rows, content or field directories. */
export async function contentPayloadStartup(store, html, signal) {
  const references = new Set(),
    ownerKeys = new Set(),
    include = (reference) => {
      if (reference.inline === undefined && reference.file === logicalAddressFile(reference.digest))
        references.add(reference.digest);
    },
    inlineOwners = async (page) => {
      signal?.throwIfAborted();
      if (page.rows) {
        for (const row of page.rows) ownerKeys.add(row.value.key);
        return;
      }
      for (const child of page.children ?? (page.source ? [page.source] : [])) {
        if (child.inline === undefined) continue;
        await inlineOwners(await readStoredLogicalRange(store, child, signal));
      }
    },
    inlineStructure = async (page) => {
      signal?.throwIfAborted();
      if (page.rows) {
        for (const { value } of page.rows) {
          const node = value.node;
          if (
            !node ||
            typeof node === "string" ||
            node.component ||
            node.layoutRoot ||
            node.presentation?.mount === "component" ||
            !["element", "fragment", "shard"].includes(node.type) ||
            !node.children.count
          )
            continue;
          include(node.children);
          if (node.children.inline !== undefined)
            await inlineStructure(await readStoredLogicalRange(store, node.children, signal));
        }
        return;
      }
      for (const child of page.children ?? (page.source ? [page.source] : [])) {
        include(child);
        if (child.inline !== undefined)
          await inlineStructure(await readStoredLogicalRange(store, child, signal));
      }
    };
  for (const match of html.matchAll(
    /<script\b[^>]*\bid="airi-logical-document"[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const manifest = JSON.parse(match[1]);
    if (manifest.version !== 2) continue;
    for (const [kind, root] of [
      ["layout", manifest.layout],
      ["geometry", manifest.geometry],
    ]) {
      if (!root) continue;
      let reference = root,
        entry,
        branch;
      for (let level = 0; level < entryLevels; level++) {
        signal?.throwIfAborted();
        include(reference);
        const page = await readStoredLogicalRange(store, reference, signal),
          children = page.children ?? (page.source ? [page.source] : []);
        entry = page;
        for (const child of children) include(child);
        if (!children.length) break;
        branch = page;
        reference = children[0];
      }
      // These leaves already travel inside the deepest opened entry branch.
      // Authenticate their inline bytes, without opening external siblings.
      if (kind === "layout") await inlineOwners(branch ?? entry);
    }
    if (manifest.nativeWindow === 1) {
      // The standalone article already opens without its body directory. Its
      // left entry pages declare structural ancestors that are outside local
      // contribution groups. Inline shells expose their child references;
      // native formatting roots and component bodies remain demand work.
      signal?.throwIfAborted();
      const bytes = await (store.getAuthenticated?.(manifest.root) ?? store.get(manifest.root)),
        article = JSON.parse(gunzipSync(unwrapPayload(bytes)));
      let reference = article.children;
      for (let level = 0; level < entryLevels; level++) {
        signal?.throwIfAborted();
        include(reference);
        const page = await readStoredLogicalRange(store, reference, signal);
        await inlineStructure(page);
        const children = page.children ?? (page.source ? [page.source] : []);
        if (!children.length) break;
        reference = children[0];
      }
    }
  }
  return { references, ownerKeys };
}

/** The completed physical table certifies both current descriptors and absent
 * groups. Only owners from the bounded layout entry above acquire hints. */
export function contentPayloadStartupMounts(database, index, ownerKeys, signal) {
  const select = database.prepare("SELECT body FROM mount_groups WHERE key=?"),
    entries = [];
  for (const key of ownerKeys) {
    signal?.throwIfAborted();
    entries.push([key, select.get(key)?.body ?? null]);
  }
  return entries.length ? { root: index.root.ref, entries } : undefined;
}
