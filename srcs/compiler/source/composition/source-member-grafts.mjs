import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { mergeLogicalAddressIndexes } from "../../logical/composition/logical-address-composition.mjs";

/** Only the freshly emitted structural mask is cut at graft boundaries.
 * Whole subtrees remain references; boundary leaves contain small null/bit
 * rows. Borrowed member records and their relative flow ranges are not read. */
async function appendMaskSlice(writer, store, reference, from, to, signal) {
  signal?.throwIfAborted();
  if (from >= to) return;
  if (from === 0 && to === reference.count) {
    writer.appendRange(reference);
    return;
  }
  const page = await readStoredLogicalRange(store, reference, signal);
  if (page.children) {
    let ordinal = 0;
    for (const child of page.children) {
      const start = Math.max(0, from - ordinal),
        end = Math.min(child.count, to - ordinal);
      if (start < end) await appendMaskSlice(writer, store, child, start, end, signal);
      ordinal += child.count;
      if (ordinal >= to) break;
    }
  } else {
    for (const row of page.rows.slice(from, to)) writer.append(row.value, row.extent);
  }
}

/** The ownership writer has already placed each complete member root in
 * author order. Its base positions own the new ancestry down to borrowed
 * roots; graft indexes still own names and all paths below those roots. */
export async function composeSourceMemberGrafts({
  store,
  catalog,
  signal,
  emit,
  drain,
  sourceMembers,
  grafts,
  previous,
}) {
  const base = sourceMembers,
    indexOutputs = {},
    old = new Map((previous?.grafts ?? []).map((row) => [row.key, row.sourceMembers])),
    next = new Map(grafts.map((row) => [row.key, row.sourceMembers])),
    keys = new Set([...old.keys(), ...next.keys()]);
  const merge = (name, kind, prior, select, ownBefore, ownAfter, rawKeys = false) =>
    mergeLogicalAddressIndexes({
      store,
      catalog,
      signal,
      kind,
      rawKeys,
      previous: prior ?? null,
      previousOutputs: previous?.indexOutputs?.[name],
      onOutputs: (value) => (indexOutputs[name] = value),
      changes: [
        ...(prior
          ? [...keys].map((key) => ({ before: select(old.get(key)), after: select(next.get(key)) }))
          : grafts.map((row) => ({ before: null, after: select(row.sourceMembers) }))),
        { before: prior ? ownBefore : null, after: ownAfter },
      ],
    });
  const mask = async (own, select) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    let from = 0,
      borrowed = 0;
    for (const graft of grafts) {
      signal?.throwIfAborted();
      const to = graft.layoutFrom - borrowed;
      await appendMaskSlice(writer, store, own, from, to, signal);
      const reference = select(graft.sourceMembers);
      if (reference) writer.appendRange(reference);
      else writer.appendRange(graft.layout, "source-without-members:" + graft.key);
      from = to;
      borrowed += graft.layout.count;
      await drain();
    }
    await appendMaskSlice(writer, store, own, from, own.count, signal);
    return writer.finish();
  };
  if (grafts.length) {
    await drain(true);
    sourceMembers = {
      ...base,
      positions: {
        version: 1,
        root: base.root,
        anchors: await merge(
          "positions.anchors",
          "range-anchor",
          previous?.sourceMembers.positions.anchors,
          (value) => value?.positions.anchors ?? null,
          previous?.base.positions.anchors ?? null,
          base.positions.anchors,
        ),
        pages: await merge(
          "positions.pages",
          "range-page",
          previous?.sourceMembers.positions.pages,
          (value) => value?.positions.pages ?? null,
          previous?.base.positions.pages ?? null,
          base.positions.pages,
        ),
      },
    };
    delete sourceMembers.coverageLayout;
    delete sourceMembers.selections;
    if (
      base.coverageLayout &&
      grafts.every(({ sourceMembers }) => !sourceMembers || sourceMembers.coverageLayout)
    ) {
      sourceMembers.coverageLayout = await mask(base.coverageLayout, (value) => value?.coverageLayout);
      if (
        base.selections &&
        grafts.every(({ sourceMembers }) => !sourceMembers || sourceMembers.selections)
      ) {
        sourceMembers.selections = {};
        const selectionKeys = new Set([
          ...Object.keys(base.selections),
          ...grafts.flatMap(({ sourceMembers }) => Object.keys(sourceMembers?.selections ?? {})),
        ]);
        for (const key of selectionKeys) {
          const selected = (value) => value?.selections?.[key] ?? value?.selections?.none;
          sourceMembers.selections[key] = {
            root: await mask(selected(base).root, (value) => selected(value)?.root),
            outline: await merge(
              "selections." + key,
              null,
              previous?.sourceMembers.selections?.[key]?.outline,
              (value) => selected(value)?.outline ?? null,
              selected(previous?.base)?.outline ?? null,
              selected(base).outline,
              true,
            ),
          };
        }
      }
    }
    await drain(true);
  }
  return {
    sourceMembers,
    composition: {
      base,
      grafts: grafts.map(({ key, sourceMembers }) => ({ key, sourceMembers })),
      sourceMembers,
      indexOutputs,
    },
  };
}
