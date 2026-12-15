import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { prepareSwimlaneIR } from "./swimlane-ir.mjs";
import { dslDetailIconOutput } from "../../../src/shared/dsl/dsl-detail-control.mjs";
import { detailOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { dslArrowOutput } from "../../dsl/presentation/dsl-icons.mjs";
import { messageArrow } from "../../../src/shared/dsl/dsl-svg-geometry.mjs";
import { dslGlyphOutput } from "../../dsl/presentation/dsl-glyphs.mjs";
import { participantRoles } from "../../../src/shared/dsl/dsl-participant.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { temporalLaneLabelOutput } from "../time/temporal-label.mjs";
import {
  proseOutput,
  blockHeaderOutput,
  KIND_CLS,
  textUnits,
} from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";

function swimlaneLegend(out) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    [dslArrowOutput("normal", "lg-arrow", out), "同步调用，箭头从发起者指向接收者。"],
    [dslArrowOutput("rpc", "lg-arrow lg-rpc", out), "跨进程调用或重点交接。"],
    [dslArrowOutput("async", "lg-arrow lg-async", out), "异步投递、回调或返回消息。"],
    [span("sw-step", "动作"), "参与者在自身轨道内执行的动作。"],
    [span("sw-note", "// 背景"), "与当前步骤相关的图外事件或背景。"],
    [span("sw-state", "{k:v}"), "此处可观察的共享数据或局部状态。"],
    [span("lg-sw-loop", "循环片段"), "框内事件按条件重复。退出条件在右下角。"],
    [span("sw-phase", "阶段"), "从此处开始进入下一个阶段。"],
    [span("sw-gap-dot", "⋮"), "前后事件之间省略了一段过程。"],
    [span("sw-step is-hot", "重点"), "粉色标记指出关键交互。"],
    [
      out.element("span", { class: "dsl-detail-demo", "aria-hidden": "true" }, [dslDetailIconOutput(out)]),
      readerCopy.detailHelp,
    ],
    [span("xt-ret", "结果"), "动作执行后的返回值、判定或状态变化。"],
  ];
}

function swimlaneSizing(lanes, events) {
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const itemUnits = (item) => Math.max(textUnits(item?.text.source), textUnits(item?.ret?.source));
  const widths = lanes.map((lane) => clamp(Math.ceil(itemUnits(lane.name) * 7 + 80), 172, 260));
  const widenLane = (lane, item) => {
    widths[lane] = Math.max(widths[lane], clamp(Math.ceil(itemUnits(item) * 6.5 + 44), 136, 232));
  };
  const widenSpan = (src, dst, item) => {
    const lo = Math.min(src, dst),
      hi = Math.max(src, dst),
      count = hi - lo + 1;
    const needed = clamp(Math.ceil(itemUnits(item) * 6.6 + 74), 156, 540);
    const available = widths.slice(lo, hi + 1).reduce((sum, width) => sum + width, 0) + (count - 1) * 10;
    let deficit = Math.max(0, needed - available);
    while (deficit > 0) {
      const growable = [];
      for (let lane = lo; lane <= hi; lane++) if (widths[lane] < 232) growable.push(lane);
      if (!growable.length) break;
      const share = Math.max(1, Math.ceil(deficit / growable.length));
      for (const lane of growable) {
        const growth = Math.min(share, 232 - widths[lane], deficit);
        widths[lane] += growth;
        deficit -= growth;
      }
    }
  };
  const walk = (list) => {
    for (const event of list) {
      if (event.kind === "loop") walk(event.events);
      else if (["step", "note", "state"].includes(event.kind)) widenLane(event.lane, event.item);
      else if (event.kind === "msg") widenSpan(event.src, event.dst, event.item);
    }
  };
  walk(events);
  return {
    widths,
    tracks: widths.map((width) => `${width}px`).join(" "),
    minWidth: widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * 10 + 32,
  };
}

function swimlaneOutput(value, out, allocate) {
  const model = prepareSwimlaneIR(value),
    { lanes, events, title } = model;
  const ncol = lanes.length,
    sizing = swimlaneSizing(lanes, events),
    el = out.element;
  const inline = (text) => annotatedTextOutput(text, {}, out);
  const span = (cls, children, props = {}) => el("span", { class: cls, ...props }, children);
  const div = (cls, children, props = {}) => el("div", { class: cls, ...props }, children);
  const tip = (annotations) => {
    const detail = detailOutput(annotations, "swimlane-detail", out, allocate);
    return { ...detail, cls: Object.keys(detail.attributes).length ? " has-detail" : "" };
  };
  const chip = (item, role = "", comment = false) => {
    const textRole = comment ? { "data-dsl-text-role": "comment" } : {};
    const parts = [
      role ? span("sw-kind", [out.text(role)], { "aria-hidden": "true" }) : null,
      item.hot ? span("xt-hot", [out.text("★")], { title: "重点", "aria-hidden": "true" }) : null,
      span(KIND_CLS[item.kind], [inline(item.text)], textRole),
    ];
    return out.join([
      item.text.source || role || item.hot ? span("sw-action", parts) : null,
      item.ret ? span("sw-outcome xt-ret", [inline(item.ret)], textRole) : null,
      item.note ? span("sw-explanation xt-note", [inline(item.note)]) : null,
    ]);
  };
  const structural = (item, cls, prefix = "", props = {}, tag = "span") => {
    const detail = tip({ sources: item.annotations.sources });
    return el(tag, { class: cls + detail.cls, ...detail.attributes, ...props }, [
      out.text(prefix),
      proseOutput({ ...item, note: null, file: "", loc: "", tags: [] }, out),
      item.note ? span("sw-label-note", [inline(item.note)]) : null,
      detail.body,
    ]);
  };
  const laneNames = lanes.map((lane) => lane.name.text.source);
  const laneLabel = (lane) => `泳道：${laneNames[lane] || lane + 1}`;
  const loopSpans = new Map();
  const participantSpan = (entries) => {
    let lo = ncol - 1,
      hi = 0;
    for (const event of entries) {
      let first = 0,
        last = ncol - 1;
      if (event.kind === "loop") {
        const span = participantSpan(event.events);
        loopSpans.set(event, span);
        first = span.lo;
        last = span.hi;
      } else if (event.kind === "msg") {
        first = Math.min(event.src, event.dst);
        last = Math.max(event.src, event.dst);
      } else if (["step", "note", "state"].includes(event.kind)) {
        first = last = event.lane;
      }
      // Phase, prose and gap rows describe the complete sequence.
      lo = Math.min(lo, first);
      hi = Math.max(hi, last);
    }
    return { lo, hi };
  };
  participantSpan(events);
  const laneWidths = (from, to) =>
    [
      ...Array.from({ length: to - from }, (_, index) => `var(--sw-lane-${from + index})`),
      `${(to - from) * 10}px`,
    ].join(" + ");
  const renderEvents = (list, depth = 0) =>
    list.map((event) => {
      if (event.kind === "loop") {
        const { lo, hi } = loopSpans.get(event);
        return div(
          "sw-loop",
          [
            structural(event.title, "sw-loop-tag", event.mode === "when" ? "if · " : "loop · "),
            div("sw-loop-body", renderEvents(event.events, depth + 1)),
            event.exit.text.source || event.exit.tags.length ? structural(event.exit, "sw-loop-exit") : null,
          ],
          {
            "data-sw-lo": lo,
            "data-sw-hi": hi,
            style:
              `--sw-loop-depth:${depth};--sw-loop-inset:${Math.min(depth * 16, 72)}px;` +
              `--sw-loop-left:calc(${laneWidths(0, lo)} + var(--sw-loop-inset));` +
              `--sw-loop-right:calc(${laneWidths(hi + 1, ncol)} + var(--sw-loop-inset))`,
          },
        );
      }
      if (event.kind === "gap")
        return div("sw-r sw-gap", [
          ...lanes.map(() => span("sw-gap-dot", [out.text("⋮")], { "aria-hidden": "true" })),
          event.label.text.source || event.label.tags.length ? structural(event.label, "sw-gap-label") : null,
        ]);
      if (event.kind === "prose")
        return div("sw-r", [
          div("sw-prose", [structural(event.label, "sw-prose-label")], { style: "grid-column:1/-1" }),
        ]);
      if (event.kind === "phase")
        return div("sw-r", [structural(event.title, "sw-phase", "", { style: "grid-column:1/-1" }, "div")]);
      if (["note", "step", "state"].includes(event.kind)) {
        const cls = event.kind === "note" ? "sw-note" : event.kind === "state" ? "sw-state" : "sw-step";
        const detail = tip(event.item.annotations);
        return div("sw-r", [
          div(
            cls + (event.item.hot ? " is-hot" : "") + detail.cls,
            [
              el("i", { class: "sw-owner-stem", "aria-hidden": "true" }),
              chip(event.item, event.kind === "state" ? "状态" : "", event.kind === "note"),
              detail.body,
            ],
            {
              "data-sw-lane": event.lane,
              tabindex: "0",
              role: "group",
              "aria-label": laneLabel(event.lane),
              ...detail.attributes,
              style: `grid-column:${event.lane + 1}`,
            },
          ),
        ]);
      }
      const lo = Math.min(event.src, event.dst),
        hi = Math.max(event.src, event.dst);
      const cls = [
        "sw-msg",
        event.arrow === "=>" ? "sw-rpc" : event.arrow === "-->" ? "sw-async" : "sw-sync",
        event.dst < event.src ? "sw-rtl" : "sw-ltr",
      ].join(" ");
      const detail = tip(event.item.annotations);
      const role = event.arrow === "=>" ? "RPC" : "";
      const length =
        sizing.widths.slice(lo, hi + 1).reduce((sum, width) => sum + width, 0) +
        (hi - lo) * 10 -
        (sizing.widths[lo] + sizing.widths[hi]) / 2;
      const rtl = event.dst < event.src,
        from = rtl ? length : 0,
        to = rtl ? 0 : length;
      const kind = event.arrow === "=>" ? "rpc" : event.arrow === "-->" ? "async" : "normal";
      const messageRole = kind === "async" ? "虚线消息" : role || "消息";
      const arrow = messageArrow(kind, from, to);
      return div("sw-r", [
        div(
          cls,
          [
            el(
              "svg",
              {
                class: "sw-line",
                "data-sw-lo": lo,
                "data-sw-hi": hi,
                "data-sw-kind": kind,
                "data-sw-direction": rtl ? "rtl" : "ltr",
                viewBox: `0 0 ${Math.max(1, length)} 14`,
                "aria-hidden": "true",
              },
              [
                el("path", { class: "sw-arrow-body", d: arrow.body }),
                el("path", { class: "sw-arrow-dash", d: arrow.dash }),
              ],
            ),
            span(
              "sw-mlabel" + (event.item.hot ? " is-hot" : "") + detail.cls,
              [chip(event.item, role), detail.body],
              {
                tabindex: "0",
                role: "group",
                "aria-label": `${messageRole}：${laneNames[event.src] || event.src + 1} → ${laneNames[event.dst] || event.dst + 1}`,
                ...detail.attributes,
              },
            ),
          ],
          {
            "data-sw-src": event.src,
            "data-sw-dst": event.dst,
            style: `grid-column:${lo + 1}/${hi + 2};--nspan:${hi - lo + 1};--sw-line-start:calc(var(--sw-lane-${lo}) * 0.5);--sw-line-end:calc(var(--sw-lane-${hi}) * 0.5)`,
          },
        ),
      ]);
    });
  return div(
    "custom-block xt swimlane",
    [
      blockHeaderOutput("参与者时序图 · " + title, swimlaneLegend(out), out),
      div("sw-scroll", [
        div("sw-grid", [
          div(
            "sw-heads",
            lanes.map((lane, index) =>
              div(
                "sw-lane-head",
                [
                  span("sw-lane-card", [
                    span("sw-lane-emblem", [dslGlyphOutput(lane.role ?? "participant", "", out)]),
                    span("sw-lane-identity", [
                      lane.role ? span("sw-lane-role", [out.text(participantRoles[lane.role])]) : null,
                      span("sw-lane-name", [temporalLaneLabelOutput(lane.name, out)]),
                    ]),
                  ]),
                ],
                {
                  "data-sw-lane": index,
                  ...(lane.role ? { "data-participant-role": lane.role } : {}),
                },
              ),
            ),
          ),
          div("sw-body", [
            div(
              "sw-lifelines",
              lanes.map((_, index) => el("i", { class: "sw-lifeline", "data-sw-lane": index })),
              { "aria-hidden": "true" },
            ),
            ...renderEvents(events),
          ]),
        ]),
      ]),
      renderTailProse(model.proses, (text) => proseOutput(text, out), out),
    ],
    {
      "data-sw-base": sizing.widths.join(","),
      style:
        `--sw-cols:${ncol};--sw-tracks:${sizing.tracks};--sw-min-width:${sizing.minWidth}px;` +
        sizing.widths.map((width, index) => `--sw-lane-${index}:${width}px`).join(";"),
    },
  );
}

export function renderSwimlaneModel(model) {
  return swimlaneOutput(model, htmlOutput);
}
export function lowerSwimlaneWeb(model) {
  return swimlaneOutput(model, hastOutput, createLocalWebIdentities());
}
