import type { SearchRequest, Segment } from "../engine/types";

const equalList = <T>(a: T[] | undefined, b: T[] | undefined): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((value, index) => value === b[index]));
function equalSegments(a: Segment[] | undefined, b: Segment[] | undefined): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.length === b.length &&
      a.every((s, i) => {
        const other = b[i];
        return (
          s.id === other.id &&
          s.txt === other.txt &&
          s.o === other.o &&
          s.folded === other.folded &&
          JSON.stringify(s.folds) === JSON.stringify(other.folds) &&
          s.slug === other.slug &&
          s.d === other.d &&
          s.kind === other.kind &&
          s.source === other.source &&
          equalList(s.a, other.a) &&
          equalList(s.crumb, other.crumb)
        );
      }))
  );
}

/** Send deltas only against a corpus the recipient has successfully committed. */
export class PageCorpusTransport {
  private acknowledged: Pick<SearchRequest, "source" | "segments" | "updates"> | undefined;

  reset(): void {
    this.acknowledged = undefined;
  }

  stage(request: SearchRequest): { request: SearchRequest; confirm: () => void } {
    const previous = this.acknowledged;
    const hasBase = request.source !== undefined || request.segments !== undefined;
    const sameBase =
      !!previous &&
      (hasBase
        ? request.source !== undefined
          ? request.source === previous.source
          : previous.source === undefined && equalSegments(request.segments, previous.segments)
        : true);
    if (!hasBase && request.updates === undefined) return { request, confirm: () => {} };
    const snapshot = {
      source: hasBase ? request.source : previous?.source,
      segments: hasBase ? request.segments : previous?.segments,
      updates: request.updates ?? (sameBase ? previous?.updates : undefined),
    };
    let wire = request;
    if (sameBase) {
      const prior = new Map(previous!.updates?.map((item) => [item.owner, item.segments]));
      const current = new Map(snapshot.updates?.map((item) => [item.owner, item.segments]));
      const updates = [...current]
        .filter(([owner, segments]) => !equalSegments(segments, prior.get(owner)))
        .map(([owner, segments]) => ({ owner, segments }));
      const resetOwners = [...prior.keys()].filter((owner) => !current.has(owner));
      wire = {
        ...request,
        source: undefined,
        segments: undefined,
        updates,
        resetOwners,
        updateMode: "delta",
      };
    }
    return {
      request: wire,
      confirm: () => {
        this.acknowledged = snapshot;
      },
    };
  }
}
