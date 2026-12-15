import { utf8Positions, parserPackageDigest } from "../../document/input/parser-inputs.mjs";
/** Exact-source SCSS roles with a declared, non-equivalent Element UI substitute. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as sass from "sass";
import scss from "postcss-scss";
import selectorParser from "postcss-selector-parser";
import { digest, keyOf } from "../../storage/content-identity.mjs";

const modules = fileURLToPath(new URL("../../../node_modules/", import.meta.url));
const guideFile = fileURLToPath(new URL("../guides/scss.json", import.meta.url));
const siteRoot = fileURLToPath(new URL("../../../../", import.meta.url));
// The Element UI substitute is site data: the locked project names its manifest
// (parser.dependency, an assets/ path), so the framework carries no site path.
function dependencyFile(parser) {
  const name = parser.dependency;
  if (
    typeof name !== "string" ||
    !name.startsWith("assets/") ||
    name.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw Error("SCSS configuration must declare parser.dependency as an assets/ path");
  return path.join(siteRoot, name);
}

export async function scssParserDigests() {
  return {
    sass: await parserPackageDigest(path.join(modules, "sass")),
    postcssScss: await parserPackageDigest(path.join(modules, "postcss-scss")),
    selector: await parserPackageDigest(path.join(modules, "postcss-selector-parser")),
  };
}

export async function indexScss(workspace, names, configuration, snapshot) {
  const parser = configuration.parser;
  if (
    parser?.sassVersion !== "1.93.2" ||
    parser?.postcssScssVersion !== "4.0.9" ||
    parser?.selectorVersion !== "7.1.6" ||
    JSON.parse(await readFile(path.join(modules, "sass/package.json"))).version !== "1.93.2" ||
    JSON.parse(await readFile(path.join(modules, "postcss-scss/package.json"))).version !== "4.0.9" ||
    JSON.parse(await readFile(path.join(modules, "postcss-selector-parser/package.json"))).version !==
      "7.1.6" ||
    !sass.info.startsWith("dart-sass\t1.93.2") ||
    JSON.stringify(await scssParserDigests()) !== JSON.stringify(parser.digests)
  )
    throw Error("SCSS parser/compiler packages differ from frozen configuration");
  const guideBytes = await readFile(guideFile),
    dependencyBytes = await readFile(dependencyFile(parser));
  if (digest(guideBytes) !== parser.guidesSha256 || digest(dependencyBytes) !== parser.dependencySha256)
    throw Error("SCSS guide or dependency manifest differs from frozen configuration");
  const corpus = JSON.parse(guideBytes),
    dependency = JSON.parse(dependencyBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "scss" ||
    corpus.syntaxVersion !== "Dart Sass 1.93.2 / PostCSS SCSS 4.0.9 historical subset" ||
    Object.keys(corpus.guides).sort().join() !== "declaration,import,nested,variable"
  )
    throw Error("unsupported SCSS guide corpus");
  if (
    dependency.schema !== 1 ||
    dependency.dependency !== "element-ui" ||
    dependency.revision !== "600e816e90d4aeb7702ba2899ac22a4d202804de" ||
    dependency.historicalRange !== "^2.8.2" ||
    dependency.historicallyEquivalent !== false ||
    dependency.sassVersion !== "1.93.2" ||
    !Array.isArray(dependency.paths) ||
    dependency.paths.length !== 97
  )
    throw Error("unsupported or falsely equivalent Element UI dependency declaration");
  const guides = Object.fromEntries(
    Object.entries(corpus.guides).map(([key, card]) => {
      if (!card.titleZh || card.bodyZh.length < 80 || !card.sources?.length)
        throw Error(`incomplete SCSS card: ${key}`);
      return [key, { id: keyOf(corpus.syntaxVersion, key, card), language: "scss", ...card }];
    }),
  );
  const files = {},
    compiled = [],
    symbols = [],
    occurrences = [],
    dynamic = [];
  const mount = path.join(workspace, "element-ui");
  for (const name of names) {
    const raw = await readFile(path.join(workspace, name)),
      source = raw.toString("utf8");
    if (!Buffer.from(source).equals(raw)) throw Error(`SCSS source is not UTF-8: ${name}`);
    const byteAt = utf8Positions(source);
    let ast;
    try {
      ast = scss.parse(source, { from: name });
    } catch (error) {
      throw Error(`SCSS grammar diagnostic: ${name}:${error.reason ?? error.message}`, { cause: error });
    }
    files[name] = { text: source, hash: digest(raw), language: "scss" };
    compiled.push(name);
    const at = (start, end, target, role = "guide") => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= end ||
        end > source.length
      )
        throw Error(`SCSS source span invalid: ${name}`);
      occurrences.push({
        file: name,
        start: byteAt[start],
        end: byteAt[end],
        [role === "guide" ? "guide" : "symbol"]: target,
        role,
      });
    };
    let imports = 0;
    ast.walk((node) => {
      const start = node.source?.start?.offset;
      if (!Number.isInteger(start)) throw Error(`SCSS node lacks source location: ${name}`);
      if (node.type === "comment") return;
      if (node.type === "atrule") {
        if (
          node.name !== "import" ||
          node.params !== `"${dependency.import}"` ||
          !name.endsWith("element-variables.scss")
        )
          throw Error(`unaudited SCSS at-rule/import: ${name}:${node.name}`);
        imports++;
        at(start, start + 7, guides.import.id);
        dynamic.push({
          file: name,
          start: byteAt[start],
          reason:
            "Element UI v2.8.2 is an explicit public substitute for an unlocked historical ^2.8.2 range; historical equivalence is not proven",
        });
      } else if (node.type === "rule") {
        if (source.slice(start, start + node.selector.length) !== node.selector)
          throw Error(`SCSS selector location mismatch: ${name}`);
        try {
          selectorParser().astSync(node.selector);
        } catch (error) {
          throw Error(`SCSS selector grammar diagnostic: ${name}:${error.message}`, { cause: error });
        }
        at(start, start + node.selector.length, guides.nested.id);
        dynamic.push({
          file: name,
          start: byteAt[start],
          reason: "SCSS selector expands during compilation and matches runtime DOM",
        });
      } else if (node.type === "decl") {
        const key = node.prop.startsWith("$") ? "variable" : "declaration";
        if (source.slice(start, start + node.prop.length) !== node.prop)
          throw Error(`SCSS declaration location mismatch: ${name}`);
        at(start, start + node.prop.length, guides[key].id);
        if (key === "variable") {
          const id = keyOf("scss-local-variable/1", name, node.prop);
          symbols.push({
            id,
            name: node.prop,
            kind: "scss-variable",
            language: "scss",
            status: "static",
            definitions: [{ file: name, start: byteAt[start], end: byteAt[start + node.prop.length] }],
          });
          at(start, start + node.prop.length, id, "definition");
        }
      } else throw Error(`unaudited SCSS AST node: ${name}:${node.type}`);
    });
    if (name.endsWith("element-variables.scss") ? imports !== 1 : imports !== 0)
      throw Error(`SCSS import count differs from audited historical source: ${name}`);
    let result;
    try {
      result = sass.compileString(source, {
        syntax: "scss",
        logger: sass.Logger.silent,
        importers: [
          {
            findFileUrl(url) {
              if (url.startsWith("~element-ui/"))
                return pathToFileURL(path.join(mount, url.slice("~element-ui/".length)));
              return null;
            },
          },
        ],
      });
    } catch (error) {
      throw Error(`SCSS compiler diagnostic: ${name}:${error.message}`, { cause: error });
    }
    const loaded = [
      ...new Set(
        result.loadedUrls
          .filter((url) => url.protocol === "file:")
          .map((url) => path.relative(mount, fileURLToPath(url)).split(path.sep).join("/")),
      ),
    ].sort();
    if (imports) {
      if (
        JSON.stringify(loaded) !== JSON.stringify(dependency.paths) ||
        digest(result.css) !== dependency.compiledCssSha256
      )
        throw Error(`Element UI import closure or compiled output differs from audited substitute: ${name}`);
      for (const selected of loaded) {
        if (selected.startsWith("../") || path.isAbsolute(selected))
          throw Error(`SCSS dependency escaped frozen mount: ${selected}`);
        const frozen = snapshot.files[`element-ui/${selected}`];
        if (
          !frozen ||
          frozen.role !== "dependency" ||
          digest(await readFile(path.join(mount, selected))) !== frozen.hash
        )
          throw Error(`SCSS loaded an unfrozen or changed dependency: ${selected}`);
      }
    } else if (loaded.length) throw Error(`SCSS unexpectedly loaded a dependency: ${name}`);
  }
  if (
    JSON.stringify(await scssParserDigests()) !== JSON.stringify(parser.digests) ||
    digest(await readFile(guideFile)) !== parser.guidesSha256 ||
    digest(await readFile(dependencyFile(parser))) !== parser.dependencySha256
  )
    throw Error("SCSS parser, guides or dependency declaration changed during indexing");
  return {
    version: 1,
    backend: "dart-sass-scss/1",
    files,
    compiled,
    symbols,
    guides: Object.values(guides),
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities: {
      scss: {
        definition: "local-variables",
        references: "dynamic-import-and-dom",
        explain: "audited-public-substitute",
      },
    },
  };
}
