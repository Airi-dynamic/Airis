import type { SearchRequest, Segment } from "../engine/types";
import { openPageSearchSource, type PageSeedSource } from "./seed-source";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { seedTextReference, retainSeedTextReference } from "./seed-payload";
import type { PageSeedQuery } from "./seed-router";

const snapshotSegments = (segments: Segment[]) =>
  segments.map((segment) => ({ ...segment, a: segment.a?.slice(), crumb: segment.crumb?.slice() }));
const emptySource: PageSeedSource = { async *pages() {} };

export interface PageCorpusStage {
  source?: string;
  base: PageSeedSource;
  projections: Map<string, Segment[]>;
  changed: boolean;
  vocabulary?: string[];
}

/** Author pages and reader projections share logical identities, but neither
 * mounting nor searching constructs an additional full-document segment list. */
export class PageCorpus {
  private preparation?: {
    source: string;
    controller: AbortController;
    promise: Promise<PageSeedSource>;
  };
  private current: PageCorpusStage = { base: emptySource, projections: new Map(), changed: false };

  private abortPreparation(): void {
    this.preparation?.controller.abort();
    this.preparation = undefined;
  }
  dispose(): void {
    this.abortPreparation();
    this.current = { base: emptySource, projections: new Map(), changed: false };
  }

  async stageAsync(request: SearchRequest, signal: AbortSignal): Promise<PageCorpusStage> {
    signal.throwIfAborted();
    let source = this.current.source,
      base = this.current.base;
    if (request.source !== undefined && request.source !== source) {
      if (this.preparation?.source !== request.source) {
        this.abortPreparation();
        const source = request.source,
          controller = new AbortController();
        const promise = openPageSearchSource(source, controller.signal, this.current.base.tree);
        const preparation = (this.preparation = { source, controller, promise });
        void promise.catch(() => {
          if (this.preparation === preparation) this.preparation = undefined;
        });
      }
      // Focus warming and replacement keystrokes share only the small immutable
      // opening operation. Every body traversal belongs to the actual query.
      const preparation = this.preparation!;
      base = await new Promise<PageSeedSource>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void preparation.promise
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", abort));
      });
      source = request.source;
    } else if (request.segments !== undefined) {
      this.abortPreparation();
      const segments = snapshotSegments(request.segments);
      base = {
        async *pages(lifetime) {
          for (let from = 0; from < segments.length; from += 2048) {
            lifetime.throwIfAborted();
            yield segments.slice(from, from + 2048);
          }
        },
      };
      source = undefined;
    } else if (request.source !== undefined) {
      this.abortPreparation();
    }
    signal.throwIfAborted();
    const sameBase = base === this.current.base;
    let projections = sameBase ? this.current.projections : new Map<string, Segment[]>();
    if (request.updateMode === "delta") {
      if (request.updates?.length || request.resetOwners?.length) {
        projections = new Map(projections);
        for (const owner of request.resetOwners ?? []) projections.delete(owner);
        for (const update of request.updates ?? [])
          projections.set(update.owner, snapshotSegments(update.segments));
      }
    } else if (request.updates !== undefined) {
      projections = new Map(
        request.updates.map((update) => [update.owner, snapshotSegments(update.segments)]),
      );
    }
    return {
      source,
      base,
      projections,
      changed: !sameBase || projections !== this.current.projections,
      vocabulary: projections.size ? undefined : base.vocabulary,
    };
  }

  async *scan(
    stage: PageCorpusStage,
    signal: AbortSignal,
    author?: (segment: Segment) => void,
    query?: Omit<PageSeedQuery, "owners">,
  ): AsyncGenerator<Segment[]> {
    const seen = new Set<string>();
    const budget = createReaderTaskBudget(signal);
    let page: Segment[] = [];
    const append = (segment: Segment) => {
      if (typeof segment?.id !== "string" || typeof segment.txt !== "string") throw Error("页内索引损坏");
      page.push(segment);
    };
    for await (const rows of stage.base.pages(
      signal,
      query ? { ...query, owners: stage.projections.keys() } : undefined,
    )) {
      for (const input of rows) {
        const { s, ...row } = input;
        if (s !== undefined && (!Number.isSafeInteger(s) || s < 0 || !stage.base.sections?.[s]))
          throw Error("页内索引损坏");
        const segment = { ...row, ...(s === undefined ? undefined : stage.base.sections![s]) } as Segment;
        if (typeof segment.id !== "string" || typeof segment.txt !== "string") throw Error("页内索引损坏");
        author?.(segment);
        const owner = segment.o ?? "";
        const replacements = stage.projections.get(owner);
        if (!replacements) {
          const reference = seedTextReference(input);
          if (reference) retainSeedTextReference(segment, reference);
          append(segment);
        } else if (!seen.has(owner)) {
          seen.add(owner);
          for (const replacement of replacements) {
            append({
              ...replacement,
              slug: segment.slug,
              d: segment.d,
              crumb: segment.crumb,
              title: segment.title,
              sectionPath: segment.sectionPath,
              // Reuse placement only for the same text occurrence and author
              // fold baseline. One owner can also contain a summary and a
              // folded body; its first row cannot prove every replacement.
              flow:
                replacement.txt === segment.txt &&
                replacement.folded === segment.folded &&
                replacement.a !== undefined &&
                segment.a !== undefined &&
                replacement.a.length === segment.a.length &&
                replacement.a.every((slot, index) => slot === segment.a![index])
                  ? segment.flow
                  : undefined,
            });
            if (page.length >= 2048) {
              yield page;
              page = [];
            }
            const pending = budget();
            if (pending) await pending;
          }
        }
        if (page.length >= 2048) {
          yield page;
          page = [];
        }
        const pending = budget();
        if (pending) await pending;
      }
      // A composed source may contribute only one or two rows. Deliver its
      // verified page now so a first match does not wait for 2048 later rows.
      if (page.length) {
        yield page;
        page = [];
      }
    }
    for (const [owner, replacements] of stage.projections)
      if (!seen.has(owner)) {
        for (const replacement of replacements) {
          append(replacement);
          if (page.length >= 2048) {
            yield page;
            page = [];
          }
          const pending = budget();
          if (pending) await pending;
        }
      }
    if (page.length) yield page;
  }

  commit(stage: PageCorpusStage): void {
    this.current = stage;
    if (this.preparation?.source === stage.source) this.abortPreparation();
  }
}
