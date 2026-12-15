/** Private provenance carried by decoded immutable provider records. This is
 * a format-conversion identity, never evidence that a semantic answer is valid.
 * Mutable records, clones, replacements and transformed records do not inherit it. */
const retained = new WeakMap();
function freeze(value) {
  if (!value || typeof value !== "object") return;
  // These are fresh JSON.parse trees: no cycles or shared object children.
  // A global visited WeakSet adds millions of unnecessary weak-key entries.
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}
const key = (section, row) => (section === "files" ? row[0] : "");
const subject = (section, row) => (section === "files" ? row[1] : row);
/** Internal: call only on rows decoded from the exact authenticated page whose
 * completed projection supplied descriptions. Registration stays synchronous. */
export function retainInputRecords(section, rows, descriptions) {
  if (rows.length !== descriptions.length) throw Error("provider record projection count differs");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i],
      value = subject(section, row);
    if (!value || typeof value !== "object") continue;
    freeze(row);
    const ref = Object.freeze({ ...descriptions[i] });
    // Most records have one owner. Do not allocate two Maps and a closure per
    // row in projects containing hundreds of thousands of occurrences.
    retained.set(value, {
      section,
      name: key(section, row),
      input: Object.freeze({ ref, retained: true, record: row }),
      next: retained.get(value),
    });
  }
}
export function retainedInputRecord(section, row) {
  const value = subject(section, row);
  if (!value || typeof value !== "object") return undefined;
  for (let entry = retained.get(value); entry; entry = entry.next)
    if (entry.section === section && entry.name === key(section, row)) return entry.input;
}
