import type { PortalProgram } from "../../src/client/portal/portal-command-registry";
import { Instrument, type Trace, type Reception, type PeerProbe } from "./instrument";
import { Axis, axes, angle, clock } from "./drive";
import { satcomUsage } from "./command";

import { sites, peers, refreshCatalog, sky, overhead, pointing, routes, type Satellite } from "./orbits";

const utc = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
type Append = (node: HTMLElement) => void;
const traceNames: Trace[] = ["array", "spectrum", "orbits", "links"];
const ids = axes.map((a) => String(a.id));
const verbs = {
  connect: "Replay acquisition in this terminal",
  check: "Check the array and probe routes",
  devices: "List rotators and encoder readings",
  draw: "Display a rotator or receiver plot",
  rotate: "Slew by a relative angle in degrees",
  ping: "Probe peers from the selected dish",
  status: "Read the selected device",
  stop: "Halt the selected drive",
  help: "List commands",
  exit: "Close the control bus",
};
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function degrees(value?: string) {
  if (!value || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)) return;
  const n = Number(value);
  if (Number.isFinite(n)) return n;
}
let receiver: Receiver | undefined;
class Receiver implements PortalProgram {
  name = "satcom";
  verbs = verbs;
  private selected = axes[0];
  private view?: Instrument;
  private listening?: Reception;
  constructor(
    private append: Append,
    private connect: () => void,
  ) {
    document.addEventListener("terminal-interrupt", () => this.interrupt());
  }
  arguments(verb: string) {
    return verb === "draw" ? [...ids, ...traceNames] : [];
  }
  private line(text: string, style = "term-dim") {
    this.append(el("div", "term-line " + style, text));
  }

  open() {
    this.line("Opened /dev/satbus0");
    this.line("azel: 6 rotators attached", "term-ok");
    this.line("Type 'help' for commands.");
    return this;
  }
  private inventory() {
    this.line("DEVICE  SITE  LOCATION     AZIMUTH  ELEVATION  STATE", "term-strong");
    for (const axis of axes) {
      const r = axis.read(),
        site = sites[axis.id - 1];
      this.line(
        axis.name.padEnd(8) +
          site.code.padEnd(6) +
          site.name.padEnd(13) +
          angle(r.az).padEnd(9) +
          angle(r.el).padEnd(11) +
          r.mode,
        axis === this.selected ? "ansi-cyan" : "term-dim",
      );
    }
  }
  private draw(kind: Axis | Trace, peer?: number) {
    this.view?.freeze();
    const view = new Instrument();
    view.target = kind;
    view.peer = peer;
    const source = this.selected.id - 1;
    const reception = this.listening;
    view.read = () => ({ source, reception, axes });
    this.view = view;
    this.append(view);
  }
  private showAxis(axis: Axis) {
    this.selected = axis;
    if (!this.view?.isConnected || this.view.target !== axis) this.draw(axis);
  }
  private endReception(axis?: Axis) {
    const rx = this.listening;
    if (!rx || rx.abort.signal.aborted || (axis && !rx.stations.some((station) => station.axis === axis)))
      return;
    rx.abort.abort();
    for (const probe of rx.probes) {
      if (probe.state === "PROBE" || probe.state === "WAIT") probe.state = "STOP";
    }
    for (const station of rx.stations) {
      station.phase = "HOLD";
      station.axis.hold();
    }
    this.view?.refresh();
  }
  private rotate(degrees: number) {
    const axis = this.selected;
    this.endReception(axis);
    this.showAxis(axis);
    const from = axis.read().az;
    const duration = axis.rotate(degrees, () => {
      this.line(axis.name + ": position reached at " + angle(axis.read().az), "term-ok");
      this.view?.refresh();
    });
    this.line(
      axis.name +
        ": slew to " +
        angle(from + degrees) +
        " from " +
        angle(from) +
        " (ETA " +
        duration.toFixed(1) +
        " s)",
      "ansi-cyan",
    );
    this.view?.refresh();
  }
  private ping(all: boolean) {
    this.endReception();
    const rx: Reception = {
      stations: (all ? axes : [this.selected]).map((axis) => ({
        axis,
        phase: "INIT",
      })),
      probes: peers.map((_, peer) => ({ peer, reached: 0, state: "WAIT", route: null })),
      start: clock(),
      abort: new AbortController(),
      done: false,
    };
    this.listening = rx;
    if (all) {
      this.line("satbus0: probing antenna controllers");
      this.draw("array");
      const log = el("div", "sat-probe-log");
      this.append(log);
      rx.log = log;
    }
    void this.acquire(rx).catch((error) => {
      if (rx.abort.signal.aborted) return;
      this.report(rx, "satcom: " + String(error), "term-error");
      this.endReception();
    });
  }
  private report(rx: Reception, text: string, style = "term-dim") {
    if (rx.log) rx.log.append(el("div", "term-line " + style, text));
    else this.line(text, style);
  }
  private async acquire(rx: Reception) {
    const signal = rx.abort.signal;
    const catalogReady = refreshCatalog();
    if (!rx.log) {
      this.line("satbus0: probing antenna controllers");
      this.draw(this.selected);
    }
    await delay(300, signal);
    const home = clock();
    // All controllers start homing from the same clock. Each proceeds to acquisition
    // when its own encoder reaches the index, without waiting for the other drives.
    await Promise.all(
      rx.stations.map(async (station) => {
        const { axis } = station;
        this.report(rx, axis.name + ": attached at " + sites[axis.id - 1].name);
        const position = axis.read(home);
        station.phase = "CAL";
        const homing = axis.point(Math.round(position.az / 30) * 30, position.el, home);
        await delay(homing * 1000, signal);
        station.phase = "SCAN";
        axis.scan();
        await catalogReady;
        signal.throwIfAborted();
        const target = overhead(sky(), axis.id - 1);
        if (!target) {
          axis.hold();
          station.phase = "NO LOCK";
          this.report(rx, axis.name + ": no satellite above the elevation mask", "term-warn");
          return;
        }
        station.target = target;
        station.phase = "ALIGN";
        const { az, el } = pointing(axis.id - 1, target);
        const slew = axis.point(az, el, clock());
        await delay(slew * 1000, signal);
        signal.throwIfAborted();
        axis.hold();
        station.phase = "LOCK";
        this.report(rx, axis.name + ": carrier lock on " + target.name, "term-ok");
      }),
    );
    rx.frame = sky();
    const uplinks = new Map<number, Satellite>();
    for (const station of rx.stations) {
      const target = station.target;
      const star = target && rx.frame.stars.find((item) => item.sat.satnum === target.sat.satnum);
      if (star) {
        station.target = star;
        uplinks.set(station.axis.id - 1, star);
      }
    }
    this.report(rx, "catalog: " + rx.frame.stars.length + " objects from " + rx.frame.origin);
    this.report(rx, "catalog epoch  " + utc(rx.frame.epoch));
    const candidates = routes(rx.frame, uplinks);
    await Promise.all(rx.probes.map((probe, index) => this.probe(rx, probe, candidates[index])));
    rx.done = true;
    const received = rx.probes.filter((probe) => probe.state === "ACK").length;
    this.report(
      rx,
      peers.length +
        " probes transmitted, " +
        received +
        " received, " +
        Math.round(100 * (1 - received / peers.length)) +
        "% packet loss",
    );
    this.view?.refresh();
  }
  private async probe(rx: Reception, probe: PeerProbe, route: PeerProbe["route"]) {
    const { signal } = rx.abort;
    const peer = peers[probe.peer];
    if (!route) {
      probe.state = "NO ROUTE";
      this.report(rx, peer.code + ": destination unreachable", "term-warn");
      return;
    }
    probe.state = "PROBE";
    probe.route = route;
    const hops = route.via.length + 1;
    const prefix = peer.code + "  ";
    this.report(
      rx,
      "traceroute to " +
        peer.name +
        " (" +
        peer.code +
        ") from " +
        sites[route.source].code +
        ", " +
        hops +
        " hops",
      "ansi-cyan",
    );
    for (const [i, star] of route.via.entries()) {
      await delay(180, signal);
      probe.reached = i + 1;
      this.report(
        rx,
        prefix + String(i + 1).padStart(2) + "  " + star.name.padEnd(24) + "  NORAD " + star.sat.satnum,
      );
    }
    await delay(230, signal);
    probe.reached = hops;
    probe.state = "ACK";
    this.report(rx, prefix + String(hops).padStart(2) + "  " + peer.name);
    this.report(
      rx,
      "64 bytes from " + peer.code + ": seq=" + (probe.peer + 1) + " time=" + route.rtt.toFixed(1) + " ms",
      "term-ok",
    );
  }
  private interrupt() {
    const moving = axes.filter((a) => a.read().mode !== "HOLD");
    this.endReception();
    for (const axis of moving) {
      axis.hold();
      this.line(axis.name + ": stopped at " + angle(axis.read().az));
    }
    this.view?.refresh();
  }
  private stop() {
    this.endReception(this.selected);
    this.selected.hold();
    this.line(this.selected.name + ": stopped at " + angle(this.selected.read().az));
    this.view?.refresh();
  }
  private err(value: string) {
    this.line(value, "term-error");
  }
  execute(args: string[]) {
    const [verb, arg, ...extra] = args;
    if (verb === "draw" && (arg === "links" || arg === "array") && extra.length === 1) {
      const peer = peers.findIndex((p) => p.code === extra[0].toUpperCase());
      if (peer < 0) this.err("unknown peer; expected " + peers.map((p) => p.code).join(" | "));
      else this.draw(arg, peer);
      return true;
    }
    if (extra.length) {
      this.err("satcom: too many arguments");
      return true;
    }
    if (verb === "draw") {
      const axis = axes.find((a) => String(a.id) === arg);
      if (axis) {
        this.selected = axis;
        this.draw(axis);
      } else if (traceNames.includes(arg as Trace)) this.draw(arg as Trace);
      else this.err("usage: draw 1..6 | spectrum | orbits | array [DST] | links [DST]");
    } else if (verb === "rotate") {
      const delta = degrees(arg);
      if (delta === undefined) this.err("usage: rotate <signed degrees>");
      else this.rotate(delta);
    } else if (arg !== undefined) this.err("usage: " + verb);
    else
      switch (verb) {
        case "connect":
          this.interrupt();
          this.connect();
          break;
        case "devices":
          this.inventory();
          break;
        case "check":
          this.ping(true);
          break;
        case "ping":
          this.ping(false);
          break;
        case "stop":
          this.stop();
          break;
        case "status": {
          const r = this.selected.read();
          this.line(
            this.selected.name +
              "  " +
              r.mode +
              "   AZ " +
              angle(r.az) +
              "   EL " +
              angle(r.el) +
              "   RATE " +
              r.rate.toFixed(1) +
              "°/s" +
              (r.target === null ? "" : "   TARGET " + angle(r.target)),
            "ansi-cyan",
          );
          break;
        }
        case "exit":
          this.interrupt();
          this.view?.freeze();
          this.view = undefined;
          this.line("satbus0  closed");
          return false;
        case "help":
          for (const [key, description] of Object.entries(verbs))
            this.line(
              (key === "draw"
                ? "draw 1..6 | spectrum | orbits | array [DST] | links [DST]"
                : key === "rotate"
                  ? "rotate DEGREES"
                  : key
              ).padEnd(50) + description,
            );
          this.line("DST: " + peers.map((p) => p.code).join("  "));
          break;
        default:
          this.err("satcom: unknown command " + verb + ". Type 'help' for commands.");
      }
    return true;
  }
  oneShot(args: string[]) {
    let axis: Axis | undefined, mode: string | undefined, value: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token === "-d" && !axis && ids.includes(args[i + 1])) axis = axes[Number(args[++i]) - 1];
      else if (!mode && ["--ping", "--show-device", "--rotate"].includes(token)) {
        mode = token;
        if (mode === "--rotate") value = args[++i];
      } else {
        this.err(satcomUsage);
        return;
      }
    }
    const delta = degrees(value);
    if (!mode || (mode === "--rotate" && (!axis || delta === undefined))) {
      this.err(satcomUsage);
      return;
    }
    if (mode !== "--ping") this.line("satbus0: found 6 rotators");
    if (axis) this.selected = axis;
    if (mode === "--rotate" && delta !== undefined) this.rotate(delta);
    if (mode === "--ping") this.ping(!axis);
    if (mode === "--show-device") {
      if (axis) this.stop();
      else this.interrupt();
      this.inventory();
      this.showAxis(this.selected);
    }
  }
}

export function runSatcom(args: string[], append: Append, connect: () => void) {
  receiver ??= new Receiver(append, connect);
  if (!args.length) return receiver.open();
  receiver.oneShot(args);
}
