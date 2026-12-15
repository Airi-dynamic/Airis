import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IQuickInputService } from "monaco-editor/platform/quickinput/common/quickInput.js";
import { IContextViewService } from "monaco-editor/platform/contextview/browser/contextView.js";

const parse = (text) => {
  const match = /^\s*([0-9]+)(?:\s*:\s*([0-9]+))?\s*$/u.exec(text);
  if (!match) return;
  const lineNumber = Number(match[1]),
    column = Number(match[2] ?? 1);
  if (Number.isSafeInteger(lineNumber) && Number.isSafeInteger(column) && lineNumber > 0 && column > 0)
    return { lineNumber, column };
};

/** The ordinary viewport QuickInput owns focus and keys. Source coordinates
 * belong to the file, rather than the currently projected Monaco model. */
export async function requestSourcePosition(editor, current, lines, signal) {
  signal.throwIfAborted();
  StandaloneServices.get(IContextViewService).hideContextView();
  editor.focus();
  const service = StandaloneServices.get(IQuickInputService),
    owner = new WeakRef(editor),
    value = current ? `${current.lineNumber}:${current.column}` : "";
  service.returnEditor = owner;
  const pending = service.input({
    title: "转到源码行/列",
    prompt: `输入行号或“行号:列号”（1—${lines} 行）`,
    placeHolder: "行号:列号",
    value,
    valueSelection: [0, value.length],
    validateInput(text) {
      if (!text.trim()) return;
      const point = parse(text);
      return !point
        ? "请输入正整数行号，或“行号:列号”"
        : point.lineNumber > lines
          ? `文件共有 ${lines} 行`
          : undefined;
    },
  });
  const input = service.currentQuickInput,
    cancel = () => {
      if (service.currentQuickInput === input) input?.hide();
    },
    disposal = editor.onDidDispose(cancel),
    modelChange = editor.onDidChangeModel(cancel);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const text = await pending;
    signal.throwIfAborted();
    return text === undefined ? undefined : parse(text);
  } finally {
    disposal.dispose();
    modelChange.dispose();
    signal.removeEventListener("abort", cancel);
    if (service.returnEditor === owner) service.returnEditor = undefined;
  }
}
