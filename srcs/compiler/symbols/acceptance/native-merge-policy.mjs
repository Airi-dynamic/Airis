/** Shared full/delta merge policy. Keys describe records, never output pages. */
import { canonical } from "../../storage/content-identity.mjs";
import { encodeInputRecord, restoreInputRecord } from "../../navigation/inputs/navigation-input-codec.mjs";
export const nativeSections = ["files", "guides", "hovers", "occurrences", "symbols"];
export const orderedNativeSection = (section) => section === "hovers" || section === "occurrences";
export function groupNativeFacts(facts) {
  const result = {};
  for (const section of nativeSections) {
    const grouped = new Map(),
      rows = section === "files" ? Object.entries(facts.files) : (facts[section] ?? []);
    for (const [ordinal, row] of rows.entries()) {
      const key =
        section === "files"
          ? row[0]
          : ["symbols", "guides"].includes(section)
            ? row.id
            : canonical(
                section === "hovers"
                  ? [row.file, row.start, row.end]
                  : [row.file, row.start, row.end, row.role],
              );
      if (typeof key !== "string" || !key)
        throw Error("native record lacks a stable logical key: " + section);
      const items = grouped.get(key) ?? {
        rows: [],
        ...(orderedNativeSection(section) ? { ordinals: [] } : {}),
      };
      items.rows.push(encodeInputRecord(row));
      if (items.ordinals) items.ordinals.push(ordinal);
      grouped.set(key, items);
    }
    result[section] = grouped;
  }
  return result;
}
const decode = (text) => restoreInputRecord(JSON.parse(text));
export function mergeNativeKey(section, members, order) {
  const rows = [],
    origins = [];
  let goTarget;
  for (const id of order) {
    const member = members.find((value) => value.id === id);
    if (!member) continue;
    for (const [index, text] of member.rows.entries()) {
      const row = decode(text);
      if (section === "occurrences" && member.backend === "go" && row.symbol) {
        if (goTarget && goTarget !== row.symbol)
          throw Error(
            `Go source role has different build-target definitions at ${row.file}:${row.start}; variant-scoped navigation is required`,
          );
        goTarget = row.symbol;
      }
      rows.push(row);
      if (orderedNativeSection(section)) origins.push([id, member.ordinals[index]]);
    }
  }
  if (!rows.length) return null;
  let output = rows;
  if (section === "files") {
    if (rows.some((row) => row[1].hash !== rows[0][1].hash))
      throw Error("dependency changed between semantic units: " + rows[0][0]);
    output = [rows.at(-1)];
  } else if (section === "symbols") {
    let value = rows[0];
    for (const next of rows.slice(1)) {
      if (value.name !== next.name || value.kind !== next.kind)
        throw Error("conflicting native symbol identities");
      const definitions = [
        ...new Map([...value.definitions, ...next.definitions].map((loc) => [canonical(loc), loc])).values(),
      ];
      if (canonical(value.definitions) !== canonical(definitions)) value = { ...value, definitions };
    }
    output = [value];
  } else if (section === "guides") {
    if (rows.some((row) => canonical(row) !== canonical(rows[0])))
      throw Error("conflicting immutable guide identity: " + rows[0].id);
    output = [rows.at(-1)];
  }
  return { rows: output.map(encodeInputRecord), ...(orderedNativeSection(section) ? { origins } : {}) };
}
export function nativeFileSummary(value) {
  if (!value) return null;
  const [, file] = decode(value.rows[0]);
  return {
    language: file.language ?? null,
    queried: Boolean(file.semanticScope?.ranges?.length),
    scoped: Boolean(file.semanticScope),
  };
}
