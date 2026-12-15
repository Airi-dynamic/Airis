import { browserBundle } from "./browser-bundle.mjs";
import { gzipSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { buildDiagramRuntime } from "./diagram-runtime-bundle.mjs";
import { projectConfig, projectRootPath } from "../../project-config.mjs";
import { atomicWrite, digest, keyOf, ContentStore } from "../../../compiler/storage/store.mjs";
import { clientInputGraph, clientGraphKey, clientInputDigest } from "./client-input-graph.mjs";
import { buildInfoMdHtml } from "../../../src/info-md/build-web.mjs";
import { wrapPayload } from "../payload-script.mjs";
import { readerCompanions } from "./reader-companions.mjs";

const siteDir = fileURLToPath(new URL("../../../", import.meta.url));
const artifactCfg = projectConfig.site.clientArtifacts;
const clientArtifactDirEnv = projectConfig.build.env.clientArtifactDir;
const defaultClientArtifactDir = path.join(projectRootPath, artifactCfg.dir);
import { resolvePublicConfig } from "../../config/public-config.mjs";
const clientDefines = {
  __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)),
  __AIRI_DOC_INDEX_FILE__: JSON.stringify(projectConfig.site.indexFile),
  __AIRI_DOC_THEME_STORAGE_KEY__: JSON.stringify(projectConfig.site.themeStorageKey),
};
const companionTargets = Object.keys(readerCompanions);
// Concrete roots for virtual modules and non-import reads are part of the
// dependency contract. No compiler benchmark or unrelated portal toy enters
// the reader app key merely because it lives in the same directory.
const explorerNotices = ["NOTICE.md", "seti-LICENSE.txt", "vscode-LICENSE.txt", "codicons-LICENSE.txt"].map(
  (name) => "../licenses/vscode-seti/" + name,
);
const roots = {
  searchWorkerJS: ["src/client/search/request/worker.ts", "scripts/page/payload-script.mjs"],
  mapRuntimeJS: ["src/client/minimap/minimap-runtime-entry.ts", "scripts/page/payload-script.mjs"],
  wordInspectionJS: ["src/client/reticle/word-inspection.worker.ts", "scripts/page/payload-script.mjs"],
  appJS: ["src/client/app.ts", ...explorerNotices],
  portalJS: ["src/client/portal/portal.ts"],
  portalToyJS: ["src/client/portal/toys/portal-toy-entry.ts"],
  portalInfoJS: [
    "src/info-md/build-web.mjs",
    "src/info-md/web/main.ts",
    "src/info-md/web/index.template.html",
    "src/shared/terminal/terminal-theme-notices.json",
  ],
  portalWargamesJS: ["src/client/wargames/worker.ts"],
  diagramJS: [
    "scripts/page/browser/diagram-runtime-bundle.mjs",
    "src/client/diagram/diagram.ts",
    "src/client/diagram/diagram-worker.ts",
  ],
};

export function clientArtifactInputRoots(targets, { prerequisites = true } = {}) {
  const kinds = new Set(targets);
  if (prerequisites && kinds.has("appJS")) for (const name of companionTargets) kinds.add(name);
  return [
    ...new Set(
      [...kinds].flatMap((kind) => {
        if (!Object.hasOwn(roots, kind)) throw Error(`unknown client target: ${kind}`);
        return [
          ...roots[kind],
          "scripts/page/browser/browser-bundle.mjs",
          "scripts/page/browser/client-input-graph.mjs",
          "scripts/page/browser/reader-companions.mjs",
          "scripts/config/public-config.mjs",
          "package-lock.json",
          "tsconfig.json",
        ];
      }),
    ),
  ].map((file) => path.join(siteDir, file));
}
async function inputsFor(kind, minify, dependencies, { snapshot, fresh = false } = {}) {
  // appJS consumes optional runtime result digests, not their transitive source
  // bytes. Equal runtime output stops propagation into the app bundle.
  const entries = clientArtifactInputRoots([kind], { prerequisites: false });
  const inputs = snapshot
    ? await snapshot.dependencies.closure(entries, { client: true, cached: !fresh })
    : await clientInputGraph(entries);
  // Hash this module itself without traversing its other target producers.
  inputs.set(
    fileURLToPath(import.meta.url),
    snapshot
      ? { hash: await snapshot.hash(fileURLToPath(import.meta.url)) }
      : await readFile(fileURLToPath(import.meta.url)),
  );
  return {
    inputs,
    key: clientGraphKey(siteDir, new Map([...inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), {
      kind,
      minify,
      defines: clientDefines,
      runtime: process.version,
      dependencies,
    }),
  };
}

async function buildTarget(kind, { minify = true } = {}, companions = {}) {
  if (kind === "diagramJS") return buildDiagramRuntime({ minify });
  if (Object.hasOwn(readerCompanions, kind)) {
    const source = (
      await browserBundle({
        entryPoints: [path.join(siteDir, roots[kind][0])],
        bundle: true,
        minify,
        format: "iife",
        target: "es2022",
        write: false,
        charset: "utf8",
        define: clientDefines,
      })
    ).javascript;
    return wrapPayload(gzipSync(Buffer.from(source), { level: 6 })).toString("utf8");
  }
  if (kind === "appJS")
    return (
      await browserBundle(
        {
          entryPoints: [path.join(siteDir, "src/client/app.ts")],
          bundle: true,
          minify,
          format: "iife",
          target: "es2019",
          define: {
            ...clientDefines,
            ...Object.fromEntries(
              companionTargets.map((name) => [
                readerCompanions[name].define,
                JSON.stringify(digest(companions[name]) + ".js"),
              ]),
            ),
          },
          write: false,
          charset: "utf8",
        },
        explorerNotices.map((file) => path.join(siteDir, file)),
      )
    ).javascript;
  if (kind === "portalJS")
    return (
      await browserBundle({
        entryPoints: [path.join(siteDir, "src/client/portal/portal.ts")],
        define: clientDefines,
        bundle: true,
        minify,
        format: "iife",
        target: "es2019",
        write: false,
        charset: "utf8",
      })
    ).javascript;
  if (kind === "portalToyJS")
    return (
      await browserBundle({
        entryPoints: [path.join(siteDir, "src/client/portal/toys/portal-toy-entry.ts")],
        define: clientDefines,
        bundle: true,
        minify,
        format: "iife",
        target: "es2019",
        write: false,
        charset: "utf8",
      })
    ).javascript;
  if (kind === "portalInfoJS" || kind === "portalWargamesJS") {
    const source =
      kind === "portalInfoJS"
        ? await buildInfoMdHtml()
        : (
            await browserBundle({
              entryPoints: [path.join(siteDir, "src/client/wargames/worker.ts")],
              bundle: true,
              write: false,
              format: "iife",
              target: "es2020",
              minify: true,
            })
          ).javascript;
    const name = kind === "portalInfoJS" ? "info" : "wargames";
    const packed = gzipSync(Buffer.from(source), { level: 6, mtime: 0 }).toString("base64");
    return `window.__airiPortalOptional??=Object.create(null);window.__airiPortalOptional.${name}={abi:1,source:${JSON.stringify(packed)}};`;
  }
  throw Error(`unknown client target: ${kind}`);
}

export async function writeClientArtifacts(artifactDir = defaultClientArtifactDir, options = {}) {
  // portal 拆成四个目标后默认清单也得跟着拆：漏掉一个，默认调用就会少产一份
  // portal 运行时产物而不报错（build.mjs 显式传全量，正是为了不依赖这里的默认值）。
  const targets = [
    ...new Set(
      options.targets ?? [
        "appJS",
        ...companionTargets,
        "portalJS",
        "portalToyJS",
        "portalInfoJS",
        "portalWargamesJS",
        "diagramJS",
      ],
    ),
  ];
  for (const target of targets)
    if (!Object.hasOwn(roots, target)) throw Error(`unknown client target: ${target}`);
  const local = new Map();
  const get = (kind) => {
    if (!local.has(kind))
      local.set(
        kind,
        (async () => {
          const companions =
            kind === "appJS"
              ? Object.fromEntries(
                  await Promise.all(companionTargets.map(async (name) => [name, await get(name)])),
                )
              : {};
          const { key, inputs } = await inputsFor(
            kind,
            options.minify !== false,
            Object.values(companions).map(digest),
            { snapshot: options.snapshot },
          );
          const taskKey = keyOf(path.resolve(artifactDir), kind, key, Boolean(options.force));
          if (artifactTasks.has(taskKey)) return artifactTasks.get(taskKey);
          const task = cachedTarget(artifactDir, kind, key, inputs, options, companions).finally(() =>
            artifactTasks.delete(taskKey),
          );
          artifactTasks.set(taskKey, task);
          return task;
        })(),
      );
    return local.get(kind);
  };
  return Object.fromEntries(await Promise.all(targets.map(async (kind) => [kind, await get(kind)])));
}
const artifactTasks = new Map();
const artifactFiles = {
  appJS: artifactCfg.app,
  portalJS: artifactCfg.portal,
  portalToyJS: "portal-toy.iife.js",
  portalInfoJS: "portal-info.iife.js",
  portalWargamesJS: "portal-wargames.iife.js",
  diagramJS: artifactCfg.diagram,
  searchWorkerJS: "search-worker.iife.js",
  mapRuntimeJS: "minimap-runtime.iife.js",
  wordInspectionJS: "word-inspection.iife.js",
};
async function cachedTarget(directory, kind, key, inputs, options, companions) {
  const store = new ContentStore(path.join(directory, "objects"));
  const receipt = path.join(directory, "records", kind + ".json");
  let value;
  try {
    if (!options.force) {
      const record = JSON.parse(await readFile(receipt, "utf8"));
      if (record.version === 2 && record.key === key) {
        const bytes = await store.get(record.digest);
        if (bytes) value = bytes.toString("utf8");
      }
    }
  } catch (error) {
    if (error.code && error.code !== "ENOENT") throw error;
  }
  const reused = value !== undefined;
  if (!reused) {
    value = await buildTarget(kind, options, companions);
    const after = await inputsFor(kind, options.minify !== false, Object.values(companions).map(digest), {
      snapshot: options.snapshot,
      fresh: true,
    });
    if (after.key !== key) throw Error(`client inputs changed while building ${kind}`);
    const result = await store.put(value);
    await atomicWrite(
      receipt,
      JSON.stringify({
        version: 2,
        key,
        digest: result,
        inputs: [...inputs].map(([file, bytes]) => [path.relative(siteDir, file), clientInputDigest(bytes)]),
      }),
    );
  }
  // Legacy CLI adapters still read these fixed names. They are projections of
  // verified immutable objects, not cache authority; a damaged copy is repaired.
  const output = path.join(directory, artifactFiles[kind]);
  let existing;
  try {
    existing = await readFile(output, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing !== value) await atomicWrite(output, value);
  if (options.counters) {
    const name = reused ? "reused" : "built";
    options.counters[name] ??= [];
    options.counters[name].push(kind);
  }
  return value;
}

export async function loadClientArtifacts(artifactDir = process.env[clientArtifactDirEnv], options = {}) {
  return writeClientArtifacts(artifactDir ?? defaultClientArtifactDir, options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifacts = await writeClientArtifacts(process.env[clientArtifactDirEnv]);
  console.log(
    `[client-assets] app ${(Buffer.byteLength(artifacts.appJS) / 1024).toFixed(1)} KB; ` +
      `portal ${(Buffer.byteLength(artifacts.portalJS) / 1024).toFixed(1)} KB; ` +
      `diagram ${(Buffer.byteLength(artifacts.diagramJS) / 1024).toFixed(1)} KB`,
  );
}
