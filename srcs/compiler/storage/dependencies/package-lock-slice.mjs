import path from "node:path";

/** Installed package resolution, not every dev-tool entry in the lock, is a
 * projection dependency. Preserve full records (integrity, exports/link
 * provenance, optional/peer/platform fields) and explicit missing edges.
 * Unknown lock schemas and linked packages retain the old whole-lock scope. */
export function packageLockSlice(lockText, roots) {
  const lock = JSON.parse(lockText);
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages || typeof lock.packages !== "object")
    return { abi: "package-lock-slice/fallback", lock };
  const packages = lock.packages,
    reached = new Map(),
    edges = [];
  const packageName = (value) => typeof value === "string" && /^(?:@[\w.-]+\/)?[\w.-]+$/u.test(value);
  const resolve = (owner, name) => {
    if (!packageName(name)) throw Error("invalid locked package dependency: " + name);
    let directory = owner;
    for (;;) {
      if (path.posix.basename(directory) !== "node_modules") {
        const candidate = (directory ? directory + "/" : "") + "node_modules/" + name;
        if (Object.hasOwn(packages, candidate)) return candidate;
      }
      if (!directory) return null;
      const parent = path.posix.dirname(directory);
      directory = parent === "." ? "" : parent;
    }
  };
  const pending = [...new Set(roots)].sort().map((name) => ["", name]);
  while (pending.length) {
    const [owner, name] = pending.pop(),
      target = resolve(owner, name);
    edges.push([owner, name, target]);
    if (!target || reached.has(target)) continue;
    const entry = packages[target];
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.link)
      return { abi: "package-lock-slice/fallback", lock };
    reached.set(target, entry);
    for (const name of [
      ...new Set([
        ...Object.keys(entry.dependencies ?? {}),
        ...Object.keys(entry.optionalDependencies ?? {}),
        ...Object.keys(entry.peerDependencies ?? {}),
      ]),
    ].sort())
      pending.push([target, name]);
  }
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    abi: "package-lock-slice/1",
    roots: [...new Set(roots)].sort(),
    packages: [...reached].sort(([a], [b]) => compare(a, b)),
    edges: edges.sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b))),
  };
}
