import { recordSemanticTransport } from "../../semantic/evidence/semantic-execution-metrics.mjs";
/** Read-only tsserver transport. Semantic answers come from the process, not AST symbol traversal. */
import { requestTracker } from "../../../platform/task-progress.mjs";
import { processHeapMb } from "../../../scripts/config/hardware.mjs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { SourcePositions } from "../symbols-mapping.mjs";
import { ContentLengthFrames } from "../lsp/symbols-lsp.mjs";

const require = createRequire(import.meta.url);
const frozenLoader = new URL("./tsserver-frozen.mjs", import.meta.url);
const upstreamCompiler = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const frozenCompiler = "d942f49735440fb9b8ce9388e5bdad625b933d629bb4254a028f21cbf76790c6";
const READ_COMMANDS = new Set([
  "status",
  "configure",
  "compilerOptionsForInferredProjects",
  "openExternalProject",
  "updateOpen",
  "projectInfo",
  "quickinfo",
  "definition",
  "definitionAndBoundSpan",
  "typeDefinition",
  "implementation",
  "references",
  "navtree",
  "navto",
  "documentHighlights",
  "provideInlayHints",
  "prepareCallHierarchy",
  "provideCallHierarchyIncomingCalls",
  "provideCallHierarchyOutgoingCalls",
  "syntacticDiagnosticsSync",
  "semanticDiagnosticsSync",
  "suggestionDiagnosticsSync",
  "compilerOptionsDiagnostics-full",
]);

/** tsserver reads newline-delimited requests and writes Content-Length framed responses. */
export { ContentLengthFrames as TsServerFrames };

export class TsServerSession {
  constructor(
    directory,
    {
      serverPath = require.resolve("typescript/lib/tsserver.js"),
      timeoutMs = 30000,
      onResponse,
      engine,
    } = {},
  ) {
    this.observation = requestTracker("tsserver RPC");
    this.directory = path.resolve(directory);
    this.timeoutMs = timeoutMs;
    this.onResponse = onResponse;
    this.sequence = 0;
    this.pending = new Map();
    this.diagnostics = new Map();
    this.closed = false;
    this.stderr = "";
    this.frames = new ContentLengthFrames();
    this.child = spawn(
      process.execPath,
      [
        `--max-old-space-size=${processHeapMb()}`,
        ...(engine ? ["--import", frozenLoader.href] : []),
        serverPath,
        "--disableAutomaticTypingAcquisition",
        "--useInferredProjectPerProjectRoot",
      ],
      {
        cwd: this.directory,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          TSS_LOG: "",
          NODE_OPTIONS: "",
          ...(engine ? { AIRI_TSSERVER_SOURCE_SHA256: engine.compiler } : {}),
        },
      },
    );
    this.child.once("spawn", () => recordSemanticTransport("start", "tsserver"));
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
    this.child.on("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.once("close", (code, signal) => {
      const fatal = /^FATAL ERROR: .+$/mu.exec(this.stderr)?.[0];
      this.fail(Error(`tsserver closed (${code ?? signal})${fatal ? `: ${fatal}` : ""}`));
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8192);
    });
    this.child.stdout.on("data", (chunk) => {
      try {
        for (const message of this.frames.feed(chunk)) this.receive(message);
      } catch (error) {
        this.fail(error);
      }
    });
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) {
      item.cleanup();
      item.reject(error);
    }
    this.pending.clear();
    this.child.kill();
  }
  receive(response) {
    if (this.closed) return;
    if (response.type === "event") {
      if (/^(?:syntax|semantic|suggestion)Diag$/u.test(response.event))
        this.diagnostics.set(`${response.event}:${response.body?.file}`, response);
      return;
    }
    if (response.type !== "response") throw Error("invalid tsserver response type");
    const item = this.pending.get(response.request_seq);
    if (!item) return;
    if (response.command !== item.request.command) throw Error("tsserver response command mismatch");
    this.pending.delete(response.request_seq);
    item.cleanup();
    try {
      this.onResponse?.(item.request, response);
    } catch (error) {
      item.reject(error);
      this.fail(error);
      return;
    }
    if (response.success || response.message === "No content available.") item.resolve(response);
    else {
      const error = Error(`tsserver ${response.command}: ${response.message ?? "request failed"}`);
      error.response = response;
      item.reject(error);
    }
  }
  request(command, args = {}, { signal } = {}) {
    if (!READ_COMMANDS.has(command)) return Promise.reject(Error(`non-reader tsserver command: ${command}`));
    if (this.closed) return Promise.reject(Error("tsserver session is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason ?? Error("tsserver request aborted"));
    const request = { seq: ++this.sequence, type: "request", command, arguments: args };
    return this.observation.observe(
      new Promise((resolve, reject) => {
        // A timed-out/cancelled process cannot supply later trustworthy answers. Restart from the raw checkpoint.
        const abort = () => this.fail(signal.reason ?? Error("tsserver request aborted"));
        const timer = setTimeout(() => this.fail(Error(`tsserver ${command} timed out`)), this.timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        };
        this.pending.set(request.seq, { request, resolve, reject, cleanup });
        signal?.addEventListener("abort", abort, { once: true });
        recordSemanticTransport("request", "tsserver", command);
        this.child.stdin.write(JSON.stringify(request) + "\n", (error) => {
          if (error) this.fail(error);
        });
      }),
      command,
    );
  }
  async body(command, args, options) {
    const response = await this.request(command, args, options);
    return response.success ? response.body : undefined;
  }
  file(name) {
    const filename = path.resolve(this.directory, name);
    const relative = path.relative(this.directory, filename);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
      throw Error("tsserver open file escapes the frozen project");
    return filename;
  }
  async open(names) {
    await this.body("updateOpen", {
      openFiles: names.map((name) => ({ file: this.file(name), projectRootPath: this.directory })),
    });
  }
  async query(command, filename, position, options) {
    if (
      !Number.isSafeInteger(position.line) ||
      !Number.isSafeInteger(position.offset) ||
      position.line < 1 ||
      position.offset < 1
    )
      throw Error("tsserver coordinates must be one-based UTF-16 positions");
    return this.body(command, { file: filename, ...position }, options);
  }
  async dispose() {
    if (!this.closed) {
      this.child.stdin.write(
        JSON.stringify({ seq: ++this.sequence, type: "request", command: "exit" }) + "\n",
      );
      this.fail(Error("tsserver session disposed"));
    }
    let timer;
    await Promise.race([
      this.exited,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          this.child.kill("SIGKILL");
          resolve();
        }, 1000);
      }),
    ]);
    clearTimeout(timer);
    this.diagnostics.clear();
    this.observation.close();
  }
}

/** Fingerprint executable/parser dependencies. Production must compare this digest with its lock. */
export async function tsServerToolIdentity(expectedToolDigest) {
  const serverPath = require.resolve("typescript/lib/tsserver.js");
  const root = path.dirname(serverPath);
  const inputs = await Promise.all(
    ["tsserver.js", "_tsserver.js", "typescript.js", "../package.json"].map(async (name) => [
      name,
      digest(await readFile(path.join(root, name))),
    ]),
  );
  const node = { version: process.version, sha256: digest(await readFile(process.execPath)) };
  const upstream = keyOf("docs-tsserver-toolchain/2", node, inputs);
  // Keep explicit upstream pins usable. A different compiler distribution
  // runs unmodified, including other releases with the same major version.
  const engine =
    expectedToolDigest !== upstream &&
    inputs.find(([name]) => name === "typescript.js")[1] === upstreamCompiler
      ? {
          compiler: frozenCompiler,
          loader: digest(await readFile(frozenLoader)),
          patch: digest(await readFile(new URL("./tsserver-5.9.3.patch", import.meta.url))),
        }
      : null;
  return {
    version: ts.version,
    serverPath,
    node,
    ...(engine ? { engine } : {}),
    digest: engine ? keyOf("docs-tsserver-toolchain/3", upstream, engine) : upstream,
    inputs,
  };
}

export async function openTsServer(
  directory,
  names,
  { compilerOptions, externalProject, expectedToolDigest, ...options } = {},
) {
  const toolchain = await tsServerToolIdentity(expectedToolDigest);
  const session = new TsServerSession(directory, { ...options, engine: toolchain.engine });
  try {
    const status = await session.body("status");
    if (status?.version !== toolchain.version)
      throw Error("tsserver version differs from the locked TypeScript parser");
    await session.body("configure", {
      hostInfo: "docs-static-reader",
      preferences: { displayPartsForJSDoc: true, disableLineTextInReferences: true },
    });
    const applyInferredOptions = () =>
      session.body("compilerOptionsForInferredProjects", {
        options: compilerOptions,
        projectRootPath: session.directory,
      });
    if (externalProject)
      await session.body("openExternalProject", {
        projectFileName: session.file(externalProject.configFile),
        rootFiles: externalProject.files.map((fileName) => ({ fileName: session.file(fileName) })),
        options: compilerOptions,
        typeAcquisition: { enable: false },
      });
    else if (compilerOptions) await applyInferredOptions();
    await session.open(names);
    // tsserver may build an inferred project with defaults while opening the
    // first files. Re-assert the frozen options so strict-mode diagnostics and
    // queries run under the configuration the project index recorded.
    if (compilerOptions && !externalProject) await applyInferredOptions();
    const projects = new Map();
    for (const name of names) {
      const file = session.file(name);
      const project = await session.body("projectInfo", { file, needFileNameList: false });
      if (!projects.has(project.configFileName))
        projects.set(
          project.configFileName,
          await session.body("projectInfo", { file, needFileNameList: true }),
        );
    }
    session.toolchain = toolchain;
    session.projects = [...projects.values()];
    return session;
  } catch (error) {
    await session.dispose();
    throw error;
  }
}

/** Protocol spans are line/UTF-16, static ranges are UTF-8 bytes. Reject split surrogate coordinates. */
export class TsServerSourceCoordinates {
  constructor(text) {
    this.text = text;
    this.starts = ts.computeLineStarts(text);
    this.checkpoints = new SourcePositions(text).checkpoints;
  }
  utf16({ line, offset }) {
    const text = this.text,
      starts = this.starts;
    if (
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(offset) ||
      line < 1 ||
      offset < 1 ||
      line > starts.length
    )
      throw Error("invalid tsserver source coordinate");
    const index = starts[line - 1] + offset - 1;
    let end = line < starts.length ? starts[line] : text.length;
    while (end > starts[line - 1] && /[\r\n]/u.test(text[end - 1])) end--;
    if (index > end) throw Error("tsserver column outside source");
    if (index > 0 && /[\uD800-\uDBFF]/u.test(text[index - 1]) && /[\uDC00-\uDFFF]/u.test(text[index] ?? ""))
      throw Error("tsserver coordinate splits a surrogate pair");
    return index;
  }
  byte(location) {
    const index = this.utf16(location);
    let low = 0,
      high = this.checkpoints.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.checkpoints[mid][0] <= index) low = mid + 1;
      else high = mid;
    }
    const [at, bytes] = this.checkpoints[low - 1];
    return bytes + Buffer.byteLength(this.text.slice(at, index));
  }
  span(value) {
    const start = this.byte(value.start),
      end = this.byte(value.end);
    if (end < start) throw Error("tsserver span is reversed");
    return { start, end };
  }
  textSpan(value) {
    const start = this.utf16(value.start),
      end = this.utf16(value.end);
    if (end < start) throw Error("tsserver span is reversed");
    return { start, length: end - start };
  }
  position(index) {
    if (!Number.isSafeInteger(index) || index < 0 || index > this.text.length)
      throw Error("invalid tsserver query offset");
    let low = 0,
      high = this.starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.starts[mid] <= index) low = mid + 1;
      else high = mid;
    }
    const value = { line: low, offset: index - this.starts[low - 1] + 1 };
    this.utf16(value);
    return value;
  }
}
