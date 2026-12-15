/** Execution settings do not depend on documentation text, portal entries or author skills.
 * Site rendering keeps the full project-config loader and its consumer validation. */
import { loadProjectSettings } from "../config-runtime.mjs";
import { projectRootPath } from "../project-location.mjs";
export { projectRootPath } from "../project-location.mjs";
export const projectSettings = loadProjectSettings(projectRootPath);

// Coverage may exempt a wider set of dependencies than those outside the
// frozen source tree. Only external headers are omitted from citation lookup.
export function isExternalHeader(source) {
  return (
    source.startsWith("/") ||
    projectSettings.site.externalHeaderPrefixes.some((prefix) => source.startsWith(prefix))
  );
}
