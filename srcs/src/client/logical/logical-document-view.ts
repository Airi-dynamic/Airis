import {
  LogicalDocument,
  mergeLogicalDocumentIntervals,
  type LogicalDocumentNode,
  type LogicalDocumentInterval,
  type LogicalDocumentSelection,
  type LogicalWindowPreparation,
} from "./logical-document";
import type { LogicalRangeRef } from "./logical-range";
import { shardPlaceholderAttributes } from "../../shared/wire/shard-placeholder.mjs";
import { placeShardContent } from "../../shared/wire/shard-placement.mjs";
import { createReaderTaskBudget } from "../virtual/cooperative-yield";
import { markNativeCopyUnit } from "./body/logical-native-copy";
import { prefetchLogicalBodies } from "./body/logical-body-prefetch";
import { createLogicalDOMRecipes } from "./logical-dom-recipes";
import { prepareLogicalHeadings } from "./body/logical-heading-presentation";
import { applyVirtualBox } from "../virtual/virtual-box";

/** A prepared native tree owns only the requested flow interval and its parent
 * paths. No detached copy of the omitted article is made. Preparation has no
 * observable reader side effects; the window owner decides when to commit. */
export async function prepareLogicalDocumentRanges(
  source: LogicalDocument,
  requested: LogicalDocumentInterval[],
  signal: AbortSignal,
  options: LogicalWindowPreparation = {},
): Promise<HTMLElement> {
  const trace = new URL(location.href).searchParams.has("reader-timing"),
    started = performance.now(),
    timings = {
      recordsMs: 0,
      elementsMs: 0,
      markupMs: 0,
      deliveryMs: 0,
      bodyMs: 0,
      parseMs: 0,
      gapsMs: 0,
      units: 0,
      layoutRoots: 0,
      scopeMs: 0,
      textLayoutMs: 0,
      recipeRoots: 0,
      recipeMs: 0,
      headingsMs: 0,
    },
    phases: Partial<
      Record<Parameters<NonNullable<LogicalWindowPreparation["observe"]>>[0], { calls: number; ms: number }>
    > = {},
    observe = trace
      ? (phase: Parameters<NonNullable<LogicalWindowPreparation["observe"]>>[0], ms: number) => {
          const value = (phases[phase] ??= { calls: 0, ms: 0 });
          value.calls++;
          value.ms += ms;
          options.observe?.(phase, ms);
        }
      : options.observe,
    budget = createReaderTaskBudget(signal),
    root = await source.read(source.manifest.root, signal),
    total = source.manifest.flow?.count;
  observe?.("range", performance.now() - started);
  if (
    total === undefined ||
    requested.some(
      ({ from, to }) =>
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > total,
    ) ||
    root.tag !== "article" ||
    root.span?.count !== total
  )
    throw Error("逻辑正文窗口与当前版本不一致");
  const contentRanges = mergeLogicalDocumentIntervals(requested),
    shells = new Set((options.shells ?? []).map((shell) => shell.key)),
    ranges = mergeLogicalDocumentIntervals([
      ...contentRanges,
      ...(options.shells ?? [])
        .filter(({ from, to }) => !contentRanges.some((range) => range.from < to && range.to > from))
        .map(({ from, to }) => ({ from, to: Math.min(to, from + 1) })),
    ]);
  const text = (reference: LogicalRangeRef) => source.text(reference, signal);
  const field = async (reference: LogicalRangeRef) => {
    let value = "";
    for await (const chunk of text(reference)) value += chunk;
    return value;
  };
  const element = async (node: LogicalDocumentNode) => {
    const value = document.createElementNS(node.namespace ?? "http://www.w3.org/1999/xhtml", node.tag!);
    if (node.attributes) {
      const started = observe ? performance.now() : 0,
        attributes = await source.attributes(node, signal);
      observe?.("attributes", performance.now() - started);
      for (const attribute of attributes)
        if (attribute.namespace)
          value.setAttributeNS(
            attribute.namespace,
            attribute.prefix ? `${attribute.prefix}:${attribute.name}` : attribute.name,
            attribute.value,
          );
        else value.setAttribute(attribute.name, attribute.value);
    }
    value.setAttribute("data-logical-node", node.key);
    return value;
  };
  const fragments = async function* (node: LogicalDocumentNode): AsyncGenerator<string> {
    if (!node.fragments) throw Error("逻辑原文片段缺失");
    for await (const fragment of source.rows<LogicalRangeRef>(node.fragments, signal)) yield* text(fragment);
  };
  // One preparation shares the physical delivery and its owner recipe across
  // all selected paragraphs. The ordinary bounded content cache owns bytes
  // between preparations; no full-document delivery table is retained here.
  const deliveries = new Map<string, Promise<ReturnType<typeof JSON.parse>>>();
  const deliveryFor = (part: LogicalDocumentNode) => {
    if (!part.delivery) throw Error("逻辑分片交付缺失");
    const reference = part.delivery;
    let pending = deliveries.get(reference.digest);
    if (!pending) {
      const started = trace ? performance.now() : 0;
      pending = field(reference).then((raw) => {
        if (trace) timings.deliveryMs += performance.now() - started;
        return JSON.parse(raw);
      });
      deliveries.set(reference.digest, pending!);
    }
    return pending!;
  };
  const bodyFor = async (digest: string) => {
    const started = trace ? performance.now() : 0;
    const body = await source.content(`content-shards/${digest}.bin`, digest, signal);
    if (trace) timings.bodyMs += performance.now() - started;
    return body;
  };
  const shardShell = async (part: LogicalDocumentNode) => {
    if (!part.delivery || part.shard === undefined) throw Error("逻辑分片交付缺失");
    if (part.children.count) {
      // This is a logical ancestor, not a legacy window that advertises every
      // omitted owner. Its selected children carry real IDs; all other owners
      // remain in the authenticated address directory. Reading the complete
      // placement/alias recipe here would make a giant tree's first row O(N).
      const shell = document.createElement("div");
      shell.id = "airi-shard-" + part.shard;
      shell.className = "content-shard";
      shell.style.minHeight = "0";
      shell.dataset.logicalNode = part.key;
      return shell;
    }
    const delivery = await deliveryFor(part),
      aliases: string[] = [];
    // A structured shard contains only the requested native children. Omitted
    // owners belong to the logical address directory, not this mounted shell.
    // Only opaque legacy shards need the transport-wide proxy ownership map.
    if (!part.children.count)
      for await (const alias of source.rows<LogicalRangeRef>(part.aliases, signal))
        aliases.push(await field(alias));
    const id = "airi-shard-" + part.shard,
      attributes = shardPlaceholderAttributes({
        ...delivery,
        id,
        owners: aliases.filter((alias) => alias !== id),
      });
    const file = source.url(`content-shards/${delivery.body}.bin`),
      escapedFile = file.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    attributes.push(`data-shard-file="${escapedFile}"`, `data-shard-digest="${delivery.body}"`);
    const template = document.createElement("template");
    template.innerHTML = "<div " + attributes.join(" ") + "></div>";
    const shell = template.content.firstElementChild as HTMLElement;
    shell.style.minHeight = "0";
    shell.dataset.logicalNode = part.key;
    return shell;
  };
  const shardMarkup = async (part: LogicalDocumentNode) => {
    const delivery = await deliveryFor(part),
      shell = await shardShell(part);
    shell.innerHTML = placeShardContent(await bodyFor(delivery.body), delivery.placement);
    return shell.outerHTML;
  };
  const sliceMarkup = async (part: LogicalDocumentNode) => {
    const delivery = await deliveryFor(part),
      { from, to } = part.slice!,
      body = await bodyFor(delivery.body);
    return placeShardContent(
      body.slice(from, to),
      (delivery.placement as [number, string][])
        .filter(([at]) => at >= from && at < to)
        .map(([at, ...value]) => [at - from, ...value]),
    );
  };
  const unitMarkup = async function* (node: LogicalDocumentNode): AsyncGenerator<string> {
    for await (const part of source.children(node, 0, node.children.count, signal)) {
      if (part.type === "literal" && part.fragments) {
        yield* fragments(part);
      } else if (part.type === "shard" && part.delivery && part.shard !== undefined) {
        yield await shardMarkup(part);
      } else throw Error("逻辑原生单元的交付记录无效");
    }
  };
  const article = (await element(root)) as HTMLElement;
  const prefetched = prefetchLogicalBodies(source, options.paths, signal, options.retainedBoxes);
  type Cursor = {
    parent: Element | DocumentFragment;
    iterator: AsyncIterator<LogicalDocumentSelection>;
    start: number;
    cursor: number;
    count: number;
    holes?: ReadonlySet<string>;
  };
  const pending: Cursor[] = [
    {
      parent: article,
      iterator: source.childrenInRanges(root, ranges, signal, options.paths, observe)[Symbol.asyncIterator](),
      start: 0,
      cursor: 0,
      count: total,
    },
  ];
  const gap = async (cursor: (typeof pending)[number], end: number) => {
    if (!options.gap || cursor.cursor >= end) return;
    const started = trace ? performance.now() : 0,
      value = await options.gap(cursor.start + cursor.cursor, cursor.start + end);
    if (trace) timings.gapsMs += performance.now() - started;
    if (value) {
      if (
        cursor.parent instanceof Element &&
        cursor.parent.getAttribute("data-native-structure") === "list"
      ) {
        // A list gap is a real, markerless item. Keep the original measured gap
        // element (the geometry owner updates it after preparation) inside it.
        const item = document.createElement("li");
        item.setAttribute("role", "presentation");
        item.setAttribute("aria-hidden", "true");
        item.inert = true;
        item.style.cssText =
          "display:block!important;list-style:none!important;margin:0!important;padding:0!important;border:0!important";
        item.append(value);
        cursor.parent.append(item);
      } else cursor.parent.append(value);
    }
  };
  const bindNode = (node: LogicalDocumentNode, native: Node) => {
    if (!options.bindNodeKeys || options.bindNodeKeys.has(node.key)) options.bindNode?.(node, native);
  };
  const preparation = new AbortController(),
    jobs: Promise<void>[] = [];
  signal = AbortSignal.any([signal, preparation.signal]);
  const recipes = createLogicalDOMRecipes(source, signal);
  const completeLayout = async (
    node: LogicalDocumentNode,
    absolute: number,
    localRanges: LogicalDocumentInterval[],
    child: Element,
    holes: Cursor["holes"],
  ) => {
    if (
      !node.layoutRoot ||
      node.component ||
      holes ||
      source.manifest.presentationText !== 1 ||
      !source.textLayout ||
      localRanges.length !== 1 ||
      localRanges[0].from !== 0 ||
      localRanges[0].to !== node.span!.count
    )
      return false;
    // The transport group already carries this formatting root's completed
    // local document. Its text recipe and descendants do not need another
    // descent through the composed book's address and text directories.
    const scopeStarted = trace ? performance.now() : 0,
      preparedRecord = source.preparedTextLayout(node.key, options.paths),
      scope = preparedRecord ? null : await source.componentReadScope(node, signal, options.paths);
    if (trace) {
      timings.layoutRoots++;
      timings.scopeMs += performance.now() - scopeStarted;
    }
    const textLayoutStarted = trace ? performance.now() : 0,
      textLayout = scope?.source.textLayout ?? source.textLayout,
      from = scope ? scope.localFrom : absolute,
      record = preparedRecord ?? (await textLayout.locate(from, signal)).value,
      recipe = record.presentationText;
    if (trace) timings.textLayoutMs += performance.now() - textLayoutStarted;
    // The independent text directory may subdivide a structured reading root.
    // Only an exact whole-root match supplies the same native subtree.
    if (
      record.key !== node.key ||
      record.from !== from ||
      record.to !== from + node.span!.count ||
      !recipe ||
      !("nodes" in recipe)
    )
      return false;
    const recipeStarted = trace ? performance.now() : 0,
      native = await recipes.prepareNodes(recipe.nodes, {
        expectedRoot: node.key,
        componentShells: options.componentShells,
        native: true,
        bindKeys: options.bindNodeKeys,
        bind: options.bindNode
          ? async (key, native) => {
              // The enclosing renderer already bound the actual mounted root shell.
              if (key !== node.key) bindNode(await source.node(key, signal, options.paths), native);
            }
          : undefined,
      });
    if (trace) {
      timings.recipeRoots++;
      timings.recipeMs += performance.now() - recipeStarted;
    }
    if (!native) return false;
    if (
      !(native instanceof Element) ||
      native.localName !== child.localName ||
      native.namespaceURI !== child.namespaceURI
    )
      throw Error("原生节点配方与排版外壳不一致");
    const contents = native instanceof HTMLTemplateElement ? native.content : native,
      destination = child instanceof HTMLTemplateElement ? child.content : child;
    signal.throwIfAborted();
    while (contents.firstChild) {
      const pause = budget();
      if (pause) await pause;
      destination.append(contents.firstChild);
    }
    return true;
  };
  const flush = async () => {
    const active = jobs.splice(0);
    try {
      await Promise.all(active);
    } catch (error) {
      preparation.abort(error);
      await Promise.allSettled(active);
      throw error;
    }
  };
  // Native formatting roots already own independent, indivisible layout.
  // Prepare four of their bounded subtrees together, placing each shell in
  // authored order first. Each worker keeps a depth-first cursor stack; no
  // document-wide frontier or second native tree is retained.
  async function render(pending: Cursor[], parallel: boolean): Promise<void> {
    try {
      while (pending.length) {
        const pause = budget();
        if (pause) {
          const started = observe ? performance.now() : 0;
          await pause;
          observe?.("yield", performance.now() - started);
        }
        const cursor = pending[pending.length - 1],
          started = observe ? performance.now() : 0,
          next = await cursor.iterator.next();
        observe?.("range", performance.now() - started);
        if (next.done) {
          await gap(cursor, cursor.count);
          pending.pop();
          continue;
        }
        const { node, ranges: localRanges, start } = next.value;
        await gap(cursor, start);
        cursor.cursor = start + node.span!.count;
        const retained = options.retainedBoxes?.get(node.key);
        if (retained) {
          const child = (await element(node)) as HTMLElement;
          child.style.boxSizing = "border-box";
          applyVirtualBox(child, retained);
          cursor.parent.append(child);
          bindNode(node, child);
        } else if (node.type === "fragment") {
          // A composed source retains its logical ancestor, but introduces no
          // article/div wrapper into the author's native formatting context.
          pending.push({
            parent: cursor.parent,
            iterator: source
              .childrenInRanges(node, localRanges, signal, options.paths, observe)
              [Symbol.asyncIterator](),
            start: cursor.start + start,
            cursor: 0,
            count: node.span!.count,
            holes: cursor.holes,
          });
        } else if (node.type === "element" || (node.type === "shard" && node.children.count)) {
          const started = observe ? performance.now() : 0,
            child = node.type === "shard" ? await shardShell(node) : await element(node);
          if (node.type === "shard") observe?.("markup", performance.now() - started);
          cursor.parent.append(child);
          bindNode(node, child);
          if (cursor.holes?.has(node.key)) continue;
          const absolute = cursor.start + start,
            shellOnly =
              shells.has(node.key) &&
              !contentRanges.some((range) => range.from < absolute + node.span!.count && range.to > absolute);
          if (node.marker)
            child.toggleAttribute(
              "data-logical-list-marker-hidden",
              !contentRanges.some(
                (range) => range.from < absolute + node.marker!.to && range.to > absolute + node.marker!.from,
              ),
            );
          if (shellOnly) {
            const started = trace ? performance.now() : 0,
              value = await options.gap?.(absolute, absolute + node.span!.count);
            if (trace) timings.gapsMs += performance.now() - started;
            if (value) child.append(value);
          } else if (node.children.count) {
            const nested: Cursor = {
              parent: child instanceof HTMLTemplateElement ? child.content : child,
              iterator: source
                .childrenInRanges(node, localRanges, signal, options.paths, observe)
                [Symbol.asyncIterator](),
              start: cursor.start + start,
              cursor: 0,
              count: node.span!.count,
              holes: options.componentShells && node.component ? new Set(node.component.holes) : cursor.holes,
            };
            const prepare = async () => {
              if (!(await completeLayout(node, absolute, localRanges, child, cursor.holes)))
                await render([nested], false);
              else await nested.iterator.return?.();
            };
            if (parallel && node.layoutRoot) {
              const job = prepare().catch((error) => {
                preparation.abort(error);
                throw error;
              });
              // Observe failures immediately while the parent reads its next
              // sibling; flush still delivers the original failure to the owner.
              void job.catch(() => {});
              jobs.push(job);
              if (jobs.length === 4) await flush();
            } else if (node.layoutRoot) await prepare();
            else pending.push(nested);
          }
        } else if (
          node.type === "unit" ||
          node.type === "markup" ||
          node.type === "shard" ||
          node.type === "slice"
        ) {
          // Current native trees expose Context interiors directly. Legacy
          // pages retain their closed-unit adapter; giant atomic components
          // still need a bounded domain model rather than whole markup parsing.
          const started = observe ? performance.now() : 0;
          let markup = "";
          if (node.type === "shard") markup = await shardMarkup(node);
          else if (node.type === "slice") markup = await sliceMarkup(node);
          else
            for await (const chunk of node.type === "unit" ? unitMarkup(node) : fragments(node))
              markup += chunk;
          const fragment = document.createElement("template");
          fragment.innerHTML = markup;
          for (const shard of fragment.content.querySelectorAll<HTMLElement>("[data-shard]"))
            if (shard.childNodes.length) shard.style.minHeight = "0";
          for (const child of fragment.content.children) {
            child.setAttribute("data-logical-node", node.key);
            bindNode(node, child);
            if (child instanceof HTMLElement && (node.type === "unit" || node.type === "markup"))
              markNativeCopyUnit(child);
          }
          // A closed native delivery may contain just whitespace or a comment.
          // It has no Element on which to place a logical attribute, but its
          // actual node still belongs to this prepared window. Bind only a
          // single root here: one empty sibling cannot certify a multi-root
          // delivery's complete advance.
          if (fragment.content.childNodes.length === 1) {
            const child = fragment.content.firstChild!;
            if (!(child instanceof Element)) bindNode(node, child);
          }
          cursor.parent.append(fragment.content);
          observe?.("markup", performance.now() - started);
        } else if (node.type === "text" && node.text) {
          const started = observe ? performance.now() : 0;
          const value = document.createTextNode("");
          cursor.parent.append(value);
          for await (const chunk of text(node.text)) value.appendData(chunk);
          bindNode(node, value);
          observe?.("text", performance.now() - started);
        } else if (node.type === "comment" && node.text) {
          const started = observe ? performance.now() : 0;
          const value = document.createComment(await field(node.text));
          cursor.parent.append(value);
          bindNode(node, value);
          observe?.("text", performance.now() - started);
        } else throw Error("逻辑正文节点不能生成原生视图");
      }
    } finally {
      for (const cursor of pending) await cursor.iterator.return?.();
    }
  }
  try {
    await render(pending, true);
    await flush();
    const headingsStarted = trace ? performance.now() : 0;
    await prepareLogicalHeadings(source, article, signal);
    if (trace) timings.headingsMs = performance.now() - headingsStarted;
    await prefetched.close();
    signal.throwIfAborted();
    if (trace)
      console.debug(
        "[reader timing] native-view",
        JSON.stringify({
          totalMs: performance.now() - started,
          ...timings,
          phases,
          prefetch: prefetched.stats,
        }),
      );
    return article;
  } finally {
    preparation.abort();
    await Promise.allSettled(jobs);
    await prefetched.close();
    for (const cursor of pending) await cursor.iterator.return?.();
  }
}
