import { annotationsFromInline } from "../../dsl/syntax/dsl-annotation-model.mjs";

/** Shape checks for serializable temporal domain records, independent of rendering. */
export function temporalAssert(ok, dialect, message, line = 1) {
  if (ok) return;
  const error = new Error(`${dialect} 第 ${line} 行：${message}`);
  error.dslLine = line;
  throw error;
}

export function validateTemporalSpan(span, outer, dialect) {
  const point = (p) =>
    p &&
    Number.isSafeInteger(p.line) &&
    p.line > 0 &&
    Number.isSafeInteger(p.column) &&
    p.column > 0 &&
    Number.isSafeInteger(p.offset) &&
    p.offset >= 0;
  temporalAssert(
    point(span?.start) &&
      point(span?.end) &&
      span.start.offset <= span.end.offset &&
      span.start.line <= span.end.line,
    dialect,
    "源码范围无效",
    span?.start?.line,
  );
  if (outer)
    temporalAssert(
      span.start.offset >= outer.start.offset &&
        span.end.offset <= outer.end.offset &&
        span.start.line >= outer.start.line &&
        span.end.line <= outer.end.line,
      dialect,
      "源码范围超出所属块",
      span.start.line,
    );
}

export function validateTemporalItem(item, dialect, line = 1) {
  temporalAssert(
    item &&
      ["code", "prose", "cond"].includes(item.kind) &&
      ["text", "note", "ret", "file", "loc", "peer", "rpc"].every((key) => typeof item[key] === "string") &&
      typeof item.hot === "boolean" &&
      typeof item.bullet === "boolean" &&
      Array.isArray(item.tags) &&
      item.tags.every((tag) => tag && typeof tag.file === "string" && typeof tag.loc === "string"),
    dialect,
    "事件文字、角色或来源字段无效",
    line,
  );
  temporalAssert(
    item.annotations &&
      Array.isArray(item.annotations.sources) &&
      item.annotations.sources.every(
        (source) =>
          source &&
          typeof source.location === "string" &&
          (source.note === undefined || typeof source.note === "string"),
      ) &&
      (item.annotations.note === undefined || typeof item.annotations.note === "string"),
    dialect,
    "来源注释无效",
    line,
  );
  const expected = annotationsFromInline(item);
  temporalAssert(
    expected.note === item.annotations.note &&
      expected.sources.length === item.annotations.sources.length &&
      expected.sources.every(
        (source, index) =>
          source.location === item.annotations.sources[index].location &&
          item.annotations.sources[index].note === undefined,
      ),
    dialect,
    "来源注释与文字来源不一致",
    line,
  );
}
