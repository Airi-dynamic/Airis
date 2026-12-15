import { expandMinimapFragmentProfiles } from "./minimap-fragment-pack.mjs";
import { gzipSync, gunzipSync } from "fflate";
import { encodeBase64, decodeBase64 } from "../base64.mjs";

const format = "airi-minimap-profile-table/2";
const legacyFormat = "airi-minimap-profile-table/1";
const wire = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

/** Fixed-size selection evidence. Reading a candidate's compatibility must
 * not hydrate its complete native row and payload-location table. */
export function minimapRowSummary(rows) {
  const fonts = Array(8).fill(0);
  for (const row of rows) fonts[(row.fontDependencies ?? 7) & 7]++;
  return { version: 1, count: rows.length, fonts };
}

/** Keep the existing profile selection fields small. The immutable row/tile
 * tables of other widths and themes need not become objects at reader boot. */
export function encodeMinimapProfileTable(value) {
  if (value?.version !== 1 || !Array.isArray(value.profiles)) throw Error("Invalid native profile table");
  const profiles = [],
    payloads = [];
  let offset = 0;
  for (const profile of value.profiles) {
    const text = encodeBase64(gzipSync(new TextEncoder().encode(wire(profile)), { level: 6, mtime: 0 }));
    profiles.push({
      profile: profile.profile,
      ...(Array.isArray(profile.rows) ? { rowSummary: minimapRowSummary(profile.rows) } : {}),
      fields: Object.keys(profile),
      sidebars: Object.fromEntries(
        Object.entries(profile.sidebars ?? {}).map(([kind, sidebar]) => [
          kind,
          {
            width: sidebar.width,
            fontSignature: sidebar.fontSignature,
            ...(sidebar.background === undefined ? {} : { background: sidebar.background }),
            ...(sidebar.appearance === undefined ? {} : { appearance: sidebar.appearance }),
            fields: Object.keys(sidebar),
          },
        ]),
      ),
      offset,
      length: text.length,
    });
    payloads.push(text);
    offset += text.length;
  }
  return wire({ ...value, format, profiles }) + "\n" + payloads.join("");
}

/** Metadata and compressed bodies share the replaceable node. Only a selected
 * profile is inflated, parsed and retained; earlier raw tables remain readable. */
export function decodeMinimapProfileTable(text) {
  const boundary = text.indexOf("\n");
  let header = null;
  if (boundary >= 0)
    try {
      header = JSON.parse(text.slice(0, boundary));
    } catch {
      // Earlier inline products can contain ordinary pretty-printed JSON.
    }
  if (header?.format !== format && header?.format !== legacyFormat) {
    const value = JSON.parse(text);
    return value?.version === 1 && Array.isArray(value.profiles) ? expandMinimapFragmentProfiles(value) : [];
  }
  if (header.version !== 1 || !Array.isArray(header.profiles)) throw Error("Invalid native profile table");
  const start = boundary + 1;
  return header.profiles.map((entry) => {
    if (
      !entry.profile ||
      !Array.isArray(entry.fields) ||
      !Number.isSafeInteger(entry.offset) ||
      !Number.isSafeInteger(entry.length) ||
      entry.offset < 0 ||
      entry.length < 1 ||
      start + entry.offset + entry.length > text.length
    )
      throw Error("Invalid native profile record");
    let decoded;
    const read = () => {
      if (decoded) return decoded;
      const body = text.slice(start + entry.offset, start + entry.offset + entry.length);
      return (decoded = expandMinimapFragmentProfiles({
        ...header,
        profiles: [
          JSON.parse(
            header.format === format ? new TextDecoder().decode(gunzipSync(decodeBase64(body))) : body,
          ),
        ],
      })[0]);
    };
    const result = { profile: entry.profile };
    if (entry.rowSummary) result.rowSummary = entry.rowSummary;
    if (entry.fields.includes("sidebars")) {
      result.sidebars = {};
      for (const [kind, sidebar] of Object.entries(entry.sidebars ?? {})) {
        const target = { width: sidebar.width, fontSignature: sidebar.fontSignature };
        if (sidebar.background !== undefined) target.background = sidebar.background;
        if (sidebar.appearance !== undefined) target.appearance = sidebar.appearance;
        for (const key of sidebar.fields)
          if (!Object.hasOwn(target, key))
            Object.defineProperty(target, key, {
              enumerable: true,
              get: () => read().sidebars[kind][key],
            });
        result.sidebars[kind] = target;
      }
    }
    for (const key of entry.fields)
      if (!Object.hasOwn(result, key))
        Object.defineProperty(result, key, { enumerable: true, get: () => read()[key] });
    return result;
  });
}
