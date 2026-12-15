import { lowerAnalyticWeb } from "../../../plugins/figures/metrics/analytic-render.mjs";
import { validateAnalyticIR } from "../../../plugins/figures/metrics/analytic-domain.mjs";
import { lowerInlineAppWeb } from "../../../plugins/inline-app/inline-app-render.mjs";
import { validateInlineApp } from "../../../plugins/inline-app/inline-app-domain.mjs";
import { domainEvidence } from "../../document/domain/domain-evidence.mjs";
import { unitTicket } from "./unit-reference.mjs";
import { validateWebIdentities } from "../../kernel/web-identity.ts";
import { lowerSwimlaneWeb } from "../../../plugins/figures/relations/swimlane-render.mjs";
import { validateSwimlaneIR } from "../../../plugins/figures/relations/swimlane-ir.mjs";
import { lowerBytelayoutWeb } from "../../../plugins/figures/structure/bytelayout-render.mjs";
import { validateBytelayoutIR } from "../../../plugins/figures/structure/bytelayout-ir.mjs";
import { lowerDiagramWeb } from "../../../plugins/figures/relations/diagram.mjs";
import { validateDiagramIR } from "../../../plugins/figures/relations/diagram-ir.mjs";
import { lowerChainWeb } from "../../../plugins/figures/relations/chain.mjs";
import { validateChainIR } from "../../../plugins/figures/relations/chain-ir.mjs";
import { lowerTimelineWeb } from "../../../plugins/figures/time/timeline-render.mjs";
import { validateTimelineIR } from "../../../plugins/figures/time/timeline-ir.mjs";
import { lowerFiletreeWeb } from "../../../plugins/figures/structure/filetree-render.mjs";
import { validateFiletreeIR } from "../../../plugins/figures/structure/filetree-ir.mjs";
import { lowerCallchainWeb } from "../../../plugins/figures/relations/callchain-render.mjs";
import { validateCallchainIR } from "../../../plugins/figures/relations/callchain-ir.mjs";
import { lowerGaugeWeb } from "../../../plugins/figures/metrics/gauge-render.mjs";
import { validateGaugeIR } from "../../../plugins/figures/metrics/gauge-ir.mjs";
import { lowerGmatrixWeb } from "../../../plugins/figures/structure/gmatrix.mjs";
import { validateGmatrixIR } from "../../../plugins/figures/structure/gmatrix-ir.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { directQueryStore } from "../../storage/query/query-store.mjs";
import { consumeQueryFrontier } from "../../execution/graph/query-frontier.mjs";
import { lowerMatrixWeb } from "../../../plugins/figures/structure/matrix-render.mjs";
import { validateMatrixIR } from "../../../plugins/figures/structure/matrix-ir.mjs";
import { lowerOwnershipWeb } from "../../../plugins/figures/relations/ownership-render.mjs";
import { validateOwnershipIR } from "../../../plugins/figures/relations/ownership-ir.mjs";
import { webEntrypoints } from "../../document/domain/web-entrypoints.mjs";
import {
  createDocumentUnitExecution,
  documentUnitMembers,
  releaseDocumentUnitExecution,
} from "./document-units.mjs";

const lowerers = Object.freeze({
  gantt: {
    version: 1,
    accepts: (value) => value?.dialect === "gantt" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  quadrant: {
    version: 1,
    accepts: (value) => value?.dialect === "quadrant" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  eventmodel: {
    version: 1,
    accepts: (value) => value?.dialect === "eventmodel" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  intervals: {
    version: 1,
    accepts: (value) => value?.dialect === "intervals" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  fishbone: {
    version: 1,
    accepts: (value) => value?.dialect === "fishbone" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  structure: {
    version: 1,
    accepts: (value) => value?.dialect === "structure" && validateAnalyticIR(value),
    lower: lowerAnalyticWeb,
  },
  "inline-app": {
    version: 1,
    accepts: (value) => {
      try {
        return validateInlineApp(value) === value;
      } catch {
        return false;
      }
    },
    lower: lowerInlineAppWeb,
  },
  table: { version: 2, accepts: validateMatrixIR, lower: lowerMatrixWeb },
  ownership: { version: 1, accepts: validateOwnershipIR, lower: lowerOwnershipWeb },
  scale: { version: 1, accepts: validateGaugeIR, lower: lowerGaugeWeb },
  mathmatrix: { version: 1, accepts: validateGmatrixIR, lower: lowerGmatrixWeb },
  calltree: { version: 1, accepts: validateCallchainIR, lower: lowerCallchainWeb },
  filetree: { version: 1, accepts: validateFiletreeIR, lower: lowerFiletreeWeb },
  chronology: { version: 1, accepts: validateTimelineIR, lower: lowerTimelineWeb },
  bytelayout: { version: 1, accepts: validateBytelayoutIR, lower: lowerBytelayoutWeb },
  diagram: { version: 4, accepts: validateDiagramIR, lower: lowerDiagramWeb },
  flow: { version: 1, accepts: validateChainIR, lower: lowerChainWeb },
  sequence: { version: 1, accepts: validateSwimlaneIR, lower: lowerSwimlaneWeb },
});
if (
  Object.keys(lowerers).length !== Object.keys(webEntrypoints).length ||
  Object.keys(lowerers).some((name) => !Object.hasOwn(webEntrypoints, name))
)
  throw Error("Web registry and implementation entry points differ");

/** Wire data, never a transferable certification. Generated trees cannot carry
 * author positions or renderer state across occurrences. */
export function isWebUnitTree(value) {
  const seen = new WeakSet(),
    bindings = [];
  const visit = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node) || seen.has(node)) return false;
    seen.add(node);
    if (node.type === "text")
      return (
        Object.keys(node).every((key) => ["type", "value"].includes(key)) && typeof node.value === "string"
      );
    if (
      node.type !== "element" ||
      typeof node.tagName !== "string" ||
      !/^[a-z][a-z0-9-]*$/u.test(node.tagName) ||
      !node.properties ||
      Object.getPrototypeOf(node.properties) !== Object.prototype ||
      !Array.isArray(node.children) ||
      !Object.keys(node).every((key) => ["type", "tagName", "properties", "children", "data"].includes(key))
    )
      return false;
    if (node.data !== undefined || Object.hasOwn(node.properties, "id"))
      bindings.push({ properties: node.properties, data: node.data });
    return (
      Object.values(node.properties).every((value) => {
        const parts = Array.isArray(value) ? value : [value];
        return parts.every(
          (part) =>
            typeof part === "string" ||
            typeof part === "boolean" ||
            (typeof part === "number" && Number.isFinite(part)),
        );
      }) && node.children.every(visit)
    );
  };
  return visit(value) && validateWebIdentities({ children: bindings });
}

/** HAST remains the only in-memory Web representation. This wire codec stores
 * attribute entries in order because canonical JSON sorts object keys, while
 * published HTML must retain the lowerer's deterministic serialization.
 * It contains no alternative text, layout or search semantics. */
export function encodeWebUnit(tree) {
  if (!isWebUnitTree(tree)) throw Error("invalid Web tree");
  const encode = (node) => {
    if (node.type === "text") return { ...node };
    return {
      type: "element",
      tagName: node.tagName,
      properties: Object.entries(node.properties),
      children: node.children.map(encode),
      ...(node.data ? { data: structuredClone(node.data) } : {}),
    };
  };
  return { version: 2, tree: encode(tree) };
}
const certifiedEncodings = new WeakSet();
function isWebEncoding(value) {
  if (certifiedEncodings.has(value)) return true;
  if (
    !value ||
    ![1, 2].includes(value.version) ||
    Object.keys(value).some((key) => !["version", "tree"].includes(key))
  )
    return false;
  let frozen = Object.isFrozen(value);
  const seen = new WeakSet(),
    bindings = [];
  const scalar = (part) =>
    typeof part === "string" ||
    typeof part === "boolean" ||
    (typeof part === "number" && Number.isFinite(part));
  const visit = (node) => {
    if (!node || typeof node !== "object" || seen.has(node)) return false;
    seen.add(node);
    frozen &&= Object.isFrozen(node);
    if (node.type === "text")
      return (
        typeof node.value === "string" && Object.keys(node).every((key) => ["type", "value"].includes(key))
      );
    if (
      node.type !== "element" ||
      typeof node.tagName !== "string" ||
      !/^[a-z][a-z0-9-]*$/u.test(node.tagName) ||
      !Array.isArray(node.properties) ||
      !Array.isArray(node.children) ||
      Object.keys(node).some(
        (key) =>
          !["type", "tagName", "properties", "children", ...(value.version === 2 ? ["data"] : [])].includes(
            key,
          ),
      )
    )
      return false;
    frozen &&= Object.isFrozen(node.properties) && Object.isFrozen(node.children);
    if (node.data !== undefined) {
      const visited = new WeakSet();
      const frozenMetadata = (item) => {
        if (!item || typeof item !== "object") return true;
        if (visited.has(item)) return false;
        visited.add(item);
        return Object.isFrozen(item) && Object.values(item).every(frozenMetadata);
      };
      frozen &&= frozenMetadata(node.data);
    }
    const names = new Set();
    for (const entry of node.properties) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || names.has(entry[0]))
        return false;
      names.add(entry[0]);
      frozen &&= Object.isFrozen(entry);
      if (Array.isArray(entry[1])) {
        if (!entry[1].every(scalar)) return false;
        frozen &&= Object.isFrozen(entry[1]);
      } else if (!scalar(entry[1])) return false;
    }
    if (node.data !== undefined || names.has("id"))
      bindings.push({ properties: Object.fromEntries(node.properties), data: node.data });
    return node.children.every(visit);
  };
  if (!visit(value.tree)) return false;
  // Collect only bound attributes during structural validation: no second Web
  // tree or property-map copies for the typically much larger unbound content.
  if (!validateWebIdentities({ children: bindings })) return false;
  if (frozen) certifiedEncodings.add(value);
  return true;
}
export function decodeWebUnit(value) {
  if (!isWebEncoding(value)) throw Error("invalid Web encoding");
  const decode = (node) =>
    node.type === "text"
      ? { type: "text", value: node.value }
      : {
          type: "element",
          tagName: node.tagName,
          properties: Object.fromEntries(
            node.properties.map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]),
          ),
          children: node.children.map(decode),
          ...(node.data ? { data: structuredClone(node.data) } : {}),
        };
  return decode(value.tree);
}

/** A separate run shares immutable model results by digest. Author location and
 * document ordinal are occurrence metadata, not inputs to closed lowering. */
export async function prepareWebUnits(tree, file, options = {}, buildError = (_n, _f, _l, e) => e) {
  const pending = [],
    inputs = new Map(),
    counters = {
      webUnits: 0,
      webQueriesComputed: 0,
      webQueriesReused: 0,
    };
  const execution =
    options.unitExecution ?? createDocumentUnitExecution(tree, file, { ...options, onWork: undefined });
  try {
    for (const { node, dialect, occurrence } of documentUnitMembers(execution, tree)) {
      if (!lowerers[dialect] || unitTicket(node)?.inherited) continue;
      if (node.type !== "code" || node.lang !== dialect) throw Error("Web member changed before lowering");
      const model = node.data?.domainModel;
      if (!lowerers[dialect].accepts(model))
        throw buildError(node, file, dialect, Error("invalid Web lowering domain"));
      const proof = domainEvidence(node);
      if (proof && proof.value !== model) throw Error("domain model replaced after its Pass validation");
      const identity = proof?.version ?? digest(canonical(model));
      if (node.data.domainModelDigest !== undefined && node.data.domainModelDigest !== identity)
        throw Error("domain model identity differs from its validation evidence");
      const key = "model:" + identity;
      inputs.set(key, { present: true, digest: identity, value: model });
      pending.push({ node, key, dialect, occurrence, identity });
    }
  } finally {
    if (!options.unitExecution) releaseDocumentUnitExecution(execution);
  }
  counters.webUnits = pending.length;
  if (!pending.length) {
    options.onWork?.(counters);
    return;
  }
  const runtime = options.runtime ?? (await import("../../kernel/index.ts")).semanticKernel;
  const queries = new Map(
    Object.entries(lowerers).map(([name, definition]) => [
      name,
      {
        name: "web." + name,
        version: definition.version,
        async dependencies(context, identity) {
          const input = await context.input(identity);
          if (!input.present || !definition.accepts(input.value))
            throw Error("invalid frozen Web domain: " + identity);
          return input.value;
        },
        // QueryRun freezes the normalized result before consumers can read it.
        compute: (model) => encodeWebUnit(definition.lower(model)),
        validate: isWebEncoding,
      },
    ]),
  );
  const run = new runtime.QueryRun(
    {
      async read(key) {
        return inputs.get(key) ?? { present: false, digest: digest("missing:" + key), value: null };
      },
    },
    options.webStore ?? directQueryStore,
    {
      signal: options.signal,
      now: options.now,
      trace(event) {
        if (event.event === "computed") counters.webQueriesComputed++;
        if (event.event === "reused") counters.webQueriesReused++;
        options.onQuery?.(event);
      },
    },
  );
  await consumeQueryFrontier(
    pending,
    ({ node, dialect, occurrence, identity }) => {
      try {
        const scope = { kind: "unit", id: occurrence };
        return (
          domainEvidence(node) ??
          runtime.establishPassInput(node.data.domainModel, scope, identity, {
            "domain.validated": lowerers[dialect].accepts,
          })
        );
      } catch (error) {
        throw buildError(node, file, dialect, error);
      }
    },
    ({ key, dialect }) => run.getWithIdentity(queries.get(dialect), key),
    async ({ node, dialect, occurrence, identity }, inputState, read) => {
      try {
        const scope = { kind: "unit", id: occurrence };
        let webDigest;
        const pass = {
          name: "lower-web:" + dialect,
          scope: "unit",
          requires: ["domain.validated"],
          ensures: ["web.structured"],
          changes: [],
          accepts: lowerers[dialect].accepts,
          verifies: isWebEncoding,
          async run() {
            const result = await read();
            webDigest = result.digest;
            return result.value;
          },
        };
        const { value } = await runtime.runPass(pass, inputState.value, {
          inputState,
          scope,
          inputVersion: identity,
          outputVersion: () => webDigest,
          signal: options.signal,
          now: options.now,
          observe: options.onPass,
        });
        // HAST transforms own a mutable occurrence, never the cached tree.
        node.data.web = decodeWebUnit(value);
      } catch (error) {
        throw buildError(node, file, dialect, error);
      }
    },
    { signal: options.signal },
  );
  options.signal?.throwIfAborted();
  options.onWork?.(counters);
}
