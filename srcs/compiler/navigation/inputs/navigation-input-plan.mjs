/** Snapshot mutable rows immediately, but preserve authenticated immutable row
 * identities until a leaf-proof miss actually needs their encoded bytes. */
import { canonical, digest } from "../../storage/content-identity.mjs";
import { encodeInputRecord, inputLeafText, INPUT_TREE_SCHEMA } from "./navigation-input-codec.mjs";
import { retainedInputRecord } from "./navigation-input-records.mjs";
const plain = (v) =>
  v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
export function planNavigationInput({ files, symbols, occurrences, hovers, guides = [] }) {
  if (
    !plain(files) ||
    ![symbols, occurrences, guides].every(Array.isArray) ||
    (hovers != null && !Array.isArray(hovers))
  )
    throw Error("invalid navigation capture facts");
  const work = {
    serializedRecords: 0,
    retainedRecords: 0,
    retainedRecordsEncoded: 0,
    encodedLeaves: 0,
    reusedLeaves: 0,
    reusedLeafRecords: 0,
  };
  const sections = {};
  for (const name of ["files", "guides", "hovers", "occurrences", "symbols"]) {
    if (name === "hovers" && !Array.isArray(hovers)) continue;
    const records =
      name === "files"
        ? Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        : { symbols, occurrences, hovers, guides }[name];
    const leaves = [];
    let rows = [],
      size = 0;
    const flush = () => {
      leaves.push(rows);
      rows = [];
      size = 0;
    };
    for (const record of records) {
      let input = retainedInputRecord(name, record);
      if (input) work.retainedRecords++;
      else {
        const text = encodeInputRecord(record);
        work.serializedRecords++;
        input = { ref: { hash: digest(text), bytes: Buffer.byteLength(text) }, text };
      }
      if (rows.length && (rows.length >= 128 || size + input.ref.bytes > 1024 * 1024)) flush();
      rows.push(input);
      size += input.ref.bytes + 1;
    }
    if (rows.length || !leaves.length) flush();
    sections[name] = { records: records.length, leaves };
  }
  return {
    sections,
    work,
    fileCount: Object.keys(files).length,
    scoped: Object.values(files).some((file) => Boolean(file?.semanticScope)),
    hoverState: hovers === undefined ? "absent" : hovers === null ? "null" : "array",
  };
}
export function encodePlannedLeaf(section, rows, work) {
  const texts = rows.map((row) => {
    // Newly encoded rows already own the string and its digest. Only a
    // retained handle needs to reproduce and authenticate the row bytes here.
    if (!row.retained) return row.text;
    const text = encodeInputRecord(row.record);
    work.retainedRecordsEncoded++;
    if (Buffer.byteLength(text) !== row.ref.bytes || digest(text) !== row.ref.hash) {
      const error = Error("retained input record changed");
      error.code = "PROOF_INTEGRITY";
      throw error;
    }
    return text;
  });
  work.encodedLeaves++;
  return Buffer.from(inputLeafText(section, texts));
}
export function assemblePlannedInput(plan, leaves, objects) {
  const save = (value) => {
    const bytes = Buffer.from(canonical(value)),
      hash = digest(bytes);
    objects.set(hash, bytes);
    return { hash, bytes: bytes.length };
  };
  const sections = {};
  for (const [name, section] of Object.entries(plan.sections)) {
    let level = leaves[name];
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 64) {
        const children = level.slice(i, i + 64),
          records = children.reduce((sum, item) => sum + item.records, 0);
        next.push({
          ...save({ schema: INPUT_TREE_SCHEMA, kind: "branch", section: name, children, records }),
          records,
        });
      }
      level = next;
    }
    const { hash, bytes } = level[0];
    sections[name] = { tree: { hash, bytes }, records: section.records };
  }
  return save({
    schema: "NavigationInputManifest/1",
    sections,
    fileCount: plan.fileCount,
    scoped: plan.scoped,
    hoverState: plan.hoverState,
  });
}
