import { createImageSpectrum } from "./image-inspection-spectrum";
import type { Bounds, Rect } from "./reticle-geometry";

type Point = [number, number];
type Box = [number, number, number, number];

interface Region {
  id: string;
  label: string;
  family: string;
  box: Box;
  maskBox?: Box;
  mask?: string;
  caption?: string;
}

type Label = { node: HTMLElement; line: SVGPathElement; box: Box };

interface Relation {
  label: string;
  objects: string[];
  lines?: [Point, Point][];
}

interface Inspection {
  version: 1;
  viewport: Point;
  crop: Box;
  regions: Region[];
  relations: Relation[];
}

const svgNamespace = "http://www.w3.org/2000/svg";
const png = /^[A-Za-z0-9+/]+={0,2}$/u;

function arrangeLabels(
  labels: Label[],
  [left, top, sceneWidth, sceneHeight]: Box,
  [width, height]: Point,
  [imageWidth, imageHeight]: Point,
  occupied: Box[],
) {
  const gutter = 2;
  const clamp = (value: number, max: number) => Math.max(gutter, Math.min(value, max - gutter));
  const visible = labels.flatMap(({ node, line, box }) => {
    const [x1, y1, x2, y2] = box.map((coordinate, index) =>
      index % 2 === 0 ? left + (coordinate / width) * sceneWidth : top + (coordinate / height) * sceneHeight,
    );
    node.hidden = x2 <= 0 || y2 <= 0 || x1 >= imageWidth || y1 >= imageHeight;
    line.style.display = node.hidden ? "none" : "";
    return node.hidden ? [] : [{ node, line, x1, y1 }];
  });
  // Measure the cluster after visibility writes, before positioning any label.
  // Alternating one label's writes with the next one's reads flushes style
  // and layout for each detected region instead of once for the cluster.
  const measured = visible.map((label) => ({
    ...label,
    w: label.node.offsetWidth,
    h: label.node.offsetHeight,
  }));
  for (const { node, line, x1, y1, w, h } of measured) {
    const anchorX = clamp(x1 + 2, imageWidth);
    const anchorY = clamp(y1 + 2, imageHeight);
    const nearestX = clamp(x1, imageWidth - w);
    const nearestY = clamp(y1 - h - gutter, imageHeight - h);
    let candidate: Point = [nearestX, nearestY];
    let best = Infinity;
    // Keep the label as close to its box as possible, reserving space for
    // labels already placed. A short leader reconnects displaced labels.
    for (let row = -3; row <= 5; row++) {
      for (let column = -3; column <= 3; column++) {
        const x = clamp(nearestX + column * Math.max(10, w * 0.65), imageWidth - w);
        const y = clamp(nearestY + row * (h + gutter), imageHeight - h);
        const overlap = occupied.reduce(
          (area, [a, b, c, d]) =>
            area +
            Math.max(0, Math.min(x + w + gutter, c) - Math.max(x - gutter, a)) *
              Math.max(0, Math.min(y + h + gutter, d) - Math.max(y - gutter, b)),
          0,
        );
        const cost = overlap * 30 + Math.abs(x - nearestX) + Math.abs(y - nearestY) * 1.15;
        if (cost < best) {
          best = cost;
          candidate = [x, y];
        }
      }
    }
    const [x, y] = candidate;
    occupied.push([x, y, x + w, y + h]);
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    const tipX = Math.max(x, Math.min(x + w, anchorX));
    const tipY = Math.max(y, Math.min(y + h, anchorY));
    line.setAttribute(
      "d",
      Math.hypot(tipX - anchorX, tipY - anchorY) > 7 ? `M${anchorX} ${anchorY} L${tipX} ${tipY}` : "",
    );
  }
}

function place(node: HTMLElement, box: Box, [width, height]: Point) {
  const [left, top, right, bottom] = box;
  Object.assign(node.style, {
    left: `${(100 * left) / width}%`,
    top: `${(100 * top) / height}%`,
    width: `${(100 * (right - left)) / width}%`,
    height: `${(100 * (bottom - top)) / height}%`,
  });
}

function annotation(box: HTMLElement, image: HTMLImageElement, inspection: Inspection) {
  const layer = document.createElement("span");
  layer.className = "reader-image-inspection";
  layer.setAttribute("aria-hidden", "true");

  const scene = document.createElement("span");
  scene.className = "reader-image-inspection-scene";
  layer.append(scene);
  const leaders = document.createElementNS(svgNamespace, "svg");
  leaders.classList.add("reader-image-inspection-leaders");
  layer.append(leaders);
  const labels: Label[] = [];
  const arrivals = new Map<
    string,
    { region: Region; marker: HTMLElement; label: HTMLElement; delay: number }
  >();
  let delay = 0;
  for (const [index, region] of inspection.regions.entries()) {
    const marker = document.createElement("span");
    marker.className = "reader-image-inspection-marker";
    marker.dataset.family = region.family;
    marker.style.setProperty("--inspection-delay", `${delay}ms`);

    const corners = document.createElement("span");
    corners.className = "reader-image-inspection-corners";
    place(corners, region.box, inspection.viewport);
    const label = document.createElement("span");
    label.className = "reader-image-inspection-label reader-image-inspection-marker";
    label.dataset.family = region.family;
    label.textContent = region.caption ?? region.label;
    label.style.setProperty("--inspection-delay", `${delay}ms`);
    const line = document.createElementNS(svgNamespace, "path");
    line.classList.add("reader-image-inspection-marker");
    line.dataset.family = region.family;
    line.style.setProperty("--inspection-delay", `${delay}ms`);
    leaders.append(line);
    layer.append(label);
    labels.push({ node: label, line, box: region.box });
    arrivals.set(region.id, { region, marker, label, delay });

    if (region.maskBox && region.mask && png.test(region.mask)) {
      const mask = document.createElement("span");
      mask.className = "reader-image-inspection-mask";
      mask.style.setProperty("--inspection-mask", `url("data:image/png;base64,${region.mask}")`);
      place(mask, region.maskBox, inspection.viewport);
      marker.append(mask);
    }
    marker.append(corners);
    scene.append(marker);
    // Leave room to see the first few locks before the denser stream of detail.
    delay += index < 4 ? 106 : 33;
  }

  const links = document.createElementNS(svgNamespace, "svg");
  links.classList.add("reader-image-inspection-links");
  links.setAttribute("viewBox", `0 0 ${inspection.viewport.join(" ")}`);
  links.setAttribute("preserveAspectRatio", "none");
  const footer = document.createElement("span");
  footer.className = "reader-image-inspection-relations";
  for (const relation of inspection.relations) {
    const delay = Math.max(0, ...relation.objects.map((id) => arrivals.get(id)?.delay ?? 0)) + 185;
    const note = document.createElement("span");
    note.textContent = relation.label;
    note.style.setProperty("--inspection-delay", `${delay}ms`);
    footer.append(note);
    for (const [[x1, y1], [x2, y2]] of relation.lines ?? []) {
      const line = document.createElementNS(svgNamespace, "path");
      line.setAttribute("d", `M${x1} ${y1} L${x2} ${y2}`);
      line.style.setProperty("--inspection-delay", `${delay}ms`);
      links.append(line);
    }
  }
  scene.append(links);

  const spectrum = createImageSpectrum(box, image, [...arrivals.values()], inspection.relations.length);
  layer.append(footer);
  return { layer, scene, labels, spectrum, footer };
}

export function initImageInspection(
  box: HTMLElement,
  setImageScan: (scan: ((frame: Rect, bounds: Bounds, clearance: number) => void) | null) => void,
) {
  const cached = new Map<string, Promise<Inspection>>();
  let image: HTMLImageElement | null = null;
  let overlay: HTMLElement | null = null;
  let resize: ResizeObserver | null = null;
  let scroll: AbortController | null = null;
  let stopScan: (() => void) | null = null;
  let scrollFrame = 0;
  let request = 0;

  const clear = () => {
    request++;
    resize?.disconnect();
    resize = null;
    scroll?.abort();
    scroll = null;
    cancelAnimationFrame(scrollFrame);
    stopScan?.();
    stopScan = null;
    setImageScan(null);
    overlay?.remove();
    overlay = null;
    image = null;
  };

  function load(url: URL) {
    const existing = cached.get(url.href);
    if (existing) return existing;
    const pending = (
      url.protocol === "data:"
        ? Promise.resolve().then(() => {
            const bytes = Uint8Array.from(atob(url.href.slice(url.href.indexOf(",") + 1)), (character) =>
              character.charCodeAt(0),
            );
            return JSON.parse(new TextDecoder().decode(bytes)) as Inspection;
          })
        : fetch(url).then((response) => {
            if (!response.ok) throw Error("Image annotations unavailable");
            return response.json() as Promise<Inspection>;
          })
    ).catch((error) => {
      cached.delete(url.href);
      throw error;
    });
    cached.set(url.href, pending);
    return pending;
  }

  addEventListener("airi:reader-target", (event) => {
    const hit = (event as CustomEvent<{ target: Element | null }>).detail.target;
    const target = hit?.matches(".reader-media-viewport")
      ? hit.querySelector<HTMLImageElement>(".reader-media-surface > img[data-image-inspection]")
      : hit;
    if (target === image) return;
    clear();
    if (!(target instanceof HTMLImageElement) || !target.dataset.imageInspection) return;
    const surface = target.parentElement?.closest<HTMLElement>(
      ".docs-blog-post-cover, .reader-media-surface",
    );
    const resource = new URL(target.dataset.imageInspection, location.href);
    if (resource.origin !== location.origin && !resource.href.startsWith("data:application/json;base64,"))
      return;
    image = target;
    const active = request;
    void Promise.all([load(resource), target.decode()])
      .then(([inspection]) => {
        if (request !== active || !target.isConnected) return;
        if (
          inspection?.version !== 1 ||
          !inspection.regions?.length ||
          !inspection.viewport?.every((n) => Number.isFinite(n) && n > 0)
        )
          return;
        const { layer, scene, labels, spectrum, footer } = annotation(box, target, inspection);
        const [x, y, width, height] = inspection.crop;
        let lastAlignment = "";
        const align = () => {
          // A layer inside the media surface inherits its transforms. The
          // inline layer is fixed to the screen and uses the transformed size.
          const rect = surface ? null : target.getBoundingClientRect();
          const imageWidth = rect?.width ?? target.clientWidth;
          const imageHeight = rect?.height ?? target.clientHeight;
          if (!imageWidth || !imageHeight) return;
          if (rect) layer.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
          const fit = getComputedStyle(target).objectFit;
          const coverOffsetX = target.style.getPropertyValue("--blog-cover-offset-x");
          const coverOffsetY = target.style.getPropertyValue("--blog-cover-offset-y");
          const alignment = [imageWidth, imageHeight, fit, coverOffsetX, coverOffsetY].join(":");
          if (alignment === lastAlignment) return;
          lastAlignment = alignment;
          if (rect) {
            layer.style.width = `${imageWidth}px`;
            layer.style.height = `${imageHeight}px`;
          }
          const scale = (fit === "cover" ? Math.max : Math.min)(
            imageWidth / target.naturalWidth,
            imageHeight / target.naturalHeight,
          );
          const fittedWidth = target.naturalWidth * scale;
          const fittedHeight = target.naturalHeight * scale;
          const offsetLeft = coverOffsetX ? Number.parseFloat(coverOffsetX) : (imageWidth - fittedWidth) / 2;
          const offsetTop = coverOffsetY ? Number.parseFloat(coverOffsetY) : (imageHeight - fittedHeight) / 2;
          const left = offsetLeft + x * fittedWidth;
          const top = offsetTop + y * fittedHeight;
          Object.assign(scene.style, {
            left: `${left}px`,
            top: `${top}px`,
            width: `${width * fittedWidth}px`,
            height: `${height * fittedHeight}px`,
          });
          const reserved: Box[] = [...footer.children]
            .filter(
              (node): node is HTMLElement =>
                node instanceof HTMLElement && node.offsetWidth > 0 && node.offsetHeight > 0,
            )
            .map((node) => [
              footer.offsetLeft + node.offsetLeft,
              footer.offsetTop + node.offsetTop,
              footer.offsetLeft + node.offsetLeft + node.offsetWidth,
              footer.offsetTop + node.offsetTop + node.offsetHeight,
            ]);
          arrangeLabels(
            labels,
            [left, top, width * fittedWidth, height * fittedHeight],
            inspection.viewport,
            [imageWidth, imageHeight],
            reserved,
          );
        };
        if (surface) surface.append(layer);
        else {
          // Inline images keep their original line boxes and DOM ranges.
          layer.classList.add("reader-image-inspection-inline");
          document.body.append(layer);
        }
        scroll = new AbortController();
        const scheduleFollow = () => {
          cancelAnimationFrame(scrollFrame);
          scrollFrame = requestAnimationFrame(align);
        };
        const options = { passive: true, signal: scroll.signal };
        // The media surface scrolls with its overlay. Only fixed overlays on
        // inline images need a per-scroll position update.
        if (!surface) {
          addEventListener("scroll", scheduleFollow, { ...options, capture: true });
          visualViewport?.addEventListener("scroll", scheduleFollow, options);
        }
        addEventListener("resize", scheduleFollow, options);
        addEventListener("airi:reader-layout", scheduleFollow, options);
        visualViewport?.addEventListener("resize", scheduleFollow, options);
        overlay = layer;
        align();
        stopScan = spectrum.stop;
        spectrum.start();
        setImageScan(spectrum.place);
        resize = new ResizeObserver(scheduleFollow);
        resize.observe(target);
      })
      .catch(() => {
        if (request === active) clear();
      });
  });
  addEventListener("airi:search-state", (event) => {
    if ((event as CustomEvent<{ active: boolean }>).detail.active) clear();
  });
  addEventListener(
    "airi:content-evicting",
    (event) => {
      const { root } = (event as CustomEvent<{ root: Element }>).detail;
      if (image && root.contains(image)) clear();
    },
    true,
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clear();
  });
  addEventListener("pagehide", clear);
}
