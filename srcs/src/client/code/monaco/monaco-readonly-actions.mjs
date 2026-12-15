import { codeCommands, codeNavigationShortcuts } from "../code-commands.mjs";
import { installReadonlyRails } from "../readonly-editor.mjs";
import { KeyCode, KeyMod } from "monaco-editor/editor/editor.api.js";
import { KeybindingsRegistry } from "monaco-editor/platform/keybinding/common/keybindingsRegistry.js";
import { chooseNativeBuildTarget } from "./monaco-native-build-picker.mjs";
import { EditorAction, registerEditorAction } from "monaco-editor/editor/browser/editorExtensions.js";
import { MenuId, MenuRegistry } from "monaco-editor/platform/actions/common/actions.js";
import { CommandsRegistry } from "monaco-editor/platform/commands/common/commands.js";
import { ContextKeyExpr, IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { Action } from "monaco-editor/base/common/actions.js";
import { codeMenuLeft, createCodeMenuReasons, installCodeMenuStyle } from "../code-menu-reasons.mjs";
import { bindEditorOverlayOwner } from "./editor-overlay-owner.mjs";

const actions = codeCommands.map(({ id, chinese }) => [id, chinese]);
const shortcuts = Object.fromEntries(
  Object.entries(codeNavigationShortcuts).map(([id, modifiers]) => [
    id,
    [modifiers.reduce((binding, modifier) => binding | KeyMod[modifier], KeyCode.F12)],
  ]),
);
const staticReaderContext = "airi_static_reader";
const nativeNavigationCommands = new Set([
  "editor.action.clipboardCopyAction",
  "editor.action.revealDefinition",
  "editor.action.revealDeclaration",
  "editor.action.goToTypeDefinition",
  "editor.action.goToImplementation",
  "editor.action.goToReferences",
]);
const bilingualLabels = new Map([
  ...codeCommands.map(({ chinese, english }) => [chinese, [chinese, english]]),
  ["转到定义", ["转到定义", "Go to Definition"]],
  ["速览定义", ["速览定义", "Peek Definition"]],
  ["速览声明", ["速览声明", "Peek Declaration"]],
  ["速览类型定义", ["速览类型定义", "Peek Type Definition"]],
  ["速览实现", ["速览实现", "Peek Implementations"]],
  ["查找所有引用", ["查找所有引用", "Go to References"]],
  ["查看对应历史源码", ["查看对应历史源码", "Open Historical Source"]],
  ["选择历史构建目标", ["选择历史构建目标", "Select Build Target"]],
  ["Copy", ["复制", "Copy"]],
  ["复制纯代码", ["复制纯代码", "Copy Source"]],
  ["Copy As", ["复制为", "Copy As"]],
  ["Cut", ["剪切", "Cut"]],
  ["Paste", ["粘贴", "Paste"]],
  ["Command Palette", ["命令面板", "Command Palette"]],
]);
const suppressedNativeItems = new WeakSet();
function suppressDuplicateNativeNavigation() {
  for (const item of MenuRegistry.getMenuItems(MenuId.EditorContext)) {
    if (
      suppressedNativeItems.has(item) ||
      (!nativeNavigationCommands.has(item.command?.id) && item.submenu !== MenuId.EditorContextPeek)
    )
      continue;
    // Keep Monaco's native providers and keyboard commands. Only their duplicate context-menu
    // rows are hidden for a bound static reader; other Monaco editors retain the stock menu.
    item.when = ContextKeyExpr.and(item.when, ContextKeyExpr.not(staticReaderContext));
    suppressedNativeItems.add(item);
  }
}
function decorateContextMenu(editor) {
  const view = editor
    .getContribution("editor.contrib.contextmenu")
    ?._contextViewService?.getContextViewElement?.();
  if (!view) return;
  installReadonlyRails(view.getRootNode());
  installCodeMenuStyle(view.getRootNode());
  // Monaco owns a shadow-root menu. Document styles cannot reach its corners.
  for (const node of [
    view,
    ...view.querySelectorAll(".monaco-menu,.monaco-action-bar,.monaco-scrollable-element"),
  ]) {
    node.style.borderRadius = "0";
  }
  const menu = view.querySelector(".monaco-menu");
  if (!menu) return;
  menu.classList.add("airi-code-menu-chrome");
  for (const row of menu.querySelectorAll('.action-menu-item:not([role="presentation"])')) {
    row.classList.add("airi-code-menu-row");
  }
  const { left: x, top: y, height } = menu.getBoundingClientRect();
  const left = codeMenuLeft(menu, x);
  const offsetX = Number.parseFloat(view.style.left);
  if (Number.isFinite(offsetX) && Math.abs(left - x) >= 0.5) view.style.left = offsetX + left - x + "px";
  // Monaco positions the ContextView before the enlarged rows are applied.
  const viewportHeight = menu.ownerDocument.defaultView.innerHeight;
  const top = Math.max(8, Math.min(y, viewportHeight - height - 8));
  const offsetY = Number.parseFloat(view.style.top);
  if (Number.isFinite(offsetY) && Math.abs(top - y) >= 0.5) view.style.top = offsetY + top - y + "px";
  for (const label of view.querySelectorAll(".action-label")) {
    if (label.dataset.airiBilingual === "true") continue;
    const raw = label.textContent.trim();
    const translated = bilingualLabels.get(raw);
    if (!translated) continue;
    const [chinese, english] = translated;
    const primary = document.createElement("span");
    primary.className = "airi-menu-label-primary";
    primary.textContent = chinese;
    const original = document.createElement("span");
    original.className = "airi-menu-label-original";
    original.lang = "en";
    original.textContent = english;
    label.replaceChildren(primary, original);
    label.classList.add("airi-code-menu-label");
    label.dataset.airiBilingual = "true";
    label.setAttribute("aria-label", `${chinese}，${english}`);
  }
}
function observeContextMenu(editor, registrations) {
  const view = editor
    .getContribution("editor.contrib.contextmenu")
    ?._contextViewService?.getContextViewElement?.();
  const targetWindow = editor.getDomNode()?.ownerDocument?.defaultView;
  if (!view || !targetWindow?.MutationObserver) return;
  const observer = new targetWindow.MutationObserver(() => decorateContextMenu(editor));
  observer.observe(view, { childList: true, subtree: true });
  registrations.push({ dispose: () => observer.disconnect() });
}
function scheduleContextMenuDecoration(editor) {
  const targetWindow = editor.getDomNode()?.ownerDocument?.defaultView;
  if (!targetWindow) return;
  // Monaco renders the context view synchronously. Decorate in the same task, before the
  // browser paints it; the observer above covers rows appended in a later microtask. The former
  // 0/32/120ms timers visibly relaid out the first menu after it had appeared.
  decorateContextMenu(editor);
}
function bindMenuAvailability(editor, callbacks, registrations) {
  const controller = editor.getContribution("editor.contrib.contextmenu");
  const show = controller?._doShowContextMenu;
  if (!callbacks.bound || !show) return;
  let opened;
  let detachMenu;
  const clear = () => {
    detachMenu?.();
    detachMenu = undefined;
    opened?.reasons.dispose();
    for (const action of opened?.actions.values() ?? []) action.dispose();
    opened = undefined;
  };
  registrations.push(controller._contextMenuService.onDidHideContextMenu(clear));
  controller._doShowContextMenu = function (actions, anchor) {
    const prefix = `${editor.getId()}:airi.`;
    const commands = new Map();
    const event = anchor?.browserEvent;
    const position =
      (event && editor.getTargetAtClientPoint(event.clientX, event.clientY)?.position) ??
      editor.getPosition();
    const model = editor.getModel();
    const projected = actions.map((action) => {
      const id = action.id.startsWith(prefix) && action.id.slice(prefix.length);
      if (!id || id === "platform" || !callbacks[id]) return action;
      const item = new Action(action.id, action.label, action.class, false, () => callbacks[id](position));
      item.checked = action.checked;
      commands.set(id, item);
      return item;
    });
    show.call(this, projected, anchor);
    const owner = controller._contextViewService.getContextViewElement();
    const menu = owner?.querySelector(".monaco-menu");
    if (menu) {
      const root = owner.getRootNode();
      detachMenu = bindEditorOverlayOwner(editor, root instanceof ShadowRoot ? root.host : owner);
    }
    if (!commands.size) return;
    decorateContextMenu(editor);
    if (!menu) {
      for (const action of commands.values()) action.dispose();
      return;
    }
    const state = (opened = { actions: commands, reasons: createCodeMenuReasons(menu, owner) });
    const buttons = new Map(
      Array.from(menu.querySelectorAll(".action-menu-item"), (button) => [
        button.querySelector(".airi-menu-label-primary")?.textContent,
        button,
      ]),
    );
    state.reasons.update(
      codeCommands.flatMap(({ id, chinese }) => {
        const button = buttons.get(chinese);
        return button && commands.has(id) ? [{ button, pending: true }] : [];
      }),
    );
    const publish = (entries) => {
      if (opened !== state || editor.getModel() !== model) return;
      state.reasons.update(
        entries.flatMap(({ id, chinese, reason, pending }) => {
          const action = commands.get(id);
          if (!action) return [];
          action.enabled = !reason && !pending;
          const button = buttons.get(chinese);
          return button ? [{ button, reason, pending }] : [];
        }),
      );
    };
    void callbacks
      .prepareMenu(position, publish)
      .then(publish, () =>
        publish(
          codeCommands.map((entry) => ({ ...entry, reason: "无法读取此位置的静态源码索引。", failed: true })),
        ),
      );
  };
  registrations.push({
    dispose() {
      clear();
      controller._doShowContextMenu = show;
    },
  });
}
// Review/diff editors deliberately have no static language binding, but the public editor contract
// exposes the semantic actions as present and unsupported. Bound editors replace these placeholders
// with exact-instance actions below; placeholders have no menu entry and can never execute work.
for (const [action, label] of actions) {
  registerEditorAction(
    class extends EditorAction {
      constructor() {
        super({
          id: `airi.${action}`,
          label,
          precondition: ContextKeyExpr.has(`airi_${action}`),
        });
      }
      run() {
        return undefined;
      }
    },
  );
}
function keepShadowMenuClicksInside(editor, registrations) {
  const editorNode = editor.getDomNode?.();
  const targetWindow = editorNode?.ownerDocument?.defaultView;
  if (!targetWindow) return;
  // Context views already live in the fixed overflow portal. Raising the
  // article also raises every scrolled paragraph above the fixed topbar.
  // Keep the Shadow DOM click bridge, without changing the reading layers.
  const insideMenu = (event) => {
    const path = event.composedPath();
    return path.some(
      (node) =>
        node instanceof targetWindow.Element &&
        (node.classList.contains("context-view") || node.classList.contains("monaco-menu")),
    );
  };
  const ownedShadowHost = (event) => {
    const host = event
      .composedPath()
      .find((node) => node instanceof targetWindow.Element && node.classList.contains("shadow-root-host"));
    const controller = editor.getContribution("editor.contrib.contextmenu");
    const owner = editor.getOverflowWidgetsDomNode?.() ?? editorNode;
    return host && owner.contains(host) && controller?._contextMenuIsBeingShownCount > 0 ? host : null;
  };
  const preserve = (event) => {
    if (insideMenu(event) && ownedShadowHost(event)) event.preventDefault();
  };
  const bridgeShadowMouseUp = (event) => {
    if (event.button !== 0 || insideMenu(event)) return;
    const host = ownedShadowHost(event);
    const inner = host?.shadowRoot?.elementFromPoint(event.clientX, event.clientY);
    const item = inner?.closest?.(".action-menu-item");
    if (!item) return;
    item.dispatchEvent(
      new targetWindow.MouseEvent("mouseup", {
        bubbles: true,
        cancelable: true,
        view: targetWindow,
        button: 0,
        buttons: 0,
        clientX: event.clientX,
        clientY: event.clientY,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      }),
    );
  };
  // Monaco's window listener checks parentElement to decide whether a mousedown is outside its
  // context view. Across a Shadow boundary the event target is retargeted to the editor host, so
  // that walk closes the menu before its delayed mouseup action can run. Register on window before
  // a menu is shown; Monaco's later listener sees defaultPrevented and keeps the menu alive. Some
  // stacked layouts also retarget mouseup to the host, so bridge only that missed release back to
  // the item under the same point; a release whose composed path already contains the menu is left
  // untouched and cannot run twice.
  targetWindow.addEventListener("mousedown", preserve, true);
  targetWindow.addEventListener("mouseup", bridgeShadowMouseUp, true);
  registrations.push({
    dispose() {
      targetWindow.removeEventListener("mousedown", preserve, true);
      targetWindow.removeEventListener("mouseup", bridgeShadowMouseUp, true);
    },
  });
}
export function bindReadonlyActions(editor, callbacks) {
  const keys = {},
    checkedKeys = {};
  const registrations = [];
  suppressDuplicateNativeNavigation();
  keepShadowMenuClicksInside(editor, registrations);
  observeContextMenu(editor, registrations);
  bindMenuAvailability(editor, callbacks, registrations);
  const contextKeyService = editor.invokeWithinContext((accessor) => accessor.get(IContextKeyService));
  const supportsStandaloneActions =
    typeof editor.createContextKey === "function" && typeof editor.addAction === "function";
  const readerKey = supportsStandaloneActions
    ? editor.createContextKey(staticReaderContext, true)
    : contextKeyService.createKey(staticReaderContext, true);
  registrations.push({ dispose: () => readerKey.reset() });
  registrations.push(editor.onContextMenu(() => scheduleContextMenuDecoration(editor)));
  // Menu focus belongs to the ContextView, not necessarily its originating
  // editor. Resolve Copy to this exact instance before invoking Monaco's real
  // clipboard command (including empty-selection/rich-text/native fallback).
  // Do not copy model bytes ourselves or alter Ctrl/Cmd+C browser behavior.
  if (CommandsRegistry.getCommand("editor.action.clipboardCopyAction")) {
    const runCopy = () => {
      editor.focus();
      return editor.trigger("airi-context-copy", "editor.action.clipboardCopyAction", {});
    };
    if (supportsStandaloneActions)
      registrations.push(
        editor.addAction({
          id: "airi.copy",
          label: "Copy",
          contextMenuGroupId: "9_cutcopypaste",
          contextMenuOrder: 2,
          run: runCopy,
        }),
      );
    else {
      const commandId = `${editor.getId()}:airi.copy`;
      registrations.push(
        CommandsRegistry.registerCommand(commandId, runCopy),
        MenuRegistry.appendMenuItem(MenuId.EditorContext, {
          command: { id: commandId, title: "Copy" },
          when: ContextKeyExpr.and(
            ContextKeyExpr.equals("editorId", editor.getId()),
            ContextKeyExpr.has(staticReaderContext),
          ),
          group: "9_cutcopypaste",
          order: 2,
        }),
      );
    }
  }
  for (const [index, [action, label]] of actions.entries()) {
    const key = `airi_${action}`;
    keys[action] = supportsStandaloneActions
      ? editor.createContextKey(key, false)
      : contextKeyService.createKey(key, false);
    const checked = ["inlayHints", "diagnosticMarkers"].includes(action);
    if (checked)
      checkedKeys[action] = supportsStandaloneActions
        ? editor.createContextKey(key + "_checked", false)
        : contextKeyService.createKey(key + "_checked", false);
    const editorScope = ContextKeyExpr.equals("editorId", editor.getId());
    const when = ContextKeyExpr.and(editorScope, ContextKeyExpr.has(key));
    const menuWhen = callbacks.bound && action !== "platform" ? editorScope : when;
    const commandId = `${editor.getId()}:airi.${action}`;
    if (supportsStandaloneActions) {
      // Global editor commands resolve their target from Monaco's focused/active editor. A context
      // menu owns focus while its item runs, so bind the command closure to this exact editor.
      registrations.push(
        editor.addAction({
          id: `airi.${action}`,
          label,
          precondition: key,
          keybindings: shortcuts[action],
          run() {
            return callbacks[action]?.();
          },
        }),
      );
    } else {
      // Peek previews use internal CodeEditorWidget instances.
      for (const primary of shortcuts[action] ?? [])
        registrations.push(
          KeybindingsRegistry.registerKeybindingRule({ id: commandId, primary, weight: 200, when }),
        );
      registrations.push(
        CommandsRegistry.registerCommand(commandId, () => Promise.resolve(callbacks[action]?.())),
      );
    }
    registrations.push(
      MenuRegistry.appendMenuItem(MenuId.EditorContext, {
        command: {
          id: commandId,
          title: label,
          ...(checked ? { toggled: ContextKeyExpr.has(key + "_checked") } : {}),
        },
        when: menuWhen,
        group: "navigation",
        order: index,
      }),
    );
  }
  return {
    keys,
    checkedKeys,
    decorateMenu() {
      scheduleContextMenuDecoration(editor);
    },
    dispose() {
      for (const registration of registrations) registration.dispose();
      for (const key of [...Object.values(keys), ...Object.values(checkedKeys)]) key.reset();
    },
  };
}
export async function chooseBuildTarget(variants, editor) {
  return chooseNativeBuildTarget(variants, editor);
}
