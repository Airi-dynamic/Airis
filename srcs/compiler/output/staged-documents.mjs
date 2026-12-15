import { lstat, readFile } from "node:fs/promises";
import { digest } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { outputPath } from "./transaction.mjs";

/** Materialize a committed document only if a consumer actually needs its
 * page/shards (e.g. recovery of a missing search projection). Ordinary body
 * edits reuse other document manifests without copying their payloads.
 */
export class StagedDocuments {
  constructor({ stage, committed, store }) {
    this.stage = stage;
    this.committed = committed;
    this.store = store;
    this.files = new Map();
    this.counters = { stagedDocumentFiles: 0, stagedDocumentBytes: 0, repairedOutputBlobs: 0 };
  }
  async materialize(outputs) {
    for (const [relative, hash] of Object.entries(outputs)) {
      const old = this.files.get(relative);
      if (old && old.hash !== hash) throw Error(`conflicting staged document output: ${relative}`);
      if (!old) {
        const promise = this.write(relative, hash);
        this.files.set(relative, { hash, promise });
      }
      await this.files.get(relative).promise;
    }
  }
  async write(relative, hash) {
    const target = outputPath(this.stage, relative);
    let bytes = await this.store.get(hash);
    if (!bytes) {
      const file = outputPath(this.committed, relative);
      const stat = await lstat(file);
      if (!stat.isFile()) throw Error(`committed document output is not a regular file: ${relative}`);
      bytes = await readFile(file);
      if (digest(bytes) !== hash) throw Error(`missing/corrupt document recovery output: ${relative}`);
      if ((await this.store.put(bytes)) !== hash) throw Error("document recovery digest mismatch");
      this.counters.repairedOutputBlobs++;
    }
    await atomicWrite(target, bytes);
    this.counters.stagedDocumentFiles++;
    this.counters.stagedDocumentBytes += bytes.length;
  }
}
