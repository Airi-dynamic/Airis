/** Completed, sealed provider answers. Presentation packing never starts a server. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, keyOf, digest } from "../../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../../storage/store.mjs";
import { scopeImplementationFingerprint, semanticScopeBackend } from "../symbols-scope-implementation.mjs";
import { semanticFailures } from "../symbols-validation.mjs";
import { writeReaderCapture, readReaderCapture } from "../reader/symbols-reader-capture.mjs";
import { putRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
import {
  withProviderInputProjection,
  readProviderSectionPages,
} from "../../navigation/inputs/navigation-provider-input.mjs";

import { encodeInputRecord, restoreInputRecord } from "../../navigation/inputs/navigation-input-codec.mjs";
import {
  PROVIDER_RECORD_ENCODING,
  assertProviderCaptureFormat as assertProviderRecordFormat,
} from "../../navigation/inputs/navigation-input-proof-codec.mjs";

import { providerSharingIdentity } from "./symbols-provider-sharing.mjs";
import { readerCaptureImplementationFingerprint } from "../reader/symbols-reader-implementation.mjs";
import { rebuildProviderReader } from "./symbols-provider-reader-normalize.mjs";
import {
  providerBaseImplementationFingerprint,
  supportsIndependentReaderBase,
} from "./symbols-provider-base-implementation.mjs";
export async function providerCaptureIdentity(
  snapshot,
  configuration,
  { readerFingerprint = readerCaptureImplementationFingerprint, readImplementation = readFile } = {},
) {
  const implementation = await scopeImplementationFingerprint(
    semanticScopeBackend(configuration),
    readImplementation,
  );
  const readerImplementation =
    configuration.backend === "clangd"
      ? await Promise.all(
          [
            "symbols/clangd/symbols-clangd-reader.mjs",
            "symbols/lsp/reader/symbols-lsp-reader.mjs",
            "symbols/lsp/reader/symbols-lsp-reader-response.mjs",
            "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
            "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
            "symbols/lsp/symbols-lsp-sources.mjs",
            "symbols/providers/symbols-input-seal.mjs",
          ].map(async (name) => [
            name,
            await readImplementation(new URL("../../" + name, import.meta.url), "utf8"),
          ]),
        )
      : undefined;
  const fullImplementation = readerImplementation
    ? keyOf(implementation, readerImplementation)
    : implementation;
  const independent = supportsIndependentReaderBase(configuration);
  const baseImplementation = independent
    ? await providerBaseImplementationFingerprint(configuration, { read: readImplementation })
    : fullImplementation;
  // A provider capture already contains normalized reader answers. Root-only
  // invalidation would just repack those stale answers after a helper edit.
  const readerConversion = await readerFingerprint({ providers: [configuration] });
  const captureImplementation = readerConversion
    ? keyOf(fullImplementation, readerConversion)
    : fullImplementation;
  return {
    baseImplementation,
    baseSchema: independent ? "native-provider-reader-base/2" : "native-provider-reader-base/1",
    baseIdentity: keyOf(
      independent ? "native-provider-reader-base/2" : "native-provider-reader-base/1",
      snapshot.digest,
      configuration,
      baseImplementation,
    ),
    readerConversion,
    implementation: captureImplementation,
    identity: keyOf("native-provider-capture/1", snapshot.digest, configuration, captureImplementation),
  };
}

async function writeVerifiedReaderBase(cache, record, output, readerBase) {
  if (
    !readerBase?.baseIdentity ||
    !record.reader ||
    output.readerFeatures?.offlineNormalization?.schema !== "OfflineReaderRecipe/1"
  )
    return;
  try {
    await atomicWrite(
      path.join(cache, "provider-reader-bases", readerBase.baseIdentity + ".json"),
      canonical({
        ...record,
        readerBase: {
          schema: readerBase.baseSchema ?? "native-provider-reader-base/1",
          identity: readerBase.baseIdentity,
          implementation: readerBase.baseImplementation,
        },
      }),
    );
  } catch (error) {
    error.providerReaderBaseWriteFailure = true;
    throw error;
  }
}

async function readSections(cache, store, sections) {
  return withProviderInputProjection(cache, async (readPage) => {
    const output = {};
    for (const section of sections) {
      if (Object.hasOwn(output, section.key)) throw Error("duplicate provider capture section");
      const rows = await readProviderSectionPages(readPage, store, section);
      if (rows.length !== section.records) throw Error("provider capture count mismatch");
      if (section.type === "object") {
        if (
          rows.some((x) => !Array.isArray(x) || x.length !== 2 || typeof x[0] !== "string") ||
          new Set(rows.map((x) => x[0])).size !== rows.length
        )
          throw Error("invalid provider capture object");
      } else if (section.type !== "array" && (section.type !== "value" || rows.length !== 1))
        throw Error("invalid provider capture scalar");
      Object.defineProperty(output, section.key, {
        enumerable: true,
        configurable: true,
        writable: true,
        value:
          section.type === "object" ? Object.fromEntries(rows) : section.type === "array" ? rows : rows[0],
      });
    }
    return output;
  });
}

export async function writeProviderCapture(
  cache,
  snapshot,
  identity,
  implementation,
  output,
  sharing,
  readerBase,
) {
  if (semanticFailures(output).length) throw Error("failed provider cannot receive a complete capture");
  const store = new ContentStore(cache),
    sections = [];
  const { readerFeatures, ...base } = output;
  for (const [key, value] of Object.entries(base)) {
    const type = Array.isArray(value) ? "array" : value && typeof value === "object" ? "object" : "value";
    const records = type === "array" ? value : type === "object" ? Object.entries(value) : [value];
    const pages = [];
    let rows = [],
      size = 2;
    const flush = async () => {
      if (!rows.length) return;
      const bytes = "[" + rows.join(",") + "]";
      const ref = await putRawQueryBytes(store, bytes);
      pages.push({
        ...(typeof ref === "string" ? { hash: ref } : ref),
        bytes: Buffer.byteLength(bytes),
        records: rows.length,
        recordEncoding: PROVIDER_RECORD_ENCODING,
      });
      rows = [];
      size = 2;
    };
    for (const record of records) {
      const encoded = encodeInputRecord(record),
        length = Buffer.byteLength(encoded);
      if (rows.length && (rows.length >= 128 || size + length > 1024 ** 2)) await flush();
      rows.push(encoded);
      size += length + 1;
    }
    await flush();
    sections.push({ key, type, records: records.length, pages });
  }
  let reader;
  if (readerFeatures) {
    const bytes = canonical({ kind: "provider-capture-context", identity, snapshot: snapshot.digest });
    const hash = await store.put(bytes);
    reader = await writeReaderCapture(store, {
      index: { hash, data: hash, bytes: Buffer.byteLength(bytes) },
      features: readerFeatures,
    });
  }
  await atomicWrite(
    path.join(cache, "provider-captures", identity + ".json"),
    canonical({
      version: 3,
      identity,
      implementation,
      snapshot: snapshot.digest,
      sections,
      reader,
      ...(Object.hasOwn(output, "readerFeatures") && !readerFeatures
        ? { readerValue: encodeInputRecord(readerFeatures) }
        : {}),
      ...(sharing ? { sharing } : {}),
    }),
  );
  if (sharing)
    await atomicWrite(
      path.join(cache, "provider-shared", sharing.identity + ".json"),
      canonical({
        version: 1,
        ...sharing,
        capture: identity,
        implementation,
        boundary: "Equal source/compilation identity only; publication keeps each alias snapshot and request",
      }),
    );
  if (readerBase && output.readerFeatures?.offlineNormalization) {
    const record = JSON.parse(await readFile(path.join(cache, "provider-captures", identity + ".json")));
    await writeVerifiedReaderBase(cache, record, output, readerBase);
  }
}

export async function cachedNativeProvider(
  cache,
  snapshot,
  configuration,
  collect,
  { identify = providerCaptureIdentity } = {},
) {
  const captureIdentity = await identify(snapshot, configuration);
  const { identity, implementation } = captureIdentity;
  const store = new ContentStore(cache);
  try {
    const record = JSON.parse(
      await readFile(path.join(cache, "provider-captures", identity + ".json"), "utf8"),
    );
    if (
      ![1, 2, 3].includes(record.version) ||
      record.identity !== identity ||
      record.snapshot !== snapshot.digest ||
      record.implementation !== implementation ||
      !Array.isArray(record.sections)
    )
      throw Error("provider capture identity changed");
    assertProviderRecordFormat(record);
    const output = await readSections(cache, store, record.sections);
    restoreEmptyReader(output, record);
    if (record.reader)
      output.readerFeatures = await readReaderCapture(store, record.reader, {
        index: record.reader.index,
        context: record.reader.context,
        toolDigest: record.reader.toolDigest,
      });
    for (const [name, file] of Object.entries(output.files ?? {}))
      if (
        digest(file.text) !== file.hash ||
        (snapshot.files[name] && snapshot.files[name].hash !== file.hash)
      )
        throw Error("provider capture source mismatch");
    if (semanticFailures(output).length) throw Error("invalid completed provider capture");
    // Authenticate a primary receipt before refreshing the sharing proof.
    // This migrates existing complete captures without a service restart or
    // cache discovery; its exact snapshot/configuration remain the authority.
    const sharing = await providerSharingIdentity(snapshot, configuration, implementation);
    if (canonical(record.sharing) !== canonical(sharing))
      await atomicWrite(
        path.join(cache, "provider-captures", identity + ".json"),
        canonical({ ...record, sharing }),
      );
    await atomicWrite(
      path.join(cache, "provider-shared", sharing.identity + ".json"),
      canonical({
        version: 1,
        ...sharing,
        capture: identity,
        implementation,
        boundary: "Authenticated primary capture; equal source/compilation inputs only",
      }),
    );
    // Authenticate first; an older complete capture can now seed the separated
    // base without discovery of unrelated or differently configured candidates.
    await writeVerifiedReaderBase(cache, record, output, captureIdentity);
    console.error(
      `[symbols:cache] ${JSON.stringify({ layer: "provider-capture", identity, status: "hit", languageServerStarts: 0, semanticRpcRequests: 0 })}`,
    );
    return output;
  } catch (error) {
    if (error.providerReaderBaseWriteFailure || error.code === "PROOF_INTEGRITY") throw error;
    console.error(
      `[symbols:cache] ${JSON.stringify({ layer: "provider-capture", identity, status: "miss", reason: error.code === "ENOENT" ? "capture-missing" : "capture-invalid", detail: error.message })}`,
    );
  }
  const sharing = await providerSharingIdentity(snapshot, configuration, implementation);
  try {
    const pointer = JSON.parse(
      await readFile(path.join(cache, "provider-shared", sharing.identity + ".json")),
    );
    if (
      pointer.version !== 1 ||
      pointer.identity !== sharing.identity ||
      pointer.source !== sharing.source ||
      pointer.context !== sharing.context ||
      pointer.implementation !== implementation ||
      !/^[a-f0-9]{64}$/u.test(pointer.capture)
    )
      throw Error("shared provider input proof differs");
    const record = JSON.parse(
      await readFile(path.join(cache, "provider-captures", pointer.capture + ".json")),
    );
    if (
      ![1, 2, 3].includes(record.version) ||
      record.identity !== pointer.capture ||
      record.implementation !== implementation ||
      canonical(record.sharing) !== canonical(sharing) ||
      !Array.isArray(record.sections)
    )
      throw Error("shared capture does not prove equal frozen inputs");
    assertProviderRecordFormat(record);
    const output = await readSections(cache, store, record.sections);
    restoreEmptyReader(output, record);
    if (record.reader)
      output.readerFeatures = await readReaderCapture(store, record.reader, {
        index: record.reader.index,
        context: record.reader.context,
        toolDigest: record.reader.toolDigest,
      });
    for (const [name, file] of Object.entries(output.files ?? {}))
      if (
        digest(file.text) !== file.hash ||
        (snapshot.files[name] && snapshot.files[name].hash !== file.hash)
      )
        throw Error("shared provider source mismatch");
    if (semanticFailures(output).length) throw Error("shared capture contains semantic failures");
    await atomicWrite(
      path.join(cache, "provider-captures", identity + ".json"),
      canonical({
        ...record,
        identity,
        snapshot: snapshot.digest,
      }),
    );
    await writeVerifiedReaderBase(
      cache,
      { ...record, identity, snapshot: snapshot.digest },
      output,
      captureIdentity,
    );
    console.error(
      `[symbols:cache] ${JSON.stringify({
        layer: "provider-shared",
        identity: sharing.identity,
        status: "hit",
        languageServerStarts: 0,
        semanticRpcRequests: 0,
      })}`,
    );
    return output;
  } catch (error) {
    if (error.providerReaderBaseWriteFailure || error.code === "PROOF_INTEGRITY") throw error;
    console.error(
      `[symbols:cache] ${JSON.stringify({
        layer: "provider-shared",
        identity: sharing.identity,
        status: "miss",
        reason: error.code === "ENOENT" ? "capture-missing" : "capture-invalid",
        detail: error.message,
      })}`,
    );
  }
  let base;
  if (captureIdentity.readerConversion && captureIdentity.baseIdentity) {
    try {
      const record = JSON.parse(
        await readFile(path.join(cache, "provider-reader-bases", captureIdentity.baseIdentity + ".json")),
      );
      if (
        ![2, 3].includes(record.version) ||
        record.snapshot !== snapshot.digest ||
        record.readerBase?.identity !== captureIdentity.baseIdentity ||
        record.readerBase.implementation !== captureIdentity.baseImplementation ||
        !record.reader ||
        (captureIdentity.baseSchema === "native-provider-reader-base/2" &&
          record.readerBase.schema !== captureIdentity.baseSchema)
      )
        throw Error("reader base does not prove unchanged basic semantics");
      assertProviderRecordFormat(record);
      const output = await readSections(cache, store, record.sections);
      output.readerFeatures = await readReaderCapture(store, record.reader, {
        index: record.reader.index,
        context: record.reader.context,
        toolDigest: record.reader.toolDigest,
      });
      for (const [name, file] of Object.entries(output.files ?? {}))
        if (
          digest(file.text) !== file.hash ||
          (snapshot.files[name] && snapshot.files[name].hash !== file.hash)
        )
          throw Error("reader base source mismatch");
      if (semanticFailures(output).length || !output.readerFeatures.offlineNormalization)
        throw Error("reader base is failed or lacks raw reconstruction evidence");
      base = output;
    } catch (error) {
      if (error.code === "PROOF_INTEGRITY") throw error;
      console.error(
        "[symbols:cache] " +
          JSON.stringify({
            layer: "provider-reader-base",
            status: "miss",
            identity: captureIdentity.baseIdentity,
            reason: error.code === "ENOENT" ? "capture-missing" : "capture-invalid",
            detail: error.message,
          }),
      );
    }
  }
  // A verified base is not permission to hide a normalization failure behind
  // a fresh live capture. Missing raw evidence or a changed query plan remains
  // explicit to the caller; archived opaque handles never reach a service.
  const output = base
    ? await rebuildProviderReader(store, base, { ...captureIdentity, configuration })
    : await collect();
  await writeProviderCapture(cache, snapshot, identity, implementation, output, sharing, captureIdentity);
  if (base)
    console.error(
      "[symbols:cache] " +
        JSON.stringify({
          layer: "provider-reader-normalization",
          status: "hit",
          identity,
          languageServerStarts: 0,
          semanticRpcRequests: 0,
          workspaceRestores: 0,
        }),
    );
  return output;
}

function restoreEmptyReader(output, record) {
  if (record.readerValue === undefined) return;
  if (record.version !== 3 || record.reader || typeof record.readerValue !== "string")
    throw Error("invalid empty provider reader value");
  const value = restoreInputRecord(JSON.parse(record.readerValue));
  if (value) throw Error("nonempty reader requires a reader capture");
  output.readerFeatures = value;
}
