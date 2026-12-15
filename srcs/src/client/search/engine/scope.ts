import { searchControlIcon, searchOptionLabel } from "../ui/control-icon";
export type SearchScope = "collection" | "site";

/** Segmented toolbar controls use the same pressed/focus language as match options. */
export function createSearchScope(container: HTMLElement, changed: (value: SearchScope) => void) {
  const group = document.createElement("div");
  group.className = "search-options search-scope";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "搜索范围");
  let value: SearchScope = "collection";
  const buttons = new Map<SearchScope, HTMLButtonElement>();
  for (const [key, label] of [
    ["collection", "本集合"],
    ["site", "全站"],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.append(searchControlIcon(key), searchOptionLabel(label));
    button.setAttribute("aria-label", label);
    button.dataset.searchScope = key;
    button.title = key === "collection" ? "搜索当前文档集合" : "搜索全部业务文档集合";
    button.setAttribute("aria-pressed", String(key === value));
    button.onclick = () => {
      if (value !== key) {
        set(key);
        changed(key);
      }
    };
    buttons.set(key, button);
    group.append(button);
  }
  function set(next: SearchScope) {
    value = next;
    for (const [key, button] of buttons) button.setAttribute("aria-pressed", String(key === value));
  }
  container.prepend(group);
  return {
    get value() {
      return value;
    },
    set,
  };
}
