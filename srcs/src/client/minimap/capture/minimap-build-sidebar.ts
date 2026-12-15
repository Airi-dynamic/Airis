import { copyMinimapEnvironment } from "./minimap-environment";
import { parseInlineJson } from "../../../shared/wire/inline-payload.mjs";
import { hydrateTocPayload } from "../../reader/outline/toc-payload";
import { takeTocRecords } from "../../reader/outline/toc-records";
import { SourceNavigationModule, type Row } from "../../reader/navigation/reader-source-navigation";
import { presentExplorerRow } from "../../reader/outline/reader-explorer-row";
import { sidebarFragment } from "./minimap-sidebar-fragment";
import { readingLiveCss, readingFontSignature } from "../../reading/windows/reading-render-native";
import { mirrorReadingCss } from "./minimap-css";
import { namespaceMirror } from "./minimap-dom-ids";
import { nativeFontDependencies } from "./minimap-font-dependencies";
import {
  LogicalOutlineDirectory,
  logicalOutlineDirectoryFromPage,
  type LogicalOutlineRecord,
} from "../../logical/body/logical-outline";
import { TocRecord } from "../../reader/outline/toc-records";
import { DEFAULTS } from "../../reader/preferences/defaults";
import { sidebarAppearance, nativeSidebarContentWidth } from "../minimap-sidebar-appearance";
import {
  outlineSourceLocations,
  presentOutlineSourceSummary,
  summarizeOutlineSources,
} from "../../reader/outline/reader-outline-sources";
import { syncOutlineDetails } from "../../reader/outline/reader-outline-details";
import { readerTouchMedia } from "../../reader/reader-layout-media";

async function outlineSourceItem(
  directory: LogicalOutlineDirectory,
  row: LogicalOutlineRecord,
  signal: AbortSignal,
  includeSources = false,
) {
  const [markup, sources] = await Promise.all([
    directory.text(row.html, signal),
    includeSources ? directory.sourceSummary(row, signal) : undefined,
  ]);
  const template = document.createElement("template");
  template.innerHTML = markup;
  const item = template.content.firstElementChild;
  if (!(item instanceof HTMLElement) || item.dataset.sectionId !== row.id)
    throw Error("原生侧栏行与逻辑目录不一致");
  const record = TocRecord.fromElement(item);
  record.leaf = row.end === row.ordinal + 1;
  const rendered = record.render(markup);
  presentOutlineSourceSummary(rendered, sources);
  syncOutlineDetails(rendered);
  return rendered;
}

async function explorerSourceItem(
  row: Row,
  directory: LogicalOutlineDirectory | null,
  sections: Map<string | undefined, HTMLElement>,
  signal: AbortSignal,
) {
  if (row.foreign || !row.section) return undefined;
  if (!directory) return sections.get(row.section);
  return outlineSourceItem(directory, (await directory.record(row.section, signal))!, signal);
}

/** Build-only adapter over the same pure row presentation as the reader.
 * It creates neither navigation listeners nor source editors. */
export async function createBuildSidebars(
  pageName: string,
  plan: Parameters<typeof nativeFontDependencies>[1],
) {
  const pane = document.getElementById("pane-left"),
    nav = pane?.querySelector<HTMLElement>("[data-reader-outline]");
  if (!pane || !nav) return null;
  pane.classList.toggle("toc-summary-hidden", !DEFAULTS.tocSummary);
  pane.classList.toggle("toc-files-hidden", !DEFAULTS.tocFiles);
  pane.classList.toggle("toc-primary-symbols-hidden", !DEFAULTS.primarySymbols);
  pane.classList.toggle("toc-secondary-symbols-visible", DEFAULTS.secondarySymbols);
  const logicalOutline = logicalOutlineDirectoryFromPage();
  if (!logicalOutline) await hydrateTocPayload(document.baseURI);
  else delete nav.dataset.tocPayload;
  const manifest = parseInlineJson(document.getElementById("reader-navigation")?.textContent ?? "{}");
  const parents = new Set(
    (manifest.sections ?? []).map((row: { parent?: string }) => row.parent).filter(Boolean),
  );
  const signal = new AbortController().signal;
  const records = logicalOutline ? [] : takeTocRecords(nav);
  const items = await Promise.all(records.map(async (record) => record.render(await record.prepare(signal))));
  const outlineItem = async (index: number) => {
    if (!logicalOutline) return outlineItems[index];
    return outlineSourceItem(
      logicalOutline,
      {
        ...(await logicalOutline.rows.get(index, signal)),
        ordinal: index,
      },
      signal,
      true,
    );
  };
  for (const item of items) if (item.dataset.sectionParent) parents.add(item.dataset.sectionParent);
  const attributes = (element: HTMLElement) =>
    [...element.attributes].map(({ name, value }) => [name, value] as [string, string]);
  const authorEnvironment = { html: attributes(document.documentElement), body: attributes(document.body) };
  const sections = new Map(items.map((item) => [item.dataset.sectionId, item]));
  for (const item of items) {
    item.hidden = false;
    item.toggleAttribute("data-reader-leaf", !parents.has(item.dataset.sectionId));
  }
  const rows = items.map((item, index) => ({ item, depth: records[index].depth }));
  const summaries = await summarizeOutlineSources(rows, ({ item }) => outlineSourceLocations(item), signal);
  const outlineItems = rows.map((row) => {
    const outlineItem = row.item.cloneNode(true) as HTMLElement;
    presentOutlineSourceSummary(outlineItem, summaries.get(row));
    syncOutlineDetails(outlineItem);
    return outlineItem;
  });
  const outlineRecords = outlineItems.map((item) => item.outerHTML);
  let panel = nav.closest<HTMLElement>(".reader-sidebar-body");
  if (!panel) {
    panel = document.createElement("div");
    panel.className = "reader-sidebar-body";
    nav.before(panel);
    panel.append(nav);
  }
  const list = nav.querySelector<HTMLElement>("ul")!;
  list.style.display = "flex";
  list.style.flexDirection = "column";
  list.replaceChildren();
  const explorer = document.createElement("div");
  explorer.className = "reader-explorer";
  explorer.dataset.readerSurface = "explorer";
  explorer.setAttribute("role", "tree");
  explorer.setAttribute("aria-label", "源码与讲解");
  explorer.tabIndex = 0;
  explorer.append(Object.assign(document.createElement("div"), { className: "reader-tree-spacer" }));
  panel.prepend(explorer);
  const files = new SourceNavigationModule(manifest.files ?? [], pageName),
    tree: Row[] = files.rows(() => true);
  // Repository roots start folded. Their optional children use the live row
  // renderer, without multiplying prebuilt sidebar images by repository size.
  for (const repository of manifest.repositories ?? [])
    tree.push({
      key: `repo:dir:${repository.source}`,
      depth: 0,
      title: `${repository.source}（完整仓库）`,
      kind: "folder",
      repository: true,
    });
  // The inert presenter consumes the derived rows, not the source index or
  // repository catalogs. File bindings only set the real source button's
  // disabled attribute (presentExplorerRow); retain that state, not locators
  // the native DOM never exposes. Outline records retain every actual author
  // attribute, including the section-parent-derived leaf state above.
  const explorerRecords = tree.map(({ file, ...row }) =>
    file ? { ...row, file: { source: file.source, path: file.path, sourceAvailable: !!file.binding } } : row,
  );
  const stage = document.createElement("div");
  stage.style.cssText =
    "position:fixed;left:0;top:0;height:2048px;z-index:2147483647;contain:layout style;pointer-events:none";
  document.body.append(stage);
  const shadow = stage.attachShadow({ mode: "open" }),
    style = document.createElement("style");
  const css = readingLiveCss();
  style.textContent =
    mirrorReadingCss(css, "[data-minimap-root]") +
    "\n[data-minimap-sidebar] .reader-sidebar-body{display:block;overflow:visible;height:auto}[data-minimap-sidebar],[data-minimap-sidebar] *{animation:none!important;transition:none!important}";
  const root = document.createElement("html");
  root.dataset.minimapRoot = "";
  copyMinimapEnvironment(document.documentElement, root, {
    width: "100%",
    height: "auto",
    overflow: "visible",
    position: "relative",
  });
  const body = document.createElement("body");
  copyMinimapEnvironment(document.body, body, {
    margin: "0",
    width: "100%",
    height: "auto",
    overflow: "visible",
  });
  root.append(body);
  shadow.append(style, root);
  const context = { css: style.textContent, html: attributes(root), body: attributes(body) };
  let live: HTMLElement | null = null,
    currentMarkup = "";
  const touchLayout = readerTouchMedia();
  const surface = (kind: string) => (kind === "outline" ? nav : explorer);
  const width = nativeSidebarContentWidth;
  function activate(kind: string) {
    explorer.hidden = kind !== "explorer";
    nav!.hidden = kind !== "outline";
  }
  const shape = (kind: string) => {
    activate(kind);
    const element = surface(kind);
    return {
      width: width(element),
      fontSignature: readingFontSignature(element),
      background: getComputedStyle(element).background,
      appearance: sidebarAppearance(element),
    };
  };
  const describe = async (kind: string, index: number, sourceWidth: number) => {
    const element = surface(kind),
      height = touchLayout.matches ? 44 : 22;
    const row = tree[index];
    const node =
      kind === "outline"
        ? ((await outlineItem(index)).cloneNode(true) as HTMLElement)
        : presentExplorerRow(row, index, {
            top: 0,
            height,
            previous: tree[index - 1],
            next: tree[index + 1],
            selected: false,
            ancestor: false,
            ancestorCollapsed: false,
            expanded: !row.repository,
            tabIndex: -1,
            sourceItem: await explorerSourceItem(row, logicalOutline, sections, signal),
          });
    activate(kind);
    if (kind === "explorer" && row.kind === "section") node.style.height = "";
    const id = kind === "outline" ? node.dataset.sectionId! : tree[index].key;
    const fragment = sidebarFragment(pane, element, node, sourceWidth, height);
    node.dataset.minimapContentRoot = "";
    namespaceMirror(fragment.element, true);
    return {
      id,
      markup: fragment.element.outerHTML,
      sourceWidth,
      gap: kind === "outline" ? 4 : 0,
    };
  };
  const shell = (element: HTMLElement) => (element.cloneNode(false) as HTMLElement).outerHTML;
  const surfaceInput = (kind: string) => {
    activate(kind);
    const element = surface(kind),
      ancestors: string[] = [];
    for (let parent = element.parentElement; parent && parent !== pane; parent = parent.parentElement)
      ancestors.push(shell(parent));
    const list = element.querySelector<HTMLElement>(":scope>ul,:scope>.reader-tree-spacer");
    return { pane: shell(pane), ancestors, surface: shell(element), list: list ? shell(list) : null };
  };
  const checkpointInput = () => ({
    version: 1,
    pageName,
    explorerRecords,
    outlineRecords,
    ...(logicalOutline ? { logicalOutline: logicalOutline.manifest } : {}),
    environment: authorEnvironment,
    nativeEnvironment: { html: context.html, body: context.body },
    css,
    nativeCss: context.css,
    profiles: { outline: shape("outline"), explorer: shape("explorer") },
    surfaces: { outline: surfaceInput("outline"), explorer: surfaceInput("explorer") },
  });
  return {
    captureSourceInputs() {
      return {
        checkpoint: checkpointInput(),
        tree,
        rowHeight: touchLayout.matches ? 44 : 22,
      };
    },
    setDependenciesPlan(next: typeof plan) {
      plan = next;
    },
    inventory() {
      return { outline: logicalOutline?.rows.root.count ?? items.length, explorer: tree.length };
    },
    profile: shape,
    checkpointInput,
    async describe(kind: string, index: number) {
      activate(kind);
      const value = await describe(kind, index, width(surface(kind)));
      currentMarkup = value.markup;
      return value;
    },
    async describeMany(kind: string, indices: number[]) {
      activate(kind);
      const sourceWidth = width(surface(kind));
      return Promise.all(indices.map((index) => describe(kind, index, sourceWidth)));
    },
    dependencies() {
      return window.minimapSidebarProof(
        context,
        [{ markup: currentMarkup, sourceWidth: stage.getBoundingClientRect().width }],
        plan,
      )[0];
    },
    dependenciesMany(inputs: { markup: string; sourceWidth: number }[]) {
      return window.minimapSidebarProof(context, inputs, plan);
    },
    async render(sourceWidth: number) {
      return (await window.minimapSidebarLayout(context, [{ markup: currentMarkup, sourceWidth }]))[0];
    },
    renderMany(inputs: { markup: string; sourceWidth: number }[]) {
      return window.minimapSidebarLayout(context, inputs);
    },
    async restore(markup: string, sourceWidth: number) {
      live?.remove();
      stage.style.width = sourceWidth + "px";
      const template = document.createElement("template");
      template.innerHTML = markup;
      live = template.content.firstElementChild as HTMLElement;
      body.append(live);
      await document.fonts.ready;
    },
    offset(origin: number, top: number) {
      live!.style.top = -(origin + top) + "px";
    },
    dispose() {
      stage.remove();
    },
  };
}

export type BuildSidebarSourceInputs = ReturnType<
  NonNullable<Awaited<ReturnType<typeof createBuildSidebars>>>["captureSourceInputs"]
>;
/** The frozen source inventory owns only row data and detached singleton shells.
 * It never reads the article, navigation pane, or their live widths again. */
export function createBuildSidebarsFromInputs(
  inputs: BuildSidebarSourceInputs,
  plan: Parameters<typeof nativeFontDependencies>[1],
) {
  const input = inputs.checkpoint,
    tree = inputs.tree,
    logicalOutline = input.logicalOutline ? new LogicalOutlineDirectory(input.logicalOutline) : null,
    signal = new AbortController().signal;
  const parse = (markup: string) => {
    const template = document.createElement("template");
    template.innerHTML = markup;
    return template.content.firstElementChild as HTMLElement;
  };
  const items = input.outlineRecords.map(parse),
    sections = new Map(items.map((item) => [item.dataset.sectionId, item]));
  const shells = new Map<string, { pane: HTMLElement; surface: HTMLElement }>();
  for (const kind of ["outline", "explorer"] as const) {
    const source = input.surfaces[kind],
      pane = parse(source.pane),
      surface = parse(source.surface);
    if (source.list) surface.append(parse(source.list));
    let child = surface;
    for (const markup of source.ancestors) {
      const parent = parse(markup);
      parent.append(child);
      child = parent;
    }
    pane.append(child);
    shells.set(kind, { pane, surface });
  }
  const stage = document.createElement("div");
  stage.style.cssText =
    "position:fixed;left:0;top:0;height:2048px;z-index:2147483647;contain:layout style;pointer-events:none";
  document.body.append(stage);
  const shadow = stage.attachShadow({ mode: "open" }),
    style = document.createElement("style");
  style.textContent = input.nativeCss;
  const root = document.createElement("html"),
    body = document.createElement("body");
  for (const [name, value] of input.nativeEnvironment.html) root.setAttribute(name, value);
  for (const [name, value] of input.nativeEnvironment.body) body.setAttribute(name, value);
  root.append(body);
  shadow.append(style, root);
  const context = {
    css: input.nativeCss,
    html: input.nativeEnvironment.html,
    body: input.nativeEnvironment.body,
  };
  let live: HTMLElement | null = null,
    currentMarkup = "";
  const profile = (kind: string) => input.profiles[kind === "outline" ? "outline" : "explorer"];
  const describe = async (kind: string, index: number) => {
    const { pane, surface } = shells.get(kind)!,
      height = inputs.rowHeight,
      row = tree[index];
    const node =
      kind === "outline"
        ? logicalOutline
          ? await outlineSourceItem(
              logicalOutline,
              { ...(await logicalOutline.rows.get(index, signal)), ordinal: index },
              signal,
              true,
            )
          : (items[index].cloneNode(true) as HTMLElement)
        : presentExplorerRow(row, index, {
            top: 0,
            height,
            previous: tree[index - 1],
            next: tree[index + 1],
            selected: false,
            ancestor: false,
            ancestorCollapsed: false,
            expanded: !row.repository,
            tabIndex: -1,
            sourceItem: await explorerSourceItem(row, logicalOutline, sections, signal),
          });
    const sourceWidth = profile(kind).width;
    if (kind === "explorer" && row.kind === "section") node.style.height = "";
    const id = kind === "outline" ? node.dataset.sectionId! : row.key;
    const fragment = sidebarFragment(pane, surface, node, sourceWidth, height);
    node.dataset.minimapContentRoot = "";
    namespaceMirror(fragment.element, true);
    return {
      id,
      markup: fragment.element.outerHTML,
      sourceWidth,
      gap: kind === "outline" ? 4 : 0,
    };
  };
  return {
    setDependenciesPlan(next: typeof plan) {
      plan = next;
    },
    inventory() {
      return { outline: logicalOutline?.rows.root.count ?? items.length, explorer: tree.length };
    },
    profile,
    checkpointInput: () => input,
    async describe(kind: string, index: number) {
      const value = await describe(kind, index);
      currentMarkup = value.markup;
      return value;
    },
    describeMany(kind: string, indices: number[]) {
      return Promise.all(indices.map((index) => describe(kind, index)));
    },
    dependencies() {
      return window.minimapSidebarProof(
        context,
        [{ markup: currentMarkup, sourceWidth: stage.getBoundingClientRect().width }],
        plan,
      )[0];
    },
    dependenciesMany(values: { markup: string; sourceWidth: number }[]) {
      return window.minimapSidebarProof(context, values, plan);
    },
    async render(sourceWidth: number) {
      return (await window.minimapSidebarLayout(context, [{ markup: currentMarkup, sourceWidth }]))[0];
    },
    renderMany(values: { markup: string; sourceWidth: number }[]) {
      return window.minimapSidebarLayout(context, values);
    },
    async restore(markup: string, sourceWidth: number) {
      live?.remove();
      stage.style.width = sourceWidth + "px";
      live = parse(markup);
      body.append(live);
      await document.fonts.ready;
    },
    offset(origin: number, top: number) {
      live!.style.top = -(origin + top) + "px";
    },
    dispose() {
      stage.remove();
      items.length = 0;
      sections.clear();
      shells.clear();
    },
  };
}
