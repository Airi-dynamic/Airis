/** One generation owns one coordinator. Workers exchange verified CAS digests,
 * never mutable HAST objects. Scheduling cannot change artifact contents. */
export class ArtifactCoordinator {
  constructor({ admittedSyntax } = {}) {
    this.admittedSyntax = admittedSyntax;
    this.nodes = new Map();
    this.owners = new Map();
    this.counters = { elected: 0, shared: 0, failed: 0 };
  }
  async acquire(key, owner) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error("invalid artifact key");
    const previous = this.nodes.get(key);
    if (previous) {
      if (previous.error) throw previous.error;
      this.counters.shared++;
      if (previous.digest) return { compute: false, digest: previous.digest };
      if (previous.owner === owner) throw Error("recursive artifact dependency");
      return new Promise((resolve, reject) => previous.waiters.push({ resolve, reject }));
    }
    this.counters.elected++;
    this.nodes.set(key, { owner, waiters: [] });
    if (!this.owners.has(owner)) this.owners.set(owner, new Set());
    this.owners.get(owner).add(key);
    return { compute: true };
  }
  complete(key, owner, digest) {
    const node = this.nodes.get(key);
    if (!node || node.owner !== owner || node.digest || node.error)
      throw Error("artifact completion does not own the active lease");
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("invalid artifact result digest");
    node.digest = digest;
    for (const waiter of node.waiters) waiter.resolve({ compute: false, digest });
    node.waiters = [];
    this.releaseOwner(key, owner);
  }
  failOwner(owner, error) {
    for (const key of this.owners.get(owner) ?? []) {
      const node = this.nodes.get(key);
      node.error = error instanceof Error ? error : Error(String(error));
      this.counters.failed++;
      for (const waiter of node.waiters) waiter.reject(node.error);
      node.waiters = [];
    }
    this.owners.delete(owner);
  }
  releaseOwner(key, owner) {
    const owned = this.owners.get(owner);
    owned.delete(key);
    if (!owned.size) this.owners.delete(owner);
  }
}
