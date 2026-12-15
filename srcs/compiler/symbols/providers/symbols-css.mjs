import { utf8Positions, parserPackageDigest } from "../../document/input/parser-inputs.mjs";
/** Frozen CSS source-role adapter. Rendering, cascade and runtime DOM stay dynamic. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { digest, keyOf } from "../../storage/content-identity.mjs";

const root = fileURLToPath(new URL("../../../node_modules/", import.meta.url));
const guideFile = fileURLToPath(new URL("../guides/css.json", import.meta.url));

export async function cssParserDigests() {
  return {
    postcss: await parserPackageDigest(path.join(root, "postcss")),
    selector: await parserPackageDigest(path.join(root, "postcss-selector-parser")),
  };
}

export async function indexCss(workspace, names, configuration) {
  if (
    configuration.parser?.postcssVersion !== "8.5.25" ||
    configuration.parser?.selectorVersion !== "7.1.6" ||
    JSON.parse(await readFile(path.join(root, "postcss/package.json"))).version !== "8.5.25" ||
    JSON.parse(await readFile(path.join(root, "postcss-selector-parser/package.json"))).version !== "7.1.6" ||
    JSON.stringify(await cssParserDigests()) !== JSON.stringify(configuration.parser?.digests)
  )
    throw Error("CSS parser packages differ from frozen configuration");
  const guideBytes = await readFile(guideFile);
  if (digest(guideBytes) !== configuration.parser.guidesSha256)
    throw Error("CSS guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "css" ||
    corpus.syntaxVersion !== "CSS historical subset; PostCSS 8.5.25" ||
    !["selector", "declaration", "keyframes", "charset", "custom-property"].every((key) => corpus.guides[key])
  )
    throw Error("unsupported CSS guide corpus");
  const guides = Object.fromEntries(
    Object.entries(corpus.guides).map(([key, value]) => {
      if (!value.titleZh || value.bodyZh.length < 80 || !value.sources?.length)
        throw Error(`incomplete CSS card: ${key}`);
      return [key, { id: keyOf(corpus.syntaxVersion, key, value), language: "css", ...value }];
    }),
  );
  const files = {},
    compiled = [],
    symbols = [],
    occurrences = [],
    dynamic = [];
  for (const name of names) {
    const raw = await readFile(path.join(workspace, name)),
      source = raw.toString("utf8");
    if (!Buffer.from(source).equals(raw)) throw Error(`CSS source is not UTF-8: ${name}`);
    const byteAt = utf8Positions(source);
    let ast;
    try {
      ast = postcss.parse(source, { from: name });
    } catch (error) {
      throw Error(`CSS parse failed: ${name}: ${error.reason ?? error.message}`, { cause: error });
    }
    files[name] = { text: source, hash: digest(raw), language: "css" };
    compiled.push(name);
    const at = (start, end, target, role = "guide") => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= end ||
        end > source.length
      )
        throw Error(`CSS source span invalid: ${name}`);
      occurrences.push({
        file: name,
        start: byteAt[start],
        end: byteAt[end],
        [role === "guide" ? "guide" : "symbol"]: target,
        role,
      });
    };
    ast.walk((node) => {
      const start = node.source?.start?.offset;
      if (!Number.isInteger(start)) throw Error(`CSS node lacks source location: ${name}`);
      if (node.type === "comment") return;
      if (node.type === "atrule") {
        if (node.name === "charset") {
          if (start !== 0 || !/^@charset\s+"[^"]+";/.test(source.slice(start)))
            throw Error(`CSS charset is not a valid leading byte declaration: ${name}`);
          at(start, start + 8, guides.charset.id);
        } else if (node.name === "keyframes" || node.name === "-webkit-keyframes") {
          const token = node.params.trim();
          if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(token))
            throw Error(`CSS dynamic keyframe name needs review: ${name}`);
          const head = source.slice(start, node.source.end.offset + 1);
          const pos = head.indexOf(token, node.name.length + 1);
          if (pos < 0) throw Error(`CSS keyframe source name not found: ${name}`);
          const begin = start + pos,
            id = keyOf("css-keyframes/1", name, node.name, token);
          symbols.push({
            id,
            name: token,
            kind: `css-${node.name}`,
            language: "css",
            status: "static",
            definitions: [{ file: name, start: byteAt[begin], end: byteAt[begin + token.length] }],
          });
          at(begin, begin + token.length, id, "definition");
          at(start, start + node.name.length + 1, guides.keyframes.id);
          dynamic.push({
            file: name,
            start: byteAt[start],
            reason: "keyframe use and active animation depend on cascade, element state and browser timing",
          });
        } else throw Error(`unaudited CSS at-rule: ${name}:${node.name}`);
      } else if (node.type === "rule") {
        const selector = node.selector;
        if (node.parent?.type === "atrule" && /keyframes$/.test(node.parent.name)) {
          if (!/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/.test(selector))
            throw Error(`unaudited CSS keyframe selector: ${name}:${selector}`);
          at(start, start + selector.length, guides.keyframes.id);
        } else {
          try {
            selectorParser().astSync(selector);
          } catch (error) {
            throw Error(`CSS selector grammar diagnostic: ${name}:${error.message}`, { cause: error });
          }
          if (source.slice(start, start + selector.length) !== selector)
            throw Error(`CSS selector location mismatch: ${name}`);
          at(start, start + selector.length, guides.selector.id);
          dynamic.push({
            file: name,
            start: byteAt[start],
            reason: "selector matches runtime DOM and state; no unique frozen element target is inferred",
          });
        }
      } else if (node.type === "decl") {
        if (source.slice(start, start + node.prop.length) !== node.prop)
          throw Error(`CSS declaration location mismatch: ${name}`);
        const card = node.prop.startsWith("--") ? "custom-property" : "declaration";
        at(start, start + node.prop.length, guides[card].id);
        if (node.prop.startsWith("--")) {
          const id = keyOf("css-custom-property/1", name, start, node.prop);
          symbols.push({
            id,
            name: node.prop,
            kind: "css-custom-property",
            language: "css",
            status: "static",
            definitions: [{ file: name, start: byteAt[start], end: byteAt[start + node.prop.length] }],
          });
          at(start, start + node.prop.length, id, "definition");
        }
        if (/\bvar\s*\(/.test(node.value) || /^(?:-webkit-)?animation(?:-name)?$/.test(node.prop))
          dynamic.push({
            file: name,
            start: byteAt[start],
            reason: "CSS variable or animation value resolves after cascade and runtime element state",
          });
      } else throw Error(`unaudited CSS node: ${name}:${node.type}`);
    });
  }
  if (
    JSON.stringify(await cssParserDigests()) !== JSON.stringify(configuration.parser.digests) ||
    digest(await readFile(guideFile)) !== configuration.parser.guidesSha256
  )
    throw Error("CSS parser or guides changed during indexing");
  return {
    version: 1,
    backend: "postcss-css/1",
    files,
    compiled,
    symbols,
    guides: Object.values(guides),
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities: {
      css: {
        definition: "local-keyframes-custom-properties",
        references: "dynamic",
        explain: "audited-subset",
      },
    },
  };
}
