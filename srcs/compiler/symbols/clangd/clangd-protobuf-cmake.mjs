/** Bind CMake's own protobuf generation to the same reviewed protoc as direct generation. */
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { digest, canonical } from "../../storage/content-identity.mjs";
const run = promisify(execFile);
const keys = new Set(["PROTOBUF_PROTOC_EXECUTABLE", "Protobuf_PROTOC_EXECUTABLE"]);
export function clangdCmakeProtobufArgs(config, suppliedArgs = []) {
  const generates =
    config.generateTarget ||
    config.cmakeSubprojects?.some((item) => item.generateTargets?.length) ||
    config.generatedProtos?.length;
  if (!generates) return [];
  if (!/^libprotoc \d+\.\d+\.\d+$/u.test(config.protocVersion ?? ""))
    throw Error("CMake protobuf generation requires an exact protocVersion");
  const command = config.protocCommand ?? "/usr/local/bin/protoc";
  if (typeof command !== "string" || !path.isAbsolute(command) || /[\x00-\x1f;]/u.test(command))
    throw Error("CMake protobuf generator must be an absolute executable path");
  for (const arg of suppliedArgs) {
    const match = /^-D([^:=]+)(?::[^=]+)?=(.*)$/u.exec(arg);
    if (match && keys.has(match[1]) && match[2] !== command)
      throw Error("CMake protobuf generator conflicts with the locked direct generator");
  }
  return [...keys].map((key) => `-D${key}:FILEPATH=${command}`);
}
export async function authenticateClangdProtobufGenerator(config) {
  if (!clangdCmakeProtobufArgs(config).length) return null;
  const command = config.protocCommand ?? "/usr/local/bin/protoc",
    file = await realpath(command);
  const sha256 = digest(await readFile(file));
  if (
    config.protocSha256 !== undefined &&
    (!/^[a-f0-9]{64}$/u.test(config.protocSha256) || config.protocSha256 !== sha256)
  )
    throw Error("locked CMake protobuf executable digest mismatch");
  const version = (await run(command, ["--version"], { timeout: 10000 })).stdout.trim();
  if (version !== config.protocVersion) throw Error("locked CMake protobuf executable version mismatch");
  const identity = { command, file, sha256, version };
  return {
    identity,
    async verify() {
      if ((await realpath(command)) !== file || digest(await readFile(file)) !== sha256)
        throw Error("CMake protobuf generator changed during configuration/generation");
    },
  };
}
/** Both modern and legacy FindProtobuf aliases are explicitly set before generation. */
export async function verifyClangdCmakeProtobufBinding(build, identity) {
  if (!identity) return;
  const cache = await readFile(path.join(build, "CMakeCache.txt"), "utf8");
  const found = new Map();
  for (const line of cache.split(/\r?\n/u)) {
    const match = /^([^:#]+):[^=]+=(.*)$/u.exec(line);
    if (match && keys.has(match[1])) found.set(match[1], match[2]);
  }
  if (
    canonical([...found.keys()].sort()) !== canonical([...keys].sort()) ||
    [...found.values()].some((command) => command !== identity.command)
  )
    throw Error("CMake did not retain both locked protobuf generator aliases");
}
