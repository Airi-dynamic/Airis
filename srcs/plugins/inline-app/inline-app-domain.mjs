import { parse } from "yaml";

import { validAppPath } from "../../src/shared/wire/inline-app-path.mjs";

export function parseInlineApp(body, title = "") {
  const inline = body.trimStart().startsWith("<");
  const separator = inline ? null : /^---[ \t]*$/mu.exec(body);
  const options = inline ? {} : parse(separator ? body.slice(0, separator.index) : body);
  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some((key) => !["src", "height"].includes(key))
  )
    throw Error("inline-app 接受 src 和 height。短应用可以直接写 HTML。");
  return validateInlineApp({
    kind: "inline-app",
    version: 1,
    title: title.trim(),
    height: options.height ?? 420,
    src: options.src ?? "",
    html: inline ? body : separator ? body.slice(separator.index + separator[0].length).trim() : "",
  });
}

export function validateInlineApp(model) {
  if (
    model?.kind !== "inline-app" ||
    model.version !== 1 ||
    typeof model.title !== "string" ||
    !model.title.trim() ||
    !Number.isSafeInteger(model.height) ||
    model.height < 1 ||
    typeof model.src !== "string" ||
    typeof model.html !== "string" ||
    Boolean(model.src) === Boolean(model.html.trim()) ||
    (model.src &&
      (!validAppPath(model.src) || !model.src.includes("/") || !model.src.endsWith("/index.html")))
  )
    throw Error("inline-app 需要标题、正整数高度，以及一段 HTML 或应用目录内的 index.html 入口。");
  return model;
}
