/** Shared, deterministic document navigation policy. Compiler inputs are not delivery inputs. */
import { keyOf } from "../storage/content-identity.mjs";
import { validateCandidateCountBudget } from "./semantic-candidate-budget.mjs";

export const SCOPE_ABI = "document-semantic-scope/1";
/** Delivery/query scope, not the compiler's dependency resolution scope. */
export function externalSemanticPolicy(configuration = {}) {
  const policy = configuration.externalPolicy ?? "project-only";
  if (!["project-only", "direct-dependencies"].includes(policy))
    throw Error("scope.externalPolicy must be project-only or direct-dependencies");
  return policy;
}

export function semanticFileInScope(snapshot, name, configuration = {}, ownership) {
  if (!snapshot.files[name]) return false;
  const policy = externalSemanticPolicy(configuration);
  let owner;
  try {
    owner = (ownership ?? projectOwnership(snapshot, configuration)).ownerOf(name);
  } catch (error) {
    // Unclassified SDKs are a boundary, not project files. Authenticated
    // generatedFrom mappings must retain the original project's ownership.
    if (policy === "project-only" && /unclassified .*semantic dependency/u.test(error.message)) return false;
    throw error;
  }
  return owner.depth <= (policy === "project-only" ? 0 : 1);
}

const SCOPE_COUNTERS = ["candidates", "requests", "sourceBytes", "semanticBytes"];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const inside = (name, prefix) =>
  name === prefix || name.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");

// Path classification is pure and asked for every target of every replayed
// response. Bounded so a persistent compiler does not keep every name forever.
const testSourceNames = new Map();
export function isTestSource(name, metadata = {}) {
  if (metadata.test === true || metadata.targetKind === "test") return true;
  let known = testSourceNames.get(name);
  if (known === undefined) {
    if (testSourceNames.size >= 1 << 18) testSourceNames.clear();
    testSourceNames.set(name, (known = testSourcePath(name)));
  }
  return known;
}
function testSourcePath(name) {
  const parts = name.replaceAll("\\", "/").split("/");
  if (parts.some((part) => /^(?:tests?|__tests__|testdata|test-fixtures|fixtures|testing)$/iu.test(part)))
    return true;
  const base = parts.at(-1);
  return (
    /(?:[._-](?:test|tests|spec))\.[^.]+$/iu.test(base) ||
    /^(?:test_[^/]+\.(?:py|c|cc|cpp)|[^/]*(?:Test|Tests|TestCase)\.java)$/u.test(base)
  );
}

export function productionCommands(commands, workspace) {
  return commands.filter((entry) => {
    const file = entry.file.startsWith(workspace + "/") ? entry.file.slice(workspace.length + 1) : entry.file;
    const outputIndex = entry.arguments?.indexOf("-o") ?? -1;
    const target =
      entry.output ??
      (outputIndex >= 0 ? entry.arguments[outputIndex + 1] : undefined) ??
      /(?:^|\s)-o\s+(\S+)/u.exec(entry.command ?? "")?.[1] ??
      "";
    return (
      !isTestSource(file) &&
      !/(?:^|\/)CMakeFiles\/(?:[^/]*[_-])?(?:test|tests|[^/]*_test)\.dir\//iu.test(target)
    );
  });
}

export function mergeRanges(ranges) {
  const out = [];
  for (const range of ranges.map((r) => [...r]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (!range.every(Number.isSafeInteger) || range[0] < 0 || range[1] < range[0])
      throw Error("invalid semantic range");
    const last = out.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else out.push(range);
  }
  return out;
}

/** Prefixes are provenance declarations, not a heuristic that all third_party files belong to root. */
export function projectOwnership(snapshot, configuration = {}) {
  const owners = new Map();
  const root = snapshot.project;
  owners.set(root, { id: root, revision: snapshot.revision, prefixes: [""], dependencies: [] });
  const repos = [...(snapshot.repositories ?? [])].sort((a, b) => a.prefix.length - b.prefix.length);
  for (const repo of repos.filter((r) => r.prefix)) {
    const id = repo.root;
    const parent = [...owners.values()]
      .filter((o) => o.prefixes.some((p) => !p || inside(repo.prefix, p)))
      .sort(
        (a, b) => Math.max(...b.prefixes.map((p) => p.length)) - Math.max(...a.prefixes.map((p) => p.length)),
      )[0];
    owners.set(id, { id, revision: repo.revision, prefixes: [repo.prefix], dependencies: [] });
    parent.dependencies.push(id);
  }
  for (const item of snapshot.externalDependencies ?? []) {
    const id = item.repository + "@" + item.revision;
    owners.set(id, { id, revision: item.revision, prefixes: [item.mount], dependencies: [] });
    owners.get(root).dependencies.push(id);
  }
  for (const item of configuration.owners ?? []) {
    if (!item.id || !item.revision || !Array.isArray(item.prefixes) || !Array.isArray(item.dependencies))
      throw Error("semantic ownership requires id, revision, prefixes and dependencies");
    if (item.prefixes.some((p) => typeof p !== "string" || p.startsWith("/") || p.split("/").includes("..")))
      throw Error("unsafe semantic owner prefix");
    owners.set(item.id, { ...item });
  }
  for (const id of configuration.directDependencies ?? []) owners.get(root).dependencies.push(id);
  for (const generated of snapshot.generatedSources ?? []) {
    const legacy =
      generated.provenance === "recovered-pinned-protobuf-context/1" &&
      generated.prefix === generated.module + "/genpb/";
    const layout = generated.layout;
    const safePath = (value) =>
      typeof value === "string" &&
      value.length > 0 &&
      !value.startsWith("/") &&
      value.split("/").every((part) => part && part !== "." && part !== "..");
    const declared =
      generated.provenance === "recovered-pinned-protobuf-context/2" &&
      layout &&
      Object.keys(layout).sort().join(",") === "outputDirectory,protoDirectory,recipe" &&
      safePath(layout.outputDirectory) &&
      safePath(layout.recipe) &&
      layout.protoDirectory === "proto" &&
      generated.prefix === layout.outputDirectory + "/" &&
      generated.revision === generated.reference?.manifest?.sha256 &&
      /^[a-f0-9]{64}$/u.test(generated.revision) &&
      generated.owner === snapshot.project + ":generated:" + generated.revision &&
      Object.entries(snapshot.files).some(
        ([name, file]) => name.startsWith(generated.prefix) && file.role === "generated",
      ) &&
      Object.entries(snapshot.files).every(
        ([name, file]) => !name.startsWith(generated.prefix) || file.role === "generated",
      );
    if ((!legacy && !declared) || owners.has(generated.owner))
      throw Error("invalid or overridden generated source ownership");
    if (Object.keys(configuration.generatedFrom ?? {}).some((name) => inside(name, generated.prefix)))
      throw Error("generated protobuf source cannot be mapped to depth-zero authored source");
    owners.set(generated.owner, {
      id: generated.owner,
      revision: generated.revision,
      prefixes: [generated.prefix],
      dependencies: [],
    });
    owners.get(root).dependencies.push(generated.owner);
  }
  const prefixes = new Map();
  for (const owner of owners.values()) {
    for (const dependency of owner.dependencies)
      if (!owners.has(dependency)) throw Error(`unknown dependency owner: ${dependency}`);
    for (const prefix of owner.prefixes) {
      const normalized = prefix.replace(/\/$/u, "");
      if (prefixes.has(normalized)) throw Error(`ambiguous semantic ownership: ${prefix}`);
      prefixes.set(normalized, owner.id);
    }
  }
  const depths = new Map([[root, 0]]),
    queue = [root];
  for (const id of queue)
    for (const dependency of owners.get(id).dependencies) {
      const depth = depths.get(id) + 1;
      if (!depths.has(dependency) || depths.get(dependency) > depth) {
        depths.set(dependency, depth);
        queue.push(dependency);
      }
    }
  const generated = configuration.generatedFrom ?? {};
  function ownerOf(name, seen = new Set()) {
    if (seen.has(name)) throw Error(`cyclic generated source ownership: ${name}`);
    if (generated[name]) {
      seen.add(name);
      return ownerOf(generated[name], seen);
    }
    // Longest slash-delimited ancestor is exactly the old longest-prefix
    // rule. Avoid scanning every SDK owner on every target and queue compare.
    // Generated mappings remain live and cycle-checked above this lookup.
    let match;
    for (let prefix = name; prefix;) {
      const trailing = prefix + "/";
      const key = prefixes.has(trailing) && name.startsWith(trailing) ? trailing : prefix;
      if (prefixes.has(key)) {
        match = [key, prefixes.get(key)];
        break;
      }
      const slash = prefix.lastIndexOf("/");
      if (slash < 0) break;
      prefix = prefix.slice(0, slash);
    }
    if (match) {
      if (/(?:^|\/)(?:third_party|vendor|node_modules)\//u.test(name.slice(match[0].length)))
        throw Error(`unclassified nested semantic dependency: ${name}`);
      return { ...owners.get(match[1]), depth: depths.get(match[1]) ?? Infinity };
    }
    if (
      snapshot.files[name]?.role === "dependency" ||
      /^(?:\.toolchain|@dependencies|@toolchain)\//u.test(name) ||
      /(?:^|\/)(?:third_party|vendor|node_modules)\//u.test(name)
    )
      throw Error(`unclassified semantic dependency: ${name}`);
    return { ...owners.get(root), depth: 0 };
  }
  return { root, owners: [...owners.values()].sort((a, b) => compare(a.id, b.id)), ownerOf };
}

export class SemanticScope {
  constructor(snapshot, seeds, configuration = {}) {
    if (Object.hasOwn(configuration, "timeoutMs"))
      throw Error("semantic scope timeoutMs is not supported; use runtimeTimeoutMs explicitly");
    this.snapshot = snapshot;
    this.ownership = projectOwnership(snapshot, configuration);
    this.externalPolicy = externalSemanticPolicy(configuration);
    this.deliveryPolicy = configuration.deliveryPolicy ?? "semantic-scope";
    if (!["semantic-scope", "frozen-targets"].includes(this.deliveryPolicy))
      throw Error("invalid semantic deliveryPolicy");
    // A navigation answer and permission to schedule its target are separate.
    // Omission preserves older captures; new query plans opt in explicitly.
    const expansionRelations = configuration.dependencyExpansionRelations;
    if (
      expansionRelations !== undefined &&
      (!Array.isArray(expansionRelations) ||
        expansionRelations.some(
          (relation) =>
            !["definitions", "declarations", "typeDefinitions", "implementations"].includes(relation),
        ) ||
        new Set(expansionRelations).size !== expansionRelations.length)
    )
      throw Error("invalid semantic dependencyExpansionRelations");
    this.dependencyExpansionRelations = expansionRelations === undefined ? null : new Set(expansionRelations);
    // The clangd collector extends this object as generated protobuf files are
    // discovered. Keep the live reference so generated outputs can be treated
    // as navigable terminal artifacts without recursively querying every token
    // in a generated implementation file.
    this.generatedFrom = configuration.generatedFrom ?? {};
    const configuredLimits = configuration.limits ?? {};
    const unboundedCandidates = validateCandidateCountBudget(configuration);
    if (
      Object.entries(configuredLimits).some(
        ([kind, x]) =>
          !SCOPE_COUNTERS.includes(kind) ||
          (!(x === null && (kind === "requests" || (kind === "candidates" && unboundedCandidates))) &&
            (!Number.isSafeInteger(x) || x <= 0)),
      )
    )
      throw Error("invalid semantic budget");
    const { enforceBudget, runtimeTimeoutMs } = configuration;
    if (enforceBudget !== undefined && typeof enforceBudget !== "boolean")
      throw Error("invalid semantic budget enforcement policy");
    if (runtimeTimeoutMs != null && (!Number.isSafeInteger(runtimeTimeoutMs) || runtimeTimeoutMs <= 0))
      throw Error("invalid semantic runtime timeout");
    // Frozen recipes can carry old throughput estimates. Counts and byte
    // totals measure completed work across the run, not the live working set.
    // Only an explicit audit budget may stop traversal on these totals.
    this.limits = Object.fromEntries(
      SCOPE_COUNTERS.map((kind) => [kind, (enforceBudget ? configuredLimits[kind] : null) ?? null]),
    );
    this.started = performance.now();
    // A total wall-clock deadline is an audit limit like the counters above.
    // Cold captures share the host with parallel project lanes, so their
    // duration is not a property of the recipe. Hung servers are still caught
    // by per-request and index inactivity timeouts. The configured value stays
    // in the identity and report; only an explicit audit enforces it.
    this.runtimeTimeoutMs = runtimeTimeoutMs ?? null;
    this.runtimeDeadlineMs = enforceBudget ? this.runtimeTimeoutMs : null;
    this.identity = keyOf(
      SCOPE_ABI,
      "external-semantic-policy/1",
      this.externalPolicy,
      this.ownership.owners,
      configuration,
      [...seeds].sort(),
    );
    this.seeds = new Set(seeds);
    this.delivered = new Set();
    this.pending = new Map();
    this.activeTasks = new Map();
    this.ranges = new Map();
    this.positions = new Set();
    this.targets = new Set();
    this.totals = { candidates: 0, requests: 0, sourceBytes: 0, semanticBytes: 0 };
    this.contributors = new Map();
    this.expansions = new Map();
    this.boundaries = new Map();
    for (const name of [...seeds].sort()) {
      if (isTestSource(name, snapshot.files[name]))
        throw Error(`document binding points at excluded test: ${name}`);
      if (!this.admit(name, "seed")) throw Error(`document seed outside semantic project scope: ${name}`);
      this.pending.set(name, new Map([["full", null]]));
    }
  }
  charge(kind, amount, file) {
    if (this.runtimeDeadlineMs !== null && performance.now() - this.started > this.runtimeDeadlineMs)
      throw this.budgetFailure(
        `semantic task runtime timeout; no success receipt: ${this.runtimeTimeoutMs}ms; file=${file}; totals=${JSON.stringify(this.totals)}`,
        "runtimeMs",
        file,
      );
    if (!Object.hasOwn(this.limits, kind) || !Number.isSafeInteger(amount) || amount < 0)
      throw Error(`invalid semantic budget charge: ${kind} ${amount}`);
    this.totals[kind] += amount;
    const entry = this.contributors.get(file) ?? {};
    entry[kind] = (entry[kind] ?? 0) + amount;
    this.contributors.set(file, entry);
    if (this.limits[kind] !== null && this.totals[kind] > this.limits[kind]) {
      const top = [...this.contributors].sort((a, b) => (b[1][kind] ?? 0) - (a[1][kind] ?? 0)).slice(0, 10);
      const projects = new Map();
      for (const [name, value] of this.contributors) {
        const owner = this.ownership.ownerOf(name).id;
        projects.set(owner, (projects.get(owner) ?? 0) + (value[kind] ?? 0));
      }
      const paths = top.map(([name]) => {
        const route = [],
          visited = new Set();
        while (name && !visited.has(name)) {
          visited.add(name);
          const edge = this.expansions.get(name);
          route.unshift({ file: name, relation: edge?.relation });
          name = edge?.from;
        }
        return route;
      });
      throw this.budgetFailure(
        `semantic budget exceeded: ${kind} ${this.totals[kind]}/${this.limits[kind]}; contributors=${JSON.stringify(top)}; projects=${JSON.stringify([...projects].sort((a, b) => b[1] - a[1]))}; paths=${JSON.stringify(paths)}`,
        kind,
        file,
      );
    }
  }
  budgetFailure(message, kind, file) {
    const error = new Error(message);
    error.semanticBudget = {
      schema: "SemanticBudgetExhaustion/1",
      context: this.identity,
      snapshot: this.snapshot.digest ?? null,
      kind,
      file,
      limits: { ...this.limits, runtimeMs: this.runtimeTimeoutMs },
      attemptedCharges: { ...this.totals },
      admittedCandidates: this.positions.size,
      elapsedMs: performance.now() - this.started,
      active: (() => {
        const task = this.activeTasks.get(file) ?? this.activeTask;
        return task ? { ...task, plannedRanges: this.ranges.get(task.name) ?? [] } : null;
      })(),
      // Concurrent lanes each hold one claimed file; `active` names the one
      // that was charged, this list names every file still being queried.
      inFlight: [...this.activeTasks.keys()].sort(compare),
      pending: [...this.pending]
        .sort(([a], [b]) => compare(a, b))
        .map(([name, targets]) => ({
          name,
          full: this.seeds.has(name),
          targets: [...targets.values()],
        })),
      contributors: [...this.contributors]
        .sort(([a], [b]) => compare(a, b))
        .map(([name, charges]) => ({
          name,
          owner: this.ownership.ownerOf(name).id,
          charges: { ...charges },
          reachedBy: this.expansions.get(name) ?? null,
        })),
      complete: false,
      boundary:
        "Scheduling frontier only. Admitted candidates and planned ranges are not completed RPCs or coverage. Only independently sealed raw checkpoints are reusable; no successful capture is issued.",
    };
    return error;
  }
  admit(name, relation, from) {
    let reason;
    if (isTestSource(name, this.snapshot.files[name])) reason = "excluded-test";
    else if (!this.snapshot.files[name]) reason = "unfrozen-source";
    else if (
      !semanticFileInScope(this.snapshot, name, { externalPolicy: this.externalPolicy }, this.ownership)
    )
      reason = this.externalPolicy === "project-only" ? "external-project-boundary" : "dependency-depth";
    if (reason) {
      this.boundaries.set(`${from ?? ""}\0${relation}\0${name}`, { from, relation, file: name, reason });
      return false;
    }
    if (!this.delivered.has(name)) {
      this.charge("sourceBytes", this.snapshot.files[name].bytes, name);
      this.delivered.add(name);
    }
    return true;
  }
  target(location, relation, from) {
    if (!this.expansions.has(location.file) && !this.seeds.has(location.file))
      this.expansions.set(location.file, { relation, from });
    if (!this.admitTarget(location.file, relation, from)) return false;
    if (
      !semanticFileInScope(
        this.snapshot,
        location.file,
        { externalPolicy: this.externalPolicy },
        this.ownership,
      )
    ) {
      this.boundaries.set(`${from ?? ""}\0${relation}\0${location.file}`, {
        from,
        relation,
        file: location.file,
        reason: "target-delivered-without-semantic-expansion",
      });
      return true;
    }
    if (relation === "references" || this.seeds.has(location.file) || this.generatedFrom[location.file])
      return true;
    if (
      this.dependencyExpansionRelations &&
      this.ownership.ownerOf(location.file).depth > 0 &&
      !this.dependencyExpansionRelations.has(relation)
    ) {
      this.boundaries.set(`${from ?? ""}\0${relation}\0${location.file}:${location.start}:${location.end}`, {
        from,
        relation,
        file: location.file,
        start: location.start,
        end: location.end,
        reason: "query-plan-target-delivery-only",
      });
      return true;
    }
    // A class range includes method signatures, not their bodies. A later
    // method edge must resolve its own declaration extent even if its name
    // was already queried as part of that class signature.
    const identity = `${location.file}\0${location.start}:${location.end}`;
    if (this.targets.has(identity)) return true;
    this.targets.add(identity);
    const pending = this.pending.get(location.file) ?? new Map();
    pending.set(`${location.start}:${location.end}`, { ...location, relation, from });
    this.pending.set(location.file, pending);
    return true;
  }
  /** Navigation answers may reference immutable SDK bytes without granting
   * permission to query every token (or recursively traverse that SDK). */
  admitTarget(name, relation, from) {
    if (this.deliveryPolicy !== "frozen-targets") return this.admit(name, relation, from);
    let reason;
    if (isTestSource(name, this.snapshot.files[name])) reason = "excluded-test";
    else if (!this.snapshot.files[name]) reason = "unfrozen-source";
    if (reason) {
      this.boundaries.set(`${from ?? ""}\0${relation}\0${name}`, { from, relation, file: name, reason });
      return false;
    }
    // Do not silently admit unclassified dependency bytes as project source.
    this.ownership.ownerOf(name);
    if (!this.delivered.has(name)) {
      this.charge("sourceBytes", this.snapshot.files[name].bytes, name);
      this.delivered.add(name);
    }
    return true;
  }
  next(busy) {
    // Only the minimum is consumed. Sorting the entire remaining queue called
    // provenance resolution O(n log n) times for every delivered file.
    // `busy` names files another lane is still querying; a target admitted
    // into one of them waits until that lane has saved its checkpoint.
    let name,
      depth = Infinity;
    for (const candidate of this.pending.keys()) {
      if (busy?.has(candidate)) continue;
      const candidateDepth = this.ownership.ownerOf(candidate).depth;
      if (
        name === undefined ||
        candidateDepth < depth ||
        (candidateDepth === depth && compare(candidate, name) < 0)
      ) {
        name = candidate;
        depth = candidateDepth;
      }
    }
    return name === undefined ? null : this.#claim(name, busy);
  }
  // A full seed is independent of later range discovery. Its reader may
  // already own the one live AST capable of answering these position queries.
  claimSeed(name, busy) {
    if (!this.seeds.has(name) || !this.pending.has(name) || busy.has(name)) return null;
    return this.#claim(name, busy);
  }
  #claim(name, busy) {
    const targets = [...this.pending.get(name).values()].sort((a, b) => (a?.start ?? -1) - (b?.start ?? -1));
    this.pending.delete(name);
    this.activeTask = { name, full: this.seeds.has(name), targets };
    // Without `busy` the caller runs one file at a time. With it, `busy` is
    // exactly the set of files other lanes are still querying.
    for (const claimed of this.activeTasks.keys()) if (!busy?.has(claimed)) this.activeTasks.delete(claimed);
    this.activeTasks.set(name, this.activeTask);
    return this.activeTask;
  }
  cover(name, ranges) {
    this.ranges.set(name, mergeRanges([...(this.ranges.get(name) ?? []), ...ranges]));
  }
  candidate(name, start) {
    const key = `${name}\0${start}`;
    if (this.positions.has(key)) return false;
    this.charge("candidates", 1, name);
    this.positions.add(key);
    return true;
  }
  metadata(name) {
    const owner = this.ownership.ownerOf(name);
    return {
      policy: SCOPE_ABI,
      owner: owner.id,
      revision: owner.revision,
      depth: owner.depth,
      status: this.seeds.has(name) ? "full" : this.ranges.has(name) ? "ranges" : "source-only",
      ranges: this.ranges.get(name) ?? [],
      // Optional means absent. An own undefined property survives in-memory
      // lossless capture but not the provider's JSON record, splitting cold
      // and cached normalized identities despite identical semantic answers.
      ...(!this.ranges.has(name)
        ? { reason: this.deliveryPolicy === "frozen-targets" ? "navigation-target" : "reference-target" }
        : {}),
    };
  }
  report() {
    return {
      version: 1,
      policy: SCOPE_ABI,
      identity: this.identity,
      externalPolicy: this.externalPolicy,
      ...(this.deliveryPolicy !== "semantic-scope" ? { deliveryPolicy: this.deliveryPolicy } : {}),
      ...(this.dependencyExpansionRelations
        ? {
            dependencyExpansionRelations: [...this.dependencyExpansionRelations].sort(),
          }
        : {}),
      limits: this.limits,
      totals: this.totals,
      runtimeTimeoutMs: this.runtimeTimeoutMs,
      seeds: [...this.seeds].sort(),
      files: [...this.ranges.keys()].sort(),
      delivered: [...this.delivered].sort(),
      boundaries: [...this.boundaries.values()].sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b))),
    };
  }
}

/** Select compiler AST extents; never widen a hit to its whole file. */
export function compileClangdContexts(root, byteRange, { declarationSignatures = false } = {}) {
  const declarations = [];
  // clangd's AST extension can expose spelling locations from macro
  // expansions whose columns belong to another buffer. They are not valid
  // coordinates in the opened frozen file and must not abort the whole index.
  const localRange = (range) => {
    try {
      return byteRange(range);
    } catch {
      return null;
    }
  };
  const visit = (node) => {
    if (!node) return;
    if (
      node.range &&
      node.role === "declaration" &&
      !/\bimplicit\b/u.test((node.arcana ?? "").split("\n")[0])
    ) {
      const range = localRange(node.range);
      if (range) declarations.push({ node, range, order: declarations.length });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  declarations.sort((a, b) => a.range[0] - b.range[0] || a.order - b.order);
  const tree = (start, end) => {
    if (start >= end) return null;
    const mid = (start + end) >>> 1;
    const item = declarations[mid];
    item.left = tree(start, mid);
    item.right = tree(mid + 1, end);
    item.maxEnd = Math.max(item.range[1], item.left?.maxEnd ?? -Infinity, item.right?.maxEnd ?? -Infinity);
    return item;
  };
  const index = tree(0, declarations.length);
  return (offset) => {
    const hits = [];
    const find = (item) => {
      if (!item || item.maxEnd <= offset) return;
      find(item.left);
      if (item.range[0] > offset) return;
      if (offset < item.range[1]) hits.push(item);
      find(item.right);
    };
    find(index);
    hits.sort((a, b) => a.range[1] - a.range[0] - (b.range[1] - b.range[0]) || a.order - b.order);
    // Legacy closure queries the enclosing function. An explicit signature
    // plan keeps the smallest declaration: clangd still parses the complete
    // main file, but a local variable must not schedule the entire function.
    const chosen =
      (!declarationSignatures &&
        hits.find(({ node }) => /Function|Method|Constructor|Destructor|Conversion/u.test(node.kind))) ||
      hits[0];
    if (!chosen) return { ranges: [], signatureOnly: false };
    if (chosen.context) return chosen.context;
    let ranges = [chosen.range];
    const signatureOnly = declarationSignatures || /Record|Class|Struct|Namespace/u.test(chosen.node.kind);
    if (signatureOnly) {
      const bodies = [];
      const bodiesOf = (node) => {
        if (node !== chosen.node && node.role === "statement" && /Compound/u.test(node.kind) && node.range) {
          const range = localRange(node.range);
          if (range) bodies.push(range);
        } else for (const child of node.children ?? []) bodiesOf(child);
      };
      bodiesOf(chosen.node);
      for (const [start, end] of mergeRanges(bodies))
        ranges = ranges.flatMap(([a, b]) =>
          end <= a || start >= b
            ? [[a, b]]
            : [
                [a, Math.max(a, start)],
                [Math.min(b, end), b],
              ].filter(([x, y]) => y > x),
        );
    }
    chosen.context = { ranges, signatureOnly };
    return chosen.context;
  };
}
