import type { LogicalDocumentInterval } from "./logical-document";
import { bindNativeFlowGap, bindNativeFlowReadingUnit } from "../figures/measurement/native-flow-gap";
import { isReadingWindowTail } from "../reading/windows/reading-window-decorators";

export type LogicalWindowGap = LogicalDocumentInterval & {
  node: HTMLElement | null;
  height: number;
  extent: number;
  cutBefore?: number;
  cutAfter?: number;
};
type Position = LogicalDocumentInterval;
type Child = { node: Node; position: Position; key?: string; host?: Node };
type LiveGroup = { nodes: Node[]; parent?: string };
type LiveParent = { node: HTMLElement; children: Child[]; gaps: LogicalWindowGap[] };

/** Own only the mounted native shells and units. A new scrolling frontier
 * contributes children to these same parents; it does not replace their tree. */
export function createLogicalWindowHost(options: {
  article: HTMLElement;
  key(node: Node): string | null;
  host(node: Node): Node;
  decoration(node: Node): boolean;
  sync(live: HTMLElement, prepared: HTMLElement): void;
  upgrade(live: HTMLElement, prepared: HTMLElement): void;
  place(parent: HTMLElement, node: Node, before: Node | null): void;
  retire(node: Node): void;
}) {
  let positions = new Map<string, Position>(),
    atomic = new Set<string>(),
    containers = new Set<string>(),
    bindings = new WeakMap<Node, string>(),
    revision = 0,
    ready = false;
  const groups = new Map<string, LiveGroup>(),
    parents = new Map<string, LiveParent>(),
    unitCounts = new Map<string, number>(),
    markerBounds = new Map<string, Position>();
  const key = (node: Node) => options.key(node) ?? bindings.get(node);
  const position = (node: Node, next: ReadonlyMap<string, Position>) => {
    const id = key(node);
    return id ? (next.get(id) ?? positions.get(id)) : undefined;
  };
  const isGap = (node: Node) =>
    node instanceof HTMLElement &&
    (node.hasAttribute("data-logical-gap") ||
      (node.getAttribute("role") === "presentation" &&
        node.firstElementChild?.hasAttribute("data-logical-gap")));
  const control = (node: Node) => {
    const host = options.host(node);
    return (
      host instanceof Element &&
      host.matches("summary,.section-head,.ctx-toolbar,.ctx-entry-slot,.reader-block-tools")
    );
  };
  const gapParent = (node: HTMLElement) =>
    (node.parentElement?.getAttribute("role") === "presentation" ? node.parentElement : node).parentNode;
  const childrenOf = (parent: HTMLElement, known: ReadonlyMap<string, Position>): Child[] => {
    const result: Child[] = [];
    let cursor = position(parent, known)?.from ?? 0;
    for (const node of parent.childNodes) {
      if (isGap(node) || options.decoration(node)) continue;
      const bounds = position(node, known),
        tail = isReadingWindowTail(node, key(parent)) ? position(parent, known)!.to : cursor,
        span = bounds ?? { from: tail, to: tail };
      result.push({ node, host: options.host(node), position: span, key: key(node) ?? undefined });
      cursor = Math.max(cursor, span.to);
    }
    return result;
  };
  const placedChild = (child: Child): Child => {
    const host = child.host ?? options.host(child.node);
    let node = host;
    // Search/code presentation can wrap or unwrap a mounted unit after adopt.
    // Its authored host stays stable; follow only that proven wrapper chain.
    while (node.parentNode && options.host(node.parentNode) === host) node = node.parentNode;
    return { ...child, node, host };
  };
  const countUnit = (id: string, delta: number) => {
    let cursor: string | undefined = id;
    while (cursor) {
      unitCounts.set(cursor, (unitCounts.get(cursor) ?? 0) + delta);
      cursor = groups.get(cursor)?.parent;
    }
  };
  const bindUnit = (group: LiveGroup | undefined, complete: boolean) => {
    for (const node of group?.nodes ?? []) bindNativeFlowReadingUnit(node, complete);
  };
  const adopt = (
    next: ReadonlyMap<string, Position>,
    nodes: ReadonlyMap<string, Node>,
    units: ReadonlySet<string>,
    shells: ReadonlySet<string>,
    knownGaps: readonly LogicalWindowGap[] = [],
    knownMarkers: ReadonlyMap<string, Position> = new Map(),
  ) => {
    const markers = new Map([...markerBounds, ...knownMarkers]);
    revision++;
    for (const group of groups.values()) bindUnit(group, false);
    groups.clear();
    parents.clear();
    unitCounts.clear();
    markerBounds.clear();
    const kept = new Map<string, Position>(),
      keep = (node: Node) => {
        const id = key(node),
          bounds = id && (next.get(id) ?? positions.get(id));
        if (id && bounds) kept.set(id, bounds);
        return id;
      };
    for (const [id, node] of nodes) bindings.set(node, id);
    const pending: { node: Node; parent?: string }[] = [{ node: options.article }];
    while (pending.length) {
      const { node, parent } = pending.pop()!,
        id = keep(node);
      if (id && kept.has(id)) {
        let group = groups.get(id);
        if (!group) groups.set(id, (group = { nodes: [], parent }));
        group.nodes.push(options.host(node));
      }
      if (id && (units.has(id) || !shells.has(id))) continue;
      const host = options.host(node);
      if (id && host instanceof HTMLElement)
        parents.set(id, { node: host, children: childrenOf(host, next), gaps: [] });
      for (const child of [...host.childNodes].reverse())
        if (!options.decoration(child) && !isGap(child)) pending.push({ node: child, parent: id ?? parent });
    }
    const empty = new Map<string, LogicalWindowGap[]>();
    for (const gap of knownGaps) {
      if (gap.node) {
        const parent = gapParent(gap.node),
          id = parent && key(parent);
        if (id) parents.get(id)?.gaps.push(gap);
      } else {
        const range = `${gap.from}:${gap.to}`,
          values = empty.get(range) ?? [];
        values.push(gap);
        empty.set(range, values);
      }
    }
    // Zero-height omissions have no DOM node. Associate them with their
    // authored parent once, along the same finite mounted child frontier.
    for (const [id, parent] of parents) {
      const bounds = kept.get(id);
      if (!bounds) continue;
      let cursor = bounds.from;
      for (const child of [...parent.children, { position: { from: bounds.to, to: bounds.to } }]) {
        if (cursor < child.position.from) {
          const gap = empty.get(`${cursor}:${child.position.from}`)?.pop();
          if (gap) parent.gaps.push(gap);
        }
        cursor = Math.max(cursor, child.position.to);
      }
    }
    positions = kept;
    atomic = new Set([...units].filter((id) => kept.has(id)));
    containers = new Set([...shells].filter((id) => kept.has(id)));
    for (const id of atomic) {
      bindUnit(groups.get(id), true);
      countUnit(id, 1);
    }
    // Complete transactions already chose native marker/projection state.
    // Adopt only the source fact, retaining it while its real item is mounted.
    for (const [id, bounds] of markers)
      if (groups.get(id)?.nodes.some((node) => node instanceof HTMLElement && node.localName === "li"))
        markerBounds.set(id, bounds);
    ready = kept.has(options.key(options.article) ?? "");
  };
  return {
    get ready() {
      return ready;
    },
    has(id: string) {
      return groups.has(id);
    },
    keys(): ReadonlySet<string> {
      return new Set(groups.keys());
    },
    hasComplete(id: string) {
      return atomic.has(id);
    },
    completeKeys(): ReadonlySet<string> {
      return new Set(atomic);
    },
    node(id: string): Node | undefined {
      const node = groups.get(id)?.nodes[0];
      return node && options.host(node);
    },
    reset() {
      revision++;
      ready = false;
      for (const group of groups.values()) bindUnit(group, false);
      positions.clear();
      atomic.clear();
      containers.clear();
      bindings = new WeakMap();
      groups.clear();
      parents.clear();
      unitCounts.clear();
      markerBounds.clear();
    },
    adopt,
    /** A decoded frontier joins its actual native parents. Existing units and
     * their layout/controllers do not enter another private window candidate. */
    async prepareLocal(input: {
      root: HTMLElement;
      positions: ReadonlyMap<string, Position>;
      bindings: ReadonlyMap<string, Node>;
      atomic: ReadonlySet<string>;
      containers: ReadonlySet<string>;
      markers?: ReadonlyMap<string, Position>;
      retire?: Iterable<string>;
      signal: AbortSignal;
      gap(from: number, to: number): Promise<LogicalWindowGap>;
    }) {
      input.signal.throwIfAborted();
      const plannedRevision = revision,
        rootKey = key(options.article),
        nextPositions = new Map([...positions, ...input.positions]),
        incoming = new Map<string, LiveGroup>(),
        incomingParents = new Map<string, LiveParent>();
      for (const [id, node] of input.bindings) bindings.set(node, id);
      const pending: { node: Node; parent?: string }[] = [{ node: input.root }];
      while (pending.length) {
        const { node, parent } = pending.pop()!,
          id = key(node),
          host = options.host(node);
        if (id && nextPositions.has(id)) {
          let group = incoming.get(id);
          if (!group) incoming.set(id, (group = { nodes: [], parent }));
          group.nodes.push(host);
        }
        if (id && (input.atomic.has(id) || !input.containers.has(id))) continue;
        if (id && host instanceof HTMLElement)
          incomingParents.set(id, { node: host, children: childrenOf(host, nextPositions), gaps: [] });
        for (const child of [...host.childNodes].reverse())
          if (!options.decoration(child) && !isGap(child))
            pending.push({ node: child, parent: id ?? parent });
      }
      const upgrades = new Map<string, { live: HTMLElement; prepared: HTMLElement }>();
      for (const id of input.atomic) {
        if (atomic.has(id)) continue;
        const live = groups.get(id)?.nodes[0],
          prepared = incoming.get(id)?.nodes[0];
        if (live instanceof HTMLElement && prepared instanceof HTMLElement)
          upgrades.set(id, { live, prepared });
      }
      const retired = new Set<string>(),
        retire = (id: string) => {
          // A frontier's real ancestor remains shared with its incoming unit.
          if (id === rootKey || incoming.has(id) || retired.has(id)) return;
          retired.add(id);
          for (const child of parents.get(id)?.children ?? []) if (child.key) retire(child.key);
        };
      for (const id of input.retire ?? []) retire(id);
      const removedCounts = new Map<string, number>();
      for (const id of retired) {
        if (!atomic.has(id)) continue;
        let cursor: string | undefined = id;
        while (cursor) {
          removedCounts.set(cursor, (removedCounts.get(cursor) ?? 0) + 1);
          cursor = groups.get(cursor)?.parent;
        }
      }
      const retainControl = (id: string) => {
        if (!retired.delete(id)) return;
        if (atomic.has(id)) {
          let cursor: string | undefined = id;
          while (cursor) {
            removedCounts.set(cursor, (removedCounts.get(cursor) ?? 0) - 1);
            cursor = groups.get(cursor)?.parent;
          }
        }
        for (const child of parents.get(id)?.children ?? []) if (child.key) retainControl(child.key);
      };
      // A toolbar/summary belongs to the retained native parent, even after
      // its own source row leaves the reading band. Whole-parent retirement
      // still releases its controls when no mounted unit needs that shell.
      for (const id of [...retired]) {
        const group = groups.get(id),
          parent = group?.parent;
        if (
          group &&
          parent &&
          !retired.has(parent) &&
          group.nodes.some(control) &&
          (incoming.has(parent) || (unitCounts.get(parent) ?? 0) > (removedCounts.get(parent) ?? 0))
        )
          retainControl(id);
      }
      // Retirement releases empty ancestor shells and their controls too.
      // Counts belong to mounted units, so no retained subtree is searched.
      for (const id of [...retired]) {
        let parent = groups.get(id)?.parent;
        while (parent && parent !== rootKey && !incoming.has(parent)) {
          if ((unitCounts.get(parent) ?? 0) > (removedCounts.get(parent) ?? 0)) break;
          retire(parent);
          parent = groups.get(parent)?.parent;
        }
      }
      const changed = new Set<string>();
      for (const id of retired) {
        const parent = groups.get(id)?.parent;
        if (parent && !retired.has(parent)) changed.add(parent);
      }
      for (const [id, parent] of incomingParents) {
        const live = parents.get(id);
        if (!live || parent.children.some((child) => child.key && !groups.has(child.key))) changed.add(id);
      }
      const patches: {
          id: string;
          parent: HTMLElement;
          children: Child[];
          placed: Node[];
          gaps: LogicalWindowGap[];
          removed: Node[];
        }[] = [],
        addedGaps: LogicalWindowGap[] = [],
        removedGaps = new Set<LogicalWindowGap>(),
        fresh: HTMLElement[] = [],
        edges: { gap: HTMLElement; parent: HTMLElement; previous?: Node; next?: Node }[] = [],
        wrappers: { item: HTMLElement; gap: HTMLElement }[] = [];
      for (const id of retired) for (const gap of parents.get(id)?.gaps ?? []) removedGaps.add(gap);
      for (const id of upgrades.keys()) {
        // The complete native recipe replaces omissions inside this partial
        // shell. Descendant controllers remain in the reconciled live tree;
        // their old independent shell/gap records are rebuilt after commit.
        const pending = [id];
        while (pending.length) {
          const parent = parents.get(pending.pop()!);
          if (!parent) continue;
          for (const gap of parent.gaps) removedGaps.add(gap);
          for (const child of parent.children) if (child.key) pending.push(child.key);
        }
      }
      for (const id of changed) {
        if (retired.has(id) || upgrades.has(id)) continue;
        const live = parents.get(id),
          prepared = incomingParents.get(id),
          parent = live?.node ?? prepared!.node,
          bounds = nextPositions.get(id)!;
        const old = (live?.children ?? []).map(placedChild),
          children = old.filter((child) => !child.key || !retired.has(child.key)),
          existing = new Set(children.flatMap((child) => (child.key ? [child.key] : [])));
        for (const child of prepared?.children ?? []) {
          if (live && (!child.key || existing.has(child.key))) continue;
          children.push(child);
          // A new parent brings its complete sparse subtree in one event.
          if (live && child.node instanceof HTMLElement) fresh.push(child.node);
        }
        children.sort((left, right) => left.position.from - right.position.from);
        const reusable = new Map((live?.gaps ?? []).map((gap) => [`${gap.from}:${gap.to}`, gap])),
          nextGaps: LogicalWindowGap[] = [],
          placed: Node[] = [];
        let cursor = bounds.from,
          previous: Node | undefined;
        const appendGap = async (from: number, to: number, next?: Node) => {
          if (from >= to) return;
          const range = `${from}:${to}`;
          let gap = reusable.get(range);
          if (gap) reusable.delete(range);
          else {
            gap = await input.gap(from, to);
            addedGaps.push(gap);
          }
          nextGaps.push(gap);
          if (!gap.node) return;
          edges.push({ gap: gap.node, parent, previous, next });
          let node: Node = gap.node;
          const contextCollection =
            parent.matches("ol.ctx-collection-list,ul.ctx-collection-list") &&
            !!parent.closest(".context-host");
          if (parent.getAttribute("data-native-structure") === "list" || contextCollection) {
            const wrapper = gap.node.parentElement;
            if (wrapper?.getAttribute("role") === "presentation" && wrapper.parentNode === parent)
              node = wrapper;
            else {
              const item = document.createElement("li");
              if (contextCollection) item.classList.add("ctx-context-item");
              item.setAttribute("role", "presentation");
              item.setAttribute("aria-hidden", "true");
              item.inert = true;
              item.style.cssText =
                "display:block!important;list-style:none!important;margin:0!important;padding:0!important;border:0!important";
              wrappers.push({ item, gap: gap.node });
              node = item;
            }
          }
          placed.push(node);
        };
        for (const child of children) {
          await appendGap(cursor, child.position.from, child.node);
          placed.push(child.node);
          cursor = Math.max(cursor, child.position.to);
          previous = child.node;
        }
        await appendGap(cursor, bounds.to);
        for (const gap of reusable.values()) removedGaps.add(gap);
        patches.push({
          id,
          parent,
          children,
          placed,
          gaps: nextGaps,
          removed: old.filter((child) => child.key && retired.has(child.key)).map((child) => child.node),
        });
      }
      const nextBindings = new Map(input.bindings);
      for (const [id, group] of incoming) {
        const node = groups.get(id)?.nodes[0] ?? group.nodes[0];
        if (node) nextBindings.set(id, options.host(node));
      }
      const affectedMarkers = new Set(input.markers?.keys());
      for (const id of [...retired].filter((id) => atomic.has(id)).concat([...input.atomic])) {
        let cursor: string | undefined = id;
        while (cursor) {
          if (markerBounds.has(cursor) || input.markers?.has(cursor)) affectedMarkers.add(cursor);
          cursor = incoming.get(cursor)?.parent ?? groups.get(cursor)?.parent;
        }
      }
      const gapOwners = new Set(changed);
      // A changed first/last native child can change a neighbouring gap in
      // each ancestor. Its other descendants keep their formatting context.
      for (const id of changed) {
        let parent = incoming.get(id)?.parent ?? groups.get(id)?.parent;
        while (parent) {
          gapOwners.add(parent);
          parent = incoming.get(parent)?.parent ?? groups.get(parent)?.parent;
        }
      }
      input.signal.throwIfAborted();
      return {
        fresh,
        bindings: nextBindings,
        addedGaps,
        removedGaps: [...removedGaps],
        parents: patches.map((patch) => patch.parent),
        get affectedGaps() {
          return [...gapOwners].flatMap((id) => parents.get(id)?.gaps ?? []);
        },
        retired,
        commit() {
          input.signal.throwIfAborted();
          if (revision !== plannedRevision)
            throw new DOMException("正文宿主已接受其他阅读片段", "AbortError");
          // Existing parents already own their live state and native list
          // projection. A sparse shell supplies ancestry, not replacement style.
          for (const { gap, parent, previous, next } of edges) bindNativeFlowGap(gap, parent, previous, next);
          for (const { item, gap } of wrappers) item.append(gap);
          for (const gap of removedGaps) {
            const node = gap.node;
            if (!node) continue;
            const wrapper =
              node.parentElement?.getAttribute("role") === "presentation" ? node.parentElement : node;
            wrapper.remove();
          }
          const depth = (id: string) => {
            let result = 0,
              parent = incoming.get(id)?.parent ?? groups.get(id)?.parent;
            while (parent) {
              result++;
              parent = incoming.get(parent)?.parent ?? groups.get(parent)?.parent;
            }
            return result;
          };
          // Child plans run first; a new sparse ancestor is then attached once.
          for (const patch of [...patches].sort((left, right) => depth(right.id) - depth(left.id))) {
            for (const node of patch.removed) options.retire(node);
            for (const gap of patch.gaps) if (gap.node) gap.node.style.height = gap.height + "px";
            let before = patch.parent.firstChild;
            for (const node of patch.placed) {
              while (before && options.decoration(before)) before = before.nextSibling;
              if (node !== before) options.place(patch.parent, node, before);
              before = node.nextSibling;
            }
            parents.set(patch.id, { node: patch.parent, children: patch.children, gaps: patch.gaps });
          }
          for (const { live, prepared } of upgrades.values()) {
            options.upgrade(live, prepared);
            fresh.push(live);
          }
          for (const id of retired) if (atomic.has(id)) countUnit(id, -1);
          for (const id of retired) {
            bindUnit(groups.get(id), false);
            groups.delete(id);
            parents.delete(id);
            positions.delete(id);
            atomic.delete(id);
            containers.delete(id);
            unitCounts.delete(id);
            markerBounds.delete(id);
          }
          const newUnits: string[] = [];
          for (const [id, group] of incoming) {
            if (!groups.has(id)) groups.set(id, group);
            const bounds = input.positions.get(id);
            if (bounds) positions.set(id, bounds);
            if (input.atomic.has(id) && !atomic.has(id)) {
              atomic.add(id);
              newUnits.push(id);
            }
            bindUnit(groups.get(id), atomic.has(id));
            if (input.containers.has(id)) containers.add(id);
          }
          for (const id of newUnits) countUnit(id, 1);
          for (const [id, bounds] of input.markers ?? [])
            if (groups.get(id)?.nodes.some((node) => node instanceof HTMLElement && node.localName === "li"))
              markerBounds.set(id, bounds);
          if (affectedMarkers.size) {
            const mounted = [...atomic].flatMap((id) => {
              const bounds = positions.get(id);
              return bounds ? [bounds] : [];
            });
            for (const id of affectedMarkers) {
              const marker = markerBounds.get(id);
              if (!marker) continue;
              const hidden = !mounted.some((range) => range.from < marker.to && range.to > marker.from);
              for (const node of groups.get(id)?.nodes ?? [])
                if (node instanceof HTMLElement && node.localName === "li") {
                  if (node.hasAttribute("data-logical-list-marker-hidden") !== hidden)
                    // The marker attribute participates in descendant CSS.
                    // Only this changed branch needs its gap margins sampled.
                    for (const [owner, parent] of parents)
                      if (node.contains(parent.node)) gapOwners.add(owner);
                  node.toggleAttribute("data-logical-list-marker-hidden", hidden);
                }
            }
          }
          if (upgrades.size)
            // Re-index the same finite mounted frontier. A newly complete
            // owner now owns its native descendants; no stale inner shell
            // may later retire a retained control or reintroduce its gap.
            adopt(
              nextPositions,
              nextBindings,
              atomic,
              containers,
              [...parents.values()].flatMap((parent) => parent.gaps.filter((gap) => !removedGaps.has(gap))),
              markerBounds,
            );
          else revision++;
        },
      };
    },
    async prepare(input: {
      root: HTMLElement;
      positions: ReadonlyMap<string, Position>;
      bindings: ReadonlyMap<string, Node>;
      atomic: ReadonlySet<string>;
      containers: ReadonlySet<string>;
      markers?: ReadonlyMap<string, Position>;
      retain: readonly Position[];
      gaps: readonly LogicalWindowGap[];
      preparedGaps: readonly LogicalWindowGap[];
      signal: AbortSignal;
      gap(from: number, to: number): Promise<LogicalWindowGap>;
    }) {
      input.signal.throwIfAborted();
      for (const [id, node] of input.bindings) bindings.set(node, id);
      const nextPositions = new Map([...positions, ...input.positions]),
        nextAtomic = new Set([...atomic, ...input.atomic]),
        nextContainers = new Set([
          ...[...containers].filter((key) => !input.positions.has(key)),
          ...input.containers,
        ]),
        overlaps = (range: Position) =>
          input.retain.some((kept) => kept.from < range.to && kept.to > range.from),
        patches: { parent: HTMLElement; children: Node[]; removed: Node[] }[] = [],
        presentations: { live: HTMLElement; prepared: HTMLElement }[] = [],
        upgrades: { live: HTMLElement; prepared: HTMLElement }[] = [],
        gaps: LogicalWindowGap[] = [],
        fresh: HTMLElement[] = [],
        nextBindings = new Map<string, Node>(),
        oldGaps = new Map<Node, Map<string, LogicalWindowGap>>(),
        preparedGaps = new Map<string, Map<string, HTMLElement>>();
      const gapParent = (node: HTMLElement) =>
        (node.parentElement?.getAttribute("role") === "presentation" ? node.parentElement : node).parentNode;
      for (const gap of input.preparedGaps) {
        const node = gap.node,
          parent = node && gapParent(node),
          owner = parent && key(parent);
        if (!node || !owner) continue;
        let list = preparedGaps.get(owner);
        if (!list) preparedGaps.set(owner, (list = new Map()));
        list.set(`${gap.from}:${gap.to}`, node);
      }
      for (const gap of input.gaps) {
        const node = gap.node;
        if (!node?.parentNode) continue;
        const parent = gapParent(node);
        if (!parent) continue;
        let list = oldGaps.get(parent);
        if (!list) oldGaps.set(parent, (list = new Map()));
        list.set(`${gap.from}:${gap.to}`, gap);
      }
      const gapChild = async (
        parent: HTMLElement,
        from: number,
        to: number,
        previous?: Node,
        next?: Node,
      ): Promise<Node | null> => {
        if (from >= to) return null;
        const value = await input.gap(from, to),
          previousGap = oldGaps.get(parent)?.get(`${from}:${to}`);
        if (value.node && previousGap?.node) value.node = previousGap.node;
        gaps.push(value);
        if (!value.node) return null;
        bindNativeFlowGap(value.node, parent, previous, next);
        const prepared = preparedGaps.get(key(parent) ?? "")?.get(`${from}:${to}`);
        if (prepared) presentations.push({ live: value.node, prepared });
        const contextCollection =
          parent.matches("ol.ctx-collection-list,ul.ctx-collection-list") &&
          !!parent.closest(".context-host");
        if (parent.getAttribute("data-native-structure") !== "list" && !contextCollection) return value.node;
        const prior = value.node.parentElement;
        if (prior?.getAttribute("role") === "presentation" && prior.parentNode === parent) return prior;
        const item = document.createElement("li");
        if (contextCollection) item.classList.add("ctx-context-item");
        item.setAttribute("role", "presentation");
        item.setAttribute("aria-hidden", "true");
        item.inert = true;
        item.style.cssText =
          "display:block!important;list-style:none!important;margin:0!important;padding:0!important;border:0!important";
        item.append(value.node);
        return item;
      };
      const children = (parent: HTMLElement | undefined): Child[] => {
        if (!parent) return [];
        const result: Child[] = [];
        let cursor = position(parent, nextPositions)?.from ?? 0;
        for (const node of parent.childNodes) {
          if (isGap(node) || options.decoration(node)) continue;
          const bounds = position(node, nextPositions),
            tail = isReadingWindowTail(node, key(parent)) ? position(parent, nextPositions)!.to : cursor;
          // Native decoration stays with its authored neighbour. Immutable
          // whitespace has no independent layout. A declared footer belongs
          // to its owner's end, even when earlier body units are still gaps.
          const span = bounds ?? { from: tail, to: tail };
          result.push({ node, position: span, key: key(node) });
          cursor = Math.max(cursor, span.to);
        }
        return result;
      };
      const plan = async (parent: HTMLElement, incoming?: HTMLElement) => {
        const bounds = position(parent, nextPositions);
        if (!bounds) throw Error("增量阅读外壳缺少编译位置");
        const old = children(parent),
          newer = children(incoming),
          byKey = new Map(newer.flatMap((child) => (child.key ? [[child.key, child] as const] : []))),
          merged: Child[] = [],
          removed: Node[] = [];
        for (const child of old) {
          const replacement = child.key ? byKey.get(child.key) : undefined;
          if (replacement) byKey.delete(child.key!);
          const keep = replacement || overlaps(child.position) || control(child.node) || !child.key;
          if (!keep) {
            removed.push(child.node);
            continue;
          }
          merged.push(child);
          if (child.key) nextBindings.set(child.key, options.host(child.node));
          const host = options.host(child.node);
          if (host instanceof HTMLElement && replacement) {
            const prepared = options.host(replacement.node);
            if (prepared instanceof HTMLElement) presentations.push({ live: host, prepared });
          }
          if (
            host instanceof HTMLElement &&
            replacement &&
            child.key &&
            input.atomic.has(child.key) &&
            !atomic.has(child.key)
          ) {
            const prepared = options.host(replacement.node);
            if (prepared instanceof HTMLElement) {
              upgrades.push({ live: host, prepared });
              fresh.push(host);
            }
          } else if (
            host instanceof HTMLElement &&
            child.key &&
            nextContainers.has(child.key) &&
            !nextAtomic.has(child.key)
          )
            await plan(host, replacement ? (options.host(replacement.node) as HTMLElement) : undefined);
        }
        for (const child of newer) {
          if (child.key && !byKey.has(child.key)) continue;
          // A shell already present owns its inter-element whitespace. Fresh
          // native units include their own exact inline text and comments.
          if (!child.key) continue;
          // A native successor can supply the preceding unit's margin
          // boundary without being requested reading content. Its private
          // shell/scene must not become a partly prepared live component.
          if (nextAtomic.has(child.key) && !overlaps(child.position) && !control(child.node)) continue;
          merged.push(child);
          if (child.node instanceof HTMLElement) fresh.push(child.node);
          nextBindings.set(child.key, options.host(child.node));
          const host = options.host(child.node);
          if (host instanceof HTMLElement && nextContainers.has(child.key) && !nextAtomic.has(child.key))
            await plan(host);
        }
        merged.sort((left, right) => left.position.from - right.position.from);
        const result: Node[] = [];
        let cursor = bounds.from,
          previous: Node | undefined;
        for (const child of merged) {
          const gap = await gapChild(parent, cursor, child.position.from, previous, child.node);
          if (gap) result.push(gap);
          result.push(child.node);
          cursor = Math.max(cursor, child.position.to);
          previous = child.node;
        }
        const tail = await gapChild(parent, cursor, bounds.to, previous);
        if (tail) result.push(tail);
        patches.push({
          parent,
          children: result,
          removed: [
            ...removed,
            ...[...parent.childNodes].filter((node) => isGap(node) && !result.includes(node)),
          ],
        });
      };
      await plan(options.article, input.root);
      input.signal.throwIfAborted();
      return {
        gaps,
        fresh,
        bindings: nextBindings,
        commit() {
          input.signal.throwIfAborted();
          for (const { live, prepared } of presentations) options.sync(live, prepared);
          for (const gap of gaps) if (gap.node) gap.node.style.height = gap.height + "px";
          for (const patch of patches) {
            for (const node of patch.removed) {
              if (isGap(node)) node.parentNode?.removeChild(node);
              else options.retire(node);
            }
            let before = patch.parent.firstChild;
            for (const node of patch.children) {
              while (before && options.decoration(before)) before = before.nextSibling;
              if (node !== before) options.place(patch.parent, node, before);
              before = node.nextSibling;
            }
          }
          for (const { live, prepared } of upgrades) options.upgrade(live, prepared);
          adopt(nextPositions, nextBindings, nextAtomic, nextContainers, gaps, input.markers);
        },
      };
    },
  };
}
