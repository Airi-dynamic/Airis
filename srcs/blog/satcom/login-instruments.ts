import { antennaPose } from "../antenna";
import { Servo, axes, angle } from "./drive";
import { DotField } from "./dot-field";
import { tokenSegments } from "./key-token";
import { spacecraftPlate } from "./spacecraft";
import { limbPlot } from "./horizon";
import { groundPlot, footprintAngle, type GroundPoint } from "./ground-fix";
import { coverageElevation, sites, trackingLook, type Satellite, type contactPass } from "./orbits";

type Pass = ReturnType<typeof contactPass>;
type Frame = ReturnType<Pass["frame"]>;
const stamp = (t: number) => new Date(t).toISOString().slice(11, 19) + "Z";
const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, "0");

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = "") {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function write(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}
function ink(cls: string, text = "") {
  const node = element("pre", "sat-login-cells " + cls, text);
  node.setAttribute("aria-hidden", "true");
  return node;
}
function heading(title: string, units: string) {
  const head = element("div", "sat-instrument-head");
  head.append(element("span", "", title), element("span", "", units));
  return head;
}

export function keyReader() {
  const body = element("div", "sat-key-reader");
  const name = element("span", "sat-key-name"),
    value = element("pre", "sat-key-code");
  const word = element("div", "sat-key-word");
  const token = element("div", "sat-key-token");
  const display = element("div", "sat-key-display");
  display.setAttribute("role", "img");
  const segments = ink("sat-token-segments");
  display.append(ink("sat-token-rest", tokenSegments()), segments);
  const scale = element("div", "sat-token-scale");
  scale.append(element("span", "", "RX SHIFT"), element("span", "", "CRC ACC"));
  const status = element("div", "sat-token-status");
  const activity = element("span", "sat-token-state", "STBY");
  status.append(element("span", "", "PWR"), activity);
  token.append(name, display, scale, status);
  word.append(token, value);
  const data = element("pre", "sat-login-register"),
    control = element("pre", "sat-login-register");
  const registers = element("div", "sat-key-registers");
  registers.append(data, control);
  const lanes = element("div", "sat-key-lanes");
  lanes.append(
    element("span", "", "BYTE"),
    ...Array.from({ length: 8 }, (_, i) => element("span", "", String(7 - i))),
  );
  const byteCells = Array.from({ length: 12 }, (_, i) => {
    const bits = Array.from({ length: 8 }, () => element("span", "sat-key-bit", "·"));
    lanes.append(element("span", "", hex(i, 4)), ...bits);
    return bits;
  });
  const readout = element("div", "sat-key-readout");
  readout.append(word, registers);
  body.append(heading("J01   KEY READER", "BLOCK I/O"), readout, lanes);
  write(name, "LINK ACCESS KEY");
  let shown = "";
  function phase(next: string) {
    if (token.dataset.phase !== next) token.dataset.phase = next;
    write(activity, next);
  }
  function receive(bytes: Uint8Array, count: number, elapsed: number, wire: { shift: number; crc: number }) {
    phase(elapsed > 0 ? "READ" : "STBY");
    const fields = hex(wire.shift, 2) + hex(wire.crc, 4);
    if (shown !== fields) {
      shown = fields;
      write(segments, tokenSegments(fields));
      display.setAttribute(
        "aria-label",
        "Receive shift register " + fields.slice(0, 2) + ", CRC accumulator " + fields.slice(2),
      );
    }
    // Eight phosphor segments cycle around an unlit hub during block I/O.
    const perimeter = [0, 1, 2, 5, 8, 7, 6, 3];
    const pos = Math.floor(elapsed * 13) % 8;
    const cells = Array<string>(9).fill(" ");
    perimeter.forEach((cell, i) => {
      cells[cell] = ["█", "▓", "▒", "░"][(pos - i + 8) % 8] ?? "·";
    });
    write(value, [0, 3, 6].map((i) => cells.slice(i, i + 3).join(" ")).join("\n"));
    write(
      data,
      "OFFSET   OCTETS\n" +
        [0, 6]
          .map(
            (k) =>
              hex(k, 4) +
              "     " +
              Array.from(bytes.subarray(k, k + 6), (b, i) => (k + i < count ? hex(b, 2) : "..")).join(" "),
          )
          .join("\n"),
    );
    write(control, "READ    " + String(count).padStart(2, "0") + "/12\nCRC16   ----\nBUS     INHIBIT");
    for (let i = 0; i < count; i++) {
      byteCells[i].forEach((cell, bit) => write(cell, String((bytes[i] >> (7 - bit)) & 1)));
    }
  }
  function verify(crc: number) {
    phase("VERIFY");
    write(control, "READ    12/12\nCRC16   " + hex(crc, 4) + "\nISSUER  P-256");
  }
  function finish(valid: boolean) {
    phase(valid ? "LOCK" : "FAULT");
    write(value, valid ? "ACCEPTED" : "REJECTED");
    value.dataset.verdict = valid ? "pass" : "fail";
  }
  return { body, receive, verify, finish };
}

export function acquisition(
  gateway: number,
  pass: Pass,
  start: number,
  targets: (Satellite | undefined)[],
  connected: boolean,
) {
  const body = element("div", "sat-acquisition");
  const row = element("div", "sat-login-array");
  const startTime = pass.startTime + start * 1000;
  const drives = [236, 192, 153, 104, 62, 315].map((park, i) => {
    // The reader joins a pre-pointed array. Leave a few degrees for final approach.
    const target = targets[i];
    const look = !connected && target ? trackingLook(target, i, startTime) : undefined;
    const direction = i % 2 === 0 ? 1 : -1;
    const initial = connected
      ? axes[i].read()
      : look
        ? {
            az: look.az + direction * (4.5 + 0.3 * i),
            el: Math.max(0, Math.min(90, look.el - direction * 4.5)),
          }
        : { az: park, el: 8 };
    const az = new Servo(initial.az, 8, true),
      el = new Servo(initial.el, 5);
    const art = ink(""),
      values = element("pre", "sat-login-values");
    const unit = element("div", "sat-position");
    unit.append(art, element("span", "sat-unit-id", sites[i].code + (i === gateway ? " *" : "")), values);
    row.append(unit);
    return {
      az,
      el,
      indexAz: Math.round(initial.az / 15) * 15,
      indexEl: initial.el,
      enabled: connected ? 0.75 + i * 0.55 : 0.15 + i * 0.07,
      indexed: !connected,
      steady: 0,
      acquiredAt: undefined as number | undefined,
      error: Infinity,
      phase: "STBY",
      art,
      values,
      unit,
      target: undefined as Satellite | undefined,
      demand: undefined as ReturnType<typeof trackingLook>,
    };
  });
  const state = element("div", "sat-acq-state");
  let plot = limbPlot(sites[gateway], pass, start);
  const limb = element("div", "sat-limb");
  const tracks = ink("sat-emission"),
    limbCatalog = ink("sat-catalog-ink");
  const grid = ink("sat-grid-ink", plot.grid),
    land = ink("sat-land-ink", plot.land),
    track = ink("sat-track-ink", plot.track);
  const terrain = ink("sat-terrain-ink", plot.terrain);
  limb.append(terrain, grid, land, track, limbCatalog, tracks);
  const tags = [false, true].map((primary) => {
    const node = element("span", "sat-orbit-tag");
    node.hidden = true;
    if (primary) node.dataset.primary = "";
    limb.append(node);
    return node;
  });
  const registers = element("pre", "sat-orbit-values");
  const lower = element("div", "sat-orbit-strip");
  const catalogId = element("div", "sat-catalog-ident");
  const plate = element("div", "sat-object-plate");
  const symbol = spacecraftPlate();
  plate.append(ink("sat-land-ink", symbol.detail), ink("sat-emission", symbol.outline));
  catalogId.append(plate, element("span", "sat-plate-caption", "STARLINK V2 MINI\nREFERENCE"));
  const data = element("div", "sat-orbit-data");
  data.append(catalogId, registers);
  lower.append(limb, data);
  body.append(
    heading("ARRAY CONTROL", "AZ / EL   DEG"),
    row,
    state,
    heading("ORBIT   " + sites[gateway].code + " HORIZON", "SGP4 / UTC"),
    lower,
  );
  let previous = 0;
  const gatewayLocked = () => drives[gateway].phase === "LOCK";
  return {
    body,
    gatewayLocked,
    report() {
      return (
        "SITE  TRACK UTC   NORAD   POINT ERR\n" +
        drives
          .map(
            (d, i) =>
              sites[i].code +
              "   " +
              (d.acquiredAt === undefined ? "---------" : stamp(d.acquiredAt)) +
              "   " +
              (d.target?.sat.satnum ?? "-----") +
              "   " +
              (d.phase === "LOCK" ? d.error.toFixed(2) + "°" : d.phase),
          )
          .join("\n")
      );
    },
    encoders(release: () => void) {
      drives.forEach((drive, i) =>
        axes[i].follow(
          () => ({
            az: drive.az.position,
            el: drive.el.position,
            rate: drive.az.rate,
            mode: drive.phase,
            target: drive.demand?.az ?? null,
          }),
          release,
        ),
      );
    },
    acquired: () => gatewayLocked() && drives.every((d, i) => !targets[i] || d.phase === "LOCK"),
    followPass(next: Pass, seconds: number) {
      pass = next;
      plot = limbPlot(sites[gateway], pass, seconds);
      write(terrain, plot.terrain);
      write(grid, plot.grid);
      write(land, plot.land);
      write(track, plot.track);
    },
    draw(t: number, frame: Frame) {
      let locked = 0,
        running = 0;
      const elapsed = Math.max(0, t - previous);
      for (const [i, drive] of drives.entries()) {
        const { az, el, art, values, unit } = drive;
        const target = targets[i];
        const same = target?.name === drive.target?.name;
        if (!same) {
          drive.steady = 0;
          drive.acquiredAt = undefined;
          drive.demand = undefined;
        }
        drive.target = target;
        const look = target && trackingLook(target, i, frame.time);
        const last = drive.demand ?? look;
        const span = Math.min(elapsed, Math.max(0, t - drive.enabled));
        const azDelta = look && last ? ((look.az - last.az + 540) % 360) - 180 : 0;
        const elDelta = look && last ? look.el - last.el : 0;
        const steps = Math.ceil(span / 0.05),
          dt = steps ? span / steps : 0;
        for (let step = 1; step <= steps; step++) {
          if (!drive.indexed) {
            az.advance(drive.indexAz, dt);
            el.advance(drive.indexEl, dt);
            drive.indexed = Math.abs(az.error(drive.indexAz)) < 0.12 && Math.abs(az.rate) < 0.2;
            continue;
          }
          if (!look || !last || look.el < 0) {
            az.advance(az.position, dt);
            el.advance(el.position, dt);
            drive.steady = 0;
            continue;
          }
          const demandAz = last.az + (azDelta * step) / steps;
          const demandEl = last.el + (elDelta * step) / steps;
          az.advance(demandAz, dt, azDelta / elapsed);
          el.advance(demandEl, dt, elDelta / elapsed);
          drive.error = Math.hypot(
            az.error(demandAz) * Math.cos((demandEl * Math.PI) / 180),
            el.error(demandEl),
          );
          drive.steady = drive.error < 0.18 && demandEl >= coverageElevation ? drive.steady + dt : 0;
          if (drive.steady >= 1.2 && drive.acquiredAt === undefined)
            drive.acquiredAt = frame.time - (steps - step) * dt * 1000;
        }
        drive.demand = look;
        drive.phase =
          t < drive.enabled
            ? "STBY"
            : !drive.indexed
              ? "INDEX"
              : !look || look.el < coverageElevation
                ? "NO SIG"
                : drive.steady >= 1.2
                  ? "LOCK"
                  : drive.error < 1
                    ? "SETTLE"
                    : az.braking || el.braking
                      ? "BRAKE"
                      : "SLEW";
        if (drive.phase === "LOCK") locked++;
        if (drive.phase !== "STBY") running++;
        if (unit.dataset.phase !== drive.phase) unit.dataset.phase = drive.phase;
        write(art, antennaPose(az.position, el.position, 40, true));
        write(values, angle(az.position) + "\n" + angle(el.position) + "\n" + drive.phase);
      }
      previous = t;
      const mount = drives[gateway];
      write(
        state,
        (locked === drives.length ? "ARRAY ON TARGET" : "ACQUIRING SAT SIGNAL") +
          "     " +
          running +
          " DRV   " +
          locked +
          "/" +
          drives.length +
          " LOCK   * " +
          sites[gateway].code +
          " GATEWAY" +
          "\n" +
          sites[gateway].code +
          "  AZ " +
          mount.az.rate.toFixed(2) +
          "°/s   EL " +
          mount.el.rate.toFixed(2) +
          "°/s   ERR " +
          (mount.indexed && mount.demand && Number.isFinite(mount.error)
            ? mount.error.toFixed(2) + "°"
            : "--"),
      );
      const symbols = plot.contacts(frame, drives[gateway].unit.dataset.phase === "LOCK");
      write(tracks, symbols.ink);
      write(limbCatalog, symbols.catalog);
      for (const [i, tag] of tags.entries()) {
        const mark = symbols.labels.find((m) => m.primary === Boolean(i));
        tag.hidden = !mark;
        if (mark) {
          tag.style.left = mark.x + "%";
          tag.style.top = mark.y + "%";
          write(tag, "#" + mark.id);
        }
      }
      const look = frame.look;
      write(
        registers,
        (frame.target?.name ?? "NO TARGET") +
          "\n" +
          stamp(frame.time) +
          (pass.target
            ? "\nCAT  " +
              pass.target.sat.satnum +
              "\nINC  " +
              ((pass.target.sat.inclo * 180) / Math.PI).toFixed(2) +
              "°" +
              "\nPER  " +
              ((2 * Math.PI) / pass.target.sat.no).toFixed(1) +
              " min"
            : "") +
          "\nAZ   " +
          (look ? angle(look.az) : "---") +
          "\nEL   " +
          (look ? look.el.toFixed(1) + "°" : "---") +
          "\nALT  " +
          (frame.target ? Math.round(frame.target.height) + " km" : "---") +
          "\nRNG  " +
          (look ? Math.round(look.range) + " km" : "---") +
          "\nR/R  " +
          (look ? look.rangeRate.toFixed(2) + " km/s" : "---") +
          "\nOWLT " +
          (look ? (look.range / 299.792458).toFixed(2) + " ms" : "---") +
          "\nLIMB " +
          symbols.aboveLimb +
          " objs" +
          "\nLOS  " +
          (pass.lossTime ? stamp(pass.lossTime) : "--"),
      );
    },
  };
}

// Model a demodulated packet with a shared amplitude envelope. The upper
// instrument resolves its partials by frequency; the lower one records level over time.
function burst(t: number, carrier: boolean) {
  if (!carrier || t < 0) return 0;
  const pulse = (onset: number, decay: number) => {
    const d = (t % 5.7) - onset;
    return d < 0 ? 0 : (1 - Math.exp(-d / 0.035)) * Math.exp(-d / decay);
  };
  return (
    0.74 * pulse(0.95, 0.26) + 0.61 * pulse(1.36, 0.29) + 0.95 * pulse(1.79, 0.39) + 0.78 * pulse(2.79, 0.24)
  );
}
const bands = Array.from({ length: 176 }, (_, i) => 20 * 1000 ** (i / 175));
// A bank of resolvable tones with finite bandwidth, in the baseband passband.
// Sum power before converting to decibels. Between packets only the noise floor shows.
function spectralLevel(hz: number, t: number, amplitude: number) {
  const octave = Math.log2(hz / 20);
  const floor = -53 + 1.25 * Math.sin(octave * 2.7) + 0.9 * Math.sin(octave * 17 + t * 6);
  let power = 10 ** (floor / 10);
  const spacing = 159 + 7 * Math.sin(t * 6);
  for (let n = 1; n <= 24; n++) {
    const center = spacing * n * (1 + 0.024 * Math.sin(n * 6.7 + t * 3));
    const offset = (hz - center) / (15 + 0.013 * center);
    if (Math.abs(offset) > 4) continue;
    const formants =
      0.35 * Math.exp(-(((center - 720) / 460) ** 2)) + 0.65 * Math.exp(-(((center - 2200) / 950) ** 2));
    const weight = (0.12 + 0.88 * Math.sin(n * 8.1 + t * 3.8) ** 2) * formants;
    power += (amplitude * weight) ** 2 * Math.exp(-0.5 * offset * offset);
  }
  return Math.min(0, 10 * Math.log10(power));
}

export function receiverScope(observer: GroundPoint, anchorTime: number, replayRate: number) {
  const body = element("div", "sat-receiver");
  const chart = element("div", "sat-rx-chart");
  const grid = new DotField(176, 64);
  for (const hz of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
    const x = (175 * Math.log10(hz / 20)) / 3;
    for (let y = 0; y < 64; y += 3) grid.dot(x, y);
  }
  for (let y = 0; y < 64; y += 16) for (let x = 0; x < 176; x += 3) grid.dot(x, y);
  grid.line(0, 63, 175, 63);
  const trace = ink("sat-emission"),
    energy = ink("sat-envelope");
  const main = element("div", "sat-rx-main");
  main.append(ink("sat-grid-ink", grid.text()), trace);
  const scale = element("div", "sat-db-scale");
  for (const value of ["0", "−40", "−80"]) scale.append(element("span", "", value));
  const graph = element("div", "sat-spectral-area");
  const ticks = element("div", "sat-scope-ticks");
  for (const label of ["20", "200", "2k", "20k Hz"]) ticks.append(element("span", "", label));
  graph.append(scale, main, ticks);
  chart.append(heading("FREQUENCY SPECTRUM", "dBFS"), graph, heading("RX LEVEL", "1.6 s"), energy);
  const globe = element("div", "sat-login-globe");
  const layers = ["grid-ink", "land-ink", "track-ink", "emission"].map((name) => ink("sat-" + name));
  globe.append(...layers);
  const fov = element("div", "sat-rx-fov");
  const fovHead = heading("GROUND / FOV", "PASS ×" + replayRate);
  fov.append(fovHead, globe);
  const plots = element("div", "sat-rx-plots");
  plots.append(chart, fov);
  const settings = element("pre", "sat-rx-registers"),
    footprint = element("pre", "sat-rx-registers");
  const regs = element("div", "sat-rx-plots");
  regs.append(settings, footprint);
  body.append(heading("RX/01   RECEIVER MONITOR", "DEMOD / TRACK"), plots, regs);
  let lastMap = -1;
  function draw(t: number, frame: Frame, carrier: boolean, end: boolean, receiveTime: number) {
    const wave = new DotField(176, 64),
      env = new DotField(176, 12);
    let last = 32,
      previous = 9,
      peak = -80;
    const amplitude = burst(t, carrier);
    for (let x = 0; x < 176; x++) {
      const db = spectralLevel(bands[x], t, amplitude);
      const y = (-db * 63) / 80;
      const time = t - 1.6 + (1.6 * x) / 175;
      const signal = burst(time, carrier) * (0.48 + 0.47 * Math.sin(time * 126 + 2 * Math.sin(time * 37)));
      const level = 6 - 5.5 * signal;
      if (x) {
        wave.line(x - 1, last, x, y);
        env.line(x - 1, previous, x, level);
      }
      last = y;
      previous = level;
      peak = Math.max(peak, db);
    }
    write(trace, wave.text());
    write(energy, env.text());
    const phase = Math.floor(t * 9);
    if (phase !== lastMap || end) {
      const map = groundPlot(frame, observer, anchorTime);
      [map.grid, map.land, map.contacts, map.beams].forEach((text, i) => write(layers[i], text));
      lastMap = phase;
    }
    write(
      settings,
      (carrier && t > 0.85 ? "PLL LOCK" : "PLL SEARCH") +
        "    IF PEAK\n" +
        peak.toFixed(1) +
        " dBFS   " +
        stamp(receiveTime),
    );
    write(
      footprint,
      (frame.target?.name ?? "NO PASS") +
        "\n" +
        coverageElevation +
        "° MASK   " +
        (frame.target ? Math.round(6371 * footprintAngle(frame.target.height)) + " km" : "----") +
        "\n" +
        stamp(frame.time) +
        "  ECI VIEW" +
        (frame.target
          ? "\nSUB " +
            frame.target.lat.toFixed(1) +
            "° " +
            (((frame.target.lon + 540) % 360) - 180).toFixed(1) +
            "°"
          : ""),
    );
  }
  return {
    body,
    draw,
    live() {
      write(fovHead.lastElementChild as HTMLElement, "TRACK ×1");
    },
  };
}
