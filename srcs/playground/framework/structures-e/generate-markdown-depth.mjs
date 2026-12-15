import { readFile, mkdir } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Produces ordinary source, with no alternative parser or reader.
export async function* markdownDepth(depth, template) {
  template ??= await readFile(
    new URL("./markdown-depth.md.in", import.meta.url),
    "utf8",
  );
  const [before, after] = template.split("<!-- LIST_DEPTH -->");
  yield before;
  for (let index = 1; index <= depth; index++)
    yield `${"   ".repeat(index - 1)}1. DeepListReading_${String(index).padStart(6, "0")}，第 ${index} 级的列表正文。\n`;
  yield `${"   ".repeat(depth)}1. DeepListReading_Leaf，最深层列表的完整叶节点。\n`;
  yield after;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const target = process.argv[2],
    depth = Number(process.argv[3] ?? 300);
  if (!target || !Number.isSafeInteger(depth) || depth < 1)
    throw Error(
      "用法：node generate-markdown-depth.mjs <目标 Markdown> [列表深度，默认 300]",
    );
  const output = resolve(target);
  await mkdir(dirname(output), { recursive: true });
  const stream = createWriteStream(output, { encoding: "utf8" });
  for await (const text of markdownDepth(depth))
    if (!stream.write(text)) await once(stream, "drain");
  stream.end();
  await once(stream, "finish");
  console.log(output);
}
