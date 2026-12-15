import { projectArticleSearch as projectSearch } from "./project-article-search-core.mjs";
import { readSearchContribution } from "../../compiler/search/projection/search-contribution.mjs";

/** Native contribution reuse is optional execution state, never search meaning. */
export function projectArticleSearch(article, options) {
  return projectSearch(article, { ...options, readContribution: readSearchContribution });
}
