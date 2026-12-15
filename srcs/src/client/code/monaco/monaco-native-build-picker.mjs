/** Monaco 0.56.0 (MIT) adaptation: one native QuickInput service in the shared
 * viewport portal. Inline editor height is never its layout budget. The
 * registered service retains upstream keyboard commands and one bounded UI. */
import { QuickInputService } from "monaco-editor/platform/quickinput/browser/quickInputService.js";
import { IQuickInputService } from "monaco-editor/platform/quickinput/common/quickInput.js";
import { IContextViewService } from "monaco-editor/platform/contextview/browser/contextView.js";
import { SyncDescriptor } from "monaco-editor/platform/instantiation/common/descriptors.js";
import { ICodeEditorService } from "monaco-editor/editor/browser/services/codeEditorService.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { Emitter, Event } from "monaco-editor/base/common/event.js";
import { StandardKeyboardEvent } from "monaco-editor/base/browser/keyboardEvent.js";
import { IKeybindingService } from "monaco-editor/platform/keybinding/common/keybinding.js";
import "monaco-editor/platform/quickinput/browser/quickInputActions.js";

class ViewportQuickInputService extends QuickInputService {
  createController() {
    const portal = globalThis.__AIRI_MONACO_OVERLAYS__;
    if (!portal?.isConnected) throw Error("Monaco overlay host is unavailable");
    const container = document.createElement("div");
    container.className = "airi-native-build-picker-host";
    container.style.cssText = "position:absolute;inset:0;pointer-events:none!important";
    container.hidden = true;
    portal.append(container);
    const layouts = this._register(new Emitter());
    const dimension = () => ({ width: innerWidth, height: innerHeight });
    const host = {
      get mainContainer() {
        return container;
      },
      get activeContainer() {
        return container;
      },
      get containers() {
        return [container];
      },
      getContainer() {
        return container;
      },
      whenContainerStylesLoaded() {
        return undefined;
      },
      get mainContainerDimension() {
        return dimension();
      },
      get activeContainerDimension() {
        return dimension();
      },
      mainContainerOffset: { top: 0, quickPickTop: 56 },
      activeContainerOffset: { top: 0, quickPickTop: 56 },
      onDidLayoutMainContainer: layouts.event,
      onDidLayoutActiveContainer: layouts.event,
      onDidLayoutContainer: Event.None,
      onDidChangeActiveContainer: Event.None,
      onDidAddContainer: Event.None,
      focus: () => {
        const editor =
          this.returnEditor?.deref() ?? StandaloneServices.get(ICodeEditorService).getActiveCodeEditor();
        if (editor?.getModel() && editor.getDomNode()?.isConnected) editor.focus();
      },
    };
    const resized = () => layouts.fire(dimension());
    // Standalone keybindings listen only inside editor DOM containers. This
    // portal is outside them: dispatch through the SAME upstream resolver,
    // scoped to this native UI, rather than redefining Escape/Enter/arrows.
    const keybindings = StandaloneServices.get(IKeybindingService);
    const keydown = (event) => {
      const key = new StandardKeyboardEvent(event);
      if (keybindings.dispatchEvent(key, key.target)) {
        key.preventDefault();
        key.stopPropagation();
      }
    };
    container.addEventListener("keydown", keydown);
    addEventListener("resize", resized);
    globalThis.visualViewport?.addEventListener("resize", resized);
    this._register({
      dispose() {
        container.removeEventListener("keydown", keydown);
        removeEventListener("resize", resized);
        globalThis.visualViewport?.removeEventListener("resize", resized);
        container.remove();
      },
    });
    const controller = super.createController(host);
    this._register(
      controller.onShow(() => {
        container.hidden = false;
        for (const widget of container.querySelectorAll(".quick-input-widget"))
          widget.style.pointerEvents = "auto";
      }),
    );
    this._register(
      controller.onHide(() => {
        container.hidden = true;
      }),
    );
    return controller;
  }
}
// StandaloneServices snapshots existing descriptors when its module loads;
// registering the same singleton later does NOT replace that snapshot.
export function viewportQuickInputOverride() {
  return { [IQuickInputService.toString()]: new SyncDescriptor(ViewportQuickInputService, [], true) };
}

export async function chooseNativeBuildTarget(variants, editor) {
  if (!editor?.getModel() || !editor.getDomNode()?.isConnected) return;
  if (
    !Array.isArray(variants) ||
    !variants.length ||
    new Set(variants).size !== variants.length ||
    variants.some((value) => typeof value !== "string" || !value)
  )
    throw Error("explicit historical build targets required");
  StandaloneServices.get(IContextViewService).hideContextView();
  editor.focus();
  const service = StandaloneServices.get(IQuickInputService);
  const owner = new WeakRef(editor);
  service.returnEditor = owner;
  const pending = service.pick(
    variants.map((label) => ({ label })),
    {
      placeHolder: "选择此版本的构建目标。定义、引用等查询将使用该目标对应的编译配置。",
      canPickMany: false,
    },
  );
  const input = service.currentQuickInput;
  const cancel = () => {
    if (service.currentQuickInput === input) input?.hide();
  };
  const disposal = editor.onDidDispose(cancel),
    modelChange = editor.onDidChangeModel(cancel);
  try {
    return (await pending)?.label;
  } finally {
    disposal.dispose();
    modelChange.dispose();
    if (service.returnEditor === owner) service.returnEditor = undefined;
  }
}
