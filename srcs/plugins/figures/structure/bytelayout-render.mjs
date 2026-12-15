import { indexedBoundaries } from "../../../src/shared/search/indexed-boundaries.mjs";
import { detailOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { proseOutput, blockHeaderOutput, textUnits } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { prepareBytelayoutIR } from "./bytelayout-ir.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
export { parseBytelayout, validateBytelayoutModel } from "./bytelayout.mjs";
const legends = {
  bytes: [
    ["bl-seg-demo", "字段", "条块标示字段位置。精确长度见下方字节数。"],
    ["xt-loc", "[0,8)", "字节偏移区间。左端包含，右端排除。"],
    ["bl-size", "8B", "字段占用的字节数。"],
  ],
  bits: [
    ["bl-seg-demo", "位段", "条块的长度与位数成比例。"],
    ["xt-loc", "63..62", "字段的逻辑位号范围。"],
    ["bl-reserved-demo", "预留", "本格式预留的位。"],
  ],
  packed: [
    ["bl-unit-demo", "存储单元", "同一存储单元内的位域组。"],
    ["bl-seg-demo", "成员", "位域成员在存储单元中的位置。"],
    ["bl-compose-demo", "重组", "以标出的片段组合一个逻辑值。"],
  ],
};
function bytelayoutOutput(value, out, allocate) {
  const ast = prepareBytelayoutIR(value),
    el = out.element,
    text = out.text;
  const inline = (value) => (value ? annotatedTextOutput(value, {}, out) : null);
  const div = (cls, children, props = {}) => el("div", { class: cls, ...props }, children);
  const span = (cls, children, props = {}) => el("span", { class: cls, ...props }, children);
  const detail = (item, kind, options = {}) =>
    detailOutput({ sources: item.annotations.sources }, "bytelayout-" + kind, out, allocate, options);
  const attrs = (d) => (Object.keys(d.attributes).length ? d.attributes : { tabindex: "0" });
  const key = (prefix, line) => prefix + "-" + line;
  const row = (item, range, size, fieldKey, extra = "") => {
    const d = detail(item, "field");
    return div(
      "bl-row" + extra,
      [
        span("xt-loc", [text(range)]),
        span("bl-size", [text(size)]),
        span("bl-field-description", [
          span("xt-code", [inline(item.text)]),
          item.ret ? span("xt-ret", [inline(item.ret)]) : null,
          item.note ? span("xt-note", [inline(item.note)]) : null,
        ]),
        span("bl-sources", [d.body]),
      ],
      { "data-bl-key": fieldKey, ...attrs(d) },
    );
  };
  const flags = (items) => ({
    "data-bl-results": String(items.some((item) => item.ret !== null)),
    "data-bl-notes": String(items.some((item) => item.note !== null)),
    "data-bl-sources": String(items.some((item) => item.annotations.sources.length > 0)),
  });
  const table = (items, rows) =>
    div(
      "bl-table",
      [
        div(
          "bl-column-head",
          [
            span("xt-loc", [text("范围")]),
            span("bl-size", [text("长度")]),
            span("bl-field-description", [span("xt-code", [text("字段与说明")])]),
            span("bl-sources", []),
          ],
          { "data-search-ignore": true, "aria-hidden": "true" },
        ),
        ...rows,
      ],
      flags(items),
    );
  const tableScroll = (items, rows) =>
    div("bl-layout-scroll", [div("bl-table-canvas", [table(items, rows)])]);
  const registerMap = (segments, ranges, bytes = false) => {
    if (bytes) return div("bl-register-map bl-byte-map", [div("bl-strip", segments)]);
    const markers = indexedBoundaries(ranges);
    return div("bl-register-map " + (bytes ? "bl-byte-map" : "bl-bit-map"), [
      div(
        "bl-index-band",
        [
          el(
            "svg",
            { class: "bl-index-leaders", "aria-hidden": "true", preserveAspectRatio: "none" },
            markers.map(() => el("path", {})),
          ),
          ...markers.map(({ before, after }, ordinal) =>
            span(
              "bl-index-boundary",
              [
                before === null ? null : el("i", { class: "bl-index-before" }, [text(before)]),
                after === null ? null : el("i", { class: "bl-index-after" }, [text(after)]),
              ],
              { style: "left:" + (ordinal / Math.max(1, markers.length - 1)) * 100 + "%" },
            ),
          ),
        ],
        { "aria-label": bytes ? "字节编号" : "逻辑位号", "data-search-ignore": true },
      ),
      div(bytes ? "bl-strip" : "bl-bit-strip", segments),
    ]);
  };
  const bytes = () =>
    ast.groups
      .filter((group) => group.fields.length)
      .map((group, index, groups) => {
        const ranges = group.fields.map((field) => ({
          first: field.offset,
          last:
            field.offsetNumber !== null && field.sizeNumber !== null
              ? String(field.offsetNumber + field.sizeNumber - 1)
              : (field.offsetNumber === 0 ? field.sizeExpr : field.offset + "+" + field.sizeExpr) + "−1",
        }));
        const segments = group.fields.map((field, index) => {
          const d = detail(field.item, "byte");
          return span(
            "bl-seg",
            [
              span(
                "bl-byte-indices",
                [
                  span("bl-byte-first", [text(ranges[index].first)]),
                  span("bl-byte-last", [text(ranges[index].last)]),
                ],
                { "data-search-ignore": true, "aria-label": "字节编号" },
              ),
              span("bl-seg-content", [el("b", { class: "bl-seg-name" }, [inline(field.item.text)]), d.body]),
            ],
            {
              "data-bl-key": key("byte", field.line),
              ...attrs(d),
              style: "flex-grow:" + Math.max(Math.sqrt(field.sizeNumber ?? 1), 1).toFixed(2),
              title: field.item.text.source,
            },
          );
        });
        const rows = group.fields.map((field) => {
          const end =
            field.offsetNumber !== null && field.sizeNumber !== null
              ? String(field.offsetNumber + field.sizeNumber)
              : field.offset + "+" + field.sizeExpr;
          return row(
            field.item,
            "[" + field.offset + "," + end + ")",
            field.sizeExpr + " B",
            key("byte", field.line),
          );
        });
        return el("section", { class: "bl-group" + (index === groups.length - 1 ? " bl-last-group" : "") }, [
          group.label.source ? div("bl-group-head", [inline(group.label)]) : null,
          div("bl-layout-scroll", [div("bl-group-canvas", [registerMap(segments, ranges, true)])]),
          tableScroll(
            group.fields.map((field) => field.item),
            rows,
          ),
        ]);
      });
  const bits = () => {
    const fields = ast.bits,
      wordWidth = Math.min(1600, Math.max(480, ast.word * 14)),
      calloutInset = 44;
    let bitCursor = 0;
    const lanes = [];
    const callouts = fields.map((field) => {
      const center = ((bitCursor + field.size / 2) / ast.word) * wordWidth;
      bitCursor += field.size;
      const range = field.hi === field.lo ? String(field.hi) : field.hi + ".." + field.lo;
      if ((field.size / ast.word) * wordWidth >= Math.max(54, textUnits(field.item.text.source) * 7.2 + 12))
        return { level: -1, shift: 0, range };
      const label = field.item.text.source;
      const width = Math.max(52, Math.min(210, wordWidth + calloutInset * 2, textUnits(label) * 7.2 + 18));
      const naturalLeft = center - width / 2;
      const left = Math.max(-calloutInset, Math.min(wordWidth + calloutInset - width, naturalLeft));
      let level = lanes.findIndex((right) => left >= right + 8);
      if (level < 0) {
        level = lanes.length;
        lanes.push(left + width);
      } else lanes[level] = left + width;
      return { level, shift: left - naturalLeft, range };
    });
    const segments = fields.map((field, index) => {
      const d = detail(field.item, "bit", { trigger: false }),
        callout = callouts[index],
        narrow = callout.level >= 0;
      return span(
        "bl-bit-seg" + (field.kind === "reserved" ? " is-reserved" : "") + (narrow ? " is-narrow" : ""),
        [
          el("b", { class: "bl-bit-name" }, [inline(field.item.text)]),
          span("bl-bit-callout", [el("b", {}, [inline(field.item.text)])], {
            "data-search-ignore": true,
            "aria-hidden": "true",
          }),
          d.body,
        ],
        {
          "data-bl-key": key("bit", field.line),
          ...attrs(d),
          tabindex: "0",
          "aria-label": "bit " + callout.range + " · " + field.item.text.source,
          ...(d.attributes["data-dsl-detail-owner"]
            ? { role: "button", "data-dsl-detail-trigger": true, "aria-expanded": "false" }
            : {}),
          style:
            "--bl-span-bits:" +
            field.size +
            ";--bl-callout-level:" +
            Math.max(0, callout.level) +
            ";--bl-callout-shift:" +
            callout.shift.toFixed(1) +
            "px",
        },
      );
    });
    const rows = fields.map((field) =>
      row(
        field.item,
        field.hi === field.lo ? "bit " + field.hi : "bit " + field.hi + ".." + field.lo,
        field.size + " b",
        key("bit", field.line),
        field.kind === "reserved" ? " is-reserved" : "",
      ),
    );
    const count = Math.max(1, lanes.length);
    return el(
      "section",
      {
        class: "bl-bit-layout",
        style: "--bl-word-bits:" + ast.word,
        "data-bl-direction": ast.direction,
      },
      [
        div("bl-group-head", [
          text(ast.word + " bit word · " + (ast.direction === "msb-to-lsb" ? "高位 → 低位" : "低位 → 高位")),
        ]),
        div(
          "bl-bit-canvas",
          [
            registerMap(
              segments,
              fields.map((field) => ({
                first: ast.direction === "msb-to-lsb" ? field.hi : field.lo,
                last: ast.direction === "msb-to-lsb" ? field.lo : field.hi,
              })),
            ),
          ],
          {
            style: "--bl-callout-rows:" + count + ";--bl-callout-space:" + (34 + count * 20) + "px",
          },
        ),
        tableScroll(
          fields.map((field) => field.item),
          rows,
        ),
      ],
    );
  };
  const packed = () => {
    const units = ast.units.map((unit, index) => {
      let logicalBit = 0;
      const ranges = [];
      const parts = unit.parts.map((part) => {
        const d = detail(part.item, "part", { trigger: false }),
          start = logicalBit;
        logicalBit += part.bits;
        ranges.push({ first: start, last: logicalBit - 1 });
        return span(
          "bl-bit-seg" + (part.kind === "padding" ? " is-reserved" : ""),
          [
            el("b", { class: "bl-bit-name" }, [inline(part.item.text)]),
            span("bl-bit-callout", [el("b", {}, [inline(part.item.text)])], {
              "data-search-ignore": true,
              "aria-hidden": "true",
            }),
            d.body,
          ],
          {
            "data-bl-key": key(part.kind, part.line),
            ...attrs(d),
            tabindex: "0",
            "aria-label": "逻辑位 " + (logicalBit - 1) + ".." + start + " · " + part.item.text.source,
            ...(d.attributes["data-dsl-detail-owner"]
              ? { role: "button", "data-dsl-detail-trigger": true, "aria-expanded": "false" }
              : {}),
            style: "--bl-span-bits:" + part.bits,
          },
        );
      });
      const rows = unit.parts.map((part) =>
        row(
          part.item,
          unit.carrier + " 内",
          part.bits + " b",
          key(part.kind, part.line),
          part.kind === "padding" ? " is-reserved" : "",
        ),
      );
      return el(
        "section",
        {
          class:
            "bl-packed-unit" +
            (index === ast.units.length - 1 && !ast.composes.length ? " bl-last-group" : ""),
        },
        [
          div("bl-layout-scroll", [
            div("bl-packed-canvas", [
              div("bl-unit-head", [
                span("xt-loc", [text("[" + unit.offset + "," + (unit.offset + unit.size) + ")")]),
                el("strong", {}, [text(unit.carrier)]),
                el("span", {}, [text(unit.size + " B / " + unit.size * 8 + " b · 逻辑位序")]),
              ]),
              div("bl-bit-layout bl-unit-register", [div("bl-bit-canvas", [registerMap(parts, ranges)])], {
                style: "--bl-word-bits:" + unit.size * 8,
                "data-bl-direction": "lsb-to-msb",
              }),
            ]),
          ]),
          tableScroll(
            unit.parts.map((part) => part.item),
            rows,
          ),
        ],
      );
    });
    const composes = ast.composes.length
      ? el("section", { class: "bl-compose" }, [
          div("bl-group-head", [text("逻辑重组")]),
          div("bl-layout-scroll", [
            div(
              "bl-compose-canvas",
              ast.composes.map((compose) => {
                const d = detail(compose.item, "compose");
                const refs = compose.refText.flatMap((ref, i) => [
                  ...(i ? [text(" · ")] : []),
                  el("code", { class: "bl-compose-ref" }, [inline(ref)]),
                ]);
                return div(
                  "bl-compose-row",
                  [
                    el("code", { class: "bl-compose-target" }, [inline(compose.targetText)]),
                    el("span", { "aria-hidden": "true" }, [text("←")]),
                    span("bl-compose-input", refs),
                    compose.item.ret ? span("xt-ret", [inline(compose.item.ret)]) : null,
                    compose.item.note ? span("xt-note", [inline(compose.item.note)]) : null,
                    span("bl-sources", [d.body]),
                  ],
                  d.attributes,
                );
              }),
              flags(ast.composes.map((compose) => compose.item)),
            ),
          ]),
        ])
      : null;
    return out.join([
      div("bl-abi", [
        el("strong", {}, [text("ABI 边界")]),
        el("span", {}, [inline(ast.abi)]),
        el("span", {}, [text("图中给出声明位宽与存储单元；单元内各位的排列方式随 ABI 和编译器而异。")]),
      ]),
      ...units,
      composes,
    ]);
  };
  // Allocate details in legacy reading order: fields first, then the total.
  const content = ast.mode === "bytes" ? bytes() : ast.mode === "bits" ? bits() : packed();
  const d = detail(ast.totalItem, "total");
  const total = div(
    "bl-total",
    [
      span("bl-total-label", [text("合计")]),
      span("bl-total-value", [text(ast.totalExpr + " " + ast.totalUnit)]),
      ast.totalItem.ret ? span("xt-ret", [inline(ast.totalItem.ret)]) : null,
      ast.totalItem.note ? span("xt-note", [inline(ast.totalItem.note)]) : null,
      d.body,
    ],
    d.attributes,
  );
  return div(
    "custom-block xt bytelayout bytelayout-" + ast.mode,
    [
      blockHeaderOutput(
        ast.heading,
        legends[ast.mode].map(([cls, label, description]) => [span(cls, [text(label)]), description]),
        out,
      ),
      div("bl-body", [content, total]),
      renderTailProse(ast.proses, (value) => proseOutput(value, out), out),
    ],
    { "data-bl-mode": ast.mode, "data-native-structure": "bytelayout" },
  );
}

export function renderBytelayoutModel(model) {
  return bytelayoutOutput(model, htmlOutput, createDocumentWebIdentities());
}
export function lowerBytelayoutWeb(model) {
  return bytelayoutOutput(model, hastOutput, createLocalWebIdentities());
}
