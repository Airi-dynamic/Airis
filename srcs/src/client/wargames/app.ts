import { mountToyShell, bindToyCommandLine, type ToyCallbacks } from "../portal/toys/portal-toy-shell";
import type { ToyLaunch } from "../portal/toys/portal-toy-registry";
import { PUBLIC_CONFIG } from "../../shared/public-config";
import { SCENARIOS } from "./model";
import { FACTIONS, COUNTRIES } from "./geography";
import { defaultCamera, theaterBounds, wrapLongitude } from "./projection";
import { acceptRevision } from "./presentation";
import { advancePlayback } from "./motion";
import { platformPosition, platformActivity } from "./units";
import { WarRenderer } from "./renderer";
import { GAME_LIST, gameHelp, forceLegend, gameCandidates, resolveGameCommand } from "./commands";
import { validateArguments } from "../portal/terminal/command-assist";
import type { GameSession } from "./state";
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => {
  const e = document.createElement(tag);
  e.className = className;
  return e;
};
const format = (n: number) => Math.round(n).toLocaleString("en-US");
const clock = (t: number) => {
  const s = Math.floor(t);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
};
const rates = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
export class WargamesJob {
  readonly card = el("figure");
  readonly titleNode = el("span");
  readonly modeNode = el("span");
  readonly statusNode = el("span");
  readonly hintNode = el("span");
  readonly noteNode = el("span");
  readonly metricsNode = el("span");
  readonly metaNode = el("span");
  readonly promptNode = el("span");
  readonly commandNode = el("input");
  readonly helpPanel = el("div");
  readonly helpTitle = el("span");
  readonly helpBody = el("pre");
  status: "starting" | "running" | "paused" | "stopped" | "error" = "starting";
  step = 0;
  focused = false;
  editing = false;
  canEdit = false;
  custom = null;
  audio: AudioContext | null = null;
  private body = el("div", "wargames-body");
  private mapHost = el("div", "wargames-viewport");
  private dialogue = el("pre", "wargames-dialogue");
  private accessibleMap = el("span", "wargames-accessible");
  private renderer: WarRenderer | null = null;
  private worker: Worker | null = null;
  private session: GameSession | null = null;
  private checkpoint: GameSession | null = null;
  private requests = new Map<
    number,
    { resolve: (s: GameSession) => void; reject: (e: Error) => void; timer: number }
  >();
  private requestId = 0;
  private raf = 0;
  private lastTick = 0;
  private lastPaint = 0;
  private displayTime = 0;
  private played = 0;
  private pending = false;
  private buffered: GameSession | null = null;
  private epoch = 0;
  private busy = false;
  private hiddenPause = false;
  private history: string[] = [];
  private selected = "";
  private noticeTimer = 0;
  private printTimer = 0;
  private printed = 0;
  private resizeObserver: ResizeObserver;
  private motion = matchMedia("(prefers-reduced-motion: reduce)");
  private reduced = this.motion.matches;
  private motionChanged = () => {
    this.reduced = this.motion.matches;
    if (this.reduced) this.pause("REDUCED MOTION");
    this.syncRenderer();
    this.redraw();
  };
  constructor(
    readonly launch: ToyLaunch,
    private callbacks: ToyCallbacks,
    private changed: () => void,
    private submit: (value: string) => void,
    private workerSource: string,
  ) {
    this.body.append(this.mapHost, this.dialogue, this.accessibleMap);
    mountToyShell(this, this.body, "wargames", "WOPR");
    this.card.classList.add("wargames-app");
    this.titleNode.textContent = "WOPR";
    this.commandNode.placeholder = "";
    this.hintNode.textContent = "Esc COMMAND · H HELP · [ ] RATE";
    bindToyCommandLine(this.commandNode, {
      focus: () => this.paintChrome(),
      escape: () => {
        if (!this.helpPanel.hidden) {
          this.helpPanel.hidden = true;
          this.paintChrome();
        } else this.returnToView();
      },
      toggleFocus: () => this.returnToView(),
      exit: () => this.exitApp("SIGINT"),
      submit: this.submit,
      empty: () => {
        if (this.session?.screen === "catalog") this.finishPrinting();
        else this.returnToView();
      },
      history: this.history,
      candidates: (value, cursor) =>
        this.session?.screen === "catalog"
          ? [
              {
                value: "GLOBAL THERMONUCLEAR WAR",
                description: "START WOPR AUTONOMOUS MATCH",
                start: 0,
                end: value.length,
              },
            ]
          : gameCandidates(value, cursor, this.session?.world),
    });
    this.card.addEventListener("focus", () => {
      this.focused = true;
      this.paintChrome();
    });
    this.card.addEventListener("blur", () => {
      this.focused = false;
      this.paintChrome();
    });
    this.mapHost.addEventListener("pointerdown", (e) => {
      this.returnToView();
      if (this.session?.screen !== "situation") return;
      const rect = this.mapHost.getBoundingClientRect(),
        city = this.renderer?.pick(e.clientX - rect.left, e.clientY - rect.top);
      if (city) {
        this.selected = city.id;
        this.notice(`${city.name.toUpperCase()} / ${COUNTRIES.get(city.country)?.name.toUpperCase()}`);
        this.syncRenderer();
        this.redraw();
      }
    });
    this.mapHost.addEventListener("wargames-context-lost", () => {
      const trails = this.renderer?.snapshotTrails() || [];
      const camera = this.renderer?.camera;
      this.renderer?.destroy();
      this.renderer = new WarRenderer(this.mapHost, true);
      if (camera) this.renderer.camera = camera;
      if (this.session) this.renderer.restoreTrails(this.session.world, trails);
      this.syncRenderer();
      this.redraw();
      this.paintChrome();
    });
    this.resizeObserver = new ResizeObserver(() => this.redraw());
    this.resizeObserver.observe(this.mapHost);
    this.motion.addEventListener("change", this.motionChanged);
  }
  get activity() {
    return `simula:wargames/${this.session?.mode || "starting"}/${this.status}`;
  }
  renderBackend() {
    return this.renderer?.backend || "pending";
  }
  private request(type: string, data: Record<string, unknown> = {}): Promise<GameSession> {
    if (!this.worker) return Promise.reject(new Error("SIMULATION WORKER UNAVAILABLE"));
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.requests.delete(id);
        const message = "WOPR WORKER TIMEOUT";
        reject(new Error(message));
        this.fail(message);
      }, PUBLIC_CONFIG.terminal.toys.workerTimeoutMs);
      this.requests.set(id, { resolve, reject, timer });
      this.worker!.postMessage({ id, type, ...data });
    });
  }
  async start(restored?: unknown) {
    this.renderer = new WarRenderer(this.mapHost);
    const url = URL.createObjectURL(new Blob([this.workerSource], { type: "text/javascript" }));
    try {
      this.worker = new Worker(url, { name: "airi-wargames-v2" });
    } finally {
      URL.revokeObjectURL(url);
    }
    this.worker.onmessage = (e) => {
      const entry = this.requests.get(e.data.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.requests.delete(e.data.id);
      if (e.data.type === "error") entry.reject(new Error(e.data.message));
      else entry.resolve(e.data.session);
    };
    this.worker.onerror = (e) => this.fail(e.message || "WOPR WORKER FAILED");
    const state = await this.request("init", { launch: this.launch, restored });
    this.history.push(...state.commandHistory);
    this.played = state.playedEvaluations;
    this.apply(state);
    if (state.playback) {
      this.displayTime = state.playback.time;
      this.renderer.restoreTrails(state.world, state.playback.trails);
    }
    this.checkpoint = state;
    this.status = restored || this.reduced ? "paused" : "running";
    if (state.screen === "catalog") this.beginPrinting();
    this.loop();
    this.paintChrome();
    this.redraw();
    if (!restored && this.launch.initialStep) {
      for (let i = 0; i < this.launch.initialStep && !this.session?.world.finished; i++)
        await this.advance(true);
    }
  }
  private apply(state: GameSession) {
    if (this.status === "stopped") return;
    const previous = this.session;
    const changedWorld = !previous || previous.runId !== state.runId;
    if (!changedWorld && !acceptRevision(previous, state)) return;
    if (changedWorld) {
      this.displayTime = 0;
      this.renderer?.restoreTrails(state.world, []);
    }
    if (previous) {
      for (const k of ["speed", "view", "theater", "effects", "screen", "inputMode"] as const)
        (state as any)[k] = previous[k];
    }
    this.session = state;
    this.step = state.world.turn;
    this.checkpoint = state;
    this.dialogue.hidden = state.screen === "side" || state.screen === "situation";
    this.mapHost.hidden = state.screen === "catalog" || state.screen === "targets";
    if (state.screen === "side")
      this.accessibleMap.textContent =
        "UNITED STATES / SOVIET UNION. WHICH SIDE DO YOU WANT? 1 UNITED STATES. 2 SOVIET UNION.";
    else this.accessibleMap.textContent = "";
    this.syncRenderer();
    this.paintChrome();
    this.redraw();
  }
  private syncRenderer() {
    if (!this.renderer || !this.session) return;
    this.renderer.view = this.session.view;
    this.renderer.theater = this.session.theater;
    this.renderer.effects = this.session.effects && !this.reduced;
    this.renderer.selected = this.selected;
  }
  private paintChrome() {
    const s = this.session;
    this.card.dataset.status = this.status;
    this.card.dataset.mode = s?.mode || "starting";
    this.card.dataset.screen = s?.screen || "starting";
    this.card.dataset.turn = String(this.step);
    this.card.dataset.scenario = s?.world.scenario || "";
    this.card.dataset.run = s?.runId || "";
    this.card.dataset.time = this.displayTime.toFixed(4);
    this.card.dataset.rate = String(s?.speed || 32);
    this.card.dataset.backend = this.renderBackend();
    this.card.dataset.view = s?.view || "world";
    this.card.dataset.finished = String(s?.search ? s.search.finished : s?.world.finished || false);
    this.card.dataset.evaluations = String(s?.search?.evaluations || 0);
    this.card.dataset.played = String(this.played);
    const command = document.activeElement === this.commandNode;
    this.modeNode.textContent = `— ${!this.helpPanel.hidden ? "REPORT" : command ? (s?.screen === "catalog" || s?.screen === "side" || s?.screen === "targets" ? "DIALOGUE" : "COMMAND") : "OBSERVE"} —`;
    this.statusNode.textContent = `${this.status.toUpperCase()} · ${s?.mode === "joshua" ? "JOSHUA SEARCH" : "AUTO MATCH"}`;
    this.metricsNode.textContent = `T+${clock(this.displayTime)}  ${s?.speed || 32}×`;
    this.metaNode.textContent = s?.search
      ? `${this.played} PLAYED / ${s.search.evaluations} COMPUTED`
      : `TURN ${this.step}`;
    this.promptNode.textContent =
      s?.screen === "catalog"
        ? "GAME:"
        : s?.screen === "side"
          ? "PLEASE CHOOSE ONE:"
          : s?.screen === "targets"
            ? "CITY:"
            : ":";
    this.changed();
  }
  private beginPrinting() {
    this.printed = 0;
    clearTimeout(this.printTimer);
    const tick = () => {
      if (this.status === "stopped" || this.session?.screen !== "catalog") return;
      this.printed++;
      this.paintCatalog();
      if (this.printed < GAME_LIST.length + 3) this.printTimer = window.setTimeout(tick, 90);
    };
    if (this.reduced) this.finishPrinting();
    else tick();
  }
  private finishPrinting() {
    clearTimeout(this.printTimer);
    this.printed = GAME_LIST.length + 3;
    this.paintCatalog();
  }
  private paintCatalog() {
    this.dialogue.textContent = ["GREETINGS PROFESSOR FALKEN.", "SHALL WE PLAY A GAME?", "", ...GAME_LIST]
      .slice(0, this.printed)
      .join("\n");
  }
  private loop() {
    const tick = (now: number) => {
      if (this.status === "stopped") return;
      this.raf = requestAnimationFrame(tick);
      const delta = this.lastTick ? (now - this.lastTick) / 1000 : 0;
      this.lastTick = now;
      const s = this.session;
      if (s && this.status === "running" && s.screen === "situation") {
        if (
          s.autoplay &&
          !this.pending &&
          !this.buffered &&
          !this.busy &&
          !(s.search ? s.search.finished : s.world.finished)
        )
          void this.prefetch();
        this.displayTime = advancePlayback(this.displayTime, delta, s.speed, s.world.time);
        if (this.displayTime >= s.world.time) {
          if (s.search) this.played = s.search.evaluations;
          if (this.buffered) {
            const next = this.buffered;
            this.buffered = null;
            this.apply(next);
          }
        }
      }
      if (now - this.lastPaint >= 1000 / 30) {
        this.lastPaint = now - ((now - this.lastPaint) % (1000 / 30));
        if (this.status === "running" && s?.screen === "situation") this.redraw();
        this.paintChrome();
      }
    };
    this.lastTick = performance.now();
    this.raf = requestAnimationFrame(tick);
  }
  private async prefetch() {
    if (this.pending || this.buffered || !this.session) return;
    this.pending = true;
    const epoch = this.epoch;
    try {
      const next = await this.request("advance");
      if (epoch === this.epoch) this.buffered = next;
    } catch (e) {
      if (epoch === this.epoch) this.fail((e as Error).message);
    } finally {
      if (epoch === this.epoch) this.pending = false;
    }
  }
  private async advance(single = false, hold = false) {
    if (!this.session) return;
    if (this.pending) return;
    const state = this.buffered;
    this.buffered = null;
    if (state) this.apply(state);
    else {
      this.pending = true;
      try {
        this.apply(await this.request("advance", { hold }));
      } finally {
        this.pending = false;
      }
    }
    if (single) {
      this.displayTime = this.session.world.time;
      this.redraw();
    }
  }
  private async controls(controls: Partial<GameSession>) {
    if (!this.session) return;
    // Observation changes never replace simulation data or its clock.
    Object.assign(this.session, controls);
    this.syncRenderer();
    this.paintChrome();
    this.redraw();
    await this.request("controls", { controls });
  }
  async command(args: string[]): Promise<boolean> {
    const s = this.session;
    if (!s) return false;
    const raw = args.join(" "),
      entered = (args[0] || "").replace(/^:/, "").toLowerCase(),
      verb = resolveGameCommand(entered)?.name || entered,
      a = args.slice(1);
    if (s.screen === "catalog" && raw.toUpperCase() === "GLOBAL THERMONUCLEAR WAR") {
      this.finishPrinting();
      await this.controls({ screen: "situation" });
      this.returnToView();
      return true;
    }
    if (["save", "load", "snapshot"].includes(verb)) throw new Error("WOPR DOES NOT USE SAVE FILES");
    if (
      [
        "target",
        "targets",
        "remove",
        "preview",
        "commit",
        "hold",
        "side",
        "launch",
        "orders",
        "cancel",
        "autoplay",
      ].includes(verb)
    )
      throw new Error("AUTONOMOUS MATCH — USE PAUSE / VIEW / SPEED / UNITS");
    if (verb === "legend") {
      this.showHelp(forceLegend());
      return true;
    }
    if (verb === "help") {
      validateArguments(resolveGameCommand("help")!, a);
      this.finishIfCatalog();
      this.showHelp(gameHelp(a[0]));
      return true;
    }
    const spec = resolveGameCommand(verb);
    if (!spec) {
      if (
        [
          "pause",
          "resume",
          "reset",
          "stop",
          "quit",
          "q",
          "exit",
          "audio",
          "focus",
          "list",
          "scene",
          "edit",
          "status",
        ].includes(verb)
      )
        return false;
      if (s.screen === "catalog") {
        this.finishPrinting();
        throw new Error("GAME UNAVAILABLE — SELECT GLOBAL THERMONUCLEAR WAR");
      }
      return false;
    }
    if (a.includes("--help") || a.includes("-h")) {
      this.showHelp(`${spec.usage}\n${spec.description}`);
      return true;
    }
    validateArguments(spec, a);
    if (verb === "pause") {
      this.pause();
      return true;
    }
    if (verb === "resume") {
      this.resume();
      return true;
    }
    if (verb === "exit") {
      this.exitApp("USER");
      return true;
    }
    if (verb === "restart") {
      this.reset();
      return true;
    }
    if (verb === "scenario") {
      if (!a[0] || a[0] === "list") this.showHelp(SCENARIOS.map((c) => `${c.id} — ${c.title}`).join("\n"));
      else {
        this.launch.preset = a[0];
        this.reset();
      }
      return true;
    }
    if (["world", "north", "south", "overview", "theater"].includes(verb)) {
      const renderer = this.renderer!;
      if (verb === "north" || verb === "south") renderer.camera.hemisphere = verb;
      if (verb === "theater") {
        const name = (a[0] || s.theater).toLowerCase();
        if (name.startsWith("@")) {
          const own = s.world.platforms.filter((p) => p.faction === name.slice(1));
          if (!own.length) throw new Error("UNKNOWN FORCE");
          const places = own.map((p) => platformPosition(p, this.displayTime));
          // Smallest circular longitude interval, so Pacific deployments do not span the wrong side.
          const longs = places.map((p) => (p.lon + 360) % 360).sort((a, b) => a - b);
          let gap = -1,
            start = 0;
          for (let i = 0; i < longs.length; i++) {
            const next = longs[(i + 1) % longs.length] + (i === longs.length - 1 ? 360 : 0);
            if (next - longs[i] > gap) {
              gap = next - longs[i];
              start = next % 360;
            }
          }
          renderer.camera.bounds = [
            start - 5,
            Math.max(-85, Math.min(...places.map((p) => p.lat)) - 5),
            start + 360 - gap + 5,
            Math.min(85, Math.max(...places.map((p) => p.lat)) + 5),
          ];
        } else {
          theaterBounds(name);
          renderer.camera.bounds = undefined;
        }
        await this.controls({ view: "theater", theater: name, screen: "situation" });
      } else
        await this.controls({
          view: verb === "north" || verb === "south" ? "polar" : (verb as GameSession["view"]),
          screen: "situation",
        });
      return true;
    }
    if (verb === "status") {
      const p = s.world.platforms.find((p) => p.id.toLowerCase() === a[0]?.toLowerCase());
      if (!p) throw new Error("UNKNOWN UNIT / units");
      const pos = platformPosition(p, this.displayTime);
      this.showHelp(
        [
          p.id.toUpperCase() + " / " + p.name,
          `OWNER ${p.faction.toUpperCase()} / HOST ${COUNTRIES.get(p.country)?.name || "SEA"}`,
          `ROLE ${p.kind} / AREA ${p.area}`,
          `FORMATION ${p.formation || "INDEPENDENT"}`,
          `ACTIVITY ${platformActivity(p, this.displayTime)}`,
          `${pos.lat.toFixed(2)}, ${pos.lon.toFixed(2)}`,
          `STOCK ${p.stock}`,
          ...s.world.events
            .filter((e) => e.text.includes(p.id))
            .slice(-8)
            .map((e) => e.text),
        ].join("\n"),
      );
      return true;
    }
    this.busy = true;
    const usage = () => {
      throw new Error(`USAGE: ${spec.usage}`);
    };
    try {
      if (verb === "units") {
        if (a.length > 1 || (a[0] && a[0] !== "all" && !FACTIONS.includes(a[0] as (typeof FACTIONS)[number])))
          usage();
        const faction = a[0] || "all";
        this.showHelp(
          [
            `FORCE STATUS / T+${clock(this.displayTime)} / STOCK AT TURN ${s.world.turn}`,
            "",
            ...s.world.platforms
              .filter((p) => faction === "all" || p.faction === faction)
              .map((p) => {
                const at = platformPosition(p, this.displayTime);
                const mission = platformActivity(p, this.displayTime);
                return `${p.id.toUpperCase()}  ${p.name}\n  ${mission.toUpperCase()}  ${p.kind.toUpperCase()}${p.home ? " / HOME " + p.home.toUpperCase() : ""}\n  ${at.lat.toFixed(2)}, ${at.lon.toFixed(2)}  REMAINING ${p.stock}`;
              }),
          ].join("\n"),
        );
      } else if (verb === "view") {
        if (
          a.length < 1 ||
          a.length > 2 ||
          !["world", "polar", "theater", "overview"].includes(a[0]) ||
          false
        )
          usage();
        if (a[1]) {
          theaterBounds(a[1]);
          this.renderer!.camera.bounds = undefined;
        }
        await this.controls({
          view: a[0] as GameSession["view"],
          theater: a[1] || s.theater,
          screen: "situation",
        });
      } else if (verb === "speed") {
        if (a.length !== 1 || !Number.isFinite(Number(a[0])) || Number(a[0]) < 0.25 || Number(a[0]) > 1024)
          usage();
        await this.controls({ speed: Number(a[0]) });
        this.notice(`TIME RATE ${a[0]}×`);
      } else if (verb === "effects") {
        if (a.length !== 1 || !["on", "off"].includes(a[0])) usage();
        await this.controls({ [verb]: a[0] === "on" });
      } else if (verb === "continue") {
        if (a.length) usage();
        this.apply(await this.request("continue"));
        this.resume();
      } else if (verb === "report") {
        if (a.length) usage();
        const full = await this.request("snapshot");
        this.showHelp(this.report(full));
      }
    } finally {
      this.busy = false;
      this.paintChrome();
    }
    return true;
  }
  private finishIfCatalog() {
    if (this.session?.screen === "catalog") this.finishPrinting();
  }
  private report(s = this.session) {
    if (!s) return "WOPR STARTING";
    const w = s.world;
    return [
      `WOPR / END OF TURN ${w.turn} / T+${clock(w.time)}`,
      SCENARIOS.find((c) => c.id === w.scenario)!.title,
      "",
      `CASUALTIES      ${format(w.regions.reduce((n, r) => n + r.casualties, 0))}`,
      `BUILDINGS LOST  ${format(w.regions.reduce((n, r) => n + r.damagedBuildings, 0))}`,
      `AFFECTED km²    ${format(w.regions.reduce((n, r) => n + r.affectedArea, 0))}`,
      `CARRIERS        ${format(w.launched)}`,
      `WINNER          ${w.result?.winner?.toUpperCase() || "NONE"}`,
      "",
      ...Object.entries(w.factions).map(
        ([f, state]) =>
          `${f.toUpperCase()} / ${state.readiness.toUpperCase()} / ${state.phase.toUpperCase()} / ${state.cause}`,
      ),
      "",
      ...(s.search
        ? [
            `${s.search.evaluations} EVALUATIONS / ${s.search.actualRuns} ACTUAL GAMES / ${this.played} PLAYED`,
            ...s.search.results.map(
              (r) =>
                `${r.title} / ${r.candidate.id} / ${r.result.winner?.toUpperCase() || "NONE"} / ${r.cached ? "CACHE" : "SIMULATED"}`,
            ),
            s.search.finished ? "SEARCH COMPLETE. A STRANGE GAME." : "",
          ]
        : []),
      "",
      ...w.events.slice(-40).map((e) => `${clock(e.time)} ${e.text}${e.cause ? " / " + e.cause : ""}`),
    ].join("\n");
  }
  showHelp(content = gameHelp()) {
    this.helpTitle.textContent = content.split("\n")[0];
    this.helpBody.textContent = content;
    this.helpPanel.hidden = false;
    this.paintChrome();
  }
  focus() {
    if (this.session && (this.session.screen !== "situation" || this.session.inputMode === "command"))
      this.enterCommand();
    else this.returnToView();
  }
  enterCommand() {
    if (this.session) this.session.inputMode = "command";
    this.commandNode.focus({ preventScroll: true });
    this.paintChrome();
  }
  returnToView() {
    if (this.session) this.session.inputMode = "observe";
    this.card.focus({ preventScroll: true });
    this.paintChrome();
  }
  handleKey(e: KeyboardEvent) {
    if (!this.focused || e.isComposing || document.activeElement === this.commandNode) return false;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === "c") {
      this.exitApp("SIGINT");
      return true;
    }
    if (e.ctrlKey && k === "z") {
      this.pause();
      this.enterCommand();
      return true;
    }
    if (k === "escape" || (e.ctrlKey && k === "g")) {
      if (!this.helpPanel.hidden) {
        this.helpPanel.hidden = true;
        this.paintChrome();
      } else this.enterCommand();
      return true;
    }
    if (this.session?.screen !== "situation") {
      if (this.session?.screen === "catalog" && k === "enter") {
        this.finishPrinting();
        this.enterCommand();
        return true;
      }
      if (this.session?.screen === "side" && ["1", "2"].includes(k)) {
        this.submit(k);
        return true;
      }
      if (k.length === 1) {
        this.enterCommand();
        this.commandNode.value += e.key;
        return true;
      }
      return false;
    }
    if (k === " ") {
      this.status === "paused" ? this.resume() : this.pause();
      return true;
    }
    if (this.renderer) {
      const c = this.renderer.camera;
      if (k === "p") {
        c.hemisphere = c.hemisphere === "north" ? "south" : "north";
        void this.controls({ view: "polar" });
        return true;
      }
      if (k === "pageup" || k === "pagedown") {
        const names: string[] = [...FACTIONS, ...FACTIONS.map((f) => "@" + f)];
        const i = names.indexOf(this.session.theater as (typeof names)[number]);
        this.submit(`theater ${names[(i + (k === "pageup" ? -1 : 1) + names.length) % names.length]}`);
        return true;
      }
      if (this.session.view === "world") {
        if (
          [
            "arrowleft",
            "a",
            "arrowright",
            "d",
            "arrowup",
            "w",
            "arrowdown",
            "s",
            "+",
            "=",
            "-",
            "0",
          ].includes(k)
        ) {
          if (["arrowleft", "a"].includes(k)) c.lon = wrapLongitude(c.lon - 12 / c.zoom);
          if (["arrowright", "d"].includes(k)) c.lon = wrapLongitude(c.lon + 12 / c.zoom);
          if (["arrowup", "w"].includes(k)) c.lat = Math.min(80, c.lat + 8 / c.zoom);
          if (["arrowdown", "s"].includes(k)) c.lat = Math.max(-80, c.lat - 8 / c.zoom);
          if (k === "+" || k === "=") c.zoom = Math.min(8, c.zoom * 1.25);
          if (k === "-") c.zoom = Math.max(1, c.zoom / 1.25);
          if (k === "0") Object.assign(c, defaultCamera());
          this.redraw();
          return true;
        }
      }
    }
    if (k === "h") {
      this.showHelp();
      return true;
    }
    if (["1", "2", "3", "4"].includes(k)) {
      this.submit(`view ${["world", "polar", "theater", "overview"][Number(k) - 1]}`);
      return true;
    }
    if (k === "[" || k === "]") {
      const rate = this.session.speed;
      const choice =
        k === "]"
          ? rates.find((v) => v > rate) || 1024
          : rates
              .slice()
              .reverse()
              .find((v) => v < rate) || 0.25;
      this.submit(`speed ${choice}`);
      return true;
    }
    if (k === "." && this.status === "paused" && this.session.mode !== "play") {
      void this.advance(true).catch((e) => this.notice(e.message));
      return true;
    }
    if (k === ":") {
      this.enterCommand();
      return true;
    }
    return false;
  }
  pause(reason = "USER") {
    if (this.status !== "running") return;
    this.status = "paused";
    this.notice(`PAUSED / ${reason}`);
    this.paintChrome();
  }
  resume() {
    if (this.status !== "paused") return;
    this.lastTick = performance.now();
    this.status = "running";
    this.paintChrome();
  }
  reset() {
    const epoch = ++this.epoch,
      speed = this.session?.speed ?? 32;
    this.buffered = null;
    this.pending = true;
    void this.request("init", {
      launch: {
        ...this.launch,
        parameters: { ...this.launch.parameters, mode: this.session?.mode || "watch" },
      },
      speed,
    })
      .then((s) => {
        if (epoch !== this.epoch) return;
        this.played = 0;
        this.apply(s);
        this.lastTick = performance.now();
        this.status = this.reduced ? "paused" : "running";
        this.focus();
      })
      .catch((e) => this.fail(e.message))
      .finally(() => {
        if (epoch === this.epoch) {
          this.pending = false;
          this.paintChrome();
        }
      });
  }
  toggleEdit() {
    throw new Error("SCENE EDITING IS AVAILABLE IN RAYTRACE");
  }
  visibility(hidden: boolean) {
    if (hidden && this.status === "running") {
      this.hiddenPause = true;
      this.pause("BACKGROUND");
    } else if (!hidden && this.hiddenPause) {
      this.hiddenPause = false;
      this.resume();
    }
  }
  redraw() {
    if (this.status === "stopped" || !this.session || !this.renderer) return;
    if (this.session.screen === "side") this.renderer.drawSide();
    else if (this.session.screen === "situation")
      this.renderer.draw(this.session.world, this.displayTime, this.session.search);
  }
  notice(message: string) {
    clearTimeout(this.noticeTimer);
    this.noteNode.textContent = message;
    this.noticeTimer = window.setTimeout(() => (this.noteNode.textContent = ""), 5000);
  }
  async snapshot(): Promise<unknown> {
    throw new Error("WOPR DOES NOT USE SAVE FILES");
  }

  enableAudio() {
    this.audio ??= new AudioContext();
    void this.audio.resume();
  }
  disableAudio() {
    void this.audio?.close();
    this.audio = null;
  }
  fail(message: string) {
    if (this.status === "stopped") return;
    this.status = "error";
    this.worker?.terminate();
    this.worker = null;
    for (const r of this.requests.values()) {
      clearTimeout(r.timer);
      r.reject(new Error(message));
    }
    this.requests.clear();
    if (!this.session && this.checkpoint) this.apply(this.checkpoint);
    this.disableAudio();
    this.notice(message);
    this.paintChrome();
    this.enterCommand();
  }
  stop(_reason = "stopped") {
    this.status = "stopped";
    cancelAnimationFrame(this.raf);
    clearTimeout(this.printTimer);
    clearTimeout(this.noticeTimer);
    this.worker?.terminate();
    this.worker = null;
    for (const r of this.requests.values()) {
      clearTimeout(r.timer);
      r.reject(new Error("WOPR STOPPED"));
    }
    this.requests.clear();
    this.renderer?.destroy();
    this.resizeObserver.disconnect();
    this.motion.removeEventListener("change", this.motionChanged);
    this.disableAudio();
    this.card.remove();
  }
  exitApp(_reason = "command") {
    this.stop();
    this.callbacks.line(`simula wargames · ${this.launch.preset}: 已退出`, "term-line term-dim");
    this.changed();
    this.callbacks.input.focus({ preventScroll: true });
    this.callbacks.scrollToEnd();
  }
}
