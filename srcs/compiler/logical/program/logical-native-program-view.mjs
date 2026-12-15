import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { readNativeLogicalProgram } from "./logical-native-program-reader.mjs";
import { placeNativeUnitDelivery } from "../composition/logical-native-unit-placement.mjs";
import { nativeWebOffsets } from "./logical-native-fields.mjs";
import { ResidentCacheBudget } from "../../storage/cache/resident-cache-budget.mjs";
import { compilerResources } from "../../execution/execution-access.mjs";
import { searchOwnerInsertionId } from "../../../src/shared/search/search-owner-id.mjs";
import { nativeProgramStore } from "../../storage/native/native-program-storage.mjs";

/** Interpret an already lowered native program in one page. The traversal
 * owns only its open frontier; it never reconstructs an HTML5 tree or reads a
 * shard body in order to choose layout/component boundaries again. */
export async function openNativeLogicalProgram({
  store,
  reference,
  placement,
  firstShard = 0,
  nodeIdentity,
  signal,
}) {
  store = nativeProgramStore(store, reference, signal);
  const program = await readNativeLogicalProgram(store, reference, signal),
    records = new WeakMap(),
    parts = new Map(),
    coordinateOffsets = new Map(),
    pages = new Map(),
    pageBudget = new ResidentCacheBudget(
      Math.min(4 * 1024 ** 2, Math.floor(compilerResources().memoryBytes / 64)),
    ),
    read = async (ref) => {
      signal?.throwIfAborted();
      const cached = pages.get(ref.digest);
      if (cached) {
        cached.lease.touch();
        return cached.page;
      }
      const page = await readStoredLogicalRange(store, ref, signal),
        // This view alone borrows decoded pages. The global range reader keeps
        // returning independently mutable values; decoded residency accounts
        // for object/array overhead as well as the encoded strings.
        lease = pageBudget.claim(Buffer.byteLength(JSON.stringify(page)) * 4 + 256, () =>
          pages.delete(ref.digest),
        );
      if (lease) pages.set(ref.digest, { page, lease });
      return page;
    };
  const at = async (root, ordinal) => {
    for await (const { value } of logicalRangeRows(root, read, { from: ordinal, to: ordinal + 1, signal }))
      return value;
    throw Error("Native program instruction is unavailable");
  };
  const part = (ordinal) => {
    let pending = parts.get(ordinal);
    if (!pending) {
      pending = (async () => {
        const row = await at(program.parts, ordinal),
          placed = await placeNativeUnitDelivery({
            store,
            part: row.part,
            field: row.field,
            placement,
            signal,
          });
        const current = row.part.ordinal + firstShard;
        return {
          ...placed,
          original: row.part,
          part: { ...placed.part, ordinal: current, id: "airi-shard-" + current },
        };
      })();
      parts.set(ordinal, pending);
    }
    return pending;
  };
  const node = async (ordinal) => {
    signal?.throwIfAborted();
    const row = await at(program.nodes, ordinal),
      source = { ...row.source };
    if (source.attrs)
      source.attrs = placement.attributes(source.attrs.map((attribute) => ({ ...attribute })));
    if (row.stylesheet)
      source.value = (await placement.field(store, row.stylesheet, signal)).text.slice(7, -8);
    const fragments = [],
      aliases = new Set();
    if (row.fragments) {
      for await (const { value } of logicalRangeRows(row.fragments, read, { signal })) {
        const field = await placement.field(store, value, signal);
        fragments.push(field.text);
        for (const identity of field.identities) aliases.add(identity.value);
      }
      source.from = 0;
      source.to = fragments.reduce((length, value) => length + value.length, 0);
    }
    const delivery = row.part === null ? null : await part(row.part);
    if (delivery) {
      source.part = delivery.part;
      if (source.from !== undefined)
        source.from = delivery.part.from + delivery.offset(source.from - delivery.original.from);
      if (source.to !== undefined)
        source.to = delivery.part.from + delivery.offset(source.to - delivery.original.from);
    }
    if (source.logicalKind === "slice") {
      const from = row.source.from - delivery.original.from,
        to = row.source.to - delivery.original.from;
      for (const identity of delivery.identities)
        if (identity.from >= from && identity.to <= to) aliases.add(identity.value);
      const placedFrom = source.from - delivery.part.from,
        placedTo = source.to - delivery.part.from;
      for (const [at, text] of delivery.part.placement) {
        if (at < placedFrom || at >= placedTo) continue;
        const owner = searchOwnerInsertionId(text);
        if (owner) aliases.add(owner);
      }
    } else if (row.aliases)
      for await (const { value } of logicalRangeRows(row.aliases, read, { signal }))
        aliases.add(delivery && value === delivery.original.id ? delivery.part.id : placement.id(value));
    let metadata = row.metadata
      ? {
          ...row.metadata,
          ...(row.metadata.occurrence ? { occurrence: { ...row.metadata.occurrence } } : {}),
        }
      : undefined;
    if (metadata?.coordinate !== undefined) {
      if (!coordinateOffsets.has(metadata.coordinate))
        coordinateOffsets.set(
          metadata.coordinate,
          nativeWebOffsets(placement.edits(await at(program.coordinates, metadata.coordinate))),
        );
      metadata = {
        ...metadata,
        occurrence: {
          ...metadata.occurrence,
          local: coordinateOffsets.get(metadata.coordinate)(metadata.occurrence.local),
        },
      };
    }
    records.set(source, { row, aliases, fragments, metadata });
    return source;
  };
  const view = {
    root: await node(program.root),
    nativeText: program.nativeText,
    context: { ...program.context },
    policy: (source) => {
      const policy = records.get(source)?.row.policy;
      return policy
        ? { ...policy, ...(policy.presentation ? { presentation: { ...policy.presentation } } : {}) }
        : undefined;
    },
    identity: (source) => nodeIdentity?.(source, records.get(source)?.metadata),
    async *children(source) {
      for await (const { value } of logicalRangeRows(records.get(source).row.children, read, { signal }))
        yield await node(value);
    },
    async *fragments(source) {
      yield* records.get(source).fragments;
    },
    *aliases(source) {
      yield* records.get(source).aliases;
    },
  };
  return view;
}
