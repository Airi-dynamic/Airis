import { canonical, digest } from "../storage/content-identity.mjs";
import { canonical as checkedCanonical, immutable } from "../kernel/value-runtime.mjs";

const captures = new WeakMap();
function fail(message, code = "COMPILER_FROZEN_SYMBOL_INPUT", cause) {
  throw Object.assign(new Error(message, cause ? { cause } : undefined), {
    code,
    details: { stage: "input", resource: "symbols" },
  });
}
function record(value, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    fail("invalid frozen symbols " + label);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (
    Object.getOwnPropertySymbols(value).length ||
    Object.values(descriptors).some((d) => !d.enumerable || !Object.hasOwn(d, "value"))
  )
    fail("frozen symbols cannot contain accessors or hidden properties: " + label);
}
/** Capture only fields consumed by source mapping. Delivery closures and retry
 * diagnostics belong to host receipts, not the document's semantic input. */
export function captureSymbolInput(value) {
  if (value === null || value === undefined) return null;
  if (captures.has(value)) return value;
  record(value, "input");
  record(value.projects ?? {}, "projects");
  const projects = Object.create(null);
  for (const [id, project] of Object.entries(value.projects ?? {})) {
    record(project, "project " + id);
    projects[id] = { ref: project.ref ?? null, value: project.value ?? null };
  }
  const selected = {
    cache: value.cache ?? null,
    binding: value.binding ?? null,
    projects,
    ...(value.key !== undefined ? { key: value.key } : {}),
    ...(value.unverified !== undefined ? { unverified: value.unverified } : {}),
    ...(value.unindexed !== undefined ? { unindexed: value.unindexed } : {}),
  };
  // Validate descriptors before cloning, so even a nested getter is not invoked.
  try {
    checkedCanonical(selected);
  } catch (error) {
    fail("invalid frozen symbols: " + error.message, "COMPILER_FROZEN_SYMBOL_INPUT", error);
  }
  const owned = immutable(structuredClone(selected));
  captures.set(owned, null);
  return owned;
}

/** A reference authenticates its exact decoded root, including snapshot, build
 * variants, coverage and provider identities. Existing index admission remains
 * responsible for the resource closure and semantic-service evidence. */
export function frozenSymbolResources(input) {
  if (!captures.has(input)) fail("symbol resources require an owned input");
  const cached = captures.get(input);
  if (cached) return cached;
  if (typeof input.cache !== "string" || !input.cache || !input.binding)
    fail("frozen symbols require a cache namespace and document binding");
  const roots = Object.create(null);
  const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  for (const [id, project] of Object.entries(input.projects)) {
    const { ref, value } = project;
    if (
      !id ||
      !ref ||
      !hash(ref.hash) ||
      !hash(ref.data) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 1 ||
      !value ||
      value.kind !== "index" ||
      value.version !== 1
    )
      fail("invalid frozen index identity: " + id);
    const encoded = canonical(value);
    if (digest(encoded) !== ref.data || Buffer.byteLength(encoded) !== ref.bytes)
      fail("frozen index root does not match its reference: " + id, "COMPILER_FROZEN_SYMBOL_DIGEST");
    roots[id] = ref;
  }
  const resources = immutable({
    binding: input.binding,
    roots,
    ...(input.unverified ? { unverified: input.unverified } : {}),
    ...(input.unindexed ? { unindexed: input.unindexed } : {}),
  });
  captures.set(input, resources);
  return resources;
}
