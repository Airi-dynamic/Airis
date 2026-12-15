import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browserBundle } from "../../scripts/page/browser/browser-bundle.mjs";

// 只有 buildInfoMdHtml() 这一个出口：产物在站点构建时经 virtual:info-md-runtime
// Base64 内联进 portal，不再落盘——单文件离线编辑器已随独立包一起撤销。
const root = path.dirname(fileURLToPath(import.meta.url));

export async function buildInfoMdHtml() {
  const template = await readFile(path.join(root, "web/index.template.html"), "utf8");
  const notices = await readFile(path.join(root, "../shared/terminal/terminal-theme-notices.json"), "utf8");
  const { javascript, stylesheet } = await browserBundle({
    entryPoints: [path.join(root, "web/main.ts")],
    outdir: path.join(root, ".web-build"),
    bundle: true,
    write: false,
    minify: true,
    platform: "browser",
    target: ["es2022"],
    format: "iife",
    charset: "utf8",
    loader: { ".woff": "dataurl", ".woff2": "dataurl" },
  });
  if (!javascript) throw new Error("esbuild 没有生成浏览器脚本");

  const safeJavascript = javascript.replace(/<\/script/giu, "<\\/script");
  const noticeScript =
    '<script type="application/json" data-terminal-notices>' +
    notices.replace(/</g, "\\u003c") +
    "</script></body></html>";
  const html = template
    .replace("/*__INFO_MD_STYLE__*/", () => stylesheet)
    .replace("/*__INFO_MD_SCRIPT__*/", () => safeJavascript)
    .replace(/<\/body>\s*<\/html>\s*$/u, () => noticeScript);
  const placeholderIndex = html.indexOf("__INFO_MD_");
  if (placeholderIndex >= 0) {
    throw new Error(`静态模板仍有未替换占位符：${html.slice(placeholderIndex, placeholderIndex + 40)}`);
  }

  const documentMarkup = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "<script></script>")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "<style></style>");
  const externalAssets = [
    ...documentMarkup.matchAll(/<(?:script|link|img)\b[^>]*(?:src|href)=["']([^"']+)["']/giu),
  ]
    .map((match) => match[1])
    .filter((url) => !url.startsWith("data:") && !url.startsWith("#"));
  if (externalAssets.length) {
    throw new Error(`静态编辑器残留外部资源：${externalAssets.join(", ")}`);
  }
  return html;
}
