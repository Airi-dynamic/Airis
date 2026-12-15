import { navigationPhysicalRef } from "./navigation-bundle-contract.mjs";

export function navigationBundleEntries(binding) {
  if (
    binding?.version !== 3 ||
    !binding.projects ||
    typeof binding.projects !== "object" ||
    Array.isArray(binding.projects)
  )
    throw Error("Invalid navigation bundle entries");
  const entries = new Map();
  for (const [project, value] of Object.entries(binding.projects)) {
    if (
      !/^[a-f0-9]{64}$/u.test(project) ||
      !value?.entries ||
      typeof value.entries !== "object" ||
      Array.isArray(value.entries)
    )
      throw Error("Invalid navigation project entries");
    for (const [hash, physical] of Object.entries(value.entries)) {
      if (!/^[a-f0-9]{64}$/u.test(hash)) throw Error("Invalid native entry identity");
      navigationPhysicalRef(physical);
      const known = entries.get(hash);
      if (known && (known.hash !== physical.hash || known.bytes !== physical.bytes))
        throw Error("Conflicting navigation entry delivery");
      entries.set(hash, { hash: physical.hash, bytes: physical.bytes });
    }
    if (!entries.has(project)) throw Error("Missing navigation project entry");
  }
  return entries;
}
