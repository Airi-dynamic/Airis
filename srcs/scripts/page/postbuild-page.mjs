import { projectConfig } from "../project-config.mjs";
import { pageTransformOptions } from "../../compiler/document/page/page-transform-options.mjs";
import { compilePage as compileCapturedPage } from "./page-transform.mjs";
export { DIAGRAM_MARKER, htmlSafeScript, normalizePageInput, clientScripts } from "./page-transform.mjs";

/** Preserve the public adapter's existing validated project configuration. */
export function compilePage(raw, options) {
  return compileCapturedPage(raw, { ...options, pageTransform: pageTransformOptions(projectConfig) });
}
