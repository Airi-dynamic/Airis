import { canonical, digest } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { verifySemanticBlock } from "../../semantic/blocks/semantic-block-proof.mjs";
import {
  semanticRegionNode,
  loadSemanticContext,
  resolveRegionTask,
  renderBlockRegionUncached,
  validRenderedSemanticRegion,
} from "../regions/closed-region-producer.mjs";
export {
  semanticRegionNode,
  semanticRegionInputKey,
  renderBlockRegionSource,
  resolveRegionTask,
} from "../regions/closed-region-producer.mjs";

/** A closed semantic region; surrounding source-context state must be included
 * in the task. No full-document tree is transferred to this worker. */
export async function renderBlockRegion(task, { onFreshBlock } = {}) {
  // This memo owns the completed HTML boundary, not merely syntax coloring.
  // Keep execution order, worker counts and timings out of persistent values.
  // Callers without an authenticated kernel recipe retain the uncached route.
  if (!task.semanticIR || !task.cacheRoot || !/^[a-f0-9]{64}$/u.test(task.regionKey ?? ""))
    return renderBlockRegionUncached(task, { onFreshBlock });
  const started = performance.now();
  // The document context is transport, not a dependency of every region.
  // Project it before selecting the completed HTML boundary. Exact selected
  // roots/citations remain inputs; unrelated project changes stop here.
  task = await resolveRegionTask(task);
  const session = new CompilerSession(task.cacheRoot, { force: task.force });
  let work;
  const result = await session.node(
    "rendered-semantic-region",
    3,
    {
      node: digest(canonical(semanticRegionNode(task.node))),
      context: task.regionContextKey,
      ...(task.webNamespace == null ? {} : { webNamespace: task.webNamespace }),
      ...(task.webLocation == null ? {} : { webLocation: task.webLocation }),
    },
    [task.regionKey, task.codeKey],
    async () => {
      const compute = () => renderBlockRegionUncached(task, { onFreshBlock });
      work = await (task.inlineExecution ? task.inlineExecution.compute(compute) : compute());
      return {
        version: 1,
        block: work.block,
        symbolOutputs: work.symbolOutputs,
        symbolContexts: work.symbolContexts,
      };
    },
    {
      verify: validRenderedSemanticRegion,
      restore: async (value) => {
        const restore = async () => {
          try {
            await verifySemanticBlock(session.store, value.block);
            const outputs = Object.values(value.symbolOutputs);
            if (outputs.length) {
              const context = task.semanticContext ? await loadSemanticContext(task) : task;
              if (!context.symbols?.cache) return false;
              const sourceStore = new CompilerSession(context.symbols.cache).store;
              for (const hash of outputs) if (!(await sourceStore.has(hash))) return false;
            }
            return true;
          } catch {
            return false;
          }
        };
        return task.inlineExecution
          ? task.inlineExecution.restore(value.block.utf8Bytes * 3, restore)
          : restore();
      },
    },
  );
  return {
    ...result.value,
    block: { ...result.value.block, sourcePosition: task.node.position ?? null },
    ordinal: task.ordinal,
    highlighted: work?.highlighted ?? 0,
    reused: work?.reused ?? 0,
    regionReused: Number(!work),
    regionBuilt: Number(Boolean(work)),
    timings: work?.timings ?? { highlightMs: 0, normalizeMs: 0, serializeMs: 0 },
    regionCacheMs: performance.now() - started,
  };
}
