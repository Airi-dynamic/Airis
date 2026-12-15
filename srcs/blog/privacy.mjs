import { glob, readFile } from "node:fs/promises";
import path from "node:path";
import { parseMarkdownSyntax } from "../compiler/document/syntax/markdown-parser.mjs";
import { visitSyntaxNodes } from "../compiler/document/syntax/syntax-observation.mjs";

export class BlogPrivacyError extends Error {
  constructor(message) {
    super(`博客公开发布拦截 · ${message}`);
  }
}

const rules = [
  ["私钥", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/u],
  [
    "访问令牌或云密钥",
    /\b(?:gh[pousr]_[\da-z]{30,}|github_pat_[\w]{30,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{16,}|sk-(?:proj-)?[\w-]{32,})\b/iu,
  ],
  ["云访问密钥 ID", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u],
  ["明文授权头", /\bauthorization["']?\s*:\s*["']?\s*(?:Bearer|Basic)\s+[\w.+/=-]{16,}/iu],
  ["URL 中的登录凭据", /[a-z][a-z\d+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/iu],
  ["URL 中的授权参数", /[?&](?:access_token|token|signature|x-amz-signature|x-oss-signature)=[\w%.-]{12,}/iu],
  ["本地网络域名", /(?:\/\/|@)(?:[\da-z-]+\.)+(?:corp|internal|local)\b(?![.\w-])/iu],
  ["本地文件地址或 Docs 私有路径", /\bfile:\/\/|(?:\.\.[/\\])+(?:docs|config|srcs|\.git)[/\\]/iu],
];
const credential =
  /\b(?:password|passwd|client[_-]secret|api[_-]key|access[_-](?:key[_-]secret|token))["']?\s*[:=]\s*["']?([\w!@%+=.-]{8,})/iu;
const example =
  /^(?:your[-_]|example|dummy|redacted|changeme|placeholder|replace[-_]|process\.env\.|os\.environ\b)/iu;
const intranetAddress =
  /(?:\/\/|@)(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})(?=[:/\s"'()\]]|$)/u;

function reject(file, line, rule) {
  throw new BlogPrivacyError(`${file}:${line} · ${rule}`);
}

// The policy stays in the author workspace. A separate BLOG_CONFIG may
// change delivery settings, but must not bypass the registered site policy.
export async function publicPostCheck(privateDocs) {
  const policy = path.join(path.dirname(privateDocs), "config/blog-privacy.json");
  const contents = await readFile(policy, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return '{"privateDomains":[]}';
  });
  const domains = JSON.parse(contents)?.privateDomains;
  if (!Array.isArray(domains)) throw Error("blog-privacy.json · privateDomains 应为域名数组");
  const privateHosts = domains.map((name) => {
    if (typeof name !== "string" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(name))
      throw Error("blog-privacy.json · 请填写完整域名，无需通配符");
    return new RegExp(String.raw`(?:^|[^\w-])${name.replaceAll(".", "\\.")}(?![\w-]|\.[\w-])`, "iu");
  });
  function checkPublicText(file, text, firstLine = 1) {
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      for (const [name, pattern] of rules) if (pattern.test(line)) reject(file, firstLine + index, name);
      if (privateHosts.some((host) => host.test(line))) reject(file, firstLine + index, "站点私有域名");
      if (intranetAddress.test(line)) reject(file, firstLine + index, "内网 IP 地址");
      const match = credential.exec(line);
      if (match && !example.test(match[1])) reject(file, firstLine + index, "明文凭据");
    }
  }

  // Compare substantive excerpts and ignore whitespace changes from copy/paste.
  // The private corpus and matching lines are never attached to any output.
  const excerptLines = 6;
  const normalizedLines = (text) =>
    text
      .split(/\r?\n/u)
      .map((line) => line.trim().replace(/[\t ]+/gu, " "))
      .filter(Boolean);

  const excerpts = new Map();
  const check = (filename, text) => {
    const file = path.relative(path.dirname(privateDocs), filename);
    checkPublicText(file, text);
    visitSyntaxNodes(parseMarkdownSyntax(text), ["code", "link", "image", "definition"], (node) => {
      const firstLine = node.position?.start.line ?? 1;
      if (node.url) {
        let url = node.url;
        try {
          url = decodeURIComponent(url);
        } catch {
          // The Markdown parser can preserve ordinary percent signs.
        }
        checkPublicText(file, url, firstLine);
        if (node.type !== "link" && /^data:/iu.test(url))
          reject(file, firstLine, "请用文章目录中的图片替换内联附件");
        // Relative links to a private tree are unsafe even after URL decoding.
        if (/^(?:\/|\.\/)?(?:docs|config|\.cache|\.git)\//iu.test(url))
          reject(file, firstLine, "链接指向本地私有目录");
      }
      if (node.type !== "code") return;
      const lines = normalizedLines(node.value);
      for (let start = 0; start + excerptLines <= lines.length; start++) {
        const excerpt = lines.slice(start, start + excerptLines).join("\n");
        if (excerpt.length >= 160) excerpts.set(excerpt, { file, firstLine });
      }
    });
  };

  const compare = async () => {
    if (!excerpts.size) return;
    const starts = new Set([...excerpts.keys()].map((excerpt) => excerpt.slice(0, excerpt.indexOf("\n"))));
    for await (const file of glob("**/*.md", {
      cwd: privateDocs,
      withFileTypes: true,
      exclude: ["**/node_modules", "**/.git"],
    })) {
      if (!file.isFile()) continue;
      const lines = normalizedLines(await readFile(path.join(file.parentPath, file.name), "utf8"));
      for (let start = 0; start + excerptLines <= lines.length; start++) {
        if (!starts.has(lines[start])) continue;
        const hit = excerpts.get(lines.slice(start, start + excerptLines).join("\n"));
        if (hit) reject(hit.file, hit.firstLine, "代码片段与私有 Docs 重合");
      }
    }
  };
  return { check, compare, checkPublicText };
}
