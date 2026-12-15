import { projectCompileSourceMetadata } from "../source/metadata/compile-source-metadata.mjs";
import { digest, canonical } from "../storage/content-identity.mjs";
import { immutable, captureCanonical, isCertifiedImmutable } from "../kernel/value-runtime.mjs";
import { documentInput, readDocumentInput } from "../document/input/document-input.mjs";
import { validateDocumentWebNamespace } from "../document/input/document-identity-placement.mjs";
import { validateDocumentWebLocation } from "../document/input/document-uri-placement.mjs";

// Native certificates are tied to immutable object identity, never to a flag
// recovered from a worker or cache. Weak keys let retired generations collect.
const resourceDigests = new WeakMap();
const absentDigest = digest(canonical([false, null]));
function resourceDigest(present, value, onWork) {
  if (!present) return absentDigest;
  if (isCertifiedImmutable(value)) {
    const known = resourceDigests.get(value);
    if (known) {
      onWork?.({ frozenResourceDigestHits: 1 });
      return known;
    }
  }
  const bytes = canonical([true, value]);
  const hash = digest(bytes);
  if (isCertifiedImmutable(value)) resourceDigests.set(value, hash);
  onWork?.({ frozenResourceDigestsComputed: 1, frozenResourceDigestBytes: Buffer.byteLength(bytes) });
  return hash;
}
import { captureSymbolInput, frozenSymbolResources } from "../symbols/frozen-symbol-input.mjs";

const optionCaptures = new WeakMap();
export function captureCompileOptions(options = {}) {
  return captureOptions(options);
}
export function deriveCompileOptions(options, changes) {
  if (!optionCaptures.has(options)) throw Error("derived compile options require captured inputs");
  return captureOptions({ ...options, ...changes }, options);
}

/** Adapter over invocation-owned inputs, not another filesystem snapshotter.
 * Capture before the first await: the caller may reuse/mutate its options as
 * soon as compileMarkdown returns a promise. Executable host handles retain
 * their existing contracts; their closures and external state are not inputs. */
function captureOptions(options, base) {
  if (optionCaptures.has(options)) return options;
  const capturedOptions = { ...options };
  validateDocumentWebNamespace(capturedOptions.webNamespace);
  validateDocumentWebLocation(capturedOptions.webLocation);
  if (Object.hasOwn(capturedOptions, "sourceMetadata"))
    capturedOptions.sourceMetadata = projectCompileSourceMetadata(capturedOptions.sourceMetadata);
  if (capturedOptions.symbols != null) capturedOptions.symbols = captureSymbolInput(capturedOptions.symbols);
  const imageOptions = capturedOptions.images;
  const onImageRead = imageOptions?.onRead;
  const configuration = {};
  for (const key of [
    "sourcePath",
    "profilePlugins",
    "fastContextRaw",
    "reviewVersion",
    "webNamespace",
    "webLocation",
  ])
    if (capturedOptions[key] !== undefined) configuration[key] = capturedOptions[key];
  // Strings already have immutable value semantics. Keep chapter text outside
  // both structuredClone and canonical JSON; only its digest enters identity.
  const values = { configuration };
  const reused = {};
  for (const key of ["revision", "sourceMetadata", "reviewManifest", "exampleAssets", "inlineAppInputs"])
    if (capturedOptions[key] !== undefined) {
      if (base && base[key] === capturedOptions[key]) reused[key] = optionCaptures.get(base)[key];
      else values[key] = captureCanonical(capturedOptions[key]);
    }
  if (imageOptions !== undefined) {
    if (!imageOptions || typeof imageOptions !== "object" || Array.isArray(imageOptions))
      throw TypeError("compiler images must be a record");
    const { onRead, ...imageInputs } = imageOptions;
    if (onRead !== undefined && typeof onRead !== "function")
      throw TypeError("compiler images.onRead must be a function");
    if (base && base.images === imageOptions) reused.images = optionCaptures.get(base).images;
    else values.images = captureCanonical(imageInputs);
  }
  // Each resource is owned and validated separately. Immutable native inputs
  // keep their certificates across invocations instead of cloning an entire
  // chapter resource table; mutable providers are still captured on every call.
  const captured = immutable({ ...reused, ...values, configuration: captureCanonical(configuration) });
  if (Object.hasOwn(captured.configuration, "webLocation"))
    capturedOptions.webLocation = captured.configuration.webLocation;
  for (const key of ["revision", "sourceMetadata", "reviewManifest", "exampleAssets", "inlineAppInputs"])
    if (Object.hasOwn(captured, key)) capturedOptions[key] = captured[key];
  if (Object.hasOwn(captured, "images"))
    capturedOptions.images = Object.freeze({
      ...captured.images,
      ...(onImageRead ? { onRead: onImageRead } : {}),
    });
  Object.freeze(capturedOptions);
  optionCaptures.set(capturedOptions, captured);
  return capturedOptions;
}

export async function prepareCompileRequest(source, options = {}, { symbolsSupported = true } = {}) {
  if (typeof source !== "string") throw TypeError("compiler source must be a string");
  const ownedOptions = captureCompileOptions(options);
  const captured = optionCaptures.get(ownedOptions);
  const capturedOptions = { ...ownedOptions };
  const onImageRead = capturedOptions.images?.onRead;
  const runtime = capturedOptions.domainRuntime ?? (await import("../kernel/index.ts")).semanticKernel;
  capturedOptions.inputEvidence = documentInput(source, {
    evidence: capturedOptions.inputEvidence,
    onWork: capturedOptions.onWork,
  });
  const inputs = {
    document: {
      present: true,
      digest: readDocumentInput(capturedOptions.inputEvidence, source).digest,
      value: source,
    },
  };
  // onWork consumers merge snapshots, not event deltas. Report the complete
  // invocation total so the last resource cannot overwrite earlier byte work.
  const resourceWork = {
    frozenResourceDigestsComputed: 0,
    frozenResourceDigestBytes: 0,
    frozenResourceDigestHits: 0,
  };
  const observeResource = (delta) => {
    for (const [name, value] of Object.entries(delta)) resourceWork[name] += value;
    capturedOptions.onWork?.({ ...resourceWork });
  };
  for (const key of [
    "configuration",
    "revision",
    "sourceMetadata",
    "reviewManifest",
    "images",
    "exampleAssets",
    "inlineAppInputs",
  ]) {
    const present = Object.hasOwn(captured, key);
    inputs[key] = {
      present,
      digest: resourceDigest(present, present ? captured[key] : null, observeResource),
      value: present ? captured[key] : null,
    };
  }
  const document = captured.configuration.sourcePath ?? "<input>";
  const symbols = !symbolsSupported
    ? { status: "unsupported", reason: "workspace symbols are unavailable in the portable CLI" }
    : capturedOptions.symbols
      ? { status: "available" }
      : { status: "unavailable", reason: "no frozen symbol input was supplied" };
  const capabilities = { symbols };
  if (symbols.status === "available") {
    const value = frozenSymbolResources(capturedOptions.symbols);
    inputs.symbolResources = { present: true, digest: digest(canonical(value)), value };
    capabilities.symbols = { status: "available", input: "symbolResources" };
  }
  for (const key of [
    "configuration",
    "revision",
    "sourceMetadata",
    "reviewManifest",
    "images",
    "exampleAssets",
    "inlineAppInputs",
  ])
    capabilities[key] = inputs[key].present
      ? { status: "available" }
      : { status: "unavailable", reason: "no " + key + " input was supplied" };
  capabilities.frozenImageBytes = captured.images?.assetBytes
    ? { status: "available" }
    : { status: "unavailable", reason: "local image reads still require the host filesystem" };
  const generation = digest(
    canonical([
      document,
      Object.entries(inputs).map(([key, input]) => [key, input.present, input.digest]),
      capabilities,
    ]),
  );
  const environment = new runtime.FrozenEnvironment(
    { document, source, generation, capabilities, inputs },
    {
      async read(key) {
        return { present: false, digest: digest("missing:" + key), value: null };
      },
    },
    {
      signal: capturedOptions.signal,
      assertCurrent: capturedOptions.assertCurrentInput,
      observe: capturedOptions.onEnvironmentRead,
    },
  );
  if (capturedOptions.symbols) environment.requireCapability("symbols");
  for (const key of Object.keys(inputs)) {
    const input = await environment.read(key);
    if (key === "document") source = input.value;
    else if (key === "configuration") Object.assign(capturedOptions, input.value);
    else if (input.present && key !== "symbolResources")
      capturedOptions[key] =
        key === "images"
          ? Object.freeze({ ...input.value, ...(onImageRead ? { onRead: onImageRead } : {}) })
          : input.value;
  }
  environment.assertCurrent();
  return { source, environment, runtime, options: Object.freeze(capturedOptions) };
}
