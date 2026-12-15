/** Import an exact index from the same Git repository. Only immutable content and
 * its exact-request receipt cross worktrees; output ownership stays local. */
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { ContentStore, atomicWrite } from "../store.mjs";
import { NavigationCodecGraph } from "../../navigation/records/navigation-codec.mjs";
import { projectRequestKey } from "../../symbols/symbols-contract.mjs";
import { acquireReader } from "../cache/disk-lifecycle.mjs";
import { ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { missingIndexInput } from "../../symbols/configured-index.mjs";

const execute = promisify(execFile);
const unavailableDonor = (error) =>
  ["EACCES", "EPERM", "CACHE_MAINTENANCE_BUSY"].includes(error?.code) || missingIndexInput(error);

export async function importSiblingWorktreeIndex({
  origin,
  primary,
  cache,
  cacheRelative,
  id,
  project,
  acceptReceipt,
}) {
  const { stdout } = await execute("git", ["-C", origin, "worktree", "list", "--porcelain", "-z"], {
    timeout: 5000,
  }).catch(() => ({ stdout: "" }));
  if (!stdout) return false;
  const originPath = await realpath(origin),
    primaryPath = await realpath(primary).catch((error) => {
      if (missingIndexInput(error)) return null;
      throw error;
    });
  for (const record of stdout.split("\0\0")) {
    const [entry, ...properties] = record.split("\0");
    if (!entry.startsWith("worktree ") || properties.some((p) => /^(?:bare$|prunable(?: |$))/u.test(p)))
      continue;
    const checkout = await realpath(entry.slice("worktree ".length)).catch((error) => {
      if (unavailableDonor(error)) return null;
      throw error;
    });
    if (!checkout || checkout === originPath || checkout === primaryPath) continue;
    const candidate = path.join(checkout, cacheRelative, "symbols");
    // A registered checkout can point its cache at a separately managed tree.
    // Accept only a physical cache within the listed checkout.
    const physical = await realpath(candidate).catch((error) => {
      if (unavailableDonor(error)) return null;
      throw error;
    });
    if (!physical?.startsWith(checkout + path.sep)) continue;
    if (await importWorktreeIndex(cache, physical, id, project, { requireReceipt: true, acceptReceipt }))
      return true;
  }
  return false;
}

export async function importWorktreeIndex(
  cache,
  sourceCache,
  id,
  project,
  { signal, requireReceipt, acceptReceipt } = {},
) {
  if (path.resolve(cache) === path.resolve(sourceCache)) return false;
  const request = projectRequestKey(id, project);
  let index = requireReceipt ? undefined : project.index;
  let donor;
  try {
    const receipt = JSON.parse(await readFile(path.join(sourceCache, "receipts", request + ".json")));
    if (receipt?.version === 1 && receipt.project === id && receipt.request === request) {
      if (acceptReceipt && !(await acceptReceipt(receipt))) return false;
      index = receipt.index;
      donor = receipt;
    }
  } catch (error) {
    if (requireReceipt && unavailableDonor(error)) return false;
    if (!missingIndexInput(error) && !(error instanceof SyntaxError)) throw error;
  }
  if (!/^[a-f0-9]{64}$/u.test(index ?? "")) return false;
  if (
    requireReceipt &&
    (await realpath(cache).catch((error) => {
      if (missingIndexInput(error)) return null;
      throw error;
    })) === sourceCache
  )
    return false;
  if (
    !(
      await stat(sourceCache).catch((error) => {
        if (error.code === "ENOENT" || (requireReceipt && unavailableDonor(error))) return null;
        throw error;
      })
    )?.isDirectory()
  )
    return false;
  await mkdir(cache, { recursive: true });
  let releaseSource;
  let releaseTarget;
  try {
    releaseSource = await acquireReader(sourceCache, { request, signal }).catch((error) => {
      if (requireReceipt && unavailableDonor(error)) return null;
      throw error;
    });
    if (!releaseSource) return false;
    releaseTarget = await acquireReader(cache, { request, signal });
    const source = new NavigationCodecGraph(sourceCache),
      target = new ContentStore(cache);
    const read = source.store.get.bind(source.store),
      copied = new Set();
    let acceptedRequest = !requireReceipt;
    source.store.get = async (hash) => {
      signal?.throwIfAborted();
      const bytes = await read(hash).catch((error) => {
        if (requireReceipt && unavailableDonor(error)) return null;
        throw error;
      });
      if (acceptedRequest && bytes && !copied.has(hash)) {
        await target.adopt(hash, source.store.file(hash));
        copied.add(hash);
      }
      return bytes;
    };
    const indexes = new Map(),
      decoded = source.decode.bind(source);
    source.decode = (bytes) => {
      const value = decoded(bytes);
      if (value.kind === "index") indexes.set(value.request, value);
      return value;
    };
    const { ref, value } = await source.root(index);
    if (value.project !== id || value.request !== request) return false;
    acceptedRequest = true;
    const copy = async (hash, optional = false) => {
      if (copied.has(hash)) return;
      if (!(await source.store.get(hash)) && !optional) throw Error("missing CAS object " + hash);
    };
    // The codec checks typed graph edges. The receiving build still performs
    // its ordinary semantic validation and presentation refresh. Adopt each
    // object during that read so a new worktree need not reopen every blob.
    await source.closure(ref, { signal });
    for (const entry of indexes.values()) {
      const snapshotBytes = await source.store.get(entry.snapshot);
      if (!snapshotBytes) throw Error("missing CAS object " + entry.snapshot);
      const snapshot = JSON.parse(snapshotBytes);
      await mapPool(Object.values(snapshot.files), ioConcurrency(), (file) => copy(file.hash));
      // Reports are optional in the existing reader, but retain them whenever
      // available rather than forcing every new worktree to lose provenance.
      await mapPool(entry.validation?.evidence ?? [], ioConcurrency(), (item) => copy(item.report, true));
    }
    await atomicWrite(
      path.join(cache, "receipts", request + ".json"),
      JSON.stringify({
        version: 1,
        project: id,
        request,
        index,
        ...(donor?.scopeImplementation ? { scopeImplementation: donor.scopeImplementation } : {}),
      }) + "\n",
    );
    return true;
  } catch (error) {
    if (missingIndexInput(error)) return false;
    throw error;
  } finally {
    await releaseTarget?.();
    await releaseSource?.();
  }
}
