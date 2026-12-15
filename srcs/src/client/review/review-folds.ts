import { scrollDocumentBy } from "../reading/document-scroll";
const chunks = (group: Element) => Array.from(group.querySelectorAll<HTMLElement>(".rd-fold-chunk"));
export function initReviewFolds(): void {
  const refresh = (group: Element) => {
    const parts = chunks(group),
      hidden = parts.filter((p) => p.hidden);
    const count = group.querySelector("[data-fold-count]");
    if (count) count.textContent = String(hidden.reduce((n, p) => n + Number(p.dataset.rows ?? "0"), 0));
    for (const button of group.querySelectorAll<HTMLButtonElement>("[data-diff-fold]")) {
      const action = button.dataset.diffFold!;
      button.disabled =
        action.endsWith("+") || action === "all" ? hidden.length === 0 : hidden.length === parts.length;
      button.setAttribute("aria-expanded", String(hidden.length === 0));
    }
  };
  for (const group of document.querySelectorAll("[data-diff-fold-group]")) {
    for (const part of chunks(group)) {
      let total = 0;
      for (const w of part.querySelectorAll<HTMLElement>("[data-window-owners]"))
        total += JSON.parse(w.dataset.windowOwners!).filter((id: string) => /^.+-\d+-\d+$/.test(id)).length;
      part.dataset.rows = String(total || part.querySelectorAll(".rd-row").length);
    }
    refresh(group);
  }
  document.addEventListener("click", (event) => {
    const button = (event.target as Element)?.closest<HTMLButtonElement>("[data-diff-fold]");
    const group = button?.closest<HTMLElement>("[data-diff-fold-group]");
    if (!button || !group) return;
    const before = button.getBoundingClientRect().top,
      parts = chunks(group),
      action = button.dataset.diffFold!;
    if (action === "all" || action === "none") for (const part of parts) part.hidden = action === "none";
    else {
      const expand = action.endsWith("+"),
        ordered = action.startsWith("bottom") ? [...parts].reverse() : parts;
      let remaining = 20;
      for (const target of ordered)
        if (target.hidden === expand && remaining > 0) {
          target.hidden = !expand;
          remaining -= Number(target.dataset.rows);
        }
    }
    // IntersectionObserver mounts only nearby expanded windows; expanding all
    // must not allocate the entire source file on the main thread.
    refresh(group);
    scrollDocumentBy(button.getBoundingClientRect().top - before);
    dispatchEvent(new CustomEvent("airi:section-visibility", { detail: { body: group } }));
  });
  addEventListener("airi:section-visibility", () =>
    document.querySelectorAll("[data-diff-fold-group]").forEach(refresh),
  );
}
