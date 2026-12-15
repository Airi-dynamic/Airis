/** Optional compiler kernel, prepared before input freezing; no downloads. */
import { mkdir, rename, rm, access } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { nativeStatSource, nativeStatBindingFile } from "../compiler/execution/native/native-stat.mjs";
if (!["linux", "darwin"].includes(process.platform))
  throw Error("native stat supports Linux and macOS; use the portable compiler on this platform");
const candidates = [
  process.env.AIRI_NODE_INCLUDE,
  path.resolve(path.dirname(process.execPath), "../include/node"),
  "/usr/include/node",
].filter(Boolean);
let include;
for (const candidate of candidates)
  try {
    await access(path.join(candidate, "node_api.h"));
    include = candidate;
    break;
  } catch {}
if (!include) throw Error("Node-API headers not found; set AIRI_NODE_INCLUDE or keep the portable compiler");
const output = nativeStatBindingFile(),
  temporary = output + "." + randomUUID() + ".tmp";
await mkdir(path.dirname(output), { recursive: true });
try {
  const args = [
    "-std=c++17",
    "-O3",
    "-DNAPI_VERSION=8",
    ...(process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared", "-fPIC"]),
    "-I" + include,
    nativeStatSource,
    "-o",
    temporary,
  ];
  const child = spawn(process.env.CXX || "c++", args, { stdio: "inherit" });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (code !== 0) throw Error("native stat compiler exited " + code);
  await rename(temporary, output);
  console.log(output);
} finally {
  await rm(temporary, { force: true });
}
