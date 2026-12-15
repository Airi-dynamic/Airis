import type { Bounds, Point } from "./reticle-geometry";
import type { WordClass } from "./word-classes";

export type WordTone = { hue: number; frequency: number };
export type WordSample = { kind: WordClass; tones: WordTone[] };
export type WordHit = { sample: WordSample; range: StaticRange; count: number };

const svgNS = "http://www.w3.org/2000/svg";

export function createWordLinks(box: HTMLElement) {
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "rt-word-links");
  // The overlay is already the top layer. Leaders stay unmasked so nothing occludes them.
  const leaders = document.createElementNS(svgNS, "g");
  leaders.setAttribute("class", "rt-word-leaders");
  const marks = document.createElementNS(svgNS, "g");
  marks.setAttribute("class", "rt-word-marks");
  svg.append(leaders, marks);
  box.append(svg);

  const clear = () => {
    svg.style.display = "none";
    leaders.replaceChildren();
    marks.replaceChildren();
  };
  const render = ({ sample, range: word }: WordHit, sourceArea: Bounds, cell?: Bounds) => {
    svg.dataset.wordClass = sample.kind;
    const origin = box.getBoundingClientRect();
    const local = ({ x, y }: Point) => `${(x - origin.left).toFixed(1)} ${(y - origin.top).toFixed(1)}`;
    const path = (kind: WordClass, d: string) => {
      const shape = document.createElementNS(svgNS, "path");
      shape.dataset.wordClass = kind;
      shape.setAttribute("d", d);
      return shape;
    };
    const range = document.createRange();
    if (!word.startContainer.isConnected || !word.endContainer.isConnected) {
      clear();
      return;
    }
    range.setStart(word.startContainer, word.startOffset);
    range.setEnd(word.endContainer, word.endOffset);
    const source = [...range.getClientRects()].flatMap((hit) => {
      const left = Math.max(sourceArea.left, hit.left);
      const right = Math.min(sourceArea.right, hit.right);
      const y = hit.bottom - 0.6;
      return hit.height > 0 && left < right && y >= sourceArea.top && y <= sourceArea.bottom
        ? [{ left, right, y }]
        : [];
    });
    if (!source.length) {
      clear();
      return;
    }

    // Mark the ends without painting a solid stroke over the word's own decoration.
    marks.replaceChildren(
      ...source.map(({ left, right, y }) =>
        path(sample.kind, `M ${local({ x: left, y })} v 2 h 2.5 M ${local({ x: right, y })} v 2 h -2.5`),
      ),
    );
    svg.style.removeProperty("display");
    if (!cell) {
      leaders.replaceChildren();
      return;
    }
    const first = source[0];
    const last = source[source.length - 1];
    const points = [
      { x: first.left, y: first.y },
      { x: last.right, y: last.y },
    ];
    if (first.left > last.right) points.reverse();
    const cellY = (cell.top + cell.bottom) / 2;
    const facingSource = (first.y + last.y) / 2 < cellY ? cell.top : cell.bottom;
    const ends = [
      { x: cell.left, y: facingSource },
      { x: cell.right, y: facingSource },
    ];
    leaders.replaceChildren(
      ...points.map((start, index) => path(sample.kind, `M ${local(start)} L ${local(ends[index])}`)),
    );
  };
  return { clear, render };
}
