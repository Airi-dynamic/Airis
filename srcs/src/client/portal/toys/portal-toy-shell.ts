import { CommandAssist, type Candidate } from "../terminal/command-assist";
/** Shared application chrome; scientific and turn-based runtimes own only the middle viewport. */
export type ToyShellNodes = {
  card: HTMLElement;
  titleNode: HTMLElement;
  modeNode: HTMLElement;
  statusNode: HTMLElement;
  noteNode: HTMLElement;
  hintNode: HTMLElement;
  promptNode: HTMLElement;
  commandNode: HTMLInputElement;
  metricsNode: HTMLElement;
  metaNode: HTMLElement;
  helpPanel: HTMLElement;
  helpTitle: HTMLElement;
  helpBody: HTMLElement;
};
export type ToyCallbacks = {
  terminal: HTMLElement;
  input: HTMLInputElement;
  runtimeVersion: string;
  line(value: string, className?: string): void;
  chrome(): void;
  scrollToEnd(): void;
};
export function mountToyShell(n: ToyShellNodes, view: HTMLElement, id: string, title: string) {
  n.card.className = "terminal-toy-app";
  n.card.tabIndex = 0;
  n.card.dataset.toy = id;
  const classes = {
    titleNode: "toy-title",
    modeNode: "toy-mode",
    statusNode: "toy-status",
    noteNode: "toy-note",
    hintNode: "toy-hint",
    promptNode: "toy-prompt",
    commandNode: "toy-command",
    metricsNode: "toy-metrics",
    metaNode: "toy-meta",
    helpPanel: "toy-help-panel",
    helpTitle: "toy-help-title",
    helpBody: "toy-help-body",
  };
  for (const [key, value] of Object.entries(classes))
    (n[key as keyof typeof classes] as HTMLElement).className = value;
  const bar = document.createElement("div");
  bar.className = "toy-titlebar";
  bar.append(n.titleNode, n.modeNode, n.statusNode, n.noteNode, n.hintNode);
  const cmd = document.createElement("div");
  cmd.className = "toy-cmdline";
  n.promptNode.textContent = `${id}>`;
  n.commandNode.type = "text";
  n.commandNode.spellcheck = false;
  n.commandNode.autocomplete = "off";
  n.commandNode.setAttribute("aria-label", `${title} command line`);
  n.commandNode.placeholder = "help · pause · stop";
  n.metricsNode.setAttribute("aria-live", "off");
  cmd.append(n.promptNode, n.commandNode, n.metricsNode, n.metaNode);
  const helpbar = document.createElement("div");
  helpbar.className = "toy-help-bar";
  helpbar.append(n.helpTitle);
  n.helpPanel.hidden = true;
  n.helpPanel.append(helpbar, n.helpBody);
  n.card.append(bar, view, cmd, n.helpPanel);
}
export function bindToyCommandLine(
  input: HTMLInputElement,
  actions: {
    focus(value: boolean): void;
    escape(): void;
    toggleFocus?(): void;
    exit(): void;
    submit(value: string): void;
    empty(): void;
    complete?(value: string): string | null;
    candidates?(value: string, cursor: number): Candidate[];
    history?: string[];
  },
) {
  const history = actions.history || [];
  let cursor = -1,
    composing = false;
  const assist = new CommandAssist(),
    panel = document.createElement("div"),
    ghost = document.createElement("span");
  panel.className = "toy-completions";
  panel.hidden = true;
  panel.setAttribute("role", "listbox");
  ghost.className = "toy-prediction";
  input.parentElement?.append(panel, ghost);
  const render = () => {
    panel.replaceChildren();
    panel.hidden = !assist.open;
    ghost.textContent = assist.predict(input.value, input.selectionStart ?? input.value.length, history);
    if (assist.open)
      assist.items.forEach((item, i) => {
        const row = document.createElement("div");
        row.className = "toy-completion" + (i === assist.index ? " selected" : "");
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === assist.index));
        row.textContent = `${item.value}  —  ${item.description}`;
        row.addEventListener("mousedown", (e) => e.preventDefault());
        row.addEventListener("click", () => accept(item));
        panel.append(row);
      });
    panel.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  };
  const refresh = () => {
    if (composing) return;
    const pos = input.selectionStart ?? input.value.length;
    const old = actions.complete?.(input.value);
    const items =
      actions.candidates?.(input.value, pos) ||
      (old ? [{ value: old, description: "Complete command", start: 0, end: input.value.length }] : []);
    assist.update(input.value, pos, items);
    assist.open = !!input.value && !!assist.items.length;
    render();
  };
  const accept = (candidate = assist.items[assist.index]) => {
    const next = assist.accept(input.value, input.selectionStart ?? input.value.length, candidate);
    input.value = next.value;
    input.setSelectionRange(next.cursor, next.cursor);
    assist.close();
    render();
  };
  input.addEventListener("compositionstart", () => {
    composing = true;
    assist.close();
    render();
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    refresh();
  });
  input.addEventListener("input", refresh);
  input.addEventListener("click", refresh);

  input.addEventListener("focus", () => actions.focus(true));
  input.addEventListener("blur", () => actions.focus(false));
  const set = (value: string) => {
    input.value = value;
    input.setSelectionRange(value.length, value.length);
  };
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || composing) return;
    event.stopPropagation();
    const focusToggle = event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "g";
    if (event.key === "Escape" || focusToggle) {
      event.preventDefault();
      if (assist.open) {
        assist.close();
        render();
        return;
      }
      if (focusToggle && actions.toggleFocus) actions.toggleFocus();
      else actions.escape();
      return;
    }
    if (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "c") {
      event.preventDefault();
      actions.exit();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      if (!assist.open) refresh();
      if (assist.items.length) accept();
      else render();
      return;
    }
    if (event.key === "ArrowRight" && (input.selectionStart ?? 0) === input.value.length) {
      const prediction = assist.predict(input.value, input.value.length, history);
      if (prediction) {
        event.preventDefault();
        set(input.value + prediction);
        assist.close();
        render();
        return;
      }
      if (assist.open) {
        event.preventDefault();
        accept();
        return;
      }
    }
    if (assist.open && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      assist.move(event.key === "ArrowUp" ? -1 : 1);
      render();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const value = input.value.trim();
      input.value = "";
      assist.close();
      render();
      if (!value) actions.empty();
      else {
        if (history.at(-1) !== value) history.push(value);
        if (history.length > 200) history.shift();
        cursor = -1;
        actions.submit(value);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (history.length) {
        cursor = cursor < 0 ? history.length - 1 : Math.max(0, cursor - 1);
        set(history[cursor]);
      }
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (cursor >= 0) {
        cursor++;
        if (cursor >= history.length) {
          cursor = -1;
          set("");
        } else set(history[cursor]);
      }
    }
  });
  return history;
}
