import { readFile } from "node:fs/promises";
import path from "node:path";
import { digest } from "../../storage/content-identity.mjs";

// MIT-licensed Microsoft editor sources used by the window-model adapter.
export const MONACO_UPSTREAM = {
  "base/browser/ui/tree/abstractTree.js": "dd20dced54a9ee1a5fd3749fa13da09be212ecea3d7b94575abd34fac3eed9fe",
  "editor/contrib/hover/browser/hoverTypes.js":
    "90d26f2ea02849b3ac6915d033d06656b704b81adf4558ae7eef29575a93830f",
  "editor/contrib/hover/browser/contentHoverWidgetWrapper.js":
    "f829f3ae3cba23d64973884c231a75331347baf4de257707ab0b6ab61863a629",
  "editor/contrib/hover/browser/contentHoverController.js":
    "f222a583c8de03ee2008b373eed55d10406d50288d9663926fe9e1b96164e558",
  "editor/contrib/hover/browser/contentHoverWidget.js":
    "69c46c32174aefbb6dee3900d110170f180cdc141927019bf2f46613a03660e2",
  "editor/browser/widget/codeEditor/embeddedCodeEditorWidget.js":
    "4d3357ed7103427afc2a643b478b0d39c0086b92ec9150f02e056efe5c36704b",
  "editor/contrib/contextmenu/browser/contextmenu.js":
    "95e98420da1f8fc06be674b989509c128d7c78ca47e2be4b575fbb0ce19941fb",
  "editor/contrib/gotoSymbol/browser/peek/referencesWidget.js":
    "04f70493403dc65e6c55a1c4362df246425947d7c6c4d4efaa5e73441607cbd4",
  "editor/contrib/gotoSymbol/browser/referencesModel.js":
    "fa48e23204c2eec33239ddfaadc5891ee8a5659d880b57e81024d4ac63881ea4",
  "editor/contrib/peekView/browser/peekView.js":
    "47806d2b242917e0a0b10c9cf5f1a006787b984846f130b7bc112928725b9446",
};
export async function verifyMonacoUpstream(site) {
  const root = path.join(site, "node_modules/monaco-editor");
  const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (version !== "0.56.0") throw Error(`Monaco adapter requires 0.56.0, received ${version}`);
  for (const [name, expected] of Object.entries(MONACO_UPSTREAM))
    if (digest(await readFile(path.join(root, "esm/vs", name))) !== expected)
      throw Error(`Monaco upstream changed; re-audit the readonly window adapter: ${name}`);
  return MONACO_UPSTREAM;
}
