/** Production preparation for one optional cached arithmetic artifact. */
import { access, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  nativeAreaSource,
  nativeAreaFlags,
  nativeAreaSupported,
  nativeAreaKernel,
  nativeAreaBindingFile,
  refreshNativeAreaKernel,
} from "../compiler/minimap/raster/native-area-kernel.mjs";
let preparation;
export function prepareNativeAreaKernel({ signal, onUnavailable = () => {} } = {}) {
  return (preparation ??= (async () => {
    signal?.throwIfAborted();
    if (!nativeAreaSupported()) return false;
    if (nativeAreaKernel) return true;
    let temporary;
    try {
      const candidates = [
        process.env.AIRI_NODE_INCLUDE,
        path.resolve(path.dirname(process.execPath), "../include/node"),
        "/usr/include/node",
      ].filter(Boolean);
      let include;
      for (const candidate of candidates)
        try {
          await access(path.join(candidate, "node_api.h"));
          include = candidate;
          break;
        } catch {}
      if (!include) throw Error("Node-API headers unavailable");
      const output = nativeAreaBindingFile();
      temporary = output + "." + process.pid + "." + randomUUID() + ".tmp";
      await mkdir(path.dirname(output), { recursive: true });
      signal?.throwIfAborted();
      const child = spawn(
        process.env.CXX || "c++",
        [
          ...nativeAreaFlags,
          ...(process.platform === "darwin"
            ? ["-bundle", "-undefined", "dynamic_lookup"]
            : ["-shared", "-fPIC"]),
          "-I" + include,
          nativeAreaSource,
          "-o",
          temporary,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let diagnostic = "";
      child.stderr.on("data", (bytes) => {
        if (diagnostic.length < 8192) diagnostic += bytes.toString();
      });
      // The small toolchain operation owns its children until normal completion.
      // Cancellation waits for it rather than leaving a detached compiler child.
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      signal?.throwIfAborted();
      if (code !== 0) throw Error("native area compiler exited " + code + ": " + diagnostic.trim());
      await rename(temporary, output);
      temporary = null;
      if (!refreshNativeAreaKernel()) throw Error("compiled native area binding is unavailable");
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      onUnavailable(error);
      return false;
    } finally {
      if (temporary) await rm(temporary, { force: true }).catch(onUnavailable);
    }
  })());
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await prepareNativeAreaKernel({
    onUnavailable: (error) => console.warn("[native-area] portable arithmetic: " + error.message),
  });
