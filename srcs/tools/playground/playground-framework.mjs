import path from "node:path";
import { access, readFile, readdir, mkdir } from "node:fs/promises";
import YAML from "yaml";
import { formatSectionMirrors } from "../../scripts/markdown/format-section-mirrors.mjs";
import { writeIfChanged, writeChunksIfChanged } from "./playground-files.mjs";
import { resourceDeclarationFile } from "../../scripts/config/resource-layout.mjs";
import { markdownDepth } from "../../playground/framework/structures-e/generate-markdown-depth.mjs";
import { frameworkSearch } from "../../playground/framework/source-range/prepare-search.mjs";
import {
  reviewRangeDocument,
  bindFrameworkSourceRange,
  generateFrameworkReview,
} from "./playground-framework-source.mjs";

const withoutFinalNewline = (text) => text.replace(/\r?\n$/u, "");
// A single pass keeps source text literal, including any template-like tokens
// inside the inserted code. The material itself is versioned under assets.
const fill = (text, values) =>
  text.replace(/\{\{([a-z]+)\}\}/gu, (token, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : token,
  );

/** Human inspection material goes through the production compiler, including
 * frozen local-source admission. Nothing here substitutes invented semantics. */
export async function generateFramework({
  root,
  minimap = true,
  sections = 0,
  depth = 0,
  paragraphs = 0,
  only,
  signal,
}) {
  if ([sections, depth, paragraphs].some((value) => !Number.isSafeInteger(value) || value < 0))
    throw Error("SECTIONS、DEPTH 和 PARAGRAPHS 必须为非负整数；0 不扩展对应规模材料");
  const definition = JSON.parse(await readFile(path.join(root, "srcs/playground/collections.json"), "utf8"))[
      "playground/framework"
    ],
    { entry, continuous, deep, search, sourceRange: sourceRangeDocument } = definition.documents,
    resources = path.join(root, definition.directory),
    destination = path.join(root, "docs/playground/framework"),
    wants = (name) => !only || only.includes(name),
    read = (name) => readFile(path.join(resources, name), "utf8");
  let fixtureInputs, contextInput;
  const fixtures = () => (fixtureInputs ??= read("sources.json").then(JSON.parse)),
    excerpts = new Map();
  const excerptFor = async ({ project, file, language }) => {
    const key = JSON.stringify([project, file, language]);
    if (excerpts.has(key)) return excerpts.get(key);
    signal?.throwIfAborted();
    const configuration = YAML.parse(
      await readFile(resourceDeclarationFile(root, "sources", project), "utf8"),
    );
    if (configuration.kind !== "local") throw Error(`检查源码需要本地工程：${project}`);
    const source = await readFile(path.join(root, configuration.path, file), "utf8"),
      text = withoutFinalNewline(source),
      lines = text.split(/\r?\n/u).length,
      contextTemplate = await (contextInput ??= read("source-context.md.in").then(withoutFinalNewline));
    const excerpt = fill(contextTemplate, { source: `${project}/${file}`, lines, language, code: text });
    excerpts.set(key, excerpt);
    return excerpt;
  };
  let changed = 0;
  // A selected Context source needs only its actual excerpt. Do not construct
  // the unselected main document, six-language collection or long code rows.
  if (wants(entry)) {
    // The rendered and retained versions must both own the same image under
    // the collection's frozen document tree, including during live updates.
    changed += Number(
      await writeIfChanged(
        path.join(destination, "assets/reading-surface.svg"),
        await read("reading-surface.svg"),
      ),
    );
    let document = (await read(entry)).replace("<!-- SCALE_LINKS -->", await read("scale-links.md"));
    const [codeRow, readingSection] = await Promise.all(
      ["long-code-row.cpp.in", "long-reading-section.md.in"].map(async (name) =>
        withoutFinalNewline(await read(name)),
      ),
    );
    const sourceExcerpts = [];
    for (const fixture of await fixtures()) sourceExcerpts.push(await excerptFor(fixture));
    document = document.replace("<!-- SOURCE_FIXTURES -->", sourceExcerpts.join("\n\n"));
    document = document.replace(
      "<!-- LONG_CODE -->",
      "~~~cpp\n" +
        Array.from({ length: 640 }, (_, index) => fill(codeRow, { line: index + 1 })).join("\n") +
        "\n~~~",
    );
    const plain = [];
    for (const [name, language, description] of [
      [
        "code-surface.cpp",
        "cpp",
        "describe 把源码标签数、原始字符串和地址拼在一起。地址中的双斜杠和原始字符串中的注释符都属于字符串，行末的中文才是注释。",
      ],
      [
        "code-surface.txt",
        "text",
        "第一行用制表符分列，第二行含有组合字符，末行保留连续空格。复制三行再粘到纯文本编辑器中，可以逐行对读。",
      ],
      [
        "commands.sh",
        "bash",
        "前两条命令分别按默认设置打开 DSL 和框架样稿。后两条命令用 MAP 显式开启或关闭缩略图。",
      ],
    ])
      plain.push(
        `${description}\n\n<!-- context: NO_NEED_TO_EXPLAIN -->\n~~~${language}\n${withoutFinalNewline(await read(name))}\n~~~`,
      );
    document = document.replace("<!-- PLAIN_CODE_FIXTURES -->", plain.join("\n\n"));
    const continuation = [];
    for (let index = 1; index <= 24; index++) {
      const key =
        index === 12 ? "frontend-long-middle" : index === 24 ? "frontend-long-end" : `frontend-long-${index}`;
      continuation.push(fill(readingSection, { index, key }));
    }
    document = document.replace("<!-- LONG_DOCUMENT -->", continuation.join("\n\n"));
    changed += Number(
      await writeIfChanged(
        path.join(destination, entry),
        formatSectionMirrors(document, { filename: entry }).output,
      ),
    );
  }
  for (const name of await readdir(resources)) {
    signal?.throwIfAborted();
    if (!/^\d+-.*\.md$/u.test(name) || name === entry || !wants(name)) continue;
    let text = await read(name);
    if (text.includes("<!-- GO_SOURCE_FIXTURE -->"))
      text = text.replace(
        "<!-- GO_SOURCE_FIXTURE -->",
        await excerptFor((await fixtures()).findLast((row) => row.language === "go")),
      );
    changed += Number(
      await writeIfChanged(
        path.join(destination, name),
        formatSectionMirrors(text, { filename: name }).output,
      ),
    );
  }
  if (wants(continuous))
    changed += Number(
      await writeChunksIfChanged(
        path.join(destination, continuous),
        async function* () {
          const [before, after] = (await read("continuous-document.md")).split(
              "<!-- CONTINUOUS_SECTIONS -->",
            ),
            section = await read("continuous-section.md");
          yield formatSectionMirrors(before, { filename: continuous }).output;
          for (let number = 1; number <= sections; number++) {
            signal?.throwIfAborted();
            yield formatSectionMirrors(fill(section, { number, key: "continuous-" + number })).output + "\n";
          }
          yield after;
        },
        signal,
      ),
    );
  if (wants(search))
    changed += Number(
      await writeChunksIfChanged(
        path.join(destination, search),
        () =>
          frameworkSearch({
            paragraphsPerSection: paragraphs,
            signal,
            format: (text, opening) => formatSectionMirrors(text, opening ? { filename: search } : {}).output,
          }),
        signal,
      ),
    );
  if (wants(deep))
    changed += Number(
      await writeChunksIfChanged(
        path.join(destination, deep),
        async function* () {
          const template = formatSectionMirrors(await read("structures-e/markdown-depth.md.in"), {
            filename: deep,
          }).output;
          yield* markdownDepth(depth, template);
        },
        signal,
      ),
    );
  if (wants(sourceRangeDocument)) {
    changed += Number(
      await writeIfChanged(
        path.join(destination, sourceRangeDocument),
        formatSectionMirrors(await read("source-range/" + sourceRangeDocument), {
          filename: sourceRangeDocument,
        }).output,
      ),
    );
    await bindFrameworkSourceRange(root, sourceRangeDocument);
  }
  if (wants(reviewRangeDocument)) {
    const reviewDestination = path.join(path.dirname(destination), "framework-review");
    await mkdir(reviewDestination, { recursive: true });
    changed += await generateFrameworkReview(root, path.join(reviewDestination, reviewRangeDocument), signal);
  }
  const hasCollection = await access(path.join(destination, "collection.yaml")).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (!only || !hasCollection) {
    const configuration = YAML.parse(await read("collection.yaml"));
    configuration.minimap = minimap;
    changed += Number(
      await writeIfChanged(path.join(destination, "collection.yaml"), YAML.stringify(configuration)),
    );
  }
  return {
    collection: "playground/framework",
    collections: ["playground/framework", "playground/framework-review"],
    entry: `playground/framework/${entry}`,
    changed,
    scale: { sections, depth, paragraphs },
  };
}
