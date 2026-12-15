import { DotField } from "./dot-field";

// Reference plate for Starlink V2 Mini. SpaceX's FCC filing, Exhibit B, gives
// a 2.7 × 4.1 m bus and two 12.8 × 4.1 m solar arrays. Layer heights are schematic.
export function spacecraftPlate() {
  const outline = new DotField(144, 64),
    detail = new DotField(144, 64);
  const halfBus = 2.7 / 2,
    halfWidth = 4.1 / 2,
    wingLength = 12.8,
    hinge = 0.62;
  const deck = 0.59;
  type Point = [number, number];
  const project = (x: number, y: number, z = 0): Point => [
    72 + 4.25 * x + 2.2 * y,
    32 - 1.36 * x + 4.2 * y - 4.8 * z,
  ];
  function panel(layer: DotField, left: number, right: number, near: number, far: number, z = 0) {
    const corners = [
      project(left, near, z),
      project(right, near, z),
      project(right, far, z),
      project(left, far, z),
    ];
    corners.forEach((point, i) => layer.line(...point, ...corners[(i + 1) % corners.length]));
  }

  for (const side of [-1, 1]) {
    const edge = side * halfBus,
      root = edge + side * hinge,
      tip = root + side * wingLength;
    panel(outline, root, tip, -halfWidth, halfWidth, deck / 2);
    for (let i = 1; i < 10; i++) {
      const rib = root + ((tip - root) * i) / 10;
      detail.line(...project(rib, -halfWidth, deck / 2), ...project(rib, halfWidth, deck / 2));
    }
    for (const row of [-1, 0, 1])
      detail.line(...project(root, row, deck / 2), ...project(tip, row, deck / 2));
    for (const rail of [-0.55, 0.55])
      outline.line(...project(edge, rail, deck / 2), ...project(root, rail, deck / 2));
  }
  panel(outline, -halfBus, halfBus, -halfWidth, halfWidth, deck);
  outline.line(...project(-halfBus, halfWidth, deck), ...project(-halfBus, halfWidth));
  outline.line(...project(halfBus, halfWidth, deck), ...project(halfBus, halfWidth));
  outline.line(...project(-halfBus, -halfWidth, deck), ...project(-halfBus, -halfWidth));
  outline.line(...project(-halfBus, halfWidth), ...project(halfBus, halfWidth));
  outline.line(...project(-halfBus, -halfWidth), ...project(-halfBus, halfWidth));

  for (const y of [-1.62, -0.42, 0.78]) panel(detail, -0.92, 0.92, y, y + 0.84, deck);
  return { outline: outline.text(), detail: detail.text() };
}
