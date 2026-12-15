import { Tokenizer, TokenizerMode } from "parse5";
import {
  identityReferences,
  urlProperties,
  uriProperties,
  propertyKey,
} from "./document-web-reference-policy.mjs";

/** The native producer records lexical Web fields once. No page namespace,
 * URL base or generated-owner allocation participates in tokenization. */
export function compileDocumentPlacement(html, { recordTags = true } = {}) {
  const fields = [],
    tags = [];
  let styleStart;
  const noop = () => {};
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onComment: noop,
      onDoctype: noop,
      onEof: noop,
      onCharacter: noop,
      onNullCharacter: noop,
      onWhitespaceCharacter: noop,
      onStartTag(token) {
        if (recordTags)
          tags.push({ tag: token.tagName, from: token.location.startOffset, to: token.location.endOffset });
        for (const field of token.attrs) {
          const key = propertyKey(field.name.replace(":", ""));
          if (
            key === "id" ||
            key === "datacontextreturnselector" ||
            identityReferences.has(key) ||
            urlProperties.has(key) ||
            uriProperties.has(key) ||
            ["srcset", "imagesrcset", "ping"].includes(key)
          ) {
            const span = token.location.attrs[field.name];
            fields.push({
              from: span.startOffset,
              to: span.endOffset,
              name: field.name,
              key,
              value: field.value,
            });
          }
        }
        const tag = token.tagName;
        if (tag === "style") styleStart = token.location.endOffset;
        if (tag === "script") tokenizer.state = TokenizerMode.SCRIPT_DATA;
        else if (["style", "xmp", "iframe", "noembed", "noframes"].includes(tag))
          tokenizer.state = TokenizerMode.RAWTEXT;
        else if (["textarea", "title"].includes(tag)) tokenizer.state = TokenizerMode.RCDATA;
        else if (tag === "plaintext") tokenizer.state = TokenizerMode.PLAINTEXT;
      },
      onEndTag(token) {
        if (token.tagName === "style" && styleStart !== undefined) {
          fields.push({
            from: styleStart,
            to: token.location.startOffset,
            stylesheet: true,
            value: html.slice(styleStart, token.location.startOffset),
          });
          styleStart = undefined;
        }
      },
    },
  );
  tokenizer.write(html, true);
  if (styleStart !== undefined) throw Error("Retained contribution splits a stylesheet boundary");
  return { version: 1, kind: "document-web-placement", units: html.length, fields, tags };
}
