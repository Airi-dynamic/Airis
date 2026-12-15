export { nativeFontEnvironment as diagramFontEnvironment } from "../../figures/measurement/native-font-environment";

/** All other exact formatting inputs still match. Font status alone can be
 * disregarded only after the complete native producer settled every member,
 * and only while its actual FontFace objects/descriptors remain identical. */
export function diagramEnvironmentMatches(
  before: string,
  after: string,
  settledFonts?: string,
  currentFonts?: string,
): boolean {
  if (settledFonts && settledFonts !== currentFonts) return false;
  if (before === after) return true;
  if (!settledFonts) return false;
  const prior: unknown[] = JSON.parse(before),
    current: unknown[] = JSON.parse(after);
  return (
    prior.length === current.length && prior.every((value, index) => index === 2 || value === current[index])
  );
}
