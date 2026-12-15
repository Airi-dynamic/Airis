// Only this reserved grammar may be detached/rebound as compiler placement.
// Authored IDs with the same spelling still require an actual insertion proof.
const natural = "(?:0|[1-9][0-9]*)";
const scope = "[A-Za-z0-9_-]+(?:\\.c[1-9][0-9]*)?";
const scoped = "airi-o-" + scope + "\\.o" + natural + "(?:\\.x" + natural + ")?";
const generated = "(?:airi-search-" + natural + "|" + scoped + ")";
const idPattern = new RegExp("^" + generated + "$", "u");
const insertionPattern = new RegExp('^(?: data-search-owner)?(?: id="(' + generated + ')")?$', "u");
const scopePattern = new RegExp("^" + scope + "$", "u");
const localPattern = new RegExp("^airi-o-(" + scope + ")\\.o(" + natural + ")$", "u");
export const isSearchOwnerScope = (scope) => typeof scope === "string" && scopePattern.test(scope);
export function scopedSearchOwnerParts(id) {
  if (typeof id !== "string") return null;
  const match = localPattern.exec(id),
    local = match ? Number(match[2]) : -1;
  return match && Number.isSafeInteger(local) ? { scope: match[1], local } : null;
}
export const isGeneratedSearchOwnerId = (id) => typeof id === "string" && idPattern.test(id);
export const isSearchOwnerInsertion = (text) => typeof text === "string" && insertionPattern.test(text);
export const searchOwnerInsertionId = (text) =>
  typeof text === "string" ? insertionPattern.exec(text)?.[1] : undefined;
export function scopedSearchOwnerId(scope, local) {
  if (!scopePattern.test(scope) || !Number.isSafeInteger(local) || local < 0)
    throw Error("invalid native search owner identity");
  return "airi-o-" + scope + ".o" + local;
}
export function scopedSearchSegmentId(scope, local) {
  if (!scopePattern.test(scope) || !Number.isSafeInteger(local) || local < 0)
    throw Error("invalid native search segment identity");
  return "airi-t-" + scope + ".s" + local;
}
