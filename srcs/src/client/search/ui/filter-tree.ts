import { outlineDepthX, outlineNode, outlineTrack } from "../../reader/outline/outline-track";
import { presentOutlineKnot } from "../../reader/outline/outline-knot";
import type { SearchCatalogDocument } from "../engine/types";

type Leaf = { id: string; button: HTMLButtonElement };
type Branch = {
  element: HTMLElement;
  children: HTMLElement;
  disclosure: HTMLButtonElement;
  selector: HTMLButtonElement;
  branches: Branch[];
  leaves: Leaf[];
  total: number;
};

export function createDocumentTree(container: HTMLElement, selected: Set<string>, changed: () => void) {
  const content = document.createElement("div");
  content.className = "search-tree-content";
  const svg = <K extends keyof SVGElementTagNameMap>(name: K) =>
    document.createElementNS("http://www.w3.org/2000/svg", name);
  const rail = svg("svg"),
    path = svg("path"),
    nodes = svg("g");
  rail.classList.add("reader-outline-track");
  rail.setAttribute("aria-hidden", "true");
  path.classList.add("reader-outline-track-base");
  rail.append(path, nodes);
  content.append(rail);
  container.append(content);

  let roots: Branch[] = [],
    frame = 0;
  const redraw = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const rows = [...content.querySelectorAll<HTMLElement>(".search-tree-row")].flatMap((row, index) => {
        const height = row.offsetHeight;
        if (!height) return [];
        const item = row.parentElement!;
        return [
          {
            id: String(index),
            depth: Number(item.getAttribute("aria-level")),
            top: row.offsetTop,
            height,
            leaf: item.classList.contains("search-tree-leaf"),
            folded: item.getAttribute("aria-expanded") === "false",
          },
        ];
      });
      rail.setAttribute("height", String(content.offsetHeight));
      path.setAttribute("d", outlineTrack(rows).d);
      nodes.replaceChildren(...rows.map((row) => presentOutlineKnot({ ...row, ...outlineNode(row) })));
    });
  };
  const geometry = new ResizeObserver(redraw);
  geometry.observe(content);
  addEventListener("pagehide", (event) => {
    if (!event.persisted) {
      geometry.disconnect();
      cancelAnimationFrame(frame);
    }
  });

  const syncBranch = (branch: Branch): number => {
    let checked = 0;
    for (const { id, button } of branch.leaves) {
      const on = selected.has(id);
      button.setAttribute("aria-checked", String(on));
      checked += Number(on);
    }
    for (const child of branch.branches) checked += syncBranch(child);
    branch.selector.setAttribute(
      "aria-checked",
      !checked ? "false" : checked === branch.total ? "true" : "mixed",
    );
    return checked;
  };
  const sync = () => roots.forEach(syncBranch);
  const selectBranch = (branch: Branch, select: boolean) => {
    for (const { id } of branch.leaves) {
      if (select) selected.add(id);
      else selected.delete(id);
    }
    for (const child of branch.branches) selectBranch(child, select);
  };
  const reveal = (branch: Branch, expanded: boolean) => {
    branch.children.hidden = !expanded;
    branch.disclosure.setAttribute("aria-expanded", String(expanded));
    branch.element.setAttribute("aria-expanded", String(expanded));
    redraw();
  };
  const treeRow = (level: number, kind: "branch" | "leaf") => {
    const item = document.createElement("div");
    item.className = `search-tree-${kind}`;
    item.setAttribute("role", "treeitem");
    item.setAttribute("aria-level", String(level));
    const row = document.createElement("div");
    row.className = "search-tree-row";
    row.style.setProperty("--search-tree-node-x", outlineDepthX(level) + "px");
    item.append(row);
    return { item, row };
  };
  const selector = (label: string) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "display-option-btn search-tree-selector";
    button.setAttribute("role", "checkbox");
    button.setAttribute("aria-label", label);
    const indicator = document.createElement("span");
    indicator.className = "reader-toggle-state";
    indicator.ariaHidden = "true";
    button.append(indicator);
    return button;
  };

  function buildBranch(label: string, level: number, docs: SearchCatalogDocument[], prefix = ""): Branch {
    const { item, row } = treeRow(level, "branch");
    const disclosure = document.createElement("button");
    disclosure.type = "button";
    disclosure.className = "search-tree-disclosure";
    disclosure.setAttribute("aria-label", `${label} 的文档目录`);
    const button = selector(`选择 ${label} 的全部文档`);
    const name = document.createElement("span");
    name.className = "search-tree-name";
    name.textContent = label;
    const count = document.createElement("span");
    count.className = "search-tree-count";
    count.textContent = String(docs.length);
    button.prepend(name, count);
    row.append(disclosure, button);
    const children = document.createElement("div");
    children.className = "search-tree-children";
    children.setAttribute("role", "group");
    item.append(children);
    const branch: Branch = {
      element: item,
      children,
      disclosure,
      selector: button,
      branches: [],
      leaves: [],
      total: docs.length,
    };
    reveal(branch, false);
    disclosure.onclick = () => reveal(branch, children.hidden);
    button.onclick = () => {
      selectBranch(branch, button.getAttribute("aria-checked") !== "true");
      sync();
      changed();
    };

    const directories = new Map<string, SearchCatalogDocument[]>(),
      direct: SearchCatalogDocument[] = [];
    for (const doc of docs) {
      const relative = doc.path.slice(prefix.length),
        slash = relative.indexOf("/");
      if (slash < 0) direct.push(doc);
      else {
        const part = relative.slice(0, slash);
        if (!directories.has(part)) directories.set(part, []);
        directories.get(part)!.push(doc);
      }
    }
    for (const [part, entries] of [...directories].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))) {
      const child = buildBranch(part, level + 1, entries, `${prefix}${part}/`);
      branch.branches.push(child);
      children.append(child.element);
    }
    for (const doc of direct.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"))) {
      const { item, row } = treeRow(level + 1, "leaf");
      const button = selector(doc.title);
      button.title = doc.id;
      const text = document.createElement("span");
      text.className = "search-tree-leaf-text";
      const number = /^(\d{2})-/u.exec(doc.path.split("/").at(-1) ?? "")?.[1];
      if (number) {
        const order = document.createElement("span");
        order.className = "search-tree-order";
        order.textContent = number;
        text.append(order);
      }
      const title = document.createElement("span");
      title.textContent = doc.title;
      text.append(title);
      button.prepend(text);
      row.append(button);
      children.append(item);
      branch.leaves.push({ id: doc.id, button });
      button.onclick = () => {
        if (selected.has(doc.id)) selected.delete(doc.id);
        else selected.add(doc.id);
        sync();
        changed();
      };
    }
    return branch;
  }

  return {
    render(documents: SearchCatalogDocument[]) {
      const collections = new Map<string, SearchCatalogDocument[]>();
      for (const doc of documents) {
        const name = doc.collection || doc.id.split("/")[0];
        if (!collections.has(name)) collections.set(name, []);
        collections.get(name)!.push(doc);
      }
      roots = [...collections]
        .sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
        .map(([label, docs]) => buildBranch(label, 1, docs));
      content.replaceChildren(rail, ...roots.map(({ element }) => element));
      if (roots.length === 1) reveal(roots[0], true);
      sync();
      redraw();
    },
    sync,
  };
}
