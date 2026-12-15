/** Source and annotation records shared by DSL parsers, independent of presentation. */
const SOURCE_LOCATION_RE = /^(?:[^\s:]+(?:\/[^\s:]+)*:)?L?\d+(?:-L?\d+)?(?:[,/]L?\d+(?:-L?\d+)?)*$/u;

export function createDslAnnotations() {
  return { sources: [] };
}

/** `path:Lx-Ly — 为什么引用这里`；行号独立出现时也允许 `Lx-Ly`。 */
export function parseDslSource(value, line = 1, owner = "DSL") {
  const input = String(value ?? "").trim();
  const split = input.split(/\s+—\s+/u);
  if (!split[0] || split.length > 2 || !SOURCE_LOCATION_RE.test(split[0])) {
    throw new Error(
      `${owner} 第 ${line} 行的 @source 必须写成 path:Lx-Ly — 注释或 Lx-Ly — 注释，收到: ${input}`,
    );
  }
  const note = (split[1] ?? "").trim();
  return { location: split[0], ...(note ? { note } : {}) };
}

export function addDslAnnotation(annotations, key, value, line = 1, owner = "DSL") {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${owner} 第 ${line} 行的 @${key}: 不能为空`);
  if (key === "source") {
    const source = parseDslSource(text, line, owner);
    if (annotations.sources.some((item) => item.location === source.location)) {
      throw new Error(`${owner} 第 ${line} 行重复声明了源码来源 ${source.location}`);
    }
    annotations.sources.push(source);
    return;
  }
  if (key === "note") {
    if (annotations.note) throw new Error(`${owner} 第 ${line} 行的 @note: 不能重复声明`);
    annotations.note = text;
    return;
  }
  throw new Error(`${owner} 第 ${line} 行不支持 @${key}: 属性`);
}

/**
 * 把块正文切成带缩进元信息的行。Chain、Diagram、Filetree、Callchain 的解析器
 * 都按「两个空格一级」取相对缩进，校验就必须同样严格：少一处偶数缩进检查的块
 * 会先接受自己解析器随后必然拒绝的输入，于是报错落在别处、原因也对不上。
 * `fail(line, message)` 由调用方传入，好让每块抛出各自的语法错误类型。
 */
export function* iterateDslBlockLines(body, block, fail) {
  const source = String(body),
    separators = /\r\n|\r|\n/gu;
  let from = 0,
    line = 1;
  for (;;) {
    const separator = separators.exec(source),
      to = separator?.index ?? source.length,
      raw = source.slice(from, to),
      indent = raw.match(/^ */u)?.[0].length ?? 0;
    if (raw.includes("\t")) fail(line, `${block} 不允许 Tab；缩进必须使用每级两个空格`);
    if (indent % 2 !== 0) fail(line, `${block} 必须按每级两个空格缩进`);
    yield {
      raw,
      indent,
      text: raw.trim(),
      line,
      span: { start: { line, column: 1, offset: from }, end: { line, column: raw.length + 1, offset: to } },
    };
    if (!separator) break;
    from = separators.lastIndex;
    line++;
  }
}

export function splitDslBlockLines(body, block, fail) {
  // Existing materialized parsers keep their public shape. Range consumers
  // use the cursor directly, without a normalized source or full line table.
  return Array.from(iterateDslBlockLines(body, block, fail), ({ raw, indent, text, line }) => ({
    raw,
    indent,
    text,
    line,
  }));
}

/** 把传统 parseInline 的 file/loc/tags/note 归一成共享数据模型。 */
export function annotationsFromInline(item, { includeNote = true } = {}) {
  const annotations = createDslAnnotations();
  for (const tag of item?.tags ?? []) {
    const location = [tag.file, tag.loc].filter(Boolean).join(tag.file && tag.loc ? ":" : "");
    if (location && !annotations.sources.some((source) => source.location === location)) {
      annotations.sources.push({ location });
    }
  }
  if (includeNote && item?.note) annotations.note = item.note;
  return annotations;
}

export function hasDslAnnotations(annotations) {
  return Boolean(annotations?.sources?.length || annotations?.note);
}

/** 只保留会进入产物的字段，免得解析中间态跟着 spec 一起序列化进页面。 */
export function cleanDslAnnotations(annotations) {
  return {
    sources: (annotations.sources ?? []).map((source) => ({ ...source })),
    ...(annotations.note ? { note: annotations.note } : {}),
  };
}
