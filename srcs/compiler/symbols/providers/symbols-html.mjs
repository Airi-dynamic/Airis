export async function htmlParserDigest() {
  return parserPackageDigest(parse5Root, { subdirectory: "dist", extensions: [".js"] });
}
import { utf8Positions, parserPackageDigest } from "../../document/input/parser-inputs.mjs";
/** Frozen HTML source roles. Parsing is static; browser scripts and CSS never execute here. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "parse5";
import { digest, keyOf } from "../../storage/content-identity.mjs";

const parse5Root = fileURLToPath(new URL("../../../node_modules/parse5/", import.meta.url));
const guideFile = fileURLToPath(new URL("../guides/html.json", import.meta.url));
const historicalAttributes = new Set([
  "lang",
  "charset",
  "http-equiv",
  "content",
  "name",
  "rel",
  "href",
  "id",
  "type",
  "sizes",
  "xmlns",
  "xlink",
  "style",
  "viewBox",
  "d",
  "src",
  "onload",
]);

function valueSpan(source, location) {
  const raw = source.slice(location.startOffset, location.endOffset);
  const equals = raw.indexOf("=");
  if (equals < 0) return null;
  let start = equals + 1;
  while (/\s/.test(raw[start] ?? "")) start++;
  const quote = raw[start] === '"' || raw[start] === "'" ? raw[start++] : null;
  let end = quote ? raw.indexOf(quote, start) : raw.length;
  if (end < 0) return null;
  if (!quote) while (end > start && /\s/.test(raw[end - 1])) end--;
  return {
    start: location.startOffset + start,
    end: location.startOffset + end,
    literal: raw.slice(start, end),
  };
}

export async function indexHtml(workspace, names, configuration) {
  if (
    configuration.parser?.version !== "7.3.0" ||
    JSON.parse(await readFile(path.join(parse5Root, "package.json"))).version !== "7.3.0" ||
    (await htmlParserDigest()) !== configuration.parser?.digest
  )
    throw Error("HTML parser differs from frozen configuration");
  const guideBytes = await readFile(guideFile);
  if (digest(guideBytes) !== configuration.parser?.guidesSha256)
    throw Error("HTML guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "html" ||
    corpus.syntaxVersion !== "HTML Living Standard source subset; parse5 7.3.0"
  )
    throw Error("unsupported HTML guide corpus");
  const guides = {};
  for (const [tag, [category, detail]] of Object.entries(corpus.tags)) {
    if (!corpus.categories[category] || detail.length < 10) throw Error(`incomplete HTML tag card: ${tag}`);
    const card = {
      titleZh: `HTML <${tag}>`,
      bodyZh: `${detail} ${corpus.categories[category]}`,
      sources: [{ title: "WHATWG HTML Standard", url: "https://html.spec.whatwg.org/multipage/" }],
    };
    guides[`tag:${tag}`] = { id: keyOf(corpus.syntaxVersion, `tag:${tag}`, card), language: "html", ...card };
  }
  for (const [attr, detail] of Object.entries(corpus.attributes)) {
    if (detail.length < 20) throw Error(`incomplete HTML attribute card: ${attr}`);
    const card = {
      titleZh: `HTML ${attr} 属性`,
      bodyZh: `${detail} ${corpus.categories.structure}`,
      sources: [{ title: "WHATWG HTML Standard", url: "https://html.spec.whatwg.org/multipage/" }],
    };
    guides[`attr:${attr}`] = {
      id: keyOf(corpus.syntaxVersion, `attr:${attr}`, card),
      language: "html",
      ...card,
    };
  }
  if (Object.keys(guides).length !== 19) throw Error("HTML historical guide set is incomplete");
  const files = {},
    compiled = [],
    symbols = [],
    occurrences = [],
    dynamic = [],
    unresolved = [];
  for (const name of names) {
    const raw = await readFile(path.join(workspace, name));
    const source = raw.toString("utf8");
    if (!Buffer.from(source).equals(raw)) throw Error(`HTML source is not UTF-8: ${name}`);
    const byteAt = utf8Positions(source);
    const errors = [];
    const doc = parse(source, { sourceCodeLocationInfo: true, onParseError: (error) => errors.push(error) });
    if (errors.length) throw Error(`HTML grammar diagnostic: ${name}:${errors[0].code}`);
    files[name] = { text: source, hash: digest(raw), language: "html" };
    compiled.push(name);
    const localIds = new Map();
    const fragmentLinks = [];
    const at = (start, end, target, role = "guide") => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= end ||
        end > source.length
      )
        throw Error(`HTML source span invalid: ${name}`);
      occurrences.push({
        file: name,
        start: byteAt[start],
        end: byteAt[end],
        [role === "guide" ? "guide" : "symbol"]: target,
        role,
      });
    };
    const visit = (node) => {
      if (node.tagName) {
        const guide = guides[`tag:${node.tagName}`];
        if (!guide) throw Error(`unaudited HTML element: ${name}:${node.tagName}`);
        const loc = node.sourceCodeLocation?.startTag;
        if (!loc) {
          // parse5 inserts spec-defined omitted html/head/body elements; they
          // are not source occurrences and must not receive invented positions.
          if (!["html", "head", "body"].includes(node.tagName))
            throw Error(`HTML source tag was synthesized: ${name}:${node.tagName}`);
          for (const child of node.childNodes ?? []) visit(child);
          return;
        }
        at(loc.startOffset, loc.startOffset + node.tagName.length + 1, guide.id);
        for (const attr of node.attrs ?? []) {
          if (!historicalAttributes.has(attr.name))
            throw Error(`unaudited HTML attribute: ${name}:${attr.name}`);
          const entry =
            loc.attrs?.[attr.prefix ? `${attr.prefix}:${attr.name}`.toLowerCase() : attr.name.toLowerCase()];
          if (!entry) throw Error(`HTML attribute location missing: ${name}:${attr.name}`);
          if (guides[`attr:${attr.name}`])
            at(entry.startOffset, entry.startOffset + attr.name.length, guides[`attr:${attr.name}`].id);
          if (attr.name === "id") {
            const span = valueSpan(source, entry);
            if (!span || span.literal !== attr.value || !span.literal) {
              dynamic.push({
                file: name,
                start: byteAt[entry.startOffset],
                reason: "HTML id is entity-encoded or not a literal source value",
              });
            } else {
              if (localIds.has(span.literal))
                throw Error(`duplicate HTML id in frozen file: ${name}:${span.literal}`);
              const id = keyOf("html-id/1", name, span.literal);
              const symbol = {
                id,
                name: span.literal,
                kind: "html-id",
                language: "html",
                status: "static",
                definitions: [{ file: name, start: byteAt[span.start], end: byteAt[span.end] }],
              };
              symbols.push(symbol);
              localIds.set(span.literal, id);
              at(span.start, span.end, id, "definition");
            }
          } else if (attr.name === "href") {
            const span = valueSpan(source, entry);
            if (node.tagName === "a" && span?.literal.startsWith("#")) fragmentLinks.push(span);
            else
              dynamic.push({
                file: name,
                start: byteAt[entry.startOffset],
                reason: "HTML external or relative href depends on deployment URL and resource availability",
              });
          } else if (attr.name === "src" || attr.name === "style" || attr.name.startsWith("on")) {
            dynamic.push({
              file: name,
              start: byteAt[entry.startOffset],
              reason: `HTML ${attr.name} is loaded or executed by the browser; external or inline program is not inferred`,
            });
          }
        }
        if (node.tagName === "script" || node.tagName === "style")
          dynamic.push({
            file: name,
            start: byteAt[loc.startOffset],
            reason: `embedded ${node.tagName} has a separate language/runtime semantic boundary`,
          });
      }
      for (const child of node.childNodes ?? []) visit(child);
    };
    visit(doc);
    for (const span of fragmentLinks) {
      const key = span.literal.slice(1);
      if (localIds.has(key)) at(span.start + 1, span.end, localIds.get(key), "reference");
      else
        unresolved.push({
          file: name,
          start: byteAt[span.start],
          reason: `no local HTML id for fragment ${span.literal}`,
        });
    }
  }
  if (
    (await htmlParserDigest()) !== configuration.parser.digest ||
    digest(await readFile(guideFile)) !== configuration.parser.guidesSha256
  )
    throw Error("HTML parser or guide corpus changed during indexing");
  return {
    version: 1,
    backend: "parse5-html/1",
    files,
    compiled,
    symbols,
    guides: Object.values(guides),
    occurrences,
    dynamic,
    unresolved,
    diagnostics: [],
    capabilities: {
      html: { definition: "local-id", references: "local-fragment-only", explain: "audited-subset" },
    },
  };
}
