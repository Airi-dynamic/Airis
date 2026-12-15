/* global __AIRI_MONACO_WORKER_SOURCE__ */
// Monaco 0.56.0, MIT. Only readonly editor contributions: no project language service.
import * as monaco from "monaco-editor/editor/editor.api.js";
import "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution.js";
import "monaco-editor/editor/contrib/clipboard/browser/clipboard.js";
import "monaco-editor/editor/contrib/find/browser/findController.js";
import "monaco-editor/editor/contrib/multicursor/browser/multicursor.js";
import "monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js";
import "monaco-editor/editor/contrib/smartSelect/browser/smartSelect.js";
import "monaco-editor/editor/contrib/links/browser/links.js";
import { readonlyEditorOptions, bindReadonlyEditor } from "../readonly-editor.mjs";
import "monaco-editor/editor/contrib/inlayHints/browser/inlayHintsContribution.js";
import { installMonacoPresentation } from "./monaco-presentation.mjs";
import { onNativeHoverHide } from "./monaco-hover-lifecycle.mjs";
import "../../../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";
import { installPrecomputedTokens } from "./monaco-tokens.mjs";
import { createNativePeek } from "./monaco-native-peek.mjs";
import { bindReadonlyActions, chooseBuildTarget } from "./monaco-readonly-actions.mjs";
import { createReadonlyDiff, installReadonlyDiffProvider } from "./monaco-review.mjs";
import { viewportQuickInputOverride } from "./monaco-native-build-picker.mjs";
import { monacoAccessibilityOverride, bindMonacoAccessibilityHost } from "./monaco-accessibility.mjs";
import { bindSourceFind } from "./monaco-source-find.mjs";
import { SourceRangeSession } from "../../source/source-range-session.mjs";
import { installNativeFocusOwner, monacoFocusOverride } from "./monaco-focus-owner.mjs";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IStandaloneThemeService } from "monaco-editor/editor/standalone/common/standaloneTheme.js";

globalThis.MonacoEnvironment = {
  getWorker() {
    const url = URL.createObjectURL(new Blob([__AIRI_MONACO_WORKER_SOURCE__], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return worker;
  },
};
globalThis.__AIRI_MONACO__ = monaco;
globalThis.__AIRI_MONACO_OVERLAYS__ = installMonacoPresentation();
globalThis.__AIRI_HOVER_LIFECYCLE__ = onNativeHoverHide;
performance.mark("airi:monaco-services-start");
installReadonlyDiffProvider({
  ...viewportQuickInputOverride(),
  ...monacoAccessibilityOverride(),
  ...monacoFocusOverride(),
});
// The pinned service reuses this exact stylesheet for every editor and theme.
const themeService = StandaloneServices.get(IStandaloneThemeService);
themeService.registerEditorContainer(globalThis.__AIRI_MONACO_OVERLAYS__);
themeService._globalStyleElement.dataset.airiMonaco = "";
installNativeFocusOwner();
bindMonacoAccessibilityHost(globalThis.__AIRI_MONACO_OVERLAYS__);
globalThis.__AIRI_CODE_TOKENS__ = installPrecomputedTokens(monaco);
performance.mark("airi:monaco-services-ready");
globalThis.__AIRI_NATIVE_PEEK__ = createNativePeek;
globalThis.__AIRI_READONLY_ACTIONS__ = bindReadonlyActions;
globalThis.__AIRI_CHOOSE_BUILD_TARGET__ = chooseBuildTarget;
globalThis.__AIRI_READONLY_DIFF__ = createReadonlyDiff;
globalThis.__AIRI_SOURCE_FIND__ = bindSourceFind;
globalThis.__AIRI_SOURCE_RANGE_SESSION__ = SourceRangeSession;

globalThis.__AIRI_READONLY_EDITOR_OPTIONS__ = readonlyEditorOptions;
globalThis.__AIRI_BIND_READONLY_EDITOR__ = bindReadonlyEditor;
