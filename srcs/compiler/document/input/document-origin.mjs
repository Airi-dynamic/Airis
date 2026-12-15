import { documentWebId } from "../page/document-web-id.mjs";
import { isSemanticDocument } from "../../semantic/blocks/semantic-block-ir.mjs";
import {
  isDocumentPlan,
  captureDocumentPlan,
  documentPlanUnitContaining,
} from "../../kernel/document-runtime.mjs";
import { semanticContributions } from "../../semantic/article/semantic-contributions.mjs";
import { nativeCodeAtRange } from "../syntax/markdown-syntax.mjs";

// Source placement belongs to the current invocation, not immutable Web/body
// products. Retaining a prepared body must never retain an old author offset.
const documents = new WeakMap(),
  articles = new WeakMap();
export function bindDocumentOrigin(
  result,
  author,
  { namespace = null, inputDigest, syntax, relocateBindings = false } = {},
) {
  const document = result.semanticDocument;
  if (!document || !isSemanticDocument(document) || !isDocumentPlan(author)) return;
  documents.set(
    result,
    // Stored artifacts deserialize plain plans. Capture their immutable order
    // once at the ownership boundary; per-member lookup must not clone the
    // complete source plan on every call.
    Object.freeze({
      author: captureDocumentPlan(author),
      namespace,
      inputDigest,
      document,
      syntax,
      relocateBindings,
    }),
  );
}
export function sourceMemberAuthor(origin, start, end) {
  const author = documentPlanUnitContaining(origin.author, start);
  if (!author) return null;
  if (author.start === start && author.end === end && author.kind.startsWith("code:")) return author;
  const fence = nativeCodeAtRange(origin.syntax, start, end);
  // Sections are document structure, not arbitrary nested Markdown content.
  if (!fence || fence.lang === "section") return null;
  return { ...author, start, end, kind: "code:" + (fence.lang ?? "") };
}
export function documentOriginOf(result, document) {
  const origin = documents.get(result);
  if (!origin || origin.document !== document)
    throw Error("source placement differs from the compiled generation");
  return origin;
}
export function bindArticleOrigin(article, origin) {
  if (article && origin) articles.set(article, origin);
}
export const articleOriginOf = (article) => articles.get(article) ?? null;
export function documentSourcePosition(origin, ordinal) {
  if (!origin) return null;
  return (
    semanticContributions(origin.document, ordinal, ordinal + 1).next().value?.part.sourcePosition ?? null
  );
}
export function documentSourceBindings(origin, ordinal) {
  if (!origin) return [];
  const part = semanticContributions(origin.document, ordinal, ordinal + 1).next().value?.part,
    start = part?.sourcePosition?.start.offset;
  return start === undefined
    ? []
    : (part.sourceBindings ?? []).map((binding) => ({
        ...binding,
        ...(origin.relocateBindings ? { target: documentWebId(binding.target, origin.namespace) } : {}),
        start: start + binding.from,
        end: start + binding.to,
      }));
}
