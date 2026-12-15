/** Read the host producer selection from captured bytes. Source identities and
 * document bindings always come from the portable logical lock. */
import path from "node:path";
import { RESOURCE_RUNTIME } from "../../scripts/config/resource-layout.mjs";
import { readFile } from "node:fs/promises";
import { digest } from "../storage/content-identity.mjs";
import { projectRequestKey, validateSymbolLock } from "../symbols/symbols-contract.mjs";

export async function applyHostIndexRuntimeProjection(
  root,
  lock,
  logicalLockBytes,
  { read = readFile } = {},
) {
  let bytes;
  try {
    bytes = await read(path.join(root, RESOURCE_RUNTIME));
  } catch (error) {
    if (error.code === "ENOENT") return lock;
    throw error;
  }
  const descriptor = JSON.parse(bytes);
  if (
    descriptor?.schema !== "host-index-runtime/1" ||
    descriptor.logicalLockSha256 !== digest(logicalLockBytes) ||
    typeof descriptor.host?.platform !== "string" ||
    typeof descriptor.host?.arch !== "string" ||
    !descriptor.projects ||
    Array.isArray(descriptor.projects) ||
    typeof descriptor.projects !== "object"
  )
    throw Error(
      "host index runtime projection does not match captured symbols.lock.json; prepare the host index runtime before freezing inputs",
    );
  const projected = {
    ...lock,
    projects: { ...lock.projects },
    ...(lock.acceptances === undefined ? {} : { acceptances: { ...lock.acceptances } }),
  };
  for (const [id, row] of Object.entries(descriptor.projects)) {
    const project = lock.projects[id];
    if (
      !project ||
      row?.logicalRequest !== projectRequestKey(id, project) ||
      !row.configuration ||
      Array.isArray(row.configuration) ||
      typeof row.configuration !== "object"
    )
      throw Error("host index runtime projection has a stale logical producer: " + id);
    const resolved = { ...project, configuration: row.configuration };
    if (row.resolvedRequest !== projectRequestKey(id, resolved))
      throw Error("host index runtime projection has an invalid resolved producer: " + id);
    // An old root/policy proves the old tool request, not this installed one.
    // The ordinary configured-index path creates and validates its new result.
    delete resolved.index;
    if (projected.acceptances) delete projected.acceptances[id];
    projected.projects[id] = resolved;
  }
  return validateSymbolLock(projected);
}
