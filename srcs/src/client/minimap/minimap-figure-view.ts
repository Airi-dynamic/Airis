/** Project only already-mounted figures' explicit paint states. Capture owner,
 * digest and identities before immutable I/O; never mount reader content or read
 * the controllers' saved-state maps. Each renderer keeps its own positional index. */
import { figureCameraIsBaseline, figurePresentation } from "../figures/figure-presentation";
import { focusFigurePath } from "../figures/analytic-figures";
import { captureCodeViewProjection, reviewDiffNarrow } from "../code/code-view-state";
type FigureView = {
  scale: number;
  mode: string;
  left: number;
  top: number;
  focus?: string;
  relations?: number;
};
const families = [
  {
    marker: "data-diagram",
    selector: "[data-diagram]",
    spec: ".dg-spec",
    view: "dgView",
    modes: ["readable", "fit", "actual", "manual"],
  },
  {
    marker: "data-figure",
    selector: "[data-figure]",
    spec: ".af-spec",
    view: "afView",
    modes: ["readable", "fit", "actual", "manual", "in", "out"],
  },
] as const;
const selector = families.map((family) => family.selector).join(",");
const familyOf = (figure: HTMLElement) => {
  const matching = families.filter((family) => figure.matches(family.selector));
  return matching.length === 1 ? matching[0] : undefined;
};
export function readMinimapFigureView(figure: HTMLElement): FigureView | undefined {
  const family = familyOf(figure);
  if (!family) return;
  try {
    const value = JSON.parse(figure.dataset[family.view] ?? "null");
    if (
      value &&
      (family.modes as readonly string[]).includes(value.mode) &&
      Number.isFinite(value.scale) &&
      value.scale > 0 &&
      value.scale <= 2 &&
      Number.isFinite(value.left) &&
      value.left >= 0 &&
      Number.isFinite(value.top) &&
      value.top >= 0 &&
      (family.view !== "afView" || value.focus === undefined || typeof value.focus === "string")
    )
      return {
        scale: value.scale,
        mode: value.mode,
        left: value.left,
        top: value.top,
        ...(family.view === "afView" && value.focus !== undefined ? { focus: value.focus } : {}),
        ...(family.view === "dgView" && Number.isSafeInteger(value.relations) && value.relations > 0
          ? { relations: value.relations }
          : {}),
      };
  } catch {
    /* An invalid runtime marker cannot authorize a view projection. */
  }
}

export const minimapViewSelector = "[data-dg-view],[data-af-view],[data-code-scroll-left]";
export function hasCustomMinimapView(node: HTMLElement): boolean {
  const figure = readMinimapFigureView(node);
  if (figure) return !figureCameraIsBaseline(figure);
  if (Number(node.dataset.codeScrollLeft) > 0) return true;
  return (
    node.matches("[data-review-diff][data-code-scroll-left]:not([data-source-only])") &&
    (node.dataset.mode === "unified") !== matchMedia(reviewDiffNarrow).matches
  );
}

/** Bind once per prepared tree, before asynchronous input can outlive its owner.
 * View commits only write a camera on the existing native nodes and routes. */
export function captureMinimapFigureProjection(source: HTMLElement) {
  const codeViews = captureCodeViewProjection(source);
  const records = [
    ...(source.matches(selector) ? [source] : []),
    ...source.querySelectorAll<HTMLElement>(selector),
  ].map((figure) => {
    const family = familyOf(figure)!;
    const owner = figure.closest<HTMLElement>("[data-shard]") ?? source;
    return {
      figure,
      family,
      owner,
      digest: owner.dataset.shardDigest,
      spec: specOf(figure, family),
      revision: figurePresentation(figure)?.layoutRevision,
    };
  });
  return (target: HTMLElement, flowChanged?: () => void) => {
    const syncCode = codeViews(target, flowChanged);
    const mirrors = [
      ...(target.matches(selector) ? [target] : []),
      ...target.querySelectorAll<HTMLElement>(selector),
    ];
    const bindings = records.flatMap((record) => {
      const peers = records.filter((item) => item.family === record.family);
      const nodes = mirrors.filter((node) => familyOf(node) === record.family);
      const key = record.figure.dataset.logicalNode,
        byKey = key ? nodes.filter((node) => node.dataset.logicalNode === key) : [],
        byId = record.figure.id
          ? nodes.filter((node) => (node.dataset.minimapOriginId ?? node.id) === record.figure.id)
          : [];
      const mirror = key
        ? byKey.length === 1
          ? byKey[0]
          : undefined
        : byId.length === 1
          ? byId[0]
          : peers.length === nodes.length
            ? nodes[peers.indexOf(record)]
            : undefined;
      if (!mirror) return [];
      const spec = specOf(mirror, record.family);
      if (spec[0] !== record.spec[0] || spec[1] !== record.spec[1]) return [];
      let painted = "";
      return [
        {
          ...record,
          mirror,
          apply: (view: FigureView) => {
            const serialized = JSON.stringify(view);
            if (painted === serialized) return;
            const previous = painted ? (JSON.parse(painted) as FigureView) : readMinimapFigureView(mirror);
            if ((previous?.scale ?? 1) !== view.scale) flowChanged?.();
            painted = serialized;
            mirror.dataset[record.family.view] = serialized;
            const copyViewportBudget = (selector: string, property: string) => {
              const viewport = mirror.querySelector<HTMLElement>(selector);
              if (!viewport) return;
              const budget =
                record.figure.querySelector<HTMLElement>(selector)?.style.getPropertyValue(property) ?? "";
              if (viewport.style.getPropertyValue(property) === budget) return;
              viewport.style.setProperty(property, budget);
              flowChanged?.();
            };
            if (record.family.view === "afView") {
              const stage = mirror.querySelector<HTMLElement>(".af-stage");
              const viewport = mirror.querySelector<HTMLElement>(".af-scroll");
              if (!stage || !viewport) return;
              stage.style.zoom = String(view.scale);
              stage.style.transform = `translate(${-view.left / view.scale}px, ${-view.top / view.scale}px)`;
              stage.style.marginInline =
                record.figure.querySelector<HTMLElement>(".af-stage")?.style.marginInline ?? "0";
              copyViewportBudget(".af-scroll", "--af-viewport-budget");
              mirror.dataset.figureMode = view.mode;
              mirror.dataset.figureScale = String(view.scale);
              if (!previous || previous.focus !== view.focus) focusFigurePath(mirror, view.focus ?? "");
            } else {
              const stage = mirror.querySelector<HTMLElement>(".dg-stage");
              const sizer = mirror.querySelector<HTMLElement>(".dg-sizer");
              const originalStage = record.figure.querySelector<HTMLElement>(".dg-stage");
              const original = record.figure.querySelector<HTMLElement>(".dg-sizer");
              if (!stage || !sizer || !originalStage || !original) return;
              // The diagram camera centers its scaled graph by placing the
              // stage. Its one-pixel paint origin cannot center itself.
              stage.style.left = originalStage.style.left;
              stage.style.transform = originalStage.style.transform;
              sizer.style.width = original.style.width;
              sizer.style.height = original.style.height;
              sizer.style.transform = `translate(${-view.left}px, ${-view.top}px)`;
              copyViewportBudget(".dg-viewport", "--dg-viewport-budget");
              mirror.dataset.dgMode = view.mode;
            }
          },
        },
      ];
    });
    return (changed?: HTMLElement) => {
      if (changed?.matches("pre,[data-review-diff]")) return syncCode(changed);
      const targets = changed ? bindings.filter(({ figure }) => figure === changed) : bindings;
      let valid = changed ? targets.length === 1 : bindings.length === records.length && syncCode();
      for (const binding of targets) {
        const { figure, owner, digest, revision } = binding;
        if (!figure.isConnected || !source.contains(figure)) {
          valid = false;
          continue;
        }
        if (
          owner.dataset.shardDigest !== digest ||
          (figure.closest<HTMLElement>("[data-shard]") ?? source) !== owner ||
          figurePresentation(figure)?.layoutRevision !== revision
        ) {
          valid = false;
          continue;
        }
        const view = readMinimapFigureView(figure);
        if ((view?.relations ?? 0) !== (readMinimapFigureView(binding.mirror)?.relations ?? 0)) {
          valid = false;
          continue;
        }
        if (view) binding.apply(view);
      }
      return valid;
    };
  };
}
function figures(root: HTMLElement): HTMLElement[] {
  const owner = root.closest("[data-shard]");
  return [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)].filter(
    (figure) => figure.closest("[data-shard]") === owner,
  );
}
type Family = (typeof families)[number];
const specOf = (figure: HTMLElement, family: Family) =>
  [figure.getAttribute(family.marker), figure.querySelector(family.spec)?.textContent ?? null] as const;

/** Prepare a target before nested immutable shards replace its children. A
 * parent flow can never overwrite the independent child owner's projection. */
export function captureMinimapFigureViews(source: HTMLElement, live: boolean) {
  const owner = source.closest<HTMLElement>("[data-shard]") ?? source;
  const digest = owner.dataset.shardDigest;
  const sources = live ? figures(source) : [];
  const groups = families.map((family) => ({
    family,
    records: sources
      .filter((figure) => familyOf(figure) === family)
      .map((figure) => ({ figure, id: figure.id, spec: specOf(figure, family) })),
  }));
  return (target: HTMLElement): (() => void) => {
    const targets = figures(target);
    const mirrors = groups.map((group) => ({
      ...group,
      nodes: targets.filter((figure) => familyOf(figure) === group.family),
    }));
    // Bare clones can carry old runtime markers; immutable payloads must not
    // smuggle them into static native capture either, including nested owners.
    for (const figure of [
      ...(target.matches(selector) ? [target] : []),
      ...target.querySelectorAll<HTMLElement>(selector),
    ])
      for (const family of families) delete figure.dataset[family.view];
    return () => {
      if (!live || owner.dataset.shardDigest !== digest) return;
      if ((source.closest<HTMLElement>("[data-shard]") ?? source) !== owner) return;
      for (const { family, records, nodes } of mirrors)
        for (const [index, mirror] of nodes.entries()) {
          if (!target.contains(mirror)) continue;
          const candidates = mirror.id
            ? records.filter((item) => item.id === mirror.id)
            : records.length === nodes.length && !records[index]?.id
              ? [records[index]]
              : [];
          if (candidates.length !== 1 || !candidates[0]) continue;
          if (
            mirror.id &&
            (sources.filter((figure) => figure.id === mirror.id).length !== 1 ||
              targets.filter((figure) => figure.id === mirror.id).length !== 1)
          )
            continue;
          const { figure, id, spec } = candidates[0];
          if (
            !figure.isConnected ||
            !source.contains(figure) ||
            figure.id !== id ||
            familyOf(figure) !== family ||
            (figure.closest<HTMLElement>("[data-shard]") ?? source) !== owner
          )
            continue;
          const now = specOf(figure, family),
            paint = specOf(mirror, family);
          if (
            spec[1] === null ||
            spec[0] !== now[0] ||
            spec[1] !== now[1] ||
            spec[0] !== paint[0] ||
            spec[1] !== paint[1]
          )
            continue;
          const view = readMinimapFigureView(figure);
          if (view) mirror.dataset[family.view] = JSON.stringify(view);
        }
    };
  };
}
