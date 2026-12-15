import {
  developmentFileWitness,
  developmentInputWitness,
  developmentWitnessChange,
  updateDevelopmentInputScope,
} from "./development-input-witness.mjs";
import {
  formatDiagnostics,
  runCompilerCli,
  reportCompilerFailure,
  finishWithCleanup,
  inDiagnosticContext,
} from "../execution/diagnostics.mjs";
import { OutputSnapshot, OUTPUT_SNAPSHOT } from "../output/output-snapshot.mjs";
import { DevelopmentManifests } from "./development-manifests.mjs";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { DevelopmentSearch } from "../search/index/development-search.mjs";
import { DevelopmentDocuments } from "./development-documents.mjs";
import { ObservedJobs } from "../execution/observed-jobs.mjs";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import path from "node:path";
import { developmentMaintenanceScopes } from "./development-maintenance-scopes.mjs";
import { developmentRuntimeIdentity } from "./development-runtime-identity.mjs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { BuildHost } from "../command/host/build-host.mjs";
import { DevController } from "./dev-controller.mjs";
import { developmentInputs, developmentChange, inside } from "./dev-inputs.mjs";
import { keyOf, digest } from "../storage/content-identity.mjs";
import { ContentStore } from "../storage/store.mjs";
import { loadProjectConfig, loadProjectSettings, VERSION_STAMP_NAME } from "../../scripts/config-runtime.mjs";
import { RESOURCE_RUNTIME } from "../../scripts/config/resource-layout.mjs";
import { sourceMetadataPath } from "../source/metadata/source-metadata.mjs";
import { loadNetworkProfile } from "../../platform/network-profile.mjs";
import { createLocalHttpServer } from "../../platform/local-http-server.mjs";
import { withTask } from "../../platform/task-progress.mjs";

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
};
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const endpoint = "/__compiler/";
const viteEnvFile = fileURLToPath(new URL("../client/env.mjs", import.meta.resolve("vite")));
const viteEnvRoute = "/@fs" + viteEnvFile;

/** Route metadata must come from the same compilation as its output hashes. */
export function developmentReceiptBase(receipt) {
  const base = receipt?.base;
  if (
    typeof base !== "string" ||
    !base.startsWith("/") ||
    base.startsWith("//") ||
    /[\\?#\u0000-\u0020]/u.test(base) ||
    base.split("/").some((part) => part === "." || part === "..")
  )
    throw Error(
      "development receipt is missing a valid same-generation base; rebuild with the current compiler",
    );
  return base.replace(/\/+$/u, "") + "/";
}

/** Serves immutable objects from one advertised receipt, never in-progress
 * mutable dist entries. Vite provides the watcher and HMR transport only. */
export async function createDevelopmentServer({
  root,
  sourceRoot,
  outputRoot,
  request = {},
  port = 0,
  build,
  initial,
  presentationBuild,
  entry,
  autoReload = false,
  managedInputs = [],
  inputDirectories = [],
  watch = true,
  reconcileMs = 30000,
  networkProfile = process.env.NETWORK_PROFILE,
  onLog = (chunk, stream) => process[stream].write(chunk),
} = {}) {
  root = path.resolve(root);
  managedInputs = [
    ...managedInputs,
    RESOURCE_RUNTIME,
    VERSION_STAMP_NAME,
    "assets/symbol-dependencies/.local",
  ];
  const network = await loadNetworkProfile(networkProfile);
  if (network) onLog(`[network] ${network.filename} ${JSON.stringify(network.config)}\n`, "stdout");
  const loadConfig = async () => loadProjectConfig(root);
  let config = await loadConfig();
  const watchScope = () => developmentInputs(root, config, sourceRoot, inputDirectories);
  let inputs = watchScope();
  const sourceLifetime = new AbortController();
  let sourceMaintenance = null;
  let runtimeIdentity = null,
    reconciliation = null;
  const maintainedHashes = new Map();
  let base = "/" + config.s3.bucket + "/";
  const devRoot = path.resolve(root, config.site.buildCacheDir, "compiler-dev");
  outputRoot = outputRoot
    ? path.resolve(outputRoot)
    : path.join(devRoot, keyOf(request.collections ?? []).slice(0, 16), "dist");
  const production = path.resolve(root, config.site.distRoot);
  if (
    [inputs.source, production].some(
      (directory) => inside(directory, outputRoot) || inside(outputRoot, directory),
    )
  )
    throw Error("development output must not overlap source or production dist");
  await mkdir(devRoot, { recursive: true });
  const runtimeRoot = await mkdtemp(path.join(devRoot, "runtime-"));
  const hostEnvironment = {
    AIRI_COMPILER_OUTPUT_ROOT: outputRoot,
    ...(sourceRoot ? { AIRI_COMPILER_SOURCE_ROOT: path.resolve(sourceRoot) } : {}),
  };
  const host = build
    ? null
    : new BuildHost({
        env: hostEnvironment,
        onLog,
      });
  let vite,
    timer,
    closed = false,
    controller,
    dynamic = new Set();
  const deliveryManifests = new DevelopmentManifests(runtimeRoot);
  const manifest = (generation) => deliveryManifests.get("complete", generation);
  let developmentDocuments = null,
    developmentSearch = null,
    patchBundle = null;
  const patchRuntime = () =>
    (patchBundle ??= (async () => {
      const { build } = await import("esbuild");
      const result = await build({
        entryPoints: [fileURLToPath(new URL("./dev-page-patch.mjs", import.meta.url))],
        bundle: true,
        format: "esm",
        platform: "browser",
        write: false,
      });
      return result.outputFiles[0].contents;
    })().catch((error) => {
      patchBundle = null;
      throw error;
    }));
  const draftRecipes = new Map(),
    draftLoads = new ObservedJobs();
  const searchLoads = new ObservedJobs();
  const unitLoads = new ObservedJobs();
  let inputWitness = {},
    inputSnapshot = null;
  async function draftPage(generation, { signal } = {}) {
    signal?.throwIfAborted();
    const accepted = await deliveryManifests.get("page", generation);
    if (accepted) return accepted;
    const recipe = draftRecipes.get(generation),
      documents = developmentDocuments;
    if (!recipe || !documents) return null;
    return draftLoads.run(
      generation,
      async (producerSignal) => {
        const page = await documents.render(generation, { signal: producerSignal });
        const baseline = await manifest(recipe.baseGeneration);
        if (!baseline) throw Error("draft base resources expired");
        for (const [name, body] of Object.entries(page.requiredSymbols ?? {}))
          if (baseline.snapshot.get(name) !== body)
            throw Object.assign(Error("changed navigation resources require a complete build"), {
              code: "DEVELOPMENT_RESOURCE_CLOSURE",
            });
        producerSignal.throwIfAborted();
        if (closed) throw Error("development server closed before page publication");
        return deliveryManifests.publish(
          "page",
          { ...baseline, generation },
          {
            outputs: page.outputs,
            signal: producerSignal,
            beforePublish: () => {
              if (closed) throw Error("server closed");
            },
          },
        );
      },
      { signal },
    );
  }
  async function unitsPage(generation, ordinals, { signal, from } = {}) {
    const recipe = draftRecipes.get(generation),
      documents = developmentDocuments;
    if (!recipe || !documents)
      throw Object.assign(Error("unit demand generation expired"), { statusCode: 410 });
    const key =
      generation +
      ":" +
      (from ?? "") +
      ":" +
      ordinals
        .slice()
        .sort((a, b) => a - b)
        .join(",");
    return unitLoads.run(
      key,
      async (producerSignal) => {
        const delivery = from
          ? await documents.changes(generation, {
              from,
              signal: producerSignal,
              baselineGeneration: recipe.baseGeneration,
            })
          : await documents.units(generation, ordinals, { signal: producerSignal });
        if (delivery.eligible === false) return delivery;
        const baseline = await manifest(recipe.baseGeneration);
        if (!baseline) throw Error("unit demand baseline expired");
        for (const [name, body] of Object.entries(delivery.requiredSymbols))
          if (baseline.snapshot.get(name) !== body)
            throw Object.assign(Error("changed navigation resources require a complete build"), {
              code: "DEVELOPMENT_RESOURCE_CLOSURE",
            });
        producerSignal.throwIfAborted();
        if (closed || !controller.drafts.some((d) => d.generation === generation))
          throw Object.assign(Error("unit demand superseded; retry current generation"), { statusCode: 409 });
        await deliveryManifests.publish(
          "units",
          { ...baseline, generation },
          {
            outputs: delivery.outputs,
            signal: producerSignal,
            beforePublish: () => {
              if (closed || !controller.drafts.some((d) => d.generation === generation))
                throw Object.assign(Error("unit demand superseded before publication"), { statusCode: 409 });
            },
          },
        );
        const { outputs: _outputs, requiredSymbols: _symbols, ...value } = delivery;
        return { ...value, url: endpoint + "u/" + generation + baseline.base + delivery.relative };
      },
      { signal },
    );
  }
  async function searchPage(generation, { signal } = {}) {
    signal?.throwIfAborted();
    const drafts = controller.drafts.slice(),
      receipt = controller.receipt;
    const selected = drafts.find((d) => d.generation === generation);
    if (!selected || !receipt?.developmentSearch || !developmentSearch)
      throw Object.assign(Error("search demand needs the current captured generation"), { statusCode: 409 });
    const revision = controller.revision;
    const key = digest(JSON.stringify([receipt.generation, drafts.map((d) => d.generation)]));
    if (!deliveryManifests.row("search", key)) {
      const service = developmentSearch,
        documents = developmentDocuments;
      await searchLoads.run(
        key,
        async (producerSignal) => {
          const pages = [];
          for (const draft of drafts) {
            const page = await documents.search(draft.generation, { signal: producerSignal });
            const baseline = await manifest(draftRecipes.get(draft.generation)?.baseGeneration);
            if (!baseline) throw Error("draft search baseline expired");
            for (const [name, body] of Object.entries(page.requiredSymbols ?? {}))
              if (baseline.snapshot.get(name) !== body)
                throw Object.assign(Error("changed navigation resources require a complete build"), {
                  code: "DEVELOPMENT_RESOURCE_CLOSURE",
                });
            pages.push(page);
          }
          const result = await service.produce(receipt.developmentSearch, pages, { signal: producerSignal });
          producerSignal.throwIfAborted();
          if (revision !== controller.revision || closed)
            throw Object.assign(Error("search demand superseded; retry current generation"), {
              statusCode: 409,
            });
          const baseline = await manifest(receipt.generation);
          producerSignal.throwIfAborted();
          const outputs = Object.assign({}, ...pages.map((p) => p.outputs), result.outputs);
          await deliveryManifests.publish(
            "search",
            {
              ...baseline,
              generation: key,
              baseGeneration: receipt.generation,
              pageDrafts: Object.fromEntries(drafts.map((d) => [d.relative, d.generation])),
              counts: result.counts,
            },
            {
              outputs,
              signal: producerSignal,
              beforePublish: () => {
                if (revision !== controller.revision || closed)
                  throw Object.assign(Error("search superseded before publication"), { statusCode: 409 });
              },
            },
          );
        },
        { signal },
      );
    }
    signal?.throwIfAborted();
    return {
      generation: key,
      page: endpoint + "s/" + key + receipt.base + selected.relative,
      counts: (await deliveryManifests.get("search", key)).counts,
    };
  }
  const events = [];
  const notify = (data) => {
    if (vite) vite.ws.send({ type: "custom", event: "compiler:update", data });
    else events.push(data);
  };
  const handleRequest = (req, res) => {
    const controller = new AbortController();
    const cancel = () => controller.abort(new DOMException("Development request disconnected", "AbortError"));
    const disconnected = () => {
      if (!res.writableEnded) cancel();
    };
    req.once("aborted", cancel);
    res.once("close", disconnected);
    void handle(req, res, controller.signal)
      .catch((error) => {
        if (controller.signal.aborted) return;
        onLog(formatDiagnostics(error, { stage: "dev" }) + "\n", "stderr");
        if (!res.headersSent)
          res.writeHead(error.statusCode ?? (error.code === "DEVELOPMENT_GENERATION_EXPIRED" ? 410 : 500), {
            "content-type": "text/plain; charset=utf-8",
          });
        res.end("Development resource unavailable; see compiler diagnostics.");
      })
      .finally(() => {
        req.off("aborted", cancel);
        res.off("close", disconnected);
      });
  };
  const transport = await createLocalHttpServer({
    protocol: network?.config.protocol,
    directory: runtimeRoot,
    handler: handleRequest,
  });
  const { server: httpServer, scheme, certificate } = transport;
  if (certificate)
    onLog(`[network] HTTPS h2 certificate=${certificate.file} SPKI=${certificate.spkiSha256}\n`, "stdout");
  async function handle(req, res, signal) {
    // Loopback only, with DNS-rebinding protection on the routes outside Vite.
    const url = new URL(req.url, `${scheme}://localhost`);
    const host = req.headers.host ?? req.headers[":authority"] ?? "invalid";
    const authority = new URL(`${scheme}://${host}`);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(authority.hostname)) return res.writeHead(403).end();
    if (req.headers.origin && req.headers.origin !== `${scheme}://${host}`) return res.writeHead(403).end();
    if (!["GET", "HEAD"].includes(req.method)) return res.writeHead(405, { Allow: "GET, HEAD" }).end();
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    const control =
      ["/@vite/client", "/@vite/env", viteEnvRoute].includes(url.pathname) ||
      /^\/__compiler\/(?:status|client\.mjs|dev-page-patch\.mjs|search\/|units\/|demand\/)/u.test(
        url.pathname,
      );
    const reply = (code, body) => {
      const content = req.method === "HEAD" ? undefined : body;
      if (network && !control) return network.send(res, content, { status: code, signal });
      res.writeHead(code);
      res.end(content);
    };
    // Generation selection and immutable object locators are development
    // coordination. Simulate the delivered resource once, at its final URL.
    const redirect = () => {
      signal.throwIfAborted();
      res.writeHead(302);
      res.end();
    };
    const respond = (body, type = "text/html; charset=utf-8", code = 200) => {
      res.setHeader("content-type", type);
      return reply(code, body);
    };
    const immutable = (bytes, hash, type) => {
      const etag = `"${hash}"`;
      res.setHeader("cache-control", "private, max-age=31536000, immutable");
      res.setHeader("etag", etag);
      const candidates = String(req.headers["if-none-match"] ?? "")
        .split(",")
        .map((value) => value.trim().replace(/^W\//u, ""));
      if (candidates.includes("*") || candidates.includes(etag)) return reply(304);
      res.setHeader("accept-ranges", "bytes");
      const range = req.headers.range;
      if (range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
        const match = /^bytes=(\d*)-(\d*)$/u.exec(range),
          start = match?.[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match?.[2])),
          end = match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
        if (
          !match ||
          !(match[1] || match[2]) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start > end ||
          start >= bytes.length
        ) {
          res.setHeader("content-range", `bytes */${bytes.length}`);
          return respond("", type, 416);
        }
        res.setHeader("content-range", `bytes ${start}-${end}/${bytes.length}`);
        res.setHeader("content-length", end - start + 1);
        return respond(bytes.subarray(start, end + 1), type, 206);
      }
      res.setHeader("content-length", bytes.length);
      return respond(bytes, type);
    };
    const objectRoute = url.pathname.match(/^[/]__compiler[/]o[/]([a-f0-9]{64})[/]([^/]+)$/u);
    if (objectRoute) {
      const [, hash, name] = objectRoute;
      const admitted = deliveryManifests.resource(hash, name);
      if (!admitted) return respond("Resource not admitted by a committed generation", "text/plain", 404);
      const bytes = await new ContentStore(admitted.root).get(hash);
      // Even conditional requests validate the CAS before returning success.
      if (!bytes) throw Error("missing/corrupt committed artifact: " + name);
      return immutable(bytes, hash, mime[path.extname(name)] ?? "application/octet-stream");
    }
    // No project source, /@fs, transform endpoint or arbitrary Vite fallback.
    if (url.pathname === "/@vite/client" || url.pathname === "/@vite/env" || url.pathname === viteEnvRoute) {
      vite.middlewares(req, res, () => respond("Not found", "text/plain", 404));
      return;
    }
    if (url.pathname === endpoint + "status")
      return respond(JSON.stringify(controller.status()), mime[".json"]);
    if (url.pathname === endpoint + "dev-page-patch.mjs") return respond(await patchRuntime(), mime[".mjs"]);
    if (url.pathname === endpoint + "client.mjs")
      return respond(await readFile(new URL("./dev-client.mjs", import.meta.url)), mime[".mjs"]);
    const searchRoute = url.pathname.match(/^[/]__compiler[/]search[/]([a-f0-9]{64})$/u);
    if (searchRoute) {
      if (req.method === "HEAD") return respond("", mime[".json"], 405);
      return respond(JSON.stringify(await searchPage(searchRoute[1], { signal })), mime[".json"]);
    }
    const unitsRoute = url.pathname.match(/^[/]__compiler[/]units[/]([a-f0-9]{64})$/u);
    if (unitsRoute) {
      if (req.method === "HEAD") return respond("", mime[".json"], 405);
      const values = url.searchParams.getAll("ordinal"),
        bases = url.searchParams.getAll("from");
      if (
        bases.length > 1 ||
        (bases.length && (values.length || !/^[a-f0-9]{64}$/u.test(bases[0]))) ||
        (!bases.length && !values.length) ||
        values.length > 64 ||
        values.some((value) => !/^(0|[1-9][0-9]*)$/u.test(value))
      )
        return respond("Invalid unit ordinals", "text/plain", 400);
      return respond(
        JSON.stringify(await unitsPage(unitsRoute[1], values.map(Number), { signal, from: bases[0] })),
        mime[".json"],
      );
    }
    const demandRoute = url.pathname.match(/^[/]__compiler[/]demand[/]([a-f0-9]{64})$/u);
    if (demandRoute) {
      const generation = demandRoute[1];
      if (!draftRecipes.has(generation) || !developmentDocuments)
        return respond("Draft expired", "text/plain", 410);
      const inputs = url.searchParams.getAll("unit");
      if (req.method === "HEAD" && inputs.length) return respond("", mime[".json"], 405);
      if (inputs.length > 64) return respond("Too many units", "text/plain", 400);
      const range = {};
      for (const name of ["from", "limit"])
        if (url.searchParams.has(name)) {
          const values = url.searchParams.getAll(name),
            value = values[0];
          if (inputs.length || values.length !== 1 || !/^(0|[1-9][0-9]*)$/u.test(value))
            return respond("Invalid directory range", "text/plain", 400);
          range[name] = Number(value);
        }
      return respond(
        JSON.stringify(
          inputs.length
            ? await developmentDocuments.demand(generation, inputs, { includePending: false, signal })
            : await developmentDocuments.directory(generation, range),
        ),
        mime[".json"],
      );
    }
    const advertisedBase = controller.receipt?.base ?? base;
    if (url.pathname === "/" && (advertisedBase !== "/" || entry)) {
      res.setHeader("location", advertisedBase + (entry ? encodeURI(entry) : "") + url.search);
      return redirect();
    }
    if (url.pathname === advertisedBase.slice(0, -1)) {
      res.setHeader("location", advertisedBase + url.search);
      return redirect();
    }
    const unitResource = url.pathname.match(/^[/]__compiler[/]u[/]([a-f0-9]{64})([/].*)$/u);
    const searchResource = url.pathname.match(/^[/]__compiler[/]s[/]([a-f0-9]{64})([/].*)$/u);
    const draftRoute = url.pathname.match(/^\/__compiler\/d\/([a-f0-9]{64})(\/.*)$/);
    const versioned =
      unitResource ??
      searchResource ??
      draftRoute ??
      url.pathname.match(/^\/__compiler\/g\/([a-f0-9]{64})(\/.*)$/);
    const scope = unitResource ? "units" : searchResource ? "search" : draftRoute ? "page" : null;
    const deliveryScope = scope ?? (versioned ? "complete" : null);
    let receipt = deliveryScope ? deliveryManifests.row(deliveryScope, versioned[1]) : controller.receipt;
    if (draftRoute && !receipt) receipt = await draftPage(draftRoute[1], { signal });
    const selectedBase = receipt?.base ?? base;
    const requestedPath = versioned ? versioned[2] : url.pathname;
    if (versioned && !receipt)
      return respond(
        "Development baseline unavailable after restart. Open the unversioned page to reload.",
        "text/plain",
        410,
      );
    if (!requestedPath.startsWith(selectedBase)) return respond("Not found", "text/plain", 404);
    let relative;
    try {
      relative = decodeURIComponent(requestedPath.slice(selectedBase.length));
    } catch {
      return respond("Invalid path", "text/plain", 400);
    }
    if (
      relative.includes("\\") ||
      relative.includes("\0") ||
      relative.split("/").some((part) => part === "." || part === "..")
    )
      return respond("Invalid path", "text/plain", 400);
    if (!receipt)
      return respond(
        "<!doctype html><h1>Compiler is preparing the first generation</h1>" + injection(null),
        mime[".html"],
        503,
      );
    if (!relative || relative.endsWith("/")) relative += "index.html";
    if (!versioned) {
      res.setHeader("location", `${endpoint}g/${receipt.generation}${url.pathname}${url.search}`);
      return redirect();
    }
    if (
      unitResource &&
      (relative.endsWith(".html") || path.posix.basename(relative) === config.site.indexFile)
    )
      return respond("Unit delivery is not a complete page or global search generation", mime[".json"], 409);
    if (draftRoute && path.posix.basename(relative) === config.site.indexFile)
      return respond("Current search must be produced through the demand endpoint", mime[".json"], 409);
    if (deliveryScope) {
      receipt = await deliveryManifests.lookup(deliveryScope, versioned[1], relative);
      signal.throwIfAborted();
    }
    if (searchResource && relative.endsWith(".html")) {
      // A search generation spans documents and is not their compiler baseline.
      // Redirect to the selected document generation before its resources load.
      const draft = receipt.pageDrafts?.[relative],
        generation = draft ?? receipt.baseGeneration;
      if (!draft && !receipt.hash)
        return respond("Not compiled in this search generation", "text/plain", 404);
      res.setHeader(
        "location",
        endpoint +
          (draft ? "d/" : "g/") +
          generation +
          selectedBase +
          relative.split("/").map(encodeURIComponent).join("/") +
          url.search,
      );
      return redirect();
    }
    const hash = deliveryScope ? receipt?.hash : receipt.snapshot.get(relative);
    if (!hash && relative === "index.html" && !scope) {
      const complete = receipt.snapshot ? receipt : await manifest(versioned[1]);
      const pages = Object.keys(complete.snapshot.record())
        .filter((file) => file.endsWith(".html"))
        .sort();
      return respond(
        `<!doctype html><meta charset="utf-8"><title>Compiler development</title><h1>已编译页面</h1><ul>${pages.map((file) => `<li><a href="${escape(`${endpoint}g/${receipt.generation}${selectedBase}` + file.split("/").map(encodeURIComponent).join("/"))}">${escape(file)}</a></li>`).join("")}</ul>` +
          injection(receipt.generation),
      );
    }
    if (!hash) return respond("Not compiled in the selected collections", "text/plain", 404);
    const extension = path.extname(relative);
    // Terminal resources have no URL-relative imports. JS/CSS and SVG preserve
    // their generation directory so relative modules, fonts and hrefs stay valid.
    if ([".bin", ".json", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff2", ".pdf"].includes(extension)) {
      const name = "resource" + extension;
      deliveryManifests.admitResource(hash, name, receipt.artifactRoot);
      res.setHeader("cache-control", "private, max-age=31536000, immutable");
      res.setHeader("location", `${endpoint}o/${hash}/${name}`);
      return redirect();
    }
    const bytes = await new ContentStore(receipt.artifactRoot).get(hash);
    if (!bytes) throw Error(`missing/corrupt committed artifact: ${relative}`);
    res.setHeader("x-compiler-generation", receipt.generation);
    res.setHeader("etag", `"${hash}${relative.endsWith(".html") ? "-" + receipt.generation : ""}"`);
    if (relative.endsWith(".html")) {
      const html = bytes.toString("utf8");
      return respond(
        /<\/head>/i.test(html)
          ? html.replace(/<\/head>/i, injection(receipt.generation) + "</head>")
          : html + injection(receipt.generation),
      );
    }
    return immutable(bytes, hash, mime[extension] ?? "application/octet-stream");
  }
  function injection(generation) {
    return `${autoReload ? '<meta name="compiler-dev-auto-reload" content="true">' : ""}<meta name="compiler-dev-source-meta" content="${escape(config.site.sourceDigestMeta ?? "")}"><meta name="compiler-dev-generation" content="${escape(generation ?? "")}"><script type="module" src="${endpoint}client.mjs"></script>`;
  }
  let watchWitness = new Map(),
    watchRevision = 0,
    changingWatchInputs = 0;
  const watched = new Set([...inputs.directories, ...inputs.files]);
  const watchInputs = () => {
    if (!watch) return;
    const additions = [...inputs.directories, ...inputs.files, ...dynamic].filter(
      (file) => !watched.has(file),
    );
    for (const file of additions) watched.add(file);
    const external = additions.filter(
      (file) => !inputs.directories.some((directory) => inside(directory, file) && directory !== file),
    );
    if (external.length) vite.watcher.add([...external, ...external.map((file) => path.dirname(file))]);
  };
  const acceptWatchInputs = async (result, nextInputs = inputs) => {
    changingWatchInputs++;
    watchRevision++;
    const before = { inputs, dynamic };
    try {
      inputs = nextInputs;
      dynamic = new Set(result.watchFiles ?? []);
      watchInputs();
      await updateDevelopmentInputScope(
        watchWitness,
        root,
        before,
        { inputs, dynamic },
        managedInputs,
        (file) => Boolean(developmentChange(file, inputs, dynamic, "change")),
      );
    } finally {
      changingWatchInputs--;
    }
  };
  async function rebuild(change = {}) {
    if (controller.receipt && (await presentationBuild?.accept(change))) {
      const result = await controller.present(change);
      if (result && !closed) {
        base = result.base;
        await acceptWatchInputs(result);
      }
      return result;
    }
    if (!sourceRoot && !build) {
      const report = await (
        await import("../authoring/authoring-maintenance.mjs")
      ).maintainAuthoring({ root });
      for (const item of report.changed) if (item.hash) maintainedHashes.set(item.file, item.hash);
      for (const diagnostic of report.diagnostics) onLog(diagnostic, "stderr");
    }
    if (change.restart) {
      const nextRuntime = await developmentRuntimeIdentity(root, inputs, dynamic);
      change = { ...change, restart: runtimeIdentity !== null && runtimeIdentity !== nextRuntime };
      runtimeIdentity = nextRuntime;
      if (change.restart) patchBundle = null;
    }
    const result = await controller.rebuild(change);
    if (result && !result.developmentDrafts && !closed) {
      config = await loadConfig();
      base = result.base;
      await acceptWatchInputs(result, watchScope());
    }
    return result;
  }
  const trigger = (change) => {
    watchRevision++;
    void rebuild(change).catch((error) =>
      reportCompilerFailure(error, { stage: "dev", write: (text) => onLog(text, "stderr") }),
    );
  };
  controller = new DevController({
    request,
    presentation:
      presentationBuild &&
      (async ({ baseline, change, signal }) => {
        const result = await presentationBuild.build({ baseline, change, signal });
        signal.throwIfAborted();
        await deliveryManifests.publish(
          "complete",
          {
            generation: result.generation,
            snapshot: result[OUTPUT_SNAPSHOT] ?? new OutputSnapshot(result.outputs),
            artifactRoot: result.artifactRoot,
            base: developmentReceiptBase(result),
          },
          { signal },
        );
        return result;
      }),
    build: async (input, options) => {
      runtimeIdentity ??= await developmentRuntimeIdentity(root, inputs, dynamic);
      if (!build && !sourceRoot) {
        sourceMaintenance = (async () => {
          const { maintainSources } = await import("../authoring/maintenance/source-maintenance.mjs");
          for (const scope of developmentMaintenanceScopes(
            root,
            inputs.source,
            input.collections,
            input.changeSet,
          )) {
            const report = await maintainSources({ root, scope, write: true, signal: sourceLifetime.signal });
            for (const item of report.results) {
              maintainedHashes.set(path.join(root, item.document), item.hashes.markdown);
              if (item.hashes.metadata)
                maintainedHashes.set(
                  sourceMetadataPath(path.join(root, item.document)),
                  item.hashes.metadata,
                );
            }
            if (report.tasks.length)
              throw Error(
                `source maintenance has ${report.tasks.length} unresolved tasks; use make sources ACTION=next SCOPE=${scope}`,
              );
          }
        })();
        try {
          await sourceMaintenance;
        } finally {
          sourceMaintenance = null;
        }
      }
      const changed = input.changeSet?.changes ?? [];
      const baseline = controller.receipt;
      const canPrepare =
        developmentDocuments &&
        inputSnapshot &&
        !input.force &&
        input.changeSet?.continuity === "continuous" &&
        changed.length > 0 &&
        changed.length <= 4 &&
        changed.every(
          (change) =>
            change.event === "change" &&
            !change.membershipChanged &&
            baseline?.developmentDocuments?.[change.path],
        );
      if (canPrepare) {
        const dirty = new Set(changed.map((change) => change.path));
        let valid = true;
        for (const [file, before] of Object.entries(inputWitness))
          if (!dirty.has(file)) {
            try {
              if ((await inputSnapshot.hash(file)) !== before.hash) {
                valid = false;
                break;
              }
            } catch (error) {
              if (["ENOENT", "EISDIR", "EINVAL"].includes(error.code)) {
                valid = false;
                break;
              }
              throw error;
            }
          }
        if (valid) {
          const drafts = [];
          for (const change of changed) {
            const prepared = await developmentDocuments.prepare(baseline.developmentDocuments[change.path], {
              signal: input.signal,
            });
            if (prepared.status !== "pending") {
              valid = false;
              break;
            }
            const draft = {
              generation: prepared.generation,
              relative: prepared.relative,
              sourceDigest: prepared.sourceDigest,
              pending: prepared.pendingCount,
              baseGeneration: baseline.generation,
            };
            draftRecipes.set(draft.generation, draft);
            drafts.push(draft);
          }
          if (valid) {
            while (draftRecipes.size > 16) draftRecipes.delete(draftRecipes.keys().next().value);
            return { developmentDrafts: drafts, committed: false };
          }
        }
      }
      let result;
      if (build) result = await build(input, options);
      else {
        const request = {
          ...input,
          developmentDemand: true,
          commentReview: "preview",
          semanticAdmission: input.semanticAdmission ?? "configured",
        };
        await withTask({ action: "准备开发构建的源码与索引运行时", object: root }, async () => {
          const [{ acquireCommandInputLock }, { prepareBuildSources }, { prepareHostIndexRuntime }] =
            await Promise.all([
              import("../command/inputs/command-acquisition-lock.mjs"),
              import("../source/inputs/project-source-preparation.mjs"),
              import("../index/host-index-runtime-preparation.mjs"),
            ]);
          const { signal } = request;
          const release = await acquireCommandInputLock(
            path.join(root, ".cache/command-inputs/command.lock"),
            {
              signal,
            },
          );
          try {
            const environment = { ...process.env, ...hostEnvironment };
            const projects = await prepareBuildSources(root, request, loadProjectSettings(root), {
              signal,
              environment,
            });
            await prepareHostIndexRuntime(root, { projects, signal, environment });
          } finally {
            await release();
          }
        });
        result = await host.run(request, options);
      }
      if (!/^[a-f0-9]{64}$/.test(result.generation)) throw Error("invalid development generation");
      const view = {
        generation: result.generation,
        snapshot: result[OUTPUT_SNAPSHOT] ?? new OutputSnapshot(result.outputs),
        artifactRoot: result.artifactRoot,
        base: developmentReceiptBase(result),
      };
      await deliveryManifests.publish("complete", view, { signal: input.signal });
      if (result.developmentDocuments && result.developmentInputs) {
        await developmentDocuments?.close();
        developmentDocuments = new DevelopmentDocuments({
          cacheRoot: result.artifactRoot,
          hostBudget: true,
          memoryBytes: Math.min(
            8 * 2 ** 30,
            Math.max(256 * 2 ** 20, Math.floor((result.resources?.memoryBytes ?? 32 * 2 ** 30) / 4)),
          ),
        });
        await developmentSearch?.close();
        developmentSearch = new DevelopmentSearch({ cacheRoot: result.artifactRoot });
        const witness = await new ContentStore(result.artifactRoot).get(result.developmentInputs);
        if (!witness) throw Error("development input proof is missing");
        inputWitness = JSON.parse(witness);
        inputSnapshot = new InputSnapshot(inputWitness);
      }
      return Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(result),
          base: { value: view.base, enumerable: true },
        },
      );
    },
    notify,
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    sourceLifetime.abort();
    clearInterval(timer);
    await finishWithCleanup(null, [
      () => controller.close(),
      () => reconciliation,
      () => Promise.all([searchLoads.close(), draftLoads.close(), unitLoads.close()]),
      () => developmentDocuments?.close(),
      () => developmentSearch?.close(),
      () => host?.close(),
      () => vite?.close(),
      () => transport.close(),
      () => deliveryManifests.close(),
      () => rm(runtimeRoot, { recursive: true, force: true }),
    ]);
  };
  try {
    const sharedRoot = path.join(root, config.site.buildCacheDir, "compiler", "shared");
    await mkdir(sharedRoot, { recursive: true });
    await deliveryManifests.hold(sharedRoot);
    watchWitness = await developmentInputWitness(root, inputs, dynamic, managedInputs);
    let watcherReady;
    const ready = new Promise((resolve) => (watcherReady = resolve));
    vite = await createServer({
      configFile: false,
      envFile: false,
      root: runtimeRoot,
      base: "/",
      publicDir: false,
      cacheDir: path.join(runtimeRoot, "vite-cache"),
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        middlewareMode: { server: httpServer },
        hmr: { server: httpServer, overlay: false, ...(scheme === "https" ? { protocol: "wss" } : {}) },
        fs: { strict: true, allow: [runtimeRoot, viteEnvFile] },
        cors: false,
        // Compiler receipts, not Vite's independent source graph, admit updates.
        hotUpdateEnvironments: async () => {},
        watch: {
          ignoreInitial: true,
          followSymlinks: false,
          ignored: (file) => {
            file = path.resolve(file);
            // Watch membership on declared parents, but prune unrelated trees.
            // Watching individual missing siblings alone can lose their creation
            // with chokidar's basename-filtered parent fallback.
            const targets = [...inputs.directories, ...inputs.files, ...dynamic, runtimeRoot];
            return (
              !targets.some((target) => inside(file, target)) &&
              ![...inputs.directories, runtimeRoot].some((directory) => inside(directory, file)) &&
              !dynamic.has(file)
            );
          },
        },
      },
      plugins: [
        {
          name: "compiler-dependency-watch",
          configureServer(server) {
            server.watcher.once("ready", watcherReady);
            if (watch)
              server.watcher.add([
                root,
                ...inputs.directories,
                ...inputs.files.map((file) => path.dirname(file)),
              ]);
            server.watcher.on("all", async (_event, file) => {
              if (closed || !watch) return;
              if (managedInputs.some((input) => inside(path.resolve(root, input), path.resolve(file))))
                return;
              const change = developmentChange(file, inputs, dynamic, _event);
              if (!change) return;
              const witness = await developmentFileWitness(path.resolve(file));
              if (witness === null) watchWitness.delete(path.resolve(file));
              else watchWitness.set(path.resolve(file), witness);
              if (sourceMaintenance) await sourceMaintenance.catch(() => {});
              if (closed || !watch) return;
              const expected = maintainedHashes.get(path.resolve(file));
              if (expected && digest(await readFile(file).catch(() => Buffer.alloc(0))) === expected) return;
              trigger(change);
            });
            server.watcher.on("error", (error) => {
              onLog(`[compiler:watch] ${error.message}; reconciliation remains enabled\n`, "stderr");
              notify({ type: "watch-error", error: error.message });
            });
          },
        },
      ],
    });
    await ready;
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, "127.0.0.1", () => {
        httpServer.off("error", reject);
        resolve();
      });
    });
    for (const event of events) notify(event);
    // A dropped runtime-change event must not leave cached ESM imports stale.
    // Reconciliation is measured work, not counted as an edit latency sample.
    if (reconcileMs > 0)
      timer = setInterval(() => {
        if (closed || controller.status().busy || changingWatchInputs || reconciliation) return;
        reconciliation = (async () => {
          const revision = watchRevision;
          const observed = await developmentInputWitness(root, inputs, dynamic, managedInputs);
          if (closed || revision !== watchRevision || controller.status().busy || changingWatchInputs) return;
          const change = developmentWitnessChange(watchWitness, observed);
          watchWitness = observed;
          if (change) await rebuild(change);
        })()
          .catch((error) => {
            if (closed) return;
            onLog(formatDiagnostics(error, { stage: "dev-reconcile" }) + "\n", "stderr");
            notify({ type: "watch-error", error: error.message });
          })
          .finally(() => {
            reconciliation = null;
          });
      }, reconcileMs);
    if (initial) {
      const accepted = await initial();
      if (accepted) {
        await deliveryManifests.publish("complete", {
          generation: accepted.generation,
          snapshot: accepted[OUTPUT_SNAPSHOT] ?? new OutputSnapshot(accepted.outputs),
          artifactRoot: accepted.artifactRoot,
          base: developmentReceiptBase(accepted),
        });
        controller.receipt = accepted;
        base = accepted.base;
        await acceptWatchInputs(accepted);
      }
    }
    trigger({ reason: "initial" });
    return {
      url: `${scheme}://127.0.0.1:${httpServer.address().port}${base}`,
      controller,
      rebuild,
      close,
      outputRoot,
      httpServer,
      certificate,
      vite,
    };
  } catch (error) {
    await finishWithCleanup(error, [close]);
    throw error;
  }
}

export function parseDevOptions(argv) {
  const request = { collections: [] };
  let port = 4321;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i],
      value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(`missing value for ${arg}`);
    if (arg === "--collection") request.collections.push(value);
    else if (arg === "--profile" && ["memory", "balanced", "speed"].includes(value)) request.profile = value;
    else if (arg === "--port" && /^\d+$/.test(value) && Number(value) <= 65535) port = Number(value);
    else throw Error(`invalid development option: ${arg} ${value}`);
  }
  request.collections = [...new Set(request.collections)].sort();
  return { request, port };
}

export async function mainDev(argv = process.argv.slice(2)) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const options = await inDiagnosticContext({ stage: "arguments" }, () => parseDevOptions(argv));
  await import("../../scripts/generate-public-config.mjs");
  const starting = createDevelopmentServer({ root, ...options });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void starting
      .catch(() => null)
      .then((server) => server?.close())
      .catch(async (error) => {
        await reportCompilerFailure(error, { stage: "cleanup" });
        process.exitCode = 1;
      });
  };
  // The terminal and Make can both signal the command. Keep handling signals while cleanup drains.
  for (const event of ["SIGINT", "SIGTERM"]) process.on(event, shutdown);
  const server = await starting;
  if (!shuttingDown) console.log(`[compiler:dev] ${server.url} (isolated output: ${server.outputRoot})`);
  return server;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCompilerCli(() => mainDev(), { stage: "dev" });
}
