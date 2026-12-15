import { sourceSelectionRoots } from "../bindings/source-selection-roots.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { LogicalAddressWriter } from "../../logical/composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalSourceMemberAddress } from "../../../src/shared/logical/logical-document.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { setImmediate as yieldIO } from "node:timers/promises";
import { storeRangePositions } from "../../logical/storage/logical-range-positions.mjs";
import { sourceCoverageGeometry } from "./source-coverage-geometry.mjs";

/** Ownership follows the accepted logical tree while its native flow is
 * emitted. The nearest independent member owns a terminal; its enclosing
 * Context resumes afterwards. No author offsets or ancestor span subtraction
 * is used to invent a member's public reading range. */
export class SourceMemberOwnership {
  constructor(database, members, signal, { previous = null, composeGrafts } = {}) {
    this.database = database;
    this.members = members;
    this.signal = signal;
    this.previous = previous;
    this.composeGrafts = composeGrafts;
    this.grafts = [];
    this.composition = null;
    database.exec(
      "CREATE TABLE member_owned_flow(node TEXT NOT NULL,from_flow INTEGER NOT NULL,to_flow INTEGER NOT NULL,PRIMARY KEY(node,from_flow)) WITHOUT ROWID; CREATE INDEX member_owned_sequence ON member_owned_flow(from_flow,to_flow); CREATE TABLE member_coverage_flow(from_flow INTEGER PRIMARY KEY,to_flow INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE member_layout_flow(ordinal INTEGER PRIMARY KEY,from_flow INTEGER NOT NULL,to_flow INTEGER NOT NULL); CREATE TABLE member_owned_roots(node TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID",
    );
    this.insert = database.prepare("INSERT INTO member_owned_flow VALUES(?,?,?)");
    database.exec(
      "CREATE TABLE member_starts(node TEXT PRIMARY KEY,from_flow INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE member_position_anchors(key TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE member_graft_members(source TEXT NOT NULL,identity TEXT NOT NULL,graft INTEGER NOT NULL,ordinal INTEGER NOT NULL,PRIMARY KEY(source,identity)) WITHOUT ROWID; CREATE VIEW member_local_sources AS SELECT m.* FROM source_members m LEFT JOIN member_graft_members g ON g.source=m.source AND g.identity=m.identity WHERE g.identity IS NULL",
    );
    const layout = database.prepare(
        "INSERT INTO member_layout_flow(ordinal,from_flow,to_flow) VALUES(?,?,?)",
      ),
      borrowed = database.prepare("INSERT INTO member_graft_members VALUES(?,?,?,?)"),
      start = database.prepare("INSERT OR IGNORE INTO member_starts VALUES(?,?)");
    this.pending = null;
    this.observer = {
      enter: ({ key, addresses, parent }) => (addresses.length ? key : (parent ?? null)),
      layout: ({ from, to, ordinal }) => layout.run(ordinal, from, to),
      graft: ({ key, from, layoutFrom, manifest, product }) => {
        this.flush();
        const sourceMembers = manifest.sourceMembers ?? null,
          bindings = product.memberBindings ?? [];
        if (
          (sourceMembers?.root.count ?? 0) !== bindings.length ||
          (sourceMembers && sourceMembers.version !== 2)
        )
          throw Error("Closed contribution member inventory differs from its ownership root");
        const graft = this.grafts.length;
        this.grafts.push({
          key,
          from,
          layoutFrom,
          layout: manifest.layout,
          geometry: manifest.geometry,
          sourceMembers,
        });
        for (const [ordinal, binding] of bindings.entries())
          borrowed.run(JSON.stringify(binding.source), binding.key, graft, ordinal);
      },
      leave: ({ key, context, from, to, terminal }) => {
        if (key === context) start.run(key, from);
        if (!terminal) return;
        if (this.pending?.node === context && this.pending.to === from) this.pending.to = to;
        else {
          this.flush();
          if (context !== null) this.pending = { node: context, from, to };
        }
      },
    };
  }
  flush() {
    if (!this.pending) return;
    const { node, from, to } = this.pending;
    this.insert.run(node, from, to);
    this.pending = null;
  }
  async finish({ store, catalog, manifest, onWork }) {
    this.flush();
    this.database.exec(
      "CREATE TABLE member_owned_order(node TEXT NOT NULL,ordinal INTEGER NOT NULL,PRIMARY KEY(node,ordinal)) WITHOUT ROWID; INSERT INTO member_owned_order SELECT node,row_number() OVER(ORDER BY source,start,identity)-1 FROM source_members",
    );
    const relative = manifest.version === 2,
      { signal, database } = this,
      pending = new Map();
    const nodeStart = database.prepare("SELECT from_flow FROM member_starts WHERE node=?"),
      addAnchor = database.prepare("INSERT OR IGNORE INTO member_position_anchors VALUES(?,?)");
    let bytes = 0,
      pages = 0,
      rangeCount = 0,
      count = 0;
    const emit = (payload, hash) => {
        const file = logicalAddressFile(hash);
        if (!pending.has(hash)) bytes += payload.length;
        pending.set(hash, payload);
        catalog.includeOutput(file, hash);
        return file;
      },
      drain = async (force = false) => {
        signal?.throwIfAborted();
        if (!force && bytes < 1024 * 1024 && pending.size < 1024) return;
        await publishContentBatch(store, pending, signal);
        pages += pending.size;
        pending.clear();
        bytes = 0;
      },
      rows = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      index = new LogicalAddressWriter({
        store,
        signal,
        emit: (_payload, hash) => {
          const file = logicalAddressFile(hash);
          catalog.includeOutput(file, hash);
          return file;
        },
      }),
      nodes = new LogicalAddressWriter({
        store,
        signal,
        emit: (_payload, hash) => {
          const file = logicalAddressFile(hash);
          catalog.includeOutput(file, hash);
          return file;
        },
      }),
      ranges = database.prepare(
        "SELECT from_flow,to_flow FROM member_owned_flow WHERE node=? ORDER BY from_flow",
      ),
      known = database.prepare("SELECT value FROM member_owned_roots WHERE node=?"),
      retain = database.prepare("INSERT INTO member_owned_roots VALUES(?,?)"),
      outline = database.prepare("SELECT role,target FROM source_members WHERE source=? AND identity=?"),
      next = database.prepare(
        "SELECT ordinal FROM member_owned_order WHERE node=? AND ordinal>? ORDER BY ordinal LIMIT 1",
      ),
      borrowed = database.prepare(
        "SELECT graft,ordinal FROM member_graft_members WHERE source=? AND identity=?",
      );
    try {
      const coverageStarted = performance.now();
      // Union the actual nearest-owner terminals in flow order. This global
      // coverage is independent of type/private decisions: source prose
      // outside every DSL member never becomes an inspected member merely
      // because it shares a Section ancestor. SQL owns the full sequence.
      const coverage = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
        addCoverage = database.prepare("INSERT INTO member_coverage_flow VALUES(?,?)");
      let covered,
        coverageRanges = 0,
        visited = 0;
      const flushCoverage = () => {
        if (!covered) return;
        coverage.append(covered, covered.to - covered.from);
        addCoverage.run(covered.from, covered.to);
        coverageRanges++;
      };
      for (const row of database
        .prepare("SELECT from_flow,to_flow FROM member_owned_flow ORDER BY from_flow,to_flow")
        .iterate()) {
        signal?.throwIfAborted();
        if (covered && row.from_flow <= covered.to) covered.to = Math.max(covered.to, row.to_flow);
        else {
          flushCoverage();
          covered = { from: row.from_flow, to: row.to_flow };
        }
        await drain();
        if (!(++visited % 512)) await yieldIO();
      }
      flushCoverage();
      const coverageRoot = coverage.finish();
      // A public null/0-or-1 range can seed the reader's existing visibility
      // model directly. Do not approximate a member boundary that cuts an
      // indivisible native layout row; its exact flow coverage remains usable
      // while that component waits for a finer range adapter.
      const visibleLayout = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
        orderedCoverage = database
          .prepare("SELECT from_flow,to_flow FROM member_coverage_flow ORDER BY from_flow")
          .iterate();
      let interval = orderedCoverage.next().value,
        coverageLayout = null;
      try {
        let aligned = true;
        for (const value of database
          .prepare("SELECT from_flow AS 'from',to_flow AS 'to' FROM member_layout_flow ORDER BY ordinal")
          .iterate()) {
          signal?.throwIfAborted();
          while (interval && interval.to_flow <= value.from) interval = orderedCoverage.next().value;
          const owned = interval && interval.from_flow <= value.from && interval.to_flow >= value.to;
          if (!owned && interval && interval.from_flow < value.to && interval.to_flow > value.from) {
            aligned = false;
            break;
          }
          visibleLayout.append(null, Number(Boolean(owned)));
          await drain();
          if (!(++visited % 512)) await yieldIO();
        }
        if (aligned) coverageLayout = visibleLayout.finish();
      } finally {
        orderedCoverage.return?.();
      }
      const coverageMs = performance.now() - coverageStarted;
      const selections = coverageLayout
        ? await sourceSelectionRoots({ database, emit, drain, signal, membersTable: "member_local_sources" })
        : null;
      for (const member of this.members.rows()) {
        signal?.throwIfAborted();
        const graft = borrowed.get(JSON.stringify(member.source), member.key);
        if (graft) {
          if (graft.ordinal === 0) {
            const reference = this.grafts[graft.graft].sourceMembers.root;
            rows.appendRange(reference);
            count += reference.count;
          }
          continue;
        }
        let owned;
        const previous = known.get(member.node);
        if (previous) owned = JSON.parse(previous.value);
        else {
          const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
          const origin = relative ? nodeStart.get(member.node).from_flow : 0;
          for (const row of ranges.iterate(member.node)) {
            signal?.throwIfAborted();
            writer.append({ from: row.from_flow - origin, to: row.to_flow - origin });
            rangeCount++;
            await drain();
          }
          owned = writer.finish();
          retain.run(member.node, JSON.stringify(owned));
        }
        const heading = outline.get(JSON.stringify(member.source), member.key),
          following = next.get(member.node, count)?.ordinal;
        rows.append({
          source: member.source,
          key: member.key,
          node: member.node,
          address: member.address,
          kind: member.kind,
          ranges: owned,
          ...(following === undefined
            ? {}
            : relative
              ? { nextOnNodeOffset: following - count }
              : { nextOnNode: following }),
          // A containing Section is not owned by its Context. Only the
          // actual authored head owns the corresponding original outline row.
          outline: heading.role === "head" ? [heading.target] : [],
        });
        // First-occurrence priority points to the head of an ordered chain.
        // Equal native roots keep every original member without a large row.
        if (relative) {
          addAnchor.run(member.node, count);
          addAnchor.run(logicalSourceMemberAddress(member.source, member.key), count++);
        } else {
          await nodes.append(member.node, count, count);
          await index.append(logicalSourceMemberAddress(member.source, member.key), count++);
        }
        await drain();
      }
      const root = rows.finish(),
        addresses = await index.finish(),
        nodeAddresses = await nodes.finish();
      await drain(true);
      const positions = relative
        ? await storeRangePositions({
            store,
            root,
            catalog,
            signal,
            opaque: this.grafts.flatMap(({ sourceMembers }) => (sourceMembers ? [sourceMembers.root] : [])),
            anchors: (function* () {
              for (const row of database.prepare("SELECT key,ordinal FROM member_position_anchors").iterate())
                yield [row.key, row.ordinal];
            })(),
          })
        : null;
      onWork?.({
        logicalSourceOwnershipMembers: count,
        logicalSourceOwnershipRanges: rangeCount,
        logicalSourceOwnershipPages: pages,
        logicalSourceCoverageRanges: coverageRanges,
        logicalSourceCoverageFlow: coverageRoot.extent,
        logicalSourceCoverageLayout: Number(Boolean(coverageLayout)),
        logicalSourceCoverageLayoutVisible: coverageLayout?.extent ?? 0,
        logicalSourceCoverageBuildMs: coverageMs,
      });
      let sourceMembers = {
        version: relative ? 2 : 1,
        document: manifest.root,
        layout: manifest.layout.digest,
        root,
        ...(relative ? { positions } : { index: addresses, nodes: nodeAddresses, coverage: coverageRoot }),
        ...(coverageLayout ? { coverageLayout } : {}),
        ...(selections ? { selections } : {}),
      };
      // A closed owner exports only its own ranges. The enclosing source
      // supplies the producer that joins borrowed member directories.
      if (relative && this.composeGrafts) {
        const result = await this.composeGrafts({
          store,
          catalog,
          signal,
          emit,
          drain,
          sourceMembers,
          grafts: this.grafts,
          previous: this.previous,
        });
        this.composition = result.composition;
        sourceMembers = result.sourceMembers;
      }
      if (sourceMembers.coverageLayout) {
        await drain(true);
        sourceMembers.coverageGeometry = await sourceCoverageGeometry({
          store,
          geometry: manifest.geometry,
          coverage: sourceMembers.coverageLayout,
          grafts: this.grafts,
          emit,
          drain,
          signal,
        });
        // Fixed type/lane selections share the same geometry grammar. Most
        // closed contributions have only a few distinct masks; absent types
        // and lanes reuse their completed "none" intersection.
        const projected = new Map([[sourceMembers.coverageLayout.digest, sourceMembers.coverageGeometry]]);
        for (const [key, selection] of Object.entries(sourceMembers.selections ?? {})) {
          let geometry = projected.get(selection.root.digest);
          if (!geometry) {
            await drain(true);
            geometry = await sourceCoverageGeometry({
              store,
              geometry: manifest.geometry,
              coverage: selection.root,
              selectionKey: key,
              grafts: this.grafts,
              emit,
              drain,
              signal,
            });
            projected.set(selection.root.digest, geometry);
          }
          selection.coverageGeometry = geometry;
        }
        await drain(true);
      }
      return sourceMembers;
    } finally {
      await Promise.all([index.dispose(), nodes.dispose()]);
    }
  }
}
