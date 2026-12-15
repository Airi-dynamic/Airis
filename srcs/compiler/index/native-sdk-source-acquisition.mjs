/** Original inputs already pinned by the native header/library recipes. */
import { acquireOriginalSource } from "../source/inputs/original-source-acquisition.mjs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { acquireCommandInputLock } from "../command/inputs/command-acquisition-lock.mjs";
import { preparePythonRuntime } from "./python/index-python-installation.mjs";
import { runCommand } from "../../platform/process.mjs";

export async function sdkCatalogue(root) {
  try {
    return JSON.parse(await readFile(path.join(root, "config/native-sdk-sources.json")));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return JSON.parse(await readFile(new URL("./native-sdk-sources.json", import.meta.url)));
  }
}

async function sha(file) {
  const hash = createHash("sha256");
  try {
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    return hash.digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function acquireBoostHeaders(root, source, signal) {
  const target = path.join(root, ".cache/native-sources/boost-1.74-original-headers.tar.gz");
  const expected = "c254cfd9268326829d9208012dfb91af209c9e81c03e05ad71e41ba68d243b95";
  await mkdir(path.dirname(target), { recursive: true });
  const release = await acquireCommandInputLock(target + ".prepare.lock", { signal });
  let staging;
  try {
    if ((await sha(target)) === expected) return target;
    const original = await acquireOriginalSource(root, source, { signal });
    const python = await preparePythonRuntime(root, { signal });
    staging = target + ".prepare-" + randomUUID();
    await runCommand(
      python.command,
      [
        path.join(root, "srcs/toolchains/clangd17-local/export-boost-headers.py"),
        original,
        "--output",
        staging,
      ],
      { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      { cwd: root, signal, forwardSignals: true },
    );
    if ((await sha(staging)) !== expected) throw Error("filtered Boost headers differ from original recipe");
    await rename(staging, target);
    staging = null;
    return target;
  } finally {
    if (staging) await rm(staging, { force: true });
    await release();
  }
}

export async function acquireNativeSdkSources(root, names, { signal } = {}) {
  const { sources, groups } = await sdkCatalogue(root);
  if (typeof names === "string") {
    const group = groups[names];
    if (!group) throw Error("native SDK source group has no acquisition recipe: " + names);
    names = group;
  }
  const result = {};
  // Source downloads overlap without competing with native build leases.
  for (let start = 0; start < names.length; start += 3) {
    const completed = await Promise.allSettled(
      names.slice(start, start + 3).map(async (name) => {
        if (!sources[name]) throw Error("native SDK source has no acquisition recipe: " + name);
        result[name] =
          name === "boost"
            ? await acquireBoostHeaders(root, sources[name], signal)
            : await acquireOriginalSource(root, sources[name], { signal });
      }),
    );
    const failed = completed.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
  }
  return result;
}
