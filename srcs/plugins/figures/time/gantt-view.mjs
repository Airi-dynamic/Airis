import { diagramViewOutput } from "../relations/diagram.mjs";
import { compileAnnotatedText, annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import {
  figureTime,
  figureDuration,
  figureTicks,
  figureTimeTick,
} from "../../../src/shared/figures/figure-time.mjs";
import { figureCounterBounds } from "../../../src/shared/figures/figure-counter.mjs";
import { ganttOverviewOutput } from "./gantt-overview.mjs";

/** Gantt semantics enter the ordinary native record directories. Dependencies
 * and samples have individual addresses; no task/sample JSON is duplicated in
 * the browser controller. Original IR validation remains the admission owner. */
export function ganttViewOutput(model, out, allocate) {
  const code = (value) => compileAnnotatedText(value, { role: "prose" }),
    empty = code(""),
    unit = model.config.unit,
    fmt = (value) => figureTime(value, unit),
    duration = (value) => figureDuration(value, unit),
    used = new Set(model.nodes.map((node) => node.id)),
    generated = (prefix) => {
      let id = prefix;
      while (used.has(id)) id += ":";
      used.add(id);
      return id;
    },
    nodes = [],
    groups = [],
    edges = [],
    colors = { running: "overview", waiting: "warning", blocked: "failure", io: "source" },
    states = { running: "执行", waiting: "等待", blocked: "阻塞", io: "I/O", milestone: "里程碑" },
    tracks = model.nodes.filter((node) => node.type === "track"),
    fallback = generated("@gantt-unassigned"),
    depths = new Map(),
    stats = new Map(
      [...tracks.map((track) => track.id), fallback].map((id) => [
        id,
        { count: 0, start: Infinity, end: -Infinity },
      ]),
    );
  let min = Infinity,
    max = -Infinity;
  for (const node of model.nodes) {
    if (node.type === "task" || node.type === "milestone") {
      min = Math.min(min, node.start);
      max = Math.max(max, node.end);
      const track = stats.get(node.attributes.track || fallback);
      track.count++;
      track.start = Math.min(track.start, node.start);
      track.end = Math.max(track.end, node.end);
    } else if (node.type === "counter")
      for (const sample of node.samples) {
        min = Math.min(min, sample.time);
        max = Math.max(max, sample.time);
      }
  }
  max = Math.max(min + 1, max);
  for (const track of tracks.toReversed())
    if (track.parent) {
      const own = stats.get(track.id),
        parent = stats.get(track.parent);
      parent.count += own.count;
      parent.start = Math.min(parent.start, own.start);
      parent.end = Math.max(parent.end, own.end);
    }
  const track = (value, ordinal) => {
    const depth = value.parent ? depths.get(value.parent) + 1 : 0,
      summary = stats.get(value.id);
    depths.set(value.id, depth);
    groups.push({
      id: value.id,
      label: value.label,
      attributes: { ...value.annotations, ...value.attributes },
      nativeClass: "gn-track",
      timing: {
        kind: "track",
        ordinal,
        depth,
        count: summary.count,
        ...(summary.count ? { start: summary.start, end: summary.end } : {}),
        ...(value.parent ? { parent: value.parent } : {}),
      },
    });
    if (summary.count)
      groups.push({
        id: generated("@gantt-summary:" + value.id),
        label: empty,
        attributes: { sources: [], color: value.attributes.color || "neutral" },
        nativeClass: "tm-bar gn-summary",
        timing: { kind: "summary", point: value.id, start: summary.start, end: summary.end },
      });
  };
  tracks.forEach(track);
  if (model.nodes.some((node) => ["task", "milestone"].includes(node.type) && !node.attributes.track))
    track(
      { id: fallback, label: code(tracks.length ? "未分轨任务" : "执行任务"), attributes: { sources: [] } },
      tracks.length,
    );
  for (const [ordinal, node] of model.nodes.entries()) {
    if (node.type === "track") continue;
    if (node.type === "counter") {
      const bounds = figureCounterBounds(node.samples),
        counterUnit = node.attributes.metric_unit || "值";
      groups.push({
        id: node.id,
        label: node.label,
        attributes: { ...node.annotations, ...node.attributes },
        nativeClass: "gn-counter",
        labelClass: "gn-counter-register",
        timing: {
          kind: "counter",
          ordinal,
          low: bounds.low,
          high: Math.max(bounds.low + 1, bounds.high),
          counterUnit,
          start: nodes.length,
          count: node.samples.length,
        },
      });
      groups.push({
        id: generated("@gantt-counter-plot:" + node.id),
        label: empty,
        attributes: { sources: [] },
        nativeClass: "gn-counter-plot",
        searchIgnore: true,
        timing: { kind: "counter-plot", point: node.id },
      });
      for (const [index, sample] of node.samples.entries())
        nodes.push({
          id: generated("@gantt-sample:" + node.id + ":" + sample.time),
          label: code(`${fmt(sample.time)} = ${sample.value} ${counterUnit}`),
          attributes: { sources: [], color: node.attributes.color || "source" },
          details: [],
          hot: false,
          nativeClass: "gn-sample",
          timing: {
            kind: "sample",
            ordinal: index,
            parent: node.id,
            time: sample.time,
            value: sample.value,
            counterUnit,
          },
        });
      continue;
    }
    const state =
      node.type === "milestone" || node.start === node.end ? "milestone" : node.attributes.state || "running";
    groups.push({
      id: generated("@gantt-task-key:" + node.id),
      label: node.label,
      identityId: node.id,
      identityTitle: `${node.id} · ${node.label.source} · ${states[state]} · ${duration(node.end - node.start)}`,
      identityPredecessors: node.after,
      attributes: { sources: [], color: node.attributes.color || colors[state] || colors.running },
      nativeClass: "gn-task-key",
      identityState: states[state],
      identityDuration: duration(node.end - node.start),
      identityBudget: node.budget === undefined ? null : "预算 " + duration(node.budget),
      timing: { kind: "task-key", point: node.id },
    });
    nodes.push({
      id: node.id,
      label: node.label,
      attributes: {
        ...node.annotations,
        ...node.attributes,
        color: node.attributes.color || colors[state] || colors.running,
        note: code(
          `${node.id} · ${states[state]} · 持续 ${duration(node.end - node.start)}；原始区间：${fmt(node.start)}–${fmt(node.end)}${node.after.length ? "；前置：" + node.after.join("、") : ""}${node.budget === undefined ? "" : "；预算：" + duration(node.budget)}${node.annotations.note?.source ? "；" + node.annotations.note.source : ""}`,
        ),
      },
      details: [],
      hot: false,
      nativeClass: "gn-task" + (state === "milestone" ? " gn-milestone" : ""),
      predecessors: node.after,
      startLabel: unit === "date" ? fmt(node.start) : String(node.start),
      endLabel: unit === "date" ? fmt(node.end) : String(node.end),
      timeLabel: `${node.id} · ${states[state]}`,
      timing: {
        kind: node.type,
        ordinal,
        parent: node.attributes.track || fallback,
        start: node.start,
        end: node.end,
        state,
        ...(node.budget === undefined ? {} : { budget: node.budget }),
      },
    });
    for (const source of node.after)
      edges.push({
        id: generated("@gantt-dependency:" + source + ":" + node.id),
        source,
        target: node.id,
        label: empty,
        relationText: code("前置任务"),
        arrow: "->",
        kind: "normal",
        hot: false,
        attributes: { sources: [] },
      });
  }
  const axisId = generated("@gantt-axis");
  groups.push({
    id: generated("@gantt-time-plot"),
    label: empty,
    attributes: { sources: [] },
    nativeClass: "gn-time-plot",
    searchIgnore: true,
    timing: { kind: "time-plot" },
  });
  groups.push({
    id: axisId,
    label: code("资源 / 任务 · " + (unit === "date" ? "UTC 日期" : unit)),
    attributes: { sources: [] },
    nativeClass: "tm-caption",
    timing: { kind: "axis", min, max, unit },
  });
  const ticks = figureTicks(min, max, unit);
  groups.push(
    ...Array.from({ length: 7 }, (_, ordinal) => ({
      id: generated("@gantt-tick:" + ordinal),
      label: code(ticks[ordinal] === undefined ? "" : figureTimeTick(ticks[ordinal], unit)),
      attributes: { sources: [] },
      nativeClass: "tm-caption",
      searchIgnore: true,
      timing: { kind: "tick", time: ticks[ordinal] ?? min, ordinal },
    })),
  );
  return diagramViewOutput(
    {
      id: allocate("figure", "gantt"),
      domain: "gantt",
      nativeClass: "gn-figure tm-figure",
      profile: "topology",
      direction: "right",
      title: model.title,
      heading: code("甘特图 · " + model.title),
      nodes,
      groups,
      edges,
    },
    out,
    allocate,
    {
      nodeKey: false,
      nodeTabindex: 0,
      memberBrowser: "查看任务与采样",
      beforeToolbar: ganttOverviewOutput(model, min, max, out),
      rootAttributes: {
        "data-gn-min": min,
        "data-gn-max": max,
        "data-gn-unit": unit,
        "data-gn-axis": axisId,
      },
      toolbarItems: [
        ...[
          ["range", "时间选区"],
          ["all", "完整范围"],
          ["locate", "定位所选"],
          ["dependencies", "强调前置"],
        ].map(([action, label]) =>
          out.element(
            "button",
            {
              type: "button",
              class: "tb-btn",
              "data-gn-action": action,
              ...(action === "dependencies" ? { "aria-pressed": "false" } : {}),
              ...(action === "locate" ? { disabled: true } : {}),
            },
            [out.text(label)],
          ),
        ),
        out.element("span", { "data-gn-range": true, "data-search-ignore": true }, [
          out.text(fmt(min) + " — " + fmt(max)),
        ]),
      ],
      nodeDetailSurface: (node) => ["task", "milestone"].includes(node.timing.kind),
      groupDetailInline: (group) => group.timing.kind === "counter",
      groupLabel: (group) =>
        group.timing.kind === "track"
          ? [
              out.element(
                "button",
                {
                  type: "button",
                  class: "gn-track-toggle",
                  "data-gn-fold": group.id,
                  "aria-expanded": "true",
                },
                [
                  out.element("span", { class: "gn-disclosure", "aria-hidden": "true" }, []),
                  out.element("span", { class: "gn-identity-name" }, [
                    annotatedTextOutput(group.label, {}, out),
                  ]),
                  out.element("small", { class: "gn-identity-meta" }, [out.text(group.timing.count + " 段")]),
                ],
              ),
            ]
          : group.timing.kind === "task-key"
            ? [
                out.element(
                  "button",
                  {
                    type: "button",
                    class: "gn-task-register",
                    "data-gn-select-task": group.identityId,
                    title: group.identityTitle,
                  },
                  [
                    out.element("span", { class: "gn-task-name" }, [
                      annotatedTextOutput(group.label, {}, out),
                    ]),
                    out.element("span", { class: "gn-task-duration" }, [out.text(group.identityDuration)]),
                    group.identityPredecessors.length
                      ? out.element("span", { class: "gn-dependency-list" }, [
                          out.text("← " + group.identityPredecessors.join("、")),
                        ])
                      : null,
                  ],
                ),
              ]
            : group.timing.kind === "counter"
              ? [
                  out.element("span", { class: "gn-identity-name" }, [
                    annotatedTextOutput(group.label, {}, out),
                  ]),
                  out.element("small", { class: "gn-identity-meta" }, [out.text(group.timing.counterUnit)]),
                ]
              : [annotatedTextOutput(group.label, {}, out)],
      nodeBody: (node, detail) =>
        node.timing.kind === "sample"
          ? [out.element("span", { class: "gn-sample-value" }, [annotatedTextOutput(node.label, {}, out)])]
          : [
              node.timing.state === "milestone"
                ? out.element("span", { class: "gn-milestone-mark", "aria-hidden": "true" }, [])
                : null,
              out.element("span", { class: "dg-node-label gn-bar-label", "aria-label": node.label.source }, [
                out.text(node.timeLabel),
              ]),
              detail.body,
            ],
      legend: [
        [out.text("资源轨道"), "沿资源轨道比较任务。重叠的时间条表示任务同时进行。"],
        [out.text("任务"), "时间条标出任务起止。选择任务可查看状态、持续时间、预算和源码。"],
        [out.text("依赖与采样"), "展开左侧任务行查看前置任务。点击指标曲线查看采样时刻和值。"],
      ],
    },
  );
}
