/**
 * Optional explicit leases for experiment directories and previews. Without a
 * lease an object is still governed by its evidence (holders, writes, session
 * references); a lease only states intent and survives idle migration.
 */
import path from "node:path";
import { readFile, readdir, unlink } from "node:fs/promises";
import { absent, processStart, sha, writeJson } from "./space-util.mjs";

const leaseDirectory = (space) => path.join(space, "leases");
const leaseFile = (space, lease) => {
  const identity = [lease.kind, lease.path];
  if (lease.kind === "preview") identity.push(lease.host ?? "127.0.0.1", String(lease.port));
  if (lease.lifecycle === "idle") identity.push(lease.token);
  return path.join(leaseDirectory(space), sha(identity.join("\0")) + ".json");
};

export async function writeLease(space, lease) {
  const value = { abi: "docs-space-lease/1", createdAt: Date.now(), ...lease };
  if (!path.isAbsolute(value.path)) throw Error("lease path must be absolute");
  await writeJson(leaseFile(space, value), value);
  return value;
}

/** A preview only removes its own registration, never a replacement server's. */
export async function removePreviewLease(space, lease) {
  await unlink(leaseFile(space, lease)).catch(absent());
}

async function previewExited(lease) {
  if (lease.lifecycle !== "idle" || !lease.token || !Number.isInteger(lease.pid) || lease.pid <= 0)
    return false;
  try {
    process.kill(lease.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    if (error.code !== "EPERM") throw error;
  }
  const start = lease.start && (await processStart(lease.pid));
  return Boolean(start && start !== lease.start);
}

export async function readLeases(space, now = Date.now()) {
  const leases = [];
  for (const name of await readdir(leaseDirectory(space)).catch(absent([]))) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(leaseDirectory(space), name);
    const value = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (value?.abi !== "docs-space-lease/1") continue;
    if (value.kind === "preview" && typeof value.path === "string" && leaseFile(space, value) === file) {
      if (await previewExited(value)) {
        await removePreviewLease(space, value);
        continue;
      }
    }
    // Expired leases are kept for a week so a stopped preview can be restarted.
    if (value.expiresAt && now - value.expiresAt > 7 * 86400e3) {
      await unlink(file).catch(absent());
      continue;
    }
    leases.push({ ...value, file, active: !value.expiresAt || value.expiresAt > now });
  }
  return leases;
}

export const activeLeaseFor = (leases, target) =>
  leases.find((lease) => lease.active && (target === lease.path || target.startsWith(lease.path + path.sep)));
