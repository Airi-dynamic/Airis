import {
  articleOriginOf,
  documentSourcePosition,
  documentSourceBindings,
  sourceMemberAuthor,
} from "../../document/input/document-origin.mjs";
import { documentWebId } from "../../document/input/document-identity-placement.mjs";
import { logicalSourceMemberAddress } from "../../../src/shared/logical/logical-document.mjs";

const boundary = (source, member, reason) =>
  Object.assign(Error("Source member needs its original native boundary: " + reason), {
    code: "SOURCE_MEMBER_BOUNDARY_REQUIRED",
    source,
    member,
  });
const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value;

/** Invocation positions are read from the accepted syntax placement, never a
 * cached Web unit's diagnostic envelope. This spool owns metadata only; member
 * names become typed logical addresses without changing the authored DOM. */
export class SourceMemberPlacement {
  constructor(database, signal) {
    this.signal = signal;
    database.exec(
      "CREATE TABLE source_members(source TEXT NOT NULL,identity TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,kind TEXT NOT NULL,target TEXT,role TEXT NOT NULL,node TEXT,address TEXT NOT NULL,PRIMARY KEY(source,identity)) WITHOUT ROWID; CREATE INDEX source_members_target ON source_members(source,role,target); CREATE INDEX source_members_literal_target ON source_members(role,target); CREATE INDEX source_members_position ON source_members(source,role,start,end); CREATE INDEX source_members_node ON source_members(node); CREATE INDEX source_members_order ON source_members(source,start,identity)",
    );
    this.addMember = database.prepare("INSERT INTO source_members VALUES(?,?,?,?,?,?,?,NULL,?)");
    this.byTarget = database.prepare(
      "SELECT identity FROM source_members WHERE source=? AND role=? AND target IS ?",
    );
    this.inUnit = database.prepare(
      "SELECT identity,start,end,kind FROM source_members WHERE source=? AND role='unit' AND start>=? AND end<=? ORDER BY start",
    );
    this.setTarget = database.prepare(
      "UPDATE source_members SET role='target',target=? WHERE source=? AND identity=? AND node IS NULL",
    );
    this.literalTargets = database.prepare(
      "SELECT source,identity FROM source_members WHERE role='target' AND target=? ORDER BY source,identity LIMIT 2",
    );
    this.place = database.prepare(
      "UPDATE source_members SET node=? WHERE source=? AND identity=? AND node IS NULL",
    );
    this.unplaced = database.prepare(
      "SELECT identity FROM source_members WHERE source=? AND node IS NULL AND role<>'target' LIMIT 1",
    );
    this.unfinished = database.prepare(
      "SELECT source,identity FROM source_members WHERE node IS NULL LIMIT 1",
    );
    this.byNode = database.prepare("SELECT address FROM source_members WHERE node=? ORDER BY address");
    this.current = database.prepare("SELECT * FROM source_members WHERE source=? AND identity=?");
    this.all = database.prepare(
      "SELECT source,identity,start,end,kind,node,address,role,target FROM source_members ORDER BY source,start,identity",
    );
    this.database = database;
    this.count = 0;
    this.pendingTargets = 0;
  }
  async capture(source, origin = articleOriginOf(source.plan)) {
    if (source.members === undefined) return false;
    const key = JSON.stringify(source.key);
    if (!origin) throw boundary(source.key, null, "source placement unavailable");
    if (source.digest !== origin.inputDigest)
      throw boundary(source.key, null, "source bytes differ from accepted compilation");
    for await (const member of source.members) {
      this.signal?.throwIfAborted();
      if (
        typeof member.key !== "string" ||
        !member.key ||
        !Number.isSafeInteger(member.start) ||
        !Number.isSafeInteger(member.end) ||
        member.start < 0 ||
        member.end <= member.start
      )
        throw boundary(source.key, member.key, "invalid author range");
      const author = sourceMemberAuthor(origin, member.start, member.end);
      if (
        !author ||
        author.start !== member.start ||
        author.end !== member.end ||
        !author.kind.startsWith("code:") ||
        (member.type !== undefined && author.kind !== "code:" + member.type)
      )
        throw boundary(source.key, member.key, "member is inside a wider author container");
      const section = author.kind === "code:section",
        target = author.section === null ? null : documentWebId(author.section, origin.namespace);
      this.addMember.run(
        key,
        member.key,
        member.start,
        member.end,
        author.kind,
        target,
        section ? (target === null ? "title" : "head") : "unit",
        logicalSourceMemberAddress(source.key, member.key),
      );
      this.count++;
    }
    return true;
  }
  bind(source, identity, node) {
    if (Number(this.place.run(node, source, identity).changes) !== 1)
      throw boundary(JSON.parse(source), identity, "member has more than one native root");
  }
  literal(source, node, identity) {
    const head = attr(node, "data-section-head"),
      title = node.tagName === "h1" && (attr(node, "class") ?? "").split(/\s+/u).includes("document-title");
    if (head === undefined && !title) return;
    for (const member of this.byTarget.iterate(source, title ? "title" : "head", title ? null : head))
      this.bind(source, member.identity, identity);
  }
  unit(source, plan, ordinal, identity) {
    return this.unitAt(source, articleOriginOf(plan), ordinal, identity);
  }
  unitAt(source, origin, ordinal, identity) {
    const position = documentSourcePosition(origin, ordinal);
    if (!position) return;
    let bindings;
    for (const member of this.inUnit.iterate(source, position.start.offset, position.end.offset)) {
      if (member.start === position.start.offset) this.bind(source, member.identity, identity);
      else {
        const binding = (bindings ??= documentSourceBindings(origin, ordinal)).find(
          (item) =>
            item.start === member.start && item.end === member.end && "code:" + item.kind === member.kind,
        );
        if (!binding)
          throw boundary(JSON.parse(source), member.identity, "independent member has no native child root");
        this.setTarget.run(binding.target, source, member.identity);
        this.pendingTargets++;
      }
    }
  }
  target(node, identity) {
    if (node.tagName !== "section" || !(attr(node, "class") ?? "").split(/\s+/u).includes("review-diff"))
      return false;
    const id = attr(node, "id");
    if (!id) return false;
    const members = this.literalTargets.all(id);
    if (members.length > 1)
      throw boundary(
        JSON.parse(members[0].source),
        members[0].identity,
        "source namespaces share a native review root",
      );
    if (!members.length) return false;
    this.bind(members[0].source, members[0].identity, identity);
    this.pendingTargets--;
    return true;
  }
  finish(source) {
    if (source === undefined) {
      const missing = this.unfinished.get();
      if (missing)
        throw boundary(JSON.parse(missing.source), missing.identity, "member has no exact native child root");
      return;
    }
    const missing = this.unplaced.get(source);
    if (missing) throw boundary(JSON.parse(source), missing.identity, "member has no exact native root");
  }
  addresses(node) {
    return [...this.byNode.iterate(node)].map((row) => row.address);
  }
  matches(row) {
    const current = this.current.get(JSON.stringify(row.source), row.key);
    return Boolean(
      current &&
      current.start === row.start &&
      current.end === row.end &&
      current.kind === row.kind &&
      current.address === row.address &&
      /^[a-f0-9]{64}$/u.test(row.node) &&
      (current.node === null || current.node === row.node),
    );
  }
  restore(row) {
    this.signal?.throwIfAborted();
    if (!this.matches(row)) throw boundary(row.source, row.key, "cached member placement differs");
    const source = JSON.stringify(row.source),
      current = this.current.get(source, row.key);
    if (current.node === null) {
      this.bind(source, row.key, row.node);
      if (current.role === "target") this.pendingTargets--;
    }
  }
  /** A cached native unit owns its complete author inventory. Coordinates in
   * this plan are relative to that unit; editing an earlier sibling cannot
   * change either its member bindings or their completed ownership ranges. */
  closedUnit(source, origin, ordinal, rootKey) {
    const position = documentSourcePosition(origin, ordinal);
    if (!position) return null;
    return this.closedRange(source, position.start.offset, position.end.offset, rootKey);
  }
  /** A generated head is already bound to its authored Section member. Use
   * those accepted author bounds, never a guessed native-unit ordinal. */
  closedLiteral(source, rootKey) {
    const heads = this.database
      .prepare(
        "SELECT start,end FROM source_members WHERE source=? AND node=? AND role='head' ORDER BY start",
      )
      .all(source, rootKey);
    if (!heads.length) return null;
    const from = Math.min(...heads.map((row) => row.start)),
      to = Math.max(...heads.map((row) => row.end));
    if (
      this.database
        .prepare(
          "SELECT 1 FROM source_members WHERE source=? AND start>=? AND end<=? AND (node IS NULL OR node<>?) LIMIT 1",
        )
        .get(source, from, to, rootKey)
    )
      return null;
    return this.closedRange(source, from, to, rootKey);
  }
  closedRange(source, from, to, rootKey) {
    if (
      this.database
        .prepare(
          "SELECT 1 FROM source_members WHERE source=? AND ((start<? AND end>?) OR (start<? AND end>?)) LIMIT 1",
        )
        .get(source, from, from, to, to)
    )
      return null;
    const rows = this.database
      .prepare("SELECT * FROM source_members WHERE source=? AND start>=? AND end<=? ORDER BY start,identity")
      .all(source, from, to);
    const identities = new Set(rows.map((row) => row.identity));
    for (const row of rows) {
      // Equal native roots and unresolved target aliases form one ownership
      // chain. Splitting that chain would invalidate nextOnNodeOffset.
      const peers =
        row.node !== null
          ? this.database.prepare("SELECT source,identity FROM source_members WHERE node=?").iterate(row.node)
          : row.role === "target"
            ? this.database
                .prepare("SELECT source,identity FROM source_members WHERE role='target' AND target=?")
                .iterate(row.target)
            : [];
      for (const peer of peers) if (peer.source !== source || !identities.has(peer.identity)) return null;
      if (row.node === null && row.role !== "target") return null;
    }
    if (rows.length && !rows.some((row) => row.node === rootKey)) return null;
    const bindings = rows.map((row) => ({
      source: JSON.parse(row.source),
      key: row.identity,
      start: row.start - from,
      end: row.end - from,
      kind: row.kind,
      address: row.address,
      role: row.role,
      target: row.target,
      node: row.node,
    }));
    return {
      from,
      to,
      bindings,
      capture: (database) => {
        const local = new SourceMemberPlacement(database, this.signal);
        for (const row of bindings) {
          const source = JSON.stringify(row.source);
          local.addMember.run(
            source,
            row.key,
            row.start,
            row.end,
            row.kind,
            row.target,
            row.role,
            row.address,
          );
          local.count++;
          if (row.node !== null) local.bind(source, row.key, row.node);
          else if (row.role === "target") local.pendingTargets++;
        }
        return local;
      },
    };
  }
  /** Validate the entire closed inventory before changing parent bindings. */
  restoreUnit(plan, bindings) {
    if (!Array.isArray(bindings) || bindings.length !== plan.bindings.length) return false;
    for (const [at, row] of bindings.entries()) {
      const expected = plan.bindings[at];
      if (
        !row ||
        ["key", "start", "end", "kind", "address", "role", "target"].some(
          (field) => row[field] !== expected[field],
        ) ||
        JSON.stringify(row.source) !== JSON.stringify(expected.source) ||
        !this.matches({
          ...row,
          start: plan.from + row.start,
          end: plan.from + row.end,
        })
      )
        return false;
    }
    for (const row of bindings)
      this.restore({ ...row, start: plan.from + row.start, end: plan.from + row.end });
    return true;
  }
  *bindings() {
    for (const row of this.all.iterate()) {
      this.signal?.throwIfAborted();
      yield {
        source: JSON.parse(row.source),
        key: row.identity,
        start: row.start,
        end: row.end,
        kind: row.kind,
        node: row.node,
        address: row.address,
        role: row.role,
        target: row.target,
      };
    }
  }
  *rows() {
    for (const row of this.all.iterate()) {
      this.signal?.throwIfAborted();
      yield {
        source: JSON.parse(row.source),
        key: row.identity,
        start: row.start,
        end: row.end,
        kind: row.kind,
        node: row.node,
        address: row.address,
      };
    }
  }
}
