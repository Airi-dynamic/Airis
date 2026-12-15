/** Pure projection/validation rules; no Markdown, filesystem or presentation. */
function member(value: unknown, key: string, message: string): unknown {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) throw Error(message);
  return (value as Record<string, unknown>)[key];
}
export function projectExampleJson(value: unknown, pointer: string, fields?: string): unknown {
  if (pointer && !pointer.startsWith("/")) throw Error("invalid example JSON pointer: " + pointer);
  for (const part of pointer.split("/").slice(1)) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    value = member(value, key, "missing example JSON pointer: " + pointer);
  }
  if (!fields) return value;
  return Object.fromEntries(
    fields.split(",").map((key) => [key, member(value, key, "missing example field: " + key)]),
  );
}
export function exampleAssetText(inputs: unknown, asset: string): string {
  const input = member(inputs, asset, "undeclared example dependency: " + asset);
  if (!input || typeof input !== "object") throw Error("invalid example input: " + asset);
  const record = input as Record<string, unknown>;
  if (record.present === false && typeof record.error === "string" && record.error) throw Error(record.error);
  if (record.present !== true || typeof record.text !== "string")
    throw Error("invalid example input: " + asset);
  return record.text;
}
export function validateExampleValue(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error("example asset and excerpt differ; run make examples ACTION=format and review explanations");
}
