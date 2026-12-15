import { unified } from "unified";
import rehypeReaderCode from "../../../render/code/rehype-reader-code.mjs";
const processor = unified().use(rehypeReaderCode);
export async function highlightCodeBlock(node) {
  if (node?.type !== "element" || node.tagName !== "pre") throw Error("invalid highlight leaf");
  const result = await processor.run({ type: "root", children: [node] });
  return result.children[0];
}
