import {
  commandHelp,
  commandUsage,
  completionToken,
  type CommandSpec,
  type Candidate,
} from "../portal/terminal/command-assist";
import { FACTIONS, COUNTRIES } from "./geography";
import { SCENARIOS, type WorldState } from "./model";
import { FORCE_COLORS } from "./visual";
export const GAME_LIST = [
  "FALKEN'S MAZE",
  "BLACK JACK",
  "GIN RUMMY",
  "HEARTS",
  "BRIDGE",
  "CHECKERS",
  "CHESS",
  "POKER",
  "FIGHTER COMBAT",
  "GUERRILLA ENGAGEMENT",
  "DESERT WARFARE",
  "AIR-TO-GROUND ACTIONS",
  "THEATERWIDE TACTICAL WARFARE",
  "THEATERWIDE BIOTOXIC AND CHEMICAL WARFARE",
  "GLOBAL THERMONUCLEAR WAR",
];
const specs: CommandSpec[] = [
  { name: "world", description: "GLOBAL BOARD / ARROWS PAN / + − ZOOM" },
  { name: "north", description: "NORTH POLAR HEMISPHERE" },
  { name: "south", description: "SOUTH POLAR HEMISPHERE" },
  {
    name: "theater",
    description: "FOCUS COUNTRY OR FORCE DEPLOYMENTS",
    args: [
      {
        name: "country|@force",
        description: "Country name shows home geography; @usa shows American deployments",
        default: "north-america",
        optional: true,
      },
    ],
    examples: ["theater france", "theater @usa"],
  },
  { name: "overview", description: "SYNCHRONIZED WORLD / NORTH AMERICA / SOVIET UNION" },
  {
    name: "speed",
    description: "SET USER TIME RATE",
    args: [
      { name: "rate", description: "Simulated seconds per real second", min: 0.25, max: 1024, default: 32 },
    ],
    examples: ["speed 64"],
  },
  {
    name: "units",
    description: "DEPLOYED AIR / SEA / LAND FORCE ROSTER",
    args: [
      {
        name: "force",
        description: "Owning country, including its overseas deployments",
        optional: true,
        default: "all",
        values: [
          { value: "all", description: "All deployed units" },
          ...FACTIONS.map((value) => ({ value, description: FORCE_COLORS[value].label })),
        ],
      },
    ],
  },
  {
    name: "status",
    description: "UNIT ACTIVITY / FORMATION / OBSERVED POSITION",
    args: [{ name: "unit", description: "Unit identifier from units" }],
  },
  {
    name: "scenario",
    description: "LIST SCENARIOS OR START A NEW MATCH; KEEP RATE",
    args: [
      {
        name: "name",
        description: "Scenario to run",
        default: "list",
        optional: true,
        values: [
          { value: "list", description: "List available scenarios" },
          ...SCENARIOS.map((s) => ({ value: s.id, description: s.title })),
        ],
      },
    ],
  },
  { name: "pause", description: "FREEZE PRESENTATION AND PREFETCH" },
  { name: "resume", description: "CONTINUE AT THE CURRENT RATE" },
  { name: "restart", aliases: ["reset"], description: "RESTART CURRENT SCENARIO; KEEP RATE" },
  { name: "exit", aliases: ["q", "quit", "stop"], description: "TERMINATE WOPR AND RETURN TO TERMINAL" },
  {
    name: "help",
    description: "COMMAND REFERENCE",
    args: [{ name: "command", description: "Command name", optional: true }],
  },
  { name: "legend", description: "OWNERSHIP COLORS / UNIT SYMBOLS" },
  {
    name: "view",
    description: "COMPATIBILITY: view world|polar|theater [region]|overview",
    args: [
      { name: "view", description: "Board" },
      { name: "region", description: "Theater", optional: true },
    ],
  },
  {
    name: "effects",
    description: "TRACK HEAD EMPHASIS",
    args: [
      {
        name: "state",
        description: "Emphasize moving track heads",
        values: [
          { value: "on", description: "Bright heads" },
          { value: "off", description: "Reduced emphasis" },
        ],
      },
    ],
  },
  { name: "continue", description: "EVALUATE ANOTHER 512 JOSHUA CANDIDATES" },
  { name: "report", description: "END-OF-TURN LOSSES AND CAUSAL DECISION RECORD" },
];
export const GAME_COMMANDS = specs.map((c) => ({ ...c, usage: commandUsage(c) }));
export const resolveGameCommand = (name: string) =>
  GAME_COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
export function gameHelp(name?: string) {
  if (name) {
    const c = resolveGameCommand(name);
    if (!c) throw new Error("UNKNOWN COMMAND / help");
    return commandHelp(c);
  }
  return [
    "WOPR COMMAND REFERENCE",
    "",
    ...GAME_COMMANDS.map((c) => `${c.usage}  ${c.description}`),
    "",
    "Esc / Ctrl+G COMMAND ↔ VIEW · ↑/↓ SELECT · Tab ACCEPT · → PREDICTION",
    "Space PAUSE · 1–4 VIEWS · P NORTH/SOUTH · PageUp/Down COUNTRY",
    "ARROWS / WASD PAN WORLD · + / − ZOOM · 0 RESET CAMERA",
    "[ / ] RATE · H HELP · Ctrl+C EXIT",
    "COLON PREFIX OPTIONAL. TIME RATE NEVER CHANGES AUTOMATICALLY.",
  ].join("\n");
}
export function gameCandidates(text: string, cursor: number, world?: WorldState): Candidate[] {
  const t = completionToken(text, cursor),
    verb = t.tokens[0]?.value.replace(/^:/, "").toLowerCase();
  if (t.index === 0)
    return GAME_COMMANDS.flatMap((c) =>
      [c.name, ...(c.aliases || [])].map((value) => ({ value, description: c.description })),
    );
  const spec = resolveGameCommand(verb || "");
  if (spec?.name === "help") return GAME_COMMANDS.map((c) => ({ value: c.name, description: c.description }));
  if (spec?.name === "theater" || spec?.name === "view")
    return [
      ...(spec.name === "view"
        ? ["world", "polar", "theater", "overview"].map((value) => ({ value, description: "Situation view" }))
        : []),
      ...Array.from(COUNTRIES.values()).map((c) => ({
        value: c.name.toLowerCase(),
        description: `COUNTRY / ${c.name}`,
      })),
      ...FACTIONS.map((value) => ({ value, description: `COUNTRY / ${FORCE_COLORS[value].label}` })),
      ...FACTIONS.map((value) => ({
        value: "@" + value,
        description: `FORCE DEPLOYMENTS / ${FORCE_COLORS[value].label}`,
      })),
    ];
  if (spec?.name === "status")
    return (world?.platforms || []).map((p) => ({
      value: p.id,
      description: `${p.name} / ${p.area} / ${p.mission}`,
    }));
  if (spec?.name === "speed")
    return [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].map((value) => ({
      value: String(value),
      description: `${value} simulated seconds / real second${value === 32 ? " / DEFAULT" : ""}`,
    }));
  return [...(spec?.args?.[t.index - 1]?.values || [])];
}
export const forceLegend = () =>
  [
    "FORCE COLORS / ORIGIN OF LAUNCH",
    "",
    ...Object.values(FORCE_COLORS).map((f) => f.label),
    "",
    "DOT CITY · TRIANGLE BASE · GROUPED BARS SILO",
    "STAR COMMAND · RUNWAY AIR BASE · AIRCRAFT BOMBER · HULL SSBN",
    "",
    "TRAIL / HEAD / IMPACT SHARE THE LAUNCHING FORCE COLOR.",
    "OLD MARKS DIM TO A VISIBLE FLOOR AND REMAIN UNTIL RESET.",
  ].join("\n");
