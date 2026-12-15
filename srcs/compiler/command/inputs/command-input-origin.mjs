import path from "node:path";
import { realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { readImmutableCommandManifest, readImmutableCommandSummary } from "./command-acquisition-record.mjs";
let proof, proofKey;
/** Synchronous configuration consumers use the same immutable Git-origin
 * contract; never use origin for Markdown, policies, or other copied inputs. */
export function frozenCommandOriginSync(root) {
  const actual = realpathSync(root),
    file = process.env.AIRI_COMMAND_INPUT_MANIFEST;
  if (process.env.AIRI_COMMAND_INPUT_SNAPSHOT) {
    if (!file || !process.env.AIRI_COMMAND_ORIGIN) throw Error("missing frozen command proof");
    const origin = realpathSync(process.env.AIRI_COMMAND_ORIGIN);
    const m = readImmutableCommandManifest(file, {
      root: origin,
      storage: path.dirname(path.dirname(file)),
      identity: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
    });
    if (
      m.abi !== "command-input-snapshot/1" ||
      m.identity !== process.env.AIRI_COMMAND_INPUT_SNAPSHOT ||
      m.origin !== origin
    )
      throw Error("invalid frozen command proof");
    if (actual === realpathSync(path.dirname(file))) return m.origin;
  }
  const storage = path.dirname(actual);
  if (
    !["command-inputs", "semantic-inputs"].includes(path.basename(storage)) ||
    path.basename(path.dirname(storage)) !== ".cache" ||
    !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(actual))
  )
    return null;
  const origin = path.dirname(path.dirname(storage));
  const manifest = readImmutableCommandSummary(path.join(actual, "command-inputs.json"), {
    root: origin,
    storage,
  });
  if (
    manifest.origin !== origin ||
    !path.basename(actual).startsWith("snapshot-" + manifest.identity.slice(0, 20) + "-")
  )
    throw Error("retained frozen command origin differs");
  return origin;
}
/** The origin is only an immutable Git object-store location. It must never
 * substitute for copied local resources, markdown, configuration or assets. */
export async function frozenCommandOrigin(root) {
  if (!process.env.AIRI_COMMAND_INPUT_SNAPSHOT) return retainedOrigin(root);
  const currentKey = JSON.stringify([
    process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
    process.env.AIRI_COMMAND_INPUT_MANIFEST,
  ]);
  if (proofKey !== currentKey) {
    proof = undefined;
    proofKey = currentKey;
  }
  proof ??= (async () => {
    const file = process.env.AIRI_COMMAND_INPUT_MANIFEST;
    if (!file || !process.env.AIRI_COMMAND_ORIGIN) throw Error("missing frozen command proof");
    const origin = await realpath(process.env.AIRI_COMMAND_ORIGIN);
    const m = readImmutableCommandManifest(file, {
      root: origin,
      storage: path.dirname(path.dirname(file)),
      identity: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
    });
    if (
      m.abi !== "command-input-snapshot/1" ||
      m.identity !== process.env.AIRI_COMMAND_INPUT_SNAPSHOT ||
      m.origin !== origin
    )
      throw Error("invalid frozen command proof");
    return { root: await realpath(path.dirname(file)), origin: m.origin };
  })();
  const value = await proof;
  return (await realpath(root)) === value.root ? value.origin : retainedOrigin(root);
}

/** Later release verification does not run inside the old compiler process.
 * Discover only an authenticated, physically immutable managed acquisition;
 * an arbitrary manifest in a user directory cannot redirect Git reads. */
async function retainedOrigin(root) {
  const actual = await realpath(root),
    storage = path.dirname(actual);
  if (
    !["command-inputs", "semantic-inputs"].includes(path.basename(storage)) ||
    path.basename(path.dirname(storage)) !== ".cache" ||
    !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(actual))
  )
    return null;
  const origin = path.dirname(path.dirname(storage));
  const manifest = readImmutableCommandSummary(path.join(actual, "command-inputs.json"), {
    root: origin,
    storage,
  });
  if (
    manifest.origin !== origin ||
    !path.basename(actual).startsWith("snapshot-" + manifest.identity.slice(0, 20) + "-")
  )
    throw Error("retained frozen command origin differs");
  return origin;
}
