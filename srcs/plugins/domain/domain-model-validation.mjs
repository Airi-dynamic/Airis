/** Structural checks shared by domain validators, independent of rendering.
 * These check a record's own invariants, not historical information retention.
 * Text and relation preservation are checked against inputs by corpus diffs. */
export function validateProse(prose, fail) {
  if (!Array.isArray(prose) || prose.some((text) => typeof text !== "string")) fail("说明必须为文本数组");
}

export function validateAnnotations(annotations, fail, validateText) {
  const text = (value, message) => {
    if (validateText) validateText(value);
    else if (typeof value !== "string") fail(message);
  };
  if (!annotations || !Array.isArray(annotations.sources)) fail("来源记录缺失");
  const sources = new Set();
  for (const source of annotations.sources) {
    if (
      !source ||
      typeof source.location !== "string" ||
      !source.location.trim() ||
      sources.has(source.location)
    )
      fail("来源定位缺失或重复");
    sources.add(source.location);
    if (source.note !== undefined) text(source.note, "来源说明必须为文本");
  }
  if (annotations.note !== undefined) text(annotations.note, "补充说明必须为文本");
}

export function validateInlineItem(item, fail) {
  if (
    !item ||
    typeof item.text !== "string" ||
    !["code", "cond", "prose", "band", "wave", "unwind"].includes(item.kind)
  )
    fail("行内文字或角色无效");
  for (const key of ["note", "ret", "type", "file", "loc"])
    if (item[key] !== undefined && typeof item[key] !== "string") fail(`${key} 必须为文本`);
  if (
    !Array.isArray(item.tags) ||
    item.tags.some((tag) => !tag || typeof tag.file !== "string" || typeof tag.loc !== "string")
  )
    fail("来源标记无效");
}
