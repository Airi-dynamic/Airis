import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkCjkText from "../../../plugins/markdown/remark-cjk-text.mjs";
import { normalizeAuthorTree } from "../../../scripts/markdown/reader-extension.mjs";

export const MARKDOWN_SYNTAX = "remark-parse-gfm-cjk/dsl-names-v4";
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkText).freeze();
export const parseMarkdownSyntax = (source) => normalizeAuthorTree(parser.parse(source), source);
