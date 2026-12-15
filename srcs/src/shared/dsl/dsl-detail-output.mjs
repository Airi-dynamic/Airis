import { htmlOutput } from "../wire/web-output.mjs";
import { dslDetailButtonOutput } from "./dsl-detail-control.mjs";
import { readerCopy, readerDetailLabel } from "../reader/reader-copy.mjs";
const sourceText = (value) => (typeof value === "string" ? value : (value?.source ?? ""));
/** Shared complete detail component for server DSLs and client-generated ownership links. */
export function dslDetailOutput(
  annotations,
  { id, out = htmlOutput, inline = (value) => out.text(sourceText(value)), trigger = true },
) {
  if (!annotations.sources?.length && !sourceText(annotations.note))
    return { attributes: {}, body: out.join([]) };
  const el = out.element;
  const sourceLocation = (value) => {
    const text = sourceText(value),
      match = /^(?:(.*?):)?(L?\d+(?:-L?\d+)?(?:[,/]L?\d+(?:-L?\d+)?)*)$/u.exec(text);
    const file = match ? (match[1] ?? "") : text,
      lines = match?.[2] ?? "";
    return el("span", { class: "dsl-source-location" }, [
      el("code", { class: "dsl-source-file semantic-inline-code", "data-inline-code-role": "source" }, [
        out.text(file),
        lines ? el("span", { class: "dsl-source-lines" }, [out.text((file ? ":" : "") + lines)]) : null,
      ]),
    ]);
  };
  const rows = [
    ...(annotations.sources ?? []).map((source) => ({
      kind: "source",
      label: readerCopy.sourceLocation,
      value: source.location,
      note: source.note ?? "",
    })),
    ...(sourceText(annotations.note)
      ? [{ kind: "note", label: "说明", value: annotations.note, note: "" }]
      : []),
  ];
  const description = rows
    .map(
      (row) =>
        `${row.label}：${sourceText(row.value)}${sourceText(row.note) ? `（${sourceText(row.note)}）` : ""}`,
    )
    .join("；");
  return {
    attributes: { "data-dsl-detail-owner": true, "aria-describedby": id },
    body: out.join([
      el("span", { class: "dsl-detail-description", id, "data-search-ignore": true }, [
        out.text(description),
      ]),
      el(
        "span",
        {
          class: "dsl-detail-data",
          hidden: true,
          "data-search-folded": true,
          "data-search-boundary": true,
          "aria-hidden": "true",
        },
        rows.map((row) =>
          el("span", { class: "dsl-detail-row", "data-dsl-detail-kind": row.kind }, [
            el("b", {}, [out.text(row.label)]),
            row.kind === "source"
              ? sourceLocation(row.value)
              : el("span", { class: "dsl-detail-value", "data-dsl-text-role": "comment" }, [
                  inline(row.value),
                ]),
            sourceText(row.note) ? el("span", { "data-dsl-text-role": "comment" }, [inline(row.note)]) : null,
          ]),
        ),
      ),
      trigger
        ? dslDetailButtonOutput(
            id,
            out,
            readerDetailLabel(Boolean(annotations.sources?.length), Boolean(sourceText(annotations.note))),
          )
        : null,
    ]),
  };
}
