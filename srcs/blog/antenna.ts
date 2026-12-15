// Local coordinates put the dish vertex on the azimuth bearing, with +z along
// the feed arm. The pedestal is in world coordinates and never rotates.
type Point = [number, number, number];
type Wire = Point[];
const turn = 2 * Math.PI;
const framesPerTurn = 720;
const trunnion = 1.26;

function rimPoint(radius: number, angle: number, height = 0.43 * radius ** 2): Point {
  return [radius * Math.cos(angle), radius * Math.sin(angle), height];
}
function ring(radius: number, height?: number): Wire {
  return Array.from({ length: 65 }, (_, i) => rimPoint(radius, (turn * i) / 64, height));
}
const lip = ring(1),
  outerFlange = ring(1, 0.37);
const face: Wire[] = [lip, ring(0.72), ring(0.35)];
const back: Wire[] = [ring(0.98, 0.31), ring(0.58, -0.06), ring(0.2, -0.16)];
const feed: Wire[] = [ring(0.093, 0.98), ring(0.055, 1.1)];
for (let i = 0; i < 12; i++) {
  const a = (turn * i) / 12,
    next = a + turn / 12;
  face.push(Array.from({ length: 12 }, (_, j) => rimPoint((j + 1) / 12, a)));
  back.push(
    [rimPoint(0.2, a, -0.16), rimPoint(0.58, a, -0.06), rimPoint(1, a)],
    [rimPoint(0.58, a, -0.06), rimPoint(0.98, next, 0.31), rimPoint(1, next)],
  );
  if (i % 3 === 0)
    feed.push(
      [rimPoint(0.91, a), rimPoint(0.072, a, 1.02)],
      [rimPoint(0.093, a, 0.98), rimPoint(0.055, a, 1.1)],
    );
}

// The foundation and slewing ring remain stationary under the rotating yoke.
// Panel normals follow the paraboloid. Ordered dot density preserves the
// broad lit face at terminal resolution without revealing the raster canvas.
const panels: { wire: Wire; normal: Point }[] = [];
for (let sector = 0; sector < 24; sector++) {
  const a = (sector * turn) / 24,
    b = ((sector + 1) * turn) / 24,
    mid = (a + b) / 2;
  for (let band = 0; band < 4; band++) {
    const r = band / 4,
      outer = (band + 1) / 4,
      slope = (0.86 * (r + outer)) / 2;
    panels.push({
      wire: [rimPoint(r, a), rimPoint(outer, a), rimPoint(outer, b), rimPoint(r, b)],
      normal: [-slope * Math.cos(mid), -slope * Math.sin(mid), 1],
    });
  }
}
const screen = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const cabin: Wire[] = [];
for (let i = 0; i < 6; i++) {
  const a = (i * turn) / 6,
    b = ((i + 1) * turn) / 6;
  cabin.push([
    rimPoint(0.34, a, 0.37),
    rimPoint(0.34, b, 0.37),
    rimPoint(0.32, b, 0.72),
    rimPoint(0.32, a, 0.72),
  ]);
}
const pedestal: Wire[] = [
  ring(0.72, 0),
  ring(0.72, 0.07),
  ring(0.47, 0.08),
  ring(0.35, 0.64),
  ring(0.35, 0.72),
];
const ballast: Wire[] = [ring(0.19, -0.38), ring(0.19, -0.57)];
for (let i = 0; i < 4; i++) {
  const a = (turn * i) / 4;
  ballast.push([rimPoint(0.32, a, -0.08), rimPoint(0.19, a, -0.38), rimPoint(0.19, a, -0.57)]);
}
const yoke: Wire[] = [],
  cheeks: Wire[] = [];
for (const side of [-1, 1]) {
  cheeks.push([
    [0.26 * side, 0.17, 0.72],
    [0.43 * side, 0.085, trunnion],
    [0.43 * side, -0.085, trunnion],
    [0.26 * side, -0.17, 0.72],
  ]);
  yoke.push([
    [0.24 * side, 0.16, 0.72],
    [0.43 * side, 0, trunnion],
    [0.24 * side, -0.16, 0.72],
  ]);
  yoke.push(
    Array.from({ length: 25 }, (_, i) => [
      0.43 * side,
      0.09 * Math.cos((turn * i) / 24),
      trunnion + 0.09 * Math.sin((turn * i) / 24),
    ]),
  );
}
for (let leg = 0; leg < 4; leg++) {
  const a = ((leg + 0.5) * turn) / 4;
  const foot = rimPoint(0.64, a, 0.06),
    next = rimPoint(0.64, a + turn / 4, 0.06);
  const bearing = rimPoint(0.3, a, 0.66);
  pedestal.push([foot, bearing], [foot, next, bearing], [rimPoint(0.73, a, 0), foot]);
}

// Rasterize one pose at dot resolution. The screen origin, scale and camera
// stay fixed for the entire turn, so text updates cannot move the foundation.
function frameRenderer(columns: number, phosphor = false) {
  const scale = columns / 40;
  const rows = Math.round(22 * scale);
  const canvas = document.createElement("canvas");
  canvas.width = columns * 2;
  canvas.height = rows * 4;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return undefined;
  const cache = new Map<number, string>();
  const cameraX = 0.32 / Math.hypot(1, 0.32);
  const cameraY = -1 / Math.hypot(1, 0.32);
  const pitch = Math.atan2(0.28, Math.hypot(1, 0.32));
  const trace = (wire: Wire, orient?: (p: Point) => Point) => {
    wire.forEach((point, i) => {
      const [x, y, z] = orient ? orient(point) : point;
      const across = -cameraY * x + cameraX * y;
      const above = z * Math.cos(pitch) - (x * cameraX + y * cameraY) * Math.sin(pitch);
      const px = columns + 32 * across * scale;
      const py = (78 - 32 * above) * scale;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
  };
  return (index: number, tilt: number): string => {
    const key = tilt * framesPerTurn + index;
    const previous = cache.get(key);
    if (previous) return previous;
    const bearing = (index * turn) / framesPerTurn;
    const azimuth = Math.PI / 2 - bearing;
    const elevation = (tilt * Math.PI) / 360;
    const ca = Math.cos(azimuth),
      sa = Math.sin(azimuth);
    const ce = Math.cos(elevation),
      se = Math.sin(elevation);
    const pointDish = ([u, v, w]: Point): Point => [
      -sa * u + ca * (ce * w - se * v),
      ca * u + sa * (ce * w - se * v),
      trunnion + ce * v + se * w,
    ];
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const rotateYoke = ([u, v, z]: Point): Point => [-sa * u + ca * v, ca * u + sa * v, z];
    ctx.strokeStyle = "#eee";
    ctx.lineWidth = scale < 0.7 ? 0.8 : 1;
    // Mass below the elevation axis stays readable between the open braces.
    for (const [i, wall] of cabin.entries()) {
      const shade = 97 + 38 * Math.cos((i * turn) / 6 - 1.6);
      ctx.fillStyle = "rgb(" + shade + " " + shade + " " + shade + ")";
      ctx.beginPath();
      trace(wall);
      ctx.fill();
    }
    ctx.beginPath();
    for (const cheek of cheeks) {
      ctx.fillStyle = "#969696";
      ctx.beginPath();
      trace(cheek, rotateYoke);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.beginPath();
    for (const wire of pedestal) trace(wire);
    for (const wire of yoke) trace(wire, rotateYoke);
    for (const wire of ballast) trace(wire, pointDish);
    ctx.stroke();
    const view = ce * (ca * cameraX + sa * cameraY) * Math.cos(pitch) + se * Math.sin(pitch);
    const turnEdge = Math.max(0, Math.min(1, (view + 0.22) / 0.44));
    const faceWeight = turnEdge * turnEdge * (3 - 2 * turnEdge);
    // Mask the mount behind the aperture. Render the concave panels or the
    // lattice backing according to which face the fixed camera actually sees.
    ctx.save();
    ctx.beginPath();
    trace(lip, pointDish);
    ctx.closePath();
    ctx.clip();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (phosphor) {
      ctx.fillStyle = "#545454";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (phosphor && faceWeight > 0) {
      for (const { wire, normal } of panels) {
        const [nx, ny, nz] = pointDish(normal);
        const light = (-0.46 * nx - 0.36 * ny + 0.81 * (nz - trunnion)) / Math.hypot(...normal);
        const shade = Math.round(84 + faceWeight * (39 + 52 * light));
        ctx.fillStyle = "rgb(" + shade + " " + shade + " " + shade + ")";
        ctx.beginPath();
        trace(wire, pointDish);
        ctx.fill();
      }
    }
    ctx.restore();
    const truss = (wires: Wire[], alpha: number) => {
      if (!alpha) return;
      ctx.beginPath();
      ctx.strokeStyle = "#d3d3d3";
      ctx.globalAlpha = alpha;
      for (const wire of wires) trace(wire, pointDish);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    truss(face, faceWeight * (phosphor ? 0.53 : 1));
    truss(back, 1 - faceWeight);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.3 * scale;
    ctx.beginPath();
    trace(lip, pointDish);
    trace(outerFlange, pointDish);
    ctx.stroke();
    // Keep the exposed feed silhouette and reveal its inner stays continuously.
    if (faceWeight < 1) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      trace(lip, pointDish);
      ctx.closePath();
      ctx.clip("evenodd");
      ctx.beginPath();
      ctx.globalAlpha = 1 - faceWeight;
      for (const wire of feed) trace(wire, pointDish);
      ctx.stroke();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.globalAlpha = faceWeight;
    for (const wire of feed) trace(wire, pointDish);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    // A short incoming wave approaches the feed as it crosses the receive sector.
    const reception = ((index * 144) / framesPerTurn - 29) / 15;
    if (!phosphor && reception >= 0 && reception < 1) {
      trace(ring(0.08 + 0.12 * (1 - reception), 1.16 + 0.32 * (1 - reception)), pointDish);
    }
    ctx.stroke();
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const bits = [1, 8, 2, 16, 4, 32, 64, 128];
    const lines: string[] = [];
    for (let y = 0; y < canvas.height; y += 4) {
      let line = "";
      for (let x = 0; x < canvas.width; x += 2) {
        let mask = 0;
        for (let dot = 0; dot < 8; dot++) {
          const pixel = (y + (dot >> 1)) * canvas.width + x + (dot & 1);
          const px = x + (dot & 1),
            py = y + (dot >> 1);
          const luminance = (pixels[pixel * 4] * pixels[pixel * 4 + 3]) / 255;
          if (luminance > 14 + 13 * screen[(py % 4) * 4 + (px % 4)]) mask |= bits[dot];
        }
        line += mask ? String.fromCharCode(0x2800 + mask) : " ";
      }
      lines.push(line);
    }
    const art = lines.join("\n");
    if (cache.size >= 768) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, art);
    return art;
  };
}

const renderers = new Map<number, ReturnType<typeof frameRenderer>>();
export function antennaPose(
  bearing: number,
  elevation: number,
  columns: 16 | 22 | 40 = 40,
  phosphor = false,
): string {
  const key = phosphor ? -columns : columns;
  if (!renderers.has(key)) renderers.set(key, frameRenderer(columns, phosphor));
  const index = Math.round(((((bearing % 360) + 360) % 360) * framesPerTurn) / 360) % framesPerTurn;
  return renderers.get(key)?.(index, Math.round(2 * elevation)) ?? "";
}
