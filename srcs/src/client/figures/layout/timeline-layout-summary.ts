/** The single-lane timeline's cross-event facts. Individual row heights and
 * nested groups remain native layout; this is never a replacement row model. */
export type TimelineLayoutSummary = {
  available: number;
  labelWidth: number;
  contentWidth: number;
  sourceWidth: number;
};

export type TimelineTextFacts = { labelWidth: number; atomWidth: number; sourceWidth: number };

/** Events wrap inside their time region. Only an indivisible name can require
 * a wider canvas; prose and outcomes do not create cross-event columns. */
export function timelineContentWidth(available: number, label: number, atom: number, lanes = 1, minimum = 0) {
  return Math.max(minimum, available, label + 48 + lanes * (atom + 26));
}

export class TimelineLayoutAccumulator {
  private label = 52;
  private atom = 0;
  private source = 0;

  constructor(readonly available: number) {}

  include(facts: TimelineTextFacts) {
    this.label = Math.max(this.label, facts.labelWidth);
    this.atom = Math.max(this.atom, facts.atomWidth);
    this.source = Math.max(this.source, facts.sourceWidth);
  }

  finish(): TimelineLayoutSummary {
    return {
      available: this.available,
      labelWidth: this.label,
      contentWidth: timelineContentWidth(this.available, this.label, this.atom),
      sourceWidth: this.source + 24,
    };
  }
}

// A prepared window owns the association. Releasing its DOM releases this
// handle too; visited timelines do not accumulate in a document-wide table.
const prepared = new WeakMap<HTMLElement, TimelineLayoutSummary>();
const identities = new WeakMap<HTMLElement, string>();
export function preparedTimelineLayout(block: HTMLElement): TimelineLayoutSummary | undefined {
  return prepared.get(block);
}
export function setPreparedTimelineLayout(
  block: HTMLElement,
  summary: TimelineLayoutSummary,
  identity?: string,
): void {
  prepared.set(block, summary);
  if (identity !== undefined) identities.set(block, identity);
}
export function preparedTimelineLayoutIdentity(block: HTMLElement): string | undefined {
  return identities.get(block);
}
export function transferPreparedTimelineLayout(live: HTMLElement, source: HTMLElement): void {
  const summary = prepared.get(source);
  if (summary) prepared.set(live, summary);
  const identity = identities.get(source);
  if (identity !== undefined) identities.set(live, identity);
}
