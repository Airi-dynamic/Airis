import raw from "../../../../config/public/atlas.json";
import { distance, type GeoPoint } from "./motion";
export const FACTIONS = ["usa", "ussr", "uk", "france", "china", "israel", "south-africa"] as const;
export const HOME_COUNTRIES: Record<(typeof FACTIONS)[number], string> = {
  usa: "2",
  ussr: "365",
  uk: "200",
  france: "220",
  china: "710",
  israel: "666",
  "south-africa": "560",
};
export type FactionId = (typeof FACTIONS)[number];
export type Point = [number, number];
export interface Country {
  id: string;
  name: string;
  capital: string;
  center: Point;
  bounds: [number, number, number, number];
  polygons: Point[][][];
}
export interface City extends GeoPoint {
  continent: string;
  id: string;
  name: string;
  country: string;
  rank: number;
  capital: boolean;
}
export interface Border {
  owners: string[];
  world: Point[];
  detail: Point[];
}
export const ATLAS = raw as unknown as {
  epoch: string;
  countries: Country[];
  cities: City[];
  arcs: Border[];
  coasts: { world: Point[]; detail: Point[] }[];
  lakes: { name: string; world: Point[]; detail: Point[] }[];
};
export const COUNTRIES = new Map(ATLAS.countries.map((c) => [c.id, c]));
export const CITY_BY_ID = new Map(ATLAS.cities.map((c) => [c.id, c]));
export function continent(p: City): string {
  return p.continent;
}
export function affiliation(c: Pick<City, "country">): FactionId | null {
  return FACTIONS.find((f) => HOME_COUNTRIES[f] === c.country) || null;
}
export interface RegionGeometry extends GeoPoint {
  id: string;
  country: string;
  faction: FactionId | null;
  continent: string;
  name: string;
  cityIds: string[];
  polygon: Point[];
  cells: GeoPoint[];
  area: number;
}
export const REGION_BY_CITY = new Map<string, string>();
export const REGIONS: RegionGeometry[] = (() => {
  const groups = new Map<string, City[]>();
  for (const c of ATLAS.cities) {
    const id = `${c.country}/${Math.floor((c.lon + 180) / 4)}/${Math.floor((c.lat + 90) / 4)}`;
    const g = groups.get(id) || [];
    g.push(c);
    groups.set(id, g);
    REGION_BY_CITY.set(c.id, id);
  }
  return [...groups].map(([id, cities]) => {
    const lon = cities.reduce((n, c) => n + c.lon, 0) / cities.length,
      lat = cities.reduce((n, c) => n + c.lat, 0) / cities.length;
    const dx = Math.max(0.6, ...cities.map((c) => Math.abs(c.lon - lon) + 0.3)),
      dy = Math.max(0.45, ...cities.map((c) => Math.abs(c.lat - lat) + 0.2));
    const cells = Array.from({ length: 16 }, (_, i) => ({
      lon: lon + ((((i % 4) + 0.5) / 4) * 2 - 1) * dx,
      lat: lat + ((Math.floor(i / 4) + 0.5) / 4) * 2 * dy - dy,
    }));
    const polygon: Point[] = [
      [lon - dx, lat - dy],
      [lon + dx, lat - dy],
      [lon + dx, lat + dy],
      [lon - dx, lat + dy],
      [lon - dx, lat - dy],
    ];
    return {
      id,
      lon,
      lat,
      country: cities[0].country,
      faction: affiliation(cities[0]),
      continent: continent(cities[0]),
      name: cities[0].name,
      cityIds: cities.map((c) => c.id),
      polygon,
      cells,
      area:
        distance({ lon: lon - dx, lat }, { lon: lon + dx, lat }) *
        distance({ lon, lat: lat - dy }, { lon, lat: lat + dy }),
    };
  });
})();
export const REGION_INDEX = new Map(REGIONS.map((r, i) => [r.id, i]));
const grid = new Map<string, number[]>();
REGIONS.forEach((r, i) => {
  const key = `${Math.floor((r.lon + 180) / 6)}/${Math.floor((r.lat + 90) / 6)}`;
  const a = grid.get(key) || [];
  a.push(i);
  grid.set(key, a);
});
export function nearbyRegions(p: GeoPoint, radius: number): number[] {
  const found: number[] = [],
    dy = radius / 111 + 5,
    dx = Math.min(180, dy / Math.max(0.08, Math.cos((p.lat * Math.PI) / 180)));
  const seen = new Set<number>();
  for (
    let y = Math.max(0, Math.floor((p.lat - dy + 90) / 6));
    y <= Math.min(29, Math.floor((p.lat + dy + 90) / 6));
    y++
  )
    for (let x = Math.floor((p.lon - dx + 180) / 6); x <= Math.floor((p.lon + dx + 180) / 6); x++)
      for (const i of grid.get(`${((x % 60) + 60) % 60}/${y}`) || []) {
        if (!seen.has(i)) {
          seen.add(i);
          if (distance(p, REGIONS[i]) < radius + 400) found.push(i);
        }
      }
  return found;
}
export function findCities(query: string): City[] {
  const q = query.trim().toLowerCase();
  const exact = ATLAS.cities.filter((c) => c.id === query || c.name.toLowerCase() === q);
  return exact.length ? exact : ATLAS.cities.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 30);
}
