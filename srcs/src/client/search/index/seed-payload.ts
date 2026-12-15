import { inflate } from "./inflate";
import { loadPayload } from "../../resources/payloads";
import { SharedReads } from "../../resources/shared-read";
import type { PayloadDirectory } from "../../resources/payload-directory";
import { checkSeedTreeNode } from "../../../shared/search/search-seed-tree.mjs";
import type { Segment } from "../engine/types";
import { searchFoldProofValid } from "../../../shared/search/search-projection.mjs";

/** Restore only this source's shared proof table after its ordinary metadata
 * and leaf byte counts have been authenticated. Rows keep the same public
 * owner proof; no candidate document or ancestor is read to expand it. */
export function seedFoldProofs(seed: { foldProofs?: unknown }) {
  const table = seed.foldProofs as { version?: unknown; values?: Segment["folds"][] } | undefined;
  if (
    table !== undefined &&
    (table?.version !== 1 ||
      !Array.isArray(table.values) ||
      Object.keys(table).some((key) => !["version", "values"].includes(key)) ||
      table.values.some((proof) => !searchFoldProofValid(proof)))
  )
    throw Error("搜索折叠依赖表无效");
  return <T extends { folds?: Segment["folds"]; foldProof?: unknown }>(input: T): T => {
    if (input.foldProof === undefined) return input;
    if (
      !table ||
      input.folds !== undefined ||
      !Number.isSafeInteger(input.foldProof) ||
      (input.foldProof as number) < 0 ||
      (input.foldProof as number) >= table.values!.length
    )
      throw Error("搜索折叠依赖引用无效");
    const { foldProof, ...row } = input;
    return { ...row, folds: table.values![foldProof as number] } as T;
  };
}

export type SeedTextLeaf = {
  url: string;
  direct?: true;
  ref: { body: string; count: number; bytes: number; height: number };
  from: number;
};
export type SeedTextReference = { leaf: SeedTextLeaf; slot: number };
const origins = new WeakMap<object, SeedTextReference>();
export const seedTextReference = (row: object) => origins.get(row);
const CACHE_BYTES = 2 * 1024 ** 2;
export const retainSeedTextReference = (row: object, reference: SeedTextReference) => {
  // Refer only to leaves that fit the ordinary decoded working set. Retaining
  // a huge field in the existing payload avoids decompressing that uncached
  // field again for each visible occurrence; giant fields still need a model adapter.
  if ((reference.leaf.ref.bytes + reference.leaf.ref.count + 256) * 2 <= CACHE_BYTES)
    origins.set(row, reference);
};
const decoded = new Map<string, { value: unknown; bytes: number }>();
const pending = new SharedReads<{ value: unknown; bytes: number }>();
const validated = new WeakMap<object, string>();
let residentBytes = 0;
addEventListener("pagehide", () => {
  decoded.clear();
  residentBytes = 0;
});

/** Search scanning and result text use the same authenticated compressed
 * resource channel. Only decoded pages fitting the byte budget are retained. */
export async function readSeedPayload(
  url: string,
  digest: string,
  signal: AbortSignal,
  directory?: PayloadDirectory | null,
  prepared?: Uint8Array,
): Promise<unknown> {
  signal.throwIfAborted();
  const key = JSON.stringify([url, digest]),
    known = decoded.get(key);
  if (known) {
    decoded.delete(key);
    decoded.set(key, known);
    return known.value;
  }
  const entry = await pending.read(key, signal, async (lifetime) => {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(
      // A cold query must not queue behind unrelated reader/cache writes.
      // Race the same authenticated bytes from persistent and HTTP caches,
      // as logical range reads already do; cancellation remains shared.
      await inflate(prepared ?? (await loadPayload(url, digest, lifetime, directory, "parallel")), lifetime),
    );
    lifetime.throwIfAborted();
    return { value: JSON.parse(raw) as unknown, bytes: raw.length * 2 + 128 };
  });
  signal.throwIfAborted();
  if (entry.bytes <= CACHE_BYTES && !decoded.has(key)) {
    decoded.set(key, entry);
    residentBytes += entry.bytes;
    while (residentBytes > CACHE_BYTES) {
      const first = decoded.keys().next().value!;
      residentBytes -= decoded.get(first)!.bytes;
      decoded.delete(first);
    }
  }
  return entry.value;
}

export async function readSeedText(
  reference: SeedTextReference,
  id: string,
  owner: string | undefined,
  signal: AbortSignal,
  directory?: PayloadDirectory | null,
): Promise<Pick<Segment, "txt" | "a">> {
  const { leaf, slot } = reference,
    value = await readSeedPayload(leaf.url, leaf.ref.body, signal, leaf.direct ? null : directory);
  const identity = JSON.stringify([leaf.ref, leaf.from]);
  if (!value || typeof value !== "object") throw Error("搜索原文页无效");
  if (validated.get(value) !== identity) {
    checkSeedTreeNode(value, leaf.ref, leaf.from);
    validated.set(value, identity);
  }
  const page = value as { rows?: { id: string; o?: string; txt: string; a?: number[] }[] };
  if (!Number.isSafeInteger(slot) || slot < 0 || !page.rows || slot >= page.rows.length)
    throw Error("搜索原文位置无效");
  const row = page.rows[slot];
  if (row.id !== id || row.o !== owner) throw Error("搜索原文与结果身份不一致");
  return { txt: row.txt, a: row.a };
}
