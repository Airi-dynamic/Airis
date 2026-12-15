import { ATLAS, COUNTRIES, HOME_COUNTRIES, REGION_BY_CITY, REGION_INDEX, type FactionId } from "./geography";
import { ecef, groundPoint, type GeoPoint } from "./motion";
import type { Platform } from "./model";
/** Historical roles/operating regions, authored game formations. Not a military-site directory. */
export const DEPLOYMENT_COUNTS: Record<FactionId, number[]> = {
  usa: [28, 64, 32, 32, 8, 32, 16, 30, 8],
  ussr: [24, 56, 32, 32, 4, 24, 12, 28, 8],
  uk: [8, 16, 8, 8, 2, 8, 4, 0, 2],
  france: [8, 16, 8, 6, 2, 8, 4, 6, 2],
  china: [10, 20, 4, 8, 0, 6, 4, 12, 4],
  israel: [4, 8, 0, 0, 0, 2, 2, 0, 2],
  "south-africa": [3, 6, 0, 0, 0, 2, 2, 0, 1],
};
export const PLATFORM_KINDS = [
  "airbase",
  "bomber",
  "sub",
  "attack-sub",
  "carrier",
  "escort",
  "supply",
  "silo",
  "command",
] as const;
export type PlatformKind = (typeof PLATFORM_KINDS)[number];
export const OPERATING_AREAS: Record<string, [number, number, number, number]> = {
  "north-atlantic": [-42, 40, -28, 54],
  "norwegian-sea": [-5, 65, 10, 72],
  "western-pacific": [145, 25, 163, 37],
  "eastern-pacific": [-145, 22, -128, 36],
  mediterranean: [16, 34, 27, 35],
  "indian-ocean": [65, -12, 84, -4],
  "south-atlantic": [-25, -22, -9, -36],
  "south-pacific": [-150, -25, -130, -38],
  arctic: [35, 76, 75, 79],
  "south-china-sea": [113, 12, 118, 17],
};
const AREAS: Record<FactionId, string[]> = {
  usa: [
    "north-atlantic",
    "western-pacific",
    "eastern-pacific",
    "mediterranean",
    "indian-ocean",
    "south-pacific",
  ],
  ussr: ["norwegian-sea", "arctic", "western-pacific", "mediterranean", "indian-ocean", "south-atlantic"],
  uk: ["north-atlantic", "norwegian-sea", "south-atlantic"],
  france: ["north-atlantic", "mediterranean", "indian-ocean", "south-pacific"],
  china: ["south-china-sea", "western-pacific"],
  israel: ["mediterranean"],
  "south-africa": ["south-atlantic", "indian-ocean"],
};
const HOSTS: Record<FactionId, RegExp> = {
  usa: /United States|United Kingdom|Japan|Italy|Federal Republic|Australia/,
  ussr: /Soviet|Russia|German Democratic|Poland|Cuba|Mongolia/,
  uk: /United Kingdom|Cyprus/,
  france: /France/,
  china: /China/,
  israel: /Israel/,
  "south-africa": /South Africa/,
};
export function createDeployments(scale: number): Platform[] {
  const units: Platform[] = [];
  for (const faction of Object.keys(DEPLOYMENT_COUNTS) as FactionId[]) {
    const homeCities = ATLAS.cities.filter((c) => c.country === HOME_COUNTRIES[faction]);
    const hosts = ATLAS.cities.filter((c) => HOSTS[faction].test(COUNTRIES.get(c.country)?.name || ""));
    let index = 0;
    for (let k = 0; k < PLATFORM_KINDS.length; k++)
      for (let n = 0; n < DEPLOYMENT_COUNTS[faction][k]; n++) {
        const kind = PLATFORM_KINDS[k],
          id = `${faction}-p${++index}`;
        const naval = ["sub", "attack-sub", "carrier", "escort", "supply"].includes(kind);
        const airbases = units.filter((u) => u.faction === faction && u.kind === "airbase");
        const home = kind === "bomber" ? airbases[n % airbases.length] : null;
        const cities = kind === "airbase" ? hosts : homeCities;
        const city = cities[(n * 17 + k * 11) % cities.length];
        const area = AREAS[faction][n % AREAS[faction].length];
        const lane = OPERATING_AREAS[area];
        const origin: GeoPoint = naval
          ? { lon: lane[0] + (n % 4) * 0.3, lat: lane[1] + (n % 3) * 0.2 }
          : home
            ? { lon: home.lon, lat: home.lat }
            : { lon: city.lon, lat: city.lat };
        const patrol: GeoPoint[] = naval
          ? [origin, { lon: lane[2], lat: lane[3] }]
          : kind === "bomber"
            ? [
                origin,
                {
                  lon: ((origin.lon + (n % 2 ? 12 : -12) + 540) % 360) - 180,
                  lat: Math.max(-65, Math.min(75, origin.lat + (n % 2 ? 5 : -5))),
                },
              ]
            : [];
        const stock =
          (["silo", "sub", "bomber"].includes(kind)
            ? faction === "usa" || faction === "ussr"
              ? 18
              : faction === "uk" || faction === "france" || faction === "china"
                ? 8
                : 3
            : 0) * scale;
        const group = naval ? `${faction}-${area}-group${n % 2}` : null;
        units.push({
          id,
          faction,
          country: home?.country || city.country,
          name: `${faction.toUpperCase()} ${kind === "carrier" && faction === "ussr" ? "AVIATION CRUISER" : kind === "bomber" && ["uk", "israel", "south-africa"].includes(faction) ? "THEATER AIRCRAFT" : kind.toUpperCase()} ${n + 1}`,
          kind,
          home: home?.id || null,
          formation: group,
          area: naval ? area : COUNTRIES.get(home?.country || city.country)!.name,
          activity: [
            { time: 0, state: patrol.length ? "patrol" : "ready", reason: "INITIAL DEPLOYMENT / " + area },
          ],
          mission: patrol.length ? "patrol" : "ready",
          patrolSeconds: naval ? 2400 : 720,
          patrolOffset: naval ? (n % 2) * 120 : n % 3 === 0 ? (n % 7) * 61 : 0,
          returnAt: null,
          returnOrigin: null,
          lostAt: null,
          lostPosition: null,
          position: ecef(origin),
          integrity: 100,
          stock,
          initialStock: stock,
          capacity: stock ? Math.ceil(stock * 0.35) : 0,
          ready: 0,
          region: home?.region ?? REGION_INDEX.get(REGION_BY_CITY.get(city.id)!)!,
          ...origin,
          patrol,
          positionHistory: [{ time: 0, ...origin }],
        });
      }
  }
  for (const p of units) {
    if (p.patrol.length) {
      const phase = p.patrolOffset / p.patrolSeconds;
      const pos = groundPoint(p.patrol[0], p.patrol[1], phase);
      p.lon = pos.lon;
      p.lat = pos.lat;
      p.position = ecef(pos, p.kind === "bomber" ? 10 : 0);
      p.positionHistory = [{ time: 0, ...pos }];
    }
  }
  return units;
}
