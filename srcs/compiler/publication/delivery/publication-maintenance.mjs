/** Explicit publication authorization enters the existing host maintenance queue. */
import path from "node:path";
import { realpath, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { durableHistoryWrite } from "../../storage/proofs/durable-history.mjs";
import {
  registerPublicationRequest,
  activatePublicationRequest,
} from "../../execution/resources/resource-queue.mjs";
import { publicationPython } from "./publication-python.mjs";

export async function registerPublicationMaintenance(
  { root, outputRoot, target, report, publication, pendingRetirement },
  options = {},
) {
  if (!pendingRetirement) return null;
  if (
    pendingRetirement.version !== 1 ||
    !Number.isSafeInteger(pendingRetirement.pending) ||
    pendingRetirement.pending <= 0 ||
    !/^[a-f0-9]{64}$/.test(pendingRetirement.target)
  )
    throw Error("invalid publication retirement descriptor");
  if (
    !["loopback", "configured"].includes(target?.kind) ||
    !Array.isArray(target.args) ||
    !target.args.every((arg) => typeof arg === "string")
  )
    throw Error("explicit publication destination required");
  if (target.args.some((arg) => ["--dry-run", "--delete-target"].includes(arg))) return null;
  root = await realpath(root);
  outputRoot = await realpath(outputRoot);
  if (!publication?.config?.s3 || !publication.config.site)
    throw Error("captured publication configuration required");
  if (target.kind === "loopback") {
    if (!report || !path.isAbsolute(report) || (await realpath(report)) !== report)
      throw Error("persistent loopback report required");
    if ((await realpath(report + ".objects")) !== report + ".objects")
      throw Error("redirected loopback store");
    if ((await realpath(report + ".endpoint.json")) !== report + ".endpoint.json")
      throw Error("redirected loopback endpoint");
  }
  return registerPublicationRequest(
    {
      root,
      outputRoot,
      target,
      report,
      // Collection/quality state is not needed to retire known keys. Credentials
      // remain external references in this frozen config, never resolved here.
      publication: { config: publication.config },
      pendingRetirement,
    },
    options,
  );
}
export const activatePublicationMaintenance = activatePublicationRequest;

export async function runPublicationMaintenance(request) {
  const started = performance.now(),
    cpu = process.cpuUsage();
  const child = spawn(
    await publicationPython(),
    [fileURLToPath(new URL("../../../ops/publication_maintenance.py", import.meta.url))],
    {
      // The executor owns its code; the originating checkout may be archived.
      cwd: fileURLToPath(new URL("../../../..", import.meta.url)),
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", AWS_EC2_METADATA_DISABLED: "true" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (value) => {
    stdout += value;
  });
  child.stderr.on("data", (value) => {
    stderr = (stderr + value).slice(-16000);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(request));
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw Error(`publication maintenance failed (${code}): ${stderr || stdout}`);
  }
  const wrapper = process.cpuUsage(cpu),
    wrapperCpuSeconds = (wrapper.user + wrapper.system) / 1e6;
  return {
    archived: [],
    ...result,
    metrics: {
      ...result.metrics,
      processWallMs: performance.now() - started,
      childCpuSeconds: result.metrics?.cpuSeconds ?? 0,
      wrapperCpuSeconds,
      cpuSeconds: (result.metrics?.cpuSeconds ?? 0) + wrapperCpuSeconds,
    },
  };
}

export async function recordPublicationMaintenance(directory, key, result) {
  const file = path.join(directory, "maintenance-results", key + ".json");
  const previous = await readFile(file, "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  const totals = { ...previous?.totals };
  for (const field of [
    "cpuSeconds",
    "childCpuSeconds",
    "wrapperCpuSeconds",
    "readBlocks",
    "writeBlocks",
    "readBytes",
    "writeBytes",
    "deleteRequests",
    "deleted",
    "failed",
    "processWallMs",
    "casDeleted",
    "casDeletedBytes",
  ])
    totals[field] = (totals[field] ?? 0) + (result.metrics?.[field] ?? 0);
  totals.peakRssBytes = Math.max(totals.peakRssBytes ?? 0, result.metrics?.peakRssBytes ?? 0);
  await durableHistoryWrite(
    file,
    JSON.stringify({
      version: 1,
      runs: (previous?.runs ?? 0) + 1,
      totals,
      recent: [...(previous?.recent ?? []), { at: new Date().toISOString(), ...result }].slice(-32),
    }),
  );
}

// Python relay receivers use the same durable queue and worker as compiler
// publication. Registration is short; DELETE and retention waits stay detached.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const ticket = await registerPublicationMaintenance(JSON.parse(input));
  await activatePublicationMaintenance(ticket);
  process.stdout.write(JSON.stringify(ticket) + "\n");
}
