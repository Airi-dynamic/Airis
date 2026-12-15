import {
  StandaloneServices,
  StandaloneKeybindingService,
} from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { ICodeEditorService } from "monaco-editor/editor/browser/services/codeEditorService.js";
import { getActiveElement } from "monaco-editor/base/browser/dom.js";
import { IKeybindingService } from "monaco-editor/platform/keybinding/common/keybinding.js";
import { SyncDescriptor } from "monaco-editor/platform/instantiation/common/descriptors.js";

// Upstream context lookup walks parentElement and cannot cross a ShadowRoot.
// Use the nearest existing context in the real event path. The upstream
// resolver still owns every binding, condition, chord and command.
const keyContext = (event, target) =>
  event.browserEvent
    ?.composedPath?.()
    .find((node) => node.nodeType === 1 && node.hasAttribute("data-keybinding-context")) ?? target;

class HostedKeybindingService extends StandaloneKeybindingService {
  _dispatch(event, target) {
    return super._dispatch(event, keyContext(event, target));
  }
  _singleModifierDispatch(event, target) {
    return super._singleModifierDispatch(event, keyContext(event, target));
  }
}

export function monacoFocusOverride() {
  return { [IKeybindingService.toString()]: new SyncDescriptor(HostedKeybindingService) };
}

/** Pinned Monaco 0.56 focus boundary. The outer editor can report text focus
 * while a nested Find input owns DOM focus. Native commands must follow the
 * closest real editor, as its widget buttons already do. Commands walk only
 * the active DOM path; the weak registry follows actual editor lifetime. */
export function installNativeFocusOwner() {
  const service = StandaloneServices.get(ICodeEditorService),
    native = service.getFocusedCodeEditor,
    owners = new WeakMap();
  const add = (editor) => owners.set(editor.getContainerDomNode(), editor);
  for (const editor of service.listCodeEditors()) add(editor);
  service.onCodeEditorAdd(add);
  service.onCodeEditorRemove((editor) => {
    const host = editor.getContainerDomNode();
    if (owners.get(host) === editor) owners.delete(host);
  });
  service.getFocusedCodeEditor = function () {
    for (let node = getActiveElement(); node; node = node.parentElement ?? node.getRootNode()?.host) {
      const editor = owners.get(node);
      if (editor) return editor;
    }
    return native.call(this);
  };
}
