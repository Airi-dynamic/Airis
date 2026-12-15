import type { Section } from "./reader-outline-navigation";
import { parseInlineJson } from "../../../shared/wire/inline-payload.mjs";
import type { File, Repository } from "../navigation/reader-source-navigation";
export type NavigationManifest = {
  version: number;
  sections: Section[];
  files: File[];
  repositories?: Repository[];
  diagnostics: object[];
};
let current: { marker: HTMLElement; node: ChildNode | null; wire: string; value: NavigationManifest } | null =
  null;
/** A structural patch replaces the marker or its text. All reader consumers
 * share that generation instead of repeatedly parsing the complete catalog. */
export function readerNavigation(): NavigationManifest {
  const marker = document.getElementById("reader-navigation");
  if (marker) {
    const node = marker.firstChild,
      wire = node && !node.nextSibling ? (node.textContent ?? "") : (marker.textContent ?? "");
    if (current?.marker === marker && current.node === node && current.wire === wire) return current.value;
    try {
      const value = parseInlineJson(wire);
      current = { marker, node, wire, value };
      return value;
    } catch {
      /* An incomplete development marker has no navigation yet. */
    }
  }
  return { version: 1, sections: [], files: [], diagnostics: [] };
}
