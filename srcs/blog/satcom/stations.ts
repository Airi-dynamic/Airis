// Fictional ground terminals placed near these cities. Coordinates are degrees.
export const sites = [
  { code: "LAX", name: "Los Angeles", lon: -118.24, lat: 34.05 },
  { code: "SHA", name: "Shanghai", lon: 121.47, lat: 31.23 },
  { code: "SCL", name: "Santiago", lon: -70.67, lat: -33.45 },
  { code: "MAD", name: "Madrid", lon: -3.7, lat: 40.42 },
  { code: "CPT", name: "Cape Town", lon: 18.42, lat: -33.93 },
  { code: "PER", name: "Perth", lon: 115.86, lat: -31.95 },
];

export function groundDistance(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((a.lon - b.lon) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}
