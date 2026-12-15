import { pathTo, sameLine, type Pair } from "./bracket-pairs";
import { excerptOverview } from "../code/excerpt-interaction";

export function add<K extends keyof SVGElementTagNameMap>(
  parent: Element,
  name: K,
  attrs: Record<string, string | number> = {},
) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  parent.append(element);
  return element;
}

export function phase(pair: Pair, focus: Pair | undefined, order?: number) {
  if (order !== undefined) {
    if (pair.open.order > order) return "waiting";
    if (pair.close.order > order) return pair === focus ? "opening" : "pending";
    if (pair.close.order === order && sameLine(pair)) return "tracing";
    return pair === focus ? "focus" : "paired";
  }
  if (pair === focus) return "focus";
  if (focus && pair.open.order < focus.open.order && pair.close.order > focus.close.order) return "ancestor";
  return "paired";
}

export function trace(path: SVGPathElement, fromOpen: boolean, duration = 175) {
  path.animate(
    [
      { strokeDasharray: "1", strokeDashoffset: fromOpen ? "-1" : "1" },
      { strokeDasharray: "1", strokeDashoffset: "0" },
    ],
    { duration, easing: "cubic-bezier(.21,.65,.32,1)" },
  );
}

export function mountBracketHeader(
  header: HTMLElement,
  pairs: Pair[],
  ends: number[],
  lineNumbers: string[],
  signal: AbortSignal,
  motion: MediaQueryList,
  touch: boolean,
) {
  // The plot is a disclosure sibling so the title remains selectable and its
  // existing context button stays centred on the original title row.
  const slot = document.createElement("span");
  slot.className = "rt-pairs rt-pair-strip";
  slot.toggleAttribute("data-tap", touch);
  slot.setAttribute("aria-hidden", "true");
  slot.setAttribute("data-search-ignore", "");
  const info = document.createElement("span");
  info.className = "rt-pair-info";
  const name = document.createElement("span"),
    chain = document.createElement("span");
  name.className = "rt-pair-name";
  chain.className = "rt-pair-chain";
  info.append(name, chain);
  slot.append(info);
  const map = add(slot, "svg", { class: "rt-pair-map" });
  const base = add(map, "path", { class: "rt-pair-base" });
  const marker = add(map, "path", { class: "rt-pair-marker" });
  const partial = pairs.some(({ open, close }) => open.edge || close.edge);
  const count = pairs.length
    ? pairs.length +
      (partial ? (pairs.length === 1 ? " SCOPE" : " SCOPES") : pairs.length === 1 ? " PAIR" : " PAIRS")
    : "L" + lineNumbers[0] + "–" + lineNumbers.at(-1);
  const bands = pairs.map((pair, i) =>
    add(map, "g", { "data-level": pair.depth % 5, "data-pair": i, "data-phase": "waiting" }),
  );
  let host = excerptOverview(header.parentElement!);
  if (!host) {
    // A cached shard from before the overview slot can still be mounted.
    host = document.createElement("span");
    host.className = "reader-code-overview";
    header.after(host);
  }
  host.replaceChildren(slot);
  const shell = header.closest<HTMLElement>(".reader-block-shell")!;
  let titleHeight = 0;
  // When the bottom edge pushes the map out, the summary and its separate
  // toolbar must leave with it, including while the map is expanding.
  const position = () => {
    const rect = slot.getBoundingClientRect();
    const limit = rect.top - titleHeight;
    const value = rect.bottom >= shell.getBoundingClientRect().bottom - 1 ? limit + "px" : "";
    if (shell.style.getPropertyValue("--pair-title-limit") !== value)
      shell.style.setProperty("--pair-title-limit", value);
    return rect.top;
  };
  let lastWidth = 0;
  let selected: Pair | undefined;
  let lastOrder: number | undefined;
  let lastLine: number | undefined;
  const curves: SVGPathElement[] = [];
  const confirmed: string[] = [];
  let rail = 22;
  const at = (order: number) => (lastWidth * (order + 0.5)) / (ends.length || lineNumbers.length);
  const layout = () => {
    titleHeight = header.getBoundingClientRect().height;
    if (slot.style.getPropertyValue("--pair-title-height") !== titleHeight + "px")
      slot.style.setProperty("--pair-title-height", titleHeight + "px");
    position();
    const rect = map.getBoundingClientRect();
    const width = rect.width;
    const pitch = width / (ends.length || lineNumbers.length);
    const letters = pitch >= 5.8;
    rail = letters ? 27 : 31;
    if (width !== lastWidth) {
      lastWidth = width;
      base.setAttribute("d", `M0 ${rail}h${width}`);
      pairs.forEach(({ open, close }, i) => {
        const band = bands[i];
        band.replaceChildren();
        const lo = at(open.order),
          hi = at(close.order);
        const height = 7 + 20 * Math.sqrt((close.order - open.order) / (2 * pairs.length));
        const top = rail - height * 1.25;
        const d = `M${hi} ${close.edge ? rail - height : rail} C${hi} ${top} ${lo} ${top} ${lo} ${open.edge ? rail - height : rail}`;
        add(band, "path", { class: "rt-pair-hit", d });
        confirmed[i] = d;
        curves[i] = add(band, "path", { class: "rt-pair-arc" });
        for (const end of [open, close]) {
          const group = end === open ? band : add(band, "g", { class: "rt-pair-close" });
          if (end.edge) {
            const dx = end.edge === "start" ? 3 : -3;
            add(group, "path", {
              class: "rt-pair-edge",
              d: `M${at(end.order) + dx} ${rail - height - 3}l${-dx} 3l${dx} 3`,
            });
            continue;
          }
          add(group, "circle", { cx: at(end.order), cy: rail, r: Math.min(1.7, pitch / 3) });
          if (letters)
            add(group, "text", { x: at(end.order), y: rail + 13, "text-anchor": "middle" }).textContent =
              end.char;
        }
      });
    }
    return { x: (order: number) => rect.left + at(order), y: rect.top + rail + (letters ? 15 : 2) };
  };
  const locate = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || !map.contains(event.target)) return -1;
    const band = event.target.closest<SVGGElement>("g[data-pair]");
    if (band) return Number(band.dataset.pair);
    // Below the arcs each endpoint gets the full width of its column.
    const rect = map.getBoundingClientRect();
    if (event.clientY < rect.top + rail - 2) return -1;
    const order = Math.floor(((event.clientX - rect.left) * ends.length) / rect.width);
    if (lastOrder !== undefined && order > lastOrder) return -1;
    return ends[order] ?? -1;
  };
  const paint = (index: number, order?: number, row?: number, position?: number) => {
    const hit = pairs[index];
    if (position === undefined) marker.removeAttribute("d");
    else {
      const x = at(position);
      marker.setAttribute("d", `M${x - 3} ${rail + 2}l3 -3l3 3`);
      if (hit) marker.dataset.level = String(hit.depth % 5);
      else marker.removeAttribute("data-level");
    }
    bands.forEach((band, i) => {
      const pair = pairs[i];
      const state = phase(pair, hit, order);
      band.dataset.level = String(pair.depth % 5);
      if (order !== undefined && (state === "pending" || state === "opening")) {
        // Open scopes end at the current token, never at a future close.
        const lo = at(pair.open.order);
        const head = at(order + 0.42);
        const y = rail - 8 - 19 * Math.sqrt((head - lo) / lastWidth);
        curves[i]?.setAttribute(
          "d",
          `M${head} ${y} C${head} ${y} ${lo} ${y} ${lo} ${pair.open.edge ? y : rail}`,
        );
      } else if (state !== "waiting") {
        // Only a confirmed arc is traced by fraction of its length. Pending
        // dashes use the same pixel spacing as the leaders in the excerpt.
        curves[i]?.setAttribute("pathLength", "1");
        curves[i]?.setAttribute("d", confirmed[i]);
      }
      if (band.dataset.phase !== state) band.dataset.phase = state;
    });
    if (selected === hit && lastOrder === order && (hit || lastLine === row) && name.textContent) return;
    lastOrder = order;
    lastLine = row;
    const closed = order === undefined || hit?.close.order === order;
    let label: Pair | undefined = hit;
    // Keep the enclosing name stable while scanning short argument lists.
    if (order !== undefined) {
      while (label?.parent && sameLine(label)) label = label.parent;
    }
    const title = label
      ? label.name +
        (label.open.char || "…") +
        (order === undefined || label.close.order === order ? label.close.char || "…" : "")
      : "";
    if (!motion.matches && name.textContent && name.textContent !== title && !(closed && selected === hit)) {
      const outward = selected && (!hit || hit.depth < selected.depth);
      name.animate(
        [
          { opacity: 0.4, transform: `translateY(${outward ? 4 : -4}px)` },
          { opacity: 1, transform: "none" },
        ],
        { duration: 155, easing: "ease-out" },
      );
    }
    selected = hit;
    map.toggleAttribute("data-tracking", !!hit);
    if (!hit) {
      name.removeAttribute("data-level");
      name.textContent = row !== undefined ? "L" + lineNumbers[row] : order === undefined ? count : "";
      chain.textContent =
        row !== undefined
          ? count
          : order === undefined && pairs.length
            ? "DEPTH " + (Math.max(...pairs.map((pair) => pair.depth)) + 1)
            : "";
      return;
    }
    name.dataset.level = String(label.depth % 5);
    name.textContent = title;
    // Keep shared ancestors still while the tail of the line path changes.
    const path = pathTo(hit);
    while (chain.children.length > path.length) chain.lastElementChild?.remove();
    if (!chain.children.length) chain.textContent = "";
    path.forEach((pair, i) => {
      // A row number locates a group of inline calls only once. Within
      // that row their names distinguish the enclosing calls.
      const shared = (other?: Pair) =>
        other && !other.open.edge && !pair.open.edge && other.open.row === pair.open.row;
      const inRow = shared(path[i - 1]);
      let text = pair.open.edge ? "…" : (i && !path[i - 1].open.edge ? "" : "L") + pair.open.line;
      if (inRow) text = pair.name || pair.open.char;
      else if (shared(path[i + 1])) text += " " + (pair.name || pair.open.char);
      if (pair === hit && closed && !sameLine(pair)) text += "–" + (pair.close.edge ? "…" : pair.close.line);
      else if (order !== undefined && !(pair === hit && closed) && !inRow && !shared(path[i + 1]))
        text += pair.open.char;
      let step = chain.children[i] as HTMLElement | undefined;
      if (step?.textContent === text) return;
      if (!step) {
        step = document.createElement("span");
        chain.append(step);
      }
      step.textContent = text;
      step.dataset.level = String(pair.depth % 5);
      if (!motion.matches && (order === undefined || pair.open.row !== pair.close.row))
        step.animate(
          [
            { opacity: 0.35, transform: "translateY(3px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 155, easing: "ease-out" },
        );
    });
    chain.scrollLeft = chain.scrollWidth;
  };
  signal.addEventListener(
    "abort",
    () => {
      slot.inert = true;
      shell.style.removeProperty("--pair-title-limit");
      if (touch || motion.matches || !slot.isConnected) {
        slot.remove();
        return;
      }
      const exit = slot.animate(
        [
          { height: slot.offsetHeight + "px", opacity: 1 },
          { height: "0px", opacity: 0 },
        ],
        { duration: 180, easing: "ease-out", fill: "forwards" },
      );
      exit.finished.then(
        () => slot.remove(),
        () => slot.remove(),
      );
    },
    { once: true },
  );
  const highlight = (index: number, fromOpen: boolean) => {
    const arc = bands[index].querySelector<SVGPathElement>(".rt-pair-arc");
    if (arc) trace(arc, fromOpen, 235);
  };
  return { layout, paint, slot, locate, highlight, position };
}
