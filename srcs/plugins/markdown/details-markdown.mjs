import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkCjkText from "./remark-cjk-text.mjs";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkText).freeze();

export const parseDetailsBody = (source) => parser.parse(source);
