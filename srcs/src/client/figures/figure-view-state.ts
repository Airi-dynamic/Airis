/** Keep interactive view choices across a shard's DOM eviction. Only the
 * stable shard shell is a weak key; saved values never retain its old nodes. */
export type FigureViewState = {
  scale: number;
  mode: string;
  left: number;
  top: number;
  focus?: string;
};
const states = new WeakMap<HTMLElement, { digest: string; views: Map<string, FigureViewState> }>();

export function createFigureViewState(figure: HTMLElement, kind: "analytic" | "diagram") {
  const owner = figure.closest<HTMLElement>("[data-shard]") ?? figure;
  const digest = owner.dataset.shardDigest ?? "";
  const selector = kind === "analytic" ? "[data-figure]" : "[data-diagram]";
  const figures = [
    ...(owner.matches(selector) ? [owner] : []),
    ...owner.querySelectorAll<HTMLElement>(selector),
  ];
  const key = kind + ":" + (figure.id || figures.indexOf(figure));
  // A development replacement may reuse the shell for different authored
  // content. An old controller must not publish its view under that new digest.
  const current = () => owner.contains(figure) && (owner.dataset.shardDigest ?? "") === digest;
  return {
    read(): FigureViewState | undefined {
      if (!current()) return;
      const record = states.get(owner);
      const value = record?.digest === digest ? record.views.get(key) : undefined;
      return value && { ...value };
    },
    save(value: FigureViewState): void {
      if (!current()) return;
      let record = states.get(owner);
      if (!record || record.digest !== digest) {
        record = { digest, views: new Map() };
        states.set(owner, record);
      }
      record.views.set(key, { ...value });
    },
  };
}
