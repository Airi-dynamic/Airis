/** Frozen Go sourceInputs own exact module archives independently of the host
 * gopls executable. Recover only missing roots consumed by this provider. */
import path from "node:path";
import { homedir } from "node:os";
import { realpath, mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { runCommand } from "../../../platform/process.mjs";
import { prepareGoSdkInstallation } from "./index-go-sdk-installation.mjs";
import { downloadEnvironment } from "../../../platform/download-environment.mjs";

const unescape = (value) => value.replace(/!([a-z])/gu, (_, letter) => letter.toUpperCase());
const escape = (value) => value.replace(/[A-Z]/gu, (letter) => "!" + letter.toLowerCase());
export async function prepareGoModuleSources(
  root,
  manifest,
  reference,
  roots,
  rewrite,
  { signal, moduleLock, diagnosticModules = [], moduleCache } = {},
) {
  const sources = new Map();
  for (const source of manifest.sources) {
    const url = new URL(source.url);
    const proxy = /^\/(.+)\/@v\/(.+)\.zip$/u.exec(url.pathname);
    const name = proxy ? unescape(proxy[1]) : url.host + url.pathname;
    const version = proxy ? unescape(proxy[2]) : url.searchParams.get("go-module-version");
    if (version && source.moduleSum) sources.set(name + "@" + version, source.moduleSum);
  }
  const base = path.join(homedir(), ".local/share/docs-symbol-tools/runtime-cache/go-modules");
  const modules = [];
  const missing = new Set();
  const sums = new Map();
  if (moduleLock) {
    const bytes = await readFile(path.join(root, moduleLock.path));
    if (digest(bytes) !== moduleLock.sha256) throw Error("declared Go source lock changed");
    for (const line of JSON.parse(bytes).goSum.split("\n")) {
      const [module, version, sum] = line.trim().split(/\s+/u);
      if (sum) sums.set(module + "@" + version, sum);
    }
  }
  for (const row of roots) {
    const match = /^(.*\/(?:go-modules\/[^/]+\/[^/]+|pkg\/mod))\/(.+)@([^/]+)$/u.exec(row.root);
    if (!match) continue;
    const module = unescape(match[2]),
      version = unescape(match[3]);
    const cached = path.join(match[1], "cache/download", escape(module), "@v", escape(version));
    if (
      !(
        await Promise.all(
          [row.root, ...[".mod", ".info", ".ziphash"].map((suffix) => cached + suffix)].map((file) =>
            realpath(rewrite(file)).catch((error) => {
              if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
              throw error;
            }),
          ),
        )
      ).every(Boolean)
    )
      missing.add(match[1]);
    const sum = sources.get(module + "@" + version);
    if (!sum) throw Error("frozen Go module has no declared source checksum: " + module + "@" + version);
    modules.push({
      root: row.root,
      module,
      version,
      sum,
      cache: match[1],
      goModSum: sums.get(module + "@" + version + "/go.mod"),
      target: path.join(base, escape(module) + "@" + escape(version)),
    });
  }
  if (!Array.isArray(diagnosticModules)) throw Error("invalid Go diagnostic module declaration");
  if (!missing.size && !diagnosticModules.length) return [];
  const diagnostics = diagnosticModules.map((id) => {
    const match = typeof id === "string" && /^([A-Za-z0-9._~/-]+)@(v[A-Za-z0-9.+-]+)$/u.exec(id);
    const sum = sums.get(id),
      goModSum = sums.get(id + "/go.mod");
    if (
      !match ||
      match[1].split("/").some((part) => !part || part === "." || part === "..") ||
      !/^h1:[A-Za-z0-9+/]{43}=$/u.test(sum ?? "") ||
      !/^h1:[A-Za-z0-9+/]{43}=$/u.test(goModSum ?? "") ||
      !path.isAbsolute(moduleCache ?? "")
    )
      throw Error("Go diagnostic dependency requires a frozen module and go.mod checksum: " + id);
    // gopls runs its module diagnostics against this provider's actual offline cache.
    const cache = missing.has(moduleCache) ? base : rewrite(moduleCache);
    return {
      module: match[1],
      version: match[2],
      sum,
      goModSum,
      cache,
      target: path.join(cache, escape(id)),
    };
  });
  const selected = modules.filter((row) => missing.has(row.cache));
  const sdk = await prepareGoSdkInstallation(root, { signal });
  await mkdir(base, { recursive: true });
  const release = await acquireCommandInputLock(path.join(base, "restore.lock"), { signal });
  let temporary;
  try {
    temporary = await mkdtemp(path.join(base, "request-"));
    const request = path.join(temporary, "request.json");
    await writeFile(
      request,
      JSON.stringify({
        manifest: path.join(root, reference.path),
        modules: selected,
        diagnostics,
        go: sdk.command,
        cache: base,
      }),
    );
    await runCommand(
      "python3",
      [path.join(root, "srcs/ops/restore_go_module_sources.py"), request],
      await downloadEnvironment(),
      { cwd: root, signal, forwardSignals: true },
    );
    return [
      ...selected.map((row) => ({ from: row.root, to: row.target })),
      ...[...missing].map((from) => ({ from, to: base })),
    ];
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
    await release();
  }
}
