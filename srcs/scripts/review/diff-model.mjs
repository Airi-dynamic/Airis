import { parse } from "yaml";
import { diffLines } from "diff";
import { excerpt, splitSegments, fenceSources } from "./source.mjs";
import { applyRegions } from "./regions.mjs";
export { excerpt } from "./source.mjs";

function automatic(a, b) {
  const parts = diffLines(a.lines.map((l) => l + "\n").join(""), b.lines.map((l) => l + "\n").join(""), {
    timeout: 10000,
  });
  if (!parts) throw new Error("diff 计算超过 10 秒；请拆分解释单元");
  const rows = [];
  let i = 0,
    j = 0;
  for (let n = 0; n < parts.length; n++) {
    const part = parts[n];
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.count; k++) rows.push({ old: i++, new: j++, kind: "equal" });
      continue;
    }
    const removed = part.removed ? part.count : 0;
    const added = part.added ? part.count : parts[n + 1]?.added ? parts[++n].count : 0;
    for (let k = 0; k < Math.max(removed, added); k++)
      rows.push({
        old: k < removed ? i++ : null,
        new: k < added ? j++ : null,
        kind: k < removed && k < added ? "modified" : k < removed ? "deleted" : "added",
      });
  }
  return rows;
}
function validateArithmeticAlignment(block) {
  if (block.before.path && block.after.path && block.before.path !== block.after.path)
    throw new Error("arithmetic 只能比较同一文件；跨文件或搬移请使用 semantic");
  const oldRows = block.rows.filter((row) => row.old !== null);
  const newRows = block.rows.filter((row) => row.new !== null);
  const hasOldChange = oldRows.some((row) => row.beforeRole === "change");
  const hasNewChange = newRows.some((row) => row.afterRole === "change");
  if (!hasOldChange && !hasNewChange)
    throw new Error("arithmetic 范围没有真实变更；补充上下文请使用 source/context，不要冒充 diff");
  /* 只有一侧的 diff 表示纯新增或纯删除。如果其中夹入 manifest 证明
     没有变的行，便是报告把上下文误当整段新增/删除的典型错误。
     两侧均存在时不用 jsdiff 的行配对反推变更身份：大段移动会自然产生
     “上下文对空侧”或“变更对上下文”的算法行，颜色始终由 manifest
     的 beforeRole/afterRole 决定。 */
  if (!oldRows.length && newRows.some((row) => row.afterRole !== "change"))
    throw new Error("arithmetic 的纯新增范围包含未变更 after 上下文；请缩小范围或用 regions 表达上下文");
  if (!newRows.length && oldRows.some((row) => row.beforeRole !== "change"))
    throw new Error("arithmetic 的纯删除范围包含未变更 before 上下文；请缩小范围或用 regions 表达上下文");
}
export function diffModel(manifest, mode, value) {
  const { meta, segments } = splitSegments(value);
  const spec = parse(meta);
  if (!spec || !["arithmetic", "semantic"].includes(mode))
    throw new Error("diff 模式应为 arithmetic 或 semantic");
  if (spec.title !== undefined && typeof spec.title !== "string") throw new Error("diff title 必须是文本");
  if (
    (mode === "arithmetic" && spec.align !== undefined) ||
    (mode === "semantic" && (spec.before !== undefined || spec.after !== undefined))
  )
    throw new Error("arithmetic 使用 before/after；semantic 使用 align");
  if (!/^[a-z][a-z0-9-]*$/.test(spec.id ?? "")) throw new Error("diff id 必须是稳定的小写标识");
  const allowed = new Set(["id", "title", "before", "after", "align", "notes", "events", "regions"]);
  for (const key of Object.keys(spec)) if (!allowed.has(key)) throw new Error(`未知 diff 字段: ${key}`);
  const pairs = mode === "semantic" ? spec.align : [{ before: spec.before, after: spec.after }];
  if (!Array.isArray(pairs) || !pairs.length) throw new Error("diff 缺少对齐范围");
  const declared = pairs.flatMap((pair) => [
    { side: "before", spec: pair.before },
    { side: "after", spec: pair.after },
  ]);
  const sources = fenceSources(manifest, declared, segments);
  const blocks = pairs.map((pair) => {
    for (const k of Object.keys(pair))
      if (!["before", "after", "rows"].includes(k)) throw new Error(`未知对齐字段: ${k}`);
    const a = excerpt(sources, "before", pair.before),
      b = excerpt(sources, "after", pair.after);
    let rows;
    if (pair.rows) {
      if (mode !== "semantic" || !Array.isArray(pair.rows)) throw new Error("仅 semantic 接受显式 rows");
      const used = { old: new Set(), new: new Set() };
      rows = pair.rows.map(([old, next]) => {
        const values = {
          old: old === null ? null : old - a.start,
          new: next === null ? null : next - b.start,
        };
        for (const [key, source] of [
          ["old", a],
          ["new", b],
        ]) {
          const n = values[key];
          if (n === null) continue;
          if (!Number.isInteger(n) || n < 0 || n >= source.lines.length || used[key].has(n))
            throw new Error("rows 行号越界或重复");
          used[key].add(n);
        }
        if (old === null && next === null) throw new Error("对齐行不能两侧都为空");
        return {
          ...values,
          kind:
            old === null
              ? "added"
              : next === null
                ? "deleted"
                : a.lines[values.old] === b.lines[values.new]
                  ? "equal"
                  : "modified",
        };
      });
      if (used.old.size !== a.lines.length || used.new.size !== b.lines.length)
        throw new Error("显式 rows 必须覆盖指定片段的全部行");
    } else rows = automatic(a, b);
    return { before: a, after: b, rows };
  });
  applyRegions(manifest, sources, blocks, spec.regions);
  if (mode === "arithmetic") for (const block of blocks) validateArithmeticAlignment(block);
  const notes = spec.notes ?? [];
  if (!Array.isArray(notes)) throw new Error("notes 必须为列表");
  for (const note of notes)
    if (
      !["before", "after"].includes(note.side) ||
      !Number.isInteger(note.line) ||
      typeof note.text !== "string" ||
      !blocks.some(
        (b) =>
          b[note.side].path === note.file &&
          note.line >= b[note.side].start &&
          note.line < b[note.side].start + b[note.side].lines.length,
      )
    )
      throw new Error("行注释必须指向当前 diff 的真实行");
  const events = spec.events ?? [];
  if (!Array.isArray(events)) throw new Error("events 必须为列表");
  for (const event of events)
    if (!manifest.files.some((f) => f.id === event.file && f.events.includes(event.kind)))
      throw new Error(`无效文件事件: ${JSON.stringify(event)}`);
  const eventDetails = events.map((event) => {
    const f = manifest.files.find((f) => f.id === event.file);
    return {
      ...event,
      oldPath: f.oldPath,
      newPath: f.newPath,
      oldMode: f.before?.mode,
      newMode: f.after?.mode,
      oldHash: f.before?.hash,
      newHash: f.after?.hash,
    };
  });
  const mismatch = blocks.flatMap((block) =>
    ["before", "after"].flatMap((side) =>
      block[side].mismatch.map((line) => `${side}:${block[side].path}:L${line}`),
    ),
  );
  return {
    id: spec.id,
    title: spec.title ?? spec.id,
    mode,
    blocks,
    notes,
    events: eventDetails,
    mismatch,
    snapshot: manifest.id,
    version: 2,
  };
}
