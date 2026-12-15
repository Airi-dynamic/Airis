import { searchControlIcon, searchOptionLabel } from "./control-icon";
import type { SearchOptions } from "../engine/types";
export const defaultOptions = (): SearchOptions => ({
  caseSensitive: false,
  wholeWord: false,
  approximate: false,
  includeFolded: false,
});
export function searchOptions(
  container: HTMLElement,
  options: SearchOptions,
  changed: () => void,
  folded = true,
): () => void {
  const group = document.createElement("div");
  group.className = "search-options";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "搜索选项");
  const choices: Array<[keyof SearchOptions, string, string]> = [
    ["caseSensitive", "Aa", "区分大小写"],
    ["wholeWord", "整词", "按完整单词匹配"],
    ["approximate", "近似", "近似匹配包含预设同义词、词序变化和拼写纠错。"],
    ...(folded
      ? [["includeFolded", "含折叠", "同时搜索折叠内容"] as [keyof SearchOptions, string, string]]
      : []),
  ];
  for (const [key, label, title] of choices) {
    const button = document.createElement("button");
    button.type = "button";
    button.append(searchControlIcon(key));
    if (key !== "caseSensitive") button.append(searchOptionLabel(label));
    button.title = title;
    button.setAttribute("aria-label", title);
    button.setAttribute("aria-pressed", String(options[key]));
    button.addEventListener("click", () => {
      options[key] = !options[key];
      button.setAttribute("aria-pressed", String(options[key]));
      changed();
    });
    group.append(button);
  }
  container.append(group);
  return () => {
    for (const [index, [key]] of choices.entries())
      group.children[index].setAttribute("aria-pressed", String(options[key]));
  };
}
export function optionsFromUrl(params: URLSearchParams): SearchOptions {
  return {
    caseSensitive: params.get("case") === "1",
    wholeWord: params.get("word") === "1",
    approximate: params.get("near") === "1",
    includeFolded: params.get("folded") === "1",
  };
}
