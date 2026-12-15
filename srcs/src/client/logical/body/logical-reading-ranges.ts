import {
  mergeLogicalDocumentIntervals,
  type LogicalDocument,
  type LogicalDocumentNode,
  type LogicalDocumentInterval,
  type LogicalDocumentPaths,
  type LogicalWindowPreparation,
} from "../logical-document";
import { logicalDirectoryCache } from "../logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { nativeStructureChild, nativeStructureChildren } from "../../figures/layout/native-structure-source";

type Support = {
  ranges: LogicalDocumentInterval[];
  shells: { key: string; from: number; to: number }[];
};
type SupportWait = { operation: string; target: string; ms?: number; started: number };
type SupportTrace = {
  current?: {
    kind: string;
    owner: string;
    started: number;
    wait?: SupportWait;
    lastWait?: SupportWait;
    interrupted?: SupportWait;
  };
  last?: { kind: string; owner: string; ms: number; aborted: boolean; wait?: SupportWait };
};

/** Context has a finite native control surface and five domain phases. Their
 * headers stay available around a partial body without preparing each phase's
 * prose or its source model. All references use the same logical directory. */
export async function logicalReadingRanges(
  source: LogicalDocument,
  requested: LogicalDocumentInterval[],
  signal: AbortSignal,
  componentShells = false,
  paths?: LogicalDocumentPaths,
  options: { controls?: boolean } = {},
): Promise<{ ranges: LogicalDocumentInterval[]; shells: { key: string; from: number; to: number }[] }> {
  signal.throwIfAborted();
  const trace = new URL(location.href).searchParams.has("reader-timing"),
    started = trace ? performance.now() : 0,
    supportTrace: SupportTrace | undefined = trace ? {} : undefined,
    phases: Partial<
      Record<Parameters<NonNullable<LogicalWindowPreparation["observe"]>>[0], { calls: number; ms: number }>
    > = {},
    observe: LogicalWindowPreparation["observe"] = trace
      ? (phase, ms) => {
          const value = (phases[phase] ??= { calls: 0, ms: 0 });
          value.calls++;
          value.ms += ms;
        }
      : undefined;
  const task = new AbortController(),
    abort = () => task.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await prepareReadingRanges(
      source,
      requested,
      task.signal,
      componentShells,
      paths,
      options.controls !== false,
      observe,
      supportTrace,
    );
  } finally {
    task.abort();
    signal.removeEventListener("abort", abort);
    if (trace)
      console.debug(
        "[reader timing] reading-paths",
        JSON.stringify({
          totalMs: performance.now() - started,
          controls: options.controls !== false,
          phases,
          support: supportTrace,
        }),
      );
  }
}

async function prepareReadingRanges(
  source: LogicalDocument,
  requested: LogicalDocumentInterval[],
  signal: AbortSignal,
  componentShells: boolean,
  paths: LogicalDocumentPaths | undefined,
  controls: boolean,
  observe?: LogicalWindowPreparation["observe"],
  supportTrace?: SupportTrace,
): Promise<{ ranges: LogicalDocumentInterval[]; shells: { key: string; from: number; to: number }[] }> {
  const budget = createReaderTaskBudget(signal),
    ranges = mergeLogicalDocumentIntervals(requested),
    shells: { key: string; from: number; to: number }[] = [],
    bodies = new Map<string, LogicalDocumentNode>(),
    sections = new Map<string, LogicalDocumentNode>(),
    hosts = new Map<string, LogicalDocumentNode>(),
    structures = new Map<string, LogicalDocumentNode>(),
    byteTables = new Map<string, LogicalDocumentNode>(),
    disclosures = new Map<string, LogicalDocumentNode>(),
    nodes = new Map<string, LogicalDocumentNode>(),
    positions = new Map<string, { from: number; to: number }>(),
    attributes = new Map<string, Promise<Map<string, string>>>();
  const attribute = async (node: LogicalDocumentNode, name: string) => {
    let values = attributes.get(node.key);
    if (!values) {
      const started = observe ? performance.now() : 0;
      values = source
        .attributes(node, signal)
        .then((rows) => new Map(rows.map((row) => [row.name, row.value])))
        .finally(() => observe?.("attributes", performance.now() - started));
      attributes.set(node.key, values);
    }
    return (await values).get(name);
  };
  const remember = (node: LogicalDocumentNode, from: number) => {
    nodes.set(node.key, node);
    positions.set(node.key, { from, to: from + node.span!.count });
  };
  const waitFor = async <T>(operation: string, target: string, load: () => Promise<T>) => {
    const current = supportTrace?.current,
      wait = current ? { operation, target, started: performance.now() } : undefined;
    if (current) current.wait = wait;
    try {
      return await load();
    } finally {
      if (current && wait) {
        current.lastWait = { ...wait, ms: performance.now() - wait.started };
        if (signal.aborted) current.interrupted ??= current.lastWait;
        current.wait = undefined;
      }
    }
  };
  const position = async (node: LogicalDocumentNode) =>
    positions.get(node.key) ??
    (await waitFor("position", node.key, () => source.position(node, signal, paths)));
  const children = async function* (node: LogicalDocumentNode) {
    const current = supportTrace?.current,
      wait = current ? { operation: "children", target: node.key, started: performance.now() } : undefined;
    if (current) current.wait = wait;
    try {
      const start = positions.get(node.key)?.from;
      if (start !== undefined && node.span && node.type !== "unit") {
        for await (const child of source.childrenInRange(
          node,
          0,
          node.span.count,
          signal,
          observe,
          false,
          paths,
        )) {
          remember(child.node, start + child.start);
          yield child.node;
        }
      } else
        for await (const child of source.children(node, 0, node.children.count, signal, paths)) {
          nodes.set(child.key, child);
          yield child;
        }
    } finally {
      if (current && wait) {
        current.lastWait = { ...wait, ms: performance.now() - wait.started };
        if (signal.aborted) current.interrupted ??= current.lastWait;
        current.wait = undefined;
      }
    }
  };
  // Descend only the requested paths. Child pages already carry authenticated
  // descriptors and relative flow offsets; walking back from every terminal
  // would turn one visible window into hundreds of random address lookups.
  // These maps live for this preparation only, including its finite controls.
  const root = await source.read(source.manifest.root, signal, undefined, paths),
    pending = [{ node: root, from: 0, ranges }];
  remember(root, 0);
  const visit = async (current: (typeof pending)[number]) => {
    const pause = budget();
    if (pause) await pause;
    const node = current.node;
    if (componentShells && node.component) return;
    if (controls && node.type === "element") {
      if (node.tag === "details") disclosures.set(node.key, node);
      if (node.tag === "div" && (await attribute(node, "data-context-body")) !== undefined)
        bodies.set(node.key, node);
      if ((await attribute(node, "data-reader-section")) !== undefined) sections.set(node.key, node);
      const classes = (await attribute(node, "class"))?.split(/\s+/u) ?? [];
      if (classes.includes("bl-table")) byteTables.set(node.key, node);
      if (classes.includes("context-host")) hosts.set(node.key, node);
      if (classes.includes("reader-block-shell") && (await attribute(node, "data-native-structure")))
        structures.set(node.key, node);
    }
    // A requested layout record already contains its whole native formatting
    // unit. Its internal controls travel with that unit; there is no partially
    // omitted Context/Section body to support below it. Walking every syntax
    // span again here would make model preparation duplicate DOM preparation.
    if (node.layoutRoot === true) return;
    if (node.type === "element" || node.type === "fragment" || (node.type === "shard" && node.children.count))
      for await (const child of source.childrenInRanges(node, current.ranges, signal, paths, observe)) {
        const pause = budget();
        if (pause) await pause;
        const from = current.from + child.start;
        remember(child.node, from);
        pending.push({ node: child.node, from, ranges: child.ranges });
      }
  };
  // Independent requested paths share the same authenticated resource channel.
  // Keep just four node reads active; a giant document does not create a task
  // per node. The owning task also aborts siblings on failure or cancellation.
  while (pending.length) await Promise.all(pending.splice(-4).map(visit));
  // Text mirrors need the same authenticated selected paths and payloads,
  // without adjoining reader controls or their discovery work.
  if (!controls) return { ranges, shells };
  const include = async (support: Support, node: LogicalDocumentNode) => {
    const bounds = await position(node);
    support.ranges.push({ from: bounds.from, to: bounds.to });
    return bounds;
  };
  const supportFor = async (kind: string, node: LogicalDocumentNode, build: () => Promise<Support>) => {
    const pause = budget();
    if (pause) await pause;
    // These recipes depend on the immutable generation, not on the reader's
    // folds or viewport. They share the existing directory cache byte budget;
    // there is no growing collection of visited Contexts outside that budget.
    const key = `reading-support:${source.manifest.root}:${kind}:${node.key}`;
    let support = logicalDirectoryCache.getValue<Support>(key);
    if (!support) {
      const current = supportTrace ? { kind, owner: node.key, started: performance.now() } : undefined;
      if (supportTrace) supportTrace.current = current;
      try {
        support = await build();
      } finally {
        if (supportTrace && current) {
          supportTrace.last = {
            kind,
            owner: node.key,
            ms: performance.now() - current.started,
            aborted: signal.aborted,
            wait: supportTrace.current?.interrupted ?? supportTrace.current?.lastWait,
          };
          supportTrace.current = undefined;
        }
      }
      signal.throwIfAborted();
      logicalDirectoryCache.putValue(key, support, JSON.stringify(support).length * 2);
    }
    ranges.push(...support.ranges);
    shells.push(...support.shells);
  };
  const childWithClass = async (node: LogicalDocumentNode, name: string) => {
    for await (const child of children(node)) {
      if (child.type !== "element") continue;
      if ((await attribute(child, "class"))?.split(/\s+/u).includes(name)) return child;
    }
    return null;
  };
  const stages = async function* (node: LogicalDocumentNode): AsyncGenerator<string> {
    const stage = await attribute(node, "data-context-stage");
    if (stage) {
      yield stage;
      // The control already names its phase. Its formatted label is not
      // another control inventory and must not trigger native preparation.
      return;
    }
    // A collapse control has no phase target. Its label can be an opaque
    // native fragment, but rendering that fragment cannot discover a stage.
    if ((await attribute(node, "data-context-collapse")) !== undefined) return;
    if (node.type === "element" || node.type === "fragment") {
      for await (const child of children(node)) yield* stages(child);
    } else if (!stage && ["unit", "markup", "shard", "slice"].includes(node.type)) {
      // Compatibility recipes can carry several controls in one native unit.
      // Current paragraphs and buttons expose their own authenticated metadata.
      const bounds = await position(node),
        controls = await source.prepareRanges([{ from: bounds.from, to: bounds.to }], signal, { paths });
      for (const button of controls.querySelectorAll<HTMLElement>("[data-context-stage]"))
        yield button.dataset.contextStage!;
      controls.replaceChildren();
    }
  };
  for (const structure of structures.values())
    await supportFor("structure-controls", structure, async () => {
      const support: Support = { ranges: [], shells: [] },
        tools = await childWithClass(structure, "reader-block-tools"),
        block = await childWithClass(structure, "reader-block");
      if (tools) await include(support, tools);
      if (block)
        for await (const child of children(block))
          if (child.tag === "summary") {
            await include(support, child);
            break;
          }
      if ((await attribute(structure, "data-native-structure")) === "matrix") {
        const scroll = await nativeStructureChild(source, block ?? structure, "mx-scroll", signal, paths),
          grid = scroll && (await nativeStructureChild(source, scroll, "mx-grid", signal, paths)),
          header = grid && (await nativeStructureChild(source, grid, "mx-headrow", signal, paths));
        if (header) await include(support, header);
      }
      return support;
    });
  for (const table of byteTables.values())
    await supportFor("byte-table-header", table, async () => {
      const support: Support = { ranges: [], shells: [] },
        bounds = await position(table),
        first = source.layout && (await source.layout.locate(bounds.from, signal));
      // Old generations own the complete group as one native record. Current
      // row directories expose their original first header independently.
      if (first && first.value.from === bounds.from && first.value.to <= bounds.to)
        support.ranges.push({ from: first.value.from, to: first.value.to });
      return support;
    });
  // The active ancestor path must retain each real disclosure label. Omitting
  // it makes the browser invent an anonymous "Details" control and changes
  // native geometry, even though its logical children still exist.
  for (const disclosure of disclosures.values())
    await supportFor("disclosure-head", disclosure, async () => {
      const support: Support = { ranges: [], shells: [] };
      for await (const child of nativeStructureChildren(source, disclosure, signal, paths))
        if (child.node.tag === "summary") {
          await include(support, child.node);
          break;
        }
      return support;
    });
  for (const section of sections.values())
    await supportFor("section", section, async () => {
      const support: Support = { ranges: [], shells: [] },
        heading = await childWithClass(section, "section-head");
      if (heading) await include(support, heading);
      const body = await childWithClass(section, "section-body");
      if (body) {
        const bounds = await position(body);
        support.shells.push({ key: body.key, from: bounds.from, to: bounds.to });
      }
      return support;
    });
  for (const host of hosts.values())
    await supportFor("host", host, async () => {
      const support: Support = { ranges: [], shells: [] },
        tools = await childWithClass(host, "reader-block-tools");
      if (tools) await include(support, tools);
      return support;
    });
  // A Context's entry does not demand its body or phase navigation. Bodies
  // join this set only when an actual requested path enters them. A restored
  // expanded body follows that same path; authored hidden attributes do not
  // decide whether its controls are needed.
  for (const body of bodies.values())
    await supportFor("body", body, async () => {
      const support: Support = { ranges: [], shells: [] };
      let ancestor = body;
      while (ancestor.parent) {
        const key = ancestor.parent;
        ancestor = nodes.get(key) ?? (await waitFor("ancestor", key, () => source.node(key, signal, paths)));
        const classes = (await attribute(ancestor, "class"))?.split(/\s+/u) ?? [];
        if (!classes.includes("context-host")) continue;
        const tools = await childWithClass(ancestor, "reader-block-tools");
        if (tools) await include(support, tools);
        break;
      }
      if (body.parent) {
        const parent = body.parent,
          component =
            nodes.get(parent) ?? (await waitFor("parent", parent, () => source.node(parent, signal, paths))),
          entry = await childWithClass(component, "ctx-entry-slot");
        if (entry) await include(support, entry);
      }
      const toolbar = await childWithClass(body, "ctx-toolbar");
      if (toolbar) {
        await include(support, toolbar);
        for await (const stage of stages(toolbar)) {
          const phase = await waitFor("phase-alias", stage, () =>
            source.resolveWithin(body, stage, signal, paths),
          );
          if (!phase) continue;
          if (["shard", "markup", "unit", "slice"].includes(phase.type)) {
            await include(support, phase);
            continue;
          }
          if (phase.tag !== "details") continue;
          for await (const child of children(phase))
            if (child.tag === "summary") {
              await include(support, child);
              break;
            }
        }
      }
      support.ranges = mergeLogicalDocumentIntervals(support.ranges);
      return support;
    });
  return { ranges: mergeLogicalDocumentIntervals(ranges), shells };
}
