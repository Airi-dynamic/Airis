export const mediaFences = ["image", "video", "vedio"];

const imageTypes = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
};
const videoTypes = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
};
export const mediaTypes = { ...imageTypes, ...videoTypes };
export const mediaPayload = new RegExp(
  "^(?:media-assets)/([a-f0-9]{64})\\.(" + [...Object.keys(mediaTypes), "inspection\\.json"].join("|") + ")$",
  "u",
);

export function mediaType(lang, extension) {
  const types = lang === "image" ? imageTypes : videoTypes;
  return Object.hasOwn(types, extension) ? types[extension] : undefined;
}

export function remoteMediaSource(src) {
  return /^(?:https?:\/\/|\/)/iu.test(src);
}

const indent = /^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|ch|em|rem|%))$/u;

export function parseImageMarks(value) {
  if (!value) return [];
  const ids = new Set();
  return value.split(";").map((part) => {
    const match = /^(\d+)@(\d+(?:\.\d+)?|\.\d+),(\d+(?:\.\d+)?|\.\d+)$/u.exec(part.trim());
    if (!match) throw Error(`无效的图片标记：${part}`);
    const [id, x, y] = match.slice(1).map(Number);
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) || x > 100 || y > 100)
      throw Error(`无效的图片标记：${part}`);
    ids.add(id);
    return { id, x, y };
  });
}

export function parseMediaFence(body, lang) {
  const fields = new Map();
  for (const [index, raw] of body.split("\n").entries()) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(src|position|marks):[ \t]*(\S.*)$/u.exec(line);
    if (!match) throw Error(`第 ${index + 1} 行应填写 src:、position: 或图片的 marks:`);
    const [, key, value] = match;
    if (fields.has(key)) throw Error(`第 ${index + 1} 行重复填写 ${key}`);
    fields.set(key, value);
  }
  const src = fields.get("src");
  if (!src) throw Error("缺少 src 资源地址");
  if (
    /[\\\u0000-\u001f\u007f]/u.test(src) ||
    /^(?:#|\?|\/\/)/u.test(src) ||
    (/^[a-z][a-z\d+.-]*:/iu.test(src) && !/^https?:\/\//iu.test(src))
  )
    throw Error("src 应为本地相对路径、站点根路径或 HTTP(S) 地址");
  if (/^https?:\/\//iu.test(src) && !URL.canParse(src)) throw Error("src 的 HTTP(S) 地址无效");

  if (fields.has("marks") && lang !== "image") throw Error("marks 只适用于图片");
  const marks = parseImageMarks(fields.get("marks"));
  const position = fields.get("position") ?? "default";
  if (position === "default" || position === "center") return { src, position, marks };
  const lengths = position.split(/\s+/u);
  if (lengths.length !== 2 || !lengths.every((length) => indent.test(length)))
    throw Error("position 应为 default、center，或两个非负缩进值（例如 2ch 4ch）");
  const [left, right] = lengths;
  return { src, position: "manual", left, right, marks };
}
