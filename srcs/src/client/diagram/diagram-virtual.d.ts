declare module "virtual:diagram-worker-source" {
  const source: string | { encoding: "gzip-base64-v1"; bytes: number; data: string };
  export default source;
}
