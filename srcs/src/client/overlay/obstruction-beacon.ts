const svgNamespace = "http://www.w3.org/2000/svg";
const haloId = "reader-obstruction-halo";
const lensRadius = 2.6;
// The outline is 0.8–1 px wide in the existing themes.
export const obstructionBeaconRadius = lensRadius + 0.5;

function installHaloGradient() {
  if (document.getElementById(haloId)) return;
  const svg = document.createElementNS(svgNamespace, "svg");
  svg.classList.add("reader-beacon-definitions");
  svg.setAttribute("aria-hidden", "true");
  const defs = document.createElementNS(svgNamespace, "defs");
  const halo = document.createElementNS(svgNamespace, "radialGradient");
  halo.id = haloId;
  for (const [offset, color, opacity] of [
    ["0", "#ff5a46", "0.9"],
    ["0.18", "#ff3328", "0.55"],
    ["0.45", "#ed182b", "0.2"],
    ["1", "#ed182b", "0"],
  ]) {
    const stop = document.createElementNS(svgNamespace, "stop");
    stop.setAttribute("offset", offset);
    stop.setAttribute("stop-color", color);
    stop.setAttribute("stop-opacity", opacity);
    halo.append(stop);
  }
  defs.append(halo);
  svg.append(defs);
  document.body.append(svg);
}

export function createObstructionBeacon(): SVGGElement {
  installHaloGradient();
  const node = document.createElementNS(svgNamespace, "g");
  node.classList.add("reader-beacon");
  for (const [layer, radius] of [
    ["halo", "16"],
    ["base", String(lensRadius)],
    ["lit", String(lensRadius)],
    ["lens", String(lensRadius)],
    ["core", "2"],
  ]) {
    const circle = document.createElementNS(svgNamespace, "circle");
    circle.classList.add(`reader-beacon-${layer}`);
    circle.setAttribute("r", radius);
    node.append(circle);
  }
  return node;
}

function createCornerBeacons(className: string): HTMLSpanElement {
  // A disclosure may cover the entire expanded article. Keep its dimensions
  // for corner positioning only, never for the animated SVG paint surface.
  const frame = document.createElement("span");
  frame.classList.add("reader-corner-beacons", className);
  frame.setAttribute("aria-hidden", "true");
  for (const [corner, flip] of [
    ["top", "start"],
    ["top", "end"],
    ["bottom", "start"],
    ["bottom", "end"],
  ]) {
    const svg = document.createElementNS(svgNamespace, "svg");
    svg.classList.add(`is-${corner}`, `is-${flip}`);
    svg.append(createObstructionBeacon());
    frame.append(svg);
  }
  return frame;
}

// Preserve document order even when decorations mount in scroll order.
// Inheriting this value through a whole section restyles its text and code.
const phases = new WeakMap<HTMLElement, number>();
export function setFrameBeaconPhase(frame: HTMLElement, phase: number) {
  phases.set(frame, phase);
}

export function mountFrameBeacons(frame: HTMLElement) {
  // Summary remains visible when the native disclosure body is closed.
  const host = frame instanceof HTMLDetailsElement ? frame.querySelector(":scope > summary") : frame;
  if (!host) return;
  const current = host.querySelector<HTMLElement>(":scope > .reader-frame-beacons");
  const beacons = current ?? createCornerBeacons("reader-frame-beacons");
  const phase = phases.get(frame);
  if (phase !== undefined && beacons.style.getPropertyValue("--reader-beacon-phase") !== String(phase))
    beacons.style.setProperty("--reader-beacon-phase", String(phase));
  if (!current) host.append(beacons);
}

export function mountReticleCornerBeacons(reticle: HTMLElement) {
  reticle.querySelector(":scope > .cv-motion-skin")?.append(createCornerBeacons("reticle-corner-beacons"));
}

export function mountViewportBeacons(layer: HTMLElement) {
  layer.append(createCornerBeacons("viewport-corner-beacons"));
}
