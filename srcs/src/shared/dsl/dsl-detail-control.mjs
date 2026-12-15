import { dslGlyphOutput } from "./dsl-asset-output.mjs";
import { htmlOutput } from "../wire/web-output.mjs";

/** One set of operations supplies server HAST, compatibility HTML and browser controls. */
export function dslDetailIconOutput(out = htmlOutput) {
  return dslGlyphOutput("link", "", out);
}
export function dslDetailButtonOutput(id, out = htmlOutput, label = "查看源码位置与说明") {
  if (out === htmlOutput && (typeof id !== "string" || !/^[a-zA-Z0-9_.-]+$/u.test(id)))
    throw Error("Invalid detail description identity");
  return out.element(
    "button",
    {
      type: "button",
      class: "dsl-detail-pin",
      "data-search-ignore": true,
      "data-dsl-detail-trigger": true,
      "aria-label": label,
      "aria-describedby": id,
      "aria-controls": "dsl-detail-popover",
      "aria-expanded": "false",
      "aria-pressed": "false",
    },
    [dslDetailIconOutput(out)],
  );
}
