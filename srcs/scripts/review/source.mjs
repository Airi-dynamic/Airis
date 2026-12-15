import { parse } from "yaml";
import { safePath, lineDigest, rangeLabel } from "./manifest.mjs";

const RANGE = /^(.*):L(\d+)(?:-L?(\d+))?$/;

/**
 * 一个源码 fence 的体：顶部是 YAML 元数据，之后是若干 `@@ before` / `@@ after`
 * 段，段内是作者逐字照抄的源码。只能按 `@@` 行切分，不能按 `---` —— 代码里
 * `---` 是合法内容。
 */
export function splitSegments(body) {
  const head = [];
  const segments = [];
  let current = null;
  // CRLF belongs to the author syntax coordinates, not to a YAML scalar or
  // an excerpt line. Normalize separators only in this derived model.
  for (const line of body.replace(/\r?\n$/, "").split(/\r?\n/u)) {
    const marker = /^@@\s*(before|after)\s*$/.exec(line);
    if (marker) {
      current = { side: marker[1], lines: [] };
      segments.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else head.push(line);
  }
  return { meta: head.join("\n"), segments };
}

/**
 * 摘要表：行号 → 原文件该行的摘要。变更文件只收录必需变更行，因此**只有变更行会被
 * 校验**；上下文文件整份收录。表里没有的行不校验 —— 为纯上下文行建全量摘要等于把
 * 快照换个形式存回来。
 */
function digestTable(manifest) {
  const tables = new Map();
  const put = (side, p, lines, digests) =>
    tables.set(`${side}:${p}`, new Map(lines.map((n, i) => [n, digests[i]])));
  for (const f of manifest.files)
    for (const side of ["before", "after"]) {
      const p = side === "before" ? f.oldPath : f.newPath;
      if (p) put(side, p, f.required[side], f.digests[side]);
    }
  for (const c of manifest.context)
    for (const side of ["before", "after"]) {
      const v = c[side];
      if (v)
        put(
          side,
          c.path,
          Array.from({ length: v.lines }, (_, i) => i + 1),
          v.digests,
        );
    }
  return tables;
}

/**
 * fence 的收尾换行和末尾空行在 Markdown 里不可区分，所以以空行结尾的范围总会少贴
 * 一行。缺的那行按空行补齐：要是它其实是内容行，清单摘要会当场报「摘抄与清单不符」；
 * 补不上的只可能是既有契约里就不校验的纯上下文行。多贴则会改变行的对应关系，报错。
 */
function reconcileTail(declared, lines) {
  if (lines.length >= declared) return lines;
  return [...lines, ...Array.from({ length: declared - lines.length }, () => "")];
}

/**
 * 把本 fence 声明的一串坐标与本 fence 贴出的段一一配对。段必须按声明顺序、且只对
 * 非空侧出现 —— 少一段或多一段都是作者写错了，宁可报错也不猜。
 */
export function fenceSources(manifest, declared, segments) {
  const expected = declared.filter(({ spec }) => spec && spec !== "none");
  if (expected.length !== segments.length)
    throw new Error(`坐标声明了 ${expected.length} 侧源码，文档贴了 ${segments.length} 段`);
  const blocks = new Map();
  expected.forEach(({ side, spec }, i) => {
    const seg = segments[i];
    if (seg.side !== side) throw new Error(`第 ${i + 1} 段应为 @@ ${side}，实际是 @@ ${seg.side}`);
    const match = RANGE.exec(spec);
    if (!match) throw new Error(`无效源码范围: ${spec}`);
    const p = safePath(match[1]),
      start = Number(match[2]),
      end = Number(match[3] ?? match[2]);
    if (start < 1 || end < start) throw new Error(`越界源码范围: ${spec}`);
    const lines = reconcileTail(end - start + 1, seg.lines);
    if (lines.length !== end - start + 1)
      throw new Error(`${spec} 声明 ${end - start + 1} 行，文档贴了 ${seg.lines.length} 行`);
    const key = `${side}:${p}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push({ side, path: p, start, end, lines });
  });
  return { blocks, digests: digestTable(manifest) };
}

/** 每个坐标都是某一侧不可变文件里的原始行号，语义与旧快照一致。 */
export function excerpt(sources, side, spec) {
  if (!["before", "after"].includes(side)) throw new Error(`无效源码侧: ${side}`);
  if (spec === null || spec === "none" || spec === undefined)
    return { path: null, side, start: 0, lines: [], text: "", mismatch: [] };
  const match = typeof spec === "string" && RANGE.exec(spec);
  if (!match) throw new Error(`无效源码范围: ${spec}`);
  const p = safePath(match[1]),
    start = Number(match[2]),
    end = Number(match[3] ?? match[2]);
  if (start < 1 || end < start) throw new Error(`越界源码范围: ${spec}`);
  const block = (sources.blocks.get(`${side}:${p}`) ?? []).find((b) => b.start <= start && end <= b.end);
  if (!block) throw new Error(`文档没有贴出 ${side} 侧 ${spec} 的源码`);
  const lines = block.lines.slice(start - block.start, end - block.start + 1);
  const table = sources.digests.get(`${side}:${p}`);
  const mismatch = [];
  if (table)
    lines.forEach((text, i) => {
      const known = table.get(start + i);
      if (known !== undefined && known !== lineDigest(text)) mismatch.push(start + i);
    });
  return { path: p, side, start, lines, text: lines.join("\n"), mismatch };
}

/** 普通 Markdown 代码块：整块就是一段，坐标由紧邻 context 的 source/lines 给出。 */
export function inlineSources(manifest, side, spec, lines) {
  const match = RANGE.exec(spec);
  if (!match) throw new Error(`无效源码范围: ${spec}`);
  const p = safePath(match[1]),
    start = Number(match[2]),
    end = Number(match[3] ?? match[2]);
  if (start < 1 || end < start) throw new Error(`越界源码范围: ${spec}`);
  if (lines.length !== end - start + 1)
    throw new Error(`${spec} 声明 ${end - start + 1} 行，文档贴了 ${lines.length} 行`);
  return {
    blocks: new Map([[`${side}:${p}`, [{ side, path: p, start, end, lines }]]]),
    digests: digestTable(manifest),
  };
}

export const sourceLocation = (ref) =>
  ref.path ? `${ref.path}:${rangeLabel(ref.start, ref.start + ref.lines.length - 1)}` : "—";
export function sourceReferences(model) {
  const refs = new Map();
  for (const block of model.blocks)
    for (const side of ["before", "after"]) {
      const ref = block[side];
      if (ref.path) refs.set(`${side}:${sourceLocation(ref)}`, { ...ref, side });
    }
  return [...refs.values()];
}

/** `source before|after` 是只读摘抄，不是 diff，也不计入变更覆盖。 */
export function sourceModel(manifest, side, value) {
  if (!["before", "after"].includes(side)) throw new Error(`无效源码侧: ${side}`);
  const { meta, segments } = splitSegments(value);
  const spec = parse(meta);
  if (!spec || Object.keys(spec).some((k) => !["id", "source", "title"].includes(k)))
    throw new Error("source 仅接受 id、source、title");
  if (!/^[a-z][a-z0-9-]*$/.test(spec.id ?? "")) throw new Error("source id 必须是稳定的小写标识");
  const sources = fenceSources(manifest, [{ side, spec: spec.source }], segments);
  const ref = excerpt(sources, side, spec.source);
  if (!ref.path) throw new Error("source 不能引用空侧");
  return {
    id: spec.id,
    title: spec.title ?? ref.path,
    mode: "source",
    snapshot: null,
    mismatch: ref.mismatch.map((line) => `${side}:${ref.path}:L${line}`),
    blocks: [
      {
        before: side === "before" ? ref : excerpt(sources, "before", null),
        after: side === "after" ? ref : excerpt(sources, "after", null),
        rows: ref.lines.map((_, i) => ({
          old: side === "before" ? i : null,
          new: side === "after" ? i : null,
          kind: "equal",
          display: "expanded",
        })),
      },
    ],
    notes: [],
    events: [],
  };
}
