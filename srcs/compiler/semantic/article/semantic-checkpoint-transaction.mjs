/** Complete captures publish their roots together. Completed raw query pages
 * can survive a later capture failure only after the same full input seal. */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile, mkdir, rm, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
const owner = new AsyncLocalStorage(),
  commits = new Map();
const absent = (message) => Object.assign(Error(message), { code: "ENOENT" });
export const semanticCheckpointTransaction = () => owner.getStore();
export async function readSemanticCheckpoint(file, options) {
  const active = owner.getStore(),
    key = path.resolve(file),
    pending = active?.files.get(key);
  let bytes = pending ? await readFile(pending.stage) : await readFile(file);
  let record;
  try {
    record = JSON.parse(bytes);
  } catch {
    /* Legacy syntax errors belong to the caller. */
  }
  if (record?.schema === "semantic-checkpoint-root/1") bytes = await openSemanticCheckpoint(key, record);
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}

// Collection supplies its own cache and owner. It must authenticate the
// exact wrapper it observed, including the commit, even in a warm process.
export async function openSemanticCheckpoint(key, record, { root, cacheCommits = commits } = {}) {
  if (record?.schema !== "semantic-checkpoint-root/1") throw absent("unknown semantic checkpoint");
  const reference = record.commit;
  if (
    typeof reference?.path !== "string" ||
    !/^[a-f0-9]{64}$/u.test(reference.sha256 ?? "") ||
    typeof record.payload !== "string"
  )
    throw absent("uncommitted semantic checkpoint");
  const filename = path.resolve(path.dirname(key), reference.path);
  if (
    path.basename(filename) !== reference.sha256 + ".json" ||
    path.basename(path.dirname(filename)) !== "semantic-cache-commits"
  )
    throw absent("invalid semantic checkpoint commit");
  const cache = path.dirname(path.dirname(filename)),
    relative = path.relative(cache, key).split(path.sep).join("/");
  if (root && cache !== root) throw absent("foreign semantic checkpoint commit");
  if (relative.startsWith("../") || path.isAbsolute(relative))
    throw absent("semantic checkpoint escaped commit owner");
  const commitKey = filename + ":" + reference.sha256;
  let commit = cacheCommits.get(commitKey);
  if (!commit) {
    if (root && (await realpath(filename)) !== filename) throw absent("redirected checkpoint commit");
    const encoded = await readFile(filename);
    if (digest(encoded) !== reference.sha256) throw absent("corrupt semantic checkpoint commit");
    commit = JSON.parse(encoded);
    if (commit.schema !== "semantic-checkpoint-commit/1" || !commit.entries)
      throw absent("invalid semantic checkpoint commit");
    cacheCommits.set(commitKey, commit);
    if (cacheCommits.size > 128) cacheCommits.delete(cacheCommits.keys().next().value);
  }
  const bytes = Buffer.from(record.payload, "base64");
  if (root && bytes.toString("base64") !== record.payload) throw absent("invalid checkpoint encoding");
  if (commit.entries[relative] !== digest(bytes))
    throw absent("semantic checkpoint is absent from its committed capture");
  return bytes;
}
export async function writeSemanticCheckpoint(file, bytes, { completedRaw = false } = {}) {
  const active = owner.getStore();
  if (!active) return atomicWrite(file, bytes);
  if (active.failed) throw active.failed;
  const target = path.resolve(file),
    relative = path.relative(active.root, target).split(path.sep).join("/");
  if (relative.startsWith("../") || path.isAbsolute(relative))
    throw Error("semantic checkpoint is outside its capture cache");
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
    stage = path.join(active.directory, digest(target) + ".json");
  await atomicWrite(stage, payload);
  active.files.set(target, { stage, relative, hash: digest(payload), completedRaw });
}
export async function withSemanticCheckpointTransaction(root, collect, { signal } = {}) {
  if (!root || owner.getStore()) return collect();
  root = path.resolve(root);
  const directory = path.join(root, "semantic-cache-transactions", randomUUID()),
    started = performance.now();
  const transaction = { root, directory, files: new Map(), verifiers: new Set(), failed: null };
  await mkdir(directory, { recursive: true });
  const publish = async (files, outcome) => {
    const sealStarted = performance.now();
    signal?.throwIfAborted();
    // Initial inode/ctime and byte identities survive until this final seal.
    for (const verify of transaction.verifiers) {
      signal?.throwIfAborted();
      await verify({ full: true });
    }
    const sealMs = performance.now() - sealStarted;
    if (files.size) {
      const entries = Object.fromEntries(
        [...files.values()]
          .sort((a, b) => a.relative.localeCompare(b.relative))
          .map((row) => [row.relative, row.hash]),
      );
      const bytes = Buffer.from(canonical({ schema: "semantic-checkpoint-commit/1", entries })),
        sha256 = digest(bytes),
        commit = path.join(root, "semantic-cache-commits", sha256 + ".json");
      for (const [target, row] of files) {
        const payload = await readFile(row.stage);
        if (digest(payload) !== row.hash) throw Error("provisional semantic checkpoint bytes changed");
        await atomicWrite(
          target,
          canonical({
            schema: "semantic-checkpoint-root/1",
            commit: { path: path.relative(path.dirname(target), commit).split(path.sep).join("/"), sha256 },
            payload: payload.toString("base64"),
          }),
        );
      }
      // Until this one atomic commit, even a partially written set of roots is
      // a cache miss. Cancellation never authorizes staged pages.
      signal?.throwIfAborted();
      await atomicWrite(commit, bytes);
    }
    console.error(
      "[symbols:transaction] " +
        JSON.stringify({
          outcome,
          roots: files.size,
          inputSeals: transaction.verifiers.size,
          sealMs,
          elapsedMs: performance.now() - started,
        }),
    );
  };
  try {
    const result = await owner.run(transaction, collect);
    await publish(transaction.files, "complete-capture");
    return result;
  } catch (error) {
    // collect has settled and closed its native sessions. Already saved pages
    // contain complete raw responses; a later request/coverage failure does
    // not invalidate them when every original input seal still succeeds.
    // Complete reader/NAV capture roots retain their ordinary success boundary.
    const completed = new Map([...transaction.files].filter(([, row]) => row.completedRaw));
    if (!signal?.aborted && completed.size) {
      try {
        await publish(completed, "failed-capture-raw-retained");
      } catch (retentionError) {
        if (!signal?.aborted)
          console.warn("[symbols:transaction] completed raw checkpoints were not retained", retentionError);
      }
    }
    transaction.failed = error;
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
