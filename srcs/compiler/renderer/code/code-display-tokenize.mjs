/**
 * 源码展示的 tokenization 内核：一个运行时、一段文本、一份产物。
 *
 * 为什么单独成一个模块：这段代码要在**两个地方**跑 —— 同一份内核既在进程内跑（路数为 1
 * 时的退化路径与测试），也在工作线程里跑。抄两份是这类代码最容易走偏的地方：改了压缩选项
 * 或 dataLanguage 只改一处，两条路径的产物就会不一致，而「输入未变 ⇒ 产物未变」当场失效。
 * 所以只留一份，两边都 import 它。
 *
 * 必须是**同步**内核：`codeToHast` 没有异步版本，整段计算在调用线程上独占执行完毕，
 * 期间不让出事件循环。这一点决定了并发只能靠多线程（见 code-display-pool.mjs）：
 * 同一线程里开多少个运行时都不会让 tokenization 变快 —— 实测 64 个片段、16 个独立运行时、
 * `Promise.all` 一起发，反而比串行**慢 4 倍**（0.26×）：同步段不会让出事件循环，
 * 多出来的实例只是互相冲缓存。
 */
import { lexicalTransformer } from "../../../render/code/code-lexical.mjs";
import { codeArtifactFromHast } from "../../../scripts/authoring/comments/code-artifact.mjs";
import { shikiThemes, shikiTokenization } from "../../../shiki-config.mjs";
import { ensureLanguageLoaded } from "../../../scripts/authoring/comments/code-language-registry.mjs";

/**
 * 用给定的运行时把一段文本 tokenize 成展示产物。
 *
 * `runtime` 由调用方独占持有：`engine.clear()` 清的是这个实例的正则命中缓存，两个
 * tokenization 交错执行会互相清掉对方的状态。所以「谁调用谁独占」是这里的契约，
 * 不是可选优化。
 */
export async function tokenizeText(runtime, language, text) {
  return tokenizeTextBounded(runtime, language, text);
}

export const TOKENIZE_CHUNK_CHARACTERS = 64 * 1024;

/** Keep transient TextMate explanations/HAST bounded, not the complete file.
 * Cuts are only at line boundaries; grammar state carries comments, embedded
 * languages and template strings across cuts. The final compact artifact and
 * palette encounter order remain identical to the whole-file projection. */
export async function tokenizeTextBounded(
  runtime,
  language,
  text,
  chunkCharacters = TOKENIZE_CHUNK_CHARACTERS,
) {
  if (!Number.isSafeInteger(chunkCharacters) || chunkCharacters < 1)
    throw Error("invalid tokenization chunk budget");
  // Shiki recognizes LF/CRLF rather than bare CR. Normalize only the current
  // display chunk, keeping the frozen source and avoiding another file-sized
  // string before the bounded highlighter loop has even started.
  const displayText = (piece) => piece.replace(/\r\n|\r/gu, "\n");
  const { highlighter, engine } = runtime;
  const lang = await ensureLanguageLoaded(highlighter, language);
  const options = {
    lang,
    themes: shikiThemes,
    defaultColor: false,
    ...shikiTokenization,
    includeExplanation: "scopeName",
    transformers: [lexicalTransformer],
  };
  const project = (tree) => {
    const pre = tree.children[0];
    // 语言写在产物上，页面与窗口切片都按它取语法高亮，所以不能在降级后仍报原名。
    pre.properties.dataLanguage = lang;
    return codeArtifactFromHast(pre);
  };
  if (text.length <= chunkCharacters) {
    engine.clear();
    return project(highlighter.codeToHast(displayText(text), options));
  }
  const artifact = { palette: [], lines: [], lexical: [] };
  const rendered = [];
  const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));
  const colors = new Map();
  let start = 0,
    grammarState;
  const breaks = /\r\n|\r|\n/gu;
  while (start < text.length) {
    let end = Math.min(text.length, start + chunkCharacters);
    if (end < text.length) {
      // A complete ending immediately before the budget is already a cut.
      // Otherwise finish this row, consuming both halves of CRLF together.
      const previous = text.charCodeAt(end - 1);
      if (previous !== 10 && !(previous === 13 && text.charCodeAt(end) !== 10)) {
        breaks.lastIndex = end;
        const newline = breaks.exec(text);
        end = newline ? newline.index + newline[0].length : text.length;
      }
    }
    engine.clear();
    const tree = highlighter.codeToHast(displayText(text.slice(start, end)), { ...options, grammarState });
    rendered.push(textOf(tree.children[0].children.find((node) => node.tagName === "code")));
    grammarState = highlighter.getLastGrammarState(tree);
    const piece = project(tree);
    const remap = piece.palette.map((tuple) => {
      const key = JSON.stringify(tuple);
      if (!colors.has(key)) {
        colors.set(key, artifact.palette.length);
        artifact.palette.push(tuple);
      }
      return colors.get(key);
    });
    const count = piece.lines.length - (end < text.length ? 1 : 0);
    for (let line = 0; line < count; line++) {
      const runs = piece.lines[line];
      for (let at = 1; at < runs.length; at += 2) runs[at] = remap[runs[at]];
      artifact.lines.push(runs);
      artifact.lexical.push(piece.lexical[line]);
    }
    start = end;
  }
  // Derive links/annotations/digests from precisely the HAST text, including
  // Shiki's newline behavior, without retaining the full highlighted HAST.
  return {
    ...codeArtifactFromHast({
      type: "element",
      tagName: "pre",
      properties: { dataLanguage: lang },
      children: [
        {
          type: "element",
          tagName: "code",
          properties: {},
          children: [{ type: "text", value: rendered.join("") }],
        },
      ],
    }),
    ...artifact,
  };
}
