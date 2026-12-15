import type {
  LogicalDocument,
  LogicalDocumentAttribute,
  LogicalDocumentInterval,
  LogicalDocumentNode,
  LogicalReadingShell,
  LogicalWindowPreparation,
} from "../../logical/logical-document";
import type { LogicalRangeRef } from "../../logical/logical-range";
import { createLogicalDOMRecipes } from "../../logical/logical-dom-recipes";
import { prepareLogicalHeadings } from "../../logical/body/logical-heading-presentation";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { markNativeCopyUnit } from "../../logical/body/logical-native-copy";
import { applyVirtualBox } from "../../virtual/virtual-box";
import {
  bindNativeFlowEdges,
  bindNativeFlowGap,
  type NativeFlowEdges,
} from "../../figures/measurement/native-flow-gap";

/** A compiler-completed mount tree. Offsets are relative to its layout row;
 * page placement is supplied by the ordered reader, not the native recipe.
 * Shell descriptors supply presentation fields and child non-emptiness only;
 * their children references are never a full-node source for later discovery. */
export type CompiledReadingUnit = {
  version: 1;
  ordinary: boolean;
  extent: number;
  nodes: {
    node: LogicalDocumentNode | LogicalReadingShell;
    offset: number;
    attributes?: readonly LogicalDocumentAttribute[];
    recipe?: LogicalRangeRef;
    shell?: true;
    edges?: NativeFlowEdges;
  }[];
  ranges: LogicalDocumentInterval[];
  shells: { key: string; from: number; to: number }[];
  members?: [digest: string, address: string][];
  contents?: [digest: string, text: string][];
};
export type CompiledReadingNode = CompiledReadingUnit["nodes"][number] & LogicalDocumentInterval;
export type CompiledReadingPreparation = {
  entries: Map<string, CompiledReadingNode>;
  ranges: LogicalDocumentInterval[];
  shells: { key: string; from: number; to: number }[];
};

/** Only partial native structures accept independently installed children.
 * A completed recipe or leaf owns its entire DOM, including empty elements. */
export const compiledReadingContainer = (entry: CompiledReadingUnit["nodes"][number]) =>
  ["element", "fragment", "shard"].includes(entry.node.type) &&
  entry.node.children.count > 0 &&
  (!entry.recipe || !!entry.shell);

/** Install only the supplied sparse native tree. The compiler already chose
 * ancestors and controls; constructing it does not query parents or children. */
export async function prepareCompiledReadingView(
  source: LogicalDocument,
  plan: CompiledReadingPreparation,
  requested: LogicalDocumentInterval[],
  signal: AbortSignal,
  options: LogicalWindowPreparation = {},
): Promise<HTMLElement> {
  const budget = createReaderTaskBudget(signal),
    recipes = createLogicalDOMRecipes(source, signal),
    entries = plan.entries,
    recipeBindings = new Set(
      [...entries.keys()].filter((key) => !options.bindNodeKeys || options.bindNodeKeys.has(key)),
    ),
    children = new Map<string, CompiledReadingNode[]>(),
    sectionDepths = new Map(
      [...entries.values()].flatMap((entry) => {
        if (entry.node.tag !== "header" || entry.node.parent === null) return [];
        const depth = entry.attributes?.find(({ name }) => name === "data-section-depth")?.value;
        if (!depth || !/^[1-6]$/.test(depth)) return [];
        let parent = entries.get(entry.node.parent);
        while (parent) {
          if (parent.attributes?.some(({ name }) => name === "data-reader-section"))
            return [[parent.node.key, depth] as const];
          parent = parent.node.parent === null ? undefined : entries.get(parent.node.parent);
        }
        return [];
      }),
    ),
    shellKeys = new Set((options.shells ?? []).map(({ key }) => key));
  const intersects = (entry: LogicalDocumentInterval) =>
    requested.some(({ from, to }) => from < entry.to && to > entry.from);
  const wanted = new Set<string>(),
    ancestors = new Set<string>();
  for (const key of options.readingUnitKeys ?? []) {
    let parent = entries.get(key)?.node.parent;
    while (parent && !ancestors.has(parent)) {
      ancestors.add(parent);
      parent = entries.get(parent)?.node.parent;
    }
  }
  for (const entry of entries.values()) {
    // The certified article remains the host of an empty selection too.
    // Empty support bodies must not be needed just to retain that root.
    if (entry.node.parent === null) wanted.add(entry.node.key);
    if (!intersects(entry) && !shellKeys.has(entry.node.key)) continue;
    const path: string[] = [];
    let cursor: CompiledReadingNode | undefined = entry,
      live = false;
    while (cursor && !wanted.has(cursor.node.key)) {
      if (
        options.liveNodeKeys?.has(cursor.node.key) &&
        !ancestors.has(cursor.node.key) &&
        (!options.readingUnitKeys?.has(cursor.node.key) || options.liveUnitKeys?.has(cursor.node.key))
      ) {
        live = true;
        break;
      }
      path.push(cursor.node.key);
      cursor = cursor.node.parent === null ? undefined : entries.get(cursor.node.parent);
    }
    if (!live) for (const key of path) wanted.add(key);
  }
  let root: CompiledReadingNode | undefined;
  for (const entry of entries.values()) {
    if (!wanted.has(entry.node.key)) continue;
    if (entry.node.parent === null) root = entry;
    else {
      const siblings = children.get(entry.node.parent) ?? [];
      siblings.push(entry);
      children.set(entry.node.parent, siblings);
    }
  }
  if (!root || root.node.tag !== "article" || root.from !== 0 || root.to !== source.manifest.flow?.count)
    throw Error("编译阅读片段缺少当前正文外壳");
  for (const siblings of children.values()) siblings.sort((left, right) => left.from - right.from);
  const bind = (node: LogicalDocumentNode | LogicalReadingShell, native: Node) => {
    bindNativeFlowEdges(
      native,
      entries.get(node.key)?.edges,
      node.kind === "logical-node" && node.layoutRoot === true,
    );
    if (options.bindNodeKeys && !options.bindNodeKeys.has(node.key)) return;
    if (node.kind === "reading-shell") options.bindShell?.(node, native);
    else options.bindNode?.(node, native);
  };
  const gap = async (parent: Node, from: number, to: number, previous?: Node, next?: Node) => {
    if (!options.gap || from >= to) return;
    const value = await options.gap(from, to);
    if (!value) return;
    bindNativeFlowGap(value, parent, previous, next);
    if (parent instanceof Element && parent.getAttribute("data-native-structure") === "list") {
      const item = document.createElement("li");
      item.setAttribute("role", "presentation");
      item.setAttribute("aria-hidden", "true");
      item.inert = true;
      item.style.cssText =
        "display:block!important;list-style:none!important;margin:0!important;padding:0!important;border:0!important";
      item.append(value);
      parent.appendChild(item);
    } else parent.appendChild(value);
  };
  const element = async (entry: CompiledReadingNode) => {
    const node = entry.node,
      value = document.createElementNS(node.namespace ?? "http://www.w3.org/1999/xhtml", node.tag ?? "div");
    recipes.setAttributes(
      value,
      entry.attributes ?? (node.kind === "logical-node" ? await source.attributes(node, signal) : []),
    );
    const depth = sectionDepths.get(node.key);
    if (depth && value instanceof HTMLElement && !value.style.getPropertyValue("--section-guide-color"))
      value.style.setProperty("--section-guide-color", `var(--heading-h${depth})`);
    value.setAttribute("data-logical-node", node.key);
    if (node.type === "shard") {
      value.id = "airi-shard-" + node.shard;
      value.classList.add("content-shard");
      (value as HTMLElement).style.minHeight = "0";
    }
    return value;
  };
  const unitMarkup = async (entry: CompiledReadingNode): Promise<string> => {
    let markup = "";
    for (const child of children.get(entry.node.key) ?? []) {
      if (child.node.kind !== "logical-node") throw Error("编译原生单元仅包含呈现外壳");
      if (child.node.type === "literal") markup += await recipes.markupFor(child.node);
      else if (child.node.type === "shard") {
        const shell = await element(child);
        shell.innerHTML = await recipes.markupFor(child.node);
        markup += shell.outerHTML;
      } else throw Error("编译原生单元包含未知交付节点");
    }
    return markup;
  };
  const render = async (entry: CompiledReadingNode): Promise<Node> => {
    const pause = budget();
    if (pause) await pause;
    const node = entry.node,
      liveAncestor = options.liveNodeKeys?.has(node.key) && ancestors.has(node.key),
      retained = options.retainedBoxes?.get(node.key);
    if (retained) {
      const value = (await element(entry)) as HTMLElement;
      value.style.boxSizing = "border-box";
      applyVirtualBox(value, retained);
      bind(node, value);
      return value;
    }
    if (entry.recipe && !entry.shell && !liveAncestor) {
      const native = await recipes.prepareNodes(entry.recipe, {
        expectedRoot: node.key,
        native: true,
        resolveNode: (key) => entries.get(key)?.node,
        bindKeys: recipeBindings,
        bind: options.bindNode ? async (key, native) => bind(entries.get(key)!.node, native) : undefined,
      });
      if (!native) throw Error("编译阅读片段缺少原生配方");
      return native;
    }
    if (
      !liveAncestor &&
      node.kind === "logical-node" &&
      (["literal", "markup", "slice", "unit"].includes(node.type) ||
        (node.type === "shard" && !node.children.count))
    ) {
      const markup = node.type === "unit" ? await unitMarkup(entry) : await recipes.markupFor(node);
      if (node.type === "shard") {
        const value = await element(entry);
        value.innerHTML = markup;
        bind(node, value);
        return value;
      }
      const value = recipes.parseMarkup(markup, node.key);
      for (const child of value.children) {
        bind(node, child);
        if (child instanceof HTMLElement && (node.type === "unit" || node.type === "markup"))
          markNativeCopyUnit(child);
      }
      if (value.childNodes.length === 1 && !(value.firstChild instanceof Element))
        bind(node, value.firstChild!);
      return value;
    }
    if (node.kind === "logical-node" && (node.type === "text" || node.type === "comment")) {
      const text = await recipes.field(node.text!),
        value = node.type === "text" ? document.createTextNode(text) : document.createComment(text);
      bind(node, value);
      return value;
    }
    const completeDiagram =
        node.component?.kind === "diagram" &&
        !entry.shell &&
        entry.attributes?.some(
          ({ name, value }) => name === "data-reading-complete-component" && value === "diagram",
        ),
      value = node.type === "fragment" ? document.createDocumentFragment() : await element(entry),
      destination = value instanceof HTMLTemplateElement ? value.content : value;
    bindNativeFlowEdges(destination, entry.edges, node.kind === "logical-node" && node.layoutRoot === true);
    if (value instanceof Element) {
      bind(node, value);
      if (node.marker)
        value.toggleAttribute(
          "data-logical-list-marker-hidden",
          !requested.some(
            ({ from, to }) => from < entry.from + node.marker!.to && to > entry.from + node.marker!.from,
          ),
        );
    }
    if (!node.children.count) return value;
    const holes =
      options.componentShells && node.component && !completeDiagram
        ? new Set(node.component.holes)
        : undefined;
    let cursor = entry.from,
      previous: Node | undefined;
    for (const child of children.get(node.key) ?? []) {
      const native = holes?.has(child.node.key) ? await element(child) : await render(child);
      bindNativeFlowEdges(
        native,
        child.edges,
        child.node.kind === "logical-node" && child.node.layoutRoot === true,
      );
      await gap(destination, cursor, child.from, previous, native);
      destination.appendChild(native);
      previous = native;
      cursor = child.to;
    }
    await gap(destination, cursor, entry.to, previous);
    return value;
  };
  const article = await render(root);
  if (!(article instanceof HTMLElement)) throw Error("编译阅读片段的正文类型无效");
  await prepareLogicalHeadings(source, article, signal);
  signal.throwIfAborted();
  return article;
}
