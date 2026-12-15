/** Host filesystem container for the shared immutable proof protocol. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createOwnedAsyncContext } from "../../execution/owned-async-context.mjs";
import { mkdir, readFile, writeFile, link, unlink, lstat, realpath, readdir } from "node:fs/promises";
import { canonical, digest } from "../content-identity.mjs";
import { acquireReader, acquireMaintenance } from "../cache/storage-lifecycle.mjs";
import { ProofIntegrityError } from "./proof-integrity.mjs";
import { parseNode } from "./proof-node-codec.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export class ImmutableProofStore {
  constructor(directory) {
    this.directory = path.resolve(directory);
    this.ready = null;
    this.leaseScope = createOwnedAsyncContext();
  }
  initialize() {
    return (this.ready ??= (async () => {
      await mkdir(this.directory, { recursive: true });
      if ((await realpath(this.directory)) !== this.directory)
        throw new ProofIntegrityError("redirected proof store");
      for (const name of ["objects", "nodes"]) {
        const directory = path.join(this.directory, name);
        await mkdir(directory, { recursive: true });
        if ((await realpath(directory)) !== directory)
          throw new ProofIntegrityError("redirected proof directory");
      }
    })());
  }
  async withLease(run) {
    if (this.leaseScope.getStore()?.active) return run();
    await mkdir(this.directory, { recursive: true });
    const release = await acquireReader(this.directory, { purpose: "immutable-proof" });
    const lease = { active: true };
    try {
      const marker = path.join(this.directory, "integrity-state.json");
      const stat = await lstat(marker).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (stat) {
        if (!stat.isFile() || (await realpath(marker)) !== marker)
          throw new ProofIntegrityError("redirected proof integrity marker");
        const state = JSON.parse(await readFile(marker, "utf8"));
        if (state.status !== "passed")
          throw new ProofIntegrityError(
            "owned proof store failed scrub; explicit repair and clean scrub required",
          );
      }
      await this.initialize();
      return await this.leaseScope.run(lease, run);
    } finally {
      lease.active = false;
      await release();
    }
  }
  async withMaintenance(run) {
    if (this.leaseScope.getStore()?.active)
      throw Error("cannot upgrade an active proof reader to maintenance");
    await this.initialize();
    const release = await acquireMaintenance(this.directory),
      lease = { active: true, maintenance: true };
    try {
      return await this.leaseScope.run(lease, run);
    } finally {
      lease.active = false;
      await release();
    }
  }
  file(kind, hash) {
    if (!["objects", "nodes"].includes(kind) || !sha(hash)) throw Error("invalid proof address");
    return path.join(this.directory, kind, hash);
  }
  async read(kind, hash) {
    await this.initialize();
    const file = this.file(kind, hash);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new ProofIntegrityError("redirected proof object");
      const bytes = await readFile(file);
      if (kind === "objects" && digest(bytes) !== hash)
        throw new ProofIntegrityError("corrupt proof object: " + hash);
      return bytes;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  async publish(kind, hash, value) {
    await this.initialize();
    const bytes = Buffer.from(value),
      target = this.file(kind, hash);
    if (kind === "objects" && digest(bytes) !== hash)
      throw new ProofIntegrityError("invalid proof content address");
    const old = await this.read(kind, hash);
    if (old) {
      if (!old.equals(bytes)) throw new ProofIntegrityError("conflicting immutable proof: " + hash);
      return;
    }
    const temporary = path.join(this.directory, kind, ".pending-" + randomUUID());
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o444 });
      try {
        await link(temporary, target);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const actual = await this.read(kind, hash);
        if (!actual?.equals(bytes)) throw new ProofIntegrityError("concurrent proof disagrees: " + hash);
      }
    } finally {
      await unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  async put(value) {
    const bytes = Buffer.from(value),
      hash = digest(bytes);
    await this.publish("objects", hash, bytes);
    return { hash, bytes: bytes.length };
  }
  async get(ref) {
    if (!sha(ref?.hash) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0)
      throw new ProofIntegrityError("invalid proof reference");
    const bytes = await this.read("objects", ref.hash);
    if (!bytes || bytes.length !== ref.bytes)
      throw new ProofIntegrityError("missing proof object: " + ref.hash);
    return bytes;
  }
  async scrub() {
    return this.withLease(async () => {
      const failures = [];
      let objects = 0,
        nodes = 0,
        bytes = 0;
      for (const kind of ["objects", "nodes"])
        for (const name of await this.list(kind)) {
          if (name.startsWith(".pending-")) continue;
          try {
            if (!sha(name)) throw new ProofIntegrityError("unknown proof address");
            const value = await this.read(kind, name);
            bytes += value.length;
            if (kind === "objects") objects++;
            else {
              await this.result(parseNode(value, name));
              nodes++;
            }
          } catch (error) {
            failures.push({ kind, name, error: error.message });
          }
        }
      return {
        schema: "ProofStoreScrub/1",
        status: failures.length ? "failed" : "passed",
        objects,
        nodes,
        bytes,
        failures,
      };
    });
  }
  list(kind) {
    return readdir(path.join(this.directory, kind));
  }
  async result(record) {
    if (record.schema === "ProofMemoNode/2") return Buffer.from(canonical(record.value));
    const chunks = [];
    for (const ref of record.result.parts) chunks.push(await this.get(ref));
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== record.result.bytes || digest(bytes) !== record.result.hash)
      throw new ProofIntegrityError("proof result changed");
    return bytes;
  }
}
