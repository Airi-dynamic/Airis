import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { SEED_FRAME_MAGIC } from "../../../src/shared/search/seed-frame.mjs";
import { seedChunkPlan, seedChunkPlanAfterEdit } from "./seed-chunk-plan.mjs";

// A process-local accelerator, never a cache receipt. Every frame is still
// hashed and committed through the ordinary immutable payload path. This cap
// keeps one giant page's chunks but cannot grow with the number of documents.
const CACHE_LIMIT = 12 * 2 ** 20;
const LEVEL = 6;
const chunks = new Map();
let cacheBytes = 0;
let recentSeed = null;
const RETAIN_RAW_LIMIT = 32 * 2 ** 20;

export function encodeSeedFrame(raw) {
  const plan = recentSeed ? seedChunkPlanAfterEdit(raw, recentSeed.raw, recentSeed.plan) : seedChunkPlan(raw);
  const ranges = plan.ranges;
  const oldRanges =
    recentSeed && plan.changedStart !== undefined
      ? new Map(recentSeed.plan.ranges.map((range, index) => [`${range[0]}:${range[1]}`, index]))
      : null;
  const packed = [];
  let reused = 0,
    directReused = 0,
    hashedBytes = 0,
    dataBytes = 0;
  for (const [from, to] of ranges) {
    const body = raw.subarray(from, to);
    const oldIndex = oldRanges?.get(
      from >= plan.changedEnd ? `${from - plan.delta}:${to - plan.delta}` : `${from}:${to}`,
    );
    let compressed =
      oldIndex !== undefined && (to <= plan.changedStart || from >= plan.changedEnd)
        ? recentSeed.packed[oldIndex]
        : null;
    if (compressed) {
      reused++;
      directReused++;
    } else {
      hashedBytes += body.length;
      const key = `${LEVEL}:${createHash("sha256").update(body).digest("hex")}`;
      compressed = chunks.get(key);
      if (compressed) {
        chunks.delete(key);
        chunks.set(key, compressed);
        reused++;
      } else {
        compressed = gzipSync(body, { level: LEVEL });
        chunks.set(key, compressed);
        cacheBytes += compressed.length;
        while (cacheBytes > CACHE_LIMIT) {
          const oldest = chunks.keys().next().value;
          const removed = chunks.get(oldest);
          chunks.delete(oldest);
          cacheBytes -= removed.length;
        }
      }
    }
    packed.push(compressed);
    dataBytes += compressed.length;
  }
  const header = SEED_FRAME_MAGIC.length + 8,
    frame = Buffer.allocUnsafe(header + ranges.length * 8 + dataBytes);
  frame.write(SEED_FRAME_MAGIC, 0, "ascii");
  frame.writeUInt32LE(raw.length, SEED_FRAME_MAGIC.length);
  frame.writeUInt32LE(ranges.length, SEED_FRAME_MAGIC.length + 4);
  let offset = header + ranges.length * 8;
  for (let i = 0; i < ranges.length; i++) {
    const at = header + i * 8;
    frame.writeUInt32LE(packed[i].length, at);
    frame.writeUInt32LE(ranges[i][1] - ranges[i][0], at + 4);
    packed[i].copy(frame, offset);
    offset += packed[i].length;
  }
  recentSeed = raw.length <= RETAIN_RAW_LIMIT ? { raw: Buffer.from(raw), plan, packed } : null;
  return {
    bytes: frame,
    chunks: ranges.length,
    reused,
    scannedBytes: plan.scannedBytes,
    comparedBytes: plan.comparedBytes,
    joined: plan.joined,
    directReused,
    hashedBytes,
  };
}
