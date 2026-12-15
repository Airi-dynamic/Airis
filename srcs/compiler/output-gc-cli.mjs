#!/usr/bin/env node
import path from "node:path";
import { projectConfig, projectRootPath as root } from "../scripts/project-config.mjs";
import { acquireBuildLock, commandOutputLockName } from "../platform/build-lock.mjs";
import { digest } from "./storage/content-identity.mjs";
import { readOutputReceipt } from "./output/transaction.mjs";
import { composeOutputManifests } from "./output/output-manifest.mjs";
import { drainOutputRetirements } from "./output/gc/output-gc-queue.mjs";
import { maintenanceHeader } from "./output/gc/output-gc-maintenance.mjs";
import { outputReceiptControls, outputReceiptPath } from "./output/output-receipt.mjs";
const args = new Set(process.argv.slice(2));
for (const arg of args)
  if (!["--apply", "--full"].includes(arg))
    throw Error("usage: output-gc-cli.mjs [--apply] [--full]; default is read-only preview");
const defaultOutput = path.join(root, projectConfig.site.distRoot);
const output = path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT ?? defaultOutput);
const cache = path.join(root, projectConfig.site.buildCacheDir, "compiler", digest(output).slice(0, 16));
const locks = new Set([
  path.join(
    root,
    projectConfig.site.buildCacheDir,
    output === defaultOutput ? "build.lock" : commandOutputLockName(output),
  ),
]);
// Direct compiler callers can still use the namespace lock.
if (output !== defaultOutput) locks.add(path.join(cache, "build.lock"));
if (process.env.AIRI_COMPILER_LOCK_PATH) locks.add(path.resolve(process.env.AIRI_COMPILER_LOCK_PATH));
const releases = [];
try {
  for (const lock of locks) releases.push(await acquireBuildLock(lock));
  const local = path.join(cache, "state.json");
  let stateFile = local;
  const header = await maintenanceHeader(local).catch((error) => {
    // Cache eviction can leave the committed output and its durable mirror
    // intact. Never hide an unfinished transaction or a corrupt cache header,
    // and never rebuild the planning cache for an ownership-only preview.
    if (error.code !== "ENOENT" || error.path !== local) throw error;
    stateFile = outputReceiptPath(output);
    return maintenanceHeader(stateFile);
  });
  if (header.state.outputRoot !== output) throw Error("Output receipt belongs to another directory");
  const state = await readOutputReceipt(stateFile);
  if (!state || state.generation !== header.state.generation) throw Error("Output receipt changed");
  const file = path.join(cache, "output-gc-queue.json");
  const current = composeOutputManifests(
    state.root?.outputs ?? {},
    ...Object.values(state.collections ?? {}).map((c) => c.outputs),
    await outputReceiptControls(output, { generation: state.generation }),
  );
  console.log(
    JSON.stringify(
      {
        output,
        receipt: stateFile,
        ...(await drainOutputRetirements({
          root: output,
          file,
          generation: state.generation,
          current,
          budgetMs: Infinity,
          full: args.has("--full"),
          dryRun: !args.has("--apply"),
        })),
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.all(releases.map((release) => release()));
}
