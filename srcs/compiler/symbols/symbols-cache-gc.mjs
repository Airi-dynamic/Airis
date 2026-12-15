/** Build-scoped collection for the shared symbols cache.
 *
 * Each committed build collects the projects its own output owns: the projects
 * named by the semantic gates of its committed state. A request of such a
 * project is superseded, and retires at once, when no committed output state
 * names it and the receipts of the requests this output selected were written
 * after everything the superseded request recorded. A newer request nobody has
 * committed (an unaccepted candidate) and a project whose selected request has
 * no receipt are not certain, so they stay.
 *
 * A retiring request owns what its context, history and deltas claim, the
 * frozen workspace its receipt names and its index change plans. Only those
 * are removed, and only while no surviving claim, record or reachable object
 * still needs them. Entries nobody owns, such as checkpoints of a run killed
 * before it could record its claims, are never guessed at. Nothing here
 * depends on age.
 *
 * Marking reads without the gate, so a concurrent build is never refused a
 * reader. Deletion re-reads ownership under acquireMaintenance(), which
 * refuses while any reader or semantic lease is live, and proceeds only if no
 * ownership record changed since marking; a busy or changed cache is left to
 * the next build. Owned entries
 * go first and the request's records last, its receipt last of all, so an
 * interrupted pass resumes from the same ownership on the next build.
 * Temporary files whose writer process is gone are removed on every pass.
 */
import path from "node:path";
import { chmod, lstat, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { readFileSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { fileStamp } from "../storage/dependencies/file-stamp.mjs";
import { openSemanticCheckpoint } from "../semantic/article/semantic-checkpoint-transaction.mjs";
import {
  acquireMaintenance,
  activeReaderLease,
  sha,
  alive as ownerAlive,
} from "../storage/cache/storage-lifecycle.mjs";
import { isSemanticHeadPath, validateSemanticContext } from "./semantic-context-claims.mjs";

const HASH = /^[a-f0-9]{64}$/u;
const RECORD = /^[a-f0-9]{64}\.json$/u;
const NAMED = /(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/gu;
// Writers name temporaries `<file>.<pid>.<uuid>.tmp` or `stream-<pid>-<uuid>.tmp`.
const TEMPORARY = /(?:\.(\d+)\.|^stream-(\d+)-)[0-9a-f-]{36}\.tmp$/u;
const stamp = (file) => {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw Error("redirected symbol retention record: " + file);
  return info ? fileStamp(info) : null;
};
// Top-level entries whose contents are not records naming objects: content,
// frozen trees, leases, stores with their own lifecycle, claims and reports.
const OPAQUE = new Set([
  "blobs",
  "workspaces",
  "clangd-build",
  "disk-leases",
  "navigation-owned-v1",
  "semantic-contexts",
  "semantic-context-deltas",
  "semantic-context-history",
  "index-change-plans",
]);
// Directories whose direct children may be cache temporaries. Frozen trees are
// excluded: their files belong to the indexed project, whatever their names.
const TEMPORARY_PARENTS = new Set([
  "blobs",
  "receipts",
  "semantic-contexts",
  "semantic-context-deltas",
  "semantic-context-history",
  "index-change-plans",
]);

const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const list = async (directory) =>
  readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const isHeadDirectory = (name) => isSemanticHeadPath(`${name}/${"0".repeat(64)}.json`);
function writerGone(name) {
  const match = TEMPORARY.exec(name);
  if (!match) return false;
  const pid = Number(match[1] ?? match[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/** A dead writer can never publish its temporary, so it is garbage now. */
async function sweepTemporaries(symbols) {
  const removed = { files: 0, bytes: 0 };
  const sweep = async (directory) => {
    for (const entry of await list(directory)) {
      if (!entry.isFile() || !writerGone(entry.name)) continue;
      const file = path.join(directory, entry.name),
        info = await lstat(file).catch(missing);
      if (!info?.isFile()) continue;
      await unlink(file).catch(missing);
      removed.files++;
      removed.bytes += info.blocks * 512;
    }
  };
  await sweep(symbols);
  for (const entry of await list(symbols)) {
    if (!entry.isDirectory() || !(isHeadDirectory(entry.name) || TEMPORARY_PARENTS.has(entry.name))) continue;
    const directory = path.join(symbols, entry.name);
    await sweep(directory);
    if (entry.name === "nodes" || entry.name === "blobs" || entry.name === "semantic-context-deltas")
      for (const child of await list(directory))
        if (child.isDirectory()) await sweep(path.join(directory, child.name));
  }
  return removed;
}

/** Every request this cache knows, with what it recorded and claims. */
async function readOwnership(symbols, witnesses) {
  const requests = new Map();
  const entry = (request) => {
    let value = requests.get(request);
    if (!value)
      requests.set(
        request,
        (value = { request, project: null, receipt: null, written: 0, records: [], claims: [] }),
      );
    return value;
  };
  const note = (value, file, info) => {
    value.records.push({ file, mtimeMs: info.mtimeMs });
    value.written = Math.max(value.written, info.mtimeMs);
  };
  const records = async (directory, visit) => {
    stamp(directory);
    for (const item of await list(directory)) {
      if (item.isSymbolicLink()) throw Error("redirected symbol ownership");
      if (!item.isFile() || !RECORD.test(item.name)) {
        if (item.name.endsWith(".json")) throw Error("unclassified symbol ownership");
        continue;
      }
      const file = path.join(directory, item.name),
        info = await lstat(file).catch(missing);
      if (!info) continue;
      const version = stamp(file);
      const record = await readJson(file);
      if (!record || !version || stamp(file) !== version) throw Error("symbol ownership changed: " + file);
      witnesses.set(file, version);
      await visit(item.name.slice(0, -5), record, file, info);
    }
  };
  await records(path.join(symbols, "receipts"), (request, receipt, file, info) => {
    const value = entry(request);
    if (
      receipt.request !== request ||
      !receipt.project ||
      (receipt.version !== undefined && receipt.version !== 1)
    )
      throw Error("unknown symbol receipt: " + file);
    value.receipt = {
      file,
      version: receipt.version,
      mtimeMs: info.mtimeMs,
      snapshot: HASH.test(receipt.snapshot) ? receipt.snapshot : null,
    };
    value.written = Math.max(value.written, info.mtimeMs);
    if (typeof receipt.project === "string") value.project = receipt.project;
  });
  const claims = (value, record, file, info) => {
    value.project ??= typeof record.project === "string" ? record.project : null;
    value.claims.push(record);
    note(value, file, info);
  };
  await records(path.join(symbols, "semantic-contexts"), (request, record, file, info) => {
    validateSemanticContext(record);
    if (record.request !== request || record.abi === "semantic-head-claims/1")
      throw Error("mismatched semantic context: " + file);
    claims(entry(request), record, file, info);
  });
  await records(path.join(symbols, "semantic-context-history"), (epoch, record, file, info) => {
    validateSemanticContext(record);
    if (record.abi !== "semantic-head-claims/1" || record.epoch !== epoch)
      throw Error("invalid semantic context history: " + file);
    claims(entry(record.request), record, file, info);
  });
  const deltas = path.join(symbols, "semantic-context-deltas");
  for (const item of await list(deltas))
    if (item.isDirectory() && HASH.test(item.name))
      await records(path.join(deltas, item.name), (_, record, file, info) => {
        validateSemanticContext(record);
        claims(entry(record.request), record, file, info);
      });
  await records(path.join(symbols, "index-change-plans"), (name, plan, file, info) => {
    if (!HASH.test(plan.request) || plan.identity !== name) return;
    const value = entry(plan.request);
    value.project ??= typeof plan.project === "string" ? plan.project : null;
    note(value, file, info);
    (value.plans ??= []).push({ file, mtimeMs: info.mtimeMs, identity: name, prepared: plan.prepared });
  });
  return requests;
}

/** A plan reports one index run. Each run replaces the previous report of the
 * same request, so only the newest plan and the prepared plan it completes
 * stay. Plans are reports: no run reads them back. */
function supersededPlans(requests, current, retired) {
  const plans = [];
  for (const value of requests.values()) {
    if (!current.has(value.project) || retired.has(value.request) || !value.plans?.length) continue;
    const newest = value.plans.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
    for (const plan of value.plans)
      if (plan !== newest && plan.identity !== newest.prepared) plans.push(plan);
  }
  return plans;
}

/** Splits claims into what retiring requests own and what everything else keeps. */
function decide(requests, { current, live }) {
  const retired = new Set();
  for (const [project, selected] of current) {
    const anchors = [...selected].map((request) => {
      const owner = requests.get(request);
      return owner?.project === project && owner.receipt;
    });
    // A selected request that is not indexed yet proves nothing about the others.
    if (!anchors.length || anchors.some((receipt) => !receipt)) continue;
    const anchor = Math.min(...anchors.map((receipt) => receipt.mtimeMs));
    for (const value of requests.values())
      if (
        value.receipt &&
        value.project === project &&
        !selected.has(value.request) &&
        !live.has(value.request) &&
        value.written <= anchor
      )
        retired.add(value.request);
  }
  const side = () => ({ objects: new Set(), heads: new Map(), snapshots: new Set() });
  const owned = side(),
    kept = side();
  for (const value of requests.values()) {
    const target = retired.has(value.request) ? owned : kept;
    for (const record of value.claims) {
      for (const object of record.objects ?? []) target.objects.add(object);
      for (const head of record.heads ?? []) {
        if (target === kept) kept.heads.set(head.file, true);
        else {
          const proofs = owned.heads.get(head.file) ?? { digests: new Set(), legacyThrough: -Infinity };
          proofs.digests.add(head.witness);
          if (value.receipt.version === undefined)
            proofs.legacyThrough = Math.max(proofs.legacyThrough, value.receipt.mtimeMs);
          owned.heads.set(head.file, proofs);
        }
      }
    }
    if (value.receipt?.snapshot) target.snapshots.add(value.receipt.snapshot);
  }
  return { requests, retired, owned, kept };
}

/** Requests of `current` projects other than the selected ones: the only ones
 * that could retire, so the only reason to read other outputs' states.
 * Without them nothing retires and marking stops before scanning. */
const contested = (requests, current) =>
  [...requests.values()].some(
    (value) => current.get(value.project) && !current.get(value.project).has(value.request),
  );

// Atomic publishers change their parent directory even when a prior name is
// reused. A reader coming and going between mark and sweep changes disk-leases.
// Keep those generations as well as the versions of the ownership records.
function generation(symbols) {
  const dirs = [
    "disk-leases",
    "receipts",
    "semantic-contexts",
    "semantic-context-history",
    "index-change-plans",
    "semantic-context-deltas",
    "semantic-cache-transactions",
  ];
  const delta = path.join(symbols, "semantic-context-deltas");
  if (stamp(delta)) for (const name of readdirSync(delta)) dirs.push("semantic-context-deltas/" + name);
  return dirs
    .sort()
    .map((dir) => dir + "@" + stamp(path.join(symbols, dir)))
    .join("\n");
}
const EMPTY_PLAN = { heads: [], blobs: [], directories: [], scannedBlobs: 0, scannedBytes: 0 };

async function mark(symbols, { retired, owned, kept }) {
  if (!retired.size) return EMPTY_PLAN;
  const commits = new Map(),
    pins = new Set(),
    present = new Set(),
    candidates = new Map(),
    versions = new Map();
  let checkpoints = 0,
    expanded = 0;
  const retiring = new Set([...retired].map((request) => `receipts/${request}.json`));
  const top = await list(symbols);
  const body = async (file, text) => {
    const record = JSON.parse(text);
    if (record?.schema === "semantic-checkpoint-root/1") {
      const decoded = await openSemanticCheckpoint(file, record, { root: symbols, cacheCommits: commits });
      const payload = decoded.toString("utf8");
      const value = JSON.parse(payload);
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        value.schema?.startsWith("semantic-checkpoint-")
      )
        throw Error("invalid semantic checkpoint body");
      checkpoints++;
      return record.commit.sha256 + "\n" + payload;
    }
    if (
      record?.schema?.startsWith?.("semantic-checkpoint-") &&
      record.schema !== "semantic-checkpoint-commit/1"
    )
      throw Error("unsupported semantic checkpoint");
    return text;
  };
  const inspect = async (directory, heads = false) => {
    versions.set(directory, stamp(directory));
    for (const entry of await list(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Error("redirected symbol record: " + file);
      if (entry.isDirectory()) {
        await inspect(file, heads);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const relative = path.relative(symbols, file);
      if (retiring.has(relative)) continue;
      const raw = readFileSync(file, "utf8");
      const text = await body(file, raw);
      // Copy matches out of the parent string. V8 sliced strings can
      // otherwise keep entire multi-megabyte receipts alive through sweep.
      const names = new Set();
      for (const [hash] of text.matchAll(NAMED)) names.add(Buffer.from(hash, "hex").toString("hex"));
      const key = path.basename(file, ".json");
      const proofs = owned.heads.get(relative);
      if (
        !heads ||
        !isSemanticHeadPath(relative) ||
        !proofs ||
        kept.heads.has(relative) ||
        // Versioned writers witness the actual bytes. A legacy, unversioned
        // receipt can only cover a plain head already present at commit with
        // every outgoing address explicitly owned by retiring claims.
        (!proofs.digests.has(sha(raw)) &&
          (text !== raw ||
            lstatSync(file).mtimeMs > proofs.legacyThrough ||
            !names.size ||
            [...names].some((hash) => !owned.objects.has(hash)))) ||
        [...names].some((hash) => kept.objects.has(hash))
      ) {
        for (const name of names) pins.add(name);
        continue;
      }
      const info = lstatSync(file);
      const rows = candidates.get(key) ?? [];
      rows.push({ file, relative, key, names, mtimeMs: info.mtimeMs });
      candidates.set(key, rows);
    }
  };
  for (const entry of top) {
    if (entry.isSymbolicLink()) throw Error("redirected symbols entry");
    if (entry.isDirectory() && !OPAQUE.has(entry.name) && entry.name !== "lsp-state")
      await inspect(path.join(symbols, entry.name), isHeadDirectory(entry.name));
    if (entry.isFile() && entry.name.endsWith(".json"))
      for (const [hash] of (
        await body(path.join(symbols, entry.name), readFileSync(path.join(symbols, entry.name), "utf8"))
      ).matchAll(NAMED))
        pins.add(hash);
  }
  const root = path.join(symbols, "blobs");
  stamp(root);
  for (const bucket of await list(root)) {
    if (bucket.isSymbolicLink()) throw Error("redirected symbol bucket");
    if (!bucket.isDirectory() || !/^[a-f0-9]{2}$/u.test(bucket.name)) continue;
    for (const entry of await list(path.join(root, bucket.name))) {
      if (entry.isSymbolicLink()) throw Error("redirected symbol object");
      if (entry.isFile() && HASH.test(entry.name) && entry.name.startsWith(bucket.name))
        present.add(entry.name);
    }
  }
  const blob = (hash) => path.join(root, hash.slice(0, 2), hash);
  // Reachability alternates in both directions. A live CAS object can name
  // another head which in turn protects a checkpoint commit and more blobs.
  const alive = new Set(),
    frontier = [];
  const keep = (hash) => {
    if (candidates.has(hash)) {
      const rows = candidates.get(hash);
      candidates.delete(hash);
      for (const row of rows)
        for (const name of row.names)
          if (!pins.has(name)) {
            pins.add(name);
            frontier.push(name);
          }
    }
    if (present.has(hash) && !alive.has(hash)) {
      alive.add(hash);
      frontier.push(hash);
    }
  };
  for (const hash of kept.objects) keep(hash);
  for (const hash of pins) keep(hash);
  const { traceSymbolObjects } = await import("./symbol-object-trace.mjs");
  let scannedBytes = 0;
  const visited = new Set();
  const trace = (named) => {
    if (owned.snapshots.has(named)) pins.add(named);
    if ((present.has(named) && !alive.has(named)) || candidates.has(named)) keep(named);
  };
  const pending = [];
  while (frontier.length) {
    // Resolve head-to-head dependencies before dispatch. Only this owner
    // mutates reachability, receives worker results and authorizes a sweep.
    while (frontier.length) {
      const hash = frontier.pop();
      keep(hash);
      if (!alive.has(hash) || visited.has(hash)) continue;
      visited.add(hash);
      pending.push(hash);
    }
    const stats = await traceSymbolObjects(root, pending, trace, {
      present,
      alive,
      candidates,
      snapshots: owned.snapshots,
    });
    pending.length = 0;
    scannedBytes += stats.scannedBytes;
    expanded += stats.expanded;
  }
  const heads = [];
  for (const rows of candidates.values())
    for (const row of rows) {
      delete row.names;
      heads.push(row);
    }
  const blobs = [];
  for (const hash of owned.objects) {
    if (alive.has(hash) || !present.has(hash)) continue;
    const file = blob(hash),
      info = lstatSync(file);
    if (info.isFile()) blobs.push({ file, hash, mtimeMs: info.mtimeMs, bytes: info.blocks * 512 });
  }
  const needed = (digest) =>
    kept.snapshots.has(digest) || kept.objects.has(digest) || pins.has(digest) || alive.has(digest);
  const workspacesRoot = path.join(symbols, "workspaces"),
    directories = [],
    dropped = new Set();
  for (const digest of owned.snapshots) {
    if (needed(digest)) continue;
    const directory = path.join(workspacesRoot, digest),
      info = await lstat(directory).catch(missing);
    dropped.add(digest);
    if (info?.isDirectory())
      directories.push({ directory, digest, kind: "workspace", mtimeMs: info.mtimeMs });
  }
  const buildRoot = path.join(symbols, "clangd-build");
  if (dropped.size)
    for (const entry of await list(buildRoot)) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(buildRoot, entry.name);
      const configuration = await readJson(path.join(directory, "airi-clangd-configuration.json")).catch(
        (error) => {
          if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
          throw error;
        },
      );
      const workspace = configuration?.workspace;
      // Only a build whose recorded workspace is a dropped snapshot is owned.
      if (typeof workspace !== "string" || path.dirname(workspace) !== workspacesRoot) continue;
      const digest = path.basename(workspace);
      if (!dropped.has(digest)) continue;
      const info = await lstat(directory).catch(missing);
      if (info) directories.push({ directory, digest, kind: "clangd-build", mtimeMs: info.mtimeMs });
    }
  return {
    heads,
    blobs,
    directories,
    scannedBlobs: present.size,
    scannedBytes,
    checkpoints,
    expanded,
    versions,
  };
}

async function removeTree(directory) {
  const info = await lstat(directory).catch(missing);
  if (!info) return;
  if (!info.isDirectory() || (await realpath(directory)) !== directory)
    throw Error("redirected cache directory: " + directory);
  try {
    await rm(directory, { recursive: true });
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    // Frozen trees may drop owner write permission on their directories.
    const grant = async (current) => {
      await chmod(current, 0o700);
      for (const entry of await list(current))
        if (entry.isDirectory()) await grant(path.join(current, entry.name));
    };
    await grant(directory);
    await rm(directory, { recursive: true });
  }
}

const unchanged = async (file, mtimeMs) => (await lstat(file).catch(missing))?.mtimeMs === mtimeMs;

function report(ownership, plan) {
  const byDirectory = {};
  for (const head of plan.heads) {
    const name = head.relative.split("/")[0];
    byDirectory[name] = (byDirectory[name] ?? 0) + 1;
  }
  return {
    requests: ownership.requests.size,
    scannedBlobs: plan.scannedBlobs,
    scannedBytes: plan.scannedBytes,
    checkpoints: plan.checkpoints ?? 0,
    expanded: plan.expanded ?? 0,
    candidates: {
      retiredRequests: [...ownership.retired].sort(),
      heads: byDirectory,
      blobs: plan.blobs.length,
      blobBytes: plan.blobs.reduce((total, blob) => total + blob.bytes, 0),
      workspaces: plan.directories.filter((entry) => entry.kind === "workspace").map((entry) => entry.digest),
      clangdBuilds: plan.directories.filter((entry) => entry.kind === "clangd-build").length,
    },
  };
}

/** `current` maps each project in scope to the requests the committed output
 * selected; `live` (a set, or a function resolving one) holds every request a
 * committed output state names. */
export async function collectSymbolsCache(symbols, { current, live, apply = false, budgetMs = 20000 }) {
  const base = path.resolve(symbols);
  if (!(await lstat(base).catch(missing))) return { status: "absent" };
  if ((await realpath(base)) !== base) throw Error("redirected symbols cache");
  // A live reader would invalidate the generation even if it exited
  // before sweep. Avoid a multi-gigabyte mark that cannot commit.
  if (apply && (await activeReaderLease(base)))
    return { status: "busy", reason: "active symbol reader", retiredRequests: [] };
  current = new Map([...current].map(([project, requests]) => [project, new Set(requests)]));
  const temporaries = apply ? await sweepTemporaries(base) : null;
  const initial = generation(base);
  const witnesses = new Map();
  const requests = await readOwnership(base, witnesses);
  const scope = {
    current,
    live: contested(requests, current)
      ? new Set(typeof live === "function" ? await live() : live)
      : new Set(),
  };
  const ownership = decide(requests, scope);
  const plan = await mark(base, ownership);
  const plans = supersededPlans(requests, current, ownership.retired);
  const result = { status: apply ? "complete" : "dry-run", temporaries, ...report(ownership, plan) };
  result.retiredRequests = result.candidates.retiredRequests;
  result.candidates.plans = plans.length;
  if (!apply || (!ownership.retired.size && !plans.length)) return result;
  let release;
  try {
    release = await acquireMaintenance(base, { cooperative: true });
  } catch (error) {
    // Another reader or a semantic lease is live; the next build collects it.
    return { ...result, status: "busy", reason: error.message };
  }
  const removed = { requests: 0, heads: 0, blobs: 0, blobBytes: 0, directories: 0, records: 0, plans: 0 };
  result.removed = removed;
  const deadline = performance.now() + budgetMs;
  const expired = () => {
    release.checkpoint?.();
    if (performance.now() < deadline) return false;
    result.status = "partial";
    return true;
  };
  try {
    // A run between marking and the gate may have claimed what was marked, or
    // made it reachable; the next build marks against its records instead.
    if (
      generation(base) !== initial ||
      [...(plan.versions ?? [])].some(([d, before]) => stamp(d) !== before)
    ) {
      result.status = "changed";
      return result;
    }
    if (typeof live === "function") scope.live = new Set(await live());
    // Recheck file identity rather than parsing hundreds of MiB of unchanged
    // immutable claims a second time while readers are excluded.
    for (const [file, version] of witnesses) {
      if (expired()) return result;
      if (stamp(file) !== version) {
        result.status = "changed";
        return result;
      }
    }
    if ([...ownership.retired].some((request) => scope.live.has(request))) {
      result.status = "changed";
      return result;
    }
    for (const report of plans) {
      if (expired()) return result;
      if (!(await unchanged(report.file, report.mtimeMs))) continue;
      await unlink(report.file).catch(missing);
      removed.plans++;
    }
    for (const head of plan.heads) {
      if (expired()) return result;
      if (ownership.kept.heads.has(head.relative) || !(await unchanged(head.file, head.mtimeMs))) {
        result.status = "changed";
        return result;
      }
      await unlink(head.file).catch(missing);
      removed.heads++;
    }
    for (const blob of plan.blobs) {
      if (expired()) return result;
      const info = lstatSync(blob.file, { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isFile() || info.mtimeMs !== blob.mtimeMs) {
        result.status = "changed";
        return result;
      }
      unlinkSync(blob.file);
      removed.blobs++;
      removed.blobBytes += blob.bytes;
    }
    for (const entry of plan.directories) {
      if (expired()) return result;
      if (
        ownership.kept.snapshots.has(entry.digest) ||
        ownership.kept.objects.has(entry.digest) ||
        !(await unchanged(entry.directory, entry.mtimeMs))
      )
        continue;
      await removeTree(entry.directory);
      removed.directories++;
    }
    for (const request of ownership.retired) {
      if (expired()) return result;
      const value = ownership.requests.get(request);
      let intact = true;
      for (const record of value.records) {
        if (!(await unchanged(record.file, record.mtimeMs))) {
          intact = false;
          continue;
        }
        await unlink(record.file).catch(missing);
        removed.records++;
        if (path.basename(path.dirname(path.dirname(record.file))) === "semantic-context-deltas")
          await rmdir(path.dirname(record.file)).catch((error) => {
            if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error;
          });
      }
      // The receipt carries the ownership; it goes only after everything else.
      if (!intact || !value.receipt || !(await unchanged(value.receipt.file, value.receipt.mtimeMs)))
        continue;
      await unlink(value.receipt.file).catch(missing);
      removed.requests++;
    }
    return result;
  } catch (error) {
    if (error.code !== "RETIREMENT_DEFERRED") throw error;
    result.status = "partial";
    return result;
  } finally {
    await release();
  }
}

async function outputGates(file) {
  if (!stamp(file)) return [];
  if ((await realpath(file)) !== file) throw Error("redirected symbol output state");
  const state = await readJson(file);
  if (
    !state?.collections ||
    typeof state.collections !== "object" ||
    Array.isArray(state.collections) ||
    (state.version !== undefined && state.version !== 1) ||
    (state.abi !== undefined && state.abi !== "document-compiler/3")
  )
    throw Error("unknown symbol output state: " + file);
  const result = [];
  // Receipt metadata parts hold inputs, dependencyGraph, navigationDelivery
  // and docs. Semantic gates belong to the collection record itself.
  for (const collection of Object.values(state.collections)) {
    if (!collection || typeof collection !== "object" || collection.metadataParts?.values?.gates)
      throw Error("unknown semantic gate owner");
    const gates = collection.gates?.semantics ?? [];
    if (!Array.isArray(gates)) throw Error("invalid semantic gates");
    for (const gate of gates) {
      if (typeof gate?.project !== "string" || !HASH.test(gate.request ?? ""))
        throw Error("unknown semantic gate");
      result.push(gate);
    }
  }
  return result;
}

async function activeCommand(compilerRoot) {
  const commands = path.join(path.dirname(compilerRoot), "semantic-commands");
  if (!stamp(commands)) return false;
  for (const entry of await list(commands)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) return true;
    const command = await readJson(path.join(commands, entry.name));
    if (
      command.schema !== "semantic-command/1" ||
      !["planned", "prepared", "verified", "collected", "failed"].includes(command.status)
    )
      return true;
    if (command.status === "prepared" && (!command.owner || (await ownerAlive(command.owner)))) return true;
    if (command.status === "collected" && command.entry?.endsWith("/collect-semantic-candidate.mjs"))
      return true;
  }
  return false;
}

/** Collects the projects one committed output owns, as named by the semantic
 * gates of its state. Every output state under `compilerRoot` keeps the
 * requests it names; an unreadable state stops the pass, since its claims
 * would be unknown. */
export async function collectOutputSymbols({ symbols, compilerRoot, stateFile, apply = true, budgetMs }) {
  // A full mark can read gigabytes. It is an explicit maintenance operation,
  // never an implicit tail on every committed build.
  if (process.env.AIRI_SYMBOLS_CACHE_COLLECTION !== "1") return { status: "disabled", retiredRequests: [] };
  return collectWorkspaceSymbols({ symbols, compilerRoot, stateFile, apply, budgetMs });
}

export async function collectWorkspaceSymbols({ symbols, compilerRoot, stateFile, apply = false, budgetMs }) {
  const current = new Map();
  const gates = async () => {
    const result = [];
    if (await activeCommand(compilerRoot)) throw Error("semantic command or candidate still active");
    for (const entry of await list(compilerRoot)) {
      if (entry.isSymbolicLink()) throw Error("redirected compiler output");
      if (!entry.isDirectory()) continue;
      for (const name of ["state.json", "cli-state.json"]) {
        const file = path.join(compilerRoot, entry.name, name);
        if (stamp(file + ".journal")) throw Error("pending symbol output transaction");
        result.push(...(await outputGates(file)));
      }
    }
    return result;
  };
  const selected = stateFile ? await outputGates(stateFile) : await gates();
  for (const gate of selected) {
    if (!current.has(gate.project)) current.set(gate.project, new Set());
    current.get(gate.project).add(gate.request);
  }
  if (!current.size) return { status: "empty", retiredRequests: [] };
  const live = async () => {
    const retained = new Set((await gates()).map((gate) => gate.request));
    if (selected.some((gate) => !retained.has(gate.request))) throw Error("selected symbol output changed");
    return retained;
  };
  return collectSymbolsCache(symbols, { current, live, apply, budgetMs });
}
