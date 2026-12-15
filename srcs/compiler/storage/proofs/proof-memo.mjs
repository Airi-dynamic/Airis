/** Proof recipes and result validation, independent of the storage container. */
import path from "node:path";
import { canonical, digest, keyOf } from "../content-identity.mjs";
import { ImmutableProofStore } from "./proof-storage-access.mjs";
import { ProofIntegrityError } from "./proof-integrity.mjs";
import { parseNode } from "./proof-node-codec.mjs";
export { ImmutableProofStore, ProofIntegrityError };
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const chunkSize = 128 * 1024;
// proofRecipe returns the result of parsing canonical JSON. Its entire
// subtree is already ordered and has no getters or serialization hooks.
const recipeKey = (recipe) => digest(JSON.stringify(["ProofMemo/1", recipe]));
export class ProofMemo {
  constructor(directory, { onEvent = () => {}, store } = {}) {
    if (store && path.resolve(directory) !== store.directory)
      throw Error("proof store belongs to another directory");
    this.store = store ?? new ImmutableProofStore(directory);
    this.onEvent = onEvent;
    this.pending = new Map();
    this.plans = new WeakMap();
    this.metrics = { executed: 0, reused: 0, shared: 0, failed: 0, resultBytesRead: 0 };
  }
  async cached(key, accept, kind) {
    const cached = await this.store.read("nodes", key);
    if (!cached) return null;
    const record = parseNode(cached, key);
    const bytes = record.schema === "ProofMemoNode/2" ? null : await this.store.result(record);
    this.metrics.resultBytesRead += bytes?.length ?? cached.length;
    const value = bytes ? JSON.parse(bytes) : record.value;
    if ((await accept(value)) !== true) throw new ProofIntegrityError("cached proof is not successful");
    this.metrics.reused++;
    this.onEvent({ key, kind, status: "reused" });
    return { key, value, status: "reused" };
  }
  // Read-only planning: a miss never starts work or writes a success record.
  async lookup(options) {
    const recipe = proofRecipe(options),
      key = recipeKey(recipe);
    return this.store.withLease(() => this.cached(key, options.accept, options.kind));
  }
  async prepare(options) {
    const lease = this.store.leaseScope.getStore();
    if (!lease?.active) throw Error("proof planning requires an active store lease");
    const recipe = proofRecipe(options),
      key = recipeKey(recipe),
      cached = await this.cached(key, options.accept, options.kind);
    const token = Object.freeze({ key, status: cached ? "hit" : "miss" });
    this.plans.set(token, { recipe, key, cached, accept: options.accept, lease });
    return token;
  }
  async prove({ kind, version = 1, verifier, inputs, run, accept, prepared }) {
    if (typeof run !== "function") throw Error("incomplete proof recipe");
    const plan = prepared && this.plans.get(prepared);
    if (prepared && (!plan || !plan.lease.active || plan.lease !== this.store.leaseScope.getStore()))
      throw Error("proof plan belongs to another or expired lease");
    if (plan) {
      kind = plan.recipe.kind;
      accept = plan.accept;
    }
    // Own request bytes before the first await; later caller edits cannot enter this transaction.
    const recipe = plan?.recipe ?? proofRecipe({ kind, version, verifier, inputs, accept }),
      key = plan?.key ?? recipeKey(recipe);
    if (this.pending.has(key)) {
      this.metrics.shared++;
      return this.pending.get(key);
    }
    const task = this.store
      .withLease(async () => {
        const cached = plan ? plan.cached : await this.cached(key, accept, kind);
        if (cached) return cached;
        const value = await run();
        if ((await accept(value)) !== true) throw Error("unsuccessful proof cannot be cached");
        const bytes = Buffer.from(canonical(value)),
          parts = [],
          batch = [];
        if (bytes.length <= (this.store.inlineProofBytes ?? 0)) {
          // Both nested values are private JSON snapshots in canonical order.
          // Emit the fixed wrapper in that same order for its seal and node.
          const schema = "ProofMemoNode/2",
            captured = JSON.parse(bytes);
          const seal = digest(JSON.stringify([{ key, recipe, schema, value: captured }]));
          await this.store.publish(
            "nodes",
            key,
            JSON.stringify({ key, recipe, schema, seal, value: captured }),
          );
          this.metrics.executed++;
          this.onEvent({ key, kind, status: "executed" });
          return { key, value: captured, status: "executed" };
        }
        for (let at = 0; at < bytes.length; at += chunkSize) {
          const value = bytes.subarray(at, at + chunkSize);
          if (this.store.publishMany) {
            const hash = digest(value);
            parts.push({ hash, bytes: value.length });
            batch.push({ kind: "objects", key: hash, value });
          } else parts.push(await this.store.put(value));
        }
        const body = {
          schema: "ProofMemoNode/1",
          key,
          recipe,
          result: { hash: digest(bytes), bytes: bytes.length, parts },
        };
        const record = canonical({ ...body, seal: keyOf(body) });
        if (this.store.publishMany)
          await this.store.publishMany([...batch, { kind: "nodes", key, value: record }]);
        else await this.store.publish("nodes", key, record);
        this.metrics.executed++;
        this.onEvent({ key, kind, status: "executed" });
        return { key, value: JSON.parse(bytes), status: "executed" };
      })
      .catch((error) => {
        this.metrics.failed++;
        this.onEvent({ key, kind, status: "failed", reason: error.code ?? "proof-failed" });
        throw error;
      });
    this.pending.set(key, task);
    try {
      const result = await task;
      if (plan) plan.cached = { ...result, status: "reused" };
      return result;
    } finally {
      if (this.pending.get(key) === task) this.pending.delete(key);
    }
  }
}
function proofRecipe({ kind, version = 1, verifier, inputs, accept }) {
  if (
    typeof kind !== "string" ||
    !kind ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !sha(verifier) ||
    inputs === undefined ||
    typeof accept !== "function"
  )
    throw Error("incomplete proof recipe");
  return JSON.parse(canonical({ kind, version, verifier, inputs }));
}
