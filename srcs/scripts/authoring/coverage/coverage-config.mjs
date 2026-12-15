/** Coverage policy shared by the evaluator and its Markdown report. */
import path from "node:path";
import { projectConfig } from "../../project-config.mjs";

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

const COVERAGE_SETTINGS = deepFreeze(structuredClone(projectConfig.audits.coverage));

export function coverageSettings() {
  return COVERAGE_SETTINGS;
}

export function coverageReportPath(config, projectRoot) {
  return path.resolve(projectRoot, config.site.distRoot, "audit", "code-coverage.md");
}
