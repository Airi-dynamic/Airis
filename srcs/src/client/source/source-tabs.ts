import { notifyReaderLayout, readerGeometry } from "../reading/layout/reader-geometry";
import { activateReadingSurface, activeReadingSurface } from "../reader/reader-surface";
import { setPresent } from "../reader/presence";
import { SHORTCUTS, matches } from "../reader/shortcuts";
import { consumePageShortcut } from "../util";
import { cancelReaderNavigation } from "../reading/windows/section-folds";
import { PUBLIC_CONFIG } from "../../shared/public-config";
export type SourcePosition = { binding: unknown; viewState: unknown; file: string };
export type SourceBookmark = SourcePosition & { line: number };
type Tab = { key: string; binding: any; originLine?: number; viewState?: unknown; used: number };
const keyOf = (binding: any) =>
  JSON.stringify([binding.index.hash, binding.variant ?? null, binding.location.file]);

// An iframe can fire load for the browser's offline page or for a portal
// whose script never started. Only the initial same-origin HTTP boot belongs
// to the reader. Once the shell accepts input, its session is never reloaded.
function terminalStartup(shell: HTMLElement, frame: HTMLIFrameElement, url: URL) {
  const notice = document.createElement("div");
  notice.className = "reader-notice";
  notice.hidden = true;
  const message = document.createElement("span");
  message.setAttribute("role", "status");
  const retry = document.createElement("button");
  retry.className = "reader-notice-action";
  retry.type = "button";
  retry.textContent = "重试终端";
  notice.append(message, retry);
  const focus = () => {
    if (!notice.hidden) return retry.focus({ preventScroll: true });
    frame.focus({ preventScroll: true });
    if (frame.contentWindow && frame.src)
      frame.contentWindow.postMessage("airi:terminal-resume", url.protocol === "file:" ? "*" : url.origin);
  };
  let timer: number | undefined;
  const failed = () => {
    clearTimeout(timer);
    const wasFocused = document.activeElement === frame;
    frame.hidden = true;
    message.textContent = navigator.onLine ? "终端未能启动。" : "网络已断开，恢复连接后将重试终端。";
    retry.removeAttribute("aria-disabled");
    notice.hidden = false;
    if (wasFocused && !shell.hidden) focus();
  };
  // WebKit can leave the initial about:blank document in place without
  // dispatching either load or error. A real navigation may still finish.
  const pending = () => {
    if (frame.contentDocument?.URL === "about:blank") failed();
  };
  const waitForNavigation = () => {
    if (!navigator.onLine) failed();
    else timer = window.setTimeout(pending, PUBLIC_CONFIG.reader.search.requestTimeoutMs);
  };
  const reconnect = () => {
    if (notice.hidden || retry.hasAttribute("aria-disabled")) return;
    retry.setAttribute("aria-disabled", "true");
    message.textContent = "正在重新打开终端…";
    frame.src = url.href;
    waitForNavigation();
  };
  const dispose = () => {
    clearTimeout(timer);
    removeEventListener("offline", pending);
    frame.removeEventListener("load", loaded);
  };
  const loaded = () => {
    if (!shell.isConnected) return;
    const doc = frame.contentDocument;
    const portal = doc?.documentElement.dataset.pageKind === "portal";
    const started = portal && doc?.querySelector<HTMLInputElement>("#terminal-input")?.disabled === false;
    // Leave login redirects and other independently served pages alone.
    if (started || (!portal && navigator.onLine && doc?.URL !== "about:blank")) {
      dispose();
      frame.hidden = false;
      const restore = notice.contains(document.activeElement);
      notice.hidden = true;
      notice.remove();
      if (restore && !shell.hidden) focus();
      return;
    }
    failed();
  };
  if (url.origin === location.origin && /^https?:$/u.test(url.protocol)) {
    retry.onclick = reconnect;
    shell.append(notice);
    frame.addEventListener("load", loaded);
    addEventListener("offline", pending);
    waitForNavigation();
  }
  return { focus, reconnect, dispose };
}

/** Lightweight tab chrome is available before Monaco, including history restoration. */
export function initSourceTabs() {
  if ((window as any).__airiSourceWorkspace) return (window as any).__airiSourceWorkspace;
  let tabs: Tab[] = [],
    active = "document",
    sequence = 0;
  let requested: string | undefined;
  /* CLI 终端是工作区里的另一种标签：门户整页装进同源 iframe，与源码标签共用
     同一条标签栏和同一块工作区几何。iframe 只在关闭标签时丢弃，切走只是隐藏，
     终端里的输出、历史与正在跑的实验都留着。 */
  const TERMINAL = "terminal";
  let terminalOpen = false;
  let dirtyBuffer = false;
  let bufferNotice: HTMLElement | undefined;
  let terminalReturn: string | undefined;
  let terminal:
    ({ shell: HTMLElement; frame: HTMLIFrameElement } & ReturnType<typeof terminalStartup>) | null = null;
  addEventListener("online", () => terminal?.reconnect());
  const cli = document.querySelector<HTMLAnchorElement>("a#btn-cli");
  const portalHref = () => cli?.href || null;
  const bar = document.createElement("div");
  bar.className = "reader-workspace-tabs";
  bar.hidden = true;
  bar.setAttribute("role", "tablist");
  bar.setAttribute("aria-label", "阅读工作区");
  bar.dataset.readerSurface = "source";
  document.body.append(bar);
  function layout() {
    const root = document.documentElement;
    if (bar.hidden) {
      // 标签栏收起后正文栏恢复原来的顶端，不能留下空白条。
      if (root.style.getPropertyValue("--workspace-tabs-h")) root.style.removeProperty("--workspace-tabs-h");
      return;
    }
    // 正文栏按这条高度下移；源码与终端已通过 readerGeometry 的 top 避开标签栏。
    const measured = `${bar.getBoundingClientRect().height}px`;
    if (root.style.getPropertyValue("--workspace-tabs-h") !== measured)
      root.style.setProperty("--workspace-tabs-h", measured);
    const rect = document.getElementById("content-wrap")?.getBoundingClientRect();
    const topbar = document.getElementById("topbar");
    const top = topbar && !topbar.classList.contains("hidden") ? topbar.getBoundingClientRect().bottom : 0;
    bar.style.left = `${Math.max(0, rect?.left ?? 0)}px`;
    bar.style.top = `${top}px`;
    if (terminal && !terminal.shell.hidden) {
      const geometry = readerGeometry();
      terminal.shell.style.inset = `${geometry.top}px 6px 0 ${geometry.workspace.left}px`;
    }
  }
  function ensureTerminal(href: string) {
    if (terminal) return terminal;
    const shell = document.createElement("section");
    shell.id = "reader-terminal";
    cli?.setAttribute("aria-controls", shell.id);
    shell.className = "reader-terminal-shell";
    shell.hidden = true;
    shell.dataset.readerSurface = TERMINAL;
    shell.setAttribute("aria-label", "CLI 终端");
    const frame = document.createElement("iframe");
    frame.title = "CLI 终端";
    const url = new URL(href);
    url.searchParams.set("reader-terminal", "1");
    const startup = terminalStartup(shell, frame, url);
    frame.src = url.href;
    shell.append(frame);
    document.body.append(shell);
    return (terminal = { shell, frame, ...startup });
  }
  function showTerminal() {
    const href = portalHref();
    if (!href) return;
    if (active === TERMINAL) return;
    dispatchEvent(new Event("airi:source-request-cancel"));
    cancelReaderNavigation();
    if (api.captureView) api.saveView(api.captureView());
    // 从正文离开时先记下阅读位置：工作区快照在源码类主表面下读的是这份存档。
    if (active === "document") (window as any).__airiWorkspace?.save();
    terminalReturn = active;
    requested = undefined;
    active = TERMINAL;
    terminalOpen = true;
    bufferNotice?.remove();
    ensureTerminal(href);
    render();
    activateReadingSurface(TERMINAL);
    dispatchEvent(new Event("airi:workspace-changed"));
    terminal?.focus();
  }
  function closeTerminal() {
    const wasActive = (requested ?? active) === TERMINAL;
    terminalOpen = false;
    const inner = terminal?.frame.contentDocument;
    // Removing an iframe bypasses the embedded editor's beforeunload.
    // Close the visible tab, but keep an unsaved session for this page only.
    if (
      terminal &&
      (inner ? !inner.dispatchEvent(new Event("airi:terminal-release", { cancelable: true })) : dirtyBuffer)
    ) {
      const notice = document.createElement("div");
      notice.className = "reader-notice reader-notice--toast reader-notice--selection";
      notice.setAttribute("role", "status");
      notice.textContent = "未保存的 INFO 修改仅保留在本页。打开终端可继续编辑。若已挂起，请输入 info-md。";
      bufferNotice?.remove();
      document.body.append(notice);
      bufferNotice = notice;
      setTimeout(() => notice.remove(), 4000);
    } else {
      terminal?.dispose();
      terminal?.shell.remove();
      cli?.removeAttribute("aria-controls");
      terminal = null;
      dirtyBuffer = false;
    }
    if (wasActive) {
      const back = tabs.find((tab) => tab.key === terminalReturn);
      if (back) request(back);
      else {
        showDocument();
        cli?.focus({ preventScroll: true });
      }
    } else render();
    dispatchEvent(new Event("airi:workspace-changed"));
  }
  addEventListener("message", (event) => {
    if (
      !terminal ||
      event.source !== terminal.frame.contentWindow ||
      event.origin !== (terminal.frame.src.startsWith("file:") ? "null" : new URL(terminal.frame.src).origin)
    )
      return;
    if (event.data === "airi:terminal-exit") closeTerminal();
    else if (event.data?.event === "airi:terminal-buffer" && typeof event.data.dirty === "boolean")
      dirtyBuffer = event.data.dirty;
  });

  /** The document tab preserves a background terminal; CLI closes an active one. */
  function toggleTerminal() {
    if ((requested ?? active) === TERMINAL) closeTerminal();
    else showTerminal();
  }
  function reveal(control: HTMLElement) {
    const outer = bar.getBoundingClientRect(),
      inner = control.getBoundingClientRect();
    bar.scrollLeft +=
      inner.left < outer.left ? inner.left - outer.left : Math.max(0, inner.right - outer.right);
  }
  function showDocument() {
    dispatchEvent(new Event("airi:source-request-cancel"));
    if (api.captureView) api.saveView(api.captureView());
    const changed = active !== "document" || requested !== undefined;
    requested = undefined;
    active = "document";
    if (changed) render();
    activateReadingSurface("document");
  }
  function request(tab: Tab, restore = false, workspaceFocus: "editor" | "tab" = "editor") {
    // Selection belongs to this request while the source reader prepares its
    // history. The displayed tab still owns captureView until select commits.
    requested = tab.key;
    // Reuse the already mounted editor when the terminal covered it. If there
    // is no editor, keep the document in front until the request commits.
    if (activeReadingSurface() === TERMINAL)
      activateReadingSurface(document.querySelector(".airi-source-reader") ? "source" : "document");
    render();
    dispatchEvent(
      new CustomEvent("airi:open-source", {
        detail: {
          binding: tab.binding,
          originLine: tab.originLine,
          workspaceViewState: tab.viewState,
          restore,
          workspaceFocus,
        },
      }),
    );
  }
  function close(key: string) {
    const wasActive = (requested ?? active) === key,
      focused = bar.contains(document.activeElement);
    tabs = tabs.filter((tab) => tab.key !== key);
    const next = wasActive ? [...tabs].sort((a, b) => b.used - a.used)[0] : undefined;
    if (wasActive) {
      if (next) request(next, false, focused ? "tab" : "editor");
      else showDocument();
    } else render();
    dispatchEvent(new Event("airi:workspace-changed"));
  }
  function render() {
    const selected = requested ?? active;
    const focused =
      document.activeElement instanceof HTMLElement && bar.contains(document.activeElement)
        ? {
            key: document.activeElement.closest<HTMLElement>("[data-tab-key]")?.dataset.tabKey,
            close: document.activeElement.classList.contains("reader-tab-close"),
          }
        : null;
    const wasHidden = bar.hidden;
    bar.hidden = !tabs.length && !terminalOpen;
    if (terminal) {
      setPresent(terminal.shell, selected === TERMINAL, { from: "none" });
      // 隐藏的 iframe 留着焦点会让之后的按键全部落空。
      if (selected !== TERMINAL && document.activeElement === terminal.frame) terminal.frame.blur();
    }
    cli?.setAttribute("aria-expanded", String(selected === TERMINAL));
    const rows = [
      { key: "document", title: "文档", full: document.title },
      ...(terminalOpen ? [{ key: TERMINAL, title: "终端", full: "CLI 终端" }] : []),
      ...tabs.map((tab) => {
        const file = tab.binding.location.file as string;
        const same = tabs.filter(
          (other) => other.binding.location.file.split("/").at(-1) === file.split("/").at(-1),
        );
        const parts = file.split("/");
        let count = 1;
        while (
          count < parts.length &&
          same.some(
            (other) =>
              other !== tab &&
              other.binding.location.file !== file &&
              other.binding.location.file.split("/").slice(-count).join("/") ===
                parts.slice(-count).join("/"),
          )
        )
          count++;
        let title = parts.slice(-count).join("/");
        if (same.some((other) => other !== tab && other.binding.location.file === file))
          title += ` · ${tab.binding.variant ?? "索引 " + tab.binding.index.hash.slice(0, 8)}`;
        return { key: tab.key, title, full: `${file} · 索引 ${tab.binding.index.hash.slice(0, 8)}` };
      }),
    ];
    bar.replaceChildren(
      ...rows.map((row) => {
        const group = document.createElement("div");
        group.className = "reader-workspace-tab";
        group.dataset.tabKey = row.key;
        group.dataset.active = String(selected === row.key);
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(selected === row.key));
        button.tabIndex = selected === row.key ? 0 : -1;
        button.textContent = row.title;
        button.title = row.full;
        button.addEventListener("click", () =>
          row.key === "document"
            ? showDocument()
            : row.key === TERMINAL
              ? showTerminal()
              : request(tabs.find((tab) => tab.key === row.key)!),
        );
        group.append(button);
        if (row.key !== "document") {
          const dismiss = document.createElement("button");
          dismiss.type = "button";
          dismiss.textContent = "×";
          dismiss.className = "reader-tab-close";
          dismiss.setAttribute("aria-label", `关闭 ${row.title}`);
          dismiss.addEventListener("click", () => closeKey(row.key));
          group.append(dismiss);
          group.addEventListener("auxclick", (event) => {
            if (event.button === 1) {
              event.preventDefault();
              closeKey(row.key);
            }
          });
        }
        return group;
      }),
    );
    // Rebuilding the chrome must not strand keyboard navigation on body.
    // Keep the same control when it survives; closing it returns to the
    // selected surviving tab.
    if (focused) {
      const groups = [...bar.querySelectorAll<HTMLElement>("[data-tab-key]")];
      const same = groups.find((group) => group.dataset.tabKey === focused.key);
      const target = same ?? groups.find((group) => group.dataset.tabKey === selected) ?? groups[0];
      target
        ?.querySelector<HTMLButtonElement>(same && focused.close ? ".reader-tab-close" : '[role="tab"]')
        ?.focus({ preventScroll: true });
    }
    layout();
    const focusedControl = document.activeElement,
      visibleControl =
        focusedControl instanceof HTMLElement && bar.contains(focusedControl)
          ? focusedControl
          : bar.querySelector<HTMLElement>('[aria-selected="true"]');
    if (visibleControl) reveal(visibleControl);
    if (wasHidden !== bar.hidden) notifyReaderLayout("source-tabs");
  }
  bar.addEventListener("keydown", (event) => {
    const buttons = [...bar.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (delta || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : (index + delta + buttons.length) % buttons.length;
      buttons.forEach((button) => (button.tabIndex = -1));
      buttons[next].tabIndex = 0;
      buttons[next].focus({ preventScroll: true });
      reveal(buttons[next]);
    } else if (event.key === "Delete" && index > 0) {
      event.preventDefault();
      const key = buttons[index].closest<HTMLElement>("[data-tab-key]")?.dataset.tabKey;
      if (key) closeKey(key);
    }
  });
  const closeKey = (key: string) => (key === TERMINAL ? closeTerminal() : close(key));
  // 正文导航（目录跳转、搜索命中）会把主表面直接切回文档；终端标签要跟着让位。
  addEventListener("airi:reader-surface", (event) => {
    if ((event as CustomEvent).detail.main === "document" && (requested ?? active) === TERMINAL) {
      requested = undefined;
      active = "document";
      render();
    }
  });
  // 修饰键点击与中键仍交给浏览器，照旧可以在真正的新标签页里打开门户。
  cli?.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    toggleTerminal();
  });
  addEventListener(
    "keydown",
    (event) => {
      if (event.repeat || !matches(SHORTCUTS.openTerminal, event) || !portalHref()) return;
      consumePageShortcut(event);
      toggleTerminal();
    },
    { capture: true },
  );
  const api = {
    select(binding: any) {
      const key = keyOf(binding);
      let tab = tabs.find((tab) => tab.key === key);
      if (!tab) {
        tab = { key, binding, used: ++sequence };
        tabs.push(tab);
      }
      tab.binding = binding;
      tab.used = ++sequence;
      if (requested === key) requested = undefined;
      active = key;
      render();
      activateReadingSurface("source");
      dispatchEvent(new CustomEvent("airi:source-file", { detail: { binding } }));
      return tab;
    },
    captureView: null as null | (() => unknown),
    captureVisits: null as null | (() => unknown),
    restoredVisits: undefined as unknown,
    captureBookmark: null as null | ((target: Element) => SourceBookmark | null),
    capturePosition(): SourcePosition | null {
      const tab = tabs.find((tab) => tab.key === active);
      const viewState = api.captureView?.();
      return tab && viewState ? { binding: tab.binding, viewState, file: tab.binding.location.file } : null;
    },
    saveView(viewState: unknown) {
      const tab = tabs.find((tab) => tab.key === active);
      if (tab && viewState) tab.viewState = viewState;
    },
    showDocument,
    toggleTerminal,
    snapshot() {
      if (api.captureView) api.saveView(api.captureView());
      const selected = requested ?? active;
      return {
        tabs,
        active: selected === TERMINAL ? (terminalReturn ?? "document") : selected,
        visits: api.captureVisits ? api.captureVisits() : api.restoredVisits,
      };
    },
    restore(value: any) {
      api.restoredVisits = value?.visits;
      tabs = (Array.isArray(value?.tabs) ? value.tabs : [])
        .filter(
          (tab: Tab) =>
            tab &&
            /^[a-f0-9]{64}$/.test(tab.binding?.index?.hash ?? "") &&
            typeof tab.binding?.location?.file === "string",
        )
        .map((tab: Tab) => ({ ...tab, key: keyOf(tab.binding) }));
      sequence = Math.max(0, ...tabs.map((tab) => tab.used || 0));
      const wasTerminal = active === TERMINAL;
      requested = undefined;
      active = "document";
      render();
      const selected = tabs.find((tab) => tab.key === value?.active);
      if (selected) request(selected, true);
      // 历史条目不记录终端标签；回到没有源码标签的条目时主表面也要回到正文。
      else if (wasTerminal) activateReadingSurface("document");
    },
    geometry: () => readerGeometry(),
  };
  (window as any).__airiSourceWorkspace = api;
  addEventListener("airi:restore-source-workspace", (event) => api.restore((event as CustomEvent).detail));
  addEventListener("airi:reader-layout", layout);
  addEventListener("resize", layout);
  return api;
}
