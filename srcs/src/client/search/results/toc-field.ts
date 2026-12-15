import { visibleViewportBounds } from "../../reading/layout/visible-viewport";
import {
  normalizeTocSearchScope,
  tocSearchFieldsInOrder,
  tocSearchLabels,
  type TocSearchField,
  type TocSearchScope,
} from "./toc";

export function bindTocSearchScope(container: HTMLElement, changed: () => void) {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "tb-btn pane-search-field";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML =
    '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M5 10h10m-7 5h4"/></svg><span class="tb-action-label">搜索范围</span>';

  const menu = document.createElement("div");
  menu.id = "toc-search-fields";
  menu.className = "pane-search-field-menu";
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-labelledby", "toc-search-fields-title");
  trigger.setAttribute("aria-controls", menu.id);
  menu.innerHTML =
    '<header class="reader-settings-header"><h2 id="toc-search-fields-title">搜索范围</h2></header>';
  const card = document.createElement("div");
  card.className = "reader-settings-card";
  menu.append(card);

  const topLayer = typeof menu.showPopover === "function";
  if (topLayer) {
    menu.popover = "auto";
    trigger.setAttribute("popovertarget", menu.id);
  } else menu.hidden = true;

  let value: TocSearchScope = "all";
  let previousSubset: readonly TocSearchField[] = ["title"];
  const choices = new Map<"all" | TocSearchField, HTMLButtonElement>();
  const isOpen = () => (topLayer ? menu.matches(":popover-open") : !menu.hidden);
  const syncExpanded = () => {
    const expanded = isOpen();
    trigger.setAttribute("aria-expanded", String(expanded));
    trigger.classList.toggle("on", expanded);
  };
  const close = (focus = false) => {
    if (!isOpen()) return;
    if (topLayer) menu.hidePopover();
    else menu.hidden = true;
    delete menu.dataset.positioned;
    syncExpanded();
    if (focus) trigger.focus({ preventScroll: true });
  };
  const set = (selection: unknown) => {
    value = normalizeTocSearchScope(selection);
    if (value !== "all") previousSubset = value;
    const summary =
      value === "all" ? tocSearchLabels.all : value.map((field) => tocSearchLabels[field]).join("、");
    trigger.setAttribute("aria-label", `搜索范围 · ${summary}`);
    for (const [field, option] of choices) {
      option.disabled = value === "all" && field !== "all";
      option.setAttribute(
        "aria-pressed",
        String(value === "all" || (field !== "all" && value.includes(field))),
      );
    }
    return value === "all";
  };
  for (const field of ["all", ...tocSearchFieldsInOrder] as const) {
    const option = document.createElement("button");
    option.type = "button";
    option.className = "display-option-btn";
    option.innerHTML =
      '<span class="reader-setting-label"></span><span class="reader-toggle-state" aria-hidden="true"><span class="reader-toggle-off">未选</span><span class="reader-toggle-on">已选</span></span>';
    option.querySelector(".reader-setting-label")!.textContent = tocSearchLabels[field];
    option.addEventListener("click", () => {
      if (field === "all") {
        set(value === "all" ? previousSubset : "all");
      } else if (value !== "all") {
        const all = set(
          value.includes(field) ? value.filter((selected) => selected !== field) : [...value, field],
        );
        if (all) choices.get("all")?.focus({ preventScroll: true });
      }
      changed();
    });
    choices.set(field, option);
    card.append(option);
  }

  const position = () => {
    if (!isOpen()) return;
    const { left, bottom } = trigger.getBoundingClientRect();
    const screen = visibleViewportBounds();
    menu.style.maxInlineSize = Math.max(0, screen.right - screen.left - 8) + "px";
    menu.style.maxBlockSize = Math.max(0, screen.bottom - screen.top - 8) + "px";
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(screen.left + 4, Math.min(left, screen.right - width - 4))}px`;
    menu.style.top = `${Math.max(screen.top + 4, Math.min(bottom + 4, screen.bottom - height - 4))}px`;
    menu.dataset.positioned = "";
  };
  for (const type of ["scroll", "resize"])
    window.visualViewport?.addEventListener(type, position, { passive: true });
  const positionAndFocus = () => {
    position();
    syncExpanded();
    choices.get(value === "all" ? "all" : value[0])?.focus({ preventScroll: true });
  };
  if (topLayer) {
    menu.addEventListener("beforetoggle", () => {
      delete menu.dataset.positioned;
    });
    menu.addEventListener("toggle", () => {
      if (isOpen()) positionAndFocus();
      else syncExpanded();
    });
  } else {
    trigger.addEventListener("click", () => {
      if (isOpen()) close();
      else {
        menu.hidden = false;
        positionAndFocus();
      }
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target instanceof Node && !menu.contains(event.target) && !trigger.contains(event.target))
          close();
      },
      { capture: true },
    );
  }
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!isOpen()) trigger.click();
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const options = [...choices.values()].filter((option) => !option.disabled);
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? options.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % options.length
            : event.key === "ArrowUp"
              ? (current - 1 + options.length) % options.length
              : -1;
    if (next < 0) return;
    event.preventDefault();
    options[next].focus({ preventScroll: true });
  });
  menu.addEventListener("focusout", (event) => {
    if (
      event.relatedTarget instanceof Node &&
      !menu.contains(event.relatedTarget) &&
      event.relatedTarget !== trigger
    )
      close();
  });
  addEventListener("resize", () => close(true));
  set(value);
  container.append(trigger);
  (topLayer ? container : document.body).append(menu);
  return {
    get value() {
      return value;
    },
    set,
    close,
  };
}
