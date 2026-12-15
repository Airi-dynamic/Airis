import coastlines from "../../src/client/wargames/coastlines.json";
import { basemap, GroundMap } from "./charts";
import type { GroundPoint } from "./ground-fix";
import { acquisition, element, keyReader, receiverScope } from "./login-instruments";
import {
  contactPass,
  coverageElevation,
  orbitWindow,
  overhead,
  trackingLook,
  peers,
  refreshCatalog,
  sites,
} from "./orbits";
import { groundDistance } from "./stations";
import { axes } from "./drive";
import { rangingDisplay, routeDisplay } from "./route-display";
import zones from "./zone-sites.json";
import { installStartupSkip } from "./startup-skip";

type Receiver = { tag: string; point?: GroundPoint };
const overview = basemap(coastlines);
const fallback = sites.find((site) => site.code === "SHA")!;
const utc = (time: number) => new Date(time).toISOString().slice(11, 19) + "Z";

function receiverSite(fix?: GeolocationCoordinates): Receiver {
  if (fix) {
    const lat = Math.round(fix.latitude / 5) * 5,
      lon = Math.round(fix.longitude / 5) * 5;
    return { tag: "GEO / 5 DEG GRID", point: { lat, lon } };
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const row = (zones as Record<string, (string | number)[]>)[zone];
  return row
    ? { tag: "TZ " + zone, point: { lat: Number(row[1]), lon: Number(row[2]) } }
    : { tag: "NO REGIONAL FIX" };
}
async function authorizedFix(): Promise<Receiver | undefined> {
  try {
    if ((await navigator.permissions?.query({ name: "geolocation" }))?.state !== "granted") return;
    const pos = await new Promise<GeolocationPosition>((ok, fail) =>
      navigator.geolocation.getCurrentPosition(ok, fail, {
        maximumAge: 300000,
        timeout: 950,
        enableHighAccuracy: false,
      }),
    );
    return receiverSite(pos.coords);
  } catch {
    return;
  }
}
function wireBit(bytes: Uint8Array, index: number) {
  return (bytes[index >> 3] >> (7 - (index & 7))) & 1;
}
function crc16(bytes: Uint8Array, bits = bytes.length * 8) {
  let crc = 0xffff;
  for (let i = 0; i < bits; i++) {
    const feedback = (crc >>> 15) ^ wireBit(bytes, i);
    crc = ((crc << 1) ^ (feedback ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

// Each call owns just the current command's output. Catch-up after a hidden tab
// must not run through several screens in one paint. Reduced motion commits the same final records.
function watch(
  seconds: number,
  signal: AbortSignal,
  paint?: (elapsed: number) => void,
  options?: { complete?: () => boolean; framesPerSecond?: number },
) {
  signal.throwIfAborted();
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  if (reduced.matches) {
    paint?.(seconds);
    return Promise.resolve(seconds);
  }
  return new Promise<number>((resolve, reject) => {
    let elapsed = 0,
      previous = performance.now(),
      painted = -1,
      frame = 0;
    function cleanup() {
      cancelAnimationFrame(frame);
      signal.removeEventListener("abort", abort);
      reduced.removeEventListener("change", preference);
    }
    function abort() {
      cleanup();
      reject(signal.reason);
    }
    function preference() {
      if (reduced.matches) {
        cleanup();
        try {
          paint?.(seconds);
          resolve(seconds);
        } catch (error) {
          reject(error);
        }
      }
    }
    function tick(now: number) {
      elapsed = Math.min(seconds, elapsed + Math.max(0, Math.min(0.1, (now - previous) / 1000)));
      previous = now;
      const refresh = options?.framesPerSecond;
      const due = refresh
        ? Math.floor(elapsed * refresh) !== Math.floor(painted * refresh)
        : elapsed - painted >= 1 / 24;
      try {
        if (due || elapsed === seconds) {
          paint?.(elapsed);
          painted = elapsed;
        }
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (elapsed === seconds || options?.complete?.()) {
        cleanup();
        resolve(elapsed);
      } else frame = requestAnimationFrame(tick);
    }
    signal.addEventListener("abort", abort, { once: true });
    reduced.addEventListener("change", preference);
    tick(previous);
  });
}

export function terminalLogin(
  append: (node: HTMLElement) => void,
  ready: (monitoring?: boolean) => void,
  signal: AbortSignal,
  login = false,
  live = false,
) {
  const terminal = login && live ? document.getElementById("terminal") : null;
  const controls = terminal ? new AbortController() : null;
  function finish(monitoring?: boolean) {
    controls?.abort();
    ready(monitoring);
  }
  if (terminal && controls)
    installStartupSkip(terminal, () => finish(), AbortSignal.any([signal, controls.signal]));
  let scroll: HTMLElement | null = null;
  function releasePaper() {
    if (!scroll?.classList.contains("sat-login-paper")) return;
    const offset = scroll.scrollHeight - scroll.clientHeight + scroll.scrollTop;
    scroll.classList.remove("sat-login-paper");
    scroll.scrollTop = offset;
    signal.removeEventListener("abort", releasePaper);
  }
  function attach(node: HTMLElement) {
    // The scroller contains one normal, chronological output column. Its
    // reversed flex origin lets WebKit hold the tail natively between paints.
    const top = scroll?.scrollTop ?? 0;
    const height = scroll?.scrollHeight ?? 0;
    append(node);
    if (!scroll) {
      scroll = node.closest<HTMLElement>(".terminal-scroll");
      if (!scroll) return;
      const viewport = scroll;
      viewport.classList.add("sat-login-paper");
      viewport.scrollTop = 0;
      signal.addEventListener("abort", releasePaper, { once: true });
    } else if (top < -2) {
      // New lines below the reader must leave the line being read in place.
      scroll.scrollTop = top - (scroll.scrollHeight - height);
    }
  }
  const print = (text: string, kind = "line") => attach(element("div", "sat-login-" + kind, text));
  const wait = (seconds: number, paint?: (t: number) => void) => watch(seconds, signal, paint);
  const command = (text: string) => print("$ " + text, "cmd");
  function instrument(stage: string, label: string, ...children: HTMLElement[]) {
    const view = element("div", "sat-login-instrument");
    view.dataset.stage = stage;
    view.setAttribute("aria-label", label);
    view.setAttribute("aria-live", "off");
    view.append(...children);
    attach(view);
  }
  async function run() {
    void refreshCatalog();
    if (login) {
      async function type(prompt: string, text: string) {
        const line = element("div", "sat-login-cmd");
        attach(line);
        await wait(text.length * 0.049 + 0.2, (t) => {
          const count = Math.min(text.length, Math.max(0, Math.floor((t - 0.14) / 0.049)));
          line.textContent = prompt + text.slice(0, count) + (count < text.length ? "▌" : "");
        });
      }
      await type("guest@local:~$ ", "ssh airis@blog");
      print("Connected to blog.   tty0");
      await type("airis@blog:~$ ", "satcom connect");
    }
    command("udevadm wait --timeout=3 /dev/disk/by-label/SATKEY");
    await wait(0.32);
    command("udevadm info -q name -n /dev/disk/by-label/SATKEY");
    await wait(0.16);
    print("sdb1");
    await wait(0.2);
    command("lsblk -o NAME,TRAN,LABEL /dev/sdb");
    await wait(0.2);
    print("NAME   TRAN LABEL\nsdb    usb\n└─sdb1      SATKEY");
    await wait(0.22);
    command("satkey read /dev/disk/by-label/SATKEY");
    // Public demonstration credential. The key that signed this frame is not
    // shipped. Readback CRC and the issuer signature cover separate failures.
    const bytes = (value: string) => Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
    const media = bytes("S1kBU0FUQlVTAR0Z");
    const received = new Uint8Array(media.length);
    const payloadSize = received.length - 2;
    const readTime = 1.6;
    const key = keyReader();
    let count = 0,
      bits = 0,
      shift = 0;
    key.receive(received, count, 0, { shift, crc: crc16(media, 0) });
    instrument("key", "Key reader and issuer registers", key.body);
    await wait(0.24);
    await watch(
      readTime,
      signal,
      (t) => {
        const nextBit = Math.floor((t / readTime) * media.length * 8);
        for (; bits < nextBit; bits++) shift = ((shift << 1) | wireBit(media, bits)) & 0xff;
        const nextByte = bits >> 3;
        if (nextByte !== count) {
          received.set(media.subarray(count, nextByte), count);
          count = nextByte;
        }
        key.receive(received, count, t, { shift, crc: crc16(media, Math.min(bits, payloadSize * 8)) });
      },
      { framesPerSecond: 24 },
    );
    const check = crc16(received.subarray(0, payloadSize));
    key.verify(check);
    if (check !== new DataView(received.buffer).getUint16(payloadSize)) {
      key.finish(false);
      throw Error("SATKEY: CRC mismatch");
    }
    const issuer = await crypto.subtle.importKey(
      "raw",
      bytes("BF/wkyM1OKUBv+UW8aYoJWDp0LGPhhTCHBw9GiubA38oOPs7Y3l+9PnxaNezTqJEDgjNQ6KPJpQrBNUe8xAO2PQ="),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      issuer,
      bytes("zWznX6h1ofxZUk/qM/LO4DoisBnv1XVmUukR+zbZOroNMpFvAc99ZRwdr8hquPCOAMO2QYsAVoUHMl179hZxDQ=="),
      received,
    );
    signal.throwIfAborted();
    key.finish(valid);
    if (!valid) throw Error("SATKEY: invalid signature");
    await wait(0.83);

    print("satbus0: propagating orbital elements", "cmd");
    const catalog = orbitWindow(),
      { initial } = catalog;
    const rate = 2,
      mapEnd = 4.2;
    print(
      "SGP4   " +
        initial.stars.length +
        " objects   " +
        initial.origin +
        "\nepoch  " +
        new Date(initial.epoch).toISOString().slice(0, 19) +
        "Z",
    );
    const atlas = new GroundMap(overview);
    const atlasTime = element("div", "sat-login-label");
    let remote = receiverSite();
    let locating = true,
      lastSample = -1;
    const ledger = element("pre", "sat-login-register");
    const mapCaption = element("div", "sat-atlas-caption");
    mapCaption.append(atlasTime, ledger);
    instrument(
      "atlas",
      "Satellite distribution, receiver fix and six ground stations",
      atlas.node,
      mapCaption,
    );
    function stationOrder() {
      const origin = remote.point ?? fallback;
      return sites
        .map((site, index) => ({ site, index, km: groundDistance(origin, site) }))
        .sort((a, b) => a.km - b.km);
    }
    function mapAt(t: number, speed = rate) {
      const sample = Math.floor(t * 5) / 5;
      if (sample === lastSample) return;
      lastSample = sample;
      const sky = catalog.at(sample * speed);
      const pin = { ...(remote.point ?? fallback), code: remote.point ? "USR" : "REF" };
      atlas.distribution(sky, pin, undefined, sites);
      atlasTime.textContent = "SGP4  " + utc(sky.time) + "  ×" + speed + "\n" + pin.code + "  " + remote.tag;
      ledger.textContent =
        "VIRTUAL GROUND SITES   /   SURFACE KM\n" +
        stationOrder()
          .map(
            ({ site, km }, rank) =>
              (rank === 0 ? "* " : "  ") +
              site.code +
              "  " +
              site.name.padEnd(12) +
              Math.round(km).toString().padStart(5),
          )
          .join("\n");
    }
    mapAt(0);
    const fixReady = authorizedFix().then((fix) => {
      if (locating && !signal.aborted && fix) remote = fix;
    });
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const timeout = AbortSignal.timeout(1000);
      await Promise.race([
        fixReady,
        new Promise<void>((resolve) => timeout.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      signal.throwIfAborted();
    }
    await wait(mapEnd, mapAt);
    locating = false;
    lastSample = -1;
    mapAt(mapEnd);
    const { site: gateway, index: gatewayIndex, km } = stationOrder()[0];
    const observer = remote.point ?? fallback;
    print(
      (remote.point ? "USR" : "REF") +
        "  " +
        observer.lat.toFixed(1) +
        "° lat  " +
        observer.lon.toFixed(1) +
        "° lon    nearest gateway " +
        gateway.code +
        " / " +
        Math.round(km) +
        " km",
    );
    await wait(0.58);

    const start = mapEnd * rate,
      driveLimit = live ? 38 : 4.75,
      reportPause = live ? 2 : 0.25,
      peerTime = 1.6,
      rangingTime = 2.6,
      rfTime = 9;
    const routeTime = peerTime * peers.length;
    const tablePause = 1.35;
    const at = (t: number) => start + t;
    const choosePass = (seconds: number) =>
      contactPass(
        gateway,
        seconds,
        seconds + driveLimit,
        seconds + driveLimit + routeTime + tablePause + rangingTime + rfTime,
        catalog,
      );
    let pass = choosePass(start);
    const intercept = catalog.at(at(driveLimit));
    const targets = sites.map((_, i) => (i === gatewayIndex ? pass.target : overhead(intercept, i)));
    print(
      live
        ? "satbus0: release drive brakes; index az/el encoders at six sites"
        : "satbus0: az/el preset loaded; trim pointing at six sites",
      "cmd",
    );
    print(
      "servo  AZ 8°/s   EL 5°/s   ACC 3°/s²\ntrack  gate 0.18°   dwell 1.2 s   mask " +
        coverageElevation +
        "°",
    );
    const array = acquisition(gatewayIndex, pass, start, targets, live);
    let lastDriveMap = -Infinity;
    const drawDrive = (t: number) => {
      array.draw(t, pass.frame(at(t)));
      if (live && t - lastDriveMap >= 2) {
        mapAt(at(t), 1);
        lastDriveMap = t;
      }
    };
    drawDrive(0);
    instrument("array", "Six station encoders and gateway orbital horizon", array.body);
    const slewTime = await watch(driveLimit, signal, drawDrive, { complete: array.acquired });
    print("satbus0: encoder acquisition report", "cmd");
    print(array.report());
    await wait(reportPause, (t) => drawDrive(slewTime + t));
    const driveTime = slewTime + reportPause;
    const routeOffset = at(driveTime),
      routeEpoch = initial.time + routeOffset * 1000;
    print(
      "satnet0: solve minimum-RTT paths at " + utc(routeEpoch) + "; reserve used relay links and probe again",
      "cmd",
    );
    const noPaths = () => peers.map(() => []);
    const gatewayAcquired = array.gatewayLocked();
    const paths = gatewayAcquired ? pass.paths(routeOffset) : noPaths();
    const network = routeDisplay(overview, gateway);
    instrument("routes", "Cumulative primary and alternate relay paths", network.map, network.table);
    let lastRoutingFrame = -Infinity;
    await wait(routeTime, (t) => {
      if (live && t - lastRoutingFrame >= 0.25) {
        drawDrive(driveTime + t);
        lastRoutingFrame = t;
      }
      const focus = Math.min(peers.length - 1, Math.floor(t / peerTime));
      network.draw(paths, focus, Math.min(1, t / peerTime - focus), routeEpoch);
    });
    network.draw(paths, peers.length, 1, routeEpoch);
    await wait(0.65);
    print("satnet0: forwarding table   " + utc(routeEpoch), "cmd");
    print(network.manifest(paths));
    await wait(tablePause - 0.65);

    const ranging = rangingDisplay(paths, gateway);
    print("satnet0: exchange echo frames   /   predicted round-trip timing", "cmd");
    instrument("ranging", "Outgoing and return timing for the primary routes", ranging.body);
    await wait(rangingTime, (t) => ranging.draw(Math.min(1, t / (rangingTime - 0.35))));

    print("rx0: monitor baseband; replay ground footprints to acquisition epoch", "cmd");
    const replayRate = 80;
    const receiveStart = driveTime + routeTime + tablePause + rangingTime;
    const end = at(receiveStart + rfTime);
    const finalTime = initial.time + end * 1000;
    const rx = receiverScope(gateway, finalTime, replayRate);
    let globe = pass.frame(end - rfTime * replayRate),
      replayTick = -1;
    let carrier = gatewayAcquired;
    function receive(t: number) {
      const epoch = at(receiveStart + t),
        tick = Math.floor(t * 8);
      if (tick !== replayTick || t === rfTime) {
        const frame = pass.frame(epoch);
        if (live) array.draw(receiveStart + t, frame);
        carrier = live
          ? array.gatewayLocked()
          : gatewayAcquired && (frame.look?.el ?? 0) >= coverageElevation;
        globe = pass.frame(end - (rfTime - t) * replayRate);
        replayTick = tick;
      }
      rx.draw(t, globe, carrier, t === rfTime, initial.time + epoch * 1000);
    }
    receive(0);
    instrument("receiver", "Receiver traces and inertial view of predicted service footprints", rx.body);
    await wait(rfTime, receive);
    const currentPaths = carrier ? pass.paths(end) : noPaths();
    const reachable = currentPaths.filter((set) => set.length).length;
    const status = element("div", "sat-login-result");
    attach(status);
    const linkState = (count: number) =>
      count
        ? "satnet0: LINK ESTABLISHED   " + gateway.code + "   " + count + "/" + peers.length + " peers"
        : live
          ? "satnet0: ACQUIRING / NO END-TO-END PATH"
          : "satnet0: no end-to-end path; using HTTPS";
    status.textContent = linkState(reachable);
    if (!live) await wait(1.6);
    releasePaper();
    if (!live) {
      finish();
      return;
    }
    const monitor = element("div", "sat-login-line", "satbus0: tracking at 1×   Ctrl+C stops telemetry");
    attach(monitor);
    rx.live();
    const started = performance.now();
    let last = started,
      lastRoutes = -Infinity,
      lastAtlas = -Infinity,
      lastSelection = -Infinity;
    let lastPass = start,
      wasLocked = array.gatewayLocked();
    let lastDrive = receiveStart + rfTime;
    function update() {
      if (signal.aborted || document.hidden || !rx.body.isConnected) return;
      const now = performance.now(),
        since = (now - started) / 1000,
        seconds = end + since;
      const gap = (now - last) / 1000;
      lastDrive += gap > 5 ? 0.25 : gap;
      last = now;
      if (seconds - lastSelection >= 4) {
        const snapshot = catalog.at(seconds);
        const visible = (star: typeof pass.target, i: number) =>
          star && (trackingLook(star, i, snapshot.time)?.el ?? -90) >= coverageElevation;
        if ((!visible(pass.target, gatewayIndex) && seconds - lastPass >= 8) || seconds - lastPass > 900) {
          pass = choosePass(seconds);
          array.followPass(pass, seconds);
          lastPass = seconds;
          lastRoutes = -Infinity;
        }
        targets[gatewayIndex] = pass.target;
        targets.forEach((star, i) => {
          if (i !== gatewayIndex && !visible(star, i)) targets[i] = overhead(snapshot, i);
        });
        lastSelection = seconds;
      }
      const frame = pass.frame(seconds);
      array.draw(lastDrive, frame);
      const locked = array.gatewayLocked();
      rx.draw(rfTime + since, frame, locked, false, frame.time);
      if (seconds - lastAtlas >= 2) {
        mapAt(seconds, 1);
        lastAtlas = seconds;
      }
      if (seconds - lastRoutes >= 8 || locked !== wasLocked) {
        const routes = locked ? pass.paths(seconds) : noPaths();
        network.draw(routes, peers.length, 1, frame.time, true);
        status.textContent = linkState(routes.filter((set) => set.length).length) + "   " + utc(frame.time);
        lastRoutes = seconds;
      }
      wasLocked = locked;
    }
    const tracking = new AbortController();
    const stop = () => tracking.abort();
    signal.addEventListener("abort", stop, { signal: tracking.signal });
    array.encoders(stop);
    let timer = 0;
    function schedule() {
      clearTimeout(timer);
      if (tracking.signal.aborted || document.hidden || !rx.body.isConnected) return;
      if (window.frameElement?.closest("[hidden]")) {
        timer = window.setTimeout(schedule, 1000);
        return;
      }
      update();
      timer = window.setTimeout(
        schedule,
        matchMedia("(prefers-reduced-motion: reduce)").matches ? 1500 : 240,
      );
    }
    document.addEventListener("visibilitychange", schedule, { signal: tracking.signal });
    tracking.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        for (const axis of axes) axis.detach();
        monitor.textContent = "satbus0: telemetry stopped   " + utc(finalTime + last - started);
      },
      { once: true },
    );
    schedule();
    finish(true);
  }
  void run().catch((error) => {
    if (signal.aborted) return;
    print("satbus0: acquisition interrupted / " + String(error), "result");
    finish();
  });
}
