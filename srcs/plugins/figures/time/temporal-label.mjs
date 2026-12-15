import { parseInline, proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { htmlOutput } from "../../domain/web-output.mjs";

// Participant identity and authored comments remain separate text roles.
export function temporalLaneLabelOutput(value, out = htmlOutput) {
  const item = typeof value === "string" ? parseInline(value) : value;
  if (!item.note)
    return typeof value === "string" ? annotatedTextOutput(value, {}, out) : proseOutput(item, out);
  return out.join([
    proseOutput({ ...item, note: null }, out),
    out.element("span", { class: "temporal-lane-note" }, [
      out.text("// "),
      annotatedTextOutput(item.note, { role: "comment" }, out),
    ]),
  ]);
}
