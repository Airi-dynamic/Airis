import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { readNativeSourceProgram } from "./logical-native-source-reader.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import {
  createNativeWebPlacement,
  nativeWebOffsets,
  applyNativeWebEdits,
} from "../program/logical-native-fields.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
import { allocateSearchOwner } from "../../../scripts/search/search-owner-allocation.mjs";

/** A page reads structural instructions and already normalized source search
 * rows. The current admitted origin remains a caller-owned lease; this wire
 * product does not confer author bindings or native delivery capabilities. */
export async function withNativeSourceView(
  { store, reference, origin, placement: options, signal },
  operation,
) {
  const program = await readNativeSourceProgram(store, reference, signal),
    directory = await mkdtemp(path.join(store.root, "native-source-placement-")),
    placement = createNativeWebPlacement(options),
    records = new WeakMap(),
    read = (ref) => readStoredLogicalRange(store, ref, signal);
  let db;
  try {
    db = new DatabaseSync(path.join(directory, "source.sqlite"));
    db.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE nodes(ordinal INTEGER PRIMARY KEY,parent INTEGER,value TEXT NOT NULL); CREATE INDEX children ON nodes(parent,ordinal); CREATE TABLE closed(occurrence TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE fields(occurrence TEXT,offset INTEGER,value TEXT NOT NULL,PRIMARY KEY(occurrence,offset)) WITHOUT ROWID; CREATE TABLE owners(id TEXT PRIMARY KEY,value TEXT NOT NULL,contribution TEXT) WITHOUT ROWID; CREATE INDEX owner_contribution ON owners(contribution); CREATE TABLE reservations(id TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN",
    );
    const addNode = db.prepare("INSERT INTO nodes VALUES(?,?,?)"),
      addField = db.prepare("INSERT INTO fields VALUES(?,?,?)"),
      getField = db.prepare("SELECT value FROM fields WHERE occurrence=? AND offset=?"),
      addOwner = db.prepare("INSERT INTO owners VALUES(?,?,?)"),
      getOwner = db.prepare("SELECT value FROM owners WHERE id=?"),
      addClosed = db.prepare("INSERT INTO closed VALUES(?,?)"),
      closedRoot = db.prepare(
        "SELECT nodes.value FROM closed JOIN nodes ON nodes.ordinal=closed.ordinal WHERE occurrence=?",
      ),
      ownBindings = db.prepare("SELECT id,value FROM owners WHERE contribution IS ?"),
      reserve = db.prepare("INSERT OR IGNORE INTO reservations VALUES(?)"),
      has = db.prepare("SELECT 1 FROM reservations WHERE id=?"),
      reservations = { has: (id) => Boolean(has.get(id)) };
    for await (const { value } of logicalRangeRows(program.fields, read, { signal }))
      addField.run(value.occurrence, value.offset, JSON.stringify(value));
    for await (const { value } of logicalRangeRows(program.collisions, read, { signal }))
      reserve.run(placement.id(value));
    let previousField;
    const occurrence = (value) => {
      if (!value || !options) return value;
      const name = value.occurrence + ":" + value.offset;
      if (previousField?.name !== name) {
        const field = getField.get(value.occurrence, value.offset);
        if (!field) throw Error("Native literal lost its source coordinate fields");
        previousField = { name, offset: nativeWebOffsets(placement.edits(JSON.parse(field.value))) };
      }
      return { ...value, local: previousField.offset(value.local) };
    };
    const literalScope = (value, tag) =>
      value
        ? searchOccurrenceScope("literal:" + keyOf(options?.identity ?? "article", occurrence(value), tag), 0)
        : null;
    let unowned = 0,
      nextOwner = 0;
    for await (const { value: row } of logicalRangeRows(program.owners, read, { signal })) {
      const scope = literalScope(row.occurrence, row.tag),
        allocated = allocateSearchOwner(
          {
            id: row.authored ? placement.id(row.authored) : null,
            marked: row.marked,
            identity: scope ? scopedSearchOwnerId(scope, 0) : null,
          },
          { ordinal: unowned, next: nextOwner },
          reservations,
        ),
        id = !options ? row.id : allocated.id;
      if (!scope) unowned++;
      nextOwner = allocated.next;
      addOwner.run(row.id, JSON.stringify({ id, scope }), row.contribution);
    }
    let ordinal = 0;
    for await (const { value } of logicalRangeRows(program.nodes, read, { signal })) {
      if (value.literal) addClosed.run(value.literal.occurrence, ordinal);
      addNode.run(ordinal++, value.parent, JSON.stringify(value));
    }
    db.exec("COMMIT");
    const rowAt = db.prepare("SELECT value FROM nodes WHERE ordinal=?"),
      children = db.prepare(
        "SELECT ordinal,value FROM nodes WHERE parent=? AND ordinal>? ORDER BY ordinal LIMIT 1",
      ),
      placedOwner = (id) => (id ? JSON.parse(getOwner.get(id).value).id : null),
      literal = (row) =>
        row.literal
          ? {
              occurrence:
                "literal:" +
                keyOf(options?.identity ?? "article", occurrence(row.occurrence), row.value.nodeName),
              input: keyOf("native-literal-placement/1", row.literal.input, options?.identity ?? null),
            }
          : null;
    const view = (row, ordinal) => {
      const node = { ...row.value };
      if (node.attrs) node.attrs = placement.attributes(node.attrs);
      if (row.stylesheet) node.value = applyNativeWebEdits(node.value, placement.edits(row.stylesheet));
      node.childNodes = {
        *[Symbol.iterator]() {
          let after = -1;
          for (;;) {
            const child = children.get(ordinal, after);
            if (!child) return;
            after = child.ordinal;
            yield view(JSON.parse(child.value), child.ordinal);
          }
        },
      };
      if (node.tagName === "template") node.content = { childNodes: node.childNodes };
      records.set(node, row);
      return node;
    };
    const ownerRows = (contribution) =>
      [...ownBindings.iterate(contribution)].map((row) => [row.id, JSON.parse(row.value).id]);
    const folds = (proof) =>
      proof && {
        ...proof,
        controls: proof.controls.map((control) => ({
          ...control,
          ...(control.name ? { name: placement.id(control.name) } : {}),
          ...(control.occurrence ? { occurrence: occurrence(control.occurrence) } : {}),
        })),
      };
    const record = (row) => {
      if (!options) return row;
      const owner = JSON.parse(getOwner.get(row.o).value);
      return {
        ...row,
        o: owner.id,
        ...(row.nativeFolds ? { nativeFolds: folds(row.nativeFolds) } : {}),
        ...(owner.scope
          ? { id: scopedSearchSegmentId(searchOccurrenceScope(owner.scope + ":" + row.a.join("."), 0), 0) }
          : {}),
      };
    };
    const section = (row) => ({ ...row, slug: placement.id(row.slug) }),
      context = (row) => ({
        ...row,
        slug: placement.id(row.slug),
        ...(row.nativeFolds ? { nativeFolds: folds(row.nativeFolds) } : {}),
        ...(row.folds
          ? {
              folds: {
                ...row.folds,
                controls: row.folds.controls.map((control) => ({
                  ...control,
                  ...(control.name ? { name: placement.id(control.name) } : {}),
                })),
              },
            }
          : {}),
      });
    const access = {
      origin,
      article: view(JSON.parse(rowAt.get(0).value), 0),
      evidence: program.evidence,
      nativeSource: reference,
      literalOwnership: true,
      literalOccurrence: (node) => occurrence(records.get(node).occurrence),
      closedLiteral: (node) => literal(records.get(node)),
      idForOwner: (node) => placedOwner(records.get(node).owner),
      palette: () => program.palette[Symbol.iterator](),
      *collisionIds() {
        for (const row of db.prepare("SELECT id FROM reservations ORDER BY id").iterate()) yield row.id;
      },
      nativeUnit: (node) => {
        const row = records.get(node);
        return row.unit ? { ...row.unit, nativeProgram: row.program, webPlacement: options ?? null } : null;
      },
      nativeLiteral: (node) => {
        const row = records.get(node);
        return row.literal
          ? { reference: row.program, placement: { ...options, ownedIds: ownerRows(row.literal.occurrence) } }
          : null;
      },
      nativeLiteralAliases: (node) => records.get(node).literalAliases?.map(placement.id) ?? [],
      async *groups() {
        for await (const { value: group } of logicalRangeRows(program.groups, read, { signal })) {
          if (group.closedLiteral) {
            const old = group.closedLiteral,
              root = closedRoot.get(old.occurrence),
              closed = literal(JSON.parse(root.value)),
              projection = {
                sections: old.projection.sections.map(section),
                b: old.projection.b.map(record),
              };
            yield {
              index: group.index,
              closedLiteral: {
                ...old,
                ...closed,
                projection,
                literal: {
                  ...old.literal,
                  context: keyOf(old.literal.context, options?.identity ?? null),
                  owners: old.literal.owners.map((owner) => ({ ...owner, id: placedOwner(owner.id) })),
                  output: context(old.literal.output),
                  reservations: old.literal.reservations.map(([id, present]) => [placement.id(id), present]),
                },
              },
            };
          } else if (group.projected)
            yield { ...group, projected: group.projected.map(record), sections: group.sections.map(section) };
          else yield { ...group, context: context(group.context) };
        }
      },
    };
    return await operation(access);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
