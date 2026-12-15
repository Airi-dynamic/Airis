import path from "node:path";
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { hostAccountName, hostResourceDirectory } from "./host-resource-state.mjs";

export function resourcePolicy(directory = hostResourceDirectory()) {
  let config = {};
  try {
    const file = path.resolve(directory, "config.json");
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error("redirected resource policy");
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (Object.keys(config).length && config.version !== 1) throw Error("unknown resource policy");
  const configuredHistory = process.env.AIRI_DOCS_HISTORY_ROOT ?? config.historyRoot;
  const account = configuredHistory === undefined ? hostAccountName() : null;
  const historyRoot = configuredHistory ?? path.join(directory, "history");
  const keepLatest = config.keepLatest ?? 2;
  if (
    !path.isAbsolute(historyRoot) ||
    path.resolve(historyRoot) === path.parse(historyRoot).root ||
    !Number.isSafeInteger(keepLatest) ||
    keepLatest < 1
  )
    throw Error("invalid resource policy");
  const previousHistoryRoots = config.previousHistoryRoots ?? [];
  const periodicWorkspaces = config.periodicWorkspaces;
  if (
    periodicWorkspaces !== undefined &&
    (!Array.isArray(periodicWorkspaces) ||
      periodicWorkspaces.some(
        (root) =>
          typeof root !== "string" ||
          !path.isAbsolute(root) ||
          path.resolve(root) !== root ||
          root === path.parse(root).root,
      ))
  )
    throw Error("invalid periodic workspace selection");
  if (config.automaticHistory !== undefined && typeof config.automaticHistory !== "boolean")
    throw Error("invalid resource policy");
  if (
    !Array.isArray(previousHistoryRoots) ||
    previousHistoryRoots.some((p) => typeof p !== "string" || !path.isAbsolute(p))
  )
    throw Error("invalid historical storage roots");
  return {
    version: 1,
    historyRoot: path.resolve(historyRoot),
    keepLatest,
    automaticHistory: config.automaticHistory ?? Boolean(configuredHistory || account),
    previousHistoryRoots,
    periodicWorkspaces,
  };
}
