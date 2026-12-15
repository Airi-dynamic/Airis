export async function lessParserDigest() {
  return parserPackageDigest(packageRoot, { subdirectory: "lib" });
}
import { utf8Positions, parserPackageDigest } from "../../document/input/parser-inputs.mjs";
/** Audited Less source subset. Parses AST without compiling CSS or reading imports. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import less from "less";
import { digest, keyOf } from "../../storage/content-identity.mjs";

const packageRoot = fileURLToPath(new URL("../../../node_modules/less/", import.meta.url));
const guideFile = fileURLToPath(new URL("../guides/less.json", import.meta.url));
const nodeTypes = new Set([
  "Ruleset",
  "Selector",
  "Element",
  "Declaration",
  "Anonymous",
  "Comment",
  "Value",
  "Expression",
  "Color",
  "Dimension",
  "Keyword",
]);

function inspect(node) {
  if (!node || typeof node !== "object" || !node.type) return;
  if (!nodeTypes.has(node.type)) throw Error(`unaudited Less AST role: ${node.type}`);
  const children = [
    ...(node.rules ?? []),
    ...(node.selectors ?? []),
    ...(node.elements ?? []),
    ...(Array.isArray(node.value)
      ? node.value
      : node.value && typeof node.value === "object"
        ? [node.value]
        : []),
    ...(Array.isArray(node.name) ? node.name : []),
  ];
  for (const child of children) inspect(child);
}

export async function indexLess(workspace, names, configuration) {
  if (
    configuration.parser?.version !== "4.4.2" ||
    JSON.parse(await readFile(path.join(packageRoot, "package.json"))).version !== "4.4.2" ||
    (await lessParserDigest()) !== configuration.parser?.digest
  )
    throw Error("Less.js parser differs from frozen configuration");
  const guideBytes = await readFile(guideFile);
  if (digest(guideBytes) !== configuration.parser.guidesSha256)
    throw Error("Less guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "less" ||
    corpus.syntaxVersion !== "Less.js 4.4.2 historical stylesheet subset" ||
    Object.keys(corpus.guides).sort().join() !== "declaration,nested,parent"
  )
    throw Error("unsupported Less guide corpus");
  const guides = Object.fromEntries(
    Object.entries(corpus.guides).map(([key, value]) => {
      if (!value.titleZh || value.bodyZh.length < 80 || !value.sources?.length)
        throw Error(`incomplete Less card: ${key}`);
      return [key, { id: keyOf(corpus.syntaxVersion, key, value), language: "less", ...value }];
    }),
  );
  const files = {},
    compiled = [],
    occurrences = [],
    dynamic = [];
  for (const name of names) {
    const raw = await readFile(path.join(workspace, name)),
      source = raw.toString("utf8");
    if (!Buffer.from(source).equals(raw)) throw Error(`Less source is not UTF-8: ${name}`);
    const byteAt = utf8Positions(source);
    if (/(?:^|\n)\s*@import\b/.test(source))
      throw Error(`Less import requires a frozen dependency adapter: ${name}`);
    let root;
    try {
      root = await less.parse(source, { filename: path.join(workspace, name), javascriptEnabled: false });
    } catch (error) {
      throw Error(`Less parse failed: ${name}:${error.message}`, { cause: error });
    }
    inspect(root);
    files[name] = { text: source, hash: digest(raw), language: "less" };
    compiled.push(name);
    const at = (start, end, key) => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= end ||
        end > source.length
      )
        throw Error(`Less source span invalid: ${name}`);
      occurrences.push({
        file: name,
        start: byteAt[start],
        end: byteAt[end],
        guide: guides[key].id,
        role: "guide",
      });
    };
    const visit = (ruleset) => {
      if (ruleset.type !== "Ruleset") throw Error(`unaudited Less rule role: ${name}:${ruleset.type}`);
      const selectors = ruleset.selectors ?? [];
      if (selectors.length) {
        const brace = source.indexOf("{", selectors.at(-1).index);
        if (brace < 0) throw Error(`Less selector has no source block: ${name}`);
        selectors.forEach((selector, index) => {
          if (selector.type !== "Selector" || !Number.isInteger(selector.index))
            throw Error(`unaudited Less selector position: ${name}`);
          const end = index + 1 < selectors.length ? selectors[index + 1].index : brace;
          const text = source.slice(selector.index, end).trim().replace(/,\s*$/, "").trim();
          if (!text || /[{};]/.test(text) || text.includes("("))
            throw Error(`Less selector requires further scope audit: ${name}:${text}`);
          at(selector.index, selector.index + text.length, "nested");
          dynamic.push({
            file: name,
            start: byteAt[selector.index],
            reason: "nested Less selector expands against parent selector and matches runtime DOM",
          });
          if (text.includes("&")) {
            const parent = selector.index + text.indexOf("&");
            at(parent, parent + 1, "parent");
          }
        });
      }
      for (const child of ruleset.rules ?? []) {
        if (child.type === "Comment") continue;
        if (child.type === "Ruleset") visit(child);
        else if (child.type === "Declaration") {
          const key = child.name?.map((part) => part.value).join("");
          if (
            !/^[a-zA-Z-]+$/.test(key) ||
            !Number.isInteger(child.index) ||
            source.slice(child.index, child.index + key.length) !== key
          )
            throw Error(`Less declaration needs a reviewed source role: ${name}:${key}`);
          at(child.index, child.index + key.length, "declaration");
        } else throw Error(`unaudited Less rule: ${name}:${child.type}`);
      }
    };
    visit(root);
  }
  if (
    (await lessParserDigest()) !== configuration.parser.digest ||
    digest(await readFile(guideFile)) !== configuration.parser.guidesSha256
  )
    throw Error("Less parser or guides changed during indexing");
  return {
    version: 1,
    backend: "lessjs-less/1",
    files,
    compiled,
    symbols: [],
    guides: Object.values(guides),
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities: {
      less: {
        definition: "none-in-historical-subset",
        references: "runtime-selectors",
        explain: "audited-subset",
      },
    },
  };
}
