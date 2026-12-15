import { gzipSync } from "node:zlib";
import { setImmediate as yieldIO } from "node:timers/promises";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { SortedIndexTreeWriter } from "../../storage/trees/sorted-index-tree.mjs";
import { LOGICAL_ADDRESS_LIMITS } from "../../../src/shared/logical/logical-addresses.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";

/** Fixed producer selections share range and radix pages. Arbitrary user
 * combinations are composed from these roots, never precomputed as a powerset.
 * Only exact native layout boundaries qualify for the fast public projection. */
export async function sourceSelectionRoots({
  database,
  emit,
  drain,
  signal,
  membersTable = "source_members",
}) {
  const lane = "instr('0123456789abcdef',substr(identity,1,1))-1";
  // Multiple authored records can share a native owner. A fixed selection is
  // admitted only when that owner's records agree on both coordinates.
  if (
    database
      .prepare(
        `SELECT 1 FROM ${membersTable} GROUP BY node HAVING min(kind)<>max(kind) OR min(${lane})<>max(${lane}) LIMIT 1`,
      )
      .get()
  )
    return null;
  const groups = [
    { key: "none", none: true },
    ...database
      .prepare(`SELECT DISTINCT kind FROM ${membersTable} ORDER BY kind`)
      .all()
      .map(({ kind }) => ({ key: "type:" + kind.slice(5), kind })),
    ...Array.from({ length: 16 }, (_, lane) => ({ key: "lane:" + lane, lane })),
  ].map((group) => ({ ...group, writer: new LogicalRangeWriter(emit, { inlineBytes: 4096 }) }));
  const owned = database
    .prepare(
      `SELECT f.from_flow,f.to_flow,m.kind,m.lane FROM member_owned_flow f
    JOIN (SELECT node,min(kind) AS kind,min(${lane}) AS lane FROM ${membersTable} GROUP BY node) m ON m.node=f.node
    ORDER BY f.from_flow,f.to_flow`,
    )
    .iterate();
  let interval = owned.next().value,
    visited = 0;
  try {
    for (const row of database
      .prepare("SELECT from_flow,to_flow FROM member_layout_flow ORDER BY ordinal")
      .iterate()) {
      signal?.throwIfAborted();
      while (interval && interval.to_flow <= row.from_flow) interval = owned.next().value;
      let member;
      if (interval && interval.from_flow < row.to_flow) {
        if (interval.from_flow > row.from_flow) return null;
        member = interval;
        let covered = interval.to_flow;
        while (covered < row.to_flow) {
          interval = owned.next().value;
          if (
            !interval ||
            interval.from_flow !== covered ||
            interval.kind !== member.kind ||
            interval.lane !== member.lane
          )
            return null;
          covered = interval.to_flow;
        }
      }
      for (const group of groups)
        group.writer.append(
          null,
          Number(
            !group.none &&
              !!member &&
              (group.kind !== undefined ? group.kind === member.kind : group.lane === member.lane),
          ),
        );
      await drain();
      if (!(++visited % 512)) await yieldIO();
    }
  } finally {
    owned.return?.();
  }
  const selections = {};
  for (const group of groups) {
    const layout = group.writer.finish();
    const index = new SortedIndexTreeWriter(
      {
        put: async (raw) => {
          const bytes = wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 }));
          const hash = digest(bytes);
          emit(bytes, hash);
          await drain();
          return hash;
        },
      },
      LOGICAL_ADDRESS_LIMITS,
      { signal },
    );
    const condition = group.none ? "1=?" : group.kind !== undefined ? "kind<>?" : `${lane}<>?`;
    const rows = database
      .prepare(
        `SELECT DISTINCT target FROM ${membersTable} WHERE role='head' AND ${condition} ORDER BY target`,
      )
      .iterate(group.none ? 1 : (group.kind ?? group.lane));
    const entries = function* () {
      for (const row of rows) yield [row.target, true];
    };
    const { root: outline } = await index.write(entries());
    selections[group.key] = { root: layout, outline };
  }
  await drain(true);
  return selections;
}
