/** Host-wide space governance configuration: roots, data volumes, watermarks. */
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hostResourceDirectory } from "../execution/resources/host-resource-state.mjs";
import { GiB } from "./space-util.mjs";

export const spaceDirectory = (resources = hostResourceDirectory()) => path.join(resources, "space");

/**
 * Linked worktrees share one governed checkout: the primary repository owns
 * the hot caches, and every other docs checkout is a worktree copy.
 */
export function primaryRepository(
  from = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
) {
  try {
    const common = execFileSync("git", ["-C", from, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    const absolute = path.resolve(from, common);
    return path.basename(absolute) === ".git" ? path.dirname(absolute) : from;
  } catch {
    return from;
  }
}

export const defaultSpaceConfig = () => ({
  version: 1,
  repository: primaryRepository(),
  home: os.homedir(),
  temporaryRoots: ["/tmp", "/dev/shm"],
  // Only the host's space/config.json can opt mounted storage into migrations.
  dataRoots: [],
  dataScopes: [],
  watermarks: { yellow: 100 * GiB, orange: 60 * GiB, red: 25 * GiB },
  // A data root takes migrations only while it keeps this much free.
  dataMinimumFree: 50 * GiB,
  // Background application by the sentinel; explicit `make space APPLY=1` is always allowed.
  automatic: true,
  // Cache maintenance never needs to move unpublished work or recovery copies.
  automaticMigrations: false,
});

export function loadSpaceConfig(directory = spaceDirectory()) {
  const base = defaultSpaceConfig();
  let override = {};
  try {
    override = JSON.parse(readFileSync(path.join(directory, "config.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw Error(`space config unreadable: ${error.message}`, { cause: error });
  }
  const config = { ...base, ...override, watermarks: { ...base.watermarks, ...override.watermarks } };
  if (process.env.AIRI_DOCS_SPACE_REPOSITORY) config.repository = process.env.AIRI_DOCS_SPACE_REPOSITORY;
  if (process.env.AIRI_DOCS_SPACE_AUTOMATIC === "0") config.automatic = false;
  return config;
}

export function levelFor(availableBytes, watermarks) {
  if (availableBytes == null) return "unknown";
  if (availableBytes < watermarks.red) return "red";
  if (availableBytes < watermarks.orange) return "orange";
  if (availableBytes < watermarks.yellow) return "yellow";
  return "green";
}
export const levelRank = { green: 0, unknown: 0, yellow: 1, orange: 2, red: 3 };
export const levelName = { green: "绿", yellow: "黄", orange: "橙", red: "红", unknown: "未知" };
