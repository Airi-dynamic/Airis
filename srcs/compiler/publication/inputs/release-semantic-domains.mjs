/** Admit finite, explicitly audited query domains. Never upgrades coverage. */
import { keyOf } from "../../storage/content-identity.mjs";
import { areVerifiedDomains } from "../../document/domain/domain-proof-brand.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const relations = ["definitions", "declarations", "typeDefinitions", "implementations", "references"];
const features = [
  "symbolSearch",
  "outline",
  "diagnostics",
  "inlayHints",
  "documentHighlights",
  "callHierarchy",
  "typeHierarchy",
];
const domainKey = (row) => keyOf(row.index, row.file, row.variant ?? "default");

export function expectedReleaseDomains(report) {
  const expected = new Map();
  for (const row of report.deliveries.filter(
    (row) => row.bound && row.status === "partial-requires-scope-audit",
  )) {
    const contexts = row.contextCoverage?.filter(
      (context) => context.status === "partial-requires-scope-audit",
    );
    if (!contexts?.length) throw Error("partial delivery has no explicit context domain");
    for (const context of contexts) {
      const item = {
        index: row.index.hash,
        file: row.file,
        variant: context.variant ?? "default",
        project: row.project,
        request: row.request,
        snapshot: row.snapshot,
        sourceHash: context.sourceHash,
      };
      const key = domainKey(item),
        prior = expected.get(key);
      if (prior && keyOf(prior) !== keyOf(item)) throw Error("conflicting delivered domain identity");
      expected.set(key, item);
    }
  }
  return expected;
}

export function validateReleaseDomains(manifest, report, proof) {
  const expected = expectedReleaseDomains(report);
  if (!expected.size) return { status: "not-required", domains: 0, complete: false };
  const release = proof?.release;
  const compact = proof?.schema === "DeliveredSemanticDomains/2";
  if (
    (compact ? !areVerifiedDomains(proof) : proof?.schema !== "DeliveredSemanticDomains/1") ||
    proof.status !== "passed" ||
    release?.identity !== manifest.identity ||
    release.artifact !== manifest.artifact ||
    release.snapshot !== manifest.inputs.snapshot ||
    !Array.isArray(proof.failures) ||
    proof.failures.length ||
    !Array.isArray(proof.cases) ||
    proof.expected !== expected.size ||
    proof.examined !== expected.size ||
    proof.cases.length !== expected.size
  )
    throw Error("release partial semantic domains are missing, stale or failed");
  const seen = new Set();
  for (const item of proof.cases) {
    const key = domainKey(item),
      match = expected.get(key);
    if (
      !match ||
      seen.has(key) ||
      Object.entries(match).some(([name, value]) => item[name] !== value) ||
      item.schema !== "DeliveredSemanticDomain/1" ||
      item.status !== "passed-scoped" ||
      item.complete !== false ||
      !sha(item.selectedIndex) ||
      !Array.isArray(item.ranges) ||
      !item.ranges.length ||
      !Number.isSafeInteger(item.work) ||
      !Number.isSafeInteger(item.budget) ||
      item.work < 1 ||
      item.work > item.budget
    )
      throw Error("release semantic domain identity or bound differs from delivered context");
    seen.add(key);
    let end = -1;
    for (const range of item.ranges) {
      if (
        !Array.isArray(range) ||
        range.length !== 2 ||
        range.some((n) => !Number.isSafeInteger(n)) ||
        range[0] < 0 ||
        range[0] < end ||
        range[1] <= range[0]
      )
        throw Error("invalid semantic collection range");
      end = range[1];
    }
    // The asynchronous loader has authenticated the detailed validation's
    // compact certificate. Above remains the current-release attachment check.
    if (compact) continue;
    if (
      item.hover?.complete !== false ||
      !Array.isArray(item.hover.queries) ||
      item.hover.count !== item.hover.queries.length
    )
      throw Error("missing position hover domain evidence");
    for (const query of item.hover.queries) {
      if (
        !["result", "queried-empty"].includes(query.status) ||
        !sha(query.hash) ||
        !sha(query.context) ||
        !Number.isSafeInteger(query.offset) ||
        !Number.isSafeInteger(query.start) ||
        !Number.isSafeInteger(query.end) ||
        query.start < 0 ||
        query.end <= query.start ||
        !item.ranges.some(([a, b]) => a <= query.offset && query.offset < b)
      )
        throw Error("invalid successful hover query domain");
    }
    for (const name of relations) {
      const domain = item.navigation?.[name];
      if (
        domain?.complete !== false ||
        domain.domain !== "recorded-symbol-identities" ||
        !Array.isArray(domain.queries)
      )
        throw Error("missing navigation query domain: " + name);
      const symbols = new Set();
      for (const query of domain.queries) {
        if (
          typeof query.symbol !== "string" ||
          !query.symbol ||
          symbols.has(query.symbol) ||
          !["result", "queried-empty", "unsupported", "out-of-scope"].includes(query.state) ||
          !Number.isSafeInteger(query.count) ||
          query.count < 0 ||
          (query.state === "result" && query.count === 0) ||
          (["queried-empty", "unsupported"].includes(query.state) && query.count !== 0)
        )
          throw Error("unverified or inconsistent navigation query: " + name);
        symbols.add(query.symbol);
      }
    }
    for (const name of features) {
      const domain = item.reader?.[name];
      if (
        !domain ||
        !["result", "queried-empty", "unsupported"].includes(domain.status) ||
        (domain.status === "unsupported"
          ? !domain.reason
          : !sha(domain.records) || !Number.isSafeInteger(domain.count) || domain.count < 0)
      )
        throw Error("unverified reader feature domain: " + name);
      // Uncovered positions are only admissible inside a declared partial domain.
      if (
        domain.uncoveredPositions !== undefined &&
        (domain.complete !== false ||
          !Array.isArray(domain.uncoveredPositions) ||
          !domain.uncoveredPositions.length ||
          !Array.isArray(domain.positions) ||
          domain.uncoveredPositions.some((n) => !Number.isSafeInteger(n) || !domain.positions.includes(n)))
      )
        throw Error("invalid uncovered reader positions: " + name);
    }
  }
  return { status: "passed-scoped", domains: expected.size, complete: false };
}
