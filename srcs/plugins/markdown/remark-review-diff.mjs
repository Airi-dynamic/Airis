import { diffModel } from "../../scripts/review/diff-model.mjs";
import { renderDiff } from "../../scripts/review/render.mjs";
import { highlightDiff } from "../../scripts/review/highlight.mjs";
import { contextForDiff } from "../../scripts/review/context.mjs";
import { sourceModel } from "../../scripts/review/source.mjs";
import { reviewModelKey } from "../../scripts/review/digest.mjs";
import { isReviewFence } from "./review-fences.mjs";
import { prepareReviewWeb } from "../../compiler/review/review-web-unit.mjs";
import { documentWebId } from "../../compiler/document/input/document-identity-placement.mjs";

function prepareReview(tree, manifest, validatedModels) {
  const nodes = tree.children ?? [];
  const custom = nodes.filter(isReviewFence);
  if (!custom.length) return new Map();
  if (!manifest) {
    const first = custom[0];
    throw Object.assign(new Error(`${first.lang} ${first.meta} 未经过评审管线，无法绑定前后版本`), {
      code: "REVIEW_PIPELINE",
      line: first.position?.start.line,
      diagnostic: {
        hint: "在评审集合的 collection.yaml 中使用 pipeline: review 和 symbols: off，并在稿中保留 airi-review 清单。只展示写法时请使用普通文本围栏。",
      },
    });
  }
  const models = new Map(
    custom.map((n) => {
      let model = n.data?.reviewModel;
      if (!model && validatedModels) {
        model = validatedModels.get(reviewModelKey(n));
        if (!model) throw Error("validated review model missing or inconsistent with the render input");
      }
      model ??= (n.lang === "source" ? sourceModel : diffModel)(
        manifest,
        n.meta.trim().toLowerCase(),
        n.value,
      );
      // Highlighting adds tokens below each excerpt. Own the render copy; a
      // validated query result (including shared duplicate content) stays pure.
      if (!n.data?.reviewModel) model = structuredClone(model);
      n.data = { ...n.data, reviewModel: model };
      return [n, model];
    }),
  );
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type === "code" && node.lang === "context" && /^(?:diff|source-ref):/m.test(node.value)) {
      const id = /^(?:diff|source-ref):\s*(\S+)\s*$/m.exec(node.value)?.[1];
      const model = models.get(nodes[i + 1]);
      if (!model || model.id !== id) throw new Error(`context diff ${id} 未绑定紧邻的 diff`);
      node.data = {
        ...node.data,
        reviewContext: node.data?.reviewContext ?? contextForDiff(node.value, model),
      };
    }
  }
  return models;
}

/** Bind source identities before sections infer their navigation metadata.
 * Emitting HTML is deliberately later, after Markdown cleanup. */
export function remarkReviewContext() {
  return (tree) => {
    prepareReview(tree, this.data("reviewManifest"), this.data("reviewModels"));
  };
}
export default function remarkReviewDiff() {
  return async (tree, file) => {
    const models = prepareReview(tree, this.data("reviewManifest"), this.data("reviewModels"));
    for (const model of models.values()) await highlightDiff(model);
    tree.children = tree.children.map((n) => {
      if (!models.has(n)) return n;
      const html = renderDiff(models.get(n), {
        changeId: (id) => documentWebId(id, file.data.webNamespace),
      });
      // Astro/remark and authored HTML retain their original raw repair path.
      // The compiler's HAST handler owns the normalized closed representation.
      return file.data.contextWeb && !file.data.readerHasAuthorHtml
        ? {
            type: "compiledWebUnit",
            position: n.position,
            data: { reviewDiff: true, web: prepareReviewWeb(html, { position: n.position, kind: n.lang }) },
          }
        : { type: "html", position: n.position, data: { reviewDiff: true }, value: html };
    });
  };
}
