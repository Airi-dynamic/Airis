import { deserializeError } from "../execution/diagnostics.mjs";
/** Lightweight local service discovery; importing this module never loads the compiler. */
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
export const serviceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const ignored = new Set([
  "AIRI_COMPILER_REPORT",
  "AIRI_COMPILER_TIMELINE",
  "AIRI_COMPILER_GC_TIMELINE",
  "AIRI_COMPILER_CHILD_REGISTRY",
  "AIRI_COMPILER_RESOURCES",
  "AIRI_COMPILER_PERSISTENT",
  "AIRI_COMPILER_SERVICE_LOCKED",
]);
export async function serviceLocation(root = serviceRoot, env = process.env) {
  root = await realpath(root);
  const identity = hash(
    JSON.stringify([
      root,
      process.execPath,
      process.version,
      Object.entries(env)
        .filter(
          ([k]) =>
            (k.startsWith("AIRI_COMPILER_") && !ignored.has(k)) ||
            [
              "NODE_OPTIONS",
              "NODE_ENV",
              "UV_THREADPOOL_SIZE",
              "AIRI_DOC_CACHE_SCOPE",
              "LANG",
              "LC_ALL",
              "TZ",
              "AIRI_DOCS_HOST_CONFIG",
              "AIRI_DOCS_INDEX_INSTALLATION",
              "AIRI_DOCS_PRIVATE_GO_PROXY",
              "AIRI_DOCS_S3_CREDENTIALS_FILE",
              "GOPRIVATE",
              "GONOSUMDB",
              "GOPROXY",
            ].includes(k),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ]),
  );
  // macOS's per-user temporary path can exhaust sockaddr_un before the
  // service filename. The directory remains private and owner-checked.
  const temporary = process.platform === "darwin" ? "/tmp" : os.tmpdir();
  const directory = path.join(temporary, "airi-compiler-" + process.getuid() + "-" + identity.slice(0, 24));
  return {
    root,
    identity,
    directory,
    socket: path.join(directory, "service.sock"),
    log: path.join(directory, "service.log"),
  };
}
export async function prepareServiceDirectory(location) {
  await mkdir(location.directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(location.directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error("compiler service directory must be private and owned by the current user");
}
export function requestService(
  location,
  request,
  { onLog = () => {}, onProgress = () => {}, signal, connectTimeoutMs = 1500 } = {},
) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(location.socket);
    // Socket chunks may split a Chinese filename or an emoji inside JSON.
    // Decode as a stream, never coerce each independent Buffer to UTF-8.
    socket.setEncoding("utf8");
    let data = "",
      complete = false;
    const timer = setTimeout(
      () => socket.destroy(Error("compiler service connection timed out")),
      connectTimeoutMs,
    );
    const abort = () => socket.destroy(signal.reason ?? Error("compiler request cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (error, value) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      error ? reject(error) : resolve(value);
    };
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.write(JSON.stringify({ version: 1, identity: location.identity, ...request }) + "\n");
    });
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length > 16 * 2 ** 20) return finish(Error("compiler service response exceeds limit"));
      let end;
      while ((end = data.indexOf("\n")) >= 0) {
        let message;
        try {
          message = JSON.parse(data.slice(0, end));
        } catch (error) {
          return finish(error);
        }
        data = data.slice(end + 1);
        if (message.type === "progress") {
          try {
            onProgress(message.event);
          } catch {
            /* Observation cannot change the result. */
          }
        } else if (message.type === "log") onLog(message.chunk, message.stream);
        else if (message.type === "result") finish(null, message.value);
        else if (message.type === "error")
          finish(
            Object.assign(message.error ? deserializeError(message.error) : Error(message.message), {
              code: message.code,
              diagnostics: message.diagnostics,
            }),
          );
        else finish(Error("invalid compiler service response"));
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () =>
      finish(
        Object.assign(Error("compiler service disconnected before completion"), {
          code: "SERVICE_DISCONNECTED",
        }),
      ),
    );
    if (signal?.aborted) abort();
  });
}
export const serviceUnavailable = (error) => ["ENOENT", "ECONNREFUSED"].includes(error.code);
