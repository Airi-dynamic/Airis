import { logicalDocumentFromPage, type LogicalDocumentNode } from "../logical/logical-document";

type NavigationDemand = {
  target: HTMLElement;
  signal: AbortSignal;
  result?: Promise<void>;
};
const navigationEvent = "airi:navigate-figure-target";

/** The main reader owns document placement and focus after a figure has
 * prepared its member. Its navigation state must not be bundled again with
 * the optional diagram runtime. */
export function configureFigureNavigation(
  navigate: (target: HTMLElement, signal: AbortSignal) => Promise<void>,
): void {
  addEventListener(navigationEvent, (event) => {
    const demand = (event as CustomEvent<NavigationDemand>).detail;
    demand.result = navigate(demand.target, demand.signal);
  });
}

export function navigateToFigureTarget(target: HTMLElement, signal: AbortSignal): Promise<void> {
  const demand: NavigationDemand = { target, signal };
  dispatchEvent(new CustomEvent(navigationEvent, { detail: demand }));
  return demand.result!;
}

type Reader = (
  member: Pick<LogicalDocumentNode, "key">,
  owner: string,
  signal: AbortSignal,
  hold?: boolean,
) => Promise<HTMLElement | null>;
const readers = new Map<string, Reader>();
const address = (root: string, figure: string) => root + ":" + figure;
type Demand = {
  root: string;
  figure: string;
  member: Pick<LogicalDocumentNode, "key">;
  owner: string;
  signal: AbortSignal;
  hold?: true;
  result?: Promise<HTMLElement | null>;
};
let listening = false;

/** Only mounted component lifetimes register here. The immutable document
 * index locates omitted members; the registry never enumerates their owners. */
export function registerFigureTarget(root: string, figure: string, reader: Reader): () => void {
  const key = address(root, figure);
  readers.set(key, reader);
  if (!listening) {
    listening = true;
    // Diagram and reader programs are separate delivery units. Demand crosses
    // that existing window boundary without duplicating an owner directory.
    addEventListener("airi:materialize-figure-owner", (event) => {
      const detail = (event as CustomEvent<Demand>).detail;
      const current = readers.get(address(detail.root, detail.figure));
      if (current) detail.result = current(detail.member, detail.owner, detail.signal, detail.hold);
    });
  }
  dispatchEvent(new CustomEvent("airi:figure-target-ready", { detail: { root, figure } }));
  return () => {
    if (readers.get(key) === reader) readers.delete(key);
  };
}
/** A mounted search endpoint transfers from destination preparation to its
 * visible focus lifetime before the preparation's cancellation retires it. */
export async function holdFigureTarget(target: Element, signal: AbortSignal) {
  const member = target.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]"),
    figure = member?.closest<HTMLElement>("[data-diagram][data-logical-node]"),
    owner = target.closest<HTMLElement>("[id]")?.id,
    source = logicalDocumentFromPage();
  if (!source || !member || !owner) return;
  const detail: Demand | null =
    member.dataset.logicalNode && figure?.dataset.logicalNode
      ? {
          root: source.manifest.root,
          figure: figure.dataset.logicalNode,
          member: { key: member.dataset.logicalNode },
          owner,
          signal,
        }
      : await figureDemand(owner, signal);
  if (!detail) return;
  signal.throwIfAborted();
  detail.hold = true;
  const retain = () => {
    dispatchEvent(new CustomEvent("airi:materialize-figure-owner", { detail }));
    if (detail.result) removeEventListener("airi:figure-target-ready", ready);
  };
  const ready = (event: Event) => {
    const mounted = (event as CustomEvent<{ root: string; figure: string }>).detail;
    if (mounted.root === detail.root && mounted.figure === detail.figure) retain();
  };
  // Compatibility pages can expose the raw owner before its deferred diagram
  // has a controller. Transfer the lease as soon as that controller registers,
  // before its first member window retires the raw endpoint.
  addEventListener("airi:figure-target-ready", ready, { signal });
  retain();
  return detail.result;
}
async function figureDemand(owner: string, signal: AbortSignal): Promise<Demand | null> {
  const source = logicalDocumentFromPage();
  if (!source) return null;
  let node = await source.resolve(owner, signal),
    member: LogicalDocumentNode | null = null;
  while (node) {
    const attributes = new Map((await source.attributes(node, signal)).map((row) => [row.name, row.value]));
    if (
      !member &&
      ["data-dg-node", "data-dg-group", "data-dg-edge-label"].some((name) => attributes.has(name))
    )
      member = node;
    if (attributes.has("data-diagram")) {
      if (!member) return null;
      return { root: source.manifest.root, figure: node.key, member, owner, signal };
    }
    node = node.parent ? await source.node(node.parent, signal) : null;
  }
  return null;
}
export async function prepareFigureTarget(
  owner: string,
  signal = new AbortController().signal,
): Promise<HTMLElement | null> {
  const live = document.getElementById(owner);
  if (live && !live.closest("[data-diagram]")) return null;
  const detail = await figureDemand(owner, signal);
  if (!detail) return null;
  dispatchEvent(new CustomEvent("airi:materialize-figure-owner", { detail }));
  return (await detail.result) ?? null;
}
