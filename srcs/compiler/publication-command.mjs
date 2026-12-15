/** Serialize publication with output commits. Authored files remain editable. */
import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { acquireReader } from "./storage/cache/disk-lifecycle.mjs";
import { fileURLToPath } from "node:url";
import { acquireBuildLock } from "../platform/build-lock.mjs";
import { acquireCommandInputLock } from "./command/inputs/command-acquisition-lock.mjs";
import { projectRootPath, projectConfig } from "../scripts/project-config.mjs";
import { deferMaintenance } from "./authoring/maintenance-task.mjs";
import { finishWithCleanup } from "./execution/diagnostics.mjs";
import { validatePublication } from "./publication/inputs/publication-committed-inputs.mjs";
import {
  documentPublicationOutput,
  documentPublicationLease,
} from "./publication/delivery/publication-output.mjs";
import { parseBuildOptions, requireBuildScope } from "./execution/build-options.mjs";
import { documentMode } from "../scripts/page/document-catalog.mjs";
import { runCompilerCli } from "./execution/diagnostics.mjs";
import { runPublicationProcess } from "./publication/delivery/publication-process.mjs";
import { digest } from "./storage/content-identity.mjs";
export { validatePublication } from "./publication/inputs/publication-committed-inputs.mjs";

/** Validate exactly the generation protected by the publication lease. This
 * consumes committed evidence; it never rechecks today's authored files. */
const runProcess = runPublicationProcess;
const publicationOwners = new WeakSet();

export function publicationScope(args) {
  const collections = [];
  const all = args.includes("--all");
  for (let i = 0; i < args.length; i++) {
    if (["--collection", "-c"].includes(args[i])) {
      const value = args[++i];
      if (!value?.trim() || value.startsWith("-")) throw Error("missing publication collection");
      collections.push(value);
    } else if (args[i].startsWith("--collection=")) {
      const value = args[i].slice("--collection=".length);
      if (!value.trim()) throw Error("missing publication collection");
      collections.push(value);
    }
  }
  if (all === Boolean(collections.length))
    throw Error("发布和资源清理须指定 --collection，或显式使用 --all；两者不能混用");
  return { all, collections: [...new Set(collections)].sort() };
}

export function validatePublicationBuildScope(options, args) {
  requireBuildScope(options);
  if (options.preContextCompatibility && !args.includes("--pre"))
    throw Error("--pre-allow-missing-context 只能与 PRE 发布一起使用");
  if (options.commentReview === "preview" && !args.includes("--pre"))
    throw Error("预发布构建必须使用 PRE=1 发布");
  const scope = publicationScope(args);
  if (
    Boolean(options.all) !== scope.all ||
    JSON.stringify(options.collections) !== JSON.stringify(scope.collections)
  )
    throw Error("构建与资源发布必须使用相同的集合范围");
}

export function publicationOutputRoot(args) {
  return path.join(
    projectRootPath,
    projectConfig.site.buildCacheDir,
    args.includes("--pre") ? "publication-pre" : "publication",
  );
}

/** A full body/native/delivery workflow orders one output's publications. */
export async function acquirePublicationLease(output) {
  output = path.resolve(output);
  const release = await acquireBuildLock(output + ".publication.lock");
  let owner, closing;
  owner = Object.freeze({
    output,
    release() {
      return (closing ??= (async () => {
        await release();
        publicationOwners.delete(owner);
      })());
    },
  });
  publicationOwners.add(owner);
  return owner;
}

/** Ordinary publication is one producer session. Loopback replaces only the
 * destination; the frozen compiler, output transaction and transfer are shared. */
export async function buildAndPublish({
  buildArgs = [],
  args = [],
  target,
  environment = process.env,
  build = async (argv) => (await import("./command-service-cli.mjs")).mainCommandService(argv),
} = {}) {
  const options = parseBuildOptions(buildArgs);
  validatePublicationBuildScope(options, args);
  if (options.documents?.length || options.verifyOnly)
    throw Error(
      "ordinary publication requires a collection build; document batches use their explicit publication entry",
    );
  target ??= { kind: environment.AIRI_LOCAL_PUBLICATION_SIMULATION ? "loopback" : "configured", args };
  if (
    (options.all && target.kind === "configured") ||
    args.some(
      (arg) => ["--force-upload", "--delete-target"].includes(arg) || arg.startsWith("--accepted-plan"),
    )
  )
    throw Error("全集合发布与独立发布操作使用已提交产物，请使用 make publish");
  const argv = [
    "build",
    ...buildArgs,
    "--audience",
    "publish",
    ...(args.includes("--pre") && !buildArgs.includes("--preview") ? ["--preview"] : []),
    ...(target.kind === "configured" && !args.includes("--dry-run")
      ? ["--version-authority", args.includes("--pre") ? "read" : "write"]
      : []),
  ];
  const before = environment.AIRI_PUBLICATION_REQUEST,
    beforeOutput = environment.AIRI_COMPILER_OUTPUT_ROOT;
  environment.AIRI_COMPILER_OUTPUT_ROOT ??= publicationOutputRoot(args);
  environment.AIRI_PUBLICATION_REQUEST = JSON.stringify(target);
  let receipt;
  try {
    receipt = await build(argv);
  } finally {
    if (before === undefined) delete environment.AIRI_PUBLICATION_REQUEST;
    else environment.AIRI_PUBLICATION_REQUEST = before;
    if (beforeOutput === undefined) delete environment.AIRI_COMPILER_OUTPUT_ROOT;
    else environment.AIRI_COMPILER_OUTPUT_ROOT = beforeOutput;
  }
  const transfer = receipt?.publicationTransfer;
  if (!transfer) throw Error("compiler completed without the requested publication result");
  return {
    committed: transfer.committed === true,
    dryRun: transfer.dryRun === true,
    skipped: transfer.skipped ?? transfer.requests.PUT === 0,
    transfer,
  };
}

export async function publishCommand({
  namespace = "",
  force = false,
  args = [],
  root = projectRootPath,
  config = projectConfig,
  run = runProcess,
  lock = acquireBuildLock,
  maintenance = deferMaintenance,
  validate = validatePublication,
  semanticBatch,
  documentOutput,
  immutableOnly = false,
  onCaptured,
  publicationLease,
  validateSemanticBatch = async (...args) =>
    (await import("./publication/inputs/publication-semantic-batch.mjs")).validateCommittedSemanticBatch(
      ...args,
    ),
} = {}) {
  if (semanticBatch === undefined) publicationScope(args);
  if (
    !["", "pre/"].includes(namespace) ||
    args.includes("--pre") !== (namespace === "pre/") ||
    args.some((arg) => ["--delete-target"].includes(arg) || arg.startsWith("--accepted-plan"))
  )
    throw Error("invalid publication scope");
  if (
    semanticBatch !== undefined &&
    (namespace !== "pre/" || typeof semanticBatch !== "string" || !semanticBatch)
  )
    throw Error("semantic batch publication requires PRE and an explicit evidence file");
  if (documentOutput !== undefined) {
    if (!semanticBatch || namespace !== "pre/")
      throw Error(
        "document publication requires an explicit isolated output and accepted PRE semantic batch",
      );
    documentPublicationOutput(root, config.site.distRoot, documentOutput);
    config = { ...config, site: { ...config.site, distRoot: documentOutput } };
  }
  if (
    semanticBatch !== undefined &&
    args.some(
      (arg, index) =>
        ["--all", "--force-upload", "-c", "--collection"].includes(arg) ||
        arg.startsWith("--collection=") ||
        arg === "--compress=auto" ||
        (arg === "--compress" && args[index + 1] === "auto"),
    )
  )
    throw Error("semantic batch requires an exact upload scope without cleanup or probe writes");
  if (documentOutput === undefined)
    config = {
      ...config,
      site: {
        ...config.site,
        distRoot:
          process.env.AIRI_COMPILER_OUTPUT_ROOT ?? path.join(config.site.buildCacheDir, "publication"),
      },
    };
  const directory = path.join(root, config.site.buildCacheDir);
  const output = path.resolve(root, config.site.distRoot);
  // Publication slots use the same producer lease as their body and minimap
  // writers. The author output can keep compiling while this slot uploads.
  const outputLock =
    output === path.resolve(root, projectConfig.site.distRoot)
      ? path.join(directory, "build.lock")
      : documentPublicationLease(root, config.site.buildCacheDir, output);
  // Preserve publication order after the output writer is handed back to the
  // compiler. This lease serializes publishers only, never document builds.
  const releasePublisher =
    publicationOwners.has(publicationLease) && publicationLease.output === output
      ? async () => {}
      : await acquireBuildLock(output + ".publication.lock");
  let releaseOutput;
  const release = async () => {
    const owner = releaseOutput;
    if (owner) {
      await owner();
      releaseOutput = undefined;
    }
  };
  let committed = false,
    primary,
    releaseShared;
  let transportArgs = [],
    stampArgs = args;
  const execute = (argv, options) =>
    run(
      argv,
      root,
      {
        AIRI_COMPILER_OUTPUT_ROOT: output,
        AIRI_PUBLICATION_STAGE_ONLY: immutableOnly ? "1" : "0",
        ...(options ? { AIRI_PUBLICATION_HANDOFF_GENERATION: options.generation } : {}),
      },
      options,
    );
  const stamp = (operation) => [
    "srcs/ops/build_stamp.py",
    operation,
    "--role",
    "publish",
    "--namespace",
    namespace,
    ...(documentOutput !== undefined ? ["--document-output", documentOutput] : []),
    "--args=" + stampArgs.join(" "),
    ...(args.includes("--dry-run") && operation !== "decide" ? ["--dry-run"] : []),
  ];
  try {
    // The body build adopts this same slot and hands it back through the
    // waiting primitive; a live cooperating owner is a short wait, never a
    // failed publish. Only unreadable owner records remain fatal.
    releaseOutput = await acquireCommandInputLock(outputLock);
    const shared = path.join(directory, "compiler/shared");
    if (
      await lstat(shared).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      })
    )
      releaseShared = await acquireReader(shared, { purpose: "publication" });
    const ordinary = semanticBatch === undefined && documentOutput === undefined;
    const receipt = await validate(root, config, {
      documentBatch: documentOutput !== undefined,
      preview: namespace === "pre/",
      deferOwnership: ordinary,
    });
    const excludedDocuments = (receipt.documentScope?.documents ?? []).filter(
      (name) =>
        documentMode(
          receipt.publication.collections[path.posix.dirname(name)] ?? {},
          path.posix.basename(name),
        ) !== "publish",
    );
    if (excludedDocuments.length)
      return {
        committed: false,
        skipped: true,
        reason: "unpublished-documents",
        documents: excludedDocuments,
        dryRun: args.includes("--dry-run"),
      };
    const semanticAcceptance =
      semanticBatch === undefined
        ? undefined
        : await validateSemanticBatch(root, config, receipt, semanticBatch);
    if (semanticBatch !== undefined) {
      const proof = semanticAcceptance?.transport;
      if (
        !proof ||
        !/^[a-f0-9]{64}$/u.test(proof.sha256) ||
        typeof proof.path !== "string" ||
        path.isAbsolute(proof.path) ||
        proof.path.split("/").some((x) => !x || x === "." || x === "..") ||
        proof.namespace !== "pre/" ||
        proof.cleanup !== false
      )
        throw Error("semantic publication requires an accepted exact upload plan");
      transportArgs = [
        "--accepted-plan=" + path.join(root, proof.path),
        "--accepted-plan-sha256=" + proof.sha256,
      ];
      // A prior ordinary publication stamp cannot claim that this accepted
      // inventory was uploaded. Bind the exact plan digest into idempotence.
      stampArgs = [...args, "semantic-upload-plan=" + proof.sha256];
    }
    // Ordinary transfers compare the effective wire recipe at the destination.
    // A generation-only stamp may describe plaintext from an earlier off run
    // or a temporary failure of the anonymous gateway probe.
    if (!ordinary && !force) {
      const status = await execute(stamp("decide"));
      if (status === 0) {
        committed = !args.includes("--dry-run");
        return {
          committed,
          skipped: true,
          dryRun: !committed,
          ...(semanticAcceptance ? { semanticAcceptance } : {}),
        };
      }
      if (status !== 1) throw Error("publication admission failed: " + status);
    }
    if (!immutableOnly && (await execute(stamp("begin"))) !== 0)
      throw Error("publication preparation failed");
    let handedOff = false;
    const status = await execute(
      ["srcs/ops/upload_to_s3.py", ...args, ...transportArgs],
      ordinary
        ? {
            generation: receipt.generation,
            onCaptured: async (message) => {
              if (message.generation !== receipt.generation)
                throw Error("publication captured another output generation");
              await release();
              handedOff = true;
              await onCaptured?.(message);
            },
          }
        : undefined,
    );
    if (status !== 0) throw Error("publication upload failed: " + status);
    if (immutableOnly)
      return { committed: false, staged: !args.includes("--dry-run"), dryRun: args.includes("--dry-run") };
    committed = !args.includes("--dry-run");
    try {
      let stampCurrent = true;
      if (handedOff) {
        try {
          releaseOutput = await lock(outputLock);
        } catch (error) {
          if (error.code !== "BUILD_LOCK_HELD") throw error;
          stampCurrent = false;
        }
        if (stampCurrent) {
          const current = JSON.parse(
            await readFile(
              path.join(directory, "compiler", digest(output).slice(0, 16), "state.json"),
              "utf8",
            ),
          );
          stampCurrent = current.generation === receipt.generation;
        }
      }
      // Successful old bytes remain published when the author has already
      // compiled a successor. Never stamp that successor as uploaded.
      if (stampCurrent && (await execute(stamp("commit"))) !== 0)
        throw Error("publication stamp could not be saved");
    } catch (error) {
      if (!committed) throw error;
      await maintenance(directory, "publication-receipt", error, { namespace });
    }
    return { committed, dryRun: !committed, ...(semanticAcceptance ? { semanticAcceptance } : {}) };
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    await finishWithCleanup(primary, [...(releaseShared ? [releaseShared] : []), release, releasePublisher], {
      onFailure: committed
        ? (error) => maintenance(directory, "publication-lock-release", error, { namespace })
        : undefined,
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCompilerCli(async () => {
    const input = process.argv.slice(2),
      batch = input.filter((arg) => arg.startsWith("--semantic-batch="));
    if (input[0] === "--build") {
      const split = input.indexOf("--publish");
      if (split < 0) throw Error("publication build arguments require --publish");
      const result = await buildAndPublish({
        buildArgs: input.slice(1, split),
        args: input.slice(split + 1),
      });
      console.log(
        `[publish] committed=${result.committed}; ${result.skipped ? "unchanged" : result.dryRun ? "dry-run" : "uploaded"}`,
      );
    } else {
      const documents = input.filter((arg) => arg.startsWith("--document-output="));
      if (batch.length > 1 || documents.length > 1)
        throw Error("only one semantic batch/output may be published");
      const semanticBatch = batch[0]?.slice("--semantic-batch=".length);
      const documentOutput = documents[0]?.slice("--document-output=".length);
      const args = input.filter(
          (arg) => !arg.startsWith("--semantic-batch=") && !arg.startsWith("--document-output="),
        ),
        force = args[0] === "--stamp-force";
      if (force) args.shift();
      const namespace = args.includes("--pre") ? "pre/" : "";
      const result = await publishCommand({ namespace, force, args, semanticBatch, documentOutput });
      if (result.semanticAcceptance) console.log(JSON.stringify(result.semanticAcceptance));
      console.log(
        `[publish] committed=${result.committed}; ${result.skipped ? "unchanged" : result.dryRun ? "dry-run" : "uploaded"}`,
      );
    }
  });
}
