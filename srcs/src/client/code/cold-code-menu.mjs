/** Tiny cold-start menu: does not import Monaco, grammars, or semantic data. */
import { codeCommands, codeNavigationShortcuts } from "./code-commands.mjs";
import { codeMenuLeft, createCodeMenuReasons, installCodeMenuStyle } from "./code-menu-reasons.mjs";
import { readingExperienceAction, finishReadingExperienceAction } from "../reading/reading-experience.ts";
export function coldMenuActions({ bound = false, annotations = false, variants = false } = {}) {
  const result = bound
    ? codeCommands
        .filter(({ id }) => id !== "platform" || variants)
        .map((command) => ({ ...command, pending: command.id !== "platform" }))
    : [];
  result.push(...codeCommands.filter((command) => ["find", "copyAll"].includes(command.id)));
  result.push({ id: "copy", chinese: "复制", english: "Copy" });
  if (annotations) result.push({ id: "copySource", chinese: "复制纯代码", english: "Copy Source" });
  return result;
}

/** Bound the caller's wait, not the shared download. Late completion cannot run
 * an abandoned action; another menu may still reuse a successful download. */
export function awaitColdRuntime(promise, signal, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(new DOMException("代码操作已取消", "AbortError"));
    const timer = setTimeout(() => finish(Error("代码阅读组件加载超时")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    // Observe both outcomes even after timeout/abort, avoiding orphan rejections.
    Promise.resolve(promise).then(
      (value) => finish(null, value),
      (error) => finish(error),
    );
  });
}

export function showColdCodeMenu({ document, x, y, actions, onAction, onClose = () => {} }) {
  installCodeMenuStyle(document);
  const menu = document.createElement("div"),
    controller = new AbortController();
  menu.className = "airi-cold-code-menu airi-code-menu-chrome monaco-menu-container";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "代码菜单");
  menu.tabIndex = -1;
  const status = document.createElement("div");
  const reasons = createCodeMenuReasons(menu);
  status.setAttribute("role", "status");
  status.className = "airi-code-menu-status";
  const divider = document.createElement("div");
  divider.className = "airi-code-menu-separator";
  divider.setAttribute("role", "separator");
  const mac = /Mac/u.test(document.defaultView.navigator.platform);
  const modifiers = mac
    ? { Alt: "⌥", Shift: "⇧", CtrlCmd: "⌘" }
    : { Alt: "Alt+", Shift: "Shift+", CtrlCmd: "Ctrl+" };
  let disposed = false,
    busy = false,
    observation;
  function close(reason = "dismiss") {
    if (disposed) return;
    disposed = true;
    observation?.finish("cancelled");
    controller.abort();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", keydown, true);
    reasons.dispose();
    menu.remove();
    onClose(reason);
  }
  let buttons = [];
  function layout() {
    if (!menu.isConnected) return;
    const box = menu.getBoundingClientRect(),
      win = document.defaultView;
    menu.style.left = codeMenuLeft(menu, x) + "px";
    menu.style.top = Math.max(8, Math.min(y, win.innerHeight - box.height - 8)) + "px";
  }
  function updateActions(next) {
    // Keep focus and an in-progress pointer press when outline arrives
    // after the navigation actions. Command labels and order are unchanged.
    if (
      buttons.length === next.length &&
      next.every((action, i) => buttons[i].dataset.coldAction === action.id)
    ) {
      reasons.update(
        next.map((action, i) => {
          const button = buttons[i];
          if (action.pending || action.reason) button.setAttribute("aria-disabled", "true");
          else button.removeAttribute("aria-disabled");
          return { ...action, button };
        }),
      );
      return;
    }
    const focused = buttons.find((node) => node === document.activeElement)?.dataset.coldAction;
    for (const node of buttons) node.remove();
    divider.remove();
    const reasonsByButton = [];
    buttons = next.map((action) => {
      const button = document.createElement("button"),
        label = document.createElement("span"),
        primary = document.createElement("span"),
        english = document.createElement("span");
      button.type = "button";
      button.className = "action-menu-item airi-code-menu-row";
      label.className = "action-label airi-code-menu-label";
      english.className = "airi-menu-label-original";
      english.lang = "en";
      button.dataset.coldAction = action.id;
      button.setAttribute("role", action.checked === undefined ? "menuitem" : "menuitemcheckbox");
      if (action.checked !== undefined) button.setAttribute("aria-checked", String(action.checked));
      button.setAttribute("aria-label", `${action.chinese}，${action.english}`);
      const disabled = Boolean(action.pending || action.reason);
      if (disabled) button.setAttribute("aria-disabled", "true");
      primary.textContent =
        (action.checked === undefined ? "" : action.checked ? "✓ " : "　 ") + action.chinese;
      english.textContent = action.english;
      label.append(primary, english);
      button.append(label);
      const shortcut = codeNavigationShortcuts[action.id];
      if (shortcut) {
        const binding = document.createElement("span");
        binding.className = "keybinding";
        binding.textContent = shortcut.map((key) => modifiers[key]).join("") + "F12";
        button.append(binding);
      }
      button.addEventListener("click", async () => {
        if (button.getAttribute("aria-disabled") === "true" || busy || disposed) return;
        observation = ["copy", "copyAll", "copySource"].includes(action.id)
          ? undefined
          : readingExperienceAction("cold-code-command", action.id);
        busy = true;
        status.removeAttribute("data-error");
        status.textContent = "正在执行…";
        button.setAttribute("aria-busy", "true");
        try {
          const outcome = await onAction(action.id, controller.signal);
          const completed = observation;
          observation = undefined;
          finishReadingExperienceAction(
            completed,
            controller.signal.aborted ? "cancelled" : (outcome ?? "dispatched"),
          );
          if (!disposed) close("action");
        } catch (error) {
          observation?.finish(
            controller.signal.aborted || error?.name === "AbortError" ? "cancelled" : "failed",
          );
          if (!disposed) {
            status.dataset.error = "";
            status.textContent = `操作失败：${error.message}。可再次点击重试。`;
            layout();
          }
        } finally {
          observation = undefined;
          busy = false;
          button.removeAttribute("aria-busy");
        }
      });
      if (action.id === "copy" && menu.querySelector("button"))
        menu.insertBefore(divider, status.parentElement === menu ? status : null);
      menu.insertBefore(button, status.parentElement === menu ? status : null);
      reasonsByButton.push({ ...action, button });
      return button;
    });
    if (focused) buttons.find((node) => node.dataset.coldAction === focused)?.focus({ preventScroll: true });
    layout();
    reasons.update(reasonsByButton);
  }
  updateActions(actions);
  menu.append(status);
  document.body.append(menu);
  layout();
  function isBuildTargetInteraction(path) {
    return busy && path.some((node) => node.classList?.contains("airi-native-build-picker-host"));
  }
  function outside(event) {
    const path = event.composedPath();
    if (!path.includes(menu) && !isBuildTargetInteraction(path)) close();
  }
  function keydown(event) {
    if (isBuildTargetInteraction(event.composedPath())) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End" || (current === -1 && event.key === "ArrowUp")
          ? buttons.length - 1
          : (current + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", keydown, true);
  menu.focus({ preventScroll: true });
  return {
    dispose: close,
    element: menu,
    updateActions,
    setStatus(message) {
      if (!busy && !disposed) {
        status.textContent = message;
        layout();
      }
    },
  };
}

/** Nested menu/navigation/hover leases must not unpin each other. */
export function holdCodeRecord(record, onChange = () => {}) {
  const wasPinned = Boolean(record.pinned);
  record.codeHolds = (record.codeHolds ?? 0) + 1;
  record.pinned = true;
  if (!wasPinned) onChange(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    record.codeHolds--;
    record.pinned = record.codeHolds > 0;
    if (!record.pinned) onChange(false);
  };
}
