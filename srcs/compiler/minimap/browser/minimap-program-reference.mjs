/** Private optimization references. These identify CAS bytes, never pixels or
 * producer authority. Readers must also match the current input recipe. */
export const nativeProgramFamilies = Object.freeze({
  fragment: ["fragment"],
  logical: ["logical"],
  sidebar: ["sidebar"],
  lossless: ["lossless"],
  atlas: ["atlas"],
  diagram: ["diagram"],
  fragmentProducers: ["proof", "layout", "description"],
  sidebarProducers: ["sidebarProof", "sidebarLayout"],
});
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function validNativeProgramReference(value, family) {
  const names = nativeProgramFamilies[family];
  return Boolean(
    names &&
    value?.kind === "native-minimap-programs" &&
    value.version === 1 &&
    value.family === family &&
    hex(value.recipe) &&
    Object.keys(value).sort().join(",") === "family,kind,programs,recipe,version" &&
    value.programs &&
    typeof value.programs === "object" &&
    !Array.isArray(value.programs) &&
    Object.keys(value.programs).sort().join(",") === names.slice().sort().join(",") &&
    Object.values(value.programs).every(hex),
  );
}
export function validNativeProgramReferences(value) {
  return Boolean(
    value?.kind === "native-minimap-program-set" &&
    value.version === 1 &&
    Object.keys(value).sort().join(",") === "families,kind,version" &&
    value.families &&
    typeof value.families === "object" &&
    !Array.isArray(value.families) &&
    Object.keys(value.families).sort().join(",") === Object.keys(nativeProgramFamilies).sort().join(",") &&
    Object.keys(nativeProgramFamilies).every((name) =>
      validNativeProgramReference(value.families[name], name),
    ),
  );
}
