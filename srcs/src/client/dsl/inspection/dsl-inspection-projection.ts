import { logicalSelectionRoot } from "../../logical/state/logical-selection-roots";
import type { LogicalDocument } from "../../logical/logical-document";
import type { LogicalSourceMemberOwnership } from "../../logical/body/logical-source-members";
import {
  LogicalVisibility,
  type LogicalVisibilityReference,
  type LogicalMemberVisibilityChange,
} from "../../logical/state/logical-visibility";
import type { DslInspectionIdentity, DslInspectionModel, DslInspectionScope } from "./dsl-inspection-model";
import type { DslInspectionProgress, DslInspectionSnapshot } from "./dsl-inspection-progress";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { dslInspectionBaseline } from "./dsl-inspection-baseline";

type Decision = LogicalMemberVisibilityChange;
export const inspectionMemberType = (member: LogicalSourceMemberOwnership) =>
  member.kind.slice("code:".length);
const memberType = inspectionMemberType;
const accepts = (scope: DslInspectionScope, member: LogicalSourceMemberOwnership) =>
  (!scope.types.length || scope.types.includes(memberType(member))) &&
  (!scope.lanes.length || scope.lanes.includes(Number.parseInt(member.key[0], 16)));
const identity = (value: unknown) => JSON.stringify(value);
const visibilityIdentity = (value: LogicalVisibilityReference) =>
  identity([value.document, value.layout, value.root.digest, value.outline?.ref ?? null]);
type CommittedProjection = {
  owner: DslInspectionProgress;
  scope: string;
  selection: DslInspectionScope;
  progress: DslInspectionSnapshot;
  projection: LogicalVisibilityReference;
  directory: string;
  persisted: boolean;
};

/** Prepare immutable member decisions without entering a reader transaction.
 * Ordinary controls and history use this same producer. Only publish() marks
 * the candidate accepted; remember() persists its disposable derived cache. */
export function createDslInspectionProjection(source: LogicalDocument, model: DslInspectionModel) {
  const directory = source.sourceMembers;
  if (!directory) throw Error("DSL 检查产物缺少同代成员拥有目录，请重新构建");
  let committed: CommittedProjection | undefined;
  return {
    async prepare(
      scope: DslInspectionScope,
      progress: DslInspectionProgress,
      signal: AbortSignal,
      onPosition?: (ordinal: number, rows: number) => void,
    ) {
      signal.throwIfAborted();
      const revision = progress.revision,
        preparedAt = performance.now(),
        trace = new URL(location.href).searchParams.has("reader-timing");
      const selected = { types: [...scope.types].sort(), lanes: [...scope.lanes].sort((a, b) => a - b) },
        scopeKey = identity(selected),
        snapshot = await progress.capture(signal),
        cacheKey = portableIndexCodec.digest(
          identity(["native-disclosure-heads/2", directory.identity, scopeKey]),
        );
      let previous = committed?.directory === directory.identity ? committed : undefined;
      let origin = previous ? "memory" : "new",
        decisionsPrepared = 0;
      if (previous?.scope !== scopeKey) {
        const cached = await progress.projection(cacheKey, signal);
        if (cached) {
          origin = "stored";
          previous = {
            owner: progress,
            scope: scopeKey,
            selection: selected,
            directory: directory.identity,
            progress: await progress.capture(signal, cached.progress),
            projection: cached.visibility,
            persisted: true,
          };
        } else if (previous) origin = "scope";
      }
      const all = { types: [], lanes: [] };
      if (
        previous &&
        previous.scope !== scopeKey &&
        snapshot.empty &&
        model.scopeChangeCount(all, selected) < model.scopeChangeCount(previous.selection, selected)
      ) {
        // With no permanent decisions, both candidates differ only by fixed
        // type/lane groups. Starting from the certified public base can avoid
        // reopening nearly the whole book when leaving a narrow scope.
        previous = undefined;
        origin = "baseline";
      }
      const publicSelection =
        previous?.scope !== scopeKey ? await logicalSelectionRoot(source, selected, signal) : undefined;
      if (publicSelection) {
        previous = undefined;
        origin = "public-selection";
      }
      let next = await LogicalVisibility.open(
        source,
        signal,
        publicSelection ?? previous?.projection ?? dslInspectionBaseline(source),
      );
      const labels = model.manifest.disclosures;
      const disclosures =
        labels?.layout === next.reference.layout && labels.members === directory.reference.root.digest
          ? labels
          : undefined;
      // Only the unedited public masks carry the compiler's closure proof.
      // Durable hide/restore decisions are compared with that exact base.
      const preceding =
        previous || (disclosures?.closed && (publicSelection || directory.reference.coverageLayout))
          ? next
          : undefined;
      const decisions = async function* (): AsyncGenerator<Decision> {
        if (!publicSelection && previous?.scope !== scopeKey) {
          let batch: { record: DslInspectionIdentity; visible: boolean }[] = [];
          const flush = async function* () {
            const members = await directory.getMany(
                batch.map(({ record }) => record),
                signal,
              ),
              showing = batch.filter(({ visible }) => visible).map(({ record }) => record),
              hidden = showing.length ? await snapshot.hidden(showing, signal) : new Set<string>();
            for (const [at, { record, visible }] of batch.entries()) {
              const member = members[at];
              if (!member) throw Error("当前文档中没有该来源成员的拥有范围");
              decisionsPrepared++;
              yield { member, visible: visible && !hidden.has(record.key) };
            }
            batch = [];
          };
          // A fresh public base already includes every member. Its selection
          // differs only in excluded type/lane groups; accepted groups need
          // no ownership reads just to discover they remain visible.
          for await (const change of model.scopeChanges(previous?.selection ?? all, selected, signal)) {
            batch.push(change);
            if (batch.length === 32) yield* flush();
          }
          if (batch.length) yield* flush();
        }
        let changes: { key: string; hidden: boolean }[] = [];
        const flushChanges = async function* () {
          const records = await model.getMany(
              changes.map((change) => change.key),
              signal,
            ),
            requested = changes.flatMap(({ key }) => {
              const record = records.get(key);
              return record ? [record] : [];
            }),
            members = await directory.getMany(requested, signal);
          let at = 0;
          for (const change of changes) {
            const record = records.get(change.key);
            if (!record) continue; // Permanent trash can retain retired source blocks.
            const member = members[at++];
            if (!member) throw Error("检查实例缺少当前成员范围：" + record.key);
            if (accepts(selected, member) && (!previous || accepts(previous.selection, member))) {
              decisionsPrepared++;
              yield { member, visible: !change.hidden };
            }
          }
          changes = [];
        };
        // Durable history uses the same bounded address frontier as scope
        // changes, rather than descending both indices once for each record.
        for await (const change of snapshot.changes(previous?.progress, signal)) {
          changes.push(change);
          if (changes.length === 32) yield* flushChanges();
        }
        if (changes.length) yield* flushChanges();
      };
      // One immutable decision stream updates body and own outline rows.
      // Reuse its certified member receipts instead of scanning a scope
      // twice or resolving every member address again.
      next = await next.editMembers(decisions(), signal);
      next = await next.closeDisclosureHeads(preceding, signal, onPosition, disclosures?.spans);
      signal.throwIfAborted();
      const readyAt = performance.now();
      let publishedAt: number | undefined;
      const candidate = {
        owner: progress,
        scope: scopeKey,
        selection: selected,
        progress: snapshot,
        projection: next.reference,
        directory: directory.identity,
        persisted:
          previous?.owner === progress &&
          previous.scope === scopeKey &&
          previous.persisted &&
          previous.progress.reference === snapshot.reference &&
          visibilityIdentity(previous.projection) === visibilityIdentity(next.reference),
      };
      return {
        reference: next.reference,
        validate() {
          signal.throwIfAborted();
          if (progress.revision !== revision) throw new DOMException("检查进度已经改变", "AbortError");
        },
        publish() {
          committed = candidate;
          publishedAt = performance.now();
        },
        async remember(cacheSignal: AbortSignal) {
          const cacheWrite = !candidate.persisted,
            cacheStartedAt = performance.now();
          if (cacheWrite) {
            await progress.rememberProjection(
              cacheKey,
              { progress: snapshot.reference, visibility: next.reference },
              cacheSignal,
            );
            candidate.persisted = true;
          }
          if (trace)
            console.debug(
              "[dsl-inspection] projection " +
                JSON.stringify({
                  origin,
                  decisions: decisionsPrepared,
                  cacheWrite,
                  modelPreparationMs: readyAt - preparedAt,
                  readingCommitMs: publishedAt === undefined ? null : publishedAt - readyAt,
                  cacheRememberMs: performance.now() - cacheStartedAt,
                  preparationMs: performance.now() - preparedAt,
                }),
            );
        },
      };
    },
  };
}
