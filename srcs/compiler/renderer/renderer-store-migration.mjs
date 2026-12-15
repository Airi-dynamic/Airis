import { withPreparedMetadataScope } from "../article/regions/prepared-region-memo-store.mjs";
/** Recover the old transaction before moving a scope onto shared storage.
 * The old receipt remains authoritative until its ordinary successful commit.
 * Only authenticated retained objects are imported; opaque memo tables are
 * deliberately left behind and recompute on the first changed document. */
import path from "node:path";
import { readFile, mkdir, realpath } from "node:fs/promises";
import { ContentStore, digest } from "../storage/store.mjs";
import { recoverTransaction } from "../output/transaction.mjs";
import { retainedRendererObjects } from "./retained-renderer-objects.mjs";
import { readPreparedMetadata } from "../article/units/prepared-unit-metadata.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../scripts/config/hardware.mjs";

/** Caller holds the scope/output producer lock and a reader lease on shared.
 * This replaces recoverTransaction at build admission, before receipt reuse. */
export function prepareRendererStore(options) {
  return withPreparedMetadataScope(() => prepareOwnedRendererStore(options));
}
async function prepareOwnedRendererStore({ stateFile, sharedRoot, outputRoot, signal }) {
  stateFile = path.resolve(stateFile);
  sharedRoot = path.resolve(sharedRoot);
  outputRoot = path.resolve(outputRoot);
  const scope = path.dirname(stateFile);
  if (
    path.basename(scope) !== digest(outputRoot).slice(0, 16) ||
    path.basename(sharedRoot) !== "shared" ||
    path.dirname(sharedRoot) !== path.dirname(scope)
  )
    throw Error("renderer migration scope identity differs");
  await mkdir(scope, { recursive: true });
  await mkdir(sharedRoot, { recursive: true });
  if ((await realpath(sharedRoot)) !== sharedRoot || (await realpath(scope)) !== scope)
    throw Error("redirected renderer migration root");
  signal?.throwIfAborted();
  const encoded = await readFile(stateFile).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (encoded && (await realpath(stateFile)) !== stateFile)
    throw Error("redirected renderer migration receipt");
  const previous = encoded ? JSON.parse(encoded) : null;
  const sourceRoot = previous?.artifactRoot ?? scope;
  if (sourceRoot !== scope && sourceRoot !== sharedRoot) throw Error("invalid renderer migration source");
  const source = new ContentStore(sourceRoot);
  await recoverTransaction({ root: outputRoot, stateFile, store: source });
  if (!previous || sourceRoot === sharedRoot) return { migrated: false, objects: 0 };
  const retained = await retainedRendererObjects(sourceRoot, {
    states: [stateFile],
    allowScoped: true,
    outputRoot,
  });
  signal?.throwIfAborted();
  const target = new ContentStore(sharedRoot);
  // Only fields actually required by the old retained readers are restored.
  // In particular an unused legacy facts blob is not a new migration gate.
  for (const descriptor of retained.preparedMetadata.values()) {
    signal?.throwIfAborted();
    const fields = [...descriptor.fields],
      values = await readPreparedMetadata(source, descriptor.reference, fields, { signal });
    for (const field of fields) {
      const bytes = values[field],
        hash = descriptor.reference[field];
      if (!bytes) throw Error("missing retained prepared metadata: " + hash);
      if ((await target.put(bytes)) !== hash) throw Error("renderer migration metadata identity changed");
    }
  }
  const objects = [...retained.looseObjects],
    directories = new Map();
  let imported = 0;
  await mapBoundedIO(
    objects,
    ioConcurrency(objects.length),
    async (hash) => {
      if (await target.has(hash)) return;
      const directory = path.dirname(target.file(hash));
      let ready = directories.get(directory);
      if (!ready) directories.set(directory, (ready = mkdir(directory, { recursive: true })));
      await ready;
      signal?.throwIfAborted();
      await target.adopt(hash, source.file(hash));
      imported++;
    },
    { signal, observation: { action: "迁移旧渲染对象", unit: "对象" } },
  );
  return { migrated: true, objects: retained.objects.size, imported };
}
