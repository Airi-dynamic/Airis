/** Repository browsing delivers frozen text, independently of semantic collection. */
import path from "node:path";
import { lstat } from "node:fs/promises";
import { CompilerSession, digest } from "../../storage/store.mjs";
import { navigationLookupGraph } from "../../navigation/navigation-lookup-graph.mjs";
import { captureNavigationInput } from "../../navigation/inputs/navigation-input-capture.mjs";
import { packNavigationCapture } from "../../symbols/symbols-graph.mjs";
import { sourceLanguage, CODE_DISPLAY_KEY } from "../../renderer/code/code-display.mjs";
import { classifySource, repositoryPath, git, parseTree } from "../../symbols/symbols-projects.mjs";
import { captureLocalSnapshot, gitBlobs } from "../../symbols/symbols-snapshot.mjs";
import { isTestSource } from "../../symbols/symbols-scope.mjs";
import { ioConcurrency, mapPool } from "../../../scripts/config/hardware.mjs";

export function repositoryBrowserFiles(snapshot) {
  return Object.entries(snapshot.files)
    .filter(([name, metadata]) => {
      if (metadata.role === "dependency" || metadata.mode === "120000" || isTestSource(name, metadata))
        return false;
      if (
        name
          .split("/")
          .some((part) =>
            /^(?:\.git|\.cache|\.venv|venv|node_modules|__pycache__|build|build-.*|cmake-build-.*|dist|out|target|CMakeFiles|coverage|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.gradle)$/iu.test(
              part,
            ),
          )
      )
        return false;
      if (
        /(?:\.min\.(?:js|css)|\.map|\.lock|\.sum|\.log)$/iu.test(name) ||
        /^(?:test|tests|spec)\.[^.]+$/iu.test(path.posix.basename(name))
      )
        return false;
      const classification = classifySource(name);
      return (
        !!classification.language ||
        /\.(?:md|txt|rst|json|ya?ml|toml|xml|properties|ini|conf|cfg|mod|work|patch|diff)$/iu.test(name) ||
        /^(?:LICENSE|COPYING|NOTICE|AUTHORS|README|CHANGELOG)(?:\..*)?$/iu.test(path.posix.basename(name)) ||
        /^\.(?:gitignore|gitattributes|gitmodules|editorconfig|clang-format|dockerignore)$/u.test(
          path.posix.basename(name),
        )
      );
    })
    .map(([name]) => name)
    .sort();
}

/** Semantic delivery can retain its query graph after retiring the collection
 * snapshot. Recreate only browseable project text from the exact locked Git
 * objects in that case, without dependencies or language-server collection. */
async function browserSnapshot(cache, graph, index, { root, project } = {}) {
  const encoded = await graph.store.get(index.value.snapshot);
  if (encoded) return { snapshot: JSON.parse(encoded), hash: index.value.snapshot };
  if (!root || !project) throw Error(`${index.value.project}: frozen repository snapshot is missing`);
  if (project.kind === "local") {
    const snapshot = await captureLocalSnapshot({ root, cache, id: index.value.project, project });
    return { snapshot, hash: snapshot.digest };
  }
  const repository = await repositoryPath(root, project.root);
  const entries = parseTree(
    await git(repository, ["ls-tree", "-r", "-z", "--full-tree", project.revision]),
  ).filter((entry) => entry.type === "blob" && entry.mode !== "120000");
  const selected = new Set(
    repositoryBrowserFiles({
      files: Object.fromEntries(entries.map((entry) => [entry.path, { role: "project" }])),
    }),
  );
  const snapshot = { files: Object.create(null) };
  for await (const { entry, bytes } of gitBlobs(
    repository,
    entries.filter((entry) => selected.has(entry.path)),
  ))
    snapshot.files[entry.path] = {
      hash: await graph.store.put(bytes),
      bytes: bytes.length,
      mode: entry.mode,
      role: "project",
    };
  return { snapshot, hash: await graph.store.put(JSON.stringify(snapshot)) };
}

export async function captureRepositoryBrowser(cache, index, source) {
  const full = source?.full ?? true;
  const graph = navigationLookupGraph(cache);
  const session = new CompilerSession(cache);
  const result = await session.node(
    "repository-browser",
    2,
    {},
    [index.ref, CODE_DISPLAY_KEY],
    async () => {
      const { snapshot, hash: snapshotHash } = await browserSnapshot(cache, graph, index, source);
      const files = repositoryBrowserFiles(snapshot);
      const semanticFiles = [],
        additions = Object.create(null),
        missing = new Map();
      const addSource = (name, metadata, bytes) => {
        if (!bytes || digest(bytes) !== metadata.hash || bytes.length !== metadata.bytes)
          throw Error(`${index.value.project}: corrupt frozen repository source: ${name}`);
        // Binary assets and non-UTF-8 legacy data have no text-reader surface.
        const text = bytes.toString("utf8");
        if (!Buffer.from(text).equals(bytes)) return;
        additions[name] = {
          text,
          hash: metadata.hash,
          // Supplemental prose and data need exact source positions and text.
          // Avoid running full-file tokenization over large prose or data blobs.
          ...(classifySource(name).kind === "data" ? { language: "text" } : {}),
          semanticScope: { status: "source-only", ranges: [], reason: "repository-browser" },
        };
      };
      await mapPool(files, ioConcurrency(), async (name) => {
        if (await graph.lookup(index.value.files, name)) {
          semanticFiles.push(name);
          return;
        }
        const metadata = snapshot.files[name],
          bytes = await graph.store.get(metadata.hash);
        if (!bytes) {
          const absent = await lstat(graph.store.file(metadata.hash)).then(
            () => false,
            (error) => {
              if (error.code === "ENOENT") return true;
              throw error;
            },
          );
          if (!absent) addSource(name, metadata, bytes);
          missing.set(name, metadata);
        } else addSource(name, metadata, bytes);
      });
      // A retained snapshot can outlive raw blobs not used by its semantic index.
      // Recover those bytes only from the locked Git revision and authenticate
      // them against the retained snapshot; local working files are not a fallback.
      if (missing.size) {
        if (!source?.root || !source.project || source.project.kind === "local")
          throw Error(
            `${index.value.project}: frozen repository source is missing: ${missing.keys().next().value}`,
          );
        if (
          (snapshot.project && snapshot.project !== index.value.project) ||
          (snapshot.revision && snapshot.revision !== source.project.revision)
        )
          throw Error(
            `${index.value.project}: locked Git revision does not match frozen repository snapshot`,
          );
        const repository = await repositoryPath(source.root, source.project.root);
        const entries = parseTree(
          await git(repository, ["ls-tree", "-r", "-z", "--full-tree", source.project.revision]),
        ).filter(
          (entry) =>
            missing.has(entry.path) &&
            entry.type === "blob" &&
            entry.mode !== "120000" &&
            entry.mode === missing.get(entry.path).mode,
        );
        if (entries.length !== missing.size)
          throw Error(`${index.value.project}: locked Git tree does not match frozen repository sources`);
        for await (const { entry, bytes } of gitBlobs(repository, entries)) {
          addSource(entry.path, missing.get(entry.path), bytes);
          await graph.store.put(bytes);
        }
      }
      const names = Object.keys(additions).sort();
      let ref = index.ref;
      if (names.length) {
        const coverage = {};
        for (const name of names) {
          const language = additions[name].language ?? sourceLanguage(name);
          coverage[language] ??= {
            status: "source-only",
            files: 0,
            actions: { definition: "not-applicable", references: "not-applicable" },
          };
          coverage[language].files++;
        }
        // Capture by file and page so even a large repository has no single
        // JSON string containing all supplementary source text.
        const capture = await captureNavigationInput(graph.store.root, {
          files: additions,
          occurrences: [],
          symbols: [],
        });
        ref = await packNavigationCapture(graph, {
          project: index.value.project,
          request: index.value.request,
          snapshot: snapshotHash,
          inventory: index.value.inventory,
          capture,
          coverage,
          providers: {},
        });
      }
      return { ref, files: [...semanticFiles, ...names].sort(), semanticFiles: semanticFiles.sort() };
    },
    {
      verify: (value) => !!value?.ref && Array.isArray(value.files) && Array.isArray(value.semanticFiles),
      // Ordinary delivery authenticates its root here and descendants in
      // the new record producer; explicit full verification still walks them.
      restore: async (value) => {
        try {
          if (full) await graph.closure(value.ref);
          else await graph.read(value.ref);
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  return { ...result.value, value: await graph.read(result.value.ref) };
}
