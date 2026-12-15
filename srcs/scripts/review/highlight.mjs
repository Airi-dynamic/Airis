import path from "node:path";
import { getReaderCodeRuntime } from "../../render/code/rehype-reader-code.mjs";
import { shikiThemes, shikiDefaultColor, shikiTokenization } from "../../shiki-config.mjs";
import { digest } from "./digest.mjs";
const cache = new Map();
/** 高亮的是文档里贴出来的那段文本本身 —— 字节来源不再是快照。 */
export async function highlightDiff(model) {
  const { highlighter, engine } = await getReaderCodeRuntime();
  for (const block of model.blocks)
    for (const side of ["before", "after"]) {
      const ref = block[side];
      if (!ref.path || !ref.lines.length) continue;
      const ext = path.extname(ref.path).slice(1);
      const language =
        { h: "cpp", hpp: "cpp", cc: "cpp", cxx: "cpp", proto: "protobuf", conf: "ini", md: "markdown" }[
          ext
        ] ?? (ref.path.endsWith("CMakeLists.txt") ? "cmake" : ext);
      const key = digest(ref.text).slice(0, 16) + ":" + language;
      if (!cache.has(key)) {
        let known = true;
        try {
          await highlighter.loadLanguage(language);
        } catch {
          known = false;
        }
        if (known) {
          engine.clear();
          cache.set(
            key,
            highlighter.codeToTokens(ref.text, {
              lang: language,
              themes: shikiThemes,
              defaultColor: shikiDefaultColor,
              ...shikiTokenization,
            }).tokens,
          );
        } else cache.set(key, null);
        if (cache.size > 100) cache.delete(cache.keys().next().value);
      }
      ref.tokens = cache.get(key);
    }
}
