import type { SiteCommand } from "../../src/client/portal/portal-command-registry";

const english = (text: string) => ({ zh: text, en: text, jp: text });
export const satcomUsage =
  "satcom | satcom connect | satcom [-d 1..6] (--ping | --show-device) | satcom -d N --rotate DEGREES";
export const siteCommands = [
  {
    name: "satcom",
    group: "lab",
    usage: satcomUsage,
    description: english(
      "Open the antenna terminal. Use connect to replay acquisition, draw 2 to select a dish, rotate 45 to slew and exit to return.",
    ),
    examples: [
      "satcom",
      "satcom connect",
      "satcom --ping",
      "satcom --show-device",
      "satcom -d 2 --rotate 45",
      "satcom -d 2 --rotate -45",
    ],
    commonExamples: true,
    completion: {
      seeds: [
        {
          value: "connect",
          kind: "arg",
          description: english("Acquire and keep tracking in this terminal"),
        },
        {
          value: "--ping",
          kind: "opt",
          description: english("Scan and acquire"),
        },
        {
          value: "--show-device",
          kind: "opt",
          description: english("Inspect and hold"),
        },
        {
          value: "-d",
          kind: "opt",
          description: english("Select antenna 1–6"),
        },
        {
          value: "--rotate",
          kind: "opt",
          description: english("Relative rotation (degrees)"),
        },
      ],
    },
    async run(args, append, connect) {
      if (args.length === 1 && args[0] === "connect") return connect();
      const { runSatcom } = await import("./console");
      return runSatcom(args, append, connect);
    },
  },
] as const satisfies readonly SiteCommand[];
