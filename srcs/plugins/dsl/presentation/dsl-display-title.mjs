import { annotatedTextOutput } from "../syntax/dsl-inline.mjs";

const kinds = {
  事件模型: "EVENT MODEL",
  事件时间线: "CHRONOLOGY",
  时间区间图: "INTERVALS",
  参与者时序图: "SEQUENCE",
  调用树: "CALL TREE",
  数值标尺: "SCALE",
  时间线图: "CHRONOLOGY",
  线性流程图: "FLOW",
  甘特图: "GANTT",
  象限图: "QUADRANT",
  事件建模图: "EVENT MODEL",
  时间约束图: "INTERVALS",
  鱼骨图: "FISHBONE",
  结构交互图: "STRUCTURE",
  链: "FLOW",
  布局: "BYTE LAYOUT",
  拓扑图: "TOPOLOGY",
  文件结构: "FILE TREE",
  所有权: "OWNERSHIP",
  调用链: "CALL TREE",
  时间轴: "CHRONOLOGY",
  比较表: "TABLE",
  数学矩阵: "MATH MATRIX",
  矩阵: "MATH MATRIX",
  泳道: "SEQUENCE",
  量规: "SCALE",
  状态机: "STATE MACHINE",
  拓扑: "TOPOLOGY",
  流程图: "FLOW",
  字节布局: "BYTE LAYOUT",
  位布局: "BIT LAYOUT",
};

export function blockTitleOutput(head, out) {
  const { title, displayHead, kind } = displayBlockTitle(head);
  return {
    title,
    children: [
      out.element("span", { class: "cb-head-text" }, [
        annotatedTextOutput(displayHead, { role: head.role ?? "code" }, out),
      ]),
      kind
        ? out.element("span", { class: "cb-type-watermark", "data-search-ignore": true }, [out.text(kind)])
        : null,
    ],
  };
}

/** Project authored titles without mutating domain IR or its identity. */
export function displayBlockTitle(head) {
  const raw = typeof head === "string" ? head : head.source;
  const prefix = Object.keys(kinds).find((kind) => raw.startsWith(kind + " · "));
  const title = prefix ? raw.slice(prefix.length + 3) : raw;
  return { title, displayHead: prefix ? title : head, kind: prefix ? kinds[prefix] : null };
}
