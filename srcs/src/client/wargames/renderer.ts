import { ATLAS, COUNTRIES, HOME_COUNTRIES, type Point, type City } from "./geography";
import { type View, type WorldState, type Missile, type Platform } from "./model";
import { clamp, sampleTrajectory, sampleBranch, type Vec3, type GeoPoint } from "./motion";
import { project, projectFlight, defaultCamera, worldSpan, projectPosition } from "./projection";
export { project } from "./projection";
import { platformPosition, platformMotion } from "./units";
import {
  markerColor,
  FORCE_COLORS,
  impactExpansion,
  phosphorLevel,
  HISTORY_TRACK_LIMIT,
  HISTORY_IMPACT_LIMIT,
} from "./visual";
import type { FactionId } from "./geography";
import type { SearchState } from "./search";
import { trackGroups, configuredBundling } from "./presentation";
type Batch = { lines: number[]; points: number[]; ranges: { pane: Pane; start: number; count: number }[] };
type Label = {
  clip: Pane;
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  align?: CanvasTextAlign;
};
type Pane = {
  x: number;
  y: number;
  w: number;
  h: number;
  view: "world" | "polar" | "theater";
  theater: string;
};
const BLUE = "#66caff",
  GREEN = "#409b49";
const colorCache = new Map<string, number[]>();
const rgba = (hex: string, alpha = 1) => {
  const key = hex + alpha;
  let c = colorCache.get(key);
  if (!c) {
    c = [
      parseInt(hex.slice(1, 3), 16) / 255,
      parseInt(hex.slice(3, 5), 16) / 255,
      parseInt(hex.slice(5, 7), 16) / 255,
      alpha,
    ];
    if (colorCache.size > 4096) colorCache.clear();
    colorCache.set(key, c);
  }
  return c;
};
export class WarRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly labels: HTMLCanvasElement;
  backend: "webgl2" | "canvas2d" = "canvas2d";
  private gl: WebGL2RenderingContext | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private overlay: CanvasRenderingContext2D;
  private program: WebGLProgram | null = null;
  private buffer: WebGLBuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private earthRoutes = new Map<string, Vec3[]>();
  private routeCache = new Map<string, Point[]>();
  private displayMissiles = new Map<number, Missile>();
  private displayTurn = -1;
  private displaySeed = "";
  private staticKey = "";
  private staticLines: number[] = [];
  private staticText: Label[] = [];
  private drawingTracks = false;
  private trackLayer: Batch | null = null;
  private liveLayer: Batch | null = null;
  private lines: number[] = [];
  private points: number[] = [];
  private pointRanges: { pane: Pane; start: number; count: number }[] = [];
  private text: Label[] = [];
  private pane: Pane = { x: 0, y: 0, w: 1, h: 1, view: "world", theater: "north-america" };
  camera = defaultCamera();
  private overviewCamera = defaultCamera();
  private get activeCamera() {
    return this.view === "overview" ? this.overviewCamera : this.camera;
  }
  private layers: Batch[] = [];
  private symbolAlpha = 1;
  width = 1;
  height = 1;
  view: View = "world";
  theater = "north-america";
  effects = true;
  selected = "";
  fps = 0;
  private panes: Pane[] = [];
  constructor(
    private host: HTMLElement,
    forceCanvas = false,
  ) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "wargames-map";
    this.canvas.setAttribute("aria-label", "Global thermonuclear war situation map");
    this.labels = document.createElement("canvas");
    this.labels.className = "wargames-labels";
    this.labels.setAttribute("aria-hidden", "true");
    this.overlay = this.labels.getContext("2d")!;
    this.host.append(this.canvas, this.labels);
    if (!forceCanvas) {
      try {
        this.gl = this.canvas.getContext("webgl2", { alpha: false, antialias: true });
        if (this.gl) this.initGL();
      } catch {
        this.gl = null;
      }
    }
    if (!this.gl) {
      this.canvas.remove();
      this.canvas = document.createElement("canvas");
      this.canvas.className = "wargames-map";
      this.canvas.setAttribute("aria-label", "Global thermonuclear war situation map");
      this.host.prepend(this.canvas);
      this.ctx = this.canvas.getContext("2d");
    }
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.gl = null;
      this.backend = "canvas2d";
      this.host.dispatchEvent(new CustomEvent("wargames-context-lost"));
    });
  }
  private initGL() {
    const gl = this.gl!;
    const shader = (type: number, source: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(s) || "shader error");
      return s;
    };
    const vs = shader(
      gl.VERTEX_SHADER,
      `#version 300 es
in vec2 aPosition;in vec4 aColor;in float aSize;uniform vec2 uResolution;uniform float uDpr;out vec4 vColor;out float vAlong;out float vPattern;void main(){gl_Position=vec4(aPosition/uResolution*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);gl_PointSize=aSize*uDpr;vColor=aColor;vAlong=aSize-2.;vPattern=aSize>1.5?1.:0.;}`,
    );
    const fs = shader(
      gl.FRAGMENT_SHADER,
      `#version 300 es
precision mediump float;in vec4 vColor;in float vAlong;in float vPattern;uniform bool uPoints;uniform bool uHistory;out vec4 color;void main(){if(!uPoints&&vPattern>.5&&mod(vAlong,12.)>8.)discard;float a=1.;if(uPoints){float r=length(gl_PointCoord-.5)*2.;if(r>1.)discard;a=1.-smoothstep(1.-fwidth(r),1.,r);}color=uHistory?vec4(vColor.rgb*vColor.a*a,1.):vec4(vColor.rgb,vColor.a*a);}`,
    );
    const p = gl.createProgram()!;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error("program error");
    this.program = p;
    this.buffer = gl.createBuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    for (const [name, size, offset] of [
      ["aPosition", 2, 0],
      ["aColor", 4, 8],
      ["aSize", 1, 24],
    ] as const) {
      const loc = gl.getAttribLocation(p, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 28, offset);
    }
    this.backend = "webgl2";
  }
  resize() {
    const rect = this.host.getBoundingClientRect(),
      w = Math.max(1, Math.round(rect.width)),
      h = Math.max(1, Math.round(rect.height)),
      dpr = Math.min(devicePixelRatio || 1, 2);
    if (this.width === w && this.height === h && this.canvas.width === Math.round(w * dpr)) return;
    this.width = w;
    this.height = h;
    for (const c of [this.canvas, this.labels]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;
    }
    this.staticKey = "";
    this.routeCache.clear();
  }
  private position(p: GeoPoint): Point {
    const a = project(
      p.lon,
      p.lat,
      this.pane.view,
      this.pane.theater,
      this.pane.w,
      this.pane.h,
      this.activeCamera,
    );
    return [a[0] + this.pane.x, a[1] + this.pane.y];
  }
  private line(a: Point, b: Point, color: string, alpha = 1, wrapped = false, dash = NaN) {
    if (!Number.isFinite(a[0] + a[1] + b[0] + b[1])) return;
    if (this.pane.view === "world" && !wrapped) {
      const span = worldSpan(this.pane.w, this.pane.h, this.activeCamera);
      b = [b[0] + Math.round((a[0] - b[0]) / span) * span, b[1]];
      for (const shift of [-span, 0, span])
        this.line([a[0] + shift, a[1]], [b[0] + shift, b[1]], color, alpha, true, dash);
      return;
    }
    alpha *= this.symbolAlpha;
    const pane = this.pane;
    const minX = pane.x + 3,
      maxX = pane.x + pane.w - 3,
      minY = pane.y + 3,
      maxY = pane.y + pane.h - 3;

    if (
      Math.max(a[0], b[0]) < minX ||
      Math.min(a[0], b[0]) > maxX ||
      Math.max(a[1], b[1]) < minY ||
      Math.min(a[1], b[1]) > maxY
    )
      return;
    // Clip each board independently; a cross-theater path must never bleed into its neighbor.
    let t0 = 0,
      t1 = 1;
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    for (const [p, q] of [
      [-dx, a[0] - minX],
      [dx, maxX - a[0]],
      [-dy, a[1] - minY],
      [dy, maxY - a[1]],
    ]) {
      if (p === 0) {
        if (q < 0) return;
      } else {
        const t = q / p;
        if (p < 0) t0 = Math.max(t0, t);
        else t1 = Math.min(t1, t);
        if (t0 > t1) return;
      }
    }
    const c = rgba(color, alpha),
      length = Math.hypot(dx, dy);
    this.lines.push(
      a[0] + dx * t0,
      a[1] + dy * t0,
      c[0],
      c[1],
      c[2],
      c[3],
      Number.isFinite(dash) ? dash + length * t0 + 2 : 1,
      a[0] + dx * t1,
      a[1] + dy * t1,
      c[0],
      c[1],
      c[2],
      c[3],
      Number.isFinite(dash) ? dash + length * t1 + 2 : 1,
    );
  }
  private dashed(a: Point, b: Point, color: string, on = 7, off = 5, phase = 0, alpha = 1) {
    if (this.drawingTracks && this.trackLayer && this.liveLayer) {
      const layer = alpha > HISTORY_TRACK_LIMIT ? this.liveLayer : this.trackLayer;
      this.lines = layer.lines;
      this.points = layer.points;
      this.pointRanges = layer.ranges;
      alpha = alpha > HISTORY_TRACK_LIMIT ? alpha : Math.min(HISTORY_TRACK_LIMIT, alpha);
    }
    if (![...a, ...b].every(Number.isFinite)) return phase;
    if (this.pane.view === "world") {
      const span = worldSpan(this.pane.w, this.pane.h, this.activeCamera);
      b = [b[0] + Math.round((a[0] - b[0]) / span) * span, b[1]];
    }
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!len) return phase;
    if (this.drawingTracks && this.gl) {
      this.line(a, b, color, alpha, false, phase);
      return (phase + len) % (on + off);
    }
    let along = 0;
    while (along < len) {
      const position = (phase + along) % (on + off),
        remain = (position < on ? on : on + off) - position,
        next = Math.min(len, along + Math.max(0.001, remain));
      if (position < on)
        this.line(
          [a[0] + ((b[0] - a[0]) * along) / len, a[1] + ((b[1] - a[1]) * along) / len],
          [a[0] + ((b[0] - a[0]) * next) / len, a[1] + ((b[1] - a[1]) * next) / len],
          color,
          alpha,
        );
      along = next;
    }
    return (phase + len) % (on + off);
  }
  private point(p: Point, color: string, size: number, alpha = 1, wrapped = false) {
    if (!p.every(Number.isFinite)) return;
    if (this.pane.view === "world" && !wrapped) {
      const span = worldSpan(this.pane.w, this.pane.h, this.activeCamera);
      for (const shift of [-span, 0, span]) this.point([p[0] + shift, p[1]], color, size, alpha, true);
      return;
    }
    if (
      p[0] + size / 2 < this.pane.x ||
      p[0] - size / 2 > this.pane.x + this.pane.w ||
      p[1] + size / 2 < this.pane.y ||
      p[1] - size / 2 > this.pane.y + this.pane.h
    )
      return;
    const c = rgba(color, alpha);
    const previous = this.pointRanges.at(-1);
    if (previous?.pane === this.pane) previous.count++;
    else this.pointRanges.push({ pane: this.pane, start: this.points.length / 7, count: 1 });
    this.points.push(p[0], p[1], c[0], c[1], c[2], c[3], size);
  }
  private circle(p: Point, r: number, color: string, alpha = 1) {
    let previous: Point = [p[0] + r, p[1]];
    for (let i = 1; i <= 32; i++) {
      const a = (i * Math.PI) / 16,
        next: Point = [p[0] + Math.cos(a) * r, p[1] + Math.sin(a) * r];
      this.line(previous, next, color, alpha);
      previous = next;
    }
  }
  private path(points: Point[], color: string, alpha = 1, dashed = false) {
    let phase = 0;
    for (let i = 1; i < points.length; i++) {
      const a = this.position({ lon: points[i - 1][0], lat: points[i - 1][1] }),
        b = this.position({ lon: points[i][0], lat: points[i][1] });
      if (dashed) phase = this.dashed(a, b, color, 4, 3, phase, alpha);
      else this.line(a, b, color, alpha);
    }
  }
  private label(x: number, y: number, text: string, color = BLUE, size = 12, align?: CanvasTextAlign) {
    if (
      !Number.isFinite(x + y) ||
      x < this.pane.x ||
      x > this.pane.x + this.pane.w ||
      y < this.pane.y ||
      y > this.pane.y + this.pane.h
    )
      return;
    this.text.push({ clip: { ...this.pane }, x, y, text, color, size, align });
  }
  private background() {
    for (const coast of ATLAS.coasts)
      this.path(
        this.pane.view === "theater" && this.pane.w > 1000 && this.pane.h > 650 ? coast.detail : coast.world,
        GREEN,
        0.4,
      );
    for (const lake of ATLAS.lakes)
      this.path(
        this.pane.view === "theater" && this.pane.w > 1000 && this.pane.h > 650 ? lake.detail : lake.world,
        "#4bafd7",
        0.65,
      );
    for (const arc of ATLAS.arcs) {
      const owner = Object.entries(HOME_COUNTRIES).find(([, id]) => arc.owners.includes(id));
      const color = owner ? FORCE_COLORS[owner[0] as FactionId].color : GREEN;
      this.path(
        this.pane.view === "theater" && this.pane.w > 1000 && this.pane.h > 650 ? arc.detail : arc.world,
        color,
        0.95,
      );
    }
    if (this.pane.view === "polar") {
      for (const lat of [0, 30, 60])
        this.path(
          Array.from(
            { length: 73 },
            (_, i) => [i * 5 - 180, lat * (this.activeCamera.hemisphere === "north" ? 1 : -1)] as Point,
          ),
          "#287299",
          0.55,
          true,
        );
      for (let lon = -180; lon < 180; lon += 30)
        this.path(
          [
            [lon, 0],
            [lon, this.activeCamera.hemisphere === "north" ? 90 : -90],
          ],
          "#287299",
          0.55,
          true,
        );
    }
    if (this.pane.view === "theater" && this.pane.theater === "north-america") {
      // Film sectors are a display overlay, not administrative or operational military boundaries.
      for (const p of [
        [
          [-125, 42],
          [-114, 42],
          [-103, 42],
          [-103, 49],
        ],
        [
          [-103, 42],
          [-94, 42],
          [-94, 36],
          [-85, 36],
          [-85, 31],
        ],
        [
          [-114, 42],
          [-114, 49],
        ],
        [
          [-94, 42],
          [-94, 49],
        ],
        [
          [-85, 36],
          [-80, 40],
          [-67, 40],
        ],
        [
          [-80, 40],
          [-80, 45],
        ],
      ] as Point[][])
        this.path(p, BLUE, 0.65, true);
      for (const [n, lon, lat] of [
        [20, -81, 33],
        [21, -77, 42],
        [22, -73, 46],
        [23, -139, 61],
        [24, -98, 45],
        [25, -108, 46],
        [26, -120, 45],
        [27, -108, 34],
      ]) {
        const p = this.position({ lon, lat });
        this.label(p[0], p[1], String(n), BLUE, Math.max(14, this.pane.w / 62));
      }
    }
  }
  private symbol(p: Platform, time: number) {
    const pos = projectPosition(
      platformMotion(p, time).position,
      this.pane.view,
      this.pane.theater,
      this.pane.w,
      this.pane.h,
      this.activeCamera,
    );
    const [x, y] = [pos[0] + this.pane.x, pos[1] + this.pane.y];
    if (
      x < this.pane.x + 5 ||
      x > this.pane.x + this.pane.w - 5 ||
      y < this.pane.y + 40 ||
      y > this.pane.y + this.pane.h - 20
    )
      return;
    const color = FORCE_COLORS[p.faction].color,
      size = this.pane.view === "theater" ? 7 : 4;
    this.symbolAlpha = p.lostAt !== null && time >= p.lostAt ? 0.2 : 1;
    if (p.kind === "command") {
      for (let i = 0; i < 5; i++) {
        const a = ((i * 2) / 5 - 0.5) * Math.PI,
          b = (((i + 2) * 2) / 5 - 0.5) * Math.PI;
        this.line(
          [x + Math.cos(a) * size, y + Math.sin(a) * size],
          [x + Math.cos(b) * size, y + Math.sin(b) * size],
          color,
        );
      }
      if (this.pane.view === "theater") this.label(x - size - 3, y + 4, p.name, color, 12, "right");
    } else if (p.kind === "airbase") {
      this.line([x - 4, y - size], [x - 4, y + size], color);
      this.line([x + 4, y - size], [x + 4, y + size], color);
      this.line([x - 4, y - size], [x + 4, y - size], color);
      this.line([x - 4, y + size], [x + 4, y + size], color);
      for (let j = -1; j <= 1; j++) this.line([x - 2, y + j * 4], [x + 2, y + j * 4], color);
    } else if (p.kind === "silo") {
      for (let i = -1; i <= 2; i++) {
        const xx = x + i * 3;
        this.line([xx, y + size], [xx, y - size], color);
        this.line([xx, y - size], [xx + 1, y - size - 2], color);
        this.line([xx + 1, y - size - 2], [xx + 2, y - size], color);
        this.line([xx + 2, y - size], [xx + 2, y + size], color);
      }
    } else if (p.kind === "sub" || p.kind === "attack-sub") {
      this.line([x - size, y], [x + size, y], color);
      this.line([x - size, y], [x - size + 2, y + 3], color);
      this.line([x - size + 2, y + 3], [x + size - 2, y + 3], color);
      this.line([x + size - 2, y + 3], [x + size, y], color);
      this.line([x - 1, y], [x - 1, y - 3], color);
      this.line([x - 1, y - 3], [x + 2, y - 3], color);
    } else if (["carrier", "escort", "supply"].includes(p.kind)) {
      const n = p.kind === "carrier" ? 1.8 : 1.2;
      const points: Point[] = [
        [x - size * n, y],
        [x - size, y - size * 0.55],
        [x + size, y - size * 0.55],
        [x + size * n, y],
        [x + size, y + size * 0.55],
        [x - size, y + size * 0.55],
        [x - size * n, y],
      ];
      for (let i = 1; i < points.length; i++) this.line(points[i - 1], points[i], color);
      if (p.kind === "carrier") this.line([x - size, y + 2], [x + size, y - 2], color);
      else if (p.kind === "supply") this.line([x, y - size], [x, y + size], color);
    } else {
      const ahead = this.position(platformPosition(p, time + 1));
      const angle = Math.atan2(ahead[1] - y, ahead[0] - x) + Math.PI / 2;
      const silhouette: Point[] = [
        [0, -1.7],
        [0.22, -0.4],
        [1.45, 0.5],
        [1.45, 0.8],
        [0.2, 0.4],
        [0.2, 1],
        [0.65, 1.35],
        [0.65, 1.55],
        [0, 1.2],
        [-0.65, 1.55],
        [-0.65, 1.35],
        [-0.2, 1],
        [-0.2, 0.4],
        [-1.45, 0.8],
        [-1.45, 0.5],
        [-0.22, -0.4],
        [0, -1.7],
      ];
      const vertices = silhouette.map(
        ([a, b]) =>
          [
            x + (a * Math.cos(angle) - b * Math.sin(angle)) * size,
            y + (a * Math.sin(angle) + b * Math.cos(angle)) * size,
          ] as Point,
      );
      for (let i = 1; i < vertices.length; i++) this.line(vertices[i - 1], vertices[i], color);
    }
    this.symbolAlpha = 1;
  }

  private flightPosition(m: Missile, time: number, branch?: GeoPoint): Point {
    const p = projectFlight(
      m.trajectory,
      time,
      this.pane.view,
      this.pane.theater,
      this.pane.w,
      this.pane.h,
      branch,
      this.activeCamera,
    );
    return [p[0] + this.pane.x, p[1] + this.pane.y];
  }
  private route(m: Missile, segments: number, branch?: GeoPoint): Point[] {
    const key = `${this.staticKey}/${this.pane.x}/${this.pane.view}/${this.pane.theater}/${m.trajectory.origin.lon}/${m.trajectory.origin.lat}/${m.trajectory.destination.lon}/${m.trajectory.destination.lat}/${m.trajectory.height}/${m.trajectory.duration}/${segments}/${branch?.lon}/${branch?.lat}`;
    let cached = this.routeCache.get(key);
    if (!cached) {
      const path = m.trajectory;
      const earthKey = `${path.origin.lon}/${path.origin.lat}/${path.destination.lon}/${path.destination.lat}/${path.height}/${path.duration}/${segments}/${branch?.lon}/${branch?.lat}`;
      let earth = this.earthRoutes.get(earthKey);
      if (!earth) {
        earth = Array.from({ length: segments + 1 }, (_, i) => {
          const time = path.start + path.duration * (branch ? 0.76 + (0.24 * i) / segments : i / segments);
          return (branch ? sampleBranch(path, branch, time) : sampleTrajectory(path, time)).position;
        });
        this.earthRoutes.set(earthKey, earth);
      }
      cached = earth.map((point) => {
        const p = projectPosition(
          point,
          this.pane.view,
          this.pane.theater,
          this.pane.w,
          this.pane.h,
          this.activeCamera,
        );
        return [p[0] + this.pane.x, p[1] + this.pane.y];
      });
      if (this.routeCache.size > 30000) this.routeCache.clear();
      this.routeCache.set(key, cached);
    }
    return cached;
  }
  snapshotTrails() {
    return [...this.displayMissiles.values()];
  }
  restoreTrails(world: WorldState, trails: Missile[]) {
    this.displayMissiles = new Map(trails.map((m) => [m.id, m]));
    this.earthRoutes.clear();
    this.displayTurn = world.turn;
    this.displaySeed = world.seed + world.scenario;
    this.routeCache.clear();
  }
  pick(x: number, y: number): City | undefined {
    let best: City | undefined,
      bestDistance = 14;
    for (const pane of this.panes) {
      if (x < pane.x || x > pane.x + pane.w || y < pane.y || y > pane.y + pane.h) continue;
      this.pane = pane;
      for (const city of ATLAS.cities) {
        const p = this.position(city),
          d = Math.hypot(
            pane.view === "world"
              ? x -
                  p[0] -
                  Math.round((x - p[0]) / worldSpan(pane.w, pane.h, this.activeCamera)) *
                    worldSpan(pane.w, pane.h, this.activeCamera)
              : x - p[0],
            y - p[1],
          );
        if (d < bestDistance) {
          bestDistance = d;
          best = city;
        }
      }
    }
    return best;
  }
  drawSide() {
    this.resize();
    this.lines = [];
    this.points = [];
    this.pointRanges = [];
    this.text = [];
    const w = this.width,
      h = this.height;
    this.pane = { x: 0, y: 0, w, h, view: "world", theater: "world" };
    for (const [id, x, bounds, title] of [
      ["2", w * 0.08, [-126, 24, -66, 50], "UNITED STATES"],
      ["365", w * 0.51, [20, 35, 180, 80], "SOVIET UNION"],
    ] as const) {
      const country = COUNTRIES.get(id)!;
      const boxW = w * 0.4,
        boxH = h * 0.39,
        longitudeScale = Math.cos((((bounds[1] + bounds[3]) / 2) * Math.PI) / 180),
        scale = Math.min(boxW / ((bounds[2] - bounds[0]) * longitudeScale), boxH / (bounds[3] - bounds[1]));
      for (const polygon of country.polygons)
        for (const ring of polygon) {
          for (let i = 1; i < ring.length; i++) {
            const a = ring[i - 1],
              b = ring[i];
            if (
              a[0] < bounds[0] ||
              a[0] > bounds[2] ||
              a[1] < bounds[1] ||
              b[0] < bounds[0] ||
              b[0] > bounds[2] ||
              b[1] < bounds[1] ||
              Math.abs(a[0] - b[0]) > 180
            )
              continue;
            this.line(
              [x + (a[0] - bounds[0]) * scale * longitudeScale, h * 0.1 + (bounds[3] - a[1]) * scale],
              [x + (b[0] - bounds[0]) * scale * longitudeScale, h * 0.1 + (bounds[3] - b[1]) * scale],
              BLUE,
            );
          }
        }
      this.label(x + boxW * 0.5, h * 0.53, title, BLUE, Math.max(14, Math.min(23, w / 48)), "center");
    }
    const size = Math.max(13, Math.min(23, w / 48));
    this.label(w * 0.13, h * 0.65, "WHICH SIDE DO YOU WANT?", BLUE, size);
    this.label(w * 0.15, h * 0.73, "1.  UNITED STATES", BLUE, size);
    this.label(w * 0.15, h * 0.79, "2.  SOVIET UNION", BLUE, size);
    this.paint();
  }
  draw(world: WorldState, time = world.time, search?: SearchState | null) {
    this.resize();
    this.lines = [];
    this.points = [];
    this.pointRanges = [];
    this.text = [];
    if (world.turn < this.displayTurn || this.displaySeed !== world.seed + world.scenario) {
      this.displayMissiles.clear();
      this.earthRoutes.clear();
      this.routeCache.clear();
    }
    this.displayTurn = world.turn;
    this.displaySeed = world.seed + world.scenario;
    for (const m of world.missiles) this.displayMissiles.set(m.id, m);
    const resultsWidth = search && this.width > 900 ? Math.min(330, this.width * 0.26) : 0,
      mapWidth = this.width - resultsWidth;
    this.panes =
      this.view === "overview"
        ? this.width > 900
          ? [
              { x: 0, y: 0, w: mapWidth * 0.5, h: this.height, view: "world", theater: "world" },
              {
                x: mapWidth * 0.5,
                y: 0,
                w: mapWidth * 0.5,
                h: this.height * 0.5,
                view: "theater",
                theater: "north-america",
              },
              {
                x: mapWidth * 0.5,
                y: this.height * 0.5,
                w: mapWidth * 0.5,
                h: this.height * 0.5,
                view: "theater",
                theater: "soviet-union",
              },
            ]
          : [
              { x: 0, y: 0, w: mapWidth, h: this.height * 0.48, view: "world", theater: "world" },
              {
                x: 0,
                y: this.height * 0.48,
                w: mapWidth * 0.5,
                h: this.height * 0.52,
                view: "theater",
                theater: "north-america",
              },
              {
                x: mapWidth * 0.5,
                y: this.height * 0.48,
                w: mapWidth * 0.5,
                h: this.height * 0.52,
                view: "theater",
                theater: "soviet-union",
              },
            ]
        : [{ x: 0, y: 0, w: mapWidth, h: this.height, view: this.view, theater: this.theater }];
    const key = JSON.stringify([this.panes, this.activeCamera]);
    if (key === this.staticKey) {
      this.lines = this.staticLines.slice();
      this.text = this.staticText.slice();
    } else {
      this.staticKey = key;
      this.routeCache.clear();
      for (const pane of this.panes) {
        this.pane = pane;
        this.background();
        this.label(
          pane.x + 18,
          pane.y + 25,
          pane.view === "world"
            ? "GLOBAL THERMONUCLEAR WAR"
            : pane.view === "polar"
              ? "POLAR EARLY WARNING"
              : pane.theater.replaceAll("-", " ").toUpperCase(),
          BLUE,
          Math.min(18, pane.w / 28),
        );
        if (pane.view === "world") {
          const entries = Object.entries(FORCE_COLORS).slice(0, pane.w < 900 ? 2 : 11);
          let x = pane.x + 18;
          for (const [f, entry] of entries) {
            const title = f.toUpperCase();
            this.label(x, pane.y + 44, title, entry.color, 9);
            x += title.length * 5.5 + 15;
          }
        }
        if (this.view === "overview") {
          this.line([pane.x + 2, pane.y + 2], [pane.x + pane.w - 2, pane.y + 2], "#8ab7de");
          this.line([pane.x + pane.w - 2, pane.y + 2], [pane.x + pane.w - 2, pane.y + pane.h - 2], "#8ab7de");
        }
      }
      this.staticLines = this.lines.slice();
      this.staticText = this.text.slice();
    }
    const tracks = [...this.displayMissiles.values()].filter((m) => time >= m.trajectory.start);
    const bundles = trackGroups(
      this.displayMissiles.values(),
      time,
      configuredBundling(world),
      this.view === "overview" ? 3 : 1,
    );
    const foreground: Batch = { lines: this.lines, points: [], ranges: [] };
    this.lines = [];
    this.points = [];
    this.pointRanges = [];
    const historyTracks: Batch = { lines: [], points: [], ranges: [] };
    const historyImpacts: Batch = { lines: [], points: [], ranges: [] };
    const fresh: Batch = { lines: [], points: [], ranges: [] };
    this.trackLayer = historyTracks;
    this.liveLayer = fresh;
    const batch = (layer: Batch) => {
      this.lines = layer.lines;
      this.points = layer.points;
      this.pointRanges = layer.ranges;
    };
    for (const pane of this.panes) {
      this.pane = pane;
      batch(foreground);
      for (const city of ATLAS.cities) {
        const p = this.position(city);
        if (p[1] < pane.y + 40 || p[1] > pane.y + pane.h - 25) continue;
        if ((pane.view === "theater" && city.rank <= 6) || city.rank <= 3)
          this.point(p, "#d5c88b", pane.view === "theater" ? 3.5 : 2.1, 0.8);
        if (city.id === this.selected) {
          this.circle(p, 9, "#d1eeff");
          this.label(p[0] + 12, p[1] - 8, city.name.toUpperCase(), "#d1eeff", 12);
        } else if (
          pane.view === "theater" &&
          city.rank <= (tracks.length > 500 ? 0 : 2) &&
          p[0] > pane.x + 6 &&
          p[0] < pane.x + pane.w - 100
        )
          this.label(p[0] + 5, p[1] - 5, city.name.toUpperCase(), BLUE, 10);
      }
      for (const platform of world.platforms) this.symbol(platform, time);
      batch(historyTracks);
      this.drawingTracks = true;
      for (const bundle of bundles) {
        const m = bundle.missile;
        const trackOpacity = phosphorLevel(Math.max(0, time - m.arrives), "track");
        if (time < m.trajectory.start) continue;
        const fraction = clamp((time - m.trajectory.start) / m.trajectory.duration),
          segments = pane.w < 1100 || pane.h < 650 ? 32 : 64,
          path = this.route(m, segments),
          end = Math.floor(Math.min(0.76, fraction) * segments);
        let dashPhase = 0;
        const on = 8,
          off = 4;
        for (let j = 1; j <= end; j++)
          dashPhase = this.dashed(
            path[j - 1],
            path[j],
            markerColor(m.faction),
            on,
            off,
            dashPhase,
            trackOpacity,
          );
        const head = this.flightPosition(
          m,
          Math.min(time, m.trajectory.start + m.trajectory.duration * 0.76),
        );
        this.dashed(path[end], head, markerColor(m.faction), on, off, dashPhase, trackOpacity);
        if (fraction <= 0.76 && time < m.arrives) {
          batch(fresh);
          this.point(head, FORCE_COLORS[m.faction].color, this.effects ? 4 : 2.5);
          batch(historyTracks);
          if (bundle.count > 1 && pane.w > 900)
            this.label(head[0] + 5, head[1] - 4, `×${bundle.count}`, BLUE, 8);
        }
        if (fraction > 0.76)
          for (const branch of m.heads) {
            const branchSegments = pane.h < 650 ? 8 : 12;
            const branchPath = this.route(m, branchSegments, branch.destination);
            const branchEnd = Math.floor(clamp((fraction - 0.76) / 0.24) * branchSegments);
            let branchDash = 0;
            for (let i = 1; i <= branchEnd; i++) {
              branchDash = this.dashed(
                branchPath[i - 1],
                branchPath[i],
                markerColor(m.faction),
                on,
                off,
                branchDash,
                trackOpacity,
              );
            }
            const last = this.flightPosition(m, Math.min(time, m.arrives), branch.destination);
            this.dashed(
              branchPath[branchEnd],
              last,
              markerColor(m.faction),
              on,
              off,
              branchDash,
              trackOpacity,
            );
            if (time < m.arrives) {
              batch(fresh);
              this.point(last, FORCE_COLORS[m.faction].color, this.effects ? 3.5 : 2.5);
              batch(historyTracks);
            }
          }
      }
      this.drawingTracks = false;
      // The marker denotes the actual area event, with a minimum screen footprint for legibility.
      for (const impact of world.impacts) {
        if (impact.time > time) continue;
        const p = this.position(impact),
          edge = this.position({
            lon: impact.lon + impact.radius / (111 * Math.max(0.2, Math.cos((impact.lat * Math.PI) / 180))),
            lat: impact.lat,
          }),
          north = this.position({ lon: impact.lon, lat: Math.min(89, impact.lat + impact.radius / 111) }),
          age = time - impact.time,
          phase = impactExpansion(age, impact.radius),
          r =
            Math.max(
              pane.view === "world" ? 2 : 3,
              Math.min(
                42,
                Math.sqrt(
                  Math.abs(
                    (pane.view === "world"
                      ? edge[0] -
                        p[0] -
                        Math.round((edge[0] - p[0]) / worldSpan(pane.w, pane.h, this.activeCamera)) *
                          worldSpan(pane.w, pane.h, this.activeCamera)
                      : edge[0] - p[0]) *
                      (north[1] - p[1]),
                  ),
                ),
              ),
            ) * phase;
        // Film phosphor is a flat, opaque disk. Its radius is the impact entity's own area, never map fill.
        batch(phosphorLevel(age, "impact") > HISTORY_IMPACT_LIMIT ? fresh : historyImpacts);
        this.point(p, markerColor(impact.faction), Math.max(1, r * 2), phosphorLevel(age, "impact"));
      }
      if (world.finished && time >= world.time)
        this.label(
          pane.x + pane.w * 0.5,
          pane.y + pane.h * 0.91,
          `WINNER:  ${world.result?.winner?.toUpperCase() || "NONE"}`,
          "#b9d9f3",
          Math.min(30, pane.w / 18),
          "center",
        );
      if (bundles.length < tracks.length)
        this.label(
          pane.x + 18,
          pane.y + pane.h - 16,
          `${tracks.length} CARRIERS / ${bundles.length} TRACK BUNDLES`,
          BLUE,
          10,
        );
    }
    if (search && resultsWidth) {
      this.pane = { x: 0, y: 0, w: this.width, h: this.height, view: "world", theater: "world" };
      const x = mapWidth + 12;
      this.label(x, 30, "STRATEGY                 WINNER", "#b9d9f3", 12);
      search.results.slice(-12).forEach((r, i) => {
        this.label(x, 62 + i * 25, r.title.slice(0, 23), BLUE, 11);
        this.label(this.width - 12, 62 + i * 25, r.result.winner?.toUpperCase() || "NONE", BLUE, 11, "right");
      });
      this.label(x, this.height - 70, `${search.evaluations}/${search.target} EVALUATIONS`, BLUE, 11);
      this.label(x, this.height - 48, `${search.actualRuns} GAMES COMPUTED`, BLUE, 11);
      if (search.finished) this.label(x, this.height - 25, "SEARCH COMPLETE / :REPORT", BLUE, 11);
    }
    this.layers = [historyTracks, historyImpacts, fresh, foreground];
    this.paint();
    this.layers = [];
  }
  private paint() {
    const gl = this.gl,
      dpr = Math.min(devicePixelRatio || 1, 2);
    const batches = this.layers.length
      ? this.layers
      : [{ lines: this.lines, points: this.points, ranges: this.pointRanges }];
    if (gl && this.program) {
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform2f(gl.getUniformLocation(this.program, "uResolution"), this.width, this.height);
      gl.uniform1f(gl.getUniformLocation(this.program, "uDpr"), dpr);
      for (let n = 0; n < batches.length; n++) {
        const layer = batches[n],
          history = this.layers.length > 0 && n < 2;
        // Maximum-ink union on a black plate: overlaps cannot exceed the layer's ink ceiling.
        // The foreground geography is composited afterwards, identically on both backends.
        gl.blendEquation(history ? gl.MAX : gl.FUNC_ADD);
        gl.uniform1i(gl.getUniformLocation(this.program, "uHistory"), history ? 1 : 0);
        for (const [points, vertices] of [
          [false, layer.lines],
          [true, layer.points],
        ] as const) {
          gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
          gl.uniform1i(gl.getUniformLocation(this.program, "uPoints"), points ? 1 : 0);
          if (!points) gl.drawArrays(gl.LINES, 0, vertices.length / 7);
          else {
            gl.enable(gl.SCISSOR_TEST);
            for (const range of layer.ranges) {
              const p = range.pane;
              gl.scissor(
                Math.round((p.x + 3) * dpr),
                Math.round((this.height - p.y - p.h + 3) * dpr),
                Math.max(0, Math.round((p.w - 6) * dpr)),
                Math.max(0, Math.round((p.h - 6) * dpr)),
              );
              gl.drawArrays(gl.POINTS, range.start, range.count);
            }
            gl.disable(gl.SCISSOR_TEST);
          }
        }
      }
      gl.blendEquation(gl.FUNC_ADD);
    } else if (this.ctx) {
      const c = this.ctx;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.globalCompositeOperation = "source-over";
      c.fillStyle = "#000000";
      c.fillRect(0, 0, this.width, this.height);
      for (let n = 0; n < batches.length; n++) {
        const layer = batches[n],
          history = this.layers.length > 0 && n < 2;
        c.globalCompositeOperation = history ? "lighten" : "source-over";
        const ink = (a: number[], i: number) => {
          const alpha = history ? a[i + 5] : 1;
          return `rgba(${Math.round(a[i + 2] * 255 * alpha)},${Math.round(a[i + 3] * 255 * alpha)},${Math.round(a[i + 4] * 255 * alpha)},${history ? 1 : a[i + 5]})`;
        };
        let previous = "";
        c.lineWidth = 1.3;
        c.beginPath();
        for (let i = 0; i < layer.lines.length; i += 14) {
          const a = layer.lines,
            col = ink(a, i);
          if (col !== previous) {
            c.stroke();
            c.beginPath();
            c.strokeStyle = col;
            previous = col;
          }
          c.moveTo(a[i], a[i + 1]);
          c.lineTo(a[i + 7], a[i + 8]);
        }
        c.stroke();
        for (const range of layer.ranges) {
          c.save();
          c.beginPath();
          c.rect(
            range.pane.x + 3,
            range.pane.y + 3,
            Math.max(0, range.pane.w - 6),
            Math.max(0, range.pane.h - 6),
          );
          c.clip();
          for (let i = range.start * 7; i < (range.start + range.count) * 7; i += 7) {
            const p = layer.points;
            c.fillStyle = ink(p, i);
            c.beginPath();
            c.arc(p[i], p[i + 1], p[i + 6] / 2, 0, Math.PI * 2);
            c.fill();
          }
          c.restore();
        }
      }
      c.globalCompositeOperation = "source-over";
    }
    const c = this.overlay;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, this.width, this.height);
    if (this.view === "overview") {
      c.strokeStyle = "#8ab7de";
      c.lineWidth = 1.5;
      for (const p of this.panes) c.strokeRect(p.x + 3, p.y + 3, p.w - 6, p.h - 6);
    }
    for (const l of this.text) {
      c.save();
      c.beginPath();
      c.rect(l.clip.x, l.clip.y, l.clip.w, l.clip.h);
      c.clip();
      if (l.text.startsWith("WINNER:")) {
        c.fillStyle = "black";
        c.fillRect(l.clip.x + 8, l.y - l.size - 4, l.clip.w - 16, l.size + 13);
      }
      c.fillStyle = l.color;
      c.font = `${l.size}px "Courier New", monospace`;
      c.textAlign = l.align || "left";
      c.fillText(l.text, l.x, l.y);
      c.restore();
    }
  }

  destroy() {
    const gl = this.gl;
    if (gl) {
      gl.deleteBuffer(this.buffer);
      gl.deleteVertexArray(this.vao);
      gl.deleteProgram(this.program);
    }
    this.routeCache.clear();
    this.earthRoutes.clear();
    this.canvas.remove();
    this.labels.remove();
  }
}
