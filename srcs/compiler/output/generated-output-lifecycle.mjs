/** Producer-side accounting under an already acquired output lock.
 * An enclosing experiment owns its lifecycle; inner builds must not replace it. */
import path from "node:path";
import { readFile, realpath, readdir } from "node:fs/promises";
import { save, sha, alive, processIdentity } from "../storage/cache/disk-lifecycle.mjs";
import { randomUUID } from "node:crypto";

export async function observeLockedOutput(root, output, lock, { workflow, cacheDirectory } = {}) {
  root = await realpath(root);
  output = path.resolve(output);
  const relative = path.relative(root, output);
  if (![".cache/", "dist/test/"].some((prefix) => relative.startsWith(prefix))) return async () => {};
  const lockPath = path.resolve(lock);
  if (!lockPath.startsWith(root + path.sep) || (await realpath(lockPath)) !== lockPath)
    throw Error("invalid output observation lock");
  const owner = JSON.parse(await readFile(lockPath));
  if (owner.pid !== process.pid) throw Error("output observation requires the producer lock");
  const file = path.join(root, ".cache/disk-artifacts", sha(output) + ".json");
  // A private test/experiment can own an enclosing directory. Its exit already
  // retires child outputs; don't introduce a nested immortal "current" root.
  for (const name of await readdir(path.dirname(file)).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  })) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const ancestor = JSON.parse(await readFile(path.join(path.dirname(file), name)));
    if (ancestor.abi !== "disk-artifact/1" || name !== sha(ancestor.path) + ".json")
      throw Error("invalid artifact registry");
    if (
      output.startsWith(ancestor.path + path.sep) &&
      ancestor.state === "running" &&
      (await alive(ancestor.owner))
    )
      return async () => {};
  }
  const old = await readFile(file, "utf8")
    .then(JSON.parse)
    .catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
  if (old?.state === "running" && (await alive(old.owner))) return async () => {};
  const record = {
    abi: "disk-artifact/1",
    run: randomUUID(),
    path: output,
    purpose: "compiler-output",
    description: "Frozen compiler output: " + relative,
    retention: "history",
    current: true,
    dependencies: [],
    owner: await processIdentity(),
    producerLock: lockPath,
    state: "running",
    createdAt: old?.createdAt ?? new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
    uses: (old?.uses ?? 0) + 1,
    ...(workflow
      ? { automaticHistory: 1, workflow, cacheDirectory, successfulAt: old?.successfulAt ?? null }
      : {}),
  };
  await save(file, record);
  return async ({ committed = true } = {}) => {
    const current = JSON.parse(await readFile(file));
    if (current.run !== record.run) throw Error("output observation owner changed");
    const finishedAt = new Date().toISOString();
    await save(file, {
      ...record,
      state: "finished",
      finishedAt,
      ...(workflow
        ? {
            current: committed || Boolean(record.successfulAt),
            successfulAt: committed ? finishedAt : record.successfulAt,
          }
        : {}),
    });
  };
}
