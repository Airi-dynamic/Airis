import { antennaPose } from "../antenna";
import atlas from "../../../config/public/atlas.json";
import coastlines from "../../src/client/wargames/coastlines.json";
import { basemap, GroundMap, signalLevel, spectrum } from "./charts";
import { Axis, angle, clock } from "./drive";
import { overhead, peers, sites, sky, type Route, type Satellite, type Sky } from "./orbits";

const { coasts, lakes }: { coasts: { world: number[][] }[]; lakes: { world: number[][] }[] } = atlas;
const detail = basemap(
  coasts.length ? coasts.map((line) => line.world) : coastlines,
  lakes.map((line) => line.world),
);

export type Trace = "array" | "spectrum" | "orbits" | "links";
type StationPhase = "INIT" | "CAL" | "SCAN" | "ALIGN" | "LOCK" | "NO LOCK" | "HOLD";
type Station = { axis: Axis; phase: StationPhase; target?: Satellite };
export type PeerProbe = {
  peer: number;
  reached: number;
  state: "WAIT" | "PROBE" | "ACK" | "NO ROUTE" | "STOP";
  route: Route | null;
};
export type Reception = {
  stations: Station[];
  probes: PeerProbe[];
  start: number;
  abort: AbortController;
  done: boolean;
  frame?: Sky;
  log?: HTMLElement;
};
type Readout = { source: number; axes: readonly Axis[]; reception?: Reception };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
function write(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}
function tile(axis: Axis) {
  const body = el("li", "sat-station");
  const art = el("pre", "sat-dish");
  art.setAttribute("aria-hidden", "true");
  const state = el("pre", "sat-state");
  const encoders = el("pre", "sat-reading");
  body.append(el("strong", "", axis.name + "  " + sites[axis.id - 1].code), art, state, encoders);
  return { body, art, axis, state, encoders };
}
function section(title: string) {
  const body = el("section", "sat-section");
  const heading = el("div", "sat-caption", title);
  const reading = el("pre", "sat-reading");
  body.append(heading, reading);
  return { body, heading, reading };
}

export class Instrument extends HTMLElement {
  target!: Axis | Trace;
  peer?: number;
  read!: () => Readout;
  private single = section("Positioner");
  private dish = el("pre", "sat-dish");
  private array = section("Positioners");
  private tiles: ReturnType<typeof tile>[] = [];
  private map = section("Ground track");
  private chart?: GroundMap;
  private legend = el("div", "sat-legend");
  private lineKey = el("div", "sat-key");
  private receiver = section("Receive spectrum");
  private bands = el("pre", "sat-bands sat-dots");
  private links = section("Peer probes");
  private peerRows = peers.map(() => el("div", "sat-peer"));
  private orbitFrame?: Sky;
  private orbitKey = "";
  private route?: Route;
  private reached = -1;
  private probeKey = "";
  private timer = 0;
  private paused = false;
  private visible = true;
  private motion = matchMedia("(prefers-reduced-motion: reduce)");
  private intersection = new IntersectionObserver(([entry]) => {
    this.visible = entry.isIntersecting;
    this.refresh();
  });
  connectedCallback() {
    const target = this.target;
    this.setAttribute("role", "figure");
    this.setAttribute("aria-live", "off");
    this.setAttribute(
      "aria-label",
      target instanceof Axis ? target.name + " positioner" : "SATCOM " + target,
    );
    if (target === "array" || target === "orbits" || target === "links") {
      this.chart = new GroundMap(detail);
      this.map.body.append(this.chart.node, this.legend, this.lineKey);
    }
    if (target === "spectrum" || target === "array") {
      const scope = el("div", "sat-scope");
      const scale = el("div", "sat-level");
      scale.append(...["0", "−40", "−80"].map((v) => el("span", "", v)));
      const graticule = el("div", "sat-graticule");
      graticule.append(this.bands);
      const offsets = el("div", "sat-offsets");
      offsets.append(...["−8", "0", "+8 MHz"].map((v) => el("span", "", v)));
      scope.append(scale, graticule, offsets);
      this.receiver.body.append(scope);
    }
    this.links.body.append(...this.peerRows);
    if (target instanceof Axis) {
      this.single.body.classList.add("sat-positioner");
      this.dish.setAttribute("aria-hidden", "true");
      this.single.body.insertBefore(this.dish, this.single.reading);
      this.append(this.single.body);
    } else if (target === "array") {
      this.dataset.array = "";
      const list = el("ul", "sat-array");
      this.tiles = this.read().axes.map(tile);
      list.append(...this.tiles.map((v) => v.body));
      this.array.body.append(list);
      const traces = el("div", "sat-traces");
      const side = el("div", "sat-side");
      side.append(this.links.body, this.receiver.body);
      traces.append(this.map.body, side);
      this.append(this.array.body, traces);
    } else if (target === "links") this.append(this.map.body, this.links.body);
    else this.append(target === "orbits" ? this.map.body : this.receiver.body);
    this.intersection.observe(this);
    document.addEventListener("visibilitychange", this.refresh);
    this.refresh();
  }
  disconnectedCallback() {
    this.freeze();
  }
  freeze() {
    if (this.paused) return;
    this.refresh();
    this.paused = true;
    clearTimeout(this.timer);
    this.intersection.disconnect();
    document.removeEventListener("visibilitychange", this.refresh);
  }
  private showArray(rx: Reception | undefined, now: number) {
    const locked = rx?.stations.filter((s) => s.phase === "LOCK").length ?? 0;
    write(this.array.heading, "Positioners    " + locked + "/" + this.tiles.length + " locked");
    for (const t of this.tiles) {
      const station = rx?.stations.find((s) => s.axis === t.axis);
      const pos = t.axis.read(now);
      const phase = station?.phase ?? pos.mode;
      t.body.dataset.phase = phase;
      write(t.art, antennaPose(pos.az, pos.el));
      write(t.state, phase.padEnd(6) + (station?.target?.sat.satnum ?? ""));
      write(t.encoders, "AZ " + angle(pos.az) + "\nEL " + angle(pos.el));
    }
  }
  private showSpectrum(rx: Reception | undefined, source: number, seconds: number) {
    const phase = rx?.stations.find((s) => s.axis.id === source + 1)?.phase;
    const lock = phase === "LOCK" ? 1 : phase === "ALIGN" ? 0.64 : 0;
    write(this.receiver.heading, sites[source].code + " receive spectrum");
    write(this.receiver.reading, "11325 MHz   " + signalLevel(seconds, lock).toFixed(1) + " dBFS");
    write(this.bands, spectrum(seconds, lock));
  }
  private showOrbits(rx: Reception | undefined, source: number) {
    const frame = this.target === "orbits" ? sky() : (rx?.frame ?? sky());
    const station = rx?.stations.find((s) => s.axis.id === source + 1);
    const target = station?.target
      ? frame.stars.find((s) => s.sat.satnum === station.target?.sat.satnum)
      : !station
        ? overhead(frame, source)
        : undefined;
    const key = source + "/" + (target?.sat.satnum ?? "");
    if (frame === this.orbitFrame && key === this.orbitKey) return;
    this.orbitFrame = frame;
    this.orbitKey = key;
    this.route = undefined;
    this.chart!.orbits(frame, source, target);
    write(this.lineKey, target ? "── past    ┄┄ predicted" : "");
    write(this.map.heading, sites[source].code + " ground track");
    write(
      this.map.reading,
      new Date(frame.time).toISOString().slice(11, 19) + " UTC   " + frame.stars.length + " SV",
    );
    write(
      this.legend,
      target
        ? target.name + "   NORAD " + target.sat.satnum + "   −45 / +45 min"
        : sites[source].code + "   Searching catalog",
    );
  }
  private showRoutes(rx: Reception | undefined, focus: PeerProbe | undefined) {
    if (this.peer === undefined && rx?.frame) {
      const active = rx.probes.flatMap((p) => (p.route ? [{ route: p.route, reached: p.reached }] : []));
      const key = [rx.frame.time, ...rx.probes.map((p) => p.state + p.reached)].join("/");
      if (this.probeKey === key) return;
      this.probeKey = key;
      this.orbitFrame = undefined;
      this.chart!.paths(active, undefined, undefined, peers);
      write(this.map.heading, "Ground network / relay paths");
      write(
        this.map.reading,
        rx.probes.filter((p) => p.state === "ACK").length +
          "/" +
          peers.length +
          " peers   " +
          new Date(rx.frame.time).toISOString().slice(11, 19) +
          " UTC",
      );
      write(this.lineKey, "── confirmed    ┄┄ pending    ◇ relay");
      write(this.legend, "");
      return;
    }
    const route = focus?.route;
    this.orbitFrame = undefined;
    const dst = this.peer ?? focus?.peer;
    write(
      this.map.heading,
      route ? sites[route.source].code + " -> " + peers[route.peer].code + "   relay path" : "Relay path",
    );
    if (!route || !focus) {
      this.route = undefined;
      this.chart!.node.hidden = true;
      write(
        this.map.reading,
        (dst === undefined ? "" : peers[dst].code + "   ") +
          (focus?.state === "NO ROUTE"
            ? "Destination unreachable"
            : rx?.abort.signal.aborted
              ? "Probe stopped"
              : "Awaiting route"),
      );
      write(this.legend, "");
      write(this.lineKey, "");
      return;
    }
    if (route === this.route && focus.reached === this.reached) return;
    this.route = route;
    this.reached = focus.reached;
    this.chart!.paths([{ route, reached: focus.reached }]);
    write(this.lineKey, "── confirmed    ┄┄ pending    ◇ relay");
    const total = route.via.length + 1;
    write(
      this.map.reading,
      "Hop " +
        focus.reached +
        "/" +
        total +
        "   " +
        route.km.toFixed(0) +
        " km   " +
        new Date(rx!.frame!.time).toISOString().slice(11, 19) +
        " UTC",
    );
    const last =
      focus.reached === total
        ? peers[route.peer].name
        : focus.reached
          ? "NORAD " + route.via[focus.reached - 1].sat.satnum
          : sites[route.source].name;
    write(this.legend, (focus.reached ? "Last reply  " : "Uplink  ") + last);
  }
  private showPeers(rx: Reception | undefined, focus?: PeerProbe) {
    write(this.links.reading, "  DST  SRC  HOPS     RESULT");
    for (const [i, row] of this.peerRows.entries()) {
      const probe = rx?.probes[i],
        path = probe?.route;
      const state = probe?.state ?? "WAIT";
      row.dataset.state = state;
      const selected = (this.peer ?? focus?.peer) === i;
      const hops = probe && path ? probe.reached + "/" + (path.via.length + 1) : "-";
      const result = path && state === "ACK" ? path.rtt.toFixed(1) + " ms" : state;
      write(
        row,
        (selected ? "> " : "  ") +
          peers[i].code +
          "  " +
          (path ? sites[path.source].code : "---") +
          "  " +
          hops.padEnd(7) +
          "  " +
          result,
      );
    }
  }
  refresh = () => {
    clearTimeout(this.timer);
    if (this.paused || !this.isConnected || !this.visible || document.hidden) return;
    const { reception: rx, source } = this.read();
    const now = clock();
    let interval = 0;
    if (this.target instanceof Axis) {
      const pos = this.target.read(now);
      write(this.single.heading, this.target.name + "   " + sites[this.target.id - 1].code);
      write(this.dish, antennaPose(pos.az, pos.el));
      write(
        this.single.reading,
        [
          "DRIVE   " + pos.mode,
          "AZ      " + angle(pos.az),
          "EL      " + angle(pos.el),
          "RATE    " + pos.rate.toFixed(1) + "°/s",
          ...(pos.target === null ? [] : ["TARGET  " + angle(pos.target)]),
        ].join("\n"),
      );
      if (pos.mode !== "HOLD" || (rx && !rx.done && !rx.abort.signal.aborted)) interval = 80;
    } else {
      const focus = this.peer === undefined ? rx?.probes.find((probe) => probe.route) : rx?.probes[this.peer];
      if (this.target === "array") this.showArray(rx, now);
      if (this.target === "array" || this.target === "spectrum")
        this.showSpectrum(rx, source, rx ? now - rx.start : 0);
      if (this.target === "links" || this.target === "array") this.showPeers(rx, focus);
      if (this.target === "links" || (this.target === "array" && rx?.frame)) this.showRoutes(rx, focus);
      else if (this.target === "orbits" || this.target === "array") this.showOrbits(rx, source);
      if (rx && !rx.done && !rx.abort.signal.aborted) interval = 110;
      else if (this.target === "orbits" || (this.target === "array" && !rx)) interval = 2000;
    }
    if (interval)
      this.timer = window.setTimeout(this.refresh, this.motion.matches ? Math.max(500, interval) : interval);
  };
}

customElements.define("airi-satcom-trace", Instrument);
