import { DotField } from "./dot-field";

// Seven-segment hex readout. The dim layer shows the dormant LCD segments.
const masks = [
  0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f, 0x77, 0x7c, 0x39, 0x5e, 0x79, 0x71,
];
const strokes = [
  [3, 3, 12, 3],
  [13, 5, 13, 11],
  [13, 16, 13, 22],
  [3, 24, 12, 24],
  [2, 16, 2, 22],
  [2, 5, 2, 11],
  [3, 13, 12, 13],
];
function digits(marks: number[]) {
  const field = new DotField(120, 28);
  for (const [i, mask] of marks.entries()) {
    const left = i * 18 + (i < 2 ? 1 : 10);
    strokes.forEach(([x, y, u, v], bit) => {
      if ((mask & (1 << bit)) === 0) return;
      field.line(left + x, y, left + u, v);
      field.line(
        left + x + Number(x === u),
        y + Number(y === v),
        left + u + Number(x === u),
        v + Number(y === v),
      );
    });
  }
  return field.text();
}
export function tokenSegments(value?: string) {
  return digits(value ? Array.from(value, (digit) => masks[parseInt(digit, 16)]) : Array(6).fill(0x7f));
}
