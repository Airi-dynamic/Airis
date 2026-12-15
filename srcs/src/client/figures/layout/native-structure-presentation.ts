import { nativeStructureLayoutSelector } from "../../../shared/logical/logical-structure-policy.mjs";
import { layoutNativeTextComponents } from "./custom-block-text-layout";
import { transferPreparedTimelineLayout } from "./timeline-layout-summary";
import { transferPreparedMatrixLayout } from "./matrix-layout-summary";
import { transferPreparedTreeLayout } from "./tree-layout-summary";
import { transferPreparedByteTableLayout } from "./byte-table-layout-summary";

/** The reading transaction supplies attached native DOM and loaded fonts.
 * This is the existing text renderer, with no observers or second window. */
export function prepareNativeStructurePresentation(root: HTMLElement): boolean {
  const blocks = [
    ...(root.matches(nativeStructureLayoutSelector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(nativeStructureLayoutSelector),
  ];
  if (!blocks.length) return false;
  layoutNativeTextComponents(blocks);
  return true;
}

const suffixClasses = ["dsl-suffix-row", "dsl-suffix-stacked", "dsl-suffix-contents", "dsl-suffix-cell"];
function syncStyle(live: HTMLElement, prepared: HTMLElement, name: string) {
  const value = prepared.style.getPropertyValue(name),
    priority = prepared.style.getPropertyPriority(name);
  if (live.style.getPropertyValue(name) !== value || live.style.getPropertyPriority(name) !== priority)
    live.style.setProperty(name, value, priority);
}
function finishComponent(live: HTMLElement) {
  if (live.dataset.dslLayoutReady !== "true") live.dataset.dslLayoutReady = "true";
  delete live.dataset.dslLayoutPending;
}
function syncElement(live: HTMLElement, prepared: HTMLElement) {
  const component = prepared.matches(nativeStructureLayoutSelector);
  if (prepared.matches(".bl-table")) {
    transferPreparedByteTableLayout(live, prepared);
    live.classList.toggle("bl-metadata-stacked", prepared.classList.contains("bl-metadata-stacked"));
    for (const name of ["--bl-range-track", "--bl-size-track", "--bl-shared-source-track"])
      syncStyle(live, prepared, name);
  }
  if (prepared.matches(".bl-field-description")) {
    // A placed field row can reuse its table shell without visiting that
    // shell again. Commit the shared column arrangement with the field.
    syncElement(live.closest<HTMLElement>(".bl-table")!, prepared.closest<HTMLElement>(".bl-table")!);
    syncStyle(live, prepared, "min-width");
    // The description owns these syntax spans even when it has its own
    // logical identity. Their tracks and continuation rows belong to the
    // same layout commit as that host; the spans are not native units.
    for (const name of ["xt-code", "xt-ret", "xt-note"]) {
      const cell = prepared.querySelector<HTMLElement>(`:scope > .${name}`),
        target = live.querySelector<HTMLElement>(`:scope > .${name}`);
      if (cell && target) syncElement(target, cell);
    }
  }
  if (component && prepared.matches(".filetree")) transferPreparedTreeLayout(live, prepared);
  if (prepared.matches(".xt-root")) {
    syncStyle(live, prepared, "width");
    for (const name of ["--tree-content-width", "--tree-source-width"]) syncStyle(live, prepared, name);
  }
  if (prepared.matches(".xt-row"))
    for (const name of ["--tree-row-offset", "--tree-available-width", "--tree-source-offset"])
      syncStyle(live, prepared, name);
  if (component && prepared.matches(".matrix")) {
    transferPreparedMatrixLayout(live, prepared);
    syncStyle(live, prepared, "--mx-tracks");
  }
  if (component && prepared.matches(".timeline")) {
    transferPreparedTimelineLayout(live, prepared);
    for (const name of ["--tl-label-width", "--tl-label-center", "--tl-content-width", "--tl-source-width"])
      syncStyle(live, prepared, name);
  }
  if (prepared.matches(".tl-sources")) syncStyle(live, prepared, "--tl-source-offset");
  if (!suffixClasses.some((name) => live.classList.contains(name) || prepared.classList.contains(name))) {
    if (component) finishComponent(live);
    return;
  }
  const cell = live.classList.contains("dsl-suffix-cell") || prepared.classList.contains("dsl-suffix-cell");
  for (const name of suffixClasses) live.classList.toggle(name, prepared.classList.contains(name));
  for (const name of [...live.style])
    if (name.startsWith("--dsl-suffix-") && !prepared.style.getPropertyValue(name))
      live.style.removeProperty(name);
  for (const name of prepared.style) if (name.startsWith("--dsl-suffix-")) syncStyle(live, prepared, name);
  if (cell) syncStyle(live, prepared, "grid-row");
  if (component) finishComponent(live);
}

/** Reused rows keep selection, focus, hover and source popovers. Only the
 * renderer-owned suffix traits are synchronized from the prepared tree.
 * Protected native structures retain a logical key on every styled element. */
export function syncNativeStructurePresentation(
  live: HTMLElement,
  prepared: HTMLElement,
  atomic: boolean,
  withinStructure = Boolean(live.closest(nativeStructureLayoutSelector)),
): void {
  // The native window cursor already knows the inherited presentation scope.
  // Other callers keep the ordinary ancestor lookup without a retained table.
  if (!withinStructure) return;
  syncElement(live, prepared);
  if (!atomic) return;
  const selector =
    ".dsl-suffix-row[data-logical-node],.dsl-suffix-cell[data-logical-node],.dsl-suffix-contents[data-logical-node]";
  const elements = new Map(
    [...live.querySelectorAll<HTMLElement>(selector)].map((node) => [node.dataset.logicalNode!, node]),
  );
  for (const node of prepared.querySelectorAll<HTMLElement>(selector)) {
    const target = elements.get(node.dataset.logicalNode!);
    if (target && target.localName === node.localName) syncElement(target, node);
  }
  if (prepared.closest('.timeline[data-native-structure="timeline"]')) {
    const selector = ".tl-grid,.tl-operation,.tl-text,.tl-result,.tl-note,.tl-sources";
    const targets = [...live.querySelectorAll<HTMLElement>(selector)];
    let index = 0;
    for (const node of prepared.querySelectorAll<HTMLElement>(selector)) {
      const target = targets[index++];
      if (target && target.localName === node.localName) syncElement(target, node);
    }
  }
  if (prepared.closest('.matrix[data-native-structure="matrix"]')) {
    const selector = ".mx-line,.mx-rowhead,.mx-colhead,.xt-code,.mx-heading-label,.xt-ret,.xt-note";
    const targets = [...live.querySelectorAll<HTMLElement>(selector)];
    let index = 0;
    for (const node of prepared.querySelectorAll<HTMLElement>(selector)) {
      const target = targets[index++];
      if (target && target.localName === node.localName) syncElement(target, node);
    }
  }
  if (prepared.closest('.filetree[data-native-structure="filetree"]')) {
    const selector =
      ".xt-row,.xt-tree-primary,.xt-main,.xt-type,.xt-tree-structural,.xt-rpc,.xt-result,.xt-tree-comment";
    const targets = [...live.querySelectorAll<HTMLElement>(selector)];
    let index = 0;
    for (const node of prepared.querySelectorAll<HTMLElement>(selector)) {
      const target = targets[index++];
      if (target && target.localName === node.localName) syncElement(target, node);
    }
  }
  // A bounded complete byte group may use the ordinary closed native recipe.
  // Its fields keep their authored owner IDs and data-bl-key, without giving
  // every syntax span a separately addressed descriptor. These semantic rows
  // identify only the renderer-owned text cells; popovers and focus stay live.
  const byteTableTarget = (table: HTMLElement) => {
    const field = table.querySelector<HTMLElement>(".bl-row[data-bl-key]")!;
    return live
      .querySelector<HTMLElement>(`[data-bl-key="${CSS.escape(field.dataset.blKey!)}"]`)
      ?.closest<HTMLElement>(".bl-table");
  };
  for (const row of prepared.querySelectorAll<HTMLElement>(
    ".bl-field-description:not([data-logical-node])",
  )) {
    const field = row.closest<HTMLElement>("[data-bl-key]"),
      target = field
        ? live.querySelector<HTMLElement>(
            `[data-bl-key="${CSS.escape(field.dataset.blKey!)}"] > .bl-field-description`,
          )
        : byteTableTarget(row.closest<HTMLElement>(".bl-table")!)?.querySelector<HTMLElement>(
            ".bl-column-head > .bl-field-description",
          );
    if (target) syncElement(target, row);
  }
}
