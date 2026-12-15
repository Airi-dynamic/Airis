import { prepareTimelineIR } from "./timeline-ir.mjs";
import { sourceToggleOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { temporalLaneLabelOutput } from "./temporal-label.mjs";
import {
  blockHeaderOutput,
  KIND_CLS,
  textUnits,
  proseOutput,
} from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";

function legend(out, multi) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  const common = [
    [span("xt-ret", "状态/结论"), "事件完成后出现的状态变化或判定结果。"],
    [span("xt-note", "补充说明"), "事件的背景或补充条件。"],
    [span("lg-hotrow", "重点行"), "粉色标记指出关键事件。"],
  ];
  return multi
    ? [
        [
          out.element("span", { class: "tl-legend-lane" }, [out.element("i"), out.text("实例 B")]),
          "沿单条轨道查看同一参与者的事件顺序。",
        ],
        [span("tl-legend-event", "单轨事件"), "事件发生在当前参与者上。"],
        [span("tl-legend-shared", "跨轨共用事件"), "卡片横跨本次事件涉及的相邻轨道。"],
        ...common,
      ]
    : [
        [span("tl-t", "T0"), "标签标记时刻或阶段，行序表示事件先后。"],
        [span("xt-band", "阶段带"), "标出随后一段连续事件所属的阶段。"],
        [span("xt-cond", "若…"), "后续分支成立的条件。"],
        ...common,
      ];
}

/** Group simultaneous non-overlapping lane ranges, retaining authored order. */
function* groupTimelineLaneRows(rows) {
  let last = null;
  for (const row of rows) {
    const occupied =
      row.type === "event" &&
      last?.rows.some(
        (item) => row.start < item.start + item.laneSpan && item.start < row.start + row.laneSpan,
      );
    if (row.type === "event" && last?.type === "event" && last.label === row.label && !occupied)
      last.rows.push(row);
    else {
      if (last) yield last;
      last = { type: row.type, ...(row.type === "event" ? { label: row.label } : {}), rows: [row] };
    }
  }
  if (last) yield last;
}

function timelineOutput(value, out) {
  const model = prepareTimelineIR(value),
    { rows, lanes } = model,
    el = out.element;
  const inline = (value) => annotatedTextOutput(value, {}, out);
  const span = (cls, children, props = {}) => el("span", { class: cls, ...props }, children);
  const div = (cls, children, props = {}) => el("div", { class: cls, ...props }, children);
  const sources = (item) => {
    if (!item.tags.some((tag) => tag.file || tag.loc)) return null;
    const cell = (key, cls) =>
      span(
        "tl-cell " + cls,
        item.tags
          .map((tag) => tag[key])
          .filter(Boolean)
          .map((value) => span("xt-" + key, [out.text(value)])),
      );
    return span("tl-sources", [cell("file", "tl-files"), cell("loc", "tl-locs")]);
  };
  const cells = (item, text) =>
    out.join([
      span("tl-operation", [
        span("tl-cell tl-text", [text]),
        span("tl-cell tl-result", [item.ret ? span("xt-ret", [inline(item.ret)]) : null]),
      ]),
      span("tl-cell tl-note", [item.note ? span("xt-note", [inline(item.note)]) : null]),
      sources(item),
    ]);
  const markers = (item, bullet = true) => [
    item.hot ? span("xt-hot", [out.text("★")], { title: "重点", "aria-hidden": "true" }) : null,
    bullet && item.bullet ? span("xt-li", [out.text("•")], { "aria-hidden": "true" }) : null,
  ];
  const text = (item, { always = false, cls = KIND_CLS[item.kind], bullet = true } = {}) =>
    out.join([...markers(item, bullet), always || item.text.source ? span(cls, [inline(item.text)]) : null]);
  const detailOutput = (nodes, line, nestedClass) => {
    const pending = [{ nodes, index: 0, parts: [] }];
    while (pending.length) {
      const current = pending.at(-1);
      if (current.index === current.nodes.length) {
        const result = out.join(current.parts);
        pending.pop();
        if (!pending.length) return result;
        pending.at(-1).parts.push(div(nestedClass, [result]));
        continue;
      }
      const node = current.nodes[current.index++];
      current.parts.push(line(node.item));
      if (node.children.length) pending.push({ nodes: node.children, index: 0, parts: [] });
    }
  };
  const details = (nodes) =>
    detailOutput(
      nodes,
      (item) =>
        div("tl-detail tl-grid" + (item.hot ? " is-hot" : ""), [cells(item, text(item, { always: true }))]),
      "tl-sub",
    );
  const branchLine = (item) => {
    // The same explicit `label: event` notation as top-level moments remains
    // visible on the branch axis; annotations still belong to this item.
    const moment = /^(\S+?)[：:]\s+(.+)$/u.exec(item.text.source);
    const content = div("tl-branch-line tl-grid" + (item.hot ? " is-hot" : ""), [
      cells(
        item,
        moment ? out.join([...markers(item), span(KIND_CLS[item.kind], [inline(moment[2])])]) : text(item),
      ),
    ]);
    return moment ? div("tl-branch-event", [span("tl-branch-time", [inline(moment[1])]), content]) : content;
  };
  const branchKids = (nodes) => detailOutput(nodes, branchLine, "tl-branch-kids");
  const multiFlow = (item) => div("tl-multi-flow tl-grid", [cells(item, text(item))]);
  const multiDetails = (nodes) =>
    detailOutput(
      nodes,
      (item) => div("tl-multi-detail" + (item.hot ? " is-hot" : ""), [multiFlow(item)]),
      "tl-multi-sub",
    );
  const phase = (item) =>
    out.join([
      ...markers(item, false),
      item.text.source ? span("tl-phase-text", [inline(item.text)]) : null,
      item.ret ? span("xt-ret", [inline(item.ret)]) : null,
      item.note ? span("xt-note", [inline(item.note)]) : null,
      sources(item),
    ]);
  const containsSources = (nodes) => {
    const pending = [nodes[Symbol.iterator]()];
    while (pending.length) {
      const next = pending.at(-1).next();
      if (next.done) {
        pending.pop();
        continue;
      }
      const node = next.value;
      const item = node.it ?? node.item;
      if (item.tags.some((tag) => tag.file || tag.loc)) return true;
      if (node.children.length) pending.push(node.children[Symbol.iterator]());
    }
    return false;
  };
  const tail = renderTailProse(model.tail, (value) => proseOutput(value, out), out);
  const multi = model.mode === "multi";
  let labelUnits = 4;
  for (const row of rows) if (row.type === "event") labelUnits = Math.max(labelUnits, textUnits(row.label));
  const labelWidth = Math.max(52, Math.min(multi ? 180 : 220, Math.ceil(labelUnits * 7.2 + 18)));
  const head = div("xt-head", [
    blockHeaderOutput("事件时间线 · " + model.title, legend(out, multi), out),
    containsSources(rows) ? sourceToggleOutput(out) : null,
  ]);
  if (multi) {
    const minimumWidth = labelWidth + lanes.length * 260 + (lanes.length + 1) * 12 + 36;
    const rowOutput = Array.from(groupTimelineLaneRows(rows), (group) => {
      const row = group.rows[0];
      const extra = row.children.length ? div("tl-multi-details", [multiDetails(row.children)]) : null;
      if (group.type === "phase")
        return div("tl-multi-row", [div("tl-multi-global", [div("tl-multi-phase", [phase(row.it)]), extra])]);
      if (group.type === "global")
        return div("tl-multi-row", [div("tl-multi-global tl-multi-prose", [multiFlow(row.it), extra])]);
      const events = group.rows.map((event) => {
        const shared = event.laneSpan > 1;
        const laneLabel = shared
          ? `${lanes[event.start].label} 至 ${lanes[event.start + event.laneSpan - 1].label}共用事件 · ${event.label}`
          : `${lanes[event.start].label}事件 · ${event.label}`;
        return el(
          "article",
          {
            class: "tl-multi-event" + (shared ? " is-shared" : "") + (event.it.hot ? " is-hot" : ""),
            style: `grid-column:${event.start + 2}/span ${event.laneSpan}`,
            "data-tl-lanes": shared ? `${event.from}..${event.to}` : event.from,
            "aria-label": laneLabel,
          },
          [
            shared ? span("tl-shared-badge", [out.text(`${event.from}–${event.to} · 共用`)]) : null,
            div("tl-multi-main", [multiFlow(event.it)]),
            event.children.length ? div("tl-multi-details", [multiDetails(event.children)]) : null,
          ],
        );
      });
      return div("tl-multi-row tl-time-region", [
        span("tl-t tl-multi-t", [inline(row.labelText)]),
        ...events,
      ]);
    });
    return div(
      "custom-block xt timeline timeline-multi",
      [
        head,
        div("tl-scroll", [
          div("tl-multi-shell", [
            div("tl-lane-heads", [
              span("tl-lane-time-head", [out.text("TIME")]),
              ...lanes.map((lane) =>
                div(
                  "tl-lane-head",
                  [
                    el("code", {}, [out.text(lane.id)]),
                    el("span", {}, [
                      lane.item.note ? temporalLaneLabelOutput(lane.item, out) : inline(lane.labelText),
                    ]),
                  ],
                  { "data-tl-lane": lane.id },
                ),
              ),
            ]),
            div("tl-multi-body", [
              div(
                "tl-multi-lifelines",
                [el("span"), ...lanes.map((lane) => el("i", { "data-tl-lane-line": lane.id }))],
                { "aria-hidden": "true" },
              ),
              ...rowOutput,
            ]),
          ]),
        ]),
        tail,
      ],
      {
        style: `--tl-lanes:${lanes.length};--tl-label-width:${labelWidth}px;--tl-multi-width:${minimumWidth}px`,
        "data-native-structure": "timeline",
      },
    );
  }
  const contents = rows.flatMap((row) => {
    const item = row.it;
    if (row.type === "phase")
      return [
        div("tl-phase", [phase(item)]),
        row.children.length ? div("tl-phase-details", [details(row.children)]) : null,
      ];
    if (row.type === "branch")
      return div("tl-branch", [
        div("tl-branch-body", [
          branchLine(item),
          row.children.length ? div("tl-branch-kids", [branchKids(row.children)]) : null,
        ]),
      ]);
    if (row.type === "prose")
      return div("tl-moment tl-prose", [
        div("tl-main", [
          div("tl-head tl-grid", [cells(item, text(item, { always: true, cls: "xt-prose" }))]),
          row.children.length ? div("tl-details", [details(row.children)]) : null,
        ]),
      ]);
    return div("tl-moment tl-time-region" + (item.hot ? " is-hot" : ""), [
      row.label === "item"
        ? span("tl-t is-list-item", [out.text("•")], { "aria-label": "事件" })
        : span("tl-t", [inline(row.labelText)]),
      div("tl-main", [
        div("tl-head tl-grid", [cells(item, text(item, { cls: "xt-code", bullet: false }))]),
        row.children.length ? div("tl-details", [details(row.children)]) : null,
      ]),
    ]);
  });
  return div("custom-block xt timeline", [head, div("tl-scroll", [div("tl-body", contents)]), tail], {
    style: `--tl-label-width:${labelWidth}px;--tl-label-center:${labelWidth / 2}px`,
    "data-native-structure": "timeline",
  });
}

export function renderTimelineModel(model) {
  return timelineOutput(model, htmlOutput);
}
export function lowerTimelineWeb(model) {
  return timelineOutput(model, hastOutput);
}
