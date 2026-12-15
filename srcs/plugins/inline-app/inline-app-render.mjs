import { toHtml } from "hast-util-to-html";
import { validateInlineApp } from "./inline-app-domain.mjs";
import { canonical, digest } from "../../compiler/storage/content-identity.mjs";

export const inlineAppIdentity = (model) => digest(canonical(model));
export function lowerInlineAppWeb(model) {
  validateInlineApp(model);
  return {
    type: "element",
    tagName: "section",
    properties: { className: ["custom-block", "inline-app"], "data-inline-app-height": model.height },
    children: [
      {
        type: "element",
        tagName: "span",
        properties: { className: ["inline-app-title"] },
        children: [{ type: "text", value: model.title }],
      },
      {
        type: "element",
        tagName: "iframe",
        properties: {
          title: model.title,
          loading: "lazy",
          height: model.height,
          "data-search-ignore": true,
        },
        children: [],
      },
    ],
  };
}
export const renderInlineAppModel = (model) => toHtml(lowerInlineAppWeb(model));
