/** Session-facing tasks: leases are coordination, never correctness evidence. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { displayedFrozenTargets } from "../../source/verification/source-safety.mjs";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { maintainSources } from "./source-maintenance.mjs";
import {
  sourceMetadataPath,
  parseSourceMetadata,
  stringifySourceMetadata,
  sourceRanges,
} from "../../source/metadata/source-metadata.mjs";
import { referenceOwners, frozenRangeResolution } from "../../source/metadata/source-metadata-storage.mjs";
import { internalizeSourceBindings, implicitSourceUnits } from "../../source/bindings/source-implicit.mjs";
import { frozenSourceReader } from "../../source/metadata/source-metadata-files.mjs";
import { retireSourceReference } from "./source-reference-retirement.mjs";
import { supersedeSourceVersion } from "./source-version-supersession.mjs";
import { reviewSourceBuildContext } from "../../source/verification/source-build-context-review.mjs";
import { retireDeletedSource } from "./source-deletion-retirement.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { transferSourceReference } from "./source-reference-transfer.mjs";
import { legacyCompatibleSourceResolution } from "../../source/bindings/source-compilation-identity.mjs";
import {
  sourceTaskLeaseFile,
  withSourceLock,
  withSourceLocks,
  jsonFile,
  commitSources,
} from "./source-maintenance-store.mjs";

export async function nextSourceTasks(
  root,
  report,
  { owner, limit = 5, budget = 12000, cursor = 0, individual = false } = {},
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(budget) ||
    budget < 1024 ||
    budget > 1000000 ||
    !Number.isInteger(cursor) ||
    cursor < 0
  )
    throw Error("invalid task page bounds");
  return withSourceLock(root, "task-leases", async () => {
    const file = sourceTaskLeaseFile(root),
      leases = await jsonFile(file, {});
    const now = Date.now(),
      items = [];
    const grouped = new Map();
    for (const task of report.tasks) {
      const key = task.error && !individual ? task.reason + ":" + task.error.split("\n")[0] : task.id;
      const group = grouped.get(key) ?? [];
      group.push(task);
      grouped.set(key, group);
    }
    const queue = [...grouped.values()].sort((a, b) => b.length - a.length || a[0].id.localeCompare(b[0].id));
    const groups = {};
    for (const task of report.tasks) groups[task.reason] = (groups[task.reason] ?? 0) + 1;
    let bytes = 128,
      nextCursor = cursor;
    for (let i = cursor; i < queue.length && items.length < limit; i++) {
      const task = queue[i][0],
        previous = leases[task.id];
      if (previous?.expires > now && previous.owner !== owner && previous.fingerprint === task.fingerprint) {
        nextCursor = i + 1;
        continue;
      }
      const full = individual
        ? {
            id: task.id,
            document: task.document,
            inputHash: task.inputHash,
            reason: task.reason,
            ref: task.ref,
            allowed: task.allowed,
          }
        : { ...task, relatedCount: queue[i].length };
      const encoded = JSON.stringify(full);
      const available = budget - bytes - 600;
      if (available < 256) break;
      const item =
        Buffer.byteLength(encoded) <= available
          ? full
          : {
              id: task.id,
              document: task.document,
              inputHash: task.inputHash,
              reason: task.reason,
              relatedCount: queue[i].length,
              allowed: task.allowed,
              truncated: true,
              detailBytes: Buffer.byteLength(encoded),
              detail: "use next --task=" + task.id + " --offset=0 --budget=" + budget,
              error: task.error?.slice(0, 200),
            };
      if (owner) {
        const lease = {
          owner,
          token: previous?.owner === owner && previous.expires > now ? previous.token : randomUUID(),
          expires: now + 15 * 60000,
          fingerprint: task.fingerprint,
        };
        leases[task.id] = lease;
        item.lease = lease;
      }
      items.push(item);
      bytes += Buffer.byteLength(JSON.stringify(item));
      nextCursor = i + 1;
    }
    if (owner) await atomicWrite(file, JSON.stringify(leases));
    return {
      version: 3,
      total: report.tasks.length,
      groups,
      rootCauses: queue.length,
      items,
      nextCursor: nextCursor < queue.length ? nextCursor : null,
    };
  });
}

export function sourceTaskDetail(report, id, { offset = 0, budget = 12000 } = {}) {
  const task = report.tasks.find((item) => item.id === id);
  if (!task) throw Error("task no longer exists; refresh next");
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(budget) ||
    budget < 1024 ||
    budget > 1000000
  )
    throw Error("invalid detail bounds");
  const bytes = Buffer.from(JSON.stringify(task));
  // Base64 pages preserve UTF-8 boundaries and keep each response under its budget.
  const end = Math.min(bytes.length, offset + Math.floor(((budget - 512) * 3) / 4));
  return {
    version: 3,
    id,
    inputHash: task.inputHash,
    encoding: "base64-json",
    bytes: bytes.length,
    offset,
    data: bytes.subarray(offset, end).toString("base64"),
    nextOffset: end < bytes.length ? end : null,
  };
}

export async function resolveSourceTask(root, input, prepareInputs) {
  const batch = Array.isArray(input),
    requests = batch ? input : [input];
  if (!requests.length || requests.length > 100)
    throw Error("resolution batch must contain 1 to 100 requests");
  const request = requests[0];
  const buildReviewBatch = batch && requests.every((item) => item?.action === "review-build-context");
  for (const item of requests) {
    if (
      !item?.document ||
      !item.taskId ||
      !item.inputHash ||
      !item.leaseToken ||
      !Array.isArray(item.evidence) ||
      !item.evidence.length
    )
      throw Error("resolution requires task/input identity, lease and source evidence");
    if (
      item.document !== request.document ||
      item.inputHash !== request.inputHash ||
      canonical(item.transitions) !== canonical(request.transitions)
    )
      throw Error("resolution batch requires one document, input generation and transition");
    if (
      batch &&
      !buildReviewBatch &&
      !["retire-reference", "supersede-version", "retire-deleted-source"].includes(item.action)
    )
      throw Error("resolution batches require only source retirement or only build-context review actions");
  }
  if (new Set(requests.map((item) => item.taskId)).size !== requests.length)
    throw Error("resolution batch contains duplicate tasks");
  await prepareInputs?.(root, request.document, { transitions: request.transitions });
  const fresh = await maintainSources({
    root,
    scope: request.document,
    force: true,
    transitions: request.transitions,
  });
  const leases = await jsonFile(sourceTaskLeaseFile(root), {});
  const tasks = requests.map((request) => {
    const task = fresh.tasks.find((t) => t.id === request.taskId);
    if (!task || task.inputHash !== request.inputHash) throw Error("stale task resolution; refresh next");
    if (!task.allowed.includes(request.action)) throw Error("action is not allowed for this task");
    const lease = leases[task.id];
    if (
      lease?.token !== request.leaseToken ||
      lease.expires <= Date.now() ||
      lease.fingerprint !== task.fingerprint
    )
      throw Error("expired/stale task lease");
    if (
      ![
        "select-candidate",
        "retire-reference",
        "transfer-reference",
        "supersede-version",
        "review-build-context",
        "retire-deleted-source",
      ].includes(request.action)
    )
      throw Error("repair inputs, then rerun maintain; failures cannot be marked resolved");
    return task;
  });
  if (buildReviewBatch && new Set(tasks.map((task) => task.ref)).size !== tasks.length)
    throw Error("build-context review batch requires distinct references");
  const file = path.resolve(root, request.document);
  const runLocked =
    request.action === "transfer-reference"
      ? (action) =>
          withSourceLocks(
            root,
            [file, path.resolve(root, request.target?.document ?? request.document)],
            action,
          )
      : (action) => withSourceLock(root, file, action);
  return runLocked(async () => {
    const markdown = await readFile(file, "utf8"),
      sidecar = sourceMetadataPath(file),
      prior = await readFile(sidecar, "utf8");
    const metadata = parseSourceMetadata(prior, { root });
    const reader = await frozenSourceReader(root, file);
    let retirementOwners;
    try {
      for (let index = 0; index < requests.length; index++) {
        const request = requests[index],
          task = tasks[index],
          entry = metadata.references[task.ref];
        if (!entry) throw Error("task reference disappeared");
        const evidence = [];
        for (const item of request.evidence) {
          const source = await reader(item),
            rows = source.text.split("\n");
          const fragments = sourceRanges(item.lines).map(([first, last]) => {
            if (last > rows.length) throw Error("evidence range exceeds frozen source");
            const text = rows.slice(first - 1, last).join("\n");
            return { first, last, text, digest: digest(text) };
          });
          if (digest(fragments.map((f) => f.text).join("\n")) !== item.digest)
            throw Error("source evidence digest mismatch");
          evidence.push({
            ...item,
            resolution: {
              ...source.identity,
              sourceDigest: digest(source.text),
              fragments,
            },
          });
        }
        if (request.action === "transfer-reference") {
          return await transferSourceReference({
            root,
            file,
            markdown,
            sidecar,
            prior,
            metadata,
            task,
            request,
            reader,
            evidence,
            maintain: maintainSources,
          });
        } else if (
          ["retire-reference", "supersede-version", "retire-deleted-source"].includes(request.action)
        ) {
          if (task.reason !== "orphan-reference") throw Error("only orphan tasks support retirement");
          // A stored verified flag survives source/build drift so maintenance can
          // report it without discarding evidence. It is not a current proof.
          for (const id of Array.isArray(request.replacements) ? request.replacements : []) {
            const replacement = metadata.references[id];
            if (!replacement) throw Error("retirement replacement does not exist");
            for (const target of replacement.targets) {
              const current = await reader(target);
              const actual = legacyCompatibleSourceResolution(
                frozenRangeResolution(current, sourceRanges(target.lines)),
                target.resolution,
                reader.session.lock.projects[current.identity.project].configuration,
              );
              if (canonical(actual) !== canonical(target.resolution))
                throw Error("retirement replacement differs from current frozen source");
            }
          }
          const unresolved = fresh.tasks.find((item) => request.replacements?.includes(item.ref));
          if (unresolved)
            throw Error("retirement replacement has an unresolved source task: " + unresolved.ref);
          // Retirement never changes the Markdown or removes a live owner. Keep
          // one exact owner/excerpt view for this locked document generation.
          if (!retirementOwners) {
            const internal = internalizeSourceBindings(markdown, metadata);
            retirementOwners = {
              owners: referenceOwners(internal),
              excerpts: new Map(
                implicitSourceUnits(internal)
                  .filter((unit) => unit.source?.startsWith("ref:"))
                  .map((unit) => [unit.source.slice(4), unit.excerpt]),
              ),
            };
          }
          const { owners, excerpts } = retirementOwners;
          for (const id of request.replacements ?? []) {
            const replacement = metadata.references[id];
            if (replacement.kind !== "context") continue;
            const excerpt = excerpts.get(id);
            if (!excerpt) throw Error("retirement replacement context has no source excerpt");
            const sourceText = await displayedFrozenTargets(reader, replacement.targets);
            const identity = (text) =>
              annotationSourceIdentity({
                text,
                language: excerpt.lang,
                meta: excerpt.meta ?? "",
              });
            if (canonical(identity(excerpt.value)) !== canonical(identity(sourceText)))
              throw Error("retirement replacement excerpt differs from current frozen source");
          }
          if (request.action === "retire-deleted-source")
            await retireDeletedSource({
              root,
              file,
              metadata,
              ref: task.ref,
              request,
              owners,
              reader,
              evidence,
            });
          else if (request.action === "supersede-version")
            await supersedeSourceVersion({
              root,
              file,
              metadata,
              ref: task.ref,
              request,
              owners,
              reader,
              evidence,
              excerpts,
            });
          else
            retireSourceReference(
              metadata,
              task.ref,
              request,
              owners,
              evidence,
              excerpts,
              reader.session.lock.projects,
            );
        } else if (request.action === "review-build-context") {
          await reviewSourceBuildContext({
            root,
            file,
            entry,
            task,
            request,
            reader,
            evidence,
          });
        } else if (request.action === "select-candidate") {
          const target = entry.targets.find(
            (t) => t.source === task.target?.source && t.lines === task.target?.lines,
          );
          const chosen = evidence.find((e) => e.source === request.source && e.lines === request.lines);
          if (
            !target ||
            !chosen ||
            chosen.resolution.fragments.length !== target.resolution.fragments.length ||
            chosen.resolution.fragments.some((f, i) => f.digest !== target.resolution.fragments[i].digest)
          )
            throw Error("binding selection must retain every old fragment exactly");
          target.source = chosen.source;
          target.lines = chosen.lines;
          target.resolution = chosen.resolution;
          entry.binding = {
            status: "verified",
            basis: "session-source-review",
            evidence: request.evidence,
            rationale: request.rationale,
          };
        }
      }
      // Recheck every task and lease after potentially slow reads, before one
      // atomic commit. A failed member cannot partially retire a batch.
      const checked = await maintainSources({
        root,
        scope: request.document,
        force: true,
        transitions: request.transitions,
      });
      if (
        requests.some(
          (request) => checked.tasks.find((t) => t.id === request.taskId)?.inputHash !== request.inputHash,
        )
      )
        throw Error("inputs changed during resolution");
      const currentLeases = await jsonFile(sourceTaskLeaseFile(root), {});
      for (const request of requests) {
        const task = checked.tasks.find((t) => t.id === request.taskId),
          lease = currentLeases[task.id];
        if (
          lease?.token !== request.leaseToken ||
          lease.expires <= Date.now() ||
          lease.fingerprint !== task.fingerprint
        )
          throw Error("expired/stale task lease");
      }
      await commitSources(
        root,
        file,
        [
          {
            file: sidecar,
            before: prior,
            after: stringifySourceMetadata(metadata, { root }),
          },
          { file, before: markdown, after: markdown },
        ],
        { sourceLockDigest: reader.session.lockDigest },
      );
      return batch
        ? {
            version: 3,
            resolved: tasks.map((task) => task.id),
            action: buildReviewBatch ? "batch-build-context-review" : "batch-retirement",
          }
        : { version: 3, resolved: tasks[0].id, action: request.action };
    } finally {
      reader.session.close();
    }
  });
}
