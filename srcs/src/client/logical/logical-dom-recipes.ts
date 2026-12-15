import type { LogicalDocument, LogicalDocumentAttribute, LogicalDocumentNode } from "./logical-document";
import type { LogicalRangeRef } from "./logical-range";
import { createReaderTaskBudget } from "../virtual/cooperative-yield";
import { logicalPresentation } from "../../shared/logical/logical-presentation-policy.mjs";
import { markNativeCopyUnit } from "./body/logical-native-copy";
import { placeShardContent } from "../../shared/wire/shard-placement.mjs";

export type LogicalDOMInstruction = {
  type: "element" | "text" | "comment" | "markup" | "slice" | "shard";
  key: string;
  children: number;
  tag?: string;
  namespace?: string;
  attributes?: LogicalRangeRef;
  text?: LogicalRangeRef;
  fragments?: LogicalRangeRef;
  delivery?: LogicalRangeRef;
  slice?: { from: number; to: number };
  id?: string;
  shell?: LogicalRangeRef;
};

/** The native postorder recipe also proves an internal owner's exact path.
 * Keep only that path; sibling controls do not belong to its disclosure state. */
export async function logicalDOMRecipeAncestry(
  source: LogicalDocument,
  reference: LogicalRangeRef,
  key: string,
  expectedRoot: string,
  signal: AbortSignal,
): Promise<LogicalDOMInstruction[] | null> {
  const pending: (LogicalDOMInstruction[] | null)[] = [],
    budget = createReaderTaskBudget(signal);
  let lastKey: string | undefined;
  for await (const node of source.rows<LogicalDOMInstruction>(reference, signal, { prefetch: 4 })) {
    const pause = budget();
    if (pause) await pause;
    if (!Number.isSafeInteger(node.children) || node.children < 0 || node.children > pending.length)
      throw Error("原生节点配方与子节点目录不一致");
    const children = pending.splice(pending.length - node.children, node.children),
      child = children.find((path) => path !== null);
    pending.push(node.key === key ? [node] : child ? [...child, node] : null);
    lastKey = node.key;
  }
  if (lastKey !== expectedRoot || pending.length !== 1) throw Error("原生节点配方与正文根不一致");
  return pending[0];
}

/** Construct the authenticated, placed native nodes without copy cleanup,
 * component setup, measurement or state mutation. The owning reading/copy
 * preparation retains those responsibilities and its cancellation lifetime. */
export function createLogicalDOMRecipes(source: LogicalDocument, signal: AbortSignal) {
  const deliveries = new Map<string, Promise<{ body: string; placement: [number, string][] }>>(),
    budget = createReaderTaskBudget(signal);
  const field = async (ref: LogicalRangeRef) => {
    let value = "";
    for await (const chunk of source.text(ref, signal)) value += chunk;
    return value;
  };
  const content = (node: Element) => (node instanceof HTMLTemplateElement ? node.content : node);
  const setAttributes = (node: Element, attributes: readonly LogicalDocumentAttribute[]) => {
    for (const attr of attributes) {
      if (attr.namespace)
        node.setAttributeNS(
          attr.namespace,
          attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name,
          attr.value,
        );
      else node.setAttribute(attr.name, attr.value);
    }
  };
  const deliveryFor = (ref: LogicalRangeRef) => {
    let pending = deliveries.get(ref.digest);
    if (!pending) {
      pending = field(ref).then((raw) => JSON.parse(raw));
      deliveries.set(ref.digest, pending!);
    }
    return pending!;
  };
  const markupFor = async (recipe: {
    delivery?: LogicalRangeRef;
    slice?: { from: number; to: number };
    fragments?: LogicalRangeRef;
  }) => {
    if (recipe.delivery) {
      const delivery = await deliveryFor(recipe.delivery),
        body = await source.content(`content-shards/${delivery.body}.bin`, delivery.body, signal),
        { from, to } = recipe.slice ?? { from: 0, to: body.length };
      return placeShardContent(
        body.slice(from, to),
        delivery.placement
          .filter(([at]) => at >= from && at < to)
          .map(([at, ...value]) => [at - from, ...value]),
      );
    }
    let markup = "";
    for await (const fragment of source.rows<LogicalRangeRef>(recipe.fragments!, signal))
      markup += await field(fragment);
    return markup;
  };
  const parseMarkup = (markup: string, key: string) => {
    const template = document.createElement("template");
    template.innerHTML = markup;
    for (const shard of template.content.querySelectorAll<HTMLElement>("[data-shard]"))
      if (shard.childNodes.length) shard.style.minHeight = "0";
    for (const child of template.content.children) child.setAttribute("data-logical-node", key);
    return template.content;
  };
  const prepareNodes = async (
    reference: LogicalRangeRef,
    options: {
      expectedRoot?: string;
      componentShells?: boolean;
      native?: boolean;
      bind?: (key: string, native: Node) => Promise<void>;
      bindKeys?: ReadonlySet<string>;
      resolveNode?: (key: string) => Pick<LogicalDocumentNode, "type" | "shard"> | undefined;
    } = {},
  ): Promise<Node | null> => {
    const bindings: { key: string; node: Node }[] = [];
    let lastKey: string | undefined;
    const pending: Node[] = [];
    for await (const node of source.rows<LogicalDOMInstruction>(reference, signal, { prefetch: 4 })) {
      const pause = budget();
      if (pause) await pause;
      if (options.native && !["element", "text", "comment", "markup", "slice", "shard"].includes(node.type))
        return null;
      if (!Number.isSafeInteger(node.children) || node.children < 0 || node.children > pending.length)
        throw Error("原生节点配方与子节点目录不一致");
      lastKey = node.key;
      const children = pending.splice(pending.length - node.children, node.children);
      let value: Node;
      if (node.type === "element") {
        const element = document.createElementNS(node.namespace ?? "http://www.w3.org/1999/xhtml", node.tag!);
        if (node.attributes) setAttributes(element, JSON.parse(await field(node.attributes)));
        // Selective component shells need their full logical descriptors.
        // Keep nested component ownership on that path, including native
        // renderers; the node recipe deliberately carries no hole directory.
        const presentation = logicalPresentation(node.tag, (name: string) => element.getAttribute(name));
        if (
          options.componentShells &&
          presentation?.mount === "component" &&
          (node.key !== options.expectedRoot || presentation.renderer === "diagram")
        )
          return null;
        element.setAttribute("data-logical-node", node.key);
        for (const child of children) content(element).append(child);
        value = element;
      } else if (node.type === "shard") {
        const shell = document.createElement("div");
        shell.id = node.id!;
        shell.className = "content-shard";
        if (node.children) for (const child of children) shell.append(child);
        else {
          const delivery = await deliveryFor(node.delivery!);
          const template = document.createElement("template");
          template.innerHTML = await field(node.shell!);
          setAttributes(
            shell,
            [...template.content.firstElementChild!.attributes].map((attr) => ({
              name: attr.localName,
              value: attr.value,
              namespace: attr.namespaceURI ?? undefined,
              prefix: attr.prefix ?? undefined,
            })),
          );
          shell.setAttribute("data-shard-file", source.url(`content-shards/${delivery.body}.bin`));
          shell.setAttribute("data-shard-digest", delivery.body);
          shell.innerHTML = await markupFor(node);
        }
        if (source.manifest.version === 2) {
          const placed = options.resolveNode?.(node.key) ?? (await source.node(node.key, signal));
          if (placed.type !== "shard") throw Error("原生分片配方与正文类型不一致");
          shell.id = "airi-shard-" + placed.shard;
        }
        shell.style.minHeight = "0";
        shell.dataset.logicalNode = node.key;
        value = shell;
      } else if (node.type === "text" || node.type === "comment") {
        const text = await field(node.text!);
        value = node.type === "text" ? document.createTextNode(text) : document.createComment(text);
      } else {
        value = parseMarkup(await markupFor(node), node.key);
        if (options.native && node.type === "markup")
          for (const child of (value as DocumentFragment).children)
            if (child instanceof HTMLElement) markNativeCopyUnit(child);
      }
      if (options.bind && (!options.bindKeys || options.bindKeys.has(node.key))) {
        if (value instanceof DocumentFragment) {
          for (const child of value.children) bindings.push({ key: node.key, node: child });
          if (value.childNodes.length === 1 && !(value.firstChild instanceof Element))
            bindings.push({ key: node.key, node: value.firstChild! });
        } else bindings.push({ key: node.key, node: value });
      }
      pending.push(value);
    }
    if (pending.length !== 1) throw Error("原生节点配方没有单一完整根");
    if (options.expectedRoot !== undefined && lastKey !== options.expectedRoot)
      throw Error("原生节点配方与排版根不一致");
    signal.throwIfAborted();
    for (const binding of bindings) {
      signal.throwIfAborted();
      await options.bind!(binding.key, binding.node);
    }
    return pending[0];
  };

  return { field, content, setAttributes, markupFor, parseMarkup, prepareNodes };
}
