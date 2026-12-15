/** Acquire a declared original archive once. Producers retain their existing
 * source checks and build leases; download failures never become receipts. */
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { runCommand } from "../../../platform/process.mjs";
import { downloadEnvironment } from "../../../platform/download-environment.mjs";
import { runClusterCommand } from "../../publication/delivery/cluster-network.mjs";

async function fileDigest(file) {
  const hash = createHash("sha256");
  try {
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    return hash.digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function acquireOriginalSource(
  root,
  { name, url, downloadUrl = url, sha256, transport },
  { signal, environment = process.env } = {},
) {
  const directory = path.join(root, ".cache/native-sources"),
    target = path.join(directory, name);
  await mkdir(directory, { recursive: true });
  const release = await acquireCommandInputLock(target + ".download.lock", { signal });
  let staging;
  try {
    if ((await fileDigest(target)) === sha256) return target;
    staging = target + ".download-" + randomUUID();
    const args =
      transport === "host-network"
        ? [path.join(root, "srcs/ops/network_relay.py"), downloadUrl, staging]
        : [
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--retry",
            "3",
            "--connect-timeout",
            "15",
            "--speed-limit",
            "1024",
            "--speed-time",
            "60",
            "--output",
            staging,
            downloadUrl,
          ];
    const env = await downloadEnvironment(environment);
    const options = { cwd: root, signal, forwardSignals: true };
    if (transport === "host-network") await runCommand("python3", args, env, options);
    else await runClusterCommand([downloadUrl], "curl", args, env, options);
    if ((await fileDigest(staging)) !== sha256) throw Error("original source archive differs: " + name);
    await rename(staging, target);
    staging = null;
    return target;
  } finally {
    if (staging) await rm(staging, { force: true });
    await release();
  }
}
