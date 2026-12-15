import { prepareBlockArticle as produceBlockArticle } from "./block-article-producer.mjs";
import { renderBlockRegions } from "./block-render-pool.mjs";
/** Execution adapter; the article model owns every output-producing rule. */
export function prepareBlockArticle(sourceHtml, options = {}) {
  const {
    workers = 4,
    inline = false,
    signal,
    executeRegions = (tasks) => renderBlockRegions(tasks, { workers, inline, signal }),
  } = options;
  return produceBlockArticle(sourceHtml, { ...options, executeRegions });
}
