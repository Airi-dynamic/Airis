import { SHORTCUTS, NATIVE_FIND, matches } from "../../reader/shortcuts";
import { consumePageShortcut } from "../../util";
let page: (() => void) | undefined,
  global: { open: () => void; rightOpen: () => boolean } | undefined,
  installed = false;
let pointer: { x: number; y: number } | null = null;
/** Native Find follows the region under the pointer, including an unfocused
 * editor; focus is a fallback for readers navigating entirely by keyboard. */
const route = (event: KeyboardEvent) => {
  if (event.isComposing || event.defaultPrevented) return;
  const dedicated = matches(SHORTCUTS.globalSearch, event),
    find = matches(SHORTCUTS.pageSearch, event) || NATIVE_FIND.some((def) => matches(def, event));
  if (!dedicated && !find) return;
  const target = pointer
    ? document.elementFromPoint(pointer.x, pointer.y)
    : event.target instanceof Element
      ? event.target
      : null;
  if (
    global &&
    (dedicated ||
      (target?.closest("#pane-right,.reader-right-overlay") && !target.closest("[data-page-search]")))
  ) {
    consumePageShortcut(event);
    global.open();
    return;
  }
  if (target?.closest("#pane-left")) {
    const launcher = document.querySelector<HTMLButtonElement>('.pane-search-toggle[data-pane="left"]');
    const input = document.querySelector<HTMLInputElement>('input[data-pane-input="left"]');
    if (launcher && input) {
      consumePageShortcut(event);
      if (launcher.getAttribute("aria-expanded") !== "true") launcher.click();
      input.focus({ preventScroll: true });
      input.select();
      return;
    }
  }
  // The source toolbar and global rail belong to this same reading region.
  // In particular GoTo returns keyboard focus to the editor while the pointer
  // stays over its toolbar; that must not redirect the next Find to the page
  // underneath the source workspace.
  const editor =
    target?.closest<HTMLElement>(".monaco-editor") ??
    target?.closest(".airi-source-reader")?.querySelector<HTMLElement>(".airi-source-editor .monaco-editor");
  if (editor) {
    consumePageShortcut(event);
    editor.dispatchEvent(new CustomEvent("airi:code-find", { bubbles: true }));
    return;
  }
  if (page) {
    consumePageShortcut(event);
    page();
  }
};
function install() {
  if (!installed) {
    installed = true;
    document.addEventListener(
      "pointermove",
      (event) => {
        pointer = { x: event.clientX, y: event.clientY };
      },
      { passive: true },
    );
    document.addEventListener("keydown", route, { capture: true });
  }
}
export function registerPageSearch(open: () => void) {
  page = open;
  install();
}
export function registerGlobalSearch(controller: { open: () => void; rightOpen: () => boolean }) {
  global = controller;
  install();
}
