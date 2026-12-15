/** Scenario metadata is deliberately independent of the large geographic atlas.
 * Terminal help and completion may use it without loading the game model. */
import type { FactionId } from "./geography";

export interface ScenarioSpec {
  id: string;
  title: string;
  initiator: FactionId;
  opponent: FactionId;
  regions: FactionId[];
  escalation: number;
  focus: string;
  trigger?: string;
}
export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    id: "us-first-strike",
    title: "U.S. FIRST STRIKE",
    initiator: "usa",
    opponent: "ussr",
    regions: ["uk", "france"],
    escalation: 3,
    focus: "north-america",
  },
  {
    id: "ussr-first-strike",
    title: "USSR FIRST STRIKE",
    initiator: "ussr",
    opponent: "usa",
    regions: ["france", "uk"],
    escalation: 3,
    focus: "soviet-union",
  },
  {
    id: "nato-warsaw",
    title: "NATO / WARSAW PACT",
    trigger: "CENTRAL EUROPE GARRISON ALERT — ALLIANCE INTERVENTION",
    initiator: "usa",
    opponent: "ussr",
    regions: ["usa", "ussr"],
    escalation: 4,
    focus: "europe",
  },
  {
    id: "far-east",
    title: "FAR EAST STRATEGY",
    initiator: "china",
    opponent: "usa",
    regions: ["ussr", "usa"],
    escalation: 4,
    focus: "east-asia",
  },
  {
    id: "escalation",
    title: "US USSR ESCALATION",
    initiator: "usa",
    opponent: "ussr",
    regions: ["uk", "france", "china", "usa"],
    escalation: 7,
    focus: "world",
  },
  {
    id: "middle-east",
    title: "MIDDLE EAST WAR",
    trigger: "MIDDLE EAST REGIONAL EXCHANGE — OVERSEAS FORCE ALERT",
    initiator: "israel",
    opponent: "uk",
    regions: ["usa", "ussr", "france"],
    escalation: 5,
    focus: "middle-east",
  },
  {
    id: "ussr-china",
    title: "USSR CHINA ATTACK",
    initiator: "ussr",
    opponent: "china",
    regions: ["usa", "uk", "france"],
    escalation: 4,
    focus: "east-asia",
  },
  {
    id: "south-asia",
    title: "INDIA PAKISTAN WAR",
    trigger: "INDIA / PAKISTAN REGIONAL INCIDENT — CHINESE / SOVIET INTERVENTION",
    initiator: "china",
    opponent: "ussr",
    regions: ["usa", "ussr", "israel"],
    escalation: 6,
    focus: "south-asia",
  },
];
