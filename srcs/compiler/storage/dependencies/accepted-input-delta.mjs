/** A delta of authenticated captures, never a filesystem watcher observation. */
const address = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const safe = (name) =>
  typeof name === "string" &&
  name &&
  !name.startsWith("/") &&
  !name.includes("\\") &&
  name.split("/").every((part) => part && part !== "." && part !== "..");
const identity = (file) => (file.link === undefined ? [file.hash, file.mode] : ["link", file.link]);
export function acceptedInputDelta(before, after) {
  if (!address(after?.identity) || !Array.isArray(after.files)) throw Error("invalid accepted input capture");
  const previous = new Map((before?.files ?? []).map((file) => [file.name, file]));
  const changes = [];
  for (const file of after.files) {
    if (!safe(file.name)) throw Error("unsafe accepted input path");
    const old = previous.get(file.name);
    if (!old || (old !== file && JSON.stringify(identity(old)) !== JSON.stringify(identity(file))))
      changes.push({
        path: file.name,
        event: old ? "change" : "add",
        before: old ? identity(old) : null,
        after: identity(file),
      });
    previous.delete(file.name);
  }
  for (const file of previous.values())
    changes.push({ path: file.name, event: "unlink", before: identity(file), after: null });
  changes.sort((a, b) => a.path.localeCompare(b.path));
  return {
    version: 1,
    from: address(before?.identity) ? before.identity : null,
    to: after.identity,
    changes,
  };
}
export function matchingAcceptedInputDelta(value, from, to) {
  // Reusing a capture also reuses its acquisition receipt. That receipt may
  // describe an older transition; equality of accepted roots proves no work.
  if (address(from) && from === to) return { version: 1, from, to, changes: [] };
  if (
    !value ||
    value.version !== 1 ||
    !address(from) ||
    value.from !== from ||
    value.to !== to ||
    !Array.isArray(value.changes)
  )
    return null;
  const paths = new Set();
  for (const item of value.changes) {
    if (!safe(item.path) || paths.has(item.path) || !["add", "change", "unlink"].includes(item.event))
      throw Error("invalid accepted input delta");
    paths.add(item.path);
  }
  return value;
}
