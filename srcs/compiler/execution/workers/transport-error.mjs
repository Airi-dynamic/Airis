/** Errors can contain whole-document before/after IR. Keep that data out of
 * IPC/socket frames: an oversized failure must not hide the actual cause or
 * allocate repeated multi-megabyte JSON strings in every coordinator. */
import { serializeError } from "../diagnostics.mjs";

export function serializeTransportError(error) {
  let characters = 256 * 1024,
    labels = 32 * 1024,
    nodes = 4096,
    entries = 8192;
  const identityFields = new Set(["name", "code", "stage", "file", "path", "syscall"]);
  const active = new Set();
  const text = (value) => {
    const limit = Math.min(16 * 1024, Math.max(0, characters));
    characters -= Math.min(limit, value.length);
    return value.length <= limit
      ? value
      : value.slice(0, limit) + `… [truncated ${value.length - limit} characters]`;
  };
  const bounded = (value, depth = 0, field) => {
    if (typeof value === "string") {
      if (identityFields.has(field) && value.length <= 1024 && labels >= value.length) {
        labels -= value.length;
        return value;
      }
      return text(value);
    }
    if (value === null || typeof value !== "object") return value;
    if (--nodes < 0 || depth > 16) return "[truncated diagnostic structure]";
    if (active.has(value)) return "[circular diagnostic detail]";
    active.add(value);
    let result;
    if (Array.isArray(value)) {
      result = [];
      for (const item of value) {
        if (result.length === 64 || --entries < 0) break;
        result.push(bounded(item, depth + 1));
      }
      if (value.length > result.length) result.push(`[truncated ${value.length - result.length} items]`);
    } else {
      result = {};
      let count = 0;
      for (const key of Object.keys(value)) {
        if (count++ === 128 || --entries < 0) {
          result.transportTruncated = true;
          break;
        }
        // Structural field names must survive exhaustion of the text budget;
        // otherwise even name/message/code become undecodable diagnostics.
        if (key.length > 128) {
          result.transportTruncated = true;
          continue;
        }
        Object.defineProperty(result, key, {
          value: bounded(value[key], depth + 1, key),
          enumerable: true,
          configurable: true,
        });
      }
    }
    active.delete(value);
    return result;
  };
  return bounded(serializeError(error));
}
