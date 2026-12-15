import postcss from "postcss";
import tokenize from "postcss/lib/tokenize";
import selectorParser from "postcss-selector-parser";
import { documentUriPlacement, placeSrcset, urlReferenceInput } from "./document-uri-placement.mjs";
import {
  identityReferences,
  urlProperties,
  uriProperties,
  propertyKey,
} from "../page/document-web-reference-policy.mjs";
import { documentWebId, validateDocumentWebNamespace } from "../page/document-web-id.mjs";
import { compileDocumentPlacement } from "../page/document-web-fields.mjs";
export { documentWebId, validateDocumentWebNamespace, compileDocumentPlacement };

const decodeCss = (value) =>
  value.replace(
    /\\(?:([a-f0-9]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\r\f])|\r\n|[\n\r\f])/giu,
    (_escape, hex, character) => {
      if (!hex) return character ?? "";
      const point = Number.parseInt(hex, 16);
      return String.fromCodePoint(
        !point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? 0xfffd : point,
      );
    },
  );
const cssString = (value) =>
  '"' +
  value.replace(/[\\"\n\r\f]/gu, (character) =>
    character === "\\" || character === '"'
      ? "\\" + character
      : "\\" + character.codePointAt(0).toString(16) + " ",
  ) +
  '"';

function cssTokens(value) {
  const reader = tokenize(new postcss.Input(value), { ignoreErrors: true });
  const tokens = [];
  while (!reader.endOfFile()) tokens.push(reader.nextToken());
  return tokens;
}

// Use the CSS tokenizer's string/comment boundaries. A literal "url(#id)" in
// content or a comment is text, not a reference; escaped function names are IDs.
function mapCssFunctions(value, transform) {
  const tokens = cssTokens(value);
  const result = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token[0] !== "word") {
      result.push(token[1]);
      continue;
    }
    let name = token[1];
    while (tokens[index + 1]?.[0] === "word") name += tokens[++index][1];
    const opening = tokens[index + 1];
    if (opening?.[0] === "brackets") {
      index++;
      result.push(name, "(", transform(decodeCss(name).toLowerCase(), opening[1].slice(1, -1)), ")");
    } else if (opening?.[0] === "(") {
      const from = index + 2;
      let end = from,
        depth = 1;
      for (; end < tokens.length; end++) {
        if (tokens[end][0] === "(") depth++;
        if (tokens[end][0] === ")" && --depth === 0) break;
      }
      if (depth) result.push(name);
      else {
        result.push(
          name,
          "(",
          transform(
            decodeCss(name).toLowerCase(),
            tokens
              .slice(from, end)
              .map((item) => item[1])
              .join(""),
          ),
          ")",
        );
        index = end;
      }
    } else result.push(name);
  }
  return result.join("");
}

function localCssUrl(value, placeId, placeUri) {
  const tokens = cssTokens(value);
  const first = tokens.findIndex((token) => token[0] !== "space" && token[0] !== "comment");
  if (first < 0) return value;
  let end = first + 1;
  if (tokens[first][0] === "word") while (tokens[end]?.[0] === "word") end++;
  else if (tokens[first][0] !== "string") return value;
  if (tokens.slice(end).some((token) => token[0] !== "space" && token[0] !== "comment")) return value;
  const raw = tokens
    .slice(first, end)
    .map((token) => token[1])
    .join("");
  const uri = decodeCss(tokens[first][0] === "string" ? raw.slice(1, -1) : raw);
  const placed =
    uri.startsWith("#") && uri.length > 1 ? "#" + placeId(uri.slice(1)) : (placeUri?.(uri) ?? uri);
  if (placed === uri) return value;
  return (
    tokens
      .slice(0, first)
      .map((token) => token[1])
      .join("") +
    cssString(placed) +
    tokens
      .slice(end)
      .map((token) => token[1])
      .join("")
  );
}

function placeReference(key, value, placeId, placeUri) {
  if (Array.isArray(value)) return value.map((item) => placeReference(key, item, placeId, placeUri));
  if (typeof value !== "string" || !value) return value;
  if (key === "id") return placeId(value);
  if (identityReferences.has(key)) return value.replace(/[^\t\n\f\r ]+/gu, placeId);
  if (key === "href" || key === "xlinkhref") {
    const uri = urlReferenceInput(value);
    if (uri.startsWith("#") && uri.length > 1) return "#" + placeId(uri.slice(1));
  }
  if (placeUri) {
    if (uriProperties.has(key)) return placeUri(value);
    if (key === "srcset" || key === "imagesrcset") return placeSrcset(value, placeUri);
    if (key === "ping") return value.replace(/[^\t\n\f\r ]+/gu, placeUri);
  }
  return value;
}

function placeSelector(value, placeId, placeUri) {
  return selectorParser((tree) => {
    tree.walkIds((node) => {
      node.value = placeId(node.value);
    });
    tree.walkAttributes((node) => {
      if (!node.value || (node.operator !== "=" && node.operator !== "~=")) return;
      const key = propertyKey(node.attribute.replace(":", ""));
      const placed = placeReference(key, node.value, placeId, placeUri);
      if (placed !== node.value) node.setValue(placed, { quoteMark: node.quoteMark });
    });
  }).processSync(value);
}

function placeCssValue(value, placeId, placeUri) {
  return mapCssFunctions(value, (name, body) =>
    name === "url"
      ? localCssUrl(body, placeId, placeUri)
      : name === "selector"
        ? placeSelector(body, placeId, placeUri)
        : placeCssValue(body, placeId, placeUri),
  );
}

function placeScope(value, placeId, placeUri) {
  const tokens = cssTokens(value),
    result = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token[0] === "brackets")
      result.push("(", placeSelector(token[1].slice(1, -1), placeId, placeUri), ")");
    else if (token[0] === "(") {
      const from = index + 1;
      let end = from,
        depth = 1;
      for (; end < tokens.length; end++) {
        if (tokens[end][0] === "(") depth++;
        if (tokens[end][0] === ")" && --depth === 0) break;
      }
      if (depth) result.push(token[1]);
      else {
        result.push(
          "(",
          placeSelector(
            tokens
              .slice(from, end)
              .map((item) => item[1])
              .join(""),
            placeId,
            placeUri,
          ),
          ")",
        );
        index = end;
      }
    } else result.push(token[1]);
  }
  return result.join("");
}

function placeStylesheet(value, placeId, placeUri) {
  const root = postcss.parse(value);
  root.walkRules((rule) => {
    if (rule.parent?.type !== "atrule" || !/(?:^|-)keyframes$/iu.test(rule.parent.name))
      rule.selector = placeSelector(rule.selector, placeId, placeUri);
  });
  root.walkAtRules((rule) => {
    if (rule.name.toLowerCase() === "scope") rule.params = placeScope(rule.params, placeId, placeUri);
    else {
      if (rule.name.toLowerCase() === "import" && placeUri) {
        const tokens = cssTokens(rule.params),
          first = tokens.findIndex((token) => token[0] !== "space" && token[0] !== "comment");
        if (tokens[first]?.[0] === "string") {
          const token = tokens[first],
            uri = decodeCss(token[1].slice(1, -1)),
            placed = placeUri(uri);
          if (uri !== placed) token[1] = cssString(placed);
          rule.params = tokens.map((token) => token[1]).join("");
        }
      }
      rule.params = placeCssValue(rule.params, placeId, placeUri);
    }
  });
  root.walkDecls((declaration) => {
    declaration.value = placeCssValue(declaration.value, placeId, placeUri);
  });
  return root.toString();
}

/** Place accepted HTML5 nodes in one source realm before native serialization.
 * Opaque native-unit slots already belong to this realm and are not expanded.
 * Source text, domain identities and sandbox resources remain original inputs. */
export function placeDocumentWebIdentities(tree, namespace, location) {
  const placeUri = documentUriPlacement(location);
  if (namespace == null && !placeUri) return tree;
  validateDocumentWebNamespace(namespace);
  const placement = createDocumentWebPlacement({ namespace, location });
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "element") {
      for (const { name, value } of placement.attributes(
        Object.entries(node.properties ?? {}).map(([name, value]) => ({ name, value })),
      ))
        node.properties[name] = value;
      if (node.tagName === "style") {
        const text = (node.children ?? []).map((child) => child.value ?? "").join("");
        node.children = [{ type: "text", value: placeStylesheet(text, placement.id, placeUri) }];
        continue;
      }
    }
    for (const child of node.children ?? []) pending.push(child);
  }
  return tree;
}

/** Relocate an accepted contribution without re-entering Markdown/domain
 * production. Token spans preserve original text and incomplete container
 * boundaries; the same Web reference rules serve HAST and retained products. */
/** The native producer owns token boundaries. Page placement interprets the
 * same reference rules without tokenizing a completed contribution again. */
export function documentPlacementEdits(program, namespace, location) {
  return createDocumentWebPlacement({ namespace, location }).edits(program);
}

/** Native delivery supplies the complete old-to-current owner map. Authored
 * IDs share the ordinary namespace rules; their spelling never establishes
 * compiler ownership. Attributes and lexical HTML fields use this same realm. */
export function createDocumentWebPlacement({ namespace = null, location = null, ownedIds = [] } = {}) {
  validateDocumentWebNamespace(namespace);
  const placeUri = documentUriPlacement(location),
    owners = new Map(ownedIds),
    id = (value) => owners.get(value) ?? documentWebId(value, namespace),
    active = namespace != null || !!placeUri || owners.size > 0,
    reference = (key, value) =>
      key === "datacontextreturnselector" && value
        ? placeSelector(value, id, placeUri)
        : urlProperties.has(key) && typeof value === "string"
          ? placeCssValue(value, id, placeUri)
          : placeReference(key, value, id, placeUri);
  return {
    id,
    attributes(attributes) {
      if (!active) return attributes;
      return attributes.map((attribute) => {
        const name = attribute.prefix ? attribute.prefix + ":" + attribute.name : attribute.name,
          value = reference(propertyKey(name.replace(":", "")), attribute.value);
        return value === attribute.value ? attribute : { ...attribute, value };
      });
    },
    edits(program) {
      if (!active) return [];
      const edits = [],
        escape = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      for (const field of program.fields) {
        const value = field.stylesheet
          ? placeStylesheet(field.value, id, placeUri)
          : reference(field.key, field.value);
        if (value !== field.value)
          edits.push({
            from: field.from,
            to: field.to,
            text: field.stylesheet ? value : field.name + '="' + escape(value) + '"',
          });
      }
      return edits.sort((a, b) => a.from - b.from);
    },
  };
}

export function applyDocumentPlacement(html, program, namespace, location) {
  const edits = documentPlacementEdits(program, namespace, location);
  let from = 0;
  const parts = [];
  for (const edit of edits) {
    parts.push(html.slice(from, edit.from), edit.text);
    from = edit.to;
  }
  parts.push(html.slice(from));
  return parts.join("");
}

export function placeDocumentHtml(html, namespace, location) {
  validateDocumentWebNamespace(namespace);
  if (namespace == null && !documentUriPlacement(location)) return html;
  return applyDocumentPlacement(
    html,
    compileDocumentPlacement(html, { recordTags: false }),
    namespace,
    location,
  );
}
