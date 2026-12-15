import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import type { LogicalDocument, LogicalDocumentNode } from "../logical-document";
import type { LogicalVisibility } from "./logical-visibility";
import type { LogicalStateStore } from "./logical-state-store";
import type {
  LogicalOwnerState,
  CompiledOwnerBaseline,
  LogicalOwnerStateReader,
} from "./logical-reading-state";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { logicalOwnerFoldRanges } from "./logical-owner-folds";

type Proof = { hidden: boolean; folded: boolean; hasFold: boolean; changed: boolean };
type Step = { cache: string; key: string; fold: boolean; hidden: boolean; folded: boolean };
const empty: Proof = { hidden: false, folded: false, hasFold: false, changed: false };

/** Candidate visibility uses one immutable reading-state snapshot. Batch the
 * authenticated address paths and reuse proven ancestor states, rather than
 * independently reading the same section ancestry for every paragraph. The
 * proof cache is local to this operation and bounded by bytes. */
export async function createLogicalOwnerStateReader(
  source: LogicalDocument,
  state: LogicalStateStore,
  signal: AbortSignal,
  baseline?: CompiledOwnerBaseline,
  reference?: string | null,
  visibility?: LogicalVisibility,
): Promise<LogicalOwnerStateReader> {
  const captured = await state.readSnapshot(signal, reference),
    snapshot = captured.reference,
    proofs = new Map<string, Proof>(),
    budget = createReaderTaskBudget(signal);
  let proofBytes = 0;
  const sizeOf = (key: string) => key.length * 2 + 96;
  const get = (key: string) => {
    const proof = proofs.get(key);
    if (proof) {
      proofs.delete(key);
      proofs.set(key, proof);
    }
    return proof;
  };
  const put = (key: string, proof: Proof) => {
    if (proofs.has(key)) proofBytes -= sizeOf(key);
    proofs.delete(key);
    proofs.set(key, proof);
    proofBytes += sizeOf(key);
    while (proofBytes > 2 * 1024 ** 2) {
      const first = proofs.keys().next().value!;
      proofs.delete(first);
      proofBytes -= sizeOf(first);
    }
  };
  type PreparedAncestry = NonNullable<Awaited<ReturnType<LogicalDocument["preparedReadingAncestry"]>>>;
  const ancestry = async (target: LogicalDocumentNode, prepared?: PreparedAncestry) => {
    const path: Step[] = [],
      seen = new Set([target.key]);
    // Only the complete unit's original native path can replace discovery.
    // An alias/partial shell without that same first parent keeps the old walk.
    const native =
      prepared?.[0]?.key === target.key && (prepared[1]?.key ?? null) === target.parent
        ? prepared
        : undefined;
    let at = 1,
      child: Pick<LogicalDocumentNode, "tag" | "parent"> = target,
      inherited = empty;
    while (child.parent !== null) {
      signal.throwIfAborted();
      const key = child.parent,
        cache = key + (child.tag === "summary" ? ":summary" : ":body");
      const known = get(cache);
      if (known) {
        inherited = known;
        break;
      }
      if (seen.has(key)) throw Error("逻辑文档祖先形成循环");
      seen.add(key);
      const retained = native?.[at++],
        node = retained
          ? { tag: retained.tag, parent: native?.[at]?.key ?? null }
          : await source.node(key, signal),
        attributes = retained
          ? retained.attributes
          : await source.attributes(node as LogicalDocumentNode, signal),
        has = (name: string) => attributes.some((row) => row.name === name);
      path.push({
        cache,
        key,
        fold:
          has("data-section-body") ||
          has("data-search-folded") ||
          (node.tag === "details" && child.tag !== "summary"),
        hidden: has("hidden"),
        folded: has("hidden") || (node.tag === "details" && !has("open")),
      });
      child = node;
      const pending = budget();
      if (pending) await pending;
    }
    const changes = path.some((step) => step.fold)
      ? await state.read(
          path.filter((step) => step.fold).map((step) => step.key),
          signal,
          snapshot,
        )
      : new Map();
    for (let at = path.length - 1; at >= 0; at--) {
      const step = path[at],
        value = changes.get(step.key) as { hidden: boolean; open?: boolean } | undefined,
        folded = value ? value.hidden || value.open === false : step.folded;
      inherited = {
        hidden: inherited.hidden || (!step.fold && step.hidden),
        folded: inherited.folded || (step.fold && folded),
        hasFold: inherited.hasFold || step.fold,
        changed: inherited.changed || (step.fold && folded !== step.folded),
      };
      put(step.cache, inherited);
    }
    return inherited;
  };
  // The authenticated author projection already excludes hidden source and
  // captures initial folds. Overrides cannot exclude content from a query
  // including folds, but reading projections still require their fixed root.
  const authorBaseline = baseline?.root === source.manifest.root ? baseline : undefined,
    authorOverrides = authorBaseline && !captured.empty && !authorBaseline.includeFolded;
  let legacyFolds: ReturnType<typeof logicalOwnerFoldRanges> | undefined;
  return async (owners, foldProofs, ownerFlows) => {
    const result = new Map<string, LogicalOwnerState>();
    const placedProjection = (id: string) =>
      authorBaseline?.projected?.(id) === true && ownerFlows?.has(id) === true;
    const input = owners.entries();
    let done = false;
    while (!done) {
      const candidates: Array<[string, boolean]> = [],
        batch: Array<[string, boolean]> = [];
      while (candidates.length < 128) {
        const next = input.next();
        if (next.done) {
          done = true;
          break;
        }
        candidates.push(next.value);
      }
      const controlKeys = new Set<string>();
      for (const [id] of candidates)
        if (authorBaseline?.owns(id))
          for (const control of foldProofs?.get(id)?.controls ?? [])
            if (!control.summary) controlKeys.add(control.key);
      // One immutable committed snapshot serves both compiled dependencies and
      // exact fallback. No candidate body/address is needed for this proof.
      const changes = controlKeys.size ? await state.read(controlKeys, signal, snapshot) : new Map();
      for (const [id, folded] of candidates) {
        const proof = authorBaseline?.owns(id) ? foldProofs?.get(id) : undefined;
        if (proof) {
          let hidden = false,
            currentFolded = false;
          for (const control of proof.controls) {
            // As in ancestry(), an ordinary details/summary edge is not a
            // fold step: its saved body hidden/open cannot hide the summary.
            const saved = (control.summary ? undefined : changes.get(control.key)) as
                { hidden?: boolean; open?: boolean } | undefined,
              hiddenNow = saved ? Boolean(saved.hidden) : control.hidden,
              openNow = saved ? saved.open : control.open;
            hidden ||= hiddenNow && !control.foldHidden;
            currentFolded ||= (hiddenNow && !!control.foldHidden) || (!control.summary && openNow === false);
          }
          // A known rejection needs no proof of the unknown inner path.
          // Accepting an unloaded owner still requires the entire dependency
          // chain and the existing unfiltered author projection.
          if (
            hidden ||
            (currentFolded && !authorBaseline?.includeFolded) ||
            (proof.complete && !visibility?.filtered)
          ) {
            result.set(id, { hidden, folded: currentFolded });
            continue;
          }
        }
        // Adding closures cannot reveal an authored folded hit. Its existing
        // proof remains valid without reading the owner's address at all.
        if (!authorOverrides && !visibility?.filtered && authorBaseline?.owns(id))
          result.set(id, { hidden: false, folded });
        else batch.push([id, folded]);
        const pending = budget();
        if (pending) await pending;
      }
      if (!batch.length) continue;
      // Partial metadata does not revoke an independent author projection.
      // Resolve actual changed disclosure ranges once, then discover only
      // owners that intersect an expansion or an ambiguous native boundary.
      const folds =
        authorOverrides && batch.some(([id]) => authorBaseline.owns(id) || placedProjection(id))
          ? await (legacyFolds ??= logicalOwnerFoldRanges(source, state, snapshot, signal))
          : undefined;
      let unresolved = batch.filter(([id, folded]) => {
        if (authorBaseline?.owns(id) && !visibility?.filtered && (!folds || (folded && !folds.expands))) {
          result.set(id, { hidden: false, folded });
          return false;
        }
        return true;
      });
      if (!unresolved.length) continue;
      const acceptPosition = async (
        id: string,
        compiled: boolean,
        from: number,
        to: number | undefined,
      ): Promise<LogicalOwnerState | undefined> => {
        if (!authorBaseline?.owns(id) && !placedProjection(id)) return;
        if (visibility?.filtered && !(await visibility.visible(from, signal)))
          return { hidden: true, folded: compiled };
        if (visibility?.filtered && foldProofs?.has(id)) return;
        if (!folds) return { hidden: false, folded: compiled };
        if (to === undefined) return;
        const closed = await folds.closed.locate(from, signal);
        if (closed.value && closed.start + closed.extent >= to) return { hidden: false, folded: true };
        const affected = await folds.affected.locate(from, signal);
        if (!affected.value && affected.start + affected.extent >= to)
          return { hidden: false, folded: compiled };
      };
      if (source.manifest.flow && authorBaseline && ownerFlows?.size) {
        // The completed seed already names this exact native owner and its
        // current page interval. Older key/count-only products bind their
        // placement in one batch. Direct page delivery needs no global
        // position directory, node address, body directory or recipe here.
        const flows = unresolved.flatMap(([id]) => {
            const flow = (authorBaseline.owns(id) || placedProjection(id)) && ownerFlows.get(id);
            return flow && flow.count > 0 ? [[id, flow] as const] : [];
          }),
          missing = flows.filter(([, flow]) => flow.from === undefined),
          placed =
            missing.length && source.flowPositions
              ? await source.flowPositions.getMany(
                  missing.map(([, flow]) => logicalNodeAddress("node", flow.key)),
                  signal,
                )
              : new Map<string, number>(),
          accepted = new Set<string>();
        for (const [id, flow] of flows) {
          const from = flow.from ?? placed.get(logicalNodeAddress("node", flow.key));
          if (from === undefined) continue;
          const to = from + flow.count;
          if (!Number.isSafeInteger(to) || to > source.manifest.flow!.count)
            throw Error("搜索正文范围不属于当前文档");
          const value = await acceptPosition(id, owners.get(id)!, from, to);
          if (value) {
            result.set(id, value);
            accepted.add(id);
          }
          const pending = budget();
          if (pending) await pending;
        }
        unresolved = unresolved.filter(([id]) => !accepted.has(id));
      }
      if (!unresolved.length) continue;
      const references = await source.addresses.locateMany(
        unresolved.map(([id]) => logicalNodeAddress("id", id)),
        signal,
      );
      const targets = new Map<string, LogicalDocumentNode>(),
        positions = new Map<string, { from: number; to: number }>();
      if (source.flowPositions && authorBaseline) {
        await source.prepareDescriptors(
          unresolved.flatMap(([id]) => {
            const reference = references.get(logicalNodeAddress("id", id));
            return authorBaseline.owns(id) && reference?.from === null ? [reference.reference] : [];
          }),
          signal,
        );
        // Current range/1 products keep coordinates in flowPositions, while
        // their ordinary reference addresses deliberately contain no `from`.
        // Authenticate this bounded descriptor batch and resolve its positions
        // together, so unaffected folded hits keep the same author proof as
        // legacy location products. Non-flow aliases still need exact ancestry.
        const pendingTargets = unresolved.values(),
          prepared = await Promise.allSettled(
            Array.from({ length: 4 }, async () => {
              for (let next = pendingTargets.next(); !next.done; next = pendingTargets.next()) {
                const [id] = next.value,
                  reference = references.get(logicalNodeAddress("id", id));
                if (
                  !reference ||
                  !authorBaseline.owns(id) ||
                  (reference.from !== null && !foldProofs?.has(id))
                )
                  continue;
                targets.set(id, await source.read(reference.reference, signal));
                const pending = budget();
                if (pending) await pending;
              }
            }),
          );
        const failure = prepared.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        const placed = [...targets].filter(([, target]) => target.span),
          coordinates = await source.positionMany(
            placed.map(([, target]) => target),
            signal,
          );
        placed.forEach(([id], at) =>
          positions.set(id, {
            from: coordinates[at].from,
            to: coordinates[at].to,
          }),
        );
      }
      const exact: Array<[string, boolean]> = [];
      for (const [id, compiled] of unresolved) {
        const reference = references.get(logicalNodeAddress("id", id));
        if (!reference) {
          result.set(id, { hidden: true, folded: compiled });
          continue;
        }
        const position = positions.get(id),
          from = reference.from ?? position?.from,
          // Legacy seeds retain their point proof. A partial native owner
          // must fit wholly in one unchanged/closed span: a changed control
          // inside an opaque alias cannot be dismissed by its first point.
          to = position?.to ?? (foldProofs?.has(id) ? undefined : from);
        const accepted = from === undefined ? undefined : await acceptPosition(id, compiled, from, to);
        if (accepted) result.set(id, accepted);
        else exact.push([id, compiled]);
        const pending = budget();
        if (pending) await pending;
      }
      if (!exact.length) continue;
      // Complete native units already carry the real ancestor/control tree.
      // Read each selected unit once for this bounded batch, without mounting
      // DOM or repeating one directory lookup per owner and ancestor depth.
      // Legacy range shortcuts keep their original lightweight path.
      const ancestries = await source.prepareOwnerAncestries(
        exact.flatMap(([id]) => {
          const node = targets.get(id);
          return node && authorBaseline?.owns(id) ? [node] : [];
        }),
        signal,
      );
      const tasks = exact.values();
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, async () => {
          for (let next = tasks.next(); !next.done; next = tasks.next()) {
            const [id, compiled] = next.value,
              reference = references.get(logicalNodeAddress("id", id));
            if (!reference) result.set(id, { hidden: true, folded: compiled });
            else {
              const target = targets.get(id) ?? (await source.read(reference.reference, signal)),
                proof = await ancestry(target, ancestries.get(target.key)),
                excluded =
                  visibility?.filtered &&
                  !(await visibility.visible((await source.position(target, signal)).from, signal));
              result.set(id, {
                hidden: proof.hidden || !!excluded,
                folded:
                  proof.folded ||
                  ((!proof.hasFold ||
                    (authorBaseline?.owns(id) === true && foldProofs?.has(id) === true && !proof.changed)) &&
                    compiled),
              });
            }
            const pending = budget();
            if (pending) await pending;
          }
        }),
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    }
    signal.throwIfAborted();
    return result;
  };
}
