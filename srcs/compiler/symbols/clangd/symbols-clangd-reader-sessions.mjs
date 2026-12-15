/** One live foreground AST issuer. All continuation work drains before close.
 * Fresh per-file sessions for upcoming entries may be prepared ahead (process
 * start, parse and index barrier) while the foreground issuer still answers;
 * only the foreground lease ever receives reader requests. */
export class ClangdReaderSessions {
  #active;
  #closed = false;
  #ready = new Map();
  #closing = new Set();
  #finished = new Set();
  constructor({ capabilities, names, registry, create, beforeRequest = () => {}, lookahead = 0 }) {
    if (
      !Number.isSafeInteger(lookahead) ||
      lookahead < 0 ||
      !capabilities ||
      !Array.isArray(names) ||
      !names.length ||
      typeof create !== "function" ||
      !registry?.lookup
    )
      throw Error("invalid isolated clangd reader sessions");
    Object.assign(this, {
      capabilities,
      names: [...names].sort(),
      registry,
      create,
      beforeRequest,
      lookahead,
    });
  }
  /** Prepare a future main-file issuer. Callers request this only for entries
   * already known to miss, so a fully replayed reader never starts clangd. */
  prefetch(name) {
    if (
      this.#closed ||
      this.#ready.size >= this.lookahead ||
      this.#ready.has(name) ||
      this.#finished.has(name) ||
      this.#active?.name === name ||
      !this.names.includes(name)
    )
      return;
    const pending = Promise.resolve().then(() => this.create(name));
    // Preparation errors surface from the lease that eventually uses it.
    pending.then((session) => session.open(name)).catch(() => {});
    this.#ready.set(name, pending);
  }
  #discard(pending) {
    const closing = pending.then((session) => session.close()).catch(() => {});
    this.#closing.add(closing);
    closing.then(() => this.#closing.delete(closing));
  }
  async #lease(name) {
    if (this.#closed) throw Error("isolated clangd reader sessions closed");
    if (!this.names.includes(name)) throw Error("clangd reader main file outside declared selection");
    if (this.#active && this.#active.name !== name)
      throw Error("clangd reader must drain and close before changing main-file issuer");
    if (!this.#active) {
      const ready = this.#ready.get(name);
      this.#ready.delete(name);
      this.#active = { name, pending: ready ?? Promise.resolve().then(() => this.create(name)) };
    }
    return this.#active.pending;
  }
  #origin(method, params) {
    if (params?.textDocument?.uri) {
      const source = this.registry.lookup(params.textDocument.uri);
      if (!source) throw Error("clangd reader position outside frozen source pool");
      return source.name;
    }
    if (params?.item !== undefined) {
      if (!this.#active) throw Error("clangd reader hierarchy item has no live issuer");
      return this.#active.name;
    }
    if (method !== "workspace/symbol") throw Error("clangd reader request has no foreground issuer");
    return this.#active?.name ?? this.names[0];
  }
  async requestCaptured(method, params, timeout) {
    const name = this.#origin(method, params),
      session = await this.#lease(name);
    await this.beforeRequest(method, params, name);
    return session.requestCaptured(method, params, timeout);
  }
  async waitDiagnostics(uri, version, timeout) {
    const source = this.registry.lookup(uri);
    if (!source) throw Error("clangd reader diagnostic source is not frozen");
    return (await this.#lease(source.name)).waitDiagnostics(uri, version, timeout);
  }
  async finishFile(name) {
    // A prepared issuer whose entry replayed or restored is not needed; a
    // late lookahead for a passed entry would only hold a lane until close.
    this.#finished.add(name);
    const ready = this.#ready.get(name);
    if (ready) {
      this.#ready.delete(name);
      this.#discard(ready);
    }
    if (!this.#active) return;
    if (this.#active.name !== name) throw Error("clangd reader closing the wrong foreground issuer");
    const active = this.#active;
    this.#active = undefined;
    const session = await active.pending;
    await session.close();
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const active = this.#active;
    this.#active = undefined;
    for (const pending of this.#ready.values()) this.#discard(pending);
    this.#ready.clear();
    try {
      if (active) await (await active.pending).close();
    } finally {
      await Promise.allSettled([...this.#closing]);
    }
  }
}
