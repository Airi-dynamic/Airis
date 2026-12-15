import { GroundMap, routeNodes, type basemap } from "./charts";
import { DotField } from "./dot-field";
import { element } from "./login-instruments";
import { peers, type Route, type sites } from "./orbits";

export function routeDisplay(base: ReturnType<typeof basemap>, gateway: (typeof sites)[number]) {
  const map = new GroundMap(base);
  const table = element("pre", "sat-login-register");
  let signature = "",
    lastSolution = "";
  function draw(paths: Route[][], focus: number, progress: number, time: number, live = false) {
    const active = paths.flatMap((set, peer) =>
      peer > focus
        ? []
        : set.map((route, rank) => {
            const hops = route.via.length + 1;
            const reached =
              peer < focus
                ? hops
                : Math.min(hops, Math.floor((hops * Math.max(0, progress - rank * 0.17)) / 0.52));
            return { route, alternate: rank, reached };
          }),
    );
    const key = [time, focus, ...active.map((p) => p.reached)].join("/");
    if (key === signature) return;
    signature = key;
    const stamp = new Date(time).toISOString().slice(11, 19) + "Z";
    const held = live && !active.length && Boolean(lastSolution);
    if (!held) map.paths(active, gateway, focus, peers.slice(0, focus + 1));
    map.node.toggleAttribute("data-held", held);
    if (active.length) lastSolution = stamp;
    const ms = (route?: Route) => (route ? route.rtt.toFixed(1) : "--").padStart(6);
    const current = active.filter((p) => p.route.peer === focus);

    table.textContent =
      "PEER  PRIMARY  ALT 1  ALT 2   EST ms\n" +
      paths
        .map(
          (set, i) =>
            (i === focus ? ">" : " ") +
            peers[i].code +
            " " +
            (i > focus
              ? "  queued"
              : set.length
                ? [ms(set[0]), ms(set[1]), ms(set[2])].join(" ")
                : "  NO ROUTE"),
        )
        .join("\n") +
      "\n" +
      (current.length
        ? gateway.code +
          " > " +
          peers[focus].code +
          "   " +
          current
            .map(({ route, reached }, i) => ["P", "A", "B"][i] + " " + reached + "/" + (route.via.length + 1))
            .join("  ")
        : held
          ? "LAST PLOT " + lastSolution
          : (live ? "LIVE ROUTING" : "PROBE COMPLETE") + "   " + stamp) +
      "\nSOLID primary   DASH alternate";
  }
  function manifest(paths: Route[][]) {
    return paths
      .map((set, i) => {
        const main = set[0];
        if (!main) return peers[i].code + "  unreachable";
        return (
          peers[i].code +
          "  " +
          Math.round(main.km) +
          " km   " +
          (set.length - 1) +
          " standby\n  " +
          [gateway.code, ...main.via.map((s) => "#" + s.sat.satnum), peers[i].code].join(" > ")
        );
      })
      .join("\n");
  }
  return { map: map.node, table, draw, manifest };
}

// Plot the same round-trip estimates as the route table on one timing axis.
// Playback advances that axis uniformly so shorter paths return first.
export function rangingDisplay(paths: Route[][], gateway: (typeof sites)[number]) {
  const body = element("div", "sat-ranging");
  const table = element("pre", "sat-login-register");
  const plot = element("div", "sat-ranging-plot");
  const raster = element("div", "sat-ranging-raster");
  const layers = ["grid", "out", "back"].map((name) => {
    const layer = element("pre", "sat-login-cells sat-ranging-" + name);
    layer.setAttribute("aria-hidden", "true");
    return layer;
  });
  const labels = element("div", "sat-ranging-labels");
  for (const peer of peers) labels.append(element("span", "", peer.code));
  const ticks = element("div", "sat-ranging-ticks");
  raster.append(...layers);
  plot.append(raster, labels, ticks);
  const readout = element("div", "sat-ranging-readout");
  const legend = element("div", "sat-ranging-key");
  legend.append(element("span", "", "━━ TX"), element("span", "", "━━ RETURN"));
  readout.append(table, legend);
  body.append(plot, readout);

  const primary = paths.map((set) => set[0]);
  const relays = primary.map((route) => {
    if (!route) return [];
    const nodes = routeNodes(route, gateway);
    let elapsed = 0;
    // One millisecond of modeled forwarding time per leg, as in Route.rtt.
    return route.via.map((_, i) => {
      const a = nodes[i],
        b = nodes[i + 1];
      elapsed += Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) / 299.792458 + 1;
      return elapsed;
    });
  });
  const scale = Math.max(50, 50 * Math.ceil(Math.max(0, ...primary.map((route) => route?.rtt ?? 0)) / 50));
  const width = 192,
    height = 80;
  const field = () => new DotField(width, height);
  const x = (ms: number) => (ms / scale) * (width - 1);
  const grid = field();
  for (let i = 0; i <= 4; i++) {
    const column = x((i * scale) / 4);
    ticks.append(element("span", "", String((i * scale) / 4) + (i === 4 ? " ms" : "")));
    for (let y = 0; y < height; y += 2) grid.dot(column, y);
  }
  for (let i = 0; i < peers.length; i++) {
    for (let col = 0; col < width; col += 3) grid.dot(col, 8 + i * 16);
  }
  layers[0].textContent = grid.text();
  let previous = "";
  function draw(progress: number) {
    const out = field(),
      back = field();
    const elapsed = scale * progress;
    const rows = primary.map((route, i) => {
      const peer = peers[i].code;
      if (!route) return peer + "    --      NO ROUTE";
      const y = 8 + i * 16,
        half = route.rtt / 2;
      out.line(0, y, x(Math.min(elapsed, half)), y);
      if (elapsed >= half) {
        const turn = x(half);
        out.line(turn, y - 3, turn, y + 3);
        back.line(turn, y, x(Math.min(elapsed, route.rtt)), y);
      }
      for (const hop of relays[i]) {
        if (elapsed >= hop) out.line(x(hop), y - 1, x(hop), y + 1);
        const returned = route.rtt - hop;
        if (elapsed >= returned) back.line(x(returned), y - 1, x(returned), y + 1);
      }
      const reply = elapsed >= route.rtt;
      if (reply) back.line(x(route.rtt), y - 4, x(route.rtt), y + 4);
      return (
        peer +
        "  " +
        route.rtt.toFixed(1).padStart(5) +
        "    " +
        (reply ? "ECHO" : elapsed >= half ? "RETURN" : "TX") +
        "   " +
        (route.via.length + 1) +
        " legs"
      );
    });
    layers[1].textContent = out.text();
    layers[2].textContent = back.text();
    const report = "PEER  RTT ms  ECHO STATUS\n" + rows.join("\n");
    if (previous !== report) {
      table.textContent = report;
      previous = report;
    }
  }
  return { body, draw };
}
