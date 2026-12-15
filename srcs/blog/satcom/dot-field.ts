// The same 2 × 4 cells as the positioner, at the scale of a plotter dot.
// Each ink is a single text node. Updating a track never erases a coastline.
const dotMasks = [1, 8, 2, 16, 4, 32, 64, 128];
export class DotField {
  private cells: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.cells = new Uint8Array((width * height) / 8);
  }
  dot(x: number, y: number) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    this.cells[(y >> 2) * (this.width >> 1) + (x >> 1)] |= dotMasks[(y % 4) * 2 + (x % 2)];
  }
  line(x: number, y: number, u: number, v: number) {
    const dx = u - x,
      dy = v - y,
      n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
    for (let i = 0; i <= n; i++) this.dot(x + (dx * i) / n, y + (dy * i) / n);
  }
  text() {
    const lines: string[] = [],
      stride = this.width / 2;
    for (let start = 0; start < this.cells.length; start += stride) {
      let line = "";
      for (const mask of this.cells.subarray(start, start + stride))
        line += mask ? String.fromCharCode(0x2800 + mask) : " ";
      lines.push(line.trimEnd());
    }
    return lines.join("\n");
  }
}
