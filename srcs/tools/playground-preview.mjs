import http from "node:http";
import https from "node:https";
import path from "node:path";
import { open, realpath } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { loadNetworkProfile } from "../platform/network-profile.mjs";
import { createLocalHttpServer } from "../platform/local-http-server.mjs";
import { liveReaderStylePattern } from "../compiler/renderer/assets/reader-resource-paths.mjs";

import { mediaTypes } from "../plugins/markdown/media-fence.mjs";

const types = {
  ...Object.fromEntries(Object.entries(mediaTypes).map(([ext, type]) => ["." + ext, type])),
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

export const previewEntryUrl = (origin, entry) =>
  new URL(entry.split("/").map(encodeURIComponent).join("/"), new URL("/", origin)).href;

/** Control only the registered instance; no PID signalling or /proc dependency. */
export function requestPreview(lease, action = "status", { idleMs } = {}) {
  if (lease.lifecycle !== "idle" || !lease.token || !lease.url) return Promise.resolve(null);
  const url = new URL("/.airi-preview", lease.url);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method: "POST",
        headers: {
          "X-Airi-Preview-Control": lease.token,
          "X-Airi-Preview-Action": action,
          ...(idleMs === undefined ? {} : { "X-Airi-Preview-Idle-Ms": String(idleMs) }),
        },
        signal: AbortSignal.timeout(2000),
        ...(url.protocol === "https:" ? { rejectUnauthorized: false } : {}),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode !== 200) return resolve(null);
          try {
            const state = JSON.parse(body);
            resolve(state.root === lease.path ? state : null);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", (error) => {
      if (["ECONNREFUSED", "ECONNRESET", "EPIPE", "ABORT_ERR"].includes(error.code)) resolve(null);
      else reject(error);
    });
    request.end();
  });
}

/** Read-only local preview. A pack member is an HTTP range, not a request to
 * buffer its entire physical pack. Other tabs can reuse immutable responses.
 * Compilation, authentication and publication remain the native compiler's. */
export async function servePlayground({
  directory,
  port = 0,
  host = "127.0.0.1",
  entry = "index.html",
  signal,
  networkProfile = process.env.NETWORK_PROFILE,
  management,
  automaticPort = false,
}) {
  signal?.throwIfAborted();
  const root = await realpath(directory),
    network = await loadNetworkProfile(networkProfile),
    loopback = ["127.0.0.1", "localhost", "::1"].includes(host),
    urlHost = ["0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host,
    authority = urlHost.includes(":") ? `[${urlHost}]` : urlHost,
    identity = createHash("sha256")
      .update(root)
      .update(host)
      .update(network ? JSON.stringify(network.config) : "")
      .digest("hex");
  if (network) console.log(`[network] ${network.filename} ${JSON.stringify(network.config)}`);
  let lastActivity = Date.now(),
    idleTimer,
    activeRequests = 0,
    close;
  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (!management) return;
    idleTimer = setTimeout(
      () => {
        if (Date.now() < lastActivity + management.idleMs) scheduleIdle();
        else if (!activeRequests) void close();
      },
      Math.min(2 ** 31 - 1, Math.max(1, lastActivity + management.idleMs - Date.now())),
    );
    idleTimer.unref();
  };
  const touch = () => {
    lastActivity = Date.now();
    scheduleIdle();
  };
  const handleRequest = async (request, response) => {
    response.setHeader("X-Airi-Preview-Root", identity);
    if (
      management &&
      request.url === "/.airi-preview" &&
      request.method === "POST" &&
      request.headers["x-airi-preview-control"] === management.token
    ) {
      const action = request.headers["x-airi-preview-action"];
      if (!["status", "touch", "stop"].includes(action)) return response.writeHead(400).end();
      if (action === "touch") {
        if (request.headers["x-airi-preview-idle-ms"] !== undefined) {
          const idleMs = Number(request.headers["x-airi-preview-idle-ms"]);
          if (!(idleMs > 0) || !Number.isFinite(idleMs)) return response.writeHead(400).end();
          management.idleMs = idleMs;
        }
        touch();
      }
      if (action === "stop") response.once("finish", () => void close());
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(
        JSON.stringify({
          running: action !== "stop",
          root,
          pid: process.pid,
          lastActivity,
          idleMs: management.idleMs,
          idleDeadline: lastActivity + management.idleMs,
        }),
      );
      return;
    }
    const inspect = request.method === "HEAD" && request.headers["x-airi-preview-inspect"] === "1";
    if (management && !inspect && ["GET", "HEAD"].includes(request.method)) {
      activeRequests++;
      let finished = false;
      const finish = (completed) => {
        if (finished) return;
        finished = true;
        activeRequests--;
        if (completed && [200, 206, 304].includes(response.statusCode)) touch();
        else scheduleIdle();
      };
      response.once("finish", () => finish(true));
      response.once("close", () => finish(false));
    }
    const transfer = inspect ? null : network,
      lifetime = new AbortController(),
      cancel = () => lifetime.abort(),
      disconnected = () => {
        if (!response.writableEnded) cancel();
      },
      reply = (status) =>
        transfer
          ? transfer.send(response, undefined, { status, signal: lifetime.signal }).catch((error) => {
              if (!lifetime.signal.aborted) throw error;
            })
          : response.writeHead(status).end();
    request.once("aborted", cancel);
    response.once("close", disconnected);
    let descriptor, stream;
    try {
      if (
        loopback &&
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(
          request.headers.host ?? request.headers[":authority"] ?? "",
        )
      )
        return await reply(403);
      if (!["GET", "HEAD"].includes(request.method)) {
        response.setHeader("Allow", "GET, HEAD");
        return await reply(405);
      }
      let relative = decodeURIComponent(new URL(request.url, "http://localhost").pathname).slice(1);
      if (relative.includes("\0") || relative.split("/").some((part) => part.startsWith(".")))
        return await reply(404);
      if (!relative || relative.endsWith("/")) relative += "index.html";
      const file = path.resolve(root, relative);
      if (!file.startsWith(root + path.sep)) return await reply(404);
      descriptor = await open(file, "r");
      const stat = await descriptor.stat({ bigint: true });
      if (!stat.isFile()) return await reply(404);
      const size = Number(stat.size),
        etag = `"${stat.ino}-${stat.size}-${stat.mtimeNs}"`,
        extension = path.extname(file);
      response.setHeader("Content-Type", types[extension] ?? "application/octet-stream");
      response.setHeader("Accept-Ranges", "bytes");
      response.setHeader("ETag", etag);
      response.setHeader(
        "Cache-Control",
        !liveReaderStylePattern.test(relative) && /(?:^|[/.-])[a-f0-9]{64}(?:[.-]|$)/u.test(relative)
          ? "private, max-age=31536000, immutable"
          : "private, no-cache",
      );
      response.setHeader("Last-Modified", new Date(Number(stat.mtimeMs)).toUTCString());
      if (request.headers["if-none-match"] === etag) return await reply(304);
      let start = 0,
        end = size - 1;
      const range = request.headers.range,
        partial = range && (!request.headers["if-range"] || request.headers["if-range"] === etag);
      if (partial) {
        const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
        if (match && (match[1] || match[2])) {
          start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
          end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
        } else start = size;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
          response.setHeader("Content-Range", `bytes */${size}`);
          return await reply(416);
        }
        response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
      }
      response.setHeader("Content-Length", String(Math.max(0, end - start + 1)));
      if (transfer) {
        if (request.method !== "HEAD" && size > 0)
          stream = descriptor.createReadStream({ start, end, autoClose: false });
        await transfer.send(response, stream, { status: partial ? 206 : 200, signal: lifetime.signal });
        return;
      }
      response.writeHead(partial ? 206 : 200);
      if (request.method === "HEAD" || size === 0) return response.end();
      await pipeline(descriptor.createReadStream({ start, end, autoClose: false }), response);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (response.headersSent) response.destroy();
      else await reply(["ENOENT", "EISDIR", "ENOTDIR", "EACCES"].includes(error.code) ? 404 : 400);
    } finally {
      request.off("aborted", cancel);
      response.off("close", disconnected);
      stream?.destroy();
      await descriptor?.close();
    }
  };
  const transport = await createLocalHttpServer({
    protocol: network?.config.protocol,
    handler: handleRequest,
  });
  const { server, scheme, certificate, closed } = transport;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    await transport.close();
    if (error.code !== "EADDRINUSE") throw error;
    try {
      const url = previewEntryUrl(`${scheme}://${authority}:${port}`, entry),
        requestSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
          : AbortSignal.timeout(2000),
        existingIdentity =
          scheme === "https"
            ? await new Promise((resolve, reject) => {
                // Inspect only this loopback preview's public identity. Its
                // temporary certificate never changes Node or browser trust.
                const request = https.request(
                  url,
                  {
                    method: "HEAD",
                    headers: { "X-Airi-Preview-Inspect": "1" },
                    signal: requestSignal,
                    rejectUnauthorized: false,
                  },
                  (response) => {
                    response.resume();
                    resolve(response.headers["x-airi-preview-root"]);
                  },
                );
                request.once("error", reject);
                request.end();
              })
            : (
                await fetch(url, {
                  method: "HEAD",
                  headers: { "X-Airi-Preview-Inspect": "1" },
                  signal: requestSignal,
                  redirect: "error",
                })
              ).headers.get("X-Airi-Preview-Root");
      if (existingIdentity !== identity)
        throw Error(`端口 ${port} 已由另一份产物、网络配置或其它服务使用，请指定 PORT`, { cause: error });
      return { url, close() {}, closed: Promise.resolve(), reused: true };
    } catch (conflict) {
      if (!automaticPort) throw conflict;
      signal?.throwIfAborted();
      return servePlayground({ directory, port: 0, host, entry, signal, networkProfile, management });
    }
  }
  close = () => {
    clearTimeout(idleTimer);
    return transport.close();
  };
  scheduleIdle();
  closed.finally(() => clearTimeout(idleTimer));
  signal?.addEventListener("abort", close, { once: true });
  if (signal?.aborted) {
    close();
    signal.throwIfAborted();
  }
  const address = server.address();
  if (certificate)
    console.log(`[network] HTTPS h2 certificate=${certificate.file} SPKI=${certificate.spkiSha256}`);
  return {
    url: previewEntryUrl(`${scheme}://${authority}:${address.port}`, entry),
    close,
    closed,
    certificate,
    reused: false,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    option = (name, fallback) => {
      const at = args.indexOf(name);
      return at < 0 ? fallback : args[at + 1];
    },
    lifetime = new AbortController(),
    management = args.includes("--managed")
      ? { token: randomUUID(), idleMs: Number(option("--idle-ms", 24 * 3600e3)) }
      : undefined;
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => lifetime.abort());
  const preview = await servePlayground({
    directory: option("--root"),
    port: Number(option("--port", 18813)),
    entry: option("--entry", "index.html"),
    host: option("--host", "127.0.0.1"),
    signal: lifetime.signal,
    management,
    automaticPort: args.includes("--auto-port"),
  });
  let lease, leaseSpace;
  if (management && !preview.reused) {
    const [{ writeLease }, { spaceDirectory }, { processStart }] = await Promise.all([
      import("../compiler/space/space-leases.mjs"),
      import("../compiler/space/space-config.mjs"),
      import("../compiler/space/space-util.mjs"),
    ]);
    leaseSpace = spaceDirectory();
    try {
      lease = await writeLease(leaseSpace, {
        kind: "preview",
        lifecycle: "idle",
        path: await realpath(option("--root")),
        pid: process.pid,
        start: await processStart(process.pid),
        port: Number(new URL(preview.url).port),
        host: option("--host", "127.0.0.1"),
        entry: option("--entry", "index.html"),
        url: preview.url,
        networkProfile: process.env.NETWORK_PROFILE || null,
        log: process.env.DOCS_PREVIEW_LOG ?? null,
        ...management,
      });
    } catch (error) {
      await preview.close();
      throw error;
    }
  }
  console.log(preview.url);
  if (process.send)
    await new Promise((resolve, reject) =>
      process.send({ type: "preview-ready", url: preview.url, reused: preview.reused }, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  await preview.closed;
  if (lease) {
    const { removePreviewLease } = await import("../compiler/space/space-leases.mjs");
    await removePreviewLease(leaseSpace, lease);
  }
}
