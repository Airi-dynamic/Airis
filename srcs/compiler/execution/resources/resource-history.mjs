/** Cold history owns bytes, not semantic admission. No implicit age deletion.
 * Manifests share uncompressed immutable file objects; restores use new inodes. */
import path from "node:path";
import { resourcePolicy } from "./resource-policy.mjs";
import { acquireHostMemory } from "./host-memory-budget.mjs";
import { mapBoundedIO } from "./bounded-io.mjs";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  lstat,
  realpath,
  copyFile,
  link,
  unlink,
  chmod,
  statfs,
  rm,
  symlink,
} from "node:fs/promises";
import { constants } from "node:fs";
import { acquireBuildLock } from "../../../platform/build-lock.mjs";
import { digest, canonical } from "../../storage/content-identity.mjs";
import {
  durableHistoryWrite,
  durableHistoryWrite as atomicWrite,
  durableHistoryUnlink,
  makeHistoryDirectory,
  syncHistoryPath,
} from "../../storage/proofs/durable-history.mjs";
import {
  planArtifactRetirement,
  applyArtifactRetirement,
  recoverArtifactRetirement,
  treeWitness,
  livePathReferences,
} from "../../storage/cache/disk-retention.mjs";
import { outputCommandInputPins } from "../../command/inputs/command-output-input-pins.mjs";
import { pinPendingCommandInputs } from "../../command/inputs/command-pending-input-pins.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { readImmutableCommandManifest } from "../../command/inputs/command-acquisition-record.mjs";
import { processIdentity, reserveDisk, sha, alive } from "../../storage/cache/disk-lifecycle.mjs";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u,
  hex = /^[a-f0-9]{64}$/u;
const beneath = (base, file) => file === base || file.startsWith(base + path.sep);
const missing = (e) => {
  if (e.code === "ENOENT") return null;
  throw e;
};
const relative = (name) =>
  typeof name === "string" &&
  name &&
  !path.isAbsolute(name) &&
  !name.split(/[\\/]/u).some((x) => !x || x === "." || x === "..");
async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
export const defaultHistoryRoot = () => resourcePolicy().historyRoot;
// These scopes own their own retirement protocols. Use the same classification
// before selecting an automatic candidate and at the archive boundary.
export function managedHistoryTarget(root, target) {
  return [
    ".cache/site",
    ".cache/command-inputs",
    ".cache/semantic-inputs",
    ".cache/releases",
    ".cache/disk-artifacts",
  ].some((name) => beneath(path.join(root, name), target));
}
export class ResourceHistory {
  constructor(directory = defaultHistoryRoot()) {
    this.directory = path.resolve(directory);
  }
  async open() {
    await makeHistoryDirectory(this.directory);
    if ((await realpath(this.directory)) !== this.directory) throw Error("redirected history root");
    for (const name of ["entries", "objects", "operations"]) {
      const dir = path.join(this.directory, name);
      await makeHistoryDirectory(dir);
      if ((await realpath(dir)) !== dir) throw Error("redirected history directory");
    }
  }
  entryFile(id) {
    if (!uuid.test(id)) throw Error("invalid history ID");
    return path.join(this.directory, "entries", id + ".json");
  }
  objectFile(hash) {
    if (!hex.test(hash)) throw Error("invalid history object");
    return path.join(this.directory, "objects", hash);
  }
  async entry(id) {
    const file = this.entryFile(id),
      info = await lstat(file);
    if (!info.isFile() || (await realpath(file)) !== file) throw Error("redirected history entry");
    const value = JSON.parse(await readFile(file));
    if (value.abi !== "resource-history/1" || value.id !== id || !hex.test(value.manifest))
      throw Error("invalid history entry");
    return value;
  }
  async manifest(record) {
    const file = this.objectFile(record.manifest),
      bytes = await readFile(file);
    if ((await realpath(file)) !== file || digest(bytes) !== record.manifest)
      throw Error("corrupt history manifest");
    const value = JSON.parse(bytes);
    if (value.abi !== "resource-history-tree/1" || !Array.isArray(value.files))
      throw Error("invalid history manifest");
    for (const row of value.files) {
      if (
        !relative(row.name) ||
        !hex.test(row.hash) ||
        !Number.isSafeInteger(row.bytes) ||
        row.bytes < 0 ||
        !Number.isInteger(row.mode) ||
        row.mode < 0 ||
        row.mode > 0o777
      )
        throw Error("invalid history file");
    }
    if (new Set(value.files.map((x) => x.name)).size !== value.files.length)
      throw Error("duplicate history path");
    if (
      value.directories !== undefined &&
      (!Array.isArray(value.directories) || value.directories.some((name) => !relative(name)))
    )
      throw Error("invalid history directories");
    if (
      value.links !== undefined &&
      (!Array.isArray(value.links) || value.links.some((row) => !relative(row.name) || !relative(row.target)))
    )
      throw Error("invalid history links");
    const fileNames = new Set(value.files.map((row) => row.name));
    for (const row of value.links ?? []) {
      if (fileNames.has(row.name)) throw Error("duplicate history link");
      fileNames.add(row.name);
      if (
        !value.files.some((file) => file.name === row.target || file.name.startsWith(row.target + "/")) &&
        !(value.directories ?? []).includes(row.target)
      )
        throw Error("missing archived link target");
    }
    return value;
  }
  async putFile(file, expected) {
    const before = await lstat(file, { bigint: true });
    if (!before.isFile()) throw Error("history source must be a regular file");
    const hash = await hashFile(file);
    if (expected && hash !== expected) throw Error("frozen input digest differs");
    const target = this.objectFile(hash);
    const found = await lstat(target).catch(missing);
    if (found) {
      if (!found.isFile() || (await realpath(target)) !== target || (await hashFile(target)) !== hash)
        throw Error("corrupt existing history object");
    } else {
      const temporary = path.join(this.directory, "operations", randomUUID() + ".tmp");
      try {
        await copyFile(file, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        if ((await hashFile(temporary)) !== hash) throw Error("history source changed during copy");
        await chmod(temporary, 0o444);
        await syncHistoryPath(temporary);
        try {
          await link(temporary, target);
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          if ((await realpath(target)) !== target || (await hashFile(target)) !== hash)
            throw Error("corrupt racing history object", { cause: e });
        }
      } finally {
        await unlink(temporary).catch(missing);
      }
    }
    // Includes imported objects from versions without a durable commit marker.
    // The objects directory is synced once when the manifest is published.
    if (found) await syncHistoryPath(target);
    const after = await lstat(file, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw Error("history source changed during import");
    return { hash, bytes: Number(after.size), mode: Number(after.mode) & 0o777 };
  }
  async list() {
    await this.open();
    const result = [];
    for (const name of await readdir(path.join(this.directory, "entries"))) {
      if (!name.endsWith(".json")) continue;
      result.push(await this.entry(name.slice(0, -5)));
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  async archive(
    root,
    target,
    { description, task = "manual", removeHot = true, signal, onProgress, id = randomUUID() } = {},
  ) {
    const memory = await acquireHostMemory({
      requestedBytes: 512 * 2 ** 20,
      minimumBytes: 256 * 2 ** 20,
      purpose: "resource-history",
      scope: target,
    });
    try {
      return await this.captureArchive(root, target, {
        description,
        task,
        removeHot,
        signal,
        onProgress,
        id,
        memory,
      });
    } finally {
      await memory.release();
    }
  }
  /** A lease accounts for manifest working sets as well as streamed file IO.
   * Admission failure always precedes source retirement. */
  async captureArchive(root, target, { description, task, removeHot, signal, onProgress, id, memory }) {
    await this.open();
    root = await realpath(root);
    this.entryFile(id);
    if (await lstat(this.entryFile(id)).catch(missing))
      throw Error("history ID already committed; resume instead");
    target = path.resolve(target);
    if (beneath(root, this.directory) || beneath(this.directory, root) || !beneath(root, target))
      throw Error("history and workspace scopes must be separate");
    const name = path.relative(root, target);
    if (!name.startsWith(".cache/") && !name.startsWith("dist/test/") && !name.startsWith("reports/"))
      throw Error("not a generated artifact scope");
    if (managedHistoryTarget(root, target))
      throw Error("managed caches and releases require their own retirement");
    if (typeof description !== "string" || !description.trim()) throw Error("history requires a description");
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    const leases = [];
    let reservation;
    try {
      if (await lstat(this.entryFile(id)).catch(missing))
        throw Error("history ID already committed; resume instead");
      signal?.throwIfAborted();
      const registry = path.join(root, ".cache/disk-artifacts", sha(target) + ".json");
      const readProducer = () => readFile(registry, "utf8").then(JSON.parse).catch(missing);
      const producer = await readProducer();
      if (producer && (producer.abi !== "disk-artifact/1" || producer.path !== target))
        throw Error("invalid history producer metadata");
      // A producer may reclaim this path at any time. Stop the slow import
      // promptly, then still require a complete locked witness at retirement.
      let nextCheck = 0;
      const checkProducer = async (force = false) => {
        if (!force && performance.now() < nextCheck) return;
        nextCheck = performance.now() + 500;
        const current = await readProducer();
        if (current?.run !== producer?.run || current?.current || current?.pinned)
          throw Object.assign(Error("output producer changed during archive"), {
            code: "RETIREMENT_DEFERRED",
          });
      };
      const plan = await planArtifactRetirement(root, [target]);
      if (plan.candidates.length !== 1)
        throw Error("artifact is protected or unregistered: " + JSON.stringify(plan.retained));
      let workingBytes = 256 * 2 ** 20 + plan.candidates[0].files * 2048;
      await memory.resize(Math.ceil(workingBytes), { minimum: Math.ceil(workingBytes) });
      // Output pins can advance during a cold copy. Give the archive its
      // own readers before releasing the snapshot registry, just as a release
      // does. Neither producer admission nor GC waits on the history disk.
      const directory = path.join(root, ".cache/command-inputs");
      const unlock = await acquireCommandInputLock(path.join(directory, "command.lock"), { signal });
      const inputs = new Map();
      try {
        const pins = await outputCommandInputPins({ root, directory, details: true, pruneMissing: false });
        for (const pin of pins.pins.filter((p) => beneath(target, p.output))) {
          if (inputs.has(pin.snapshot)) continue;
          leases.push(
            await pinPendingCommandInputs({
              root,
              directory,
              capture: { identity: pin.snapshot, manifestPath: pin.manifest },
            }),
          );
          inputs.set(pin.snapshot, { pin });
        }
      } finally {
        await unlock();
      }
      for (const input of inputs.values()) {
        const bytes = (await lstat(input.pin.manifest)).size;
        workingBytes += bytes * 10;
        await memory.resize(Math.ceil(workingBytes), { minimum: Math.ceil(workingBytes) });
        input.manifest = readImmutableCommandManifest(input.pin.manifest, { root });
      }
      const estimatedBytes =
        plan.candidates[0].logicalBytes +
        [...inputs.values()].reduce((n, x) => n + (x.manifest.bytes ?? 0), 0);
      reservation = await reserveDisk(this.directory, { estimatedBytes, purpose: "history-archive" });
      const operation = path.join(this.directory, "operations", id + ".json");
      let record;
      const capture = async () => {
        const files = [],
          directories = [],
          links = [];
        await checkProducer(true);
        await durableHistoryWrite(
          operation,
          canonical({
            abi: "resource-history-operation/1",
            id,
            root,
            target,
            owner: await processIdentity(),
            startedAt: new Date().toISOString(),
          }),
        );
        async function visit(directory, prefix, store) {
          directories.push(prefix);
          for (const item of await readdir(directory, { withFileTypes: true })) {
            signal?.throwIfAborted();
            await checkProducer();
            const file = path.join(directory, item.name),
              name = prefix + "/" + item.name;
            if (item.isDirectory()) await visit(file, name, store);
            else if (item.isFile()) {
              files.push({ name, ...(await store.putFile(file)) });
              onProgress?.({ files: files.length, file });
            } else throw Error("generated artifact contains an unsupported link or special file: " + file);
          }
        }
        await visit(target, "output", this);
        for (const [identity, { pin, manifest }] of inputs) {
          const imported = await mapBoundedIO(
            manifest.files,
            8,
            async (file) => {
              signal?.throwIfAborted();
              await checkProducer();
              if (!relative(file.name)) throw Error("invalid frozen input name");
              if (file.link !== undefined) {
                const inside = path.posix.normalize(
                  path.posix.join(path.posix.dirname(file.name), file.link),
                );
                if (path.isAbsolute(file.link) || !relative(inside))
                  throw Error("frozen link escapes archived inputs");
                const resolved = await realpath(path.join(path.dirname(pin.manifest), inside));
                if (!beneath(path.join(root, ".cache/command-inputs"), resolved))
                  throw Error("frozen link escaped owned storage");
                return {
                  name: "inputs/" + identity + "/" + file.name,
                  target: "inputs/" + identity + "/" + inside,
                  directory: (await lstat(resolved)).isDirectory(),
                };
              }
              const source = await realpath(path.join(path.dirname(pin.manifest), file.name));
              if (!beneath(path.join(root, ".cache/command-inputs"), source))
                throw Error("frozen input escaped owned storage");
              return {
                name: "inputs/" + identity + "/" + file.name,
                ...(await this.putFile(source, file.hash)),
              };
            },
            { signal },
          );
          for (const row of imported) {
            if (!row.target) files.push(row);
            else {
              links.push({ name: row.name, target: row.target });
              if (row.directory) directories.push(row.target);
            }
          }
          files.push({
            name: "inputs/" + identity + "/command-inputs.json",
            ...(await this.putFile(pin.manifest)),
          });
        }
        await checkProducer(true);
        if ((await treeWitness(target)).witness !== plan.candidates[0].witness)
          throw Object.assign(Error("artifact changed during archive"), { code: "RETIREMENT_DEFERRED" });
        const body = Buffer.from(
          canonical({
            abi: "resource-history-tree/1",
            files,
            directories,
            links,
            inputs: [...inputs.keys()],
            boundary:
              "Independent inspection restore; archived command receipts are evidence, not reusable build authorization.",
          }),
        );
        const manifest = digest(body),
          manifestFile = this.objectFile(manifest);
        if (!(await lstat(manifestFile).catch(missing))) {
          await durableHistoryWrite(manifestFile, body);
          await chmod(manifestFile, 0o444);
        } else if ((await hashFile(manifestFile)) !== manifest) throw Error("corrupt history manifest");
        await this.manifest({ manifest });
        await syncHistoryPath(manifestFile);
        await syncHistoryPath(path.join(this.directory, "objects"));
        await syncHistoryPath(path.join(this.directory, "operations"));
        record = {
          abi: "resource-history/1",
          id,
          origin: root,
          source: target,
          description,
          task,
          createdAt: producer?.createdAt ?? new Date().toISOString(),
          endedAt: producer?.finishedAt ?? null,
          archivedAt: new Date().toISOString(),
          lastUsedAt: producer?.lastUsedAt ?? null,
          uses: producer?.uses ?? 0,
          heatBoundary: "Managed creation, producer access and restore only; audits do not increment usage.",
          pinned: false,
          manifest,
          logicalBytes: files.reduce((n, f) => n + f.bytes, 0),
          sourceAllocatedBytes: plan.candidates[0].allocatedBytes,
          allocationConfidence:
            "Source allocation counts unique inodes within this tree; external hard links and CoW sharing can reduce actual reclamation.",
          hotState: "retained",
          sourceWitness: plan.candidates[0].witness,
        };
        record.durability = "file-and-directory-sync/1";
      };
      const commit = async () => {
        await checkProducer(true);
        await durableHistoryWrite(this.entryFile(id), canonical(record));
        await this.beforeHotRetirement(record);
      };
      // Copy optimistically. Retirement reacquires the producer locks and
      // compares the complete tree witness before we publish the cold entry.
      try {
        await capture();
        if (removeHot) {
          const result = await applyArtifactRetirement(
            plan,
            path.join(this.directory, "operations", id + ".retirement.json"),
            {
              beforeDelete: commit,
              preservePreparation: true,
              durable: true,
              persist: (file, value) => durableHistoryWrite(file, canonical(value)),
            },
          );
          record.hotState = "retired";
          record.observedAvailableDeltaBytes = result.observedAvailableDeltaBytes;
          await atomicWrite(this.entryFile(id), canonical(record));
        } else await commit();
      } catch (error) {
        // Preserve recovery evidence once the entry has been committed.
        // Before that point imported objects remain reusable on a retry.
        if (!(await this.entry(id).catch(missing))) {
          await durableHistoryUnlink(operation).catch(missing);
          await checkProducer(true);
        }
        throw error;
      }
      await unlink(operation);
      return record;
    } finally {
      try {
        await Promise.all(leases.map((lease) => lease.release()));
      } finally {
        try {
          await reservation?.();
        } finally {
          await release();
        }
      }
    }
  }
  /** The source remains recoverable until this durable commit has completed. */
  async beforeHotRetirement(record) {
    if (record.durability !== "file-and-directory-sync/1") {
      const manifest = await this.verify(record);
      for (const hash of new Set([record.manifest, ...manifest.files.map((row) => row.hash)]))
        await syncHistoryPath(this.objectFile(hash));
      await syncHistoryPath(path.join(this.directory, "objects"));
      record.durability = "file-and-directory-sync/1";
      await durableHistoryWrite(this.entryFile(record.id), canonical(record));
    }
    await syncHistoryPath(this.entryFile(record.id));
    await syncHistoryPath(path.join(this.directory, "entries"));
  }
  async pin(id, value) {
    await this.open();
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    try {
      const r = await this.entry(id);
      r.pinned = Boolean(value);
      await atomicWrite(this.entryFile(id), canonical(r));
      return r;
    } finally {
      await release();
    }
  }
  async restore(id, destination) {
    await this.open();
    destination = path.resolve(destination);
    if (beneath(this.directory, destination) || beneath(destination, this.directory))
      throw Error("restore must be outside history");
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    let created,
      complete = false;
    try {
      const record = await this.entry(id),
        manifest = await this.manifest(record);
      await mkdir(destination);
      created = await lstat(destination);
      if ((await realpath(destination)) !== destination) throw Error("redirected restore destination");
      for (const name of manifest.directories ?? [])
        await mkdir(path.join(destination, name), { recursive: true });
      for (const row of manifest.files) {
        const source = this.objectFile(row.hash),
          target = path.join(destination, row.name);
        if ((await realpath(source)) !== source || (await hashFile(source)) !== row.hash)
          throw Error("corrupt history object");
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await chmod(target, row.mode);
      }
      record.uses++;
      for (const row of manifest.links ?? []) {
        const target = path.join(destination, row.name);
        await mkdir(path.dirname(target), { recursive: true });
        await symlink(path.relative(path.dirname(target), path.join(destination, row.target)) || ".", target);
      }
      record.lastUsedAt = new Date().toISOString();
      await atomicWrite(this.entryFile(id), canonical(record));
      complete = true;
      return { id, destination, files: manifest.files.length, boundary: manifest.boundary };
    } finally {
      try {
        if (created && !complete) {
          const current = await lstat(destination).catch(missing);
          if (current?.ino === created.ino && current?.dev === created.dev)
            await rm(destination, { recursive: true });
        }
      } finally {
        await release();
      }
    }
  }
  async verify(record) {
    const manifest = await this.manifest(record);
    for (const row of manifest.files) {
      const file = this.objectFile(row.hash),
        info = await lstat(file);
      if (
        !info.isFile() ||
        info.size !== row.bytes ||
        (await realpath(file)) !== file ||
        (await hashFile(file)) !== row.hash
      )
        throw Error("corrupt history object: " + row.hash);
    }
    return manifest;
  }
  /** Finish an interrupted transfer only if both the cold bytes and original
   * source witness still match. A changed hot tree is never removed. */
  async resume(id) {
    await this.open();
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    try {
      const record = await this.entry(id);
      await this.verify(record);
      if (record.hotState === "retired") {
        // A crash after entry commit but before journal cleanup is complete,
        // not another in-flight transfer for every future maintenance pass.
        await durableHistoryUnlink(path.join(this.directory, "operations", id + ".json")).catch(missing);
        return record;
      }
      await this.beforeHotRetirement(record);
      const journal = path.join(this.directory, "operations", id + ".retirement.json");
      const recovered = await recoverArtifactRetirement(record, journal, {
        persist: (file, value) => durableHistoryWrite(file, canonical(value)),
      });
      if (!recovered && (await lstat(record.source).catch(missing))) {
        const plan = await planArtifactRetirement(record.origin, [record.source]);
        if (plan.candidates.length !== 1 || plan.candidates[0].witness !== record.sourceWitness)
          throw Error("hot source changed or protected; retain both copies");
        const result = await applyArtifactRetirement(
          plan,
          path.join(this.directory, "operations", id + ".retirement.json"),
          {
            durable: true,
            preservePreparation: true,
            persist: (file, value) => durableHistoryWrite(file, canonical(value)),
            beforeDelete: async () => {
              // Verified under history.lock above. No other history writer
              // can change the object set before this retirement commits.
              await this.beforeHotRetirement(record);
            },
          },
        );
        record.observedAvailableDeltaBytes = result.observedAvailableDeltaBytes;
      } else if (!recovered) {
        // Missing source can also mean a crash after the retirement rename. Do
        // not mistake an untracked renamed remainder for a completed deletion.
        const prefix = path.basename(record.source) + ".disk-retired-";
        if ((await readdir(path.dirname(record.source))).some((name) => name.startsWith(prefix)))
          throw Error("interrupted hot retirement requires inspection");
      }
      record.hotState = "retired";
      await atomicWrite(this.entryFile(id), canonical(record));
      await unlink(path.join(this.directory, "operations", id + ".json")).catch(missing);
      return record;
    } finally {
      await release();
    }
  }
  /** Only the bounded in-flight journal is read, not all historical entries. */
  async resumePending(origin) {
    await this.open();
    const resumed = [],
      deferred = [];
    for (const name of await readdir(path.join(this.directory, "operations"))) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const operation = JSON.parse(
        await readFile(path.join(this.directory, "operations", name), "utf8").catch((error) => {
          if (error.code === "ENOENT") return "null";
          throw error;
        }),
      );
      if (
        !operation ||
        operation.abi !== "resource-history-operation/1" ||
        operation.root !== origin ||
        (await alive(operation.owner))
      )
        continue;
      const record = await this.entry(operation.id).catch(missing);
      if (!record) {
        // The writer died before publishing its entry. A retry may already
        // be using the same id, so recheck under the writer's lock.
        let unlock;
        try {
          unlock = await acquireBuildLock(path.join(this.directory, "history.lock"));
          if (name === operation.id + ".json" && !(await this.entry(operation.id).catch(missing)))
            await durableHistoryUnlink(path.join(this.directory, "operations", name)).catch(missing);
        } catch (error) {
          if (error.code !== "BUILD_LOCK_HELD") throw error;
        } finally {
          await unlock?.();
        }
        continue;
      }
      try {
        await this.resume(record.id);
        resumed.push(record.id);
      } catch (error) {
        deferred.push({
          path: record.source,
          code: error.code ?? "HISTORY_RECOVERY_FAILED",
          reason: error.message,
        });
      }
    }
    return { resumed, deferred };
  }
  /** Explicit full scan, never on the build path. Retains every committed
   * entry, including pinned and incomplete transfers; only orphan bytes retire. */
  async scrub({ apply = false } = {}) {
    await this.open();
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    try {
      const entries = await this.list(),
        kept = new Set(),
        orphans = [];
      for (const entry of entries) {
        const manifest = await this.verify(entry);
        kept.add(entry.manifest);
        for (const row of manifest.files) kept.add(row.hash);
      }
      for (const name of await readdir(path.join(this.directory, "objects"))) {
        if (!hex.test(name)) throw Error("unknown history object filename");
        if (!kept.has(name)) {
          const file = this.objectFile(name),
            s = await lstat(file);
          if (!s.isFile() || (await realpath(file)) !== file) throw Error("redirected history object");
          orphans.push({ hash: name, bytes: s.size });
        }
      }
      if (apply) for (const row of orphans) await unlink(this.objectFile(row.hash));
      return {
        entries: entries.length,
        verifiedObjects: kept.size,
        orphans,
        applied: apply,
        operations: await readdir(path.join(this.directory, "operations")),
      };
    } finally {
      await release();
    }
  }
  async deletionPlan(ids) {
    const entries = await this.list(),
      selected = new Set(ids),
      candidates = [],
      protectedEntries = [];
    for (const entry of entries)
      if (selected.has(entry.id)) {
        if (entry.pinned || entry.hotState !== "retired")
          protectedEntries.push({ id: entry.id, reason: entry.pinned ? "pinned" : "hot-copy-retained" });
        else
          candidates.push({
            id: entry.id,
            checksum: digest(canonical(entry)),
            description: entry.description,
            logicalBytes: entry.logicalBytes,
          });
      }
    if (candidates.length + protectedEntries.length !== selected.size)
      throw Error("unknown history selection");
    const deleting = new Set(candidates.map((item) => item.id)),
      kept = new Set(),
      removed = new Set();
    for (const entry of entries) {
      const refs = deleting.has(entry.id) ? removed : kept;
      refs.add(entry.manifest);
      for (const row of (await this.manifest(entry)).files) refs.add(row.hash);
    }
    let exclusiveObjectBytesEstimate = 0,
      allocatedBlocksEstimate = 0;
    for (const hash of removed)
      if (!kept.has(hash)) {
        const file = this.objectFile(hash),
          s = await lstat(file);
        if (!s.isFile() || (await realpath(file)) !== file) throw Error("redirected history object");
        exclusiveObjectBytesEstimate += s.size;
        if (s.nlink === 1) allocatedBlocksEstimate += s.blocks * 512;
      }
    return {
      abi: "resource-history-delete/1",
      directory: this.directory,
      candidates,
      protectedEntries,
      exclusiveObjectBytesEstimate,
      allocatedBlocksEstimate,
      confidence:
        "Reference-exclusive objects; CoW and concurrent volume activity prevent an exact freed-space promise.",
    };
  }
  async delete(plan) {
    await this.open();
    if (plan.abi !== "resource-history-delete/1" || plan.directory !== this.directory)
      throw Error("invalid history deletion plan");
    const release = await acquireBuildLock(path.join(this.directory, "history.lock"));
    try {
      const selected = new Set(plan.candidates.map((x) => x.id)),
        entries = await this.list(),
        kept = new Set(),
        removed = new Set();
      for (const item of plan.candidates) {
        const current = await this.entry(item.id);
        if (current.pinned || current.hotState !== "retired" || digest(canonical(current)) !== item.checksum)
          throw Error("history selection changed");
      }
      if (
        await livePathReferences(
          this.directory,
          plan.candidates.map((x) => this.entryFile(x.id)),
        ).then((x) => x.length)
      )
        throw Error("history has active readers");
      for (const record of entries) {
        const destination = selected.has(record.id) ? removed : kept;
        destination.add(record.manifest);
        for (const row of (await this.manifest(record)).files) destination.add(row.hash);
      }
      const before = await statfs(this.directory),
        deleted = [];
      for (const item of plan.candidates) {
        await durableHistoryUnlink(this.entryFile(item.id));
        for (const suffix of [".json", ".retirement.json"])
          await durableHistoryUnlink(path.join(this.directory, "operations", item.id + suffix)).catch(
            missing,
          );
        deleted.push(item.id);
      }
      let objectBytes = 0,
        objects = 0;
      for (const hash of removed)
        if (!kept.has(hash)) {
          const file = this.objectFile(hash),
            s = await lstat(file).catch(missing);
          if (s) {
            if (!s.isFile() || (await realpath(file)) !== file) throw Error("redirected history object");
            objectBytes += s.size;
            await unlink(file);
            objects++;
          }
        }
      const after = await statfs(this.directory);
      return {
        deleted,
        objects,
        logicalObjectBytes: objectBytes,
        observedAvailableDeltaBytes: (after.bavail - before.bavail) * after.bsize,
        recoverable: false,
      };
    } finally {
      await release();
    }
  }
}
/** Compact digits always mean individual 1..9 selections, never a guessed ID. */
export function selectHistory(entries, expression) {
  const text = expression.trim();
  let numbers;
  if (text === "all") return entries.map((x) => x.id);
  const dates = /^dates (\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/u.exec(text);
  if (dates) {
    const first = Date.parse(dates[1]),
      last = Date.parse(dates[2]);
    if (
      !Number.isFinite(first) ||
      !Number.isFinite(last) ||
      last < first ||
      new Date(first).toISOString().slice(0, 10) !== dates[1] ||
      new Date(last).toISOString().slice(0, 10) !== dates[2]
    )
      throw Error("invalid date range");
    return entries
      .filter((x) => Date.parse(x.createdAt) >= first && Date.parse(x.createdAt) < last + 86400000)
      .map((x) => x.id);
  }
  if (text.startsWith("before ")) {
    const date = Date.parse(text.slice(7));
    if (!Number.isFinite(date)) throw Error("invalid date");
    return entries.filter((x) => Date.parse(x.createdAt) < date).map((x) => x.id);
  }
  if (/^[1-9]+$/u.test(text)) numbers = [...text].map(Number);
  else if (/^ids [1-9][0-9]*(?:,[1-9][0-9]*)*$/u.test(text)) numbers = text.slice(4).split(",").map(Number);
  else if (/^[1-9][0-9]*-[1-9][0-9]*$/u.test(text)) {
    const [first, last] = text.split("-").map(Number);
    if (last < first || last > entries.length) throw Error("invalid range");
    numbers = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  } else throw Error("use 1235689, ids 10,12, 3-12, before YYYY-MM-DD, or all");
  if (numbers.some((n) => !Number.isSafeInteger(n) || !entries[n - 1]))
    throw Error("selection outside displayed list");
  return [...new Set(numbers)].map((n) => entries[n - 1].id);
}
