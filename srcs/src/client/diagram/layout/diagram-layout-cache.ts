import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import {
  readPersistentResourceBytes,
  writePersistentResourceBytes,
  validDigestAsync,
} from "../../search/index/cache";

/** Derivations share the reader's bounded persistent resource cache. The
 * identity contains the actual Worker program and all measured layout input;
 * the envelope independently verifies stored output before reuse. */
export async function cachedDiagramPartition<T>(input: unknown, compute: () => Promise<T>): Promise<T> {
  const identity = portableIndexCodec.keyOf("diagram-partition/1", input),
    key = "diagram-partition:" + identity;
  const cached = await readPersistentResourceBytes(key);
  if (cached) {
    try {
      const envelope = JSON.parse(portableIndexCodec.decode(cached));
      if (
        envelope.version === 1 &&
        envelope.identity === identity &&
        typeof envelope.body === "string" &&
        typeof envelope.digest === "string" &&
        /^[a-f0-9]{64}$/u.test(envelope.digest) &&
        (await validDigestAsync(portableIndexCodec.utf8(envelope.body), envelope.digest))
      )
        return JSON.parse(envelope.body) as T;
    } catch {
      /* A retired or incomplete derivation is recomputed. */
    }
  }
  const value = await compute(),
    body = portableIndexCodec.canonical(value);
  await writePersistentResourceBytes(
    key,
    portableIndexCodec.utf8(
      JSON.stringify({
        version: 1,
        identity,
        body,
        digest: portableIndexCodec.digest(body),
      }),
    ),
  );
  return value;
}
