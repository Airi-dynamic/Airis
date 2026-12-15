import type {
  LogicalDocument,
  LogicalDocumentNode,
  LogicalReadingShell,
  LogicalDocumentInterval,
} from "../logical-document";
import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import { logicalNativeState, nativeFoldSelector, type NativeFold } from "./logical-native-state";

export type LogicalComponentPresentation = { owner: string; key: string; input: "changed" | "unchanged" };
export type LogicalComponentState = {
  read(keys: string[], signal: AbortSignal): Promise<Map<string, unknown>>;
  edit(key: string, value: unknown): Promise<void>;
  present?(
    key: string,
    value: unknown,
    component: string,
    signal: AbortSignal,
    options?: Pick<LogicalComponentPresentation, "input">,
  ): Promise<void>;
};

export const logicalComponentInputAddress = (key: string): string =>
  logicalNodeAddress("component-input", key);

/** A member disclosure can change the layout of the whole connected graph.
 * Resolve its containing atomic row and finite layer paths; never enumerate
 * all member controls to decide whether a geometry generation is current. */
export async function logicalComponentInputChange(
  source: LogicalDocument,
  node: LogicalDocumentNode | LogicalReadingShell,
  signal: AbortSignal,
  prepared?: LogicalDocumentInterval,
): Promise<string | null> {
  if (!source.layout || !source.manifest.flow) return null;
  const position =
    prepared ??
    (await source.position(
      node.kind === "logical-node" ? node : await source.node(node.key, signal),
      signal,
    ));
  if (position.from >= source.manifest.flow.count) return null;
  const row = await source.layout.locate(position.from, signal),
    key = row.value.structure === "diagram" && row.value.component;
  if (!key) return null;
  const component = await source.node(key, signal);
  for (const hole of component.component?.holes ?? []) {
    const layer = await source.node(hole, signal),
      attributes = await source.attributes(layer, signal),
      classes = attributes.find((item) => item.name === "class")?.value.split(/\s+/u) ?? [];
    if (!classes.some((name) => ["dg-nodes", "dg-labels", "dg-groups"].includes(name))) continue;
    const bounds = await source.position(layer, signal);
    if (position.from >= bounds.from && position.to <= bounds.to) return logicalComponentInputAddress(key);
  }
  return null;
}
export async function restoreLogicalComponentFolds(
  root: HTMLElement,
  read: LogicalComponentState["read"],
  signal: AbortSignal,
): Promise<void> {
  const controls = [
    ...(root.matches(nativeFoldSelector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(nativeFoldSelector),
  ];
  const values = await read(
    controls.flatMap((node) => (node.dataset.logicalNode ? [node.dataset.logicalNode] : [])),
    signal,
  );
  signal.throwIfAborted();
  for (const control of controls) {
    const value = values.get(control.dataset.logicalNode ?? "") as NativeFold | undefined;
    if (!value) continue;
    control.hidden = value.hidden;
    if (control instanceof HTMLDetailsElement && value.open !== undefined) control.open = value.open;
  }
}
type Demand = { root: string; state?: LogicalComponentState };
const EVENT = "airi:logical-component-state";
type ComponentSnapshot = [string, unknown];
type CaptureDemand = { root: string; entries: ComponentSnapshot[] };
const CAPTURE_EVENT = "airi:logical-component-snapshot";

/** Capture only mounted owners' current scalar choices. Checkpoints do not
 * wait for background storage or enumerate retired components. Their durable
 * paged root still owns all previously released state. */
export function captureLogicalComponents(root: string): ComponentSnapshot[] {
  const detail: CaptureDemand = { root, entries: [] };
  dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail }));
  return detail.entries.sort(([a], [b]) => a.localeCompare(b));
}
export function observeLogicalComponentSnapshots(
  capture: (root: string) => Iterable<ComponentSnapshot>,
  signal: AbortSignal,
): void {
  addEventListener(
    CAPTURE_EVENT,
    (event) => {
      const detail = (event as CustomEvent<CaptureDemand>).detail;
      for (const entry of capture(detail.root)) detail.entries.push(entry);
    },
    { signal },
  );
}

/** Separately delivered renderers use the active reader's paged state head.
 * The event carries one owner interface, never an enumerated component table.
 * Compatibility articles retain their existing private native state owner. */
export function logicalComponentState(source: LogicalDocument): LogicalComponentState {
  const detail: Demand = { root: source.manifest.root };
  dispatchEvent(new CustomEvent(EVENT, { detail }));
  if (detail.state) return detail.state;
  if (source.manifest.nativeWindow) throw Error("逻辑组件缺少当前阅读状态所有者");
  return logicalNativeState(source);
}

export function configureLogicalComponentState(
  root: string,
  state: () => LogicalComponentState,
  signal: AbortSignal,
): void {
  signal.throwIfAborted();
  addEventListener(
    EVENT,
    (event) => {
      const detail = (event as CustomEvent<Demand>).detail;
      if (detail.root === root) detail.state = state();
    },
    { signal },
  );
}
