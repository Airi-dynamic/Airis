/** Filename identity is shared by inventory, rendering and author maintenance. */
export function documentIdentity(file, { required = true } = {}) {
  const name = String(file).split(/[\\/]/u).at(-1).replace(/\.md$/iu, "");
  const match = /^(\d{2,})-(\S(?:.*\S)?)$/u.exec(name);
  if (!match) {
    if (!required) return null;
    throw Error(`${file}: 普通文档文件名必须为「至少两位数字-主题.md」`);
  }
  return { id: name, number: match[1], order: Number(match[1]), title: match[2] };
}
export function repositoryDocumentTitle(file) {
  const name = String(file).replaceAll("\\", "/");
  return /(?:^|\/)(?:docs|src)\//u.test(name)
    ? (documentIdentity(name, { required: false })?.title ?? null)
    : null;
}
export function compareDocuments(a, b) {
  const left = documentIdentity(a, { required: false }),
    right = documentIdentity(b, { required: false });
  return (left?.order ?? Infinity) - (right?.order ?? Infinity) || a.localeCompare(b);
}
