import { documentDirectory } from "../../../scripts/project-location.mjs";
import { currentObservation } from "../../../platform/task-progress.mjs";
import { loadSourceSafety, sourceSafetyView } from "../verification/source-safety.mjs";
/** Provenance reads use exact Git objects or locked, content-addressed local snapshots. */
import path from "node:path";
import { readFile, realpath, stat, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { captureLocalSnapshot } from "../../symbols/symbols-local-snapshot.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { SourceGitReader } from "../inputs/source-git-reader.mjs";
import { promisify } from "node:util";
import { digest } from "../../storage/content-identity.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { resolveSymbolSource } from "../bindings/source-bindings.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { fatalPreparationFailure } from "../../authoring/comments/gate-policy.mjs";
import { exactAuthoredAudit } from "../../authoring/document-quality.mjs";
import {
  sourceCompilationDigest,
  sourceCompilationDigests,
} from "../bindings/source-compilation-identity.mjs";
import {
  parseSourceMetadata,
  resolveSourceMetadata,
  sourceMetadataPath,
  verifySourceMetadata,
  assertSourceLockLayout,
} from "./source-metadata.mjs";
const exec = promisify(execFile);
const git = async (directory, ...args) =>
  (await exec("git", ["-C", directory, ...args], { maxBuffer: 64 * 2 ** 20 })).stdout;

/** Adding a reviewed per-header parse context or changing only its worker
 * count does not change the frozen project, compile variant, file bytes or
 * excerpt meaning. Keep exact previous digests so existing source mappings
 * can migrate without invalidating every document. Broader build changes are
 * deliberately absent and still require explicit review. */
const sourceConfigurationDigestCache = new WeakMap();
export function compatibleSourceConfigurationDigests(configuration) {
  if (!configuration || typeof configuration !== "object") return new Set();
  const serialized = JSON.stringify(configuration);
  const cached = sourceConfigurationDigestCache.get(configuration);
  if (cached?.serialized === serialized) return new Set(cached.digests);
  const result = new Set();
  // One-time migration from the exact full configuration; arbitrary old
  // collector hashes are not guessed. New evidence uses the stable projection.
  const accept = (value) => {
    for (const hash of sourceCompilationDigests(value)) result.add(hash);
  };
  accept(configuration);
  const remember = () => {
    sourceConfigurationDigestCache.set(configuration, { serialized, digests: result });
    return new Set(result);
  };
  // Python sourceErrors classifies an exact missing import in the index; it
  // does not alter source text or compilation. The semantic provider separately
  // verifies the target hash and absence. Re-read excerpt proof before rebinding
  // an earlier empty declaration, without treating it as semantic success.
  if (configuration.providers?.some((p) => p.backend === "python" && p.sourceErrors?.length)) {
    const prior = {
      ...configuration,
      providers: configuration.providers.map((provider) =>
        provider.backend === "python" ? { ...provider, sourceErrors: [] } : provider,
      ),
    };
    accept(prior);
  }
  // A newly delivered frozen source file does not change compiler inputs.
  // Each existing mapping still re-reads its exact revision and fragments.
  // Do not normalize actual flags, dependency identities or source bytes.
  for (let index = 0; index < (configuration?.sourceFiles?.length ?? 0); index++) {
    const prior = { ...configuration, sourceFiles: configuration.sourceFiles.slice() };
    prior.sourceFiles.splice(index, 1);
    accept(prior);
  }
  const clangd = configuration?.clangd;
  if (!clangd || typeof clangd !== "object" || Array.isArray(clangd)) return remember();
  if (Object.hasOwn(clangd, "indexJobs")) {
    const prior = { ...configuration, clangd: { ...clangd } };
    delete prior.clangd.indexJobs;
    accept(prior);
  }
  for (let index = 0; index < (clangd.headerContexts?.length ?? 0); index++) {
    const prior = { ...configuration, clangd: { ...clangd, headerContexts: clangd.headerContexts.slice() } };
    prior.clangd.headerContexts.splice(index, 1);
    accept(prior);
  }
  return remember();
}

async function sourceGitTree(session, directory, revision) {
  const key = directory + ":" + revision;
  if (!session.trees.has(key))
    session.trees.set(
      key,
      git(directory, "ls-tree", "-r", "-z", revision)
        .then(
          (text) =>
            new Map(
              text
                .split("\0")
                .filter(Boolean)
                .map((line) => {
                  const tab = line.indexOf("\t");
                  return [line.slice(tab + 1), line.slice(0, tab)];
                }),
            ),
        )
        .catch((error) => {
          session.trees.delete(key);
          throw error;
        }),
    );
  return session.trees.get(key);
}

/** Resolve a path within the same frozen Git trees used for excerpt reads. */
export async function frozenGitFile(root, session, project, source) {
  const gitRoot = (await frozenCommandOrigin(root)) ?? (await realpath(root));
  let directory = path.resolve(gitRoot, project.root),
    revision = project.revision,
    file = source;
  if (!directory.startsWith(gitRoot + path.sep)) throw Error("source project escapes workspace");
  while (true) {
    const parts = file.split("/"),
      tree = await sourceGitTree(session, directory, revision);
    let nested = false;
    for (let n = 1; n < parts.length; n++) {
      const prefix = parts.slice(0, n).join("/");
      const match = /^160000 commit ([a-f0-9]+)$/u.exec(tree.get(prefix) ?? "");
      if (!match) continue;
      directory = path.join(directory, prefix);
      revision = match[1];
      file = parts.slice(n).join("/");
      nested = true;
      break;
    }
    if (!nested) break;
  }
  const resolved = await realpath(directory);
  if (!resolved.startsWith(gitRoot + path.sep)) throw Error("source repository symlink escapes workspace");
  return { directory: resolved, revision, file };
}

async function sourceRepositoryEpoch(session, directory, revision) {
  session.repositoryEpochs ??= new Map();
  if (!session.repositoryEpochs.has(directory))
    session.repositoryEpochs.set(
      directory,
      (async () => {
        const stamps = [];
        const stamp = async (file) => {
          const s = await stat(file).catch(() => null);
          stamps.push([file, s ? [s.size, s.mtimeMs, s.ctimeMs] : null]);
        };
        await stamp(directory);
        await stamp(path.join(directory, ".git"));
        try {
          const common = path.resolve(
            directory,
            (await git(directory, "rev-parse", "--git-common-dir")).trim(),
          );
          const objects = path.join(common, "objects");
          await stamp(objects);
          for (const name of (await readdir(objects)).sort()) {
            const child = path.join(objects, name);
            await stamp(child);
            if (name === "pack" || name === "info")
              for (const leaf of (await readdir(child)).sort()) await stamp(path.join(child, leaf));
          }
        } catch (error) {
          stamps.push([path.join(directory, ".git-unavailable"), error.code ?? error.message.split("\n")[0]]);
        }
        return stamps;
      })(),
    );
  session.repositoryClosures ??= new Map();
  const key = directory + ":" + revision;
  if (!session.repositoryClosures.has(key))
    session.repositoryClosures.set(
      key,
      (async () => {
        const stamps = [...(await session.repositoryEpochs.get(directory))];
        try {
          for (const [relative, entry] of await sourceGitTree(session, directory, revision)) {
            const gitlink = /^160000 commit ([a-f0-9]+)$/u.exec(entry);
            if (gitlink)
              stamps.push(
                ...(await sourceRepositoryEpoch(session, path.join(directory, relative), gitlink[1])),
              );
          }
        } catch (error) {
          stamps.push([
            path.join(directory, ".git-tree-unavailable"),
            error.code ?? error.message.split("\n")[0],
          ]);
        }
        return stamps;
      })(),
    );
  return session.repositoryClosures.get(key);
}

export async function sourceProjectEpoch(root, session, id) {
  session.epochs ??= new Map();
  if (!session.epochs.has(id))
    session.epochs.set(
      id,
      (async () => {
        const project = session.lock.projects[id];
        if (!project) return "missing-project";
        let stamps;
        if (project.kind === "local") {
          const directory = path.resolve(root, project.root),
            s = await stat(directory).catch(() => null);
          stamps = [[directory, s ? [s.size, s.mtimeMs, s.ctimeMs] : null]];
        } else {
          // Follow the same exact-revision Gitlinks as frozenSourceReader.
          // Restoring a child checkout changes evidence independently of its
          // parent's Git objects or the semantic index.
          const gitRoot = (await frozenCommandOrigin(root)) ?? (await realpath(root));
          const directory = path.resolve(gitRoot, project.root);
          stamps = [...(await sourceRepositoryEpoch(session, directory, project.revision))];
          session.projectRepositoryEpochs ??= new Map();
          session.projectRepositoryEpochs.set(id, { directory, stamps: [...stamps] });
        }
        return digest(JSON.stringify(stamps));
      })(),
    );
  return session.epochs.get(id);
}

export async function createSourceSession(root, { lockText } = {}) {
  const text = lockText ?? (await readFile(path.join(root, "symbols.lock.json"), "utf8"));
  const readers = new Map();
  return {
    root: path.resolve(root),
    lock: JSON.parse(text),
    lockDigest: digest(text),
    files: new Map(),
    failures: new Map(),
    snapshots: new Map(),
    trees: new Map(),
    readers,
    close: () => {
      for (const reader of readers.values()) reader.close();
    },
    metrics: { reads: 0, bytes: 0, hits: 0, gitProcesses: 0 },
  };
}

/** A source session owns one locked configuration generation. Prepare the
 * current identity once per actual project record; historical migration is
 * expensive and needed only when a retained resolution differs. */
function sourceConfiguration(session, project) {
  session.configurations ??= new Map();
  const configuration = immutable(project.configuration);
  if (!session.configurations.has(configuration)) {
    const configurationDigest = sourceCompilationDigest(configuration);
    session.metrics.configurationDigests = (session.metrics.configurationDigests ?? 0) + 1;
    let compatible, direct;
    session.configurations.set(configuration, {
      configurationDigest,
      accepts(value) {
        // Exact current/legacy forms do not need the quadratic historical
        // search over every possible single removed delivery file/header.
        direct ??= sourceCompilationDigests(configuration);
        if (direct.has(value)) return true;
        return this.compatible().has(value);
      },
      compatible() {
        if (!compatible) {
          compatible = compatibleSourceConfigurationDigests(configuration);
          session.metrics.configurationCompatibilitySets =
            (session.metrics.configurationCompatibilitySets ?? 0) + 1;
        }
        return compatible;
      },
    });
  }
  return session.configurations.get(configuration);
}
function withSourceConfiguration(value, configuration) {
  let compatible;
  Object.defineProperty(value, "acceptsConfigurationDigest", {
    value: (digest) => configuration.accepts(digest),
  });
  Object.defineProperty(value, "compatibleConfigurationDigests", {
    enumerable: true,
    get: () => (compatible ??= new Set(configuration.compatible())),
  });
  return value;
}

export async function frozenSourceReader(root, document, { session } = {}) {
  session ??= await createSourceSession(root);
  const lock = session.lock;
  const collection = path
    .relative(documentDirectory(root, document), path.dirname(document))
    .split(path.sep)
    .join("/");
  const binding = lock.collections[collection]?.documents[path.basename(document)];
  if (!binding) throw Error(`missing exact source binding for ${document}`);
  const cache = session.files;
  const safety = loadSourceSafety(root, { lock });
  const reader = async (target) => {
    const mapped = resolveSymbolSource(binding, target.source, target.lines),
      project = lock.projects[mapped.project];
    if (!project) throw Error(`unknown source project ${mapped.project}`);
    const configuration = sourceConfiguration(session, project);
    const identity = {
      project: mapped.project,
      revision: project.kind === "local" ? project.treeDigest : project.revision,
      configurationDigest: configuration.configurationDigest,
      file: mapped.source,
      variant: target.variant ?? null,
    };
    const key = JSON.stringify(identity);
    if (!cache.has(key))
      cache.set(
        key,
        (async () => {
          if (project.kind === "local") {
            const cache = cachePath(root, "symbols");
            if (!session.snapshots.has(mapped.project))
              session.snapshots.set(
                mapped.project,
                captureLocalSnapshot({ root, cache, id: mapped.project, project }).catch((error) => {
                  session.snapshots.delete(mapped.project);
                  throw error;
                }),
              );
            const snapshot = await session.snapshots.get(mapped.project);
            const entry = snapshot.files[mapped.source];
            if (!entry) throw Error(`source absent from local frozen snapshot: ${mapped.source}`);
            const bytes = await new ContentStore(cache).get(entry.hash);
            if (!bytes) throw Error(`missing local snapshot object: ${entry.hash}`);
            session.metrics.reads++;
            session.metrics.bytes += bytes.length;
            return {
              identity,
              text: bytes.toString("utf8"),
              provenance: {
                kind: "local",
                treeDigest: snapshot.treeDigest,
                snapshot: snapshot.digest,
                sourceHash: entry.hash,
              },
            };
          }
          // Only exact Git objects use the authenticated origin store. Local
          // sources above remain physical copied snapshot inputs.
          const {
            directory: resolved,
            revision,
            file,
          } = await frozenGitFile(root, session, project, mapped.source);
          if (!session.readers.has(resolved)) {
            session.readers.set(resolved, new SourceGitReader(resolved));
            session.metrics.gitProcesses++;
          }
          const text = (await session.readers.get(resolved).read(`${revision}:${file}`)).toString("utf8");
          session.metrics.reads++;
          session.metrics.bytes += Buffer.byteLength(text);
          return { identity, text };
        })().catch((error) => {
          cache.delete(key);
          session.failures.set(key, error);
          // Missing objects leave cat-file usable. A dead process does not:
          // discard only dead readers so later independent requests can retry.
          for (const [directory, reader] of session.readers)
            if (reader.error || reader.child.exitCode !== null || reader.child.stdin.destroyed) {
              reader.close();
              session.readers.delete(directory);
            }
          throw error;
        }),
      );
    else session.metrics.hits++;
    // Project the display before attaching the lazy migration lookup. Spreading
    // a configured record would enumerate every historical digest and drop
    // the non-enumerable fast path even for the current exact binding.
    const frozen = await cache.get(key);
    return withSourceConfiguration(safety ? sourceSafetyView(frozen, safety) : { ...frozen }, configuration);
  };
  reader.binding = binding;
  reader.session = session;
  reader.relocationTargets = async (target) => {
    const mapped = resolveSymbolSource(binding, target.source, target.lines),
      project = lock.projects[mapped.project];
    if (
      !target.resolution ||
      project.kind === "local" ||
      target.resolution.project !== mapped.project ||
      target.resolution.revision === project.revision
    )
      return [];
    const directory = path.resolve(root, project.root);
    const fields = (
      await git(
        directory,
        "diff",
        "--name-status",
        "-z",
        "--find-renames=100%",
        target.resolution.revision,
        project.revision,
      )
    ).split("\0");
    const moved = [];
    for (let i = 0; i < fields.length && fields[i];) {
      const status = fields[i++],
        from = fields[i++];
      if (/^[RC]/u.test(status)) {
        const to = fields[i++];
        if (status === "R100" && from === target.resolution.file) moved.push(to);
      }
    }
    const rules = binding.sources ?? [binding],
      result = [];
    for (const file of moved)
      for (const rule of rules) {
        const relative = path.posix.relative(rule.sourceBase ?? ".", file);
        const candidates = [
          ...Object.entries(rule.aliases ?? {})
            .filter(([, value]) => value === file)
            .map(([key]) => key),
        ];
        if (relative && !relative.split("/").includes("..")) candidates.push(relative);
        for (let source of candidates) {
          if (rule.prefix) source = rule.prefix + "/" + source;
          const resolved = resolveSymbolSource(binding, source, target.lines);
          if (resolved.project === mapped.project && resolved.source === file)
            result.push({ ...target, source });
        }
      }
    return [...new Map(result.map((item) => [item.source, item])).values()];
  };
  return reader;
}

export async function readDocumentSources(
  document,
  {
    root,
    markdown,
    markdownHash,
    markdownBytes,
    authoredAudit,
    qualityAlgorithm,
    snapshot,
    session,
    verify,
    lazyMetadata = false,
    onSourcePlan,
    buildOnly = false,
  } = {},
) {
  currentObservation()?.current(document, "读取来源元数据与冻结源码");
  currentObservation()?.opaque("等待来源读取与单次元数据解析；范围核验随后按项上报");
  await assertSourceLockLayout(root);
  const file = sourceMetadataPath(document);
  let text;
  try {
    if (lazyMetadata && snapshot && verify) {
      const captured = await snapshot.capture(file, false, ["ENOENT"]);
      return verify({
        root,
        document,
        markdown: markdown ?? (() => readFile(document, "utf8")),
        markdownHash,
        markdownBytes,
        metadataHash: captured.hash,
        metadataBytes: captured.size,
        metadataText: () => snapshot.text(file),
      });
    }
    text = snapshot ? await snapshot.text(file, ["ENOENT"]) : await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!verify) return null;
    // The completed author pass already inspected every Context and its
    // following excerpt. Only an exact negative fact and current sidecar
    // absence can avoid repeating that syntax analysis; old audits fall back.
    if (
      !snapshot?.full &&
      authoredAudit?.hasSourceExcerpts === false &&
      exactAuthoredAudit(authoredAudit, { algorithm: qualityAlgorithm, inputDigest: markdownHash })
    )
      return null;
    // Explicit source/lines belong to the Markdown itself. A missing optional
    // reference sidecar does not remove their need for frozen-byte proof.
    const capturedMarkdown =
      typeof markdown === "function"
        ? await markdown()
        : (markdown ?? (snapshot ? await snapshot.text(document) : await readFile(document, "utf8")));
    const plan = resolveSourceMetadata(capturedMarkdown, null, { allowUnverified: true });
    if (!plan.units.some((unit) => unit.source && unit.excerpt)) return null;
    return verify({
      root,
      document,
      markdown: capturedMarkdown,
      markdownHash,
      markdownBytes,
      metadataAbsent: true,
      // This is only the worker's empty reference set, never an authored lock.
      metadataText: '{"version":3,"references":{}}',
    });
  }
  // Move CPU-heavy parsing and owner verification off the coordinating thread.
  // The admitted worker receives exactly the observation phase's input bytes.
  if (verify)
    return verify({
      root,
      document,
      markdown: markdown ?? (() => readFile(document, "utf8")),
      markdownHash,
      markdownBytes,
      metadataText: text,
    });
  let metadata;
  try {
    metadata = parseSourceMetadata(text, { root, buildOnly });
  } catch (error) {
    if (fatalPreparationFailure(error)) throw error;
    return {
      metadata: null,
      hash: digest(text),
      file,
      diagnostics: [{ reason: "source-evidence-unavailable", error: error.message }],
    };
  }
  const sharedSession = typeof session === "function" ? await session() : session;
  let reader;
  try {
    reader = await frozenSourceReader(root, document, { session: sharedSession });
  } catch (error) {
    if (fatalPreparationFailure(error)) throw error;
    return {
      metadata,
      hash: digest(text),
      file,
      diagnostics: [{ reason: "source-unavailable", error: error.message }],
    };
  }
  let verified;
  try {
    verified = await verifySourceMetadata(
      typeof markdown === "function" ? await markdown() : (markdown ?? (await readFile(document, "utf8"))),
      metadata,
      reader,
      { onSourcePlan },
    );
  } catch (error) {
    if (
      fatalPreparationFailure(error) ||
      !/implicit source binding needs maintenance|missing source reference|conflicting source reference/u.test(
        error.message,
      )
    )
      throw error;
    verified = { metadata, todos: [{ reason: "binding-unverified", error: error.message }] };
  } finally {
    if (!sharedSession) reader.session.close();
  }
  if (verified.todos.length) {
    const groups = new Map();
    for (const todo of verified.todos) {
      const group = groups.get(todo.reason) ?? { count: 0, ids: [], errors: [] };
      group.count++;
      if (group.ids.length < 3) group.ids.push(todo.id);
      if (todo.error && group.errors.length < 3) group.errors.push(`${todo.source}: ${todo.error}`);
      groups.set(todo.reason, group);
    }
    const details = [...groups]
      .slice(0, 10)
      .map(
        ([reason, group]) =>
          `${reason}: ${group.count} (${group.ids.join(", ")})${group.errors.length ? " — " + group.errors.join("; ") : ""}`,
      )
      .join("; ");
    const error = Error(
      `${file}: stale/unverified source evidence: 来源映射待核对 ${verified.todos.length} 项。${details}; run source-metadata reconcile`,
    );
    error.details = verified.todos;
    error.code = error.code ?? "SOURCE_UNVERIFIED";
    return { metadata: verified.metadata, hash: digest(text), file, diagnostics: verified.todos };
  }
  return { metadata: verified.metadata, hash: digest(text), file, diagnostics: [] };
}
