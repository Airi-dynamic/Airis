import { readerCompanionUrl } from "../../resources/reader-companion";
import { ResourceFailure, reportResourceFailure } from "../../resources/resource-failure";
import { SearchEngine } from "../engine/engine";
import { PageCorpusTransport } from "../index/page-corpus-transport";
import { hydratePageRanges } from "../engine/ranges";
import type { SearchRequest, SearchResult, SearchResultDelivery } from "../engine/types";
import { PageSegmentCache } from "../index/segment-cache";
import { SearchSession, type SessionCommand } from "../engine/session";
import { FileResourceHost } from "../../resources/resource-channel";
import { resources } from "../../resources/resource-provider";
import { inflateContentText } from "../../resources/content-gzip";
import { SharedReads } from "../../resources/shared-read";

declare const __AIRI_SEARCH_WORKER_FILE__: string;
const workerUrl = readerCompanionUrl(
  typeof __AIRI_SEARCH_WORKER_FILE__ === "undefined" ? null : __AIRI_SEARCH_WORKER_FILE__,
);
const workerReads = new SharedReads<string>();
let workerSource: string | undefined;
async function readWorkerSource(signal: AbortSignal) {
  if (workerSource !== undefined) return workerSource;
  return workerReads.read(workerUrl!, signal, async (sharedSignal) => {
    const bytes = await resources.read(
      {
        url: workerUrl!,
        digest: __AIRI_SEARCH_WORKER_FILE__.slice(0, -3),
        encoding: "payload-script",
        cache: "parallel",
      },
      sharedSignal,
    );
    return (workerSource = await inflateContentText(bytes, sharedSignal));
  });
}
export class SearchService {
  private worker: Worker | null = null;
  private pageTransport = new PageCorpusTransport();
  private fileResources: FileResourceHost | null = null;
  private engine = new SearchEngine(() => dispatchEvent(new Event("airi:search-index-ready")));
  private revision = 0;
  private corpusVersion = 0;
  private controller: AbortController | null = null;
  private segments: SearchRequest["segments"];
  private source: string | undefined;
  private updates: SearchRequest["updates"];
  private receivedSegments = new PageSegmentCache();
  private pending: {
    req: SearchRequest;
    deliver: SearchResultDelivery;
    confirmPage?: () => void;
    dispatched: boolean;
    commands: SessionCommand[];
  } | null = null;
  private session: SearchSession | null = null;
  private catalogRevision = 0;
  private catalogController: AbortController | null = null;
  private catalogDeliver: ((r: SearchResult) => void) | null = null;
  private workerPreparation: Promise<void> | null = null;
  private lifetime = new AbortController();
  private pageSeedPending = true;
  private startWorker(): Promise<void> {
    return (this.workerPreparation ??= this.prepareWorker());
  }
  prepareCollection(url: string) {
    if (!workerUrl || this.lifetime.signal.aborted) return;
    void this.startWorker().then(() => this.worker?.postMessage({ prepareCollection: url }));
  }
  cancelPreparation() {
    void this.workerPreparation?.then(() => this.worker?.postMessage({ prepareCollection: "" }));
  }
  private async prepareWorker() {
    try {
      if (!workerUrl) return;
      const source = await readWorkerSource(this.lifetime.signal);
      this.lifetime.signal.throwIfAborted();
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        this.worker = new Worker(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (typeof location !== "undefined" && location.protocol === "file:") {
        const channel = new MessageChannel();
        this.fileResources = new FileResourceHost(channel.port1);
        this.worker.postMessage({ resourcePort: channel.port2 }, [channel.port2]);
      }
      this.worker.onmessage = async ({ data }) => {
        if (data.event === "resource-unavailable") {
          if ((data.reason === "missing" || data.reason === "integrity") && typeof data.url === "string")
            reportResourceFailure(new ResourceFailure("搜索资源暂不可用", data.reason, data.url));
          return;
        }
        if (data.catalogId !== undefined) {
          if (data.catalogId === this.catalogRevision) this.catalogDeliver?.(data.result);
          return;
        }
        // Keep even cancelled deliveries: the Worker may already have posted
        // their immutable metadata before the newer input cancelled the UI.
        if (data.page && data.corpusVersion === this.corpusVersion) {
          if (data.id === this.revision) hydratePageRanges(data.result);
          this.receivedSegments.hydrate(data.result.hits);
        }
        if (data.event === "page-ready") dispatchEvent(new Event("airi:search-index-ready"));
        else if (data.id === this.revision && (!data.page || data.corpusVersion === this.corpusVersion)) {
          const controller = this.controller;
          if (data.result.pageMatches && controller) {
            try {
              data.result = await this.preparePageResult(data.result, controller.signal);
            } catch (error) {
              if (!controller.signal.aborted && data.id === this.revision)
                this.pending?.deliver({
                  hits: [],
                  total: 0,
                  complete: true,
                  error: (error as Error).message,
                });
              return;
            }
            if (
              controller.signal.aborted ||
              data.id !== this.revision ||
              data.corpusVersion !== this.corpusVersion
            )
              return;
          }
          if (data.page && data.result.complete && !data.result.error) this.pending?.confirmPage?.();
          const worker = this.worker;
          let accepted = true;
          try {
            accepted = (await this.pending?.deliver(data.result)) !== false;
          } finally {
            if (data.pagePreview !== undefined && worker === this.worker && data.id === this.revision)
              worker?.postMessage({
                id: data.id,
                pagePreview: { sequence: data.pagePreview, accepted },
              });
          }
        }
      };
      const recoverWorker = () => {
        const worker = this.worker;
        if (!worker) return;
        // A queued error from the disposed Worker must not replay a newer query.
        this.worker = null;
        this.pageTransport.reset();
        this.pageSeedPending = true;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.onmessage = null;
        worker.terminate();
        this.fileResources?.dispose();
        this.fileResources = null;
        this.catalogDeliver?.({ hits: [], total: 0, complete: true, error: "文档目录暂不可用，请重试" });
        if (this.pending)
          this.query(
            { ...this.pending.req, segments: this.segments, source: this.source, updates: this.updates },
            this.pending.deliver,
          );
      };
      this.worker.onerror = (event) => {
        event.preventDefault();
        recoverWorker();
      };
      // Deserialization failure does not raise an ErrorEvent. Without this
      // listener the pending UI can remain loading forever despite a valid corpus.
      this.worker.onmessageerror = recoverWorker;
    } catch {
      this.worker?.terminate();
      this.fileResources?.dispose();
      this.fileResources = null;
      this.worker = null;
    }
  }
  cancel() {
    this.revision++;
    this.controller?.abort();
    this.worker?.postMessage({ id: this.revision });
    this.pending = null;
    this.session = null;
  }
  private preparePageResult(result: SearchResult, signal: AbortSignal): SearchResult {
    if (!result.pageMatches) return result;
    if (result.pageMatches.root.extent !== result.total) throw Error("搜索结果总数与逻辑目录不一致");
    signal.throwIfAborted();
    return result;
  }
  control(command: SessionCommand) {
    if (this.pending?.req.op !== "global") return;
    if (!this.pending.dispatched) {
      this.pending.commands.push(command);
      return;
    }
    if (this.worker) this.worker.postMessage({ id: this.revision, command });
    else this.session?.command(command);
  }
  cancelCatalog() {
    this.catalogRevision++;
    this.catalogController?.abort();
    this.worker?.postMessage({ catalogId: this.catalogRevision });
    this.catalogDeliver = null;
  }
  catalog(req: SearchRequest, deliver: (r: SearchResult) => void) {
    if (this.lifetime.signal.aborted) return;
    this.cancelCatalog();
    const id = this.catalogRevision;
    this.catalogDeliver = deliver;
    const controller = (this.catalogController = new AbortController());
    void this.startWorker()
      .then(async () => {
        if (controller.signal.aborted || id !== this.catalogRevision) return;
        if (this.worker) {
          this.worker.postMessage({ catalogId: id, request: req });
          return;
        }
        const result = await this.engine.run(req, controller.signal, () => {});
        if (id === this.catalogRevision) deliver(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) deliver({ hits: [], total: 0, complete: true, error: e.message });
      });
  }
  query(req: SearchRequest, deliver: SearchResultDelivery) {
    if (this.lifetime.signal.aborted) return;
    this.cancel();
    if (req.source !== undefined || req.segments !== undefined) {
      this.segments = req.segments;
      this.source = req.source;
      this.updates = req.updates;
      this.pageSeedPending = true;
    } else if (req.updates) {
      this.updates = req.updates;
      this.pageSeedPending = true;
    }
    const id = this.revision;
    this.pending = { req, deliver, dispatched: false, commands: [] };
    const controller = (this.controller = new AbortController());
    void this.startWorker()
      .then(() => {
        if (controller.signal.aborted || id !== this.revision) return;
        // A newer keystroke may replace a seed or update-bearing query before dispatch.
        if (req.op === "page" && this.pageSeedPending)
          req = { ...req, source: this.source, segments: this.segments, updates: this.updates };
        this.runQuery(req, deliver, id, controller);
      })
      .catch((error) => {
        if (!controller.signal.aborted && id === this.revision)
          deliver({ hits: [], total: 0, complete: true, error: error.message });
      });
  }
  private runQuery(
    req: SearchRequest,
    deliver: SearchResultDelivery,
    id: number,
    controller: AbortController,
  ) {
    const transport = this.worker && req.op === "page" ? this.pageTransport.stage(req) : null;
    const wire = transport?.request ?? req;
    // A presentation refresh can resend the same seed with empty deltas.
    // Keep acknowledged metadata in both realms when no corpus bytes changed.
    if (
      wire.source !== undefined ||
      wire.segments !== undefined ||
      wire.updates?.length ||
      wire.resetOwners?.length
    ) {
      this.receivedSegments.clear();
      this.corpusVersion++;
    }
    req = { ...req, corpusVersion: this.corpusVersion };
    const commands = this.pending!.commands;
    this.pending = { req, deliver, confirmPage: transport?.confirm, dispatched: true, commands: [] };
    if (req.op === "page") this.pageSeedPending = false;
    if (this.worker) {
      this.worker.postMessage({ id, request: { ...wire, corpusVersion: this.corpusVersion } });
      for (const command of commands) this.control(command);
      return;
    }
    const emit = async (result: SearchResult) => {
      if (id !== this.revision) return;
      const prepared = result.pageMatches ? await this.preparePageResult(result, controller.signal) : result;
      if (!controller.signal.aborted && id === this.revision) return deliver(prepared);
    };
    if (req.op === "global") {
      this.session = new SearchSession(id, req, emit);
      for (const command of commands) this.session.command(command);
      void this.session.run(this.engine, controller.signal);
      return;
    }
    void this.engine
      .run(req, controller.signal, emit)
      .then(emit)
      .catch((error) => {
        if (id === this.revision) emit({ hits: [], total: 0, complete: true, error: error.message });
      });
  }
  dispose() {
    this.lifetime.abort();
    this.cancelCatalog();
    this.cancel();
    this.engine.dispose();
    this.worker?.terminate();
    this.worker = null;
    this.fileResources?.dispose();
    this.fileResources = null;
    this.receivedSegments.clear();
  }
}
