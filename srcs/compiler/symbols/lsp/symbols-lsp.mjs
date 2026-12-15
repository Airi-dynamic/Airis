import { recordSemanticTransport } from "../../semantic/evidence/semantic-execution-metrics.mjs";
import { requestTracker } from "../../../platform/task-progress.mjs";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants } from "node:buffer";

/** One Content-Length body at a time. Retain incoming chunks until the body
 * arrives, then join once instead of copying it for each pipe read. */
export class ContentLengthFrames {
  constructor(limit = constants.MAX_LENGTH) {
    this.limit = limit;
    this.header = Buffer.alloc(0);
    this.length = null;
    this.remaining = 0;
    this.body = [];
    this.decoder = new TextDecoder("utf-8", { fatal: true });
  }
  feed(chunk) {
    const messages = [];
    while (chunk.length) {
      if (this.length === null) {
        if (this.header.length) chunk = Buffer.concat([this.header, chunk]);
        // tsserver may append an uncounted line break after a response.
        let first = 0;
        while (chunk[first] === 10 || chunk[first] === 13) first++;
        chunk = chunk.subarray(first);
        const end = chunk.indexOf("\r\n\r\n");
        if (end < 0) {
          if (chunk.length > 8192) throw Error("invalid Content-Length framing header");
          this.header = chunk;
          break;
        }
        const match = /^Content-Length:[ \t]*([0-9]+)[ \t]*\r?$/imu.exec(
          chunk.subarray(0, end).toString("ascii"),
        );
        if (!match) throw Error("language server response has no Content-Length");
        this.length = Number(match[1]);
        if (!Number.isSafeInteger(this.length) || this.length < 1 || this.length > this.limit)
          throw Error(`language server response size ${this.length} exceeds ${this.limit} bytes`);
        this.remaining = this.length;
        this.header = Buffer.alloc(0);
        chunk = chunk.subarray(end + 4);
      }
      const take = Math.min(this.remaining, chunk.length);
      if (take) this.body.push(chunk.subarray(0, take));
      this.remaining -= take;
      chunk = chunk.subarray(take);
      if (this.remaining) break;
      const bytes = this.body.length === 1 ? this.body[0] : Buffer.concat(this.body, this.length);
      this.body = [];
      this.length = null;
      messages.push(JSON.parse(this.decoder.decode(bytes)));
    }
    return messages;
  }
}

/** LSP file URIs may spell the same path differently (gopls escapes ! as %21,
 * Node does not). Canonicalize lexical file identity, never realpath/case-fold
 * or double-decode; keep virtual-document query/fragment identity distinct. */
export function languageServerUriKey(uri) {
  if (typeof uri !== "string" || !uri) throw Error("Invalid language-server document URI");
  const url = new URL(uri);
  if (url.protocol !== "file:") return uri;
  const canonical = pathToFileURL(fileURLToPath(url));
  canonical.search = url.search;
  canonical.hash = url.hash;
  return canonical.href;
}

/** Keep the actual failed request/response intact; messages alone lose the
 * opaque hierarchy item needed to reproduce a language-service failure. */
function requestFailure(error, request, response, kind) {
  const failure = new Error(error.message, { cause: error });
  if (error.reason !== undefined) failure.reason = error.reason;
  failure.lspFailure = {
    kind,
    request,
    ...(response ? { response } : {}),
    ...(error.reason !== undefined ? { reason: error.reason } : {}),
  };
  return failure;
}

/** Bounded JSON-RPC transport; every request settles on timeout or process exit. */
export function startLanguageServer(
  command,
  args = [],
  { cwd, env = {}, requestHandlers = {}, notificationHandlers = {}, trace } = {},
) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.once("spawn", () => recordSemanticTransport("start", "lsp"));
  const observation = requestTracker("语言服务 RPC");
  const frames = new ContentLengthFrames();
  let serial = 0,
    closed = false,
    exited = false;
  const pending = new Map(),
    diagnostics = new Map(),
    progress = new Map();
  let capabilities = null,
    initialized = false;
  let lastActivity = Date.now();
  let stderr = "",
    stderrChars = 0;
  const stderrLimit = 65536;
  child.stderr.on("data", (b) => {
    const text = b.toString();
    stderrChars += text.length;
    stderr = (stderr + text).slice(-stderrLimit);
  });
  const indexWaitFailure = (message, reason, start, timeout) => {
    const error = new Error(message);
    error.indexWaitFailure = {
      schema: "LanguageServerIndexWaitFailure/1",
      reason,
      budgetMs: timeout,
      elapsedMs: Date.now() - start,
      quietForMs: Date.now() - lastActivity,
      pid: child.pid,
      closed,
      activeProgressCount: progress.size,
      activeProgress: [...progress.entries()]
        .slice(0, 32)
        .map(([token, value]) => ({ token: String(token).slice(0, 256), ...value })),
      pendingRequestsCount: pending.size,
      stderr,
      stderrChars,
      stderrTruncated: stderrChars > stderrLimit,
      stderrLimitChars: stderrLimit,
    };
    return error;
  };
  async function waitForIndex(timeout, ready, canStall) {
    const start = Date.now();
    while (true) {
      if (closed) throw indexWaitFailure("索引期间语言服务退出", "server-exited", start, timeout);
      if (ready()) return;
      if (canStall() && Date.now() - Math.max(start, lastActivity) >= timeout)
        throw indexWaitFailure("后台索引持续无响应", "index-stalled", start, timeout);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const fail = (error) => {
    closed = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(requestFailure(error, p.request, undefined, "transport"));
    }
    pending.clear();
  };
  // A server may close stdin before its process exit event reaches us.
  // Settle pending requests rather than letting EPIPE escape as an uncaught error.
  child.stdin.on("error", fail);
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  child.on("error", (error) => {
    fail(error);
    resolveExit();
  });
  child.on("exit", (code, signal) => {
    exited = true;
    const error = new Error(`语言服务退出（code=${code}, signal=${signal ?? "none"}）`);
    error.reason = { stderr, code, signal };
    fail(error);
    resolveExit();
  });
  const waitForExit = async (timeout) => {
    if (exited) return true;
    await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, timeout))]);
    return exited;
  };
  const send = (value) => {
    trace?.({ direction: "send", ...value });
    const b = Buffer.from(JSON.stringify(value));
    child.stdin.write(`Content-Length: ${b.length}\r\n\r\n`);
    child.stdin.write(b);
  };
  child.stdout.on("data", (chunk) => {
    let messages;
    try {
      messages = frames.feed(chunk);
    } catch (error) {
      fail(error);
      child.kill();
      return;
    }
    for (const msg of messages) {
      trace?.({ method: msg.method, id: msg.id, params: msg.params });
      if (msg.method) {
        lastActivity = Date.now();
        if (msg.id !== undefined) {
          const handler = requestHandlers[msg.method];
          Promise.resolve()
            .then(() =>
              handler
                ? handler(msg.params)
                : msg.method === "workspace/configuration"
                  ? (msg.params?.items ?? []).map(() => null)
                  : msg.method === "workspace/workspaceFolders"
                    ? null
                    : null,
            )
            .then(
              (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
              (error) =>
                send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32603, message: error.message },
                }),
            );
        } else if (msg.method === "textDocument/publishDiagnostics") {
          try {
            diagnostics.set(languageServerUriKey(msg.params.uri), msg.params);
          } catch (error) {
            fail(error);
            child.kill();
            return;
          }
        } else if (msg.method === "$/progress") {
          const value = msg.params.value,
            token = msg.params.token;
          if (value.kind === "begin" || (value.kind === "report" && progress.has(token))) {
            const previous = progress.get(token) ?? {},
              summary = { ...previous, kind: value.kind };
            for (const key of ["title", "message"])
              if (typeof value[key] === "string") summary[key] = value[key].slice(0, 2048);
            if (Number.isFinite(value.percentage)) summary.percentage = value.percentage;
            progress.set(token, summary);
          }
          if (msg.params.value.kind === "end") progress.delete(msg.params.token);
          notificationHandlers[msg.method]?.(msg.params);
        } else notificationHandlers[msg.method]?.(msg.params);
        continue;
      }
      lastActivity = Date.now();
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        clearTimeout(p.timer);
        p.capture
          ? p.resolve({ kind: "lsp-response/1", request: p.request, response: msg })
          : msg.error
            ? p.reject(requestFailure(new Error(`${p.method}: ${msg.error.message}`), p.request, msg, "rpc"))
            : p.resolve(msg.result);
      }
    }
  });
  return {
    get capabilities() {
      return capabilities;
    },
    get stderr() {
      return stderr;
    },
    get diagnostics() {
      return [...diagnostics.values()];
    },
    diagnostic(uri) {
      return diagnostics.get(languageServerUriKey(uri));
    },
    async waitDiagnostics(uri, version, timeout = 30000) {
      const key = languageServerUriKey(uri);
      const started = Date.now();
      while (true) {
        const value = diagnostics.get(key);
        if (value && (value.version === undefined || value.version === version)) return value;
        if (closed) throw Error(`language server exited before diagnostics: ${uri}`);
        if (Date.now() - started >= timeout) throw Error(`missing diagnostic verification: ${uri}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    waitReady(ready, timeout) {
      return waitForIndex(timeout, ready, () => true);
    },
    waitIdle(timeout = 1200000) {
      return waitForIndex(
        timeout,
        () => !progress.size && Date.now() - lastActivity >= 1500,
        () => progress.size > 0,
      );
    },
    requestCaptured(method, params, timeout = 15000) {
      return this.request(method, params, timeout, { capture: true });
    },
    request(method, params, timeout = 15000, { capture = false } = {}) {
      if (closed)
        return Promise.reject(
          requestFailure(new Error("语言服务已关闭"), { method, params }, undefined, "closed"),
        );
      return observation.observe(
        new Promise((resolve, reject) => {
          const id = ++serial;
          const request = { jsonrpc: "2.0", id, method, params };
          const timer = setTimeout(() => {
            pending.delete(id);
            send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
            reject(requestFailure(new Error(`${method} 超时`), request, undefined, "timeout"));
          }, timeout);
          pending.set(id, { method, request, resolve, reject, timer, capture });
          recordSemanticTransport("request", "lsp", method);
          send(request);
        }),
        method,
      );
    },
    notify(method, params) {
      if (method === "textDocument/didOpen")
        diagnostics.delete(languageServerUriKey(params.textDocument.uri));
      if (!closed) send({ jsonrpc: "2.0", method, params });
    },
    async initialize(params, timeout = 30000) {
      if (initialized) throw Error("语言服务已经初始化");
      const result = await this.request("initialize", params, timeout);
      capabilities = result?.capabilities ?? {};
      initialized = true;
      this.notify("initialized", {});
      return result;
    },
    async close() {
      try {
        if (initialized) await this.request("shutdown", null, 1500);
        if (!closed) this.notify("exit");
        if (await waitForExit(1500)) return;
      } catch {
      } finally {
        if (!exited) child.kill();
        if (!(await waitForExit(1500)) && !exited) child.kill("SIGKILL");
        await waitForExit(1500);
        fail(new Error("语言服务已关闭"));
        observation.close();
      }
    },
  };
}
