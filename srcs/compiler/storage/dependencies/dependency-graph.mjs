import path from "node:path";
import { fileURLToPath } from "node:url";
import { keyOf } from "../content-identity.mjs";
import { moduleSpecifiers, clientCssSpecifiers } from "../../../platform/module-specifiers.mjs";
import {
  clientDependencyCandidates,
  moduleDependencyCandidates,
} from "../../../platform/module-resolution.mjs";
import { settledResults } from "../../execution/work-budget.mjs";

const version = "compiler-dependency-graph/3";
const moduleFiles = /\.[cm]?[jt]sx?$/u;
const absentModule = ["ENOENT", "ENOTDIR"];
const absentClientModule = [...absentModule, "EISDIR"];

async function scannerKey(snapshot) {
  return keyOf(
    version,
    await Promise.all(
      [
        import.meta.url,
        new URL("../../../platform/module-specifiers.mjs", import.meta.url).href,
        new URL("../../../platform/module-resolution.mjs", import.meta.url).href,
        new URL("../../../package-lock.json", import.meta.url).href,
      ].map((url) => snapshot.hash(fileURLToPath(url))),
    ),
  );
}

/** Store the graph discovered from a module separately from its source bytes.
 * An unchanged module needs a metadata/hash check, not a second read and parse.
 * Missing imports are still visited on every generation, including commit-time
 * revalidation. Graph records themselves carry an integrity checksum. */
export class DependencyGraph {
  constructor(snapshot, previous = {}, options = {}) {
    this.snapshot = snapshot;
    this.previous = previous;
    this.records = {};
    this.observations = new Map();
    this.resolvedImports = new WeakMap();
    this.files = new Set();
    this.inflight = new Map();
    this.parse = options.parse ?? moduleSpecifiers;
    this.key = options.scannerKey ?? scannerKey;
    this.counters = { parsed: 0, reused: 0 };
  }
  /** A fresh input boundary invalidates positive and negative observations.
   * Within it, repeated walks may consume the same authenticated description;
   * commit starts another boundary and checks actual files again. */
  beginObservationPhase({ reuse = true } = {}) {
    if (this.inflight.size) throw Error("cannot replace an active dependency observation phase");
    this.observations.clear();
    this.phaseCached = reuse;
  }
  async initialize() {
    this.initializing ??= Promise.resolve(this.key(this.snapshot)).then((key) => {
      this.algorithmKey = key;
      if (this.previous.version !== version || this.previous.algorithmKey !== key) this.previous = {};
    });
    await this.initializing;
  }
  get state() {
    return { version, algorithmKey: this.algorithmKey, records: this.records };
  }
  async packageImports(file, expectedHash) {
    await this.initialize();
    const observed = await this.describe(file, { cached: this.phaseCached === true });
    if (observed.value?.hash !== expectedHash) throw Error("phase package input changed: " + file);
    return observed.external ?? [];
  }
  async describe(file, { client = false, cached = false, inventory = false } = {}) {
    this.files.add(file);
    const kind = client && file.endsWith(".css") ? "css" : "module";
    const key = `${client ? "client" : "exact"}\0${file}`;
    if (cached && this.observations.has(key)) return this.observations.get(key);
    const taskKey = `${key}\0${inventory ? "inventory" : "disk"}`;
    if (this.inflight.has(taskKey)) return this.inflight.get(taskKey);
    const task = this.#describe(file, kind, client, inventory)
      .then((value) => {
        this.observations.set(key, value);
        return value;
      })
      .finally(() => this.inflight.delete(taskKey));
    this.inflight.set(taskKey, task);
    return task;
  }
  async #describe(file, kind, client, inventory) {
    const missCodes = client ? absentClientModule : absentModule;
    let hash;
    try {
      hash = inventory ? this.snapshot.inventory?.digest(file, this.snapshot.records) : undefined;
      if (hash === null) {
        delete this.records[file];
        return { value: null, imports: [] };
      }
      if (hash === undefined) hash = await this.snapshot.hash(file, missCodes);
    } catch (error) {
      if (!missCodes.includes(error.code)) throw error;
      delete this.records[file];
      return { value: null, imports: [] };
    }
    if (!moduleFiles.test(file) && kind !== "css") return { value: { hash }, imports: [] };
    const known = this.records[file] ?? this.previous.records?.[file];
    if (
      known?.hash === hash &&
      known.kind === kind &&
      Array.isArray(known.imports) &&
      known.imports.every((s) => typeof s === "string" && (kind === "css" || s.startsWith("."))) &&
      Array.isArray(known.external) &&
      known.external.every((s) => typeof s === "string" && !s.startsWith(".") && !s.startsWith("node:")) &&
      known.checksum === keyOf(this.algorithmKey, kind, hash, known.imports, known.external)
    ) {
      const imports = Object.freeze([...known.imports]),
        external = Object.freeze([...known.external]);
      this.records[file] = Object.freeze({ ...known, imports, external });
      this.counters.reused++;
      return Object.freeze({ value: Object.freeze({ hash }), imports, external });
    }
    const bytes = (await this.snapshot.capture(file, true)).bytes;
    const specifiers =
      kind === "css" ? clientCssSpecifiers(bytes.toString("utf8")) : this.parse(bytes.toString("utf8"), file);
    const imports = Object.freeze(specifiers.filter((name) => kind === "css" || name.startsWith(".")));
    const external = Object.freeze(
      kind === "css" ? [] : specifiers.filter((name) => !name.startsWith(".") && !name.startsWith("node:")),
    );
    this.records[file] = Object.freeze({
      hash,
      kind,
      imports,
      external,
      checksum: keyOf(this.algorithmKey, kind, hash, imports, external),
    });
    this.counters.parsed++;
    return Object.freeze({ value: Object.freeze({ hash }), imports, external });
  }
  #candidates(file, description, client) {
    let candidates = this.resolvedImports.get(description);
    if (candidates) return candidates;
    candidates = [];
    const directory = path.dirname(file);
    for (const specifier of description.imports) {
      if (client && specifier.startsWith("/"))
        throw Error(`absolute client asset dependency requires explicit handling: ${specifier}`);
      // Retain even missing alternatives: adding a TS sibling or directory
      // index must still invalidate closures that saw an extensionless import.
      const target = path.resolve(directory, client ? specifier.split(/[?#]/)[0] : specifier);
      candidates.push(...(client ? clientDependencyCandidates(target) : moduleDependencyCandidates(target)));
    }
    this.resolvedImports.set(description, candidates);
    return candidates;
  }
  async closure(entries, { client = false, cached = false, inventory = false, omit = [] } = {}) {
    await this.initialize();
    // Filtering belongs to this closure view. describe() retains the complete
    // real import graph for other semantic roots and runtime/publication walks.
    const omitted = new Set(omit.map((file) => path.resolve(file)));
    const reached = new Map();
    let pending = new Set(entries.map((file) => path.resolve(file)));
    const prefix = client ? "client\0" : "exact\0";
    while (pending.size) {
      const batch = pending;
      pending = new Set();
      const inspect = (file, description) => {
        reached.set(file, description.value);
        if (description.imports.length)
          for (const dependency of this.#candidates(file, description, client)) pending.add(dependency);
      };
      const missing = [];
      for (const file of batch) {
        if (reached.has(file) || omitted.has(file)) continue;
        const observed = cached && this.observations.get(prefix + file);
        if (observed) inspect(file, observed);
        else missing.push(file);
      }
      if (missing.length) {
        const descriptions = await settledResults(
          missing.map((file) => this.describe(file, { client, cached, inventory })),
        );
        for (let i = 0; i < missing.length; i++) inspect(missing[i], descriptions[i]);
      }
    }
    return new Map([...reached].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
}
