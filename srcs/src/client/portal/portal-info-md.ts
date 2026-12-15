import { PUBLIC_CONFIG } from "../../shared/public-config";
import { DEFAULT_TERMINAL_THEME } from "../../shared/terminal/terminal-themes";
import { decodePortalSource, loadPortalOptional } from "./portal-optional-runtime";

type Editor = {
  ready: Promise<void>;
  openNamedDraft(filename: string): Promise<void>;
  getMarkdown(): string;
  isDirty(): boolean;
  filename: string;
  setTerminalTheme(theme: string): void;
  focusEditor(): void;
  editor: { focus(): void; requestMeasure(): void };
};
type EditorWindow = Window & {
  InfoMdApp?: {
    mount(
      root: HTMLElement,
      options: {
        embedded: boolean;
        terminalTheme: string;
        initialMarkdown?: string;
        filename?: string;
        onExit(): void;
        onDirtyChange(dirty: boolean): void;
      },
    ): Editor;
  };
};

/** A retained terminal application: leaving restores the shell, resuming keeps the buffer. */
export function createInfoMdApplication(terminal: HTMLElement, onExit: (filename: string) => void) {
  let frame: HTMLIFrameElement | null = null;
  let editor: Editor | null = null;
  let pending: Promise<void> | null = null;
  let active = false;
  let lastFocus: HTMLElement | null = null;
  const inReader =
    window.parent !== window && new URLSearchParams(location.search).get("reader-terminal") === "1";
  if (inReader) {
    addEventListener("message", (event) => {
      if (
        event.source !== parent ||
        event.origin !== window.origin ||
        event.data !== "airi:terminal-resume" ||
        !active ||
        !editor ||
        !frame?.isConnected
      )
        return;
      editor.editor.requestMeasure();
      if (lastFocus?.isConnected && !lastFocus.closest("[hidden],[inert]"))
        lastFocus.focus({ preventScroll: true });
      else editor.editor.focus();
    });
    // The HTTP reader can ask synchronously even if the most recent edit
    // notification is still in flight. File readers use the message below.
    document.addEventListener("airi:terminal-release", (event) => {
      if (editor?.isDirty()) event.preventDefault();
    });
  }
  let source: Promise<string> | null = null;
  const editorHtml = () =>
    (source ??= decodePortalSource("info").catch((error) => {
      source = null;
      throw error;
    }));
  const channel = terminal.querySelector<HTMLElement>(".header-channel");
  const channelNodes = channel ? Array.from(channel.childNodes) : [];

  function hide() {
    if (frame) frame.hidden = true;
    active = false;
    terminal.classList.remove("terminal-app-active");
    channel?.replaceChildren(...channelNodes);
    onExit(editor?.filename || "untitled.md");
    const activity = document.getElementById("terminal-activity");
    if (activity) activity.textContent = "shell";
  }
  window.addEventListener("beforeunload", (event) => {
    if (editor?.isDirty()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  return {
    getState: () => (active ? "editing" : editor ? "buffer retained" : "not started"),
    isActive: () => active,
    preload: () => loadPortalOptional("info"),
    async open(filename?: string) {
      if (frame && !pending) {
        active = true;
        terminal.classList.add("terminal-app-active");
        if (channel) channel.textContent = "INFO-MD · Esc 命令 · Ctrl+Z 返回终端";
        frame.hidden = false;
        if (filename && filename !== editor?.filename) await editor?.openNamedDraft(filename);
        editor?.setTerminalTheme(terminal.dataset.terminalTheme || DEFAULT_TERMINAL_THEME);
        editor?.editor.requestMeasure();
        editor?.focusEditor();
        return;
      }
      if (pending) return pending;
      const html = await editorHtml();
      active = true;
      terminal.classList.add("terminal-app-active");
      if (channel) channel.textContent = "INFO-MD · Esc 命令 · Ctrl+Z 返回终端";
      frame = document.createElement("iframe");
      frame.className = "terminal-info-md";
      frame.title = "INFO Markdown 终端编辑器";
      // This srcdoc is a locally built, trusted application, not imported Markdown.
      // The application's document preview has its own script-disabled sandbox.
      frame.setAttribute("allow", "clipboard-write");
      pending = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error("INFO editor initialization timed out")),
          PUBLIC_CONFIG.terminal.editorTimeoutMs,
        );
        frame!.addEventListener(
          "load",
          async () => {
            try {
              const win = frame!.contentWindow as EditorWindow;
              const root = win.document.getElementById("info-md-app");
              if (!win.InfoMdApp || !root) throw new Error("INFO editor API is unavailable");
              if (inReader)
                win.document.addEventListener("focusin", (event) => {
                  lastFocus = event.target as HTMLElement;
                });
              editor = win.InfoMdApp.mount(root, {
                embedded: true,
                terminalTheme: terminal.dataset.terminalTheme || DEFAULT_TERMINAL_THEME,
                onExit: hide,
                onDirtyChange(dirty) {
                  if (inReader)
                    parent.postMessage(
                      { event: "airi:terminal-buffer", dirty },
                      window.origin === "null" ? "*" : window.origin,
                    );
                },
                ...(filename ? { filename, initialMarkdown: "" } : {}),
              });
              await editor.ready;
              editor.focusEditor();
              resolve();
            } catch (error) {
              reject(error);
            } finally {
              window.clearTimeout(timer);
            }
          },
          { once: true },
        );
        frame!.srcdoc = html;
        terminal.append(frame!);
      });
      try {
        await pending;
      } catch (error) {
        frame.remove();
        lastFocus = null;
        frame = null;
        hide();
        throw error;
      } finally {
        pending = null;
      }
    },
  };
}
