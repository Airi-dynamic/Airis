import type { PortalSystem } from "./portal-types";
import type { TerminalRow } from "./terminal-table";
import { layoutTree } from "./terminal-tree";

type Directory = {
  label: string;
  children: Directory[];
  system?: PortalSystem;
};

export function portalCatalogRows(rootPath: string, systems: PortalSystem[]): TerminalRow[] {
  const root: Directory = { label: rootPath, children: [] };
  for (const system of systems) {
    let parent = root;
    for (const segment of system.collection.split("/")) {
      const label = `${segment}/`;
      let child = parent.children.find((entry) => entry.label === label);
      if (!child) {
        child = { label, children: [] };
        parent.children.push(child);
      }
      parent = child;
    }
    parent.system = system;
  }
  const rows: TerminalRow[] = [
    [{ text: "DIRECTORY" }, { text: "FILES" }, { text: "TITLE" }],
    [{ text: root.label, className: "ansi-cyan" }, { text: "" }, { text: "" }],
  ];
  for (const { node, text } of layoutTree(root.children).lines) {
    rows.push([
      { text, className: "ansi-cyan" },
      { text: node.system ? String(node.system.documents.length) : "" },
      { text: node.system?.title ?? "", href: node.system?.entryUrl },
    ]);
  }
  return rows;
}
