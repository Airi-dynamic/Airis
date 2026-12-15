import { logicalSourceChildren } from "../logical-formatting-fields.mjs";
import { logicalNativeNodePolicy } from "../program/logical-native-policy.mjs";
import { readCompositionUnit } from "../../article/units/native-composition-unit-reader.mjs";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import { storeLogicalRangeEntries } from "../storage/logical-range-store.mjs";
import { LogicalRangeWriter } from "../storage/logical-range-writer.mjs";
import { nativeResourceDirectory } from "../../symbols/acceptance/native-resource-directory.mjs";
import { readNativeLogicalProgram } from "../program/logical-native-program-reader.mjs";
import { visitNativeLogicalProgram } from "../program/logical-native-program-resources.mjs";

const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value;
const nodeFields = ["nodeName", "tagName", "namespaceURI", "attrs", "value", "data", "sourceCodeLocation"];
/** The source parser closes HTML5 structure once. This skeleton stops at
 * closed paragraphs and native DSL slots; those own lowered programs, not a
 * second serialized parse5 tree. All positions here remain source-local. */
export async function storeNativeSourceProgram({
  access,
  store,
  session,
  implementation,
  input,
  source,
  analysisKey,
  signal,
  onWork,
  completedProgram,
  prepareProgram,
}) {
  const reader = new UnitDeliveryReader(store, { maxBytes: 4 * 2 ** 20 }),
    copied = new WeakMap(),
    resources = nativeResourceDirectory(store, signal),
    programs = new LogicalRangeWriter(resources.emit, { inlineBytes: 4096 }),
    prepared = new LogicalRangeWriter(resources.emit, { inlineBytes: 4096 }),
    rangeOptions = {
      onReference: (ref) => resources.record(ref.digest),
      onPublish: () => resources.flush(),
    };
  const ownProgram = async (row) => {
    const reference = row.program,
      program = await readNativeLogicalProgram(store, reference, signal);
    resources.record(reference.body);
    if (reference.locator) resources.record(reference.locator.result);
    if (reference.storage) await resources.include(reference.storage.physical);
    else if (program.resources) await resources.include(program.resources);
    else
      await visitNativeLogicalProgram(store, reference, {
        signal,
        onResource: resources.record,
      });
    programs.append(reference);
    if (row.unit) prepared.append({ reference: row.unit.reference, block: row.unit.block });
    await resources.flush();
  };
  access.nativeDatabase.exec(
    "CREATE TABLE native_coordinate_fields(occurrence TEXT,offset INTEGER,value TEXT NOT NULL,PRIMARY KEY(occurrence,offset)) WITHOUT ROWID",
  );
  const addField = access.nativeDatabase.prepare("INSERT INTO native_coordinate_fields VALUES(?,?,?)"),
    getField = access.nativeDatabase.prepare(
      "SELECT value FROM native_coordinate_fields WHERE occurrence=? AND offset=?",
    );
  for (const field of access.literalCoordinateFields())
    addField.run(field.occurrence, field.offset, JSON.stringify(field));
  const metadata = (node) => ({
    occurrence: access.literalOccurrence(node),
    named: attr(node, "id") ?? attr(node, "data-reader-section") ?? attr(node, "data-section-body") ?? null,
  });
  const copy = (original) => {
    const node = Object.fromEntries(
        nodeFields.filter((name) => original[name] !== undefined).map((name) => [name, original[name]]),
      ),
      owner = access.idForOwner(original);
    if (node.attrs) node.attrs = node.attrs.map((field) => ({ ...field }));
    if (owner) {
      if (attr(original, "data-search-owner") === undefined)
        node.attrs.push({ name: "data-search-owner", value: "" });
      if (!attr(original, "id")) node.attrs.push({ name: "id", value: owner });
    }
    node.childNodes = {
      *[Symbol.iterator]() {
        for (const child of logicalSourceChildren(original)) yield copy(child);
      },
    };
    if (node.tagName === "template") node.content = { childNodes: node.childNodes };
    copied.set(node, original);
    return node;
  };
  let count = 0;
  const visit = async function* (node, parent, context) {
    signal?.throwIfAborted();
    const ordinal = count++,
      unitOrdinal = attr(node, "data-compiler-unit"),
      literal = access.closedLiteral(node),
      policy = logicalNativeNodePolicy(node, context),
      value = Object.fromEntries(
        nodeFields.filter((name) => node[name] !== undefined).map((name) => [name, node[name]]),
      ),
      row = { parent, value, ...metadata(node), owner: access.idForOwner(node) ?? null };
    if (node.nodeName === "#text" && node.parentNode?.tagName === "style")
      row.stylesheet = { fields: [{ from: 0, to: node.value.length, stylesheet: true, value: node.value }] };
    if (unitOrdinal !== undefined) {
      const descriptor = access.unitDescriptor(Number(unitOrdinal));
      row.unit = descriptor;
      row.program = await prepareProgram({
        store,
        session,
        implementation,
        input: ["unit", descriptor.input],
        context,
        source: node,
        loadUnit: () => readCompositionUnit(descriptor, { store, reader, analysisKey, signal }),
        block: descriptor.block,
        completed: (node) => completedProgram?.(node, true),
        signal,
        onWork,
      });
      await ownProgram(row);
      yield row;
      return;
    }
    const source = copy(node);
    if (literal) {
      row.literal = literal;
      row.literalAliases = [];
      const pending = [node];
      while (pending.length) {
        const current = pending.pop(),
          id = attr(current, "id");
        if (id) row.literalAliases.push(id);
        pending.push(...logicalSourceChildren(current));
      }
      row.program = await prepareProgram({
        store,
        session,
        implementation,
        input: ["literal", literal.occurrence, literal.input],
        context,
        source,
        sourceMetadata: (current) => {
          const original = copied.get(current);
          return original ? metadata(original) : null;
        },
        sourceCoordinateField: (value) => JSON.parse(getField.get(value.occurrence, value.offset).value),
        completed: (node) => completedProgram?.(node, false),
        signal,
        onWork,
      });
      await ownProgram(row);
      yield row;
      return;
    }
    yield row;
    for (const child of logicalSourceChildren(node)) yield* visit(child, ordinal, policy);
  };
  try {
    const nodes = await storeLogicalRangeEntries(
      store,
      visit(access.article, null, {}),
      signal,
      rangeOptions,
    );
    const groups = async function* () {
      for (const group of access.groups()) {
        const records = group.closedLiteral?.rows ?? group.projected,
          indices = new Map(),
          sections = [];
        const local = records?.map((record) => {
          if (!indices.has(record.s)) {
            indices.set(record.s, sections.length);
            sections.push(access.sectionAt(record.s));
          }
          return { ...record, s: indices.get(record.s) };
        });
        if (group.closedLiteral) {
          const { rows: _rows, ...literal } = group.closedLiteral;
          yield { index: group.index, closedLiteral: { ...literal, projection: { sections, b: local } } };
        } else if (group.projected) yield { ...group, sections, projected: local };
        else yield group;
      }
    };
    const value = {
      version: 1,
      kind: "native-source-program",
      input,
      implementation,
      source,
      nodes,
      groups: await storeLogicalRangeEntries(store, groups(), signal, rangeOptions),
      owners: await storeLogicalRangeEntries(store, access.nativeOwnerRows(), signal, rangeOptions),
      fields: await storeLogicalRangeEntries(
        store,
        (function* () {
          for (const row of access.nativeDatabase
            .prepare("SELECT value FROM native_coordinate_fields ORDER BY occurrence,offset")
            .iterate())
            yield JSON.parse(row.value);
        })(),
        signal,
        rangeOptions,
      ),
      collisions: await storeLogicalRangeEntries(store, access.collisionIds(), signal, rangeOptions),
      programs: programs.finish(),
      prepared: prepared.finish(),
      palette: [...access.palette()],
      evidence: access.evidence,
    };
    value.resources = await resources.finish();
    return { body: await store.put(JSON.stringify(value)) };
  } finally {
    reader.clear();
    await resources.dispose();
  }
}

export { readNativeSourceProgram, nativeSourceProgramInput } from "./logical-native-source-reader.mjs";
export { visitNativeSourceProgram } from "./logical-native-source-resources.mjs";
