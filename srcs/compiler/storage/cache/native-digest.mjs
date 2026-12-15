import crypto from "node:crypto";

/** The input already exists as one captured byte view/string. Avoid allocating
 * a streaming Hash wrapper for every tiny content-addressed node. Keep the
 * streaming fallback for exported CLI runtimes predating the one-shot API. */
export function createDigest(runtime) {
  return typeof runtime.hash === "function"
    ? (value) => runtime.hash("sha256", value, "hex")
    : (value) => runtime.createHash("sha256").update(value).digest("hex");
}

export const digest = createDigest(crypto);
