import type { LogicalVisibility, LogicalVisibilityReference } from "../../logical/state/logical-visibility";
import type { LogicalDocument } from "../../logical/logical-document";
import type { LogicalSectionState } from "../../logical/state/logical-section-state";

export type PreparedReadingProjection = {
  reference: LogicalVisibilityReference;
  /** Release departure protection immediately before the synchronous placement. */
  commit(beforePlacement?: () => void): Promise<void>;
  release(): void;
};
type Provider = {
  current(): LogicalVisibilityReference | null;
  prepare(reference: LogicalVisibilityReference, signal: AbortSignal): Promise<PreparedReadingProjection>;
};
let provider: Provider | undefined;
const waiting = new Set<() => void>();
export function readingProjectionReady(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (provider) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const ready = () => {
        cleanup();
        resolve();
      },
      abort = () => {
        cleanup();
        reject(signal.reason);
      },
      cleanup = () => {
        waiting.delete(ready);
        signal.removeEventListener("abort", abort);
      };
    waiting.add(ready);
    signal.addEventListener("abort", abort, { once: true });
  });
}
/** The reader owns the visible generation. Inspection and other projections
 * supply immutable logical range roots, never a second DOM/window renderer. */
export function configureReadingProjection(next: Provider, signal: AbortSignal): void {
  signal.throwIfAborted();
  provider = next;
  for (const ready of waiting) ready();
  signal.addEventListener(
    "abort",
    () => {
      if (provider === next) provider = undefined;
    },
    { once: true },
  );
}
export const currentReadingProjection = () => provider?.current() ?? null;
export function prepareReadingProjection(reference: LogicalVisibilityReference, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!provider) return Promise.reject<PreparedReadingProjection>(Error("当前阅读器不支持逻辑投影事务"));
  return provider.prepare(structuredClone(reference), signal);
}

export type ReadingProjectionResolutionContext = {
  source: LogicalDocument;
  /** Captured route, including the history entry's query, never a live URL object. */
  route: string;
  reference: LogicalVisibilityReference | null;
  initial: boolean;
  signal: AbortSignal;
};
export type ReadingProjectionResolution = {
  reference: LogicalVisibilityReference | null;
  validate?(): void;
  /** Only publish scalar consumer state here. Native views are already private;
   * the reader commits them in this same synchronous transaction. */
  commit?(reference: LogicalVisibilityReference | null): void;
  notify?(): void;
  release?(): void;
};
type Resolver = (
  context: ReadingProjectionResolutionContext,
) => Promise<ReadingProjectionResolution | undefined>;
const resolvers = new Set<Resolver>();
/** History restores reading state, not external durable decisions. Consumers
 * resolve the saved candidate against their current immutable progress before
 * the reader prepares body, geometry, outline or map. Each resolver receives
 * the preceding candidate and may compose or replace it explicitly. */
export function registerReadingProjectionResolver(resolve: Resolver, signal: AbortSignal) {
  signal.throwIfAborted();
  resolvers.add(resolve);
  signal.addEventListener("abort", () => resolvers.delete(resolve), { once: true });
}
export async function resolveReadingProjection(context: ReadingProjectionResolutionContext) {
  const plans: ReadingProjectionResolution[] = [];
  let reference = structuredClone(context.reference),
    released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const plan of [...plans].reverse()) plan.release?.();
  };
  try {
    context.signal.throwIfAborted();
    for (const resolve of [...resolvers]) {
      const plan = await resolve({ ...context, reference: structuredClone(reference) });
      if (plan) {
        plans.push(plan);
        reference = structuredClone(plan.reference);
      }
      context.signal.throwIfAborted();
    }
    return {
      reference,
      validate() {
        context.signal.throwIfAborted();
        if (released) throw new DOMException("阅读投影解析已经释放", "AbortError");
        for (const plan of plans) plan.validate?.();
      },
      commit: (actual: LogicalVisibilityReference | null) => {
        for (const plan of plans) plan.commit?.(actual);
      },
      notify: () => plans.forEach((plan) => plan.notify?.()),
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export type PreparedProjectionParticipant = {
  validate(): void;
  commit(): void;
  notify?(): void;
  release(): void;
};
export type ReadingProjectionPreparation = { sections?: LogicalSectionState };
type Participant = (
  next: LogicalVisibility,
  signal: AbortSignal,
  context?: ReadingProjectionPreparation,
) => Promise<PreparedProjectionParticipant>;
const participants = new Set<Participant>();
export function registerReadingProjectionParticipant(prepare: Participant, signal: AbortSignal) {
  signal.throwIfAborted();
  participants.add(prepare);
  signal.addEventListener("abort", () => participants.delete(prepare), { once: true });
}
export async function prepareReadingProjectionParticipants(
  next: LogicalVisibility,
  signal: AbortSignal,
  context?: ReadingProjectionPreparation,
) {
  const prepared: PreparedProjectionParticipant[] = [];
  try {
    for (const participant of participants) {
      signal.throwIfAborted();
      prepared.push(await participant(next, signal, context));
    }
    signal.throwIfAborted();
    return {
      validate: () => prepared.forEach((item) => item.validate()),
      commit: () => prepared.forEach((item) => item.commit()),
      notify: () => prepared.forEach((item) => item.notify?.()),
      release: () => prepared.forEach((item) => item.release()),
    };
  } catch (error) {
    prepared.forEach((item) => item.release());
    throw error;
  }
}
