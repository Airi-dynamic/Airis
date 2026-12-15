/** Human framework search material; no assertions or private reader protocol. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeChunksIfChanged } from "../../../tools/playground/playground-files.mjs";
const resource = path.dirname(fileURLToPath(import.meta.url));

export async function* frameworkSearch({
  sections = 4,
  paragraphsPerSection = 4096,
  signal,
  format = (text) => text,
} = {}) {
  if (
    !Number.isSafeInteger(sections) ||
    sections <= 0 ||
    !Number.isSafeInteger(paragraphsPerSection) ||
    paragraphsPerSection < 0 ||
    !Number.isSafeInteger(sections * paragraphsPerSection)
  )
    throw Error(
      "章节数必须为正整数，段落数必须为非负整数，段落总数须能精确编号",
    );
  const [opening, sectionTemplate, paragraph, ending] = await Promise.all(
    [
      "search.md.in",
      "search-section.md.in",
      "search-paragraph.md.in",
      "search-ending.md.in",
    ].map((name) => fs.readFile(path.join(resource, name), "utf8")),
  );
  signal?.throwIfAborted();
  yield format(opening, true);
  let ordinal = 0;
  if (paragraphsPerSection)
    for (let section = 1; section <= sections; section++) {
      signal?.throwIfAborted();
      yield format(
        sectionTemplate.replaceAll("@@SECTION@@", String(section)),
        false,
      ) + "\n";
      for (let row = 0; row < paragraphsPerSection; row++) {
        ordinal++;
        let value = ordinal,
          word = "vocabulary";
        do {
          word += String.fromCharCode(97 + (value % 26));
          value = Math.floor(value / 26);
        } while (value);
        signal?.throwIfAborted();
        yield paragraph
          .replaceAll("@@ORDINAL@@", String(ordinal).padStart(5, "0"))
          .replaceAll("@@WORD@@", word) + "\n";
      }
    }
  yield ending;
}

export async function prepareFrameworkSearch(documentPath, options = {}) {
  const { sections = 4, paragraphsPerSection = 4096, signal } = options;
  const changed = await writeChunksIfChanged(
    documentPath,
    () => frameworkSearch(options),
    signal,
  );
  return {
    documentPath,
    sections,
    paragraphs: sections * paragraphsPerSection,
    changed,
  };
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.stdout.write(
    JSON.stringify(await prepareFrameworkSearch(process.argv[2])) + "\n",
  );
