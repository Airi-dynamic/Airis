import { readFile, mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// Human inspection material. The normal compiler and reader own it.
const target = process.argv[2],
  count = Number(process.argv[3] ?? 64);
if (!target || !Number.isSafeInteger(count) || count < 1)
  throw Error("用法：node generate.mjs <目标 Markdown> [普通段落数，默认 64]");
const [template, paragraph] = await Promise.all([
  readFile(new URL("./document.md.in", import.meta.url), "utf8"),
  readFile(new URL("./paragraph.md.in", import.meta.url), "utf8"),
]);
const destination = resolve(target),
  [before, after] = template.split("<!-- APP_CONTINUATION -->");
await mkdir(dirname(destination), { recursive: true });
const output = await open(destination, "w");
try {
  await output.write(before);
  for (let at = 1; at <= count; at++)
    await output.write(paragraph.replaceAll("@@ORDINAL@@", String(at)) + "\n");
  await output.write(after);
} finally {
  await output.close();
}
process.stdout.write(destination + "\n");
