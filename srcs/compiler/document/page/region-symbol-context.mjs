import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { scanSourceCitations } from "../../source/bindings/source-citations.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { isCertifiedImmutable } from "../../kernel/value-runtime.mjs";
import { createHash } from "node:crypto";
// The citation map is an owned, deeply immutable input. Save the authenticated
// SHA prefix state rather than canonicalizing and hashing its megabytes again
// for every source region. Copying the state preserves the exact existing key.
const opaqueIdentities = new WeakMap(),
  citationPrefixes = new WeakMap();

/** Project a closed region's inputs, not the whole document's symbol universe.
 * Missing lookups are retained by keeping the binding and an absent project;
 * a later accepted root therefore changes this recipe. Opaque generated/raw
 * markup conservatively retains citations rather than guessing its rendering.
 */
export function regionSymbolContext(node, context, { onWork } = {}) {
  const projects = new Set(),
    literals = new Set(),
    strings = new Set(),
    pending = [node];
  // Keep walking deferred nodes even when there are no citation bindings.
  const scanLiterals = context.symbols || Object.keys(context.citations ?? {}).length > 0;
  let opaque = false,
    needsSymbols = false;
  const textOf = (value) =>
    value.type === "text" ? value.value : (value.children ?? []).map(textOf).join("");
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (scanLiterals && !opaque) strings.add(value);
      continue;
    }
    if (!value || typeof value !== "object") continue;
    if (value.type === "raw" || value.data?.contextPlan) {
      opaque = true;
      strings.clear();
    }
    if (scanLiterals && !opaque && value.tagName === "code") strings.add(textOf(value));
    if (value.data?.deferredSymbols) {
      needsSymbols = true;
      if (!context.symbols) throw Error("missing region symbols identity");
      const props = value.data.deferredSymbols.properties;
      projects.add(resolveSymbolSource(context.symbols.binding, props.dataSource, props.dataRange).project);
    }
    pending.push(...Object.values(value));
  }
  // Raw/generated markup consumes the complete citation map. Scanning its
  // strings cannot affect that projection; repeated exact strings likewise
  // cannot add a new literal or change its first encounter in the ordered Set.
  if (scanLiterals && !opaque)
    for (const value of strings)
      for (const record of scanSourceCitations([value])) literals.add(record.literal);
  const citations = opaque ? (context.citations ?? {}) : {};
  let lookups = 0,
    copied = 0;
  if (!opaque)
    for (const literal of literals) {
      lookups++;
      if (Object.hasOwn(context.citations ?? {}, literal)) {
        citations[literal] = context.citations[literal];
        copied++;
      }
    }
  const symbols = needsSymbols
    ? {
        ...context.symbols,
        projects: Object.fromEntries(
          [...projects]
            .sort()
            .filter((id) => context.symbols.projects[id])
            .map((id) => [id, context.symbols.projects[id]]),
        ),
      }
    : null;
  onWork?.({ regionCitationLookups: lookups, regionCitationCopies: copied });
  return { symbols, citations };
}

/** Opaque generated markup conservatively consumes the whole citation map.
 * Only an owned, deeply immutable map may share its exact encoded identity.
 * Symbols are still encoded for each call, with their original nested JSON key.
 * Mutable citation maps always compute again; the key formula is unchanged. */
export function regionContextIdentity({ symbols, citations }, { onWork } = {}) {
  const context = { symbols, citations };
  const shared = symbols === null && isCertifiedImmutable(citations);
  const known = shared && opaqueIdentities.get(citations);
  if (known) {
    onWork?.({ regionContextKeyBytes: 0, regionContextKeyHits: 1 });
    return known;
  }
  const symbolProperty = isCertifiedImmutable(citations) ? canonical({ symbols }) : null;
  let encoded, key, bytes;
  if (symbolProperty?.startsWith('{"symbols":')) {
    let prefix = citationPrefixes.get(citations);
    if (!prefix) {
      const citationText = canonical(citations);
      prefix = {
        state: createHash("sha256").update('{"citations":').update(citationText).update(',"symbols":'),
        bytes: Buffer.byteLength(citationText),
      };
      citationPrefixes.set(citations, prefix);
    }
    const symbolText = symbolProperty.slice(11, -1);
    key = prefix.state.copy().update(symbolText).update("}").digest("hex");
    bytes = 25 + prefix.bytes + Buffer.byteLength(symbolText);
  } else {
    encoded = canonical(context);
    key = digest(encoded);
    bytes = Buffer.byteLength(encoded);
  }
  if (shared) opaqueIdentities.set(citations, key);
  onWork?.({ regionContextKeyBytes: bytes, regionContextKeyHits: 0 });
  return key;
}
