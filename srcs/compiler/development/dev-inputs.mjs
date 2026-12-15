import path from "node:path";
import { generationChangeSet } from "../output/generation-change-set.mjs";

export const inside = (root, file) => file === root || file.startsWith(root + path.sep);

/** Broad declared directory dependencies also cover additions, removals and
 * previously absent files. Receipt inputs add dynamically read dependencies. */
export function developmentInputs(root, config, sourceOverride, inputDirectories = []) {
  const source = sourceOverride ? path.resolve(sourceOverride) : path.resolve(root, config.site.srcRoot);
  const directories = [
    source,
    ...[
      "srcs/scripts",
      "srcs/plugins",
      "srcs/src",
      "srcs/compiler",
      "srcs/platform",
      "srcs/ops",
      ...inputDirectories,
      "assets",
      "config",
      config.site.assets.dir,
    ].map((file) => path.resolve(root, file)),
  ];
  const files = [
    "project.yaml",
    "symbols.lock.json",
    "README.md",
    "srcs/package.json",
    "srcs/package-lock.json",
    "srcs/tsconfig.json",
    "srcs/shiki-config.mjs",
  ].map((file) => path.join(root, file));
  return {
    source,
    directories: [...new Set(directories)],
    files,
    isolatedDirectories: [path.resolve(root, ".codex/skills")],
  };
}

export function developmentChange(file, inputs, dynamic = new Set(), event = "unknown") {
  file = path.resolve(file);
  // Discard even stale pre-migration dependency receipts for independently
  // managed skills; they must not trigger document rebuilds or restarts.
  if (inputs.isolatedDirectories?.some((directory) => inside(directory, file))) return null;
  const change = () => ({
    restart: !inside(inputs.source, file),
    reason: "watch",
    changeSet: generationChangeSet({
      continuity: event === "unknown" ? "unknown" : "continuous",
      changes: [{ path: file, event }],
      reasons: ["watch"],
    }),
  });
  if (dynamic.has(file)) return change();
  // The origin may commit either an author edit or generated runtime asset.
  // The final path or an explicitly read dependency owns the notification.
  if (/\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/u.test(file)) return null;
  if (
    !dynamic.has(file) &&
    !inputs.files.includes(file) &&
    !inputs.directories.some((root) => inside(root, file))
  )
    return null;
  if (
    file
      .split(path.sep)
      .some((part) => part === "node_modules" || part === ".git" || part === "__pycache__") ||
    /\.test\.[cm]?[jt]sx?$/.test(file)
  )
    return null;
  return change();
}
