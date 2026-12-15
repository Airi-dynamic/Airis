/* ---------- 终端里的场景编辑器 ----------
   一个全屏终端应用，和 simula 的实验卡片抢同一块地方：上面一行状态，中间是 JSON 原文，
   下面是实时诊断。

   校验是**报告**不是门禁：写坏了的文件照样存得下来（用户可能正改到一半），只是
   `--scene` 载入时会拒绝它。合法状态则自动落盘 —— 实时校验的意义就在于「手上这份
   就是文件里那份」，多一个「还没保存」的状态只会让用户猜。 */
import { parseToySceneFile, type SceneDiagnostic } from "./portal-toy-scene";
import { sceneStore } from "./portal-scene-store";
import { scenePath } from "../portal-filesystem";

const VALIDATE_DELAY_MS = 250;

export type SceneEditor = {
  /** 打开一个**已存在**的场景文件；不存在时抛错，由调用方翻译成用户能懂的一句话。 */
  open(name: string): void;
  isActive(): boolean;
  close(): void;
};

export function createSceneEditor(options: {
  terminal: HTMLElement;
  onExit(name: string, saved: boolean): void;
}): SceneEditor {
  const { terminal, onExit } = options;
  let active = false;
  let name = "";
  let dirty = false;
  let timer = 0;

  const card = document.createElement("figure");
  card.className = "terminal-scene-app";
  card.hidden = true;
  card.tabIndex = -1;
  const bar = document.createElement("div");
  bar.className = "scene-bar";
  const fileNode = document.createElement("span");
  fileNode.className = "scene-file";
  const stateNode = document.createElement("span");
  stateNode.className = "scene-state";
  const hintNode = document.createElement("span");
  hintNode.className = "scene-hint";
  hintNode.textContent = "自动保存 · Ctrl+S 强制保存 · Esc 退出";
  bar.append(fileNode, stateNode, hintNode);

  const source = document.createElement("textarea");
  source.className = "scene-source";
  source.spellcheck = false;
  source.setAttribute("aria-label", "场景 JSON");

  const panel = document.createElement("div");
  panel.className = "scene-diagnostics";
  card.append(bar, source, panel);
  terminal.append(card);

  /** 保存到工作区。文件是用户的原文，这里不做任何格式化 —— 缩进与字段顺序归他。 */
  function persist(): void {
    sceneStore.write(name, source.value);
    dirty = false;
  }

  function renderDiagnostics(diagnostics: readonly SceneDiagnostic[]): void {
    panel.replaceChildren();
    for (const item of diagnostics) {
      const line = document.createElement("div");
      line.className = "scene-diagnostic";
      line.dataset.level = item.level;
      /* 行列由语法错误自己的文案带着（`portal-toy-scene` 的报错就是这么写的），这里只补
         schema 错误的路径 —— 两处都印位置就成了「第 3 行第 22 列 · …（第 3 行第 22 列）」。 */
      line.textContent = `${item.level === "error" ? "错误" : "警告"} · ${item.path || "文件"} · ${item.message}`;
      panel.append(line);
    }
  }

  function report(): void {
    const result = parseToySceneFile(source.value);
    const errors = result.diagnostics.filter((item) => item.level === "error").length;
    renderDiagnostics(result.diagnostics);
    // 只在用户真的动过之后才落盘：打开一次就把 `updatedAt` 刷成现在，等于让「最近改过哪个」失真。
    if (errors === 0 && dirty) persist();
    // 有错就说清楚「没保存」，否则用户以为改坏了也照样落盘。
    stateNode.textContent = errors ? `未保存 · ${errors} 个错误` : "已保存";
    stateNode.dataset.level = errors ? "error" : "ok";
  }

  function schedule(): void {
    dirty = true;
    window.clearTimeout(timer);
    timer = window.setTimeout(report, VALIDATE_DELAY_MS);
  }

  source.addEventListener("input", schedule);
  /* 点到状态行或诊断面板上时把光标交回正文：那些地方本来没有可编辑的东西，键掉在
     空地上比落进文本框更让人困惑。 */
  card.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest("textarea")) return;
    event.preventDefault();
    source.focus({ preventScroll: true });
  });
  source.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      // 强制保存：允许把一份**改到一半**的文件留在工作区里，状态行会写明它还有错。
      persist();
      window.clearTimeout(timer);
      const result = parseToySceneFile(source.value);
      const errors = result.diagnostics.filter((item) => item.level === "error").length;
      renderDiagnostics(result.diagnostics);
      stateNode.textContent = errors ? `已保存（含 ${errors} 个错误）` : "已保存";
      stateNode.dataset.level = errors ? "warning" : "ok";
      return;
    }
    // Tab 应该是缩进而不是把焦点丢给浏览器。
    if (event.key === "Tab") {
      event.preventDefault();
      const { selectionStart, selectionEnd } = source;
      source.setRangeText("  ", selectionStart, selectionEnd, "end");
      schedule();
    }
  });

  function close(): void {
    if (!active) return;
    window.clearTimeout(timer);
    // 关掉之前把待验的那一拍补上：用户按下 Esc 时正在输入的最后几个字符不该白丢。
    if (dirty) report();
    active = false;
    card.hidden = true;
    terminal.classList.remove("terminal-scene-active");
    onExit(name, !dirty);
  }
  // 关页面时同一个道理：延时校验还没跑，最后一拍就永远不会落盘了。
  window.addEventListener("pagehide", () => {
    if (active && dirty) report();
  });

  return {
    open(value: string): void {
      const text = sceneStore.read(value);
      if (text === null) throw new Error(`scene file '${scenePath(value)}' does not exist`);
      name = value;
      source.value = text;
      fileNode.textContent = scenePath(value);
      panel.replaceChildren();
      stateNode.textContent = "";
      stateNode.dataset.level = "ok";
      dirty = false;
      active = true;
      card.hidden = false;
      terminal.classList.add("terminal-scene-active");
      report();
      source.focus({ preventScroll: true });
    },
    isActive: () => active,
    close,
  };
}
