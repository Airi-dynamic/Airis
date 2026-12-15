/** Paths are transport addresses, not semantic identities. Rebase only from
 * attested project roots or explicit frozen (name, content hash) bindings.
 * Never recognize an SDK by basename or by a guessed node_modules prefix. */
import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";

export const tsSourceInventory = (sources) =>
  keyOf(
    "tsserver-frozen-response-inventory/1",
    [...sources.values()].map((source) => [source.name, source.hash]).sort(([a], [b]) => a.localeCompare(b)),
  );

const pathKeys = new Set(["file", "fileName", "projectFileName", "filesToSearch"]);
function visit(value, transform, key) {
  if (Array.isArray(value)) return value.map((item) => visit(item, transform, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, visit(item, transform, name)]),
    );
  return typeof value === "string" && pathKeys.has(key) ? transform(value) : value;
}

export function tsResponseSourceBindings(response, sources, directory) {
  const bindings = new Map();
  visit(response, (name) => {
    if (path.isAbsolute(name) && !name.startsWith(directory + path.sep)) {
      const source = sources.get(path.resolve(name));
      if (source) {
        if (typeof source.name !== "string" || !/^[a-f0-9]{64}$/u.test(source.hash ?? ""))
          throw Error("tsserver response source has no frozen identity");
        bindings.set(name, { path: name, name: source.name, hash: source.hash });
      }
    }
    return name;
  });
  return [...bindings.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// A session finishes enumerating and sealing the project before it reads
// answers. Build the reverse inventory once, not once per cached RPC.
export function tsResponseRebaser(sources, directory) {
  const current = new Map();
  for (const [absolute, source] of sources) {
    const key = JSON.stringify([source.name, source.hash]);
    if (current.has(key) && current.get(key) !== absolute)
      throw Error("ambiguous frozen tsserver source identity");
    current.set(key, absolute);
  }
  return (response, capture) => rebaseTsResponse(response, capture, directory, current);
}

function rebaseTsResponse(response, capture, directory, current) {
  if (!Array.isArray(capture.sourceBindings))
    throw Error("tsserver cache lacks frozen response path bindings");
  const rebound = new Map();
  for (const binding of capture.sourceBindings) {
    if (
      !binding ||
      !path.isAbsolute(binding.path ?? "") ||
      !/^[a-f0-9]{64}$/u.test(binding.hash ?? "") ||
      rebound.has(binding.path)
    )
      throw Error("invalid frozen tsserver path binding");
    const target = current.get(JSON.stringify([binding.name, binding.hash]));
    if (!target) throw Error("tsserver cached target is outside the frozen source inventory");
    rebound.set(binding.path, target);
  }
  return visit(
    response,
    (name) =>
      rebound.get(name) ??
      (typeof capture.directory === "string" && name.startsWith(capture.directory + path.sep)
        ? directory + name.slice(capture.directory.length)
        : name),
  );
}
