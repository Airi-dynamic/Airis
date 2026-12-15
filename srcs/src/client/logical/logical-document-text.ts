import { preparePresentationText, inlinePresentationText } from "./body/logical-presentation-text";
import { hasLogicalPresentationText } from "../../shared/logical/logical-presentation-policy.mjs";
import { LogicalDocument, type LogicalDocumentNode, type LogicalLayoutRecord } from "./logical-document";
import { createMinimapNativeSandbox } from "../minimap/capture/minimap-native-sandbox";
import { readerGeometry } from "../reading/layout/reader-geometry";
import { resolveReadingPoint, type LogicalReadingPoint } from "../reading/windows/reading-point";
import { copyShardFolds } from "../reading/windows/shard-fold-state";
import { logicalNativeTextPolicy } from "../../shared/logical/logical-text-policy.mjs";
import { BLOCK_TAGS } from "../../shared/search/search-projection.mjs";
import { applyLogicalReadingState, readLogicalTextState } from "./state/logical-reading-state";
import { createReaderTaskBudget } from "../virtual/cooperative-yield";
import { nativeStructureLayoutSelector } from "../../shared/logical/logical-structure-policy.mjs";
import { prepareNativeStructurePresentation } from "../figures/layout/native-structure-presentation";
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import { logicalReadingRanges } from "./body/logical-reading-ranges";

type Boundary = { from: number; to: number; point?: LogicalReadingPoint };
const formatting = new Set(["p", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "summary"]);
const blockDisplay = /^(block|flow-root|list-item|flex|grid|table|table-row)$/u;

/** Numbers are required line breaks, not source newlines. Adjacent block
 * boundaries merge by maximum; literal preformatted newlines stay literal. */
async function* renderedText(
  root: HTMLElement,
  listDisplays: WeakMap<HTMLElement, string>,
  signal: AbortSignal,
): AsyncGenerator<string | number> {
  const budget = createReaderTaskBudget(signal),
    display = (node: HTMLElement) => listDisplays.get(node) ?? getComputedStyle(node).display;
  const walk = function* (node: HTMLElement): Generator<string | number | HTMLElement> {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.contentVisibility === "hidden") return;
    const block = blockDisplay.test(listDisplays.get(node) ?? style.display),
      breaks = node.localName === "p" ? 2 : 1;
    if (block) yield breaks;
    const children = [...node.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
    // Native innerText owns whitespace, inline visibility, <br>, Unicode and
    // code indentation inside one formatting context. The surrounding stream
    // owns only the inter-block required-break algorithm.
    if (
      formatting.has(node.localName) ||
      (node.localName === "li" && node.hasAttribute("data-native-list-atomic")) ||
      children.every((child) => !blockDisplay.test(display(child)))
    ) {
      const value = inlinePresentationText(node) ?? node.innerText;
      if (value) yield value;
    } else {
      for (const child of node.childNodes) {
        if (child instanceof HTMLElement) yield child;
        else if (child instanceof Text && child.data.trim() && style.visibility === "visible")
          yield child.data;
      }
    }
    if (block) yield breaks;
  };
  const cursors = [walk(root)];
  while (cursors.length) {
    const pause = budget();
    if (pause) await pause;
    const next = cursors[cursors.length - 1].next();
    if (next.done) cursors.pop();
    else if (next.value instanceof HTMLElement) cursors.push(walk(next.value));
    else yield next.value;
  }
}

/** Text mirrors need the native inline formatting contexts and their inherited
 * styles, but no list marker/baseline boxes around every ancestor. Record the
 * original block boundaries before removing just these generated list boxes.
 * The hidden root suppresses descendant layout while this work yields; its
 * declaration is restored before any native innerText or font measurement. */
async function prepareTextListBoxes(root: HTMLElement, signal: AbortSignal) {
  const budget = createReaderTaskBudget(signal),
    displays = new WeakMap<HTMLElement, string>(),
    nodes: HTMLElement[] = [];
  for (const node of root.querySelectorAll<HTMLElement>(
    'ol[data-native-structure="list"],ul[data-native-structure="list"],li[data-native-list-item]',
  )) {
    const pause = budget();
    if (pause) await pause;
    const display = getComputedStyle(node).display;
    if (
      ((node.localName === "ol" || node.localName === "ul") && display === "block") ||
      (node.localName === "li" && display === "list-item")
    ) {
      displays.set(node, display);
      nodes.push(node);
    }
  }
  for (const node of nodes) {
    const pause = budget();
    if (pause) await pause;
    node.style.setProperty("display", "contents", "important");
  }
  return displays;
}

function restorePresentation(root: HTMLElement, logicalFolds = false) {
  root.dataset.readingRenderSandbox = "";
  // Context phase bodies and details can acquire runtime-only IDs. Locate
  // their live ancestor from an authored owner, rather than copying the
  // compiler's collapsed default or depending on that generated ID.
  for (const node of logicalFolds ? [] : root.querySelectorAll<HTMLElement>("[data-context-body],details")) {
    const selector = node.hasAttribute("data-context-body") ? "[data-context-body]" : "details",
      owner = node.querySelector<HTMLElement>("[id][data-search-owner]"),
      anchor =
        owner && document.getElementById(owner.id)
          ? owner
          : node.querySelector<HTMLElement>("[data-shard][id]");
    if (!anchor) continue;
    let depth = 0;
    for (let parent: Element | null = anchor; parent && parent !== node; parent = parent.parentElement)
      if (parent.matches(selector)) depth++;
    let live: Element | null = document.getElementById(anchor.id);
    while (live) {
      if (live.matches(selector) && depth-- === 0) break;
      live = live.parentElement;
    }
    if (live instanceof HTMLElement) {
      node.hidden = live.hidden;
      if (node instanceof HTMLDetailsElement && live instanceof HTMLDetailsElement) node.open = live.open;
    }
  }
  for (const node of [root, ...root.querySelectorAll<HTMLElement>("[id]")]) {
    const live = node.id && document.getElementById(node.id);
    if (!(live instanceof HTMLElement)) continue;
    const frozenFold = logicalFolds && node.matches("[data-section-body],[data-context-body],details");
    if (!frozenFold) node.toggleAttribute("hidden", live.hidden);
    node.toggleAttribute("inert", live.inert);
    const ariaHidden = live.getAttribute("aria-hidden");
    if (ariaHidden === null) node.removeAttribute("aria-hidden");
    else node.setAttribute("aria-hidden", ariaHidden);
    if (!frozenFold && node instanceof HTMLDetailsElement && live instanceof HTMLDetailsElement)
      node.open = live.open;
    // Fold/source visibility classes and declarations belong to the reader,
    // not the immutable default captured at build time.
    node.className = live.className;
    if (!node.hasAttribute("data-shard")) node.style.cssText = live.style.cssText;
    else if (!logicalFolds) copyShardFolds(live, node);
  }
  for (const node of root.querySelectorAll<HTMLElement>("*"))
    if (logicalNativeTextPolicy(node.localName, (name: string) => node.getAttribute(name)) === "ignore") {
      const number = node.matches("button[data-section-toggle]") && node.querySelector(".section-number");
      if (number) node.before(number.cloneNode(true));
      node.style.setProperty("display", "none", "important");
    } else if (node.tabIndex >= 0) node.tabIndex = -1;
  // The initial hidden marker waits for geometry, not an authored fold. Every
  // legal diagram relation label is placed or the layout reports an error;
  // an omitted native member must retain its intended presentation text.
  for (const label of root.querySelectorAll<HTMLElement>("[data-diagram] [data-dg-edge-label]")) {
    label.hidden = false;
    label.style.visibility = "visible";
  }
}

function clip(root: HTMLElement, point: LogicalReadingPoint, before: boolean) {
  const resolved = resolveReadingPoint(point, root);
  if (!resolved) throw Error("选区端点与当前逻辑正文不一致");
  const range = document.createRange();
  range.selectNodeContents(root);
  if (before) range.setEnd(resolved.node, resolved.offset);
  else range.setStart(resolved.node, resolved.offset);
  range.deleteContents();
}

/** Read presentation text from immutable native ranges. Only the current
 * native shard/formatting context and its ancestor path enter the sandbox.
 * Complete components use a local native mirror; ordinary text uses bounded
 * formatting contexts. Neither path starts unrelated figure controllers. */
export async function* logicalDocumentText(
  source: LogicalDocument,
  start: Boundary,
  end: Boundary,
  signal: AbortSignal,
): AsyncGenerator<string> {
  if (!hasLogicalPresentationText(source.manifest)) throw Error("此文档尚需组件文本适配器");
  const trace = new URL(location.href).searchParams.has("reader-timing"),
    budget = createReaderTaskBudget(signal),
    visibility = await readLogicalTextState(source.manifest.root, signal),
    sandbox = createMinimapNativeSandbox(undefined, { hidden: true }),
    geometry = readerGeometry(),
    html = getComputedStyle(document.documentElement);
  sandbox.configure({
    width: geometry.content.right - geometry.content.left,
    fontScale: Number(html.getPropertyValue("--font-scale")) || 1,
    codeFontScale: Number(html.getPropertyValue("--code-font-scale")) || 1,
    dslFontScale: Number(html.getPropertyValue("--dsl-font-scale")) || 1,
    theme: document.documentElement.classList.contains("code-light") ? "light" : "dark",
  });
  let cursor = start.from,
    pendingBreaks = 0,
    emitted = false;
  try {
    while (cursor < end.to) {
      const planningStarted = trace ? performance.now() : 0;
      const pause = budget();
      if (pause) await pause;
      const hiddenEnd = await visibility?.hiddenEnd(cursor, signal);
      const visibilityReady = trace ? performance.now() : 0;
      if (hiddenEnd !== null && hiddenEnd !== undefined && hiddenEnd > cursor) {
        cursor = Math.min(end.to, hiddenEnd);
        continue;
      }
      let recipes: LogicalLayoutRecord[] | undefined;
      let position: { from: number; to: number },
        planning:
          | {
              tag?: string;
              type: string;
              ancestors: number;
              readMs: number;
              ancestorsMs: number;
              positionMs: number;
            }
          | undefined;
      if (source.textLayout) {
        const located = await source.textLayout.locate(cursor, signal),
          row = located.value;
        position = row;
        if (row.presentationText && cursor === row.from && row.to <= end.to) {
          recipes = [row];
          let units = row.textUnits ?? 0;
          for await (const { value: next } of source.textLayout.range(
            located.ordinal + 1,
            source.textLayout.root.count,
            signal,
          )) {
            if (
              !next.presentationText ||
              next.from !== position.to ||
              next.to > end.to ||
              next.to - row.from > 1024 ||
              units + (next.textUnits ?? 0) > 32 * 1024
            )
              break;
            recipes.push(next);
            units += next.textUnits ?? 0;
            position = { from: row.from, to: next.to };
          }
        } else if (row.structure === "diagram") {
          let units = row.textUnits ?? 0;
          for await (const next of source.textLayout.range(
            located.ordinal + 1,
            Math.min(source.textLayout.root.count, located.ordinal + 64),
            signal,
          )) {
            if (
              next.value.structure !== "diagram" ||
              next.value.component !== row.component ||
              next.value.from >= end.to ||
              units + (next.value.textUnits ?? 0) > 8192
            )
              break;
            units += next.value.textUnits ?? 0;
            position = { from: row.from, to: next.value.to };
          }
          if (!units) {
            cursor = Math.min(end.to, position.to);
            continue;
          }
        } else if (row.structure || row.textUnits !== undefined) {
          // Adjacent formatting contexts can share one bounded text mirror.
          // The authenticated layout supplies source-text and flow costs;
          // a physical delivery may contain the entire tree and is not a budget.
          // Old generations without costs retain their single-row adapter.
          let textUnits = row.textUnits ?? Infinity;
          if (textUnits <= 32 * 1024 && row.to < end.to)
            for await (const { value: next } of source.textLayout.range(
              located.ordinal + 1,
              source.textLayout.root.count,
              signal,
            )) {
              if (
                next.presentationText ||
                next.structure !== row.structure ||
                next.from !== position.to ||
                textUnits + (next.textUnits ?? Infinity) > 32 * 1024 ||
                next.to - row.from > 1024
              )
                break;
              textUnits += next.textUnits!;
              position = { from: row.from, to: next.to };
              if (position.to >= end.to) break;
            }
        } else {
          const readStarted = trace ? performance.now() : 0;
          // Complete short units already have an authenticated descriptor in
          // the sequential flow directory. Do not fetch a second CAS copy of
          // that same node solely to look for its physical delivery ancestor.
          let node: LogicalDocumentNode | undefined;
          if (row.to === row.from + 1)
            for await (const entry of source.flow(row.from, row.to, signal))
              if (entry.node.key === row.key) node = entry.node;
          node ??= await source.read(row.node, signal);
          const parentsStarted = trace ? performance.now() : 0;
          let ancestors = 0,
            positionMs = 0;
          for await (const parent of source.ancestors(node, signal)) {
            ancestors++;
            if (parent.type === "shard") {
              // Display selects individual paragraphs; copying can consume one
              // bounded physical delivery at a time. Do not create a sandbox
              // and repeat the ancestor path for every paragraph in a long copy.
              const positionStarted = trace ? performance.now() : 0;
              position = await source.position(parent, signal);
              positionMs = trace ? performance.now() - positionStarted : 0;
              break;
            }
          }
          if (trace)
            planning = {
              tag: node.tag,
              type: node.type,
              ancestors,
              readMs: parentsStarted - readStarted,
              ancestorsMs: performance.now() - parentsStarted - positionMs,
              positionMs,
            };
        }
      } else {
        // Older public generations have no layout directory. Keep their
        // existing formatting-context adapter without rebuilding a full tree.
        let terminal: LogicalDocumentNode | undefined;
        for await (const row of source.flow(cursor, cursor + 1, signal)) terminal = row.node;
        if (!terminal) throw Error("选区的逻辑正文范围缺失");
        let group = terminal,
          inline: LogicalDocumentNode | null = null;
        if (!["shard", "unit"].includes(terminal.type))
          for await (const parent of source.ancestors(terminal, signal)) {
            if (formatting.has(parent.tag ?? "")) {
              group = parent;
              break;
            }
            if (BLOCK_TAGS.has(parent.tag ?? "")) {
              group = inline ?? terminal;
              break;
            }
            inline = parent;
          }
        position = await source.position(group, signal);
      }
      const mirrorStarted = trace ? performance.now() : 0,
        finish = Math.min(end.to, position.to),
        ranges = (await visibility?.retain?.([{ from: cursor, to: finish }], signal)) ?? [
          { from: cursor, to: finish },
        ],
        paths = source.createReadPaths();
      // Reuse the reader's bounded requested paths and payload pipeline.
      // Its control support is useful while reading; a text mirror keeps only
      // the original selected ranges, so adjacent batches cannot repeat it.
      // A partially selected/hidden unit retains its native range adapter.
      const completeRecipes = recipes?.filter((row) =>
        ranges.some((range) => range.from <= row.from && range.to >= row.to),
      );
      const useRecipes =
        completeRecipes?.length &&
        ranges.every(
          (range) =>
            completeRecipes.some((row) => row.from === range.from) &&
            completeRecipes.some((row) => row.to === range.to),
        );
      if (!useRecipes) await logicalReadingRanges(source, ranges, signal, false, paths, { controls: false });
      // A hidden branch can end inside a physical delivery. Continue at the
      // logical cursor rather than re-reading that delivery's earlier text.
      const root = useRecipes
        ? await preparePresentationText(source, completeRecipes!, signal)
        : await source.prepareRanges(ranges, signal, { paths });
      const viewReady = trace ? performance.now() : 0;
      if (visibility) await visibility.apply(root, signal);
      else await applyLogicalReadingState(root, signal);
      // The logical snapshot also governs mounted folds. A disclosure changed
      // during a long copy must not replace only part of that snapshot.
      restorePresentation(root, Boolean(visibility));
      if (finish === end.to && end.point) clip(root, end.point, false);
      if (cursor === start.from && start.point) clip(root, start.point, true);
      // A text mirror has no component lifecycle or executable document role.
      // Strip active resources after clipping so owner UTF-16 offsets still
      // refer to the original native tree, including ignored descendants.
      root.querySelectorAll("script,iframe,object,embed").forEach((node) => node.remove());
      for (const node of root.querySelectorAll<HTMLElement>("*")) {
        node.removeAttribute("autofocus");
        for (const attribute of [...node.attributes])
          if (/^on/iu.test(attribute.name)) node.removeAttribute(attribute.name);
      }
      const presentationReady = trace ? performance.now() : 0,
        contentVisibility = root.style.getPropertyValue("content-visibility"),
        contentVisibilityPriority = root.style.getPropertyPriority("content-visibility");
      root.style.setProperty("content-visibility", "hidden", "important");
      sandbox.body.replaceChildren(root);
      const listDisplays = await prepareTextListBoxes(root, signal);
      if (contentVisibility)
        root.style.setProperty("content-visibility", contentVisibility, contentVisibilityPriority);
      else root.style.removeProperty("content-visibility");
      const boxesReady = trace ? performance.now() : 0;
      if (root.querySelector(nativeStructureLayoutSelector)) {
        await waitForLayoutFonts(root, undefined, signal);
        prepareNativeStructurePresentation(root);
      }
      const assetsReady = trace ? performance.now() : 0;
      for await (const token of renderedText(root, listDisplays, signal)) {
        if (typeof token === "number") pendingBreaks = Math.max(pendingBreaks, token);
        else if (token) {
          if (emitted && pendingBreaks) yield "\n".repeat(pendingBreaks);
          pendingBreaks = 0;
          emitted = true;
          yield token;
        }
      }
      if (trace)
        console.debug(
          "[reader timing] text-mirror",
          JSON.stringify({
            from: cursor,
            to: finish,
            visibilityMs: visibilityReady - planningStarted,
            planningMs: mirrorStarted - visibilityReady,
            planning,
            viewMs: viewReady - mirrorStarted,
            presentationMs: presentationReady - viewReady,
            boxesMs: boxesReady - presentationReady,
            assetsMs: assetsReady - boxesReady,
            textMs: performance.now() - assetsReady,
          }),
        );
      sandbox.body.replaceChildren();
      cursor = finish;
    }
  } finally {
    sandbox.dispose();
  }
}
