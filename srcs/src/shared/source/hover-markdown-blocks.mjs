/** Replace only authenticated static code fences; prose remains native Markdown. */
export function replaceHoverCodeBlock(markdown, block, language) {
  if (typeof markdown !== "string" || typeof block?.text !== "string" || !/^[-\w]+$/u.test(language))
    throw Error("invalid static hover code block");
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const tag = block.fenceLanguage;
  if (tag !== undefined && !/^[a-zA-Z0-9_+-]+$/u.test(tag)) throw Error("invalid hover fence language");
  const pattern = new RegExp(
    "```" +
      (tag === undefined ? "(?:cpp|c|c\\+\\+)" : escape(tag)) +
      "[ \\t]*\\r?\\n" +
      escape(block.text) +
      "\\r?\\n```",
    "gu",
  );
  return markdown.replace(pattern, () => `\`\`\`${language}\n${block.text}\n\`\`\``);
}
