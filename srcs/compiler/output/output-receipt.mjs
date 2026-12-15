import { readFile, lstat, mkdir, copyFile, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { fileStamp } from "../storage/dependencies/file-stamp.mjs";
import { outputPath } from "./output-path.mjs";
import { metadataPartNames } from "./receipts/receipt-metadata.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../scripts/config/hardware.mjs";
export const OUTPUT_RECEIPT_FILE = ".build-receipt.json";
export const outputReceiptPath = (root) => path.join(root, OUTPUT_RECEIPT_FILE);
const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const namePattern = /^[a-f0-9]{64}\.json$/u;
/** Normalize both accepted producer-part envelopes without expanding leaves. */
export function receiptProducerOwners(root) {
  const value = root?.producerOutputsParts;
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("invalid producer output manifest parts");
  if (typeof value.version === "number") {
    if (
      value.version !== 1 ||
      !value.producers ||
      typeof value.producers !== "object" ||
      Array.isArray(value.producers) ||
      root.producerOutputs !== undefined
    )
      throw Error("invalid producer output manifest parts");
    return value.producers;
  }
  const owners = Object.fromEntries(
    Object.entries(root.producerOutputs ?? {}).map(([name, outputs]) => [name, { outputs }]),
  );
  for (const [name, outputsParts] of Object.entries(value)) {
    if (Object.hasOwn(owners, name)) throw Error("duplicate producer output manifest");
    Object.defineProperty(owners, name, {
      value: { outputsParts },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return owners;
}
export function receiptPartNames(state) {
  if (!state || typeof state !== "object") throw Error("invalid build receipt");
  const names = new Set();
  const add = (name) => {
    if (!namePattern.test(name)) throw Error("invalid output receipt part");
    names.add(name);
  };
  for (const name of metadataPartNames(state)) add(name);
  for (const name of state.statsParts ?? []) add(name);
  const owner = (value) => {
    for (const field of ["outputsParts", "symbolOutputsParts", "symbolRootOutputsParts"]) {
      const descriptor = value?.[field];
      if (descriptor === undefined) continue;
      if (descriptor?.version !== 1 || !Array.isArray(descriptor.parts))
        throw Error("invalid output manifest parts");
      for (const part of descriptor.parts) if (typeof part === "string") add(part);
    }
    if (value?.symbolRootOutputsPart !== undefined) add(value.symbolRootOutputsPart);
    for (const name of metadataPartNames(value)) add(name);
  };
  owner(state.root);
  for (const producer of Object.values(receiptProducerOwners(state.root) ?? {})) owner(producer);
  for (const row of Object.values(state.minimap ?? {})) owner(row);
  for (const collection of Object.values(state.collections ?? {})) {
    owner(collection);
    for (const doc of Object.values(collection.docs ?? {})) owner(doc);
  }
  return names;
}
export function outputReceiptParts(state) {
  if (typeof state?.generation !== "string" || !state.root || typeof state.root !== "object")
    throw Error("invalid output build receipt");
  return receiptPartNames(state);
}
async function directory(file) {
  const found = await lstat(file).catch(absent);
  if (found) {
    if (!found.isDirectory()) throw Error("output receipt directory is not a real directory");
  } else await mkdir(file);
}
export async function readOutputReceiptRoot(root) {
  const file = outputReceiptPath(root),
    info = await lstat(file).catch(absent);
  if (!info) return null;
  if (!info.isFile()) throw Error("output build receipt is not a regular file");
  const bytes = await readFile(file),
    value = JSON.parse(bytes),
    parts = outputReceiptParts(value);
  if (parts.size) {
    const info = await lstat(file + ".parts");
    if (!info.isDirectory()) throw Error("output receipt parts are not a real directory");
  }
  return { bytes, value, parts };
}
export async function outputReceiptControls(root, { generation } = {}) {
  const receipt = await readOutputReceiptRoot(root);
  if (!receipt) return {};
  if (generation !== undefined && receipt.value.generation !== generation)
    throw Error("output receipt generation differs from the committed state");
  return {
    [OUTPUT_RECEIPT_FILE]: digest(receipt.bytes),
    ...Object.fromEntries(
      [...receipt.parts].map((name) => [OUTPUT_RECEIPT_FILE + ".parts/" + name, name.slice(0, -5)]),
    ),
  };
}
/** Materialize the same receipt and immutable part schema in dist. Compare
 * accepted descriptors, never enumerate an output/receipt directory to derive
 * changes. The producer lock excludes maintenance until the root is accepted. */
export async function mirrorOutputReceipt({ root, file, current, queueFile, full = false }) {
  const bytes = await readFile(file),
    state = JSON.parse(bytes),
    parts = outputReceiptParts(state);
  await directory(root);
  let old;
  try {
    old = await readOutputReceiptRoot(root);
  } catch (error) {
    if (!full && !(error instanceof SyntaxError) && !error.message.startsWith("invalid output")) throw error;
  }
  const target = outputReceiptPath(root),
    partDirectory = target + ".parts";
  if (parts.size) await directory(partDirectory);
  let copied = 0,
    copiedBytes = 0;
  const added = [...parts].filter((name) => full || !old?.parts.has(name));
  await mapBoundedIO(added, ioConcurrency(added.length), async (name) => {
    const source = file + ".parts/" + name,
      info = await lstat(source, { bigint: true });
    if (!info.isFile()) throw Error("output receipt source part is not a regular file");
    const content = await readFile(source);
    if (digest(content) + ".json" !== name) throw Error("corrupt output receipt source part: " + name);
    const destination = outputPath(root, OUTPUT_RECEIPT_FILE + ".parts/" + name);
    const found = await lstat(destination).catch(absent);
    if (found && !found.isFile()) throw Error("output receipt part is not a regular file");
    const temporary = destination + "." + randomUUID() + ".tmp";
    try {
      await copyFile(source, temporary, constants.COPYFILE_FICLONE);
      if (fileStamp(info) !== fileStamp(await lstat(source, { bigint: true })))
        throw Error("output receipt source changed during capture");
      await rename(temporary, destination);
      copied++;
      copiedBytes += content.length;
    } finally {
      await rm(temporary, { force: true });
    }
  });
  const retired = [...(old?.parts ?? [])]
    .filter((name) => !parts.has(name))
    .map((name) => OUTPUT_RECEIPT_FILE + ".parts/" + name);
  if (queueFile && retired.length) {
    const { enqueueOutputRetirements } = await import("./gc/output-gc-queue.mjs");
    await enqueueOutputRetirements({
      root,
      file: queueFile,
      generation: state.generation,
      previousGeneration: old?.value.generation,
      current,
      retired,
      hasCurrent: (name) =>
        Object.hasOwn(current, name) ||
        (name.startsWith(OUTPUT_RECEIPT_FILE + ".parts/") &&
          parts.has(name.slice((OUTPUT_RECEIPT_FILE + ".parts/").length))),
    });
  }
  if (!old?.bytes.equals(bytes)) await atomicWrite(target, bytes);
  return {
    outputReceiptPartsCopied: copied,
    outputReceiptBytesCopied: copiedBytes,
    outputReceiptPartsRetired: retired.length,
  };
}
