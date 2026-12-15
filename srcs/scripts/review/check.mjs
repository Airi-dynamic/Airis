import { diffModel } from "./diff-model.mjs";
import { contextForDiff } from "./context.mjs";
import { excerpt, inlineSources, sourceModel } from "./source.mjs";
import { ranges, textLines, requiresNote } from "./manifest.mjs";
export { ranges } from "./manifest.mjs";
import { parseStructuredSection } from "../../plugins/sections/structured-document-model.mjs";

export { requiresNote } from "./manifest.mjs";

/** 清单里该侧该文件的行数账本；不在这里的文件说明作者写了个不存在的坐标。 */
function endpointOf(manifest, side, p) {
  for (const f of manifest.files) if ((side === "before" ? f.oldPath : f.newPath) === p) return f[side];
  for (const c of manifest.context) if (c.path === p) return c[side];
  return null;
}
/**
 * 证据行必须落在清单记录的真实文件里。Context 讲的是块外背景，引用的源码通常不
 * 属于本单元摘抄，因此这里核对的是清单里的文件行数账本 —— 坐标编不出来就行。
 */
function validateEvidence(manifest, context, report) {
  for (const line of context.split("\n").filter((line) => /^\s*@source:/.test(line))) {
    const match =
      /^\s*@source:\s*(before|after):([^\s:]+):((?:L\d+(?:-L?\d+)?)(?:,L?\d+(?:-L?\d+)?)*)\s*(?:[—–].*)?$/.exec(
        line,
      );
    if (!match) {
      report(`无效来源（需要 before: 或 after: 和真实行号）: ${line.trim()}`);
      continue;
    }
    const [, side, p, parts] = match;
    const endpoint = endpointOf(manifest, side, p);
    if (!endpoint) {
      report(`来源指向清单外的文件: ${side}:${p}`);
      continue;
    }
    for (const range of parts.split(",")) {
      const bound = /^L?(\d+)(?:-L?(\d+))?$/.exec(range);
      const start = Number(bound[1]),
        end = Number(bound[2] ?? bound[1]);
      if (start < 1 || end < start) report(`无效来源行号: ${side}:${p}:L${range}`);
      else if (end > endpoint.lines)
        report(`来源超出文件行数: ${side}:${p}:L${range}，该侧共 ${endpoint.lines} 行`);
    }
  }
}

/** Whole-document coverage is always recomputed; only pure unit models may be reused. */
export function analyzeReviewTree(tree, manifest, file, { onModel, modelFor } = {}) {
  const errors = [],
    models = [],
    seen = new Set(),
    coverage = new Set(),
    annotations = new Set(),
    derivedRequiredNotes = new Set(),
    events = new Set();
  const push = (node, message) => errors.push({ file, line: node?.position?.start?.line ?? 1, message });
  const nodes = tree.children;
  const bindings = new Map();
  for (const node of nodes)
    if (node.type === "code" && node.lang === "context") {
      const id = /^(?:diff|source-ref):\s*(\S+)\s*$/m.exec(node.value)?.[1];
      if (id) {
        const owners = bindings.get(id) ?? [];
        owners.push(node);
        bindings.set(id, owners);
      }
    }
  for (const [id, owners] of bindings)
    if (owners.length > 1) for (const owner of owners) push(owner, `Context 绑定必须唯一: ${id}`);
  let section = null,
    sectionAt = -1;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type === "heading") {
      section = null;
      sectionAt = i;
    }
    if (node.type === "code" && node.lang === "section" && String(node.meta ?? "").trim() !== "title") {
      sectionAt = i;
      try {
        section = parseStructuredSection(node);
      } catch (e) {
        section = null;
        push(node, e.message);
      }
    }
    // 手写的辅助源码：坐标由紧邻 context 的 source/lines 给出，逐行摘要仍要能对上。
    if (
      node.type === "code" &&
      !["context", "diff", "source"].includes(node.lang) &&
      nodes[i - 1]?.lang === "context" &&
      /^source:/m.test(nodes[i - 1].value)
    ) {
      const c = nodes[i - 1],
        p = /^source:\s*(before|after):(.+)$/m.exec(c.value),
        lines = /^lines:\s*(L?\d+(?:-L?\d+)?)\s*$/m.exec(c.value);
      if (!p || !lines) push(c, "补充源码需要明确 before:/after: 与连续 lines，或使用 source before/after");
      else
        try {
          const spec = `${p[2].trim()}:${lines[1].startsWith("L") ? lines[1] : "L" + lines[1]}`;
          const ref = excerpt(inlineSources(manifest, p[1], spec, textLines(node.value)), p[1], spec);
          if (ref.mismatch.length) push(node, `补充源码与清单不符: ${ranges(ref.mismatch)}`);
        } catch (e) {
          push(c, e.message);
        }
      if (!section?.symbols?.length) push(node, "补充源码缺少带 symbol 的所属 section DSL");
      if (!nodes.slice(sectionAt + 1, i - 1).some((n) => n.type === "paragraph"))
        push(node, "补充源码缺少前导正文");
      if (nodes[i + 1]?.type !== "paragraph") push(node, "补充源码后缺少连续正文");
    }
    if (node.type !== "code" || !["diff", "source"].includes(node.lang) || !node.meta) continue;
    try {
      const parsed = modelFor
        ? modelFor(node)
        : (node.lang === "source" ? sourceModel : diffModel)(
            manifest,
            node.meta.trim().toLowerCase(),
            node.value,
          );
      const model = { ...parsed, document: file };
      if (seen.has(model.id)) throw new Error(`重复 diff id: ${model.id}`);
      seen.add(model.id);
      const context = nodes[i - 1];
      if (!section) push(node, "源码单元缺少所属 section DSL");
      else if (!section.symbols?.length) push(node, "源码单元的 section 缺少可检索 symbol");
      if (!nodes.slice(sectionAt + 1, i - 1).some((n) => n.type === "paragraph"))
        push(node, "源码单元缺少前导正文");
      if (
        context?.type !== "code" ||
        context.lang !== "context" ||
        !new RegExp(`^(?:diff|source-ref):\\s*${model.id}\\s*$`, "m").test(context.value)
      )
        push(node, "源码前需要绑定同一 id 的 context");
      else
        try {
          contextForDiff(context.value, model);
          validateEvidence(manifest, context.value, (m) => push(context, m));
        } catch (e) {
          push(context, e.message);
        }
      if (nodes[i + 1]?.type !== "paragraph") push(node, "源码后缺少连续的可见解释正文");
      for (const ref of model.mismatch) push(node, `摘抄与清单不符: ${ref}`);
      models.push(model);
      onModel?.(node, model);
      if (model.mode === "source") continue;
      const annotated = new Set(
        model.notes.filter((n) => n.text.trim()).map((n) => `${n.side}:${n.file}:${n.line}`),
      );
      for (const identity of annotated) annotations.add(identity);
      for (const block of model.blocks)
        for (const side of ["before", "after"]) {
          const ref = block[side],
            required =
              manifest.files.find((f) => (side === "before" ? f.oldPath : f.newPath) === ref.path)?.required[
                side
              ] ?? [];
          const missingNotes = [];
          for (let line = ref.start; line < ref.start + ref.lines.length; line++) {
            coverage.add(`${side}:${ref.path}:${line}`);
            if (required.includes(line) && requiresNote(ref.path, ref.lines[line - ref.start])) {
              const identity = `${side}:${ref.path}:${line}`;
              derivedRequiredNotes.add(identity);
              if (!annotated.has(identity)) missingNotes.push(line);
            }
          }
          if (missingNotes.length)
            push(node, `变更行缺少作者注释: ${side}:${ref.path}:${ranges(missingNotes)}`);
        }
      for (const e of model.events) events.add(`${e.file}:${e.kind}`);
    } catch (error) {
      push(node, error.message);
    }
  }
  const missing = [];
  for (const f of manifest.files.filter((f) => f.explain)) {
    for (const side of ["before", "after"]) {
      const p = side === "before" ? f.oldPath : f.newPath;
      const lines = f.required[side].filter((line) => !coverage.has(`${side}:${p}:${line}`));
      if (lines.length) missing.push({ file: p, side, lines });
    }
    for (const kind of f.events) {
      // Text creation/deletion is already proven by covering every line.
      if (["added", "deleted"].includes(kind) && f.required.before.length + f.required.after.length) continue;
      if (!events.has(`${f.id}:${kind}`)) missing.push({ file: f.newPath ?? f.oldPath, event: kind });
    }
  }
  errors.push(
    ...missing.map((m) => ({
      ...m,
      document: file,
      file: m.file,
      message: m.event ? `未解释文件事件: ${m.event}` : `未覆盖 ${m.side} 行: ${ranges(m.lines)}`,
    })),
  );
  const requiredFiles = manifest.files.filter((f) => f.explain);
  const lineTotals = { before: 0, after: 0 },
    lineCovered = { before: 0, after: 0 },
    noteTotals = { before: 0, after: 0 },
    noteCovered = { before: 0, after: 0 };
  let filesComplete = 0,
    filesPartial = 0,
    eventTotal = 0,
    eventCovered = 0;
  const byFile = requiredFiles.map((f) => {
    let required = 0,
      covered = 0,
      requiredNotes = 0,
      coveredNotes = 0,
      requiredEvents = 0,
      coveredEvents = 0;
    for (const side of ["before", "after"]) {
      const p = side === "before" ? f.oldPath : f.newPath;
      const lines = f.required[side];
      // 新清单在 prepare 时保存完整注释账本；早期 v2 清单没有该字段，只有在
      // 已摘抄并经摘要验证的真实变更行上才能安全回推，不能把 0/0 伪装成完整。
      const notes =
        f.requiredNotes?.[side] ?? lines.filter((line) => derivedRequiredNotes.has(`${side}:${p}:${line}`));
      required += lines.length;
      requiredNotes += notes.length;
      lineTotals[side] += lines.length;
      noteTotals[side] += notes.length;
      for (const line of lines)
        if (coverage.has(`${side}:${p}:${line}`)) {
          covered += 1;
          lineCovered[side] += 1;
        }
      for (const line of notes)
        if (annotations.has(`${side}:${p}:${line}`)) {
          coveredNotes += 1;
          noteCovered[side] += 1;
        }
    }
    for (const kind of f.events) {
      if (["added", "deleted"].includes(kind) && f.required.before.length + f.required.after.length) continue;
      requiredEvents += 1;
      eventTotal += 1;
      if (events.has(`${f.id}:${kind}`)) {
        coveredEvents += 1;
        eventCovered += 1;
      }
    }
    const complete =
      covered === required && coveredNotes === requiredNotes && coveredEvents === requiredEvents;
    if (complete) filesComplete += 1;
    else if (covered || coveredNotes || coveredEvents) filesPartial += 1;
    return {
      path: f.newPath ?? f.oldPath,
      lines: { required, covered },
      notes: { required: requiredNotes, covered: coveredNotes },
      events: { required: requiredEvents, covered: coveredEvents },
      complete,
    };
  });
  const ratio = (covered, required) => (required ? Number(((covered / required) * 100).toFixed(2)) : 100);
  const requiredLineTotal = lineTotals.before + lineTotals.after,
    coveredLineTotal = lineCovered.before + lineCovered.after,
    requiredNoteTotal = noteTotals.before + noteTotals.after,
    coveredNoteTotal = noteCovered.before + noteCovered.after;
  const statistics = {
    files: {
      total: manifest.files.length,
      required: requiredFiles.length,
      complete: filesComplete,
      partial: filesPartial,
      missing: requiredFiles.length - filesComplete - filesPartial,
      percent: ratio(filesComplete, requiredFiles.length),
    },
    lines: {
      required: requiredLineTotal,
      covered: coveredLineTotal,
      percent: ratio(coveredLineTotal, requiredLineTotal),
      before: {
        required: lineTotals.before,
        covered: lineCovered.before,
        percent: ratio(lineCovered.before, lineTotals.before),
      },
      after: {
        required: lineTotals.after,
        covered: lineCovered.after,
        percent: ratio(lineCovered.after, lineTotals.after),
      },
    },
    notes: {
      required: requiredNoteTotal,
      covered: coveredNoteTotal,
      percent: ratio(coveredNoteTotal, requiredNoteTotal),
    },
    events: { required: eventTotal, covered: eventCovered, percent: ratio(eventCovered, eventTotal) },
    units: models.filter((model) => model.mode !== "source").length,
    byFile,
  };
  return {
    ok: !errors.length,
    manifest: manifest.id,
    errors,
    models,
    files: manifest.files.length,
    requiredFiles: requiredFiles.length,
    excludedTests: manifest.files.filter((f) => !f.explain).map((f) => f.newPath ?? f.oldPath),
    coverage: statistics,
  };
}
