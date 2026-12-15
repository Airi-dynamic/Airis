/** Display-only cache: changing themes never changes a native language-server database key. */
import path from "node:path";
import { captureDisplayLanes } from "../../execution/workers/capture-task-scheduler.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { defaultTokenizeLanes, TokenizePool } from "./code-display-pool.mjs";
import { shikiThemes, shikiTokenization } from "../../../shiki-config.mjs";
import { languageForFilename } from "../../../scripts/authoring/comments/code-language-registry.mjs";
import { packageLockSlice } from "../../storage/dependencies/package-lock-slice.mjs";
import { importClosure } from "../../storage/dependencies/module-closure.mjs";
import { semanticClosureOmissions } from "../../../scripts/semantic-closure-boundary.mjs";
import {
  SOURCE_POSITION_ABI,
  sourceWindowGeometry,
  sourceWindowMaxColumn,
  sourceWindowDisplayOrigin,
  sourceWindowNewlines,
} from "../../../src/shared/source/source-window-geometry.mjs";
const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/**
 * tokenization 的并发池。分词的整段计算是**同步**的（`codeToHast` 没有异步版本），
 * 所以并发只能来自线程 —— 在同一线程里开几个运行时不只是排队，实测还慢 4 倍（0.26×）。
 * 池宽默认按这台机器算（见 code-display-pool.mjs，实测峰值 32 路），
 * `AIRI_SYMBOL_HIGHLIGHT_LANES` 可覆盖。
 *
 * 池是模块级的一份：符号索引里几十万个片段共用它，池宽就是同时真正在分词的线程数上限，
 * 调用方并发多少都不会多开线程。缓存命中的调用走不到这里，热缓存下线程根本不会被建起来。
 */
const HIGHLIGHT_LANES = Number(process.env.AIRI_SYMBOL_HIGHLIGHT_LANES || 0) || null;
let activeReaderCodePool,
  readerCodeRetirement,
  readerCodeOwners = 0;
const readerCodeOperations = new Set();
const retireReaderCodePool = () => {
  if (readerCodeOwners) return Promise.resolve();
  return (readerCodeRetirement ??= (async () => {
    // Include callers waiting for initialization or a lane, not just sent
    // batches: TokenizePool.close must never reject another producer's queue.
    while (readerCodeOperations.size) await Promise.allSettled([...readerCodeOperations]);
    if (readerCodeOwners) return;
    const pool = activeReaderCodePool;
    activeReaderCodePool = undefined;
    await pool?.close();
  })().finally(() => {
    readerCodeRetirement = undefined;
  }));
};
export const readerCodePool = {
  lanes: () =>
    activeReaderCodePool?.lanes ?? captureDisplayLanes() ?? HIGHLIGHT_LANES ?? defaultTokenizeLanes(),
  /** A production wave owns this pool until all its projects have joined.
   * Overlapping owners share it; the last release drains calls and retires it. */
  retain() {
    readerCodeOwners++;
    let released;
    return () =>
      (released ??= (async () => {
        readerCodeOwners--;
        await retireReaderCodePool();
      })());
  },
  async tokenize(language, text) {
    // A new command cannot allocate replacement runtimes before the prior
    // wave's actual worker termination finishes. A concurrent owner can keep
    // the current generation alive while its retirement is still draining.
    while (readerCodeRetirement) await readerCodeRetirement;
    // Rendering imports can precede phase admission. Size the actual pool only
    // after its caller has installed the phase/worker lease.
    activeReaderCodePool ??= new TokenizePool({
      lanes: captureDisplayLanes() ?? HIGHLIGHT_LANES ?? defaultTokenizeLanes(),
    });
    const work = activeReaderCodePool.tokenize(language, text);
    readerCodeOperations.add(work);
    try {
      return await work;
    } finally {
      readerCodeOperations.delete(work);
    }
  },
  close: retireReaderCodePool,
};
// Semantic entrypoints, not a hand-maintained transitive file list. The runtime
// constructs the real highlighter on both serial and worker paths; changing it
// must invalidate frozen navigation display as well as ordinary code blocks.
export const CODE_DISPLAY_INPUT_ROOTS = Object.freeze([
  "compiler/renderer/code/code-display-tokenize.mjs",
  "render/code/rehype-reader-code.mjs",
]);
const displayInputs = [
  ...(await importClosure(
    CODE_DISPLAY_INPUT_ROOTS.map((name) => path.join(site, name)),
    { strict: true, omit: semanticClosureOmissions(path.dirname(site)) },
  )),
].map(([file, bytes]) => [
  path.relative(site, file).split(path.sep).join("/"),
  bytes === null ? null : digest(bytes),
]);
const lockBytes = readFileSync(path.join(site, "package-lock.json"));
// These are the actual bare imports in the tokenizer/grammar/artifact closure.
// Monaco supplies the deterministic linkComputer used by code-artifact.mjs.
export const CODE_DISPLAY_PACKAGE_ROOTS = ["shiki", "@shikijs/rehype", "monaco-editor"];
// Tokenization consumes language, source text and this kernel closure. Window
// origins/cropping are downstream projections; changing those cannot change a
// frozen whole-source artifact and must not start TextMate again.
export const CODE_TOKEN_KEY = keyOf(
  "source-code-tokenization/1",
  shikiThemes,
  shikiTokenization,
  packageLockSlice(lockBytes.toString("utf8"), CODE_DISPLAY_PACKAGE_ROOTS),
  ...displayInputs,
);
export const SOURCE_WINDOW_DISPLAY_KEY = keyOf(
  "source-code-window-display/1",
  CODE_TOKEN_KEY,
  codeArtifactWindow.toString(),
  SOURCE_POSITION_ABI,
  sourceWindowGeometry.toString(),
  sourceWindowDisplayOrigin.toString(),
);
export const CODE_DISPLAY_KEY = keyOf(
  "source-code-display/8",
  SOURCE_WINDOW_DISPLAY_KEY,
  sourceWindowMaxColumn.toString(),
  sourceWindowNewlines.toString(),
);
export function sourceLanguage(name) {
  return languageForFilename(name) ?? "text";
}
export async function sourceCodeArtifact(cache, name, text, { language = sourceLanguage(name) } = {}) {
  const session = new CompilerSession(cache);
  const result = await session.node(
    "source-code-display",
    1,
    { language },
    [digest(text), CODE_TOKEN_KEY],
    // 整段分词交给池里的一条线程，调用方在这一步只是等回执。
    () => readerCodePool.tokenize(language, text),
  );
  return result.value;
}

/** Crop an already-tokenized file, retaining the lexical state inherited from all preceding lines. */
export function codeArtifactWindow(artifact, text, firstLine, firstColumn) {
  const lengths = text.split(/\r\n|\r|\n/u).map((line) => line.length);
  const crop = (table) =>
    lengths.map((length, index) => {
      const start = index === 0 ? firstColumn : 0;
      const source = table[firstLine - 1 + index] ?? [];
      if (!length || !source.length) return [];
      let token = 0;
      while (token + 2 < source.length && source[token + 2] <= start) token += 2;
      const runs = [0, source[token + 1]];
      for (let at = token + 2; at < source.length && source[at] < start + length; at += 2)
        runs.push(source[at] - start, source[at + 1]);
      return runs;
    });
  const links = (artifact.links ?? [])
    .filter(({ range }) => {
      const local = range.startLineNumber - firstLine;
      return (
        local >= 0 &&
        local < lengths.length &&
        range.endLineNumber === range.startLineNumber &&
        range.startColumn - 1 >= (local === 0 ? firstColumn : 0) &&
        range.endColumn - 1 <= (local === 0 ? firstColumn : 0) + lengths[local]
      );
    })
    .map(({ range, url }) => {
      const line = range.startLineNumber - firstLine + 1,
        column = line === 1 ? firstColumn : 0;
      return {
        url,
        range: {
          startLineNumber: line,
          endLineNumber: line,
          startColumn: range.startColumn - column,
          endColumn: range.endColumn - column,
        },
      };
    });
  return {
    ...artifact,
    links,
    lines: crop(artifact.lines),
    ...(artifact.lexical ? { lexical: crop(artifact.lexical) } : {}),
    hash: digest(text),
  };
}
