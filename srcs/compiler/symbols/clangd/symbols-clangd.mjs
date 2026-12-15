/** Frozen C/C++ relations collected from clangd's compiler-backed LSP, not text matching. */
import path from "node:path";
import os from "node:os";
import {
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { copyFile, readFile, mkdir, mkdtemp, rename, readdir, rm, realpath, lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runCommand } from "../../../platform/process.mjs";
import { relativePath } from "../symbols-contract.mjs";
import { digest, keyOf, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { productionCommands } from "../symbols-scope.mjs";
import { cpuWorkers } from "../../../scripts/config/hardware.mjs";
import { auditClangdCommands } from "./clangd-command-audit.mjs";
import { SourcePositions } from "../symbols-mapping.mjs";
import { clangdGeneratedReaderPaths } from "./clangd-generated-inventory.mjs";
import { bazelCommand, bazelCompilationInputs, configureBazelWorkspace } from "./clangd-bazel.mjs";
import {
  clangdCmakeProtobufArgs,
  authenticateClangdProtobufGenerator,
  verifyClangdCmakeProtobufBinding,
} from "./clangd-protobuf-cmake.mjs";

const run = promisify(execFile);
const CMAKE_BUILD_WORKER_BYTES = 1024 ** 3;
export function clangdBuildJobs() {
  return cpuWorkers({ perWorkerBytes: CMAKE_BUILD_WORKER_BYTES });
}
/** 默认 clangd 安装位置：按家目录解析，和 Go／shell 工具同一约定。 */
export const defaultClangdCommand = path.join(os.homedir(), ".local/clangd_17/bin/clangd");
export const CLANGD_INDEX_ABI = "clangd-project-index/1";
export const CLANGD_QUERY_ABI = "clangd-position-relations/6-project-scope";
// Bump whenever the emitted commands change, not only when their inputs do:
// a cached projection otherwise survives a code-only fix and keeps serving the
// old, broken header context.
const CLANGD_COMMAND_PROJECTION = 26;
const tokenKinds = new Set([
  "variable",
  "parameter",
  "property",
  "function",
  "method",
  "class",
  "struct",
  "enum",
  "enumMember",
  "type",
  "typeParameter",
  "namespace",
  "macro",
]);

export function clangdConfigHome(build) {
  return path.join(build, "airi-clangd-config");
}

export function clangdToolchainConfig(workspace) {
  const escaped = `${workspace}/.toolchain/`.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return `If:\n  PathMatch: ${JSON.stringify(`${escaped}.*`)}\nIndex:\n  Background: Skip\n`;
}
/** Conventional *_inl headers contain out-of-class definitions and are not
 * standalone translation units. The candidate is only trusted after the
 * frozen owner source is shown to include the fragment exactly. */
export function implementationFragmentOwnerCandidate(name) {
  const match = /^(.*)_inl\.(h|hh|hpp|hxx)$/u.exec(name);
  return match ? `${match[1]}.${match[2]}` : null;
}

export function ownerIncludesImplementationFragment(owner, fragment, source) {
  const spellings = new Set([
    fragment,
    path.posix.relative(path.posix.dirname(owner), fragment),
    fragment.replace(/^\.toolchain\/include\//u, ""),
  ]);
  return [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)].some(
    (match) => spellings.has(match[1]) || (match[1].includes("/") && fragment.endsWith(`/${match[1]}`)),
  );
}

export function implementationSourceCandidates(name) {
  const match = /^(.*\/)?include\/(.+)\.(?:h|hh|hpp|hxx)$/u.exec(name);
  if (!match) return [];
  const stem = `${match[1] ?? ""}src/${match[2]}`;
  return ["cpp", "cc", "cxx", "c"].map((extension) => `${stem}.${extension}`);
}

function frozenIncludeTarget(owner, spelling, available) {
  const candidates = [spelling, path.posix.normalize(path.posix.join(path.posix.dirname(owner), spelling))];
  return candidates.find(
    (candidate) => !candidate.startsWith("../") && !path.posix.isAbsolute(candidate) && available(candidate),
  );
}

function frozenSuffixTargets(names) {
  const targets = new Map();
  for (const name of names) {
    const parts = name.split("/");
    for (let at = 0; at < parts.length; at++) {
      const suffix = parts.slice(at).join("/");
      if (!targets.has(suffix)) targets.set(suffix, name);
      else if (targets.get(suffix) !== name) {
        const prior = targets.get(suffix);
        if (Array.isArray(prior)) {
          if (!prior.includes(name)) prior.push(name);
        } else targets.set(suffix, [prior, name]);
      }
    }
  }
  return targets;
}

function automaticIncludeTarget(owner, spelling, sources, suffixTargets) {
  const available = (name) => typeof sources[name] === "string";
  const direct = frozenIncludeTarget(owner, spelling, available);
  if (direct) return direct;
  const suffix = suffixTargets.get(spelling);
  if (typeof suffix === "string") return suffix;
  if (!Array.isArray(suffix)) return null;
  const conventional = suffix.filter((candidate) =>
    implementationSourceCandidates(candidate).includes(owner),
  );
  return conventional.length === 1 ? conventional[0] : null;
}

function exactFrozenIncludeSpelling(owner, target, source, sources, suffixTargets) {
  for (const match of source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)) {
    if (automaticIncludeTarget(owner, match[1], sources, suffixTargets) === target) return match[1];
  }
  return null;
}

function frozenIncludeReaches(owner, target, sources, suffixTargets, seen = new Set()) {
  if (owner === target) return true;
  if (seen.has(owner) || typeof sources[owner] !== "string") return false;
  seen.add(owner);
  for (const match of sources[owner].matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)) {
    const dependency = automaticIncludeTarget(owner, match[1], sources, suffixTargets);
    if (dependency && frozenIncludeReaches(dependency, target, sources, suffixTargets, seen)) return true;
  }
  return false;
}

function frozenIncludePrefix(owner, target, sources, workspace, suffixTargets) {
  const matches = [...sources[owner].matchAll(/^[ \t]*#[ \t]*include[ \t]*([<"])([^>"]+)[>"]/gmu)];
  const targetAt = matches.findIndex(
    (match) => automaticIncludeTarget(owner, match[2], sources, suffixTargets) === target,
  );
  if (targetAt < 0) return null;
  return matches.slice(0, targetAt).flatMap((match) => {
    const frozen = automaticIncludeTarget(owner, match[2], sources, suffixTargets);
    // A preceding aggregate include may already include the synthetic main
    // header. Pre-including it again makes clangd parse the guarded main file
    // recursively and can suppress all declarations or emit cascaded errors.
    if (frozen && frozenIncludeReaches(frozen, target, sources, suffixTargets)) return [];
    if (!frozen && match[1] === '"' && target.startsWith(".toolchain/")) return [];
    if (match[1] === "<") return [match[2]];
    return [frozen ? path.join(workspace, frozen) : match[2]];
  });
}

function declarationBearingHeaderOwner(file, directParents, sources, suffixTargets) {
  const guard = /^\s*#\s*ifndef\s+([A-Za-z_]\w*)\s*\r?\n\s*#\s*define\s+\1\b/mu.exec(sources[file])?.[1];
  if (!guard) return null;
  const candidates = directParents
    .filter((owner) => /\.(?:h|hh|hpp|hxx)$/u.test(owner))
    .flatMap((owner) => {
      const source = sources[owner];
      const include = [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)].find(
        (match) => automaticIncludeTarget(owner, match[1], sources, suffixTargets) === file,
      );
      if (include?.index === undefined) return [];
      const prefix = source
        .slice(0, include.index)
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .replace(/\/\/.*$/gmu, "")
        .replace(/^\s*#.*$/gmu, "");
      return /\b(?:class|enum|namespace|struct|typedef|using)\b/u.test(prefix) ? [{ owner, guard }] : [];
    })
    .sort(
      (left, right) =>
        Number(path.posix.dirname(right.owner) === path.posix.dirname(file)) -
          Number(path.posix.dirname(left.owner) === path.posix.dirname(file)) ||
        left.owner.localeCompare(right.owner),
    );
  return candidates[0] ?? null;
}

// The configuration lock serializes writers. Earlier clangd captures can still
// be reading and checking the inode and ctime of every published operand.
function headerContext(build, identity, source) {
  const directory = path.join(build, "airi-header-contexts");
  const target = path.join(directory, digest(identity).slice(0, 24) + ".h");
  const bytes = Buffer.from(source);
  mkdirSync(directory, { recursive: true });
  if (lstatSync(target, { throwIfNoEntry: false })?.isFile() && readFileSync(target).equals(bytes))
    return target;
  // Bazel inventories every entry in the context directory.
  const stage = path.join(build, ".header-" + randomUUID() + ".tmp");
  try {
    writeFileSync(stage, bytes, { flag: "wx" });
    renameSync(stage, target);
  } catch (error) {
    rmSync(stage, { force: true });
    throw error;
  }
  return target;
}

async function publishOperand(file, contents) {
  const bytes = typeof contents === "string" ? Buffer.from(contents) : contents;
  try {
    if ((await lstat(file)).isFile() && (await readFile(file)).equals(bytes)) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await atomicWrite(file, bytes);
}

function declarationOwnerPreamble(name, directParents, sources, workspace, build, suffixTargets) {
  const context = declarationBearingHeaderOwner(name, directParents, sources, suffixTargets);
  if (!context) return null;
  if (!build) throw Error(`declaration-bearing frozen fragment needs a build directory: ${name}`);
  return headerContext(
    build,
    `declaration-fragment\0${context.owner}\0${name}`,
    `#define ${context.guard}\n#include ${JSON.stringify(path.join(workspace, context.owner))}\n#undef ${context.guard}\n`,
  );
}

/** Infer only compiler-proven local contexts. Direct include cycles and a
 * header reached through its conventional aggregate header are unsafe for
 * clangd's standalone inference; both reuse a real implementation TU and the
 * exact frozen include prefix that precedes the target. */
export function automaticHeaderContextEntries(config, snapshot, workspace, compiledFiles = []) {
  const explicit = new Set((config.headerContexts ?? []).map((entry) => entry.file));
  const names = Object.keys(snapshot.files)
    .filter((name) => /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/u.test(name))
    .sort();
  const sources = Object.fromEntries(
    names
      .filter((name) => existsSync(path.join(workspace, name)))
      .map((name) => [name, readFileSync(path.join(workspace, name), "utf8")]),
  );
  const suffixTargets = frozenSuffixTargets(Object.keys(sources));
  const parents = new Map();
  for (const [owner, source] of Object.entries(sources)) {
    for (const match of source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)) {
      const spelling = match[1];
      const target = automaticIncludeTarget(owner, spelling, sources, suffixTargets);
      if (!target) continue;
      if (!parents.has(target)) parents.set(target, []);
      parents.get(target).push(owner);
    }
  }
  for (const owners of parents.values()) owners.sort();
  const compiled = new Set(compiledFiles);
  const implementation = (name) => /\.(?:c|cc|cpp|cxx)$/u.test(name);
  const header = (name) => /\.(?:h|hh|hpp|hxx)$/u.test(name);
  const aggregate = (name) => {
    const extension = path.posix.extname(name);
    return path.posix.basename(name, extension) === path.posix.basename(path.posix.dirname(name));
  };
  const entries = [];
  for (const file of Object.keys(sources)) {
    if (explicit.has(file) || !header(file)) continue;
    const fragmentOwner = implementationFragmentOwnerCandidate(file);
    if (
      fragmentOwner &&
      typeof sources[fragmentOwner] === "string" &&
      ownerIncludesImplementationFragment(fragmentOwner, file, sources[fragmentOwner])
    )
      continue;
    const directParents = parents.get(file) ?? [];
    const cycleOwner = aggregate(file)
      ? null
      : (directParents
          .filter((candidate) => header(candidate) && (parents.get(candidate) ?? []).includes(file))
          .sort(
            (left, right) => Number(aggregate(right)) - Number(aggregate(left)) || left.localeCompare(right),
          )[0] ?? null);
    let ownerFile = cycleOwner
      ? implementationSourceCandidates(file).find((candidate) => directParents.includes(candidate))
      : null;
    const guard = cycleOwner
      ? /^\s*#\s*ifndef\s+([A-Za-z_]\w*)\s*\r?\n\s*#\s*define\s+\1\b/mu.exec(sources[file])?.[1]
      : null;
    const declarationOwner = cycleOwner
      ? null
      : declarationBearingHeaderOwner(file, directParents, sources, suffixTargets);
    let cycleContext =
      (ownerFile && cycleOwner && guard ? { guard, ownerHeader: cycleOwner } : null) ??
      (declarationOwner ? { guard: declarationOwner.guard, ownerHeader: declarationOwner.owner } : null);
    let contextIncludes =
      ownerFile && !cycleContext
        ? frozenIncludePrefix(ownerFile, file, sources, workspace, suffixTargets)
        : null;
    let directFallback = null;
    if (!ownerFile) {
      const conventional = implementationSourceCandidates(file).find(
        (candidate) => compiled.has(candidate) && directParents.includes(candidate),
      );
      directFallback =
        directParents
          .filter((candidate) => compiled.has(candidate) && implementation(candidate))
          .sort(
            (left, right) =>
              Number(path.posix.dirname(right) === path.posix.dirname(file)) -
                Number(path.posix.dirname(left) === path.posix.dirname(file)) || left.localeCompare(right),
          )[0] ?? null;
      // A same-directory implementation is also a conventional owner for
      // layouts that do not use include/src. Do not let only an arbitrary
      // cross-module direct includer win before an aggregate owner below.
      const adjacent =
        directFallback && path.posix.dirname(directFallback) === path.posix.dirname(file)
          ? directFallback
          : null;
      ownerFile = conventional ?? adjacent;
      contextIncludes = ownerFile
        ? frozenIncludePrefix(ownerFile, file, sources, workspace, suffixTargets)
        : null;
      // An installed header directly included by a production TU has a
      // stronger parse context than a two-hop aggregate header. The aggregate
      // prefix can itself include the target (for example braft/cli.h ->
      // braft/configuration.h), which recursively pre-includes the synthetic
      // main file and hides or corrupts its declarations.
      if (!ownerFile && file.startsWith(".toolchain/") && directFallback) {
        ownerFile = directFallback;
        contextIncludes = frozenIncludePrefix(ownerFile, file, sources, workspace, suffixTargets);
      }
    }
    if (!ownerFile) {
      const ownerHeaders = directParents
        .filter(header)
        .sort(
          (left, right) =>
            Number(path.posix.dirname(right) === path.posix.dirname(file)) -
              Number(path.posix.dirname(left) === path.posix.dirname(file)) || left.localeCompare(right),
        );
      const aggregateOwners = ownerHeaders
        .map((ownerHeader) => {
          const productionParents = (parents.get(ownerHeader) ?? []).filter(
            (parent) => compiled.has(parent) && implementation(parent),
          );
          const conventional = implementationSourceCandidates(ownerHeader).find((candidate) =>
            productionParents.includes(candidate),
          );
          return {
            ownerHeader,
            ownerFile: conventional ?? productionParents[0] ?? null,
            conventional: Boolean(conventional),
          };
        })
        .filter((candidate) => candidate.ownerFile)
        .sort(
          (left, right) =>
            Number(right.conventional) - Number(left.conventional) ||
            Number(path.posix.dirname(right.ownerHeader) === path.posix.dirname(file)) -
              Number(path.posix.dirname(left.ownerHeader) === path.posix.dirname(file)) ||
            left.ownerHeader.localeCompare(right.ownerHeader),
        );
      const aggregateOwner =
        aggregateOwners.find((candidate) => candidate.conventional) ??
        (directFallback ? null : aggregateOwners[0]);
      const ownerHeader = aggregateOwner?.ownerHeader ?? null;
      ownerFile = aggregateOwner?.ownerFile ?? null;
      if (ownerFile) {
        const outer = frozenIncludePrefix(ownerFile, ownerHeader, sources, workspace, suffixTargets);
        const inner = frozenIncludePrefix(ownerHeader, file, sources, workspace, suffixTargets);
        contextIncludes = outer && inner ? [...outer, ...inner] : null;
      }
    }
    if (!ownerFile && directFallback) {
      ownerFile = directFallback;
      contextIncludes = frozenIncludePrefix(ownerFile, file, sources, workspace, suffixTargets);
    }
    if (!ownerFile || (!contextIncludes && !cycleContext)) continue;
    const ownerInclude = exactFrozenIncludeSpelling(
      ownerFile,
      file,
      sources[ownerFile],
      sources,
      suffixTargets,
    );
    entries.push({
      file,
      ownerFile,
      ownerInclude: ownerInclude ?? file,
      ...(contextIncludes ? { contextIncludes } : {}),
      ...(cycleContext ? { cycleContext } : {}),
    });
  }
  return entries;
}

/** Navigation identity remains the frozen source path, while clangd must parse
 * headers through the exact CMake install projection when one exists. */
export function clangdDocumentPath(name, workspace, build, headerEntries) {
  const exported = clangdExportedHeader(name, headerEntries);
  return exported ? path.join(build, exported) : path.join(workspace, name);
}

export function clangdExportedHeader(name, headerEntries) {
  return headerEntries.find(([, source]) => source === name)?.[0] ?? null;
}

/** A position can have valid definition links without a USR (notably macro bodies).
 * Reference reuse is safe only for a real shared identity, never the empty set. */
export function clangdReferenceKey(identities, positionKey) {
  return identities.length ? keyOf(identities) : keyOf("clangd-position-references", positionKey);
}

/** Compiler AST positions supplement semantic tokens (which omit literals and many expressions).
 * No spellings or types are inferred: these positions only ask clangd for its actual answer.
 * The tree is the translation unit, not one file, so it also holds nodes from the headers the
 * document includes; those coordinates describe the included file and callers must bound the
 * positions they keep to the document they are querying. */
export function astHoverCandidates(root) {
  const positions = new Map();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    pending.push(...(node.children ?? []));
    const range = node.range;
    if (!range || node.role !== "expression") continue;
    const { line, character } = range.start;
    const length = range.end.line === line ? range.end.character - character : 1;
    if (length > 0) positions.set(`${line}:${character}`, { line, character, length: 1, kind: node.kind });
  }
  return [...positions.values()];
}

/** Only project database inputs belong in this key; excerpt ranges are a projection input. */
// In 17.0.3 Check.cpp has already built the preamble, AST and diagnostics
// before exercising editor actions at every token. Header selection consumes
// only those diagnostics. The standalone audit still exercises the actions.
const compileOnlyPreflight = (config) => config.toolVersion === "17.0.3";

export function clangdConfigurationKey(snapshot, config, cmakeVersion) {
  return keyOf(
    CLANGD_INDEX_ABI,
    "production-compile-database/4-native-sdk-configuration",
    snapshot.digest,
    cmakeVersion,
    config.toolVersion,
    // A formerly timed-out header can now pass standalone. Do not reuse
    // background shards from the database with its forced owner includes.
    ...(compileOnlyPreflight(config) ? ["header-compile-diagnostics/1"] : []),
    config.buildSystem,
    ...(config.buildSystem === "bazel" ? [config.bazel] : []),
    config.cmakeArgs ?? [],
    config.cmakeSource ?? ".",
    config.cmakeCommand ?? "cmake",
    config.cmakeSha256 ?? null,
    config.cmakeEnvironment ?? {},
    // Package configuration may change include/define flags. Header bytes
    // affect the native semantic engine, without reconfiguring the database.
    config.nativeToolchain?.inputs?.filter((input) => input.role === "configuration") ?? [],
    config.generateTarget ?? null,
    config.headerExports ?? [],
    config.generatedProtos ?? [],
    config.cmakeSubprojects ?? [],
    config.cmakeArchives ?? [],
    config.headerContexts ?? [],
    config.protocVersion ?? null,
    config.protocCommand ?? null,
    config.protocSha256 ?? null,
    config.queryDrivers ?? [],
    ...(config.nativeToolchain?.compileArguments?.length
      ? ["native-sdk-arguments/1", config.nativeToolchain.compileArguments]
      : []),
    ...(config.nativeToolchain?.resourceDirectory
      ? [
          "native-header-preflight/1",
          config.nativeToolchain.resourceDirectory,
          config.nativeToolchain.resourceDigest,
        ]
      : []),
  );
}

/** clangd persists background-index shards below the compile database. Sharing
 * that directory across configuration identities leaks stale symbol relations
 * into later closures even when compile_commands.json itself is replaced. */
export function clangdBuildDirectory(cache, snapshot, config, cmakeVersion) {
  return path.join(cache, "clangd-build", clangdConfigurationKey(snapshot, config, cmakeVersion));
}

/**
 * Some installed private headers are intentionally parsed after other headers
 * in their upstream implementation TU. Record that exact, reviewed context
 * instead of weakening diagnostics or mutating the frozen header bytes.
 */
export function headerContextEntries(config, snapshot) {
  const entries = config.headerContexts ?? [];
  if (!Array.isArray(entries)) throw Error("clangd headerContexts must be an array");
  const files = new Set();
  return entries.map((entry) => {
    const commonInvalid =
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some(
        (name) =>
          ![
            "file",
            "precedingIncludes",
            "owner",
            "ownerRevision",
            "ownerSha256",
            "ownerFile",
            "ownerInclude",
          ].includes(name),
      );
    const externalContext =
      Array.isArray(entry?.precedingIncludes) &&
      entry.precedingIncludes.length > 0 &&
      entry.precedingIncludes.every((name) => typeof name === "string") &&
      typeof entry.owner === "string" &&
      entry.owner.startsWith("https://") &&
      /^[a-f0-9]{40}$/u.test(entry.ownerRevision ?? "") &&
      /^[a-f0-9]{64}$/u.test(entry.ownerSha256 ?? "") &&
      entry.ownerFile === undefined &&
      entry.ownerInclude === undefined;
    const localContext =
      entry?.precedingIncludes === undefined &&
      entry.owner === undefined &&
      entry.ownerRevision === undefined &&
      entry.ownerSha256 === undefined &&
      typeof entry?.ownerFile === "string" &&
      typeof entry.ownerInclude === "string" &&
      entry.ownerInclude.length > 0;
    if (commonInvalid || (!externalContext && !localContext))
      throw Error("invalid frozen header context rule");
    relativePath(entry.file, "header context file");
    if (!/\.(?:h|hh|hpp|hxx)$/u.test(entry.file) || !snapshot.files[entry.file])
      throw Error(`frozen header context file is missing: ${entry.file}`);
    if (files.has(entry.file)) throw Error(`duplicate frozen header context: ${entry.file}`);
    files.add(entry.file);
    for (const include of entry.precedingIncludes ?? []) {
      relativePath(include, "header context include");
      if (!snapshot.files[include]) throw Error(`frozen header context include is missing: ${include}`);
    }
    if (localContext) {
      relativePath(entry.ownerFile, "header context owner file");
      if (!/\.(?:c|cc|cpp|cxx)$/u.test(entry.ownerFile) || !snapshot.files[entry.ownerFile])
        throw Error(`frozen header context owner is missing: ${entry.ownerFile}`);
      if (/^(?:\/|\.\.?(?:\/|$))/u.test(entry.ownerInclude))
        throw Error("invalid frozen header context owner include");
    }
    return entry;
  });
}

function localHeaderContextIncludes(entry, snapshot, workspace) {
  const source = readFileSync(path.join(workspace, entry.ownerFile), "utf8");
  const includes = [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*([<"])([^>"]+)[>"]/gmu)];
  const ownerAt = includes.findIndex((match) => match[2] === entry.ownerInclude);
  if (ownerAt < 0)
    throw Error(`frozen header context owner ${entry.ownerFile} does not include ${entry.ownerInclude}`);
  return includes.slice(0, ownerAt).map((match) => {
    const spelling = match[2];
    if (match[1] === "<") return spelling;
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(entry.ownerFile), spelling));
    const frozen = snapshot.files[spelling] ? spelling : snapshot.files[relative] ? relative : null;
    return frozen ? path.join(workspace, frozen) : spelling;
  });
}

/** A synthetic header command is a real translation unit's command with its
 * source path replaced by the header. Reusing that exact prefix keeps the locked
 * defines and include roots of the production database. */
function productionCommandPrefix(commands, workspace, ownerFile) {
  const base = commands.find(
    (candidate) =>
      (typeof candidate.command === "string" || Array.isArray(candidate.arguments)) &&
      typeof candidate.file === "string" &&
      (ownerFile
        ? path.resolve(candidate.file) === path.resolve(ownerFile)
        : candidate.file.startsWith(workspace + path.sep) && /\.(?:c|cc|cpp|cxx)$/u.test(candidate.file)),
  );
  if (!base)
    throw Error(
      ownerFile
        ? `frozen header context owner has no compile command: ${ownerFile}`
        : "frozen header contexts need a C/C++ compile command",
    );
  if (typeof base.command !== "string") {
    const args = [];
    for (let index = 0; index < base.arguments.length; index++) {
      const value = base.arguments[index];
      if (value === "-o" || value === "-MF") index++;
      else if (value !== base.file && !["-c", "-MD", "-MMD"].includes(value)) args.push(value);
    }
    return {
      directory: base.directory,
      prefix: args.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ") + " ",
    };
  }
  const quotedSource = JSON.stringify(base.file);
  const marker = base.command.includes(quotedSource) ? quotedSource : base.file;
  const sourceAt = base.command.lastIndexOf(marker);
  if (sourceAt < 0) throw Error("C/C++ compile command does not contain its exact source path");
  return { directory: base.directory, prefix: base.command.slice(0, sourceAt) };
}

/** Find frozen toolchain headers before clangd starts. The semantic closure can
 * discover these files later, but clangd must already have an exact command or
 * it guesses from whichever synthetic header happens to sort closest. */
export function reachableFrozenHeaderFiles(snapshot, workspace, commands) {
  const names = Object.keys(snapshot.files ?? {}).filter((name) => existsSync(path.join(workspace, name)));
  const sources = Object.fromEntries(
    names.map((name) => [name, readFileSync(path.join(workspace, name), "utf8")]),
  );
  const suffixTargets = frozenSuffixTargets(names);
  const pending = commands
    .map((entry) => path.relative(workspace, entry.file).split(path.sep).join("/"))
    .filter((name) => sources[name] !== undefined);
  const seen = new Set();
  while (pending.length) {
    const owner = pending.pop();
    if (seen.has(owner)) continue;
    seen.add(owner);
    for (const match of sources[owner].matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)) {
      const target = automaticIncludeTarget(owner, match[1], sources, suffixTargets);
      if (target && !seen.has(target)) pending.push(target);
    }
  }
  return [...seen]
    .filter((name) => name.startsWith(".toolchain/") && /\.(?:h|hh|hpp|hxx)$/u.test(name))
    .sort();
}

/** Locked installed headers have no CMake translation unit of their own. Give
 * each reachable one a stable production command so on-demand AST queries do
 * not inherit an unrelated synthetic header context. */
function frozenImplementationFragmentPreamble(name, snapshot, workspace, build) {
  const owner = implementationFragmentOwnerCandidate(name);
  if (!owner || !snapshot.files?.[owner]) return null;
  const source = readFileSync(path.join(workspace, owner), "utf8");
  if (!ownerIncludesImplementationFragment(owner, name, source)) return null;
  const guard = /^\s*#\s*ifndef\s+([A-Za-z_]\w*)\s*\r?\n\s*#\s*define\s+\1\b/mu.exec(source)?.[1];
  const include = [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)].find(
    (match) => match[1] === name || name.endsWith(`/${match[1]}`),
  );
  if (!guard || include?.index === undefined) return null;
  if (!build) throw Error(`frozen implementation fragment needs a build directory: ${name}`);
  // Keep the exact owner declarations and includes, stop before it includes the
  // implementation fragment, then balance the canonical outer header guard.
  // The real fragment remains the clangd main file, so its tokens and ranges
  // are still available for navigation.
  return headerContext(
    build,
    `${owner}\0${name}\0${source}`,
    `${source.slice(0, include.index)}\n#endif  // ${guard}\n`,
  );
}

/** Close the directives and brace blocks that a copied owner prefix left open.
 * Braces and conditionals are tracked in the order they open, and each closer
 * consumes the innermost block of its own kind: `#ifdef __cplusplus` followed by
 * `extern "C" {` inside it must be closed with the brace first, and a brace
 * opened inside an inactive `#if` disappears with its own `#endif`. Directive
 * lines that only define macros are not code, comment and literal text is
 * removed, and an unmatched closer rejects the rewrite instead of emitting a
 * context with unbalanced delimiters. */
export function fragmentClosingSuffix(text) {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .split("\n")
    .map((line) => line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, "").replace(/\/\/.*$/u, ""));
  const open = [];
  const close = (kind) => {
    const at = open.lastIndexOf(kind);
    if (at < 0) return false;
    open.splice(at, 1);
    return true;
  };
  for (const line of stripped) {
    if (/^[ \t]*#[ \t]*(?:if|ifdef|ifndef)\b/u.test(line)) {
      open.push("directive");
      continue;
    }
    if (/^[ \t]*#[ \t]*endif\b/u.test(line)) {
      if (!close("directive")) return null;
      continue;
    }
    if (/^[ \t]*#/u.test(line)) continue;
    for (const character of line) {
      if (character === "{") open.push("brace");
      else if (character === "}" && !close("brace")) return null;
    }
  }
  if (!open.length) return "";
  return `\n${open
    .reverse()
    .map((kind) => (kind === "brace" ? "}\n" : "#endif\n"))
    .join("")}`;
}

/** A fragment header without an include guard (mariadb's mariadb_stmt.h is one)
 * can only be included in the middle of its owner, so the declarations the
 * fragment uses are already visible when the owner reaches it. Replaying only
 * the owner's preceding includes loses them. Copy the owner up to that include
 * instead: every quoted include in the copy is rewritten to the frozen source it
 * resolved to, because the copy lives outside the owner's directory, and the
 * copy must not reach the fragment back. An owner that fails any of those
 * proofs keeps the previous include-only context. */
export function ownerFragmentPreamble(name, parents, sources, workspace, build, suffixTargets) {
  if (/^\s*#\s*ifndef\s+([A-Za-z_]\w*)\s*\r?\n\s*#\s*define\s+\1\b/mu.test(sources[name] ?? "")) return null;
  const ordered = [...parents].sort(
    (left, right) =>
      Number(path.posix.dirname(right) === path.posix.dirname(name)) -
        Number(path.posix.dirname(left) === path.posix.dirname(name)) || left.localeCompare(right),
  );
  for (const owner of ordered) {
    const source = sources[owner];
    if (typeof source !== "string") continue;
    const include = [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gmu)].find(
      (match) => automaticIncludeTarget(owner, match[1], sources, suffixTargets) === name,
    );
    if (include?.index === undefined) continue;
    const body = source.slice(0, include.index);
    const quoted = [...body.matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gmu)].map((match) => match[1]);
    const resolved = quoted.map((spelling) =>
      automaticIncludeTarget(owner, spelling, sources, suffixTargets),
    );
    if (resolved.some((target) => typeof target !== "string")) continue;
    if (resolved.some((target) => frozenIncludeReaches(target, name, sources, suffixTargets))) continue;
    const suffix = fragmentClosingSuffix(body);
    if (suffix === null) continue;
    if (!build) throw Error(`frozen fragment context needs a build directory: ${name}`);
    return headerContext(
      build,
      `owner-fragment\0${owner}\0${name}`,
      `${body.replace(/^([ \t]*#[ \t]*include[ \t]*)("([^"]+)")/gmu, (line, lead, _spelling, quoted) => {
        const target = automaticIncludeTarget(owner, quoted, sources, suffixTargets);
        return target ? `${lead}${JSON.stringify(path.join(workspace, target))}` : line;
      })}${suffix}`,
    );
  }
  return null;
}

export function frozenHeaderCommands(snapshot, workspace, commands, build, automaticCandidates = null) {
  const compiled = new Set(commands.map((entry) => path.resolve(entry.file)));
  const reachable = reachableFrozenHeaderFiles(snapshot, workspace, commands);
  const files = reachable
    .map((name) => path.join(workspace, name))
    .filter((file) => !compiled.has(path.resolve(file)));
  if (!files.length) return [];
  const { directory, prefix } = productionCommandPrefix(commands, workspace, null);
  const sourceNames = [
    ...new Set([
      ...reachable,
      ...commands
        .map((entry) => path.relative(workspace, entry.file).split(path.sep).join("/"))
        .filter((name) => snapshot.files?.[name]),
    ]),
  ];
  const sources = Object.fromEntries(
    sourceNames.map((name) => [name, readFileSync(path.join(workspace, name), "utf8")]),
  );
  const suffixTargets = frozenSuffixTargets(Object.keys(snapshot.files ?? {}));
  const parentPrefixes = new Map();
  const parentHeaders = new Map();
  for (const [owner, source] of Object.entries(sources)) {
    const matches = [...source.matchAll(/^[ \t]*#[ \t]*include[ \t]*([<"])([^>"]+)[>"]/gmu)];
    for (let at = 0; at < matches.length; at++) {
      const target = automaticIncludeTarget(owner, matches[at][2], sources, suffixTargets);
      if (!target?.startsWith(".toolchain/") || !reachable.includes(target)) continue;
      if (/\.(?:h|hh|hpp|hxx)$/u.test(owner)) {
        if (!parentHeaders.has(target)) parentHeaders.set(target, []);
        parentHeaders.get(target).push(owner);
      }
      const includes = frozenIncludePrefix(owner, target, sources, workspace, suffixTargets);
      if (!includes.length) continue;
      if (!parentPrefixes.has(target)) parentPrefixes.set(target, []);
      parentPrefixes.get(target).push({ owner, includes });
    }
  }
  return files.map((file) => {
    const name = path.relative(workspace, file).split(path.sep).join("/");
    const preamble = frozenImplementationFragmentPreamble(name, snapshot, workspace, build);
    const declarationPreamble = declarationOwnerPreamble(
      name,
      parentHeaders.get(name) ?? [],
      sources,
      workspace,
      build,
      suffixTargets,
    );
    const parent = parentPrefixes
      .get(name)
      ?.sort(
        (left, right) =>
          Number(path.posix.dirname(right.owner) === path.posix.dirname(name)) -
            Number(path.posix.dirname(left.owner) === path.posix.dirname(name)) ||
          left.owner.localeCompare(right.owner),
      )[0];
    const ownerFragment =
      preamble || declarationPreamble
        ? null
        : ownerFragmentPreamble(
            name,
            parentHeaders.get(name) ?? [],
            sources,
            workspace,
            build,
            suffixTargets,
          );
    const preceding = preamble
      ? [preamble]
      : declarationPreamble
        ? [declarationPreamble]
        : ownerFragment
          ? [ownerFragment]
          : (parent?.includes ?? []);
    const contextual = {
      directory,
      command: `${prefix}${preceding.map((include) => `-include ${JSON.stringify(include)} `).join("")}-x c++-header ${JSON.stringify(file)}`,
      file,
    };
    // 声明片段和循环上下文靠预先定义目标头自己的 include guard 来屏蔽它的函数体，
    // 被包含方一旦依赖目标头的宏或声明就会级联报错（protobuf 的 port.h 就是这样）；
    // 这里和自动上下文一样登记为预检候选，只有 clangd 证明能独立干净解析的头才
    // 退回不带前导上下文的最小命令。
    if (automaticCandidates && preceding.length)
      automaticCandidates.set(path.resolve(file), {
        contextual,
        standalone: {
          directory,
          command: `${prefix}-x c++-header ${JSON.stringify(file)}`,
          file,
        },
      });
    return contextual;
  });
}

export function appendHeaderContextCommands(
  commands,
  config,
  snapshot,
  workspace,
  build,
  automaticCandidates = null,
) {
  const compiled = new Set(
    commands
      .map((entry) => entry.file)
      .filter((file) => typeof file === "string")
      .map((file) => path.resolve(file)),
  );
  const explicitEntries = headerContextEntries(config, snapshot);
  const inferredEntries = automaticHeaderContextEntries(
    config,
    snapshot,
    workspace,
    [...compiled]
      .filter((file) => file.startsWith(path.resolve(workspace) + path.sep))
      .map((file) => path.relative(workspace, file).split(path.sep).join("/")),
  ).filter((entry) => compiled.has(path.resolve(workspace, entry.ownerFile)));
  const entries = [
    ...explicitEntries.map((entry) => ({ entry, inferred: false })),
    ...inferredEntries.map((entry) => ({ entry, inferred: true })),
  ];
  const contexts = entries.map(({ entry, inferred }) => {
    const ownerFile = entry.ownerFile ? path.join(workspace, entry.ownerFile) : null;
    const { directory, prefix } = productionCommandPrefix(commands, workspace, ownerFile);
    const file = path.join(workspace, entry.file);
    let includes;
    if (entry.cycleContext) {
      if (!build) throw Error("automatic cyclic header contexts need a build directory");
      const owner = path.join(workspace, entry.cycleContext.ownerHeader);
      const wrapper = headerContext(
        build,
        entry.file,
        `#define ${entry.cycleContext.guard}\n#include ${JSON.stringify(owner)}\n#undef ${entry.cycleContext.guard}\n`,
      );
      includes = [wrapper];
    } else {
      includes =
        entry.contextIncludes ??
        (entry.ownerFile
          ? localHeaderContextIncludes(entry, snapshot, workspace)
          : entry.precedingIncludes.map((include) => path.join(workspace, include)));
    }
    const preceding = includes.map((include) => `-include ${JSON.stringify(include)}`).join(" ");
    const contextual = {
      directory,
      command: `${prefix}${preceding} -x c++-header ${JSON.stringify(file)}`,
      file,
    };
    // 声明/循环上下文靠预定义目标头自己的 include guard 来屏蔽它的函数体；
    // 被包含方一旦依赖目标头的宏或声明就会级联报错（protobuf 的 port.h 就是这样），
    // 而 clangd 证明能独立干净解析的头根本不需要这种屏蔽。和自动上下文一样登记为
    // 预检候选，只有预检失败的才保留上下文命令。
    if ((inferred || entry.cycleContext) && automaticCandidates)
      automaticCandidates.set(path.resolve(file), {
        contextual,
        standalone: {
          directory,
          command: `${prefix} -x c++-header ${JSON.stringify(file)}`,
          file,
        },
      });
    return contextual;
  });
  return [
    ...commands,
    ...contexts,
    ...frozenHeaderCommands(snapshot, workspace, [...commands, ...contexts], build, automaticCandidates),
  ];
}

/** Prefer a header's minimal production command whenever clangd proves it is
 * self-contained. This prevents a large including TU from polluting the
 * header AST while retaining owner context for genuine implementation
 * fragments and non-standalone headers. */
export function applyStandaloneHeaderAudit(commands, candidates, report, workspace) {
  const rejected = new Set([
    ...(report.missing ?? []),
    ...(report.failures ?? []).map((failure) => failure.name),
  ]);
  let selected = 0;
  const normalizedCandidates = new Map(
    [...candidates].map(([file, candidate]) => [path.resolve(file), candidate]),
  );
  const result = commands.map((entry) => {
    const file = path.resolve(entry.file);
    const candidate = normalizedCandidates.get(file);
    if (!candidate) return entry;
    const name = path.relative(workspace, file).split(path.sep).join("/");
    if (rejected.has(name)) return entry;
    selected++;
    return candidate.standalone;
  });
  return { commands: result, selected, retained: normalizedCandidates.size - selected };
}

/** CMake owns the real translation-unit database, while this compiler writes
 * synthetic header commands back to the same conventional path for clangd.
 * An incremental CMake configure may leave those entries untouched; never
 * feed a previous projection back into the next one. */
export function clangdCmakeBaseCommands(commands) {
  return commands.filter((entry) => {
    if (!/\.(?:h|hh|hpp|hxx)$/u.test(entry.file ?? "")) return true;
    if (typeof entry.command === "string" && /(?:^|\s)-x\s+c\+\+-header(?:\s|$)/u.test(entry.command))
      return false;
    if (Array.isArray(entry.arguments)) {
      const at = entry.arguments.indexOf("-x");
      if (at >= 0 && entry.arguments[at + 1] === "c++-header") return false;
    }
    return true;
  });
}

function quoteCompilerArgument(value) {
  return /^[\w+./:=,-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function clangdCommandWithNativeArguments(entry, nativeArguments) {
  if (!nativeArguments.length) return entry;
  // Compare decoded command words, keeping the original quoting and command
  // representation intact for the generated header contexts and compiler audit.
  const words = (command) =>
    [...command.matchAll(/(?:[^\s'"\\]+|"(?:[^"\\]|\\.)*"|'[^']*'|\\.)+/gu)].map(([word]) =>
      word.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/gu, (_match, double, single, escaped) =>
        double !== undefined ? double.replace(/\\(["\\$`])/gu, "$1") : (single ?? escaped),
      ),
    );
  const missing = (existing) =>
    existing.some((_, at) => nativeArguments.every((value, offset) => existing[at + offset] === value))
      ? []
      : nativeArguments;
  const commandSuffix = entry.command ? missing(words(entry.command)).map(quoteCompilerArgument) : [];
  const argvSuffix = entry.arguments ? missing(entry.arguments) : [];
  return {
    ...entry,
    ...(commandSuffix.length ? { command: entry.command + " " + commandSuffix.join(" ") } : {}),
    ...(argvSuffix.length ? { arguments: [...entry.arguments, ...argvSuffix] } : {}),
  };
}

export function cmakeSubprojectEntries(config, snapshot) {
  const entries = config.cmakeSubprojects ?? [];
  if (!Array.isArray(entries)) throw Error("clangd cmakeSubprojects must be an array");
  return entries.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some(
        (name) => !["source", "build", "cmakeArgs", "generateTargets"].includes(name),
      ) ||
      (entry.cmakeArgs !== undefined &&
        (!Array.isArray(entry.cmakeArgs) || entry.cmakeArgs.some((item) => typeof item !== "string"))) ||
      (entry.generateTargets !== undefined &&
        (!Array.isArray(entry.generateTargets) ||
          !entry.generateTargets.length ||
          new Set(entry.generateTargets).size !== entry.generateTargets.length ||
          entry.generateTargets.some(
            (item) => typeof item !== "string" || !/^[A-Za-z0-9_.+-]+$/u.test(item),
          )))
    )
      throw Error("invalid frozen CMake subproject rule");
    relativePath(entry.source, "CMake subproject source");
    relativePath(entry.build, "CMake subproject build");
    if (!snapshot.files[path.posix.join(entry.source, "CMakeLists.txt")])
      throw Error(`frozen CMake subproject is missing: ${entry.source}`);
    return entry;
  });
}

export function cmakeArchiveEntries(config, snapshot) {
  const entries = config.cmakeArchives ?? [];
  if (!Array.isArray(entries)) throw Error("clangd cmakeArchives must be an array");
  const targets = new Set();
  return entries.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some((name) => !["source", "target", "stripComponents"].includes(name))
    )
      throw Error("invalid frozen CMake archive rule");
    relativePath(entry.source, "CMake archive source");
    relativePath(entry.target, "CMake archive target");
    if (
      !Number.isSafeInteger(entry.stripComponents) ||
      entry.stripComponents < 0 ||
      entry.stripComponents > 32
    )
      throw Error("CMake archive stripComponents must be an integer from 0 to 32");
    if (!snapshot.files[entry.source]) throw Error(`frozen CMake archive is missing: ${entry.source}`);
    if (targets.has(entry.target)) throw Error(`duplicate frozen CMake archive target: ${entry.target}`);
    targets.add(entry.target);
    return entry;
  });
}

async function extractCmakeArchive(archive, entry, buildRoot) {
  const listing = (await run("tar", ["-tf", archive], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 })).stdout
    .split("\n")
    .filter(Boolean);
  if (!listing.length) throw Error(`frozen CMake archive is empty: ${entry.source}`);
  for (const name of listing) {
    const normalized = path.posix.normalize(name);
    if (path.posix.isAbsolute(name) || normalized === ".." || normalized.startsWith("../"))
      throw Error(`unsafe path in frozen CMake archive ${entry.source}: ${name}`);
  }
  await run(
    "tar",
    [
      "-xf",
      archive,
      `--strip-components=${entry.stripComponents}`,
      "--no-same-owner",
      "--no-same-permissions",
      "-C",
      buildRoot,
    ],
    { timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
  );
}

async function archiveInventory(root) {
  if (!(await lstat(root)).isDirectory()) return null;
  const files = [];
  async function inspect(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) {
        if (!(await inspect(file))) return false;
      } else if (item.isFile()) files.push([path.relative(root, file), digest(await readFile(file))]);
      else return false;
    }
    return true;
  }
  if (!(await inspect(root)) || !files.length) return null;
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { files, identity: keyOf(files) };
}

// A warm configure may overlap an earlier reader. Re-extract off to the
// side only on a miss. A receipt lost during a crash or upgrade alone must
// not replace identical live headers.
async function prepareCmakeArchives(workspace, build, config, snapshot) {
  const roots = [];
  for (const entry of cmakeArchiveEntries(config, snapshot)) {
    const archive = path.join(workspace, entry.source);
    const sourceRoot = path.join(workspace, entry.target);
    const buildRoot = path.join(build, "frozen-archives", entry.target);
    const hash = snapshot.files[entry.source].hash;
    const marker = path.join(build, "airi-archive-" + keyOf(entry, hash) + ".sha256");
    await mkdir(sourceRoot, { recursive: true });
    const optional = (error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    };
    let inventory = await archiveInventory(buildRoot).catch(optional);
    if (!inventory || (await readFile(marker, "utf8").catch(optional)) !== inventory.identity) {
      if (digest(await readFile(archive)) !== hash)
        throw Error("frozen CMake archive changed: " + entry.source);
      await mkdir(path.dirname(buildRoot), { recursive: true });
      const stage = await mkdtemp(buildRoot + ".stage-");
      try {
        await extractCmakeArchive(archive, entry, stage);
        const extracted = await archiveInventory(stage);
        if (!extracted) throw Error("invalid or empty frozen CMake archive: " + entry.source);
        if (extracted.identity !== inventory?.identity) {
          await rm(buildRoot, { recursive: true, force: true });
          await rename(stage, buildRoot);
        }
        inventory = extracted;
        await atomicWrite(marker, inventory.identity);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
    const inputs = inventory.files.map(([name, hash]) => [path.join(buildRoot, name), hash]);
    roots.push({ sourceRoot, buildRoot, inputs });
  }
  return roots;
}

export function generatedProtoOutputs(config, snapshot) {
  const rules = config.generatedProtos ?? [];
  if (!Array.isArray(rules)) throw Error("clangd generatedProtos must be an array");
  const outputs = [];
  for (const rule of rules) {
    if (
      !rule ||
      typeof rule !== "object" ||
      Array.isArray(rule) ||
      Object.keys(rule).some((name) => !["from", "to", "includeRoot"].includes(name))
    )
      throw Error("invalid frozen protobuf generation rule");
    relativePath(rule.from, "protobuf source");
    relativePath(rule.to, "protobuf output directory");
    if (rule.includeRoot !== undefined) relativePath(rule.includeRoot, "protobuf include root");
    if (!rule.from.endsWith(".proto") || !snapshot.files[rule.from])
      throw Error(`frozen protobuf source is missing: ${rule.from}`);
    const sourceName = rule.includeRoot
      ? path.posix.relative(rule.includeRoot, rule.from)
      : path.posix.basename(rule.from);
    if (!sourceName || sourceName.startsWith("../"))
      throw Error(`frozen protobuf source is outside its include root: ${rule.from}`);
    const stem = sourceName.slice(0, -".proto".length);
    for (const extension of [".pb.h", ".pb.cc"]) outputs.push(path.posix.join(rule.to, stem + extension));
  }
  if (new Set(outputs).size !== outputs.length) throw Error("duplicate frozen protobuf output");
  return outputs;
}

async function generateFrozenProtos(workspace, build, config, snapshot) {
  const rules = config.generatedProtos ?? [];
  if (!rules.length) return;
  const protoc = config.protocCommand ?? "/usr/local/bin/protoc";
  if (typeof config.protocVersion !== "string" || !config.protocVersion)
    throw Error("frozen protobuf generation needs an exact protocVersion");
  const version = (await run(protoc, ["--version"], { timeout: 10000 })).stdout.trim();
  if (version !== config.protocVersion)
    throw Error(`protoc version mismatch: expected ${config.protocVersion}, got ${version}`);
  for (const rule of rules) {
    const source = path.join(workspace, rule.from);
    const bytes = await readFile(source);
    if (digest(bytes) !== snapshot.files[rule.from].hash)
      throw Error(`frozen protobuf source changed: ${rule.from}`);
    const destination = path.join(build, rule.to);
    const includeRoot = rule.includeRoot ? path.join(workspace, rule.includeRoot) : path.dirname(source);
    await mkdir(destination, { recursive: true });
    await run(protoc, ["--cpp_out", destination, "-I", includeRoot, source], {
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
}

/** CMake lists protobuf translation units after configure, before its build
 * targets have generated them. Fill those paths from the verified protoc
 * outputs when a declaration names the file unambiguously. */
async function materializeCmakeProtos(build, commands, declaredOutputs) {
  if (!declaredOutputs.length) return;
  for (const target of clangdGeneratedReaderPaths({ build, commands })) {
    const matching = declaredOutputs.filter((name) => path.basename(name) === path.basename(target));
    if (matching.length !== 1) continue;
    const source = path.join(build, matching[0]);
    if (source === target) continue;
    const directory = path.dirname(target);
    await mkdir(directory, { recursive: true });
    if ((await realpath(directory)) !== directory)
      throw Error("generated protobuf output directory escapes frozen build: " + directory);
    await copyFile(source, target, constants.COPYFILE_EXCL).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
}

export function frozenHeaderEntries(config, snapshot) {
  const exports = config.headerExports ?? [];
  if (!Array.isArray(exports)) throw Error("clangd headerExports must be an array");
  const installed = new Map();
  for (const rule of exports) {
    if (
      !rule ||
      typeof rule !== "object" ||
      Array.isArray(rule) ||
      Object.keys(rule).some((name) => !["from", "to", "tree"].includes(name)) ||
      (rule.tree !== undefined && rule.tree !== true)
    )
      throw Error("invalid frozen header export rule");
    relativePath(rule.from, "header export source");
    relativePath(rule.to, "header export destination");
    const names = rule.tree
      ? Object.keys(snapshot.files)
          .filter((name) => name.startsWith(rule.from + "/") && /\.(?:h|hpp)$/u.test(name))
          .sort()
      : [rule.from];
    if (!names.length) throw Error(`frozen header export is empty: ${rule.from}`);
    for (const name of names) {
      const entry = snapshot.files[name];
      if (!entry) throw Error(`frozen header export is missing: ${name}`);
      const destination = rule.tree ? path.posix.join(rule.to, name.slice(rule.from.length + 1)) : rule.to;
      relativePath(destination, "header export destination");
      if (installed.has(destination)) throw Error(`duplicate frozen header export: ${destination}`);
      installed.set(destination, name);
    }
  }
  return [...installed];
}

/** Reproduce a dependency's CMake header-install projection without compiling its archives. */
async function exportFrozenHeaders(workspace, build, config, snapshot) {
  const installed = {};
  for (const [destination, name] of frozenHeaderEntries(config, snapshot)) {
    const bytes = await readFile(path.join(workspace, name));
    if (digest(bytes) !== snapshot.files[name].hash) throw Error(`frozen header export changed: ${name}`);
    await publishOperand(path.join(build, destination), bytes);
    installed[destination] = snapshot.files[name].hash;
  }
  return installed;
}

const lineCache = new WeakMap();
function positionByte(file, position) {
  let table = lineCache.get(file);
  if (!table) {
    table = new SourcePositions(file.text);
    lineCache.set(file, table);
  }
  try {
    return table.offset(position?.line, position?.character);
  } catch {
    return null;
  }
}

/** Convert an LSP selection to an exact UTF-8 location in the frozen Git snapshot. */
export function frozenFileLocation(name, range, snapshot, files) {
  if (!range?.start || !range?.end) return null;
  if (name.startsWith("../") || name === ".." || path.isAbsolute(name) || !snapshot.files[name]) return null;
  const file = files[name];
  if (!file) return null;
  const start = positionByte(file, range.start),
    end = positionByte(file, range.end);
  // LSP permits point locations (e.g. an implicit declaration at a macro site).
  // Preserve the exact cursor; an empty range is not a coordinate error.
  return start === null || end === null || end < start ? null : { file: name, start, end };
}

export async function clangdCmakeCommand(config) {
  if (config.cmakeCommand === undefined) return "cmake";
  if (
    !path.isAbsolute(config.cmakeCommand) ||
    !/^[a-f0-9]{64}$/u.test(config.cmakeSha256 ?? "") ||
    digest(await readFile(config.cmakeCommand)) !== config.cmakeSha256
  )
    throw Error("clangd CMake executable is not authenticated by its locked digest");
  return config.cmakeCommand;
}

export function clangdBuildCommand(config) {
  return config.buildSystem === "bazel" ? bazelCommand(config) : clangdCmakeCommand(config);
}

export function clangdCmakeSource(config, snapshot) {
  const source = config.cmakeSource ?? ".";
  if (source !== ".") relativePath(source, "clangd CMake source");
  const name = source === "." ? "CMakeLists.txt" : source + "/CMakeLists.txt";
  if (!snapshot.files?.[name]?.hash)
    throw Error("clangd CMake source is not in the frozen snapshot: " + name);
  return source;
}

// Preserve the command-only entry point for callers outside collection.
export async function configureClangdWorkspace(...args) {
  return (await prepareClangdWorkspace(...args)).commands;
}

async function restoreBazelDatabase(build, marker, configuration, headers) {
  try {
    const record = JSON.parse(await readFile(marker, "utf8"));
    if (record.configuration !== configuration || !record.inputs) return;
    const bytes = await readFile(path.join(build, "compile_commands.json"));
    if (
      digest(bytes) !== record.database ||
      digest(await readFile(path.join(build, "bazel-input-roots.json"))) !== record.roots
    )
      return;
    for (const [name, hash] of headers) if (digest(await readFile(path.join(build, name))) !== hash) return;
    const commands = JSON.parse(bytes);
    const bazelInputs = await bazelCompilationInputs(build, commands, record.inputs);
    if (bazelInputs) return { commands, bazelInputs };
  } catch (error) {
    if (!(error instanceof SyntaxError) && !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
  }
}

export async function prepareClangdWorkspace(workspace, build, config, snapshot, cmakeVersionOverride) {
  await mkdir(path.dirname(build), { recursive: true });
  const parent = await realpath(path.dirname(build));
  build = path.join(parent, path.basename(build));
  const release = await acquireCommandInputLock(build + ".configuration.lock");
  try {
    const entry = await lstat(build).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (entry && !entry.isDirectory()) await rm(build, { force: true });
    if (config.buildSystem === "bazel") {
      const workspaceRoot = await realpath(workspace);
      // A frozen project needs the compiler actions, not a live Bazel server.
      // Re-open the real include roots and seal every generated input even on
      // a hit. Re-run build/aquery whenever any of these operands changed.
      const marker = path.join(build, "airi-bazel-configuration.json");
      const configuration = keyOf(
        "frozen-bazel-actions/1",
        workspaceRoot,
        build,
        clangdConfigurationKey(snapshot, config, cmakeVersionOverride ?? null),
        CLANGD_COMMAND_PROJECTION,
        config.sha256,
        config.nativeToolchain,
        process.platform,
        process.arch,
        [
          "PATH",
          "CC",
          "CXX",
          "CFLAGS",
          "CXXFLAGS",
          "BAZEL_COMPILER",
          "BAZEL_LINKOPTS",
          "BAZEL_LINKLIBS",
          "JAVA_HOME",
        ].map((name) => [name, process.env[name] ?? null]),
      );
      const headers = frozenHeaderEntries(config, snapshot).map(([to, from]) => [
        to,
        snapshot.files[from].hash,
      ]);
      const restored = await restoreBazelDatabase(build, marker, configuration, headers);
      if (restored) return restored;
      const commands = await configureBazelWorkspace(workspaceRoot, build, config, snapshot);
      const { normalized } = await prepareClangdHeaderCommands(
        commands,
        config,
        snapshot,
        workspaceRoot,
        build,
      );
      const aliases = new Map(
        frozenHeaderEntries(config, snapshot).map(([to, from]) => [
          path.join(workspaceRoot, from),
          path.join(build, to),
        ]),
      );
      await exportFrozenHeaders(workspaceRoot, build, config, snapshot);
      const projectHeaderAlias = (entry) => {
        const file = aliases.get(entry.file);
        if (!file) return entry;
        const operand = JSON.stringify(entry.file);
        if (!entry.command?.endsWith(operand))
          throw Error("Bazel header export requires a matching header command: " + entry.file);
        const prefix = entry.command.slice(0, -operand.length);
        return {
          ...entry,
          file,
          command: `${prefix}-iquote ${JSON.stringify(path.dirname(entry.file))} ${JSON.stringify(file)}`,
        };
      };
      const nativeArguments = config.nativeToolchain?.compileArguments ?? [];
      const projected = normalized.map((entry) =>
        clangdCommandWithNativeArguments(projectHeaderAlias(entry), nativeArguments),
      );
      const bytes = JSON.stringify(projected);
      await publishOperand(path.join(build, "compile_commands.json"), bytes);
      const bazelInputs = await bazelCompilationInputs(build, projected);
      await atomicWrite(
        marker,
        JSON.stringify({
          configuration,
          database: digest(bytes),
          inputs: bazelInputs.identity,
          roots: digest(await readFile(path.join(build, "bazel-input-roots.json"))),
        }),
      );
      return { commands: projected, bazelInputs };
    }
    return await configureClangdWorkspaceOwned(workspace, build, config, snapshot, cmakeVersionOverride);
  } finally {
    await release();
  }
}

// Only the forced includes retained after standalone selection are compiler
// operands. A stale context from a rejected candidate must not enter the seal.
async function cmakeContextInputs(build, commands) {
  const directory = path.join(build, "airi-header-contexts");
  const paths = new Set();
  for (const { command } of commands) {
    if (!command?.includes("airi-header-contexts")) continue;
    for (const [, quoted] of command.matchAll(/(?:^|\s)-include ("(?:[^"\\]|\\.)*")/gu)) {
      const file = JSON.parse(quoted);
      if (path.dirname(file) === directory) paths.add(file);
    }
  }
  const inputs = [];
  for (const file of paths) {
    if (!(await lstat(file)).isFile()) return null;
    inputs.push([file, digest(await readFile(file))]);
  }
  return inputs;
}

async function configureClangdWorkspaceOwned(workspace, build, config, snapshot, cmakeVersionOverride) {
  if (config.buildSystem !== "cmake") throw Error("clangd provider needs an explicit CMake build system");
  const configuredEnvironment = config.cmakeEnvironment ?? {};
  const buildEnvironmentKeys = [
    "CC",
    "CXX",
    "CFLAGS",
    "CXXFLAGS",
    "CPPFLAGS",
    "LDFLAGS",
    "CMAKE_PREFIX_PATH",
    "PKG_CONFIG_PATH",
  ];
  if (
    !configuredEnvironment ||
    typeof configuredEnvironment !== "object" ||
    Array.isArray(configuredEnvironment) ||
    Object.entries(configuredEnvironment).some(
      ([name, value]) =>
        !buildEnvironmentKeys.includes(name) || typeof value !== "string" || value.includes("\0"),
    )
  )
    throw Error("invalid explicit CMake build environment");
  const buildEnvironment = { ...process.env };
  for (const name of buildEnvironmentKeys) delete buildEnvironment[name];
  Object.assign(buildEnvironment, configuredEnvironment);
  await mkdir(build, { recursive: true });
  const source = clangdCmakeSource(config, snapshot);
  let sourceRoot = path.resolve(workspace, source);
  // Frozen command inputs deliberately address the shared derived cache through
  // a runtime alias. Authenticate descendants relative to the canonical owned
  // workspace, not the spelling of that alias; a source symlink still fails.
  const ownedRoot = await realpath(workspace);
  if (
    (await realpath(sourceRoot)) !== path.resolve(ownedRoot, source) ||
    (!sourceRoot.startsWith(workspace + path.sep) && sourceRoot !== workspace)
  )
    throw Error("clangd CMake source escapes its immutable workspace");
  // Runtime snapshot aliases are disposable, while this derived workspace and
  // compile database are shared. Never persist an alias in CMake, LSP URIs or
  // checkpoints: it can disappear or change between identical warm runs.
  workspace = ownedRoot;
  build = await realpath(build);
  sourceRoot = path.resolve(workspace, source);
  // CMake persists absolute source/build paths. An imported or moved derived
  // directory is not usable state; reconstruct it under the configuration lock
  // before reading archives, generated headers or background-index shards.
  const savedCache = await readFile(path.join(build, "CMakeCache.txt"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (savedCache) {
    const location = (name) =>
      savedCache
        .split(/\r?\n/u)
        .find((line) => line.startsWith(name + ":INTERNAL="))
        ?.split("=")
        .slice(1)
        .join("=");
    if (location("CMAKE_HOME_DIRECTORY") !== sourceRoot || location("CMAKE_CACHEFILE_DIR") !== build) {
      await rm(build, { recursive: true, force: true });
      await mkdir(build, { recursive: true });
    }
  }
  const database = path.join(build, "compile_commands.json");
  const marker = path.join(build, "airi-clangd-configuration.json");
  const cmake = await clangdCmakeCommand(config);
  const generator = await authenticateClangdProtobufGenerator(config);
  const generatorArgs = clangdCmakeProtobufArgs(config, config.cmakeArgs ?? []);
  const cmakeVersion =
    cmakeVersionOverride ?? (await run(cmake, ["--version"], { timeout: 10000 })).stdout.split("\n")[0];
  // The source snapshot already includes CMake inputs. Projection ranges do not
  // affect the project database, so changing them must not rerun CMake or
  // regenerate headers and invalidate clangd's persistent background index.
  const configuration = clangdConfigurationKey(snapshot, config, cmakeVersion);
  const expectedProtos = generatedProtoOutputs(config, snapshot);
  const subprojects = cmakeSubprojectEntries(config, snapshot);
  const archiveRoots = await prepareCmakeArchives(workspace, build, config, snapshot);
  const headers = Object.fromEntries(
    frozenHeaderEntries(config, snapshot).map(([name, source]) => [name, snapshot.files[source].hash]),
  );
  const frozenInclude = snapshot.frozenHeaders ? path.join(workspace, ".toolchain/include") : null;
  if (frozenInclude) {
    // These headers are already indexed through the production translation
    // units. Their explicit commands exist only for accurate on-demand ASTs;
    // treating every header as another background-index root duplicates work.
    const configDirectory = path.join(clangdConfigHome(build), "clangd");
    await mkdir(configDirectory, { recursive: true });
    await publishOperand(path.join(configDirectory, "config.yaml"), clangdToolchainConfig(workspace));
  }
  const finish = (commands, contexts, protos) => ({
    commands,
    bazelInputs: null,
    contextInputs: [...contexts, ...archiveRoots.flatMap((root) => root.inputs)],
    generatedInputs: new Map(Object.entries(protos).map(([name, hash]) => [path.join(build, name), hash])),
  });
  async function configure(build) {
    const configureEnvironment = { ...buildEnvironment, GIT_CEILING_DIRECTORIES: path.dirname(workspace) };
    const runCmake = (args, env = process.env) => runCommand(cmake, args, env, { signal: config.signal });
    await runCmake(
      [
        "-S",
        sourceRoot,
        "-B",
        build,
        "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON",
        ...(config.cmakeArgs ?? []),
        ...generatorArgs,
      ],
      configureEnvironment,
    );
    await verifyClangdCmakeProtobufBinding(build, generator?.identity);
    if (config.generateTarget)
      await runCmake(["--build", build, "--target", config.generateTarget, "-j", String(clangdBuildJobs())]);
    await exportFrozenHeaders(workspace, build, config, snapshot);
    await generateFrozenProtos(workspace, build, config, snapshot);
    let commands = JSON.parse(await readFile(path.join(build, "compile_commands.json"), "utf8"));
    for (const entry of subprojects) {
      const subBuild = path.join(build, entry.build);
      await runCmake(
        [
          "-S",
          path.join(workspace, entry.source),
          "-B",
          subBuild,
          "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON",
          ...(entry.cmakeArgs ?? []),
          ...clangdCmakeProtobufArgs(config, entry.cmakeArgs ?? []),
        ],
        configureEnvironment,
      );
      await verifyClangdCmakeProtobufBinding(subBuild, generator?.identity);
      if (entry.generateTargets?.length)
        await runCmake([
          "--build",
          subBuild,
          "--target",
          ...entry.generateTargets,
          "-j",
          String(clangdBuildJobs()),
        ]);
      const nested = JSON.parse(await readFile(path.join(subBuild, "compile_commands.json"), "utf8"));
      if (!Array.isArray(nested) || !nested.length)
        throw Error(`clangd CMake subproject compile database is empty: ${entry.source}`);
      commands.push(...nested);
    }
    if (!Array.isArray(commands) || !commands.length) throw Error("clangd compile database is empty");
    commands = clangdCmakeBaseCommands(commands);
    if (!commands.length) throw Error("clangd CMake database contains only stale synthetic headers");
    await materializeCmakeProtos(build, commands, expectedProtos);
    await generator?.verify();
    return commands;
  }
  const nativePaths = (commands) =>
    clangdGeneratedReaderPaths({ build, commands, declaredOutputs: expectedProtos });
  const generatedHashes = async (commands) => {
    const hashes = {};
    for (const file of nativePaths(commands)) {
      if ((await realpath(file)) !== file)
        throw Error("generated protobuf path escapes frozen build: " + file);
      hashes[path.relative(build, file)] = digest(await readFile(file));
    }
    return hashes;
  };
  // Older receipts omit CMake target outputs. Even without a usable
  // database Make can consider a truncated, newer file up to date. Get
  // both the output names and bytes from a clean run of the same targets.
  async function restoreGenerated() {
    const stage = await mkdtemp(build + ".protos-");
    try {
      const commands = await configure(stage);
      const outputs = clangdGeneratedReaderPaths({ build: stage, commands, declaredOutputs: expectedProtos });
      for (const generated of outputs) {
        const file = path.join(build, path.relative(stage, generated));
        await mkdir(path.dirname(file), { recursive: true });
        if (
          (await realpath(generated)) !== generated ||
          (await realpath(path.dirname(file))) !== path.dirname(file)
        )
          throw Error("generated protobuf output escapes frozen build: " + file);
        await publishOperand(file, await readFile(generated));
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  let restored;
  try {
    const [saved, bytes] = await Promise.all([readFile(marker, "utf8"), readFile(database)]);
    const record = JSON.parse(saved);
    if (
      record?.configuration === configuration &&
      record.workspace === workspace &&
      record.build === build &&
      canonical(record.protobufGenerator ?? null) === canonical(generator?.identity ?? null) &&
      record.commandProjection === CLANGD_COMMAND_PROJECTION &&
      record.digest === digest(bytes) &&
      record.headers &&
      canonical(record.headers) === canonical(headers)
    ) {
      const commands = JSON.parse(bytes);
      if (Array.isArray(commands) && commands.length) restored = { commands, record };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
  }
  if (restored) {
    const { commands, record } = restored;
    await generator?.verify();
    await exportFrozenHeaders(workspace, build, config, snapshot);
    const missing = (error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    };
    let contexts = await cmakeContextInputs(build, commands).catch(missing);
    let protos = await generatedHashes(commands).catch(missing);
    let changed = false;
    if (!contexts || (record.contexts ?? keyOf([])) !== keyOf(contexts)) {
      // Old databases have no context receipt. Re-project from the
      // frozen sources without replacing the selected command database.
      appendHeaderContextCommands(clangdCmakeBaseCommands(commands), config, snapshot, workspace, build);
      contexts = await cmakeContextInputs(build, commands);
      if (!contexts || (record.contexts && keyOf(contexts) !== record.contexts))
        throw Error("could not restore frozen header contexts");
      changed = true;
    }
    if (!protos || !record.protos || canonical(protos) !== canonical(record.protos)) {
      await restoreGenerated();
      protos = await generatedHashes(commands);
      changed = true;
    }
    if (changed) await atomicWrite(marker, JSON.stringify({ ...record, contexts: keyOf(contexts), protos }));
    return finish(commands, contexts, protos);
  }
  if (generator && (existsSync(database) || existsSync(path.join(build, "CMakeCache.txt"))))
    await restoreGenerated();
  const commands = await configure(build);
  // CMake embeds build clock and host in every entry. They do not alter symbol
  // semantics but would invalidate clangd's on-disk index on each prebuild.
  const stable = (value) =>
    value
      .replace(/-DBUILD_HOST=\\?"[^" ]+\\?"/gu, '-DBUILD_HOST=\\"frozen\\"')
      .replace(/-DBUILD_TIME=\\?"[^" ]+\\?"/gu, '-DBUILD_TIME=\\"frozen\\"')
      .replace(/-DGIT_COMMIT=\\?"[^" ]*\\?"/gu, `-DGIT_COMMIT=\\"${snapshot.revision.slice(0, 8)}\\"`)
      .replace(/-DGIT_BRANCH=\\?"[^" ]*\\?"/gu, '-DGIT_BRANCH=\\"detached\\"')
      .replace(/-DGIT_TAG=\\?"[^" ]*\\?"/gu, '-DGIT_TAG=\\"historical\\"');
  const frozenArchivePath = (value) =>
    archiveRoots.reduce((rewritten, entry) => rewritten.split(entry.sourceRoot).join(entry.buildRoot), value);
  const normalizedBase = commands.map((entry) => ({
    ...entry,
    ...(entry.command
      ? {
          command: frozenInclude
            ? frozenArchivePath(stable(entry.command)).replace(
                /^(\S+)/u,
                `$1 -I${JSON.stringify(frozenInclude)}`,
              )
            : frozenArchivePath(stable(entry.command)),
        }
      : {}),
    ...(entry.arguments
      ? {
          arguments: frozenInclude
            ? [
                entry.arguments[0],
                `-I${frozenInclude}`,
                ...entry.arguments.slice(1).map((value) => frozenArchivePath(stable(value))),
              ]
            : entry.arguments.map((value) => frozenArchivePath(stable(value))),
        }
      : {}),
  }));
  const { normalized, headerPreflight } = await prepareClangdHeaderCommands(
    normalizedBase,
    config,
    snapshot,
    workspace,
    build,
    config.nativeToolchain?.compileArguments ?? [],
  );
  const bytes = JSON.stringify(normalized);
  const protos = await generatedHashes(normalized);
  const contexts = await cmakeContextInputs(build, normalized);
  if (!contexts) throw Error("invalid generated CMake header context");
  await publishOperand(database, bytes);
  await generator?.verify();
  await atomicWrite(
    marker,
    JSON.stringify({
      configuration,
      workspace,
      build,
      protobufGenerator: generator?.identity ?? null,
      commandProjection: CLANGD_COMMAND_PROJECTION,
      digest: digest(bytes),
      contexts: keyOf(contexts),
      headers,
      protos,
      headerPreflight,
    }),
  );
  return finish(normalized, contexts, protos);
}

async function prepareClangdHeaderCommands(
  normalizedBase,
  config,
  snapshot,
  workspace,
  build,
  nativeArguments = [],
) {
  const automaticCandidates = new Map();
  const withNativeArguments = (entry) => clangdCommandWithNativeArguments(entry, nativeArguments);
  let normalized = productionCommands(
    appendHeaderContextCommands(normalizedBase, config, snapshot, workspace, build, automaticCandidates),
    workspace,
  ).map(withNativeArguments);
  let headerPreflight = { candidates: 0, selected: 0, retained: 0, lanes: 0 };
  const eligibleCandidates = new Map();
  for (const entry of normalized) {
    const file = path.resolve(entry.file);
    const candidate = automaticCandidates.get(file);
    if (!candidate || eligibleCandidates.has(file)) continue;
    // An inferred owner may contribute no forced includes. If both outcomes
    // emit identical commands there is no context decision for clangd to make.
    // Inspect every command for the same file until a distinct one is found.
    const standalone = withNativeArguments(candidate.standalone);
    if (JSON.stringify(entry) !== JSON.stringify(standalone))
      eligibleCandidates.set(file, { ...candidate, standalone });
  }
  // Start large generated headers early so a single long clangd --check
  // cannot keep the rest of the pool idle at the end of preflight.
  const candidateFiles = [...eligibleCandidates.keys()]
    .map((file) => path.relative(workspace, file).split(path.sep).join("/"))
    .sort((a, b) => (snapshot.files[b]?.bytes ?? 0) - (snapshot.files[a]?.bytes ?? 0));
  if (candidateFiles.length) {
    const trial = normalized.map((entry) => {
      const candidate = eligibleCandidates.get(path.resolve(entry.file));
      return candidate?.standalone ?? entry;
    });
    const started = Date.now();
    const report = await auditClangdCommands({
      workspace,
      database: build,
      trial,
      files: candidateFiles,
      command: config.command ?? defaultClangdCommand,
      checkLocations: !compileOnlyPreflight(config),
      resourceDirectory: config.nativeToolchain?.resourceDirectory,
      timeoutMs: 60_000,
      onProgress: ({ completed, total }) => {
        if (completed === total || completed % 32 === 0)
          process.stderr.write(`[clangd:header-preflight] ${completed}/${total}\n`);
      },
    });
    const selection = applyStandaloneHeaderAudit(normalized, eligibleCandidates, report, workspace);
    normalized = selection.commands;
    headerPreflight = {
      candidates: candidateFiles.length,
      selected: selection.selected,
      retained: selection.retained,
      lanes: report.lanes,
      durationMs: Date.now() - started,
    };
    process.stderr.write(
      `[clangd:header-preflight] selected ${selection.selected} standalone, retained ${selection.retained} owner contexts in ${headerPreflight.durationMs}ms (${report.lanes} lanes)\n`,
    );
  }
  return { normalized, headerPreflight };
}

export function semanticCandidates(data, legend) {
  const out = [];
  let line = 0,
    column = 0;
  for (let i = 0; i < (data?.length ?? 0); i += 5) {
    line += data[i];
    column = data[i] ? data[i + 1] : column + data[i + 1];
    if (tokenKinds.has(legend[data[i + 3]]))
      out.push({ line, character: column, length: data[i + 2], kind: legend[data[i + 3]] });
  }
  return out;
}

/**
 * Capture only exact, compiler-proven relations. Unresolved/system/generated
 * targets are counted as omissions; they never become guessed navigation edges.
 */
export async function runClangdPartial({ cache, snapshot, selected, config, onProgress = () => {} }) {
  const { runScopedClangd } = await import("./symbols-clangd-scoped.mjs");
  return runScopedClangd({ cache, snapshot, selected, config, onProgress });
}
