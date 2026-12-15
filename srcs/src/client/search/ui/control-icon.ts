/** Small outline glyphs share the reader's stroke and current interaction ink. */
export function searchControlIcon(name: string) {
  const paths: Record<string, string> = {
    prose: "M11 3H7a3 3 0 0 0 0 6h2M9 3v10m3-10v10M5 13h8",
    code: "m5 4-4 4 4 4m6-8 4 4-4 4M9.5 2l-3 12",
    dsl: "M6 2h4v4H6zM1 10h4v4H1zm10 0h4v4h-4zM8 6v2M3 10V8h10v2",
    caseSensitive: "m1 12 4-9 4 9M3 8h4m4-2h3v6h-3V9h3",
    wholeWord: "M2 3v10h3m9-10v10h-3M5 6v4m0-3c3-3 3 5 0 2m5-6v7m0-3c4-4 4 6 0 2",
    approximate: "M2 6c4-5 8 5 12 0M2 10c4-5 8 5 12 0",
    includeFolded: "M2 2h12v3H2zM2 8h12M2 12h12M5 6l3 3 3-3",
    collection: "M2 4h5l2 2h5v8H2zM2 4V2h5l2 2",
    site: "M2 2h4v4H2zm8 0h4v4h-4zM2 10h4v4H2zm8 0h4v4h-4z",
    filter: "M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7M5 2v4m4 0v4m-5 0v4",
    reset: "M3 6a5.3 5.3 0 1 1 0 5M3 3v3.5h3.5",
    bookmark: "M4 2h8v12l-4-3-4 3z",
    minus: "M3 8h10",
    plus: "M3 8h10M8 3v10",
    return: "m6 3-4 4 4 4M2 7h8a4 4 0 0 1 0 8H8",
    close: "m4 4 8 8m0-8-8 8",
    trash: "M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 6v6m2-6v6",
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("search-control-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name] ?? paths.prose);
  svg.append(path);
  return svg;
}

export function searchOptionLabel(text: string) {
  const label = document.createElement("span");
  label.className = "search-option-label";
  label.textContent = text;
  return label;
}
