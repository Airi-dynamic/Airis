import { SearchEngine } from "../engine/engine";
import type { SearchRequest } from "../engine/types";
import { SearchSession, type SessionCommand } from "../engine/session";
import { FileResourceClient } from "../../resources/resource-channel";
import { installWorkerFileReader } from "../../resources/resource-provider";
import { PageSegmentCache } from "../index/segment-cache";
let fileResources: FileResourceClient | null = null;
const engine = new SearchEngine(() => postMessage({ event: "page-ready" }));
let current: AbortController | null = null;
const sentSegments = new PageSegmentCache();
let session: SearchSession | null = null,
  sessionId = -1;
let catalog: AbortController | null = null;
let preparing: AbortController | undefined;
let pagePreview: { id: number; sequence: number; accept: (accepted: boolean) => void } | null = null;
globalThis.onmessage = async (
  event: MessageEvent<{
    id: number;
    request?: SearchRequest;
    command?: SessionCommand;
    catalogId?: number;
    prepareCollection?: string;
    pagePreview?: { sequence: number; accepted: boolean };
    resourcePort?: MessagePort;
  }>,
) => {
  if (event.data.prepareCollection !== undefined) {
    preparing?.abort();
    if (event.data.prepareCollection) {
      preparing = new AbortController();
      // The query owns errors and retries. It can also join this same read.
      await engine.prepareCollection(event.data.prepareCollection, preparing.signal).catch(() => {});
    }
    return;
  }
  if (event.data.resourcePort) {
    if (fileResources) {
      event.data.resourcePort.close();
      return;
    }
    fileResources = new FileResourceClient(event.data.resourcePort);
    installWorkerFileReader(fileResources.read);
    return;
  }
  if (event.data.pagePreview) {
    const { sequence, accepted } = event.data.pagePreview;
    if (pagePreview?.id === event.data.id && pagePreview.sequence === sequence) pagePreview.accept(accepted);
    return;
  }
  if (event.data.catalogId !== undefined) {
    catalog?.abort();
    if (!event.data.request) return;
    const c = (catalog = new AbortController()),
      { catalogId, request } = event.data;
    try {
      const result = await engine.run(request, c.signal, () => {});
      if (!c.signal.aborted) postMessage({ catalogId, result });
    } catch (e) {
      if (!c.signal.aborted)
        postMessage({
          catalogId,
          result: { hits: [], total: 0, complete: true, error: (e as Error).message },
        });
    }
    return;
  }
  if (event.data.command) {
    if (event.data.id === sessionId) session?.command(event.data.command);
    return;
  }
  current?.abort();
  session = null;
  const { id, request } = event.data;
  if (!request) return;
  if (
    request.op === "page" &&
    (request.source !== undefined ||
      request.segments !== undefined ||
      request.updates?.length ||
      request.resetOwners?.length)
  )
    sentSegments.clear();
  const controller = (current = new AbortController());
  let previewSequence = 0;
  if (request.op === "global") {
    sessionId = id;
    session = new SearchSession(id, request, (result) => {
      if (!controller.signal.aborted) postMessage({ id, result });
    });
    await session.run(engine, controller.signal);
    return;
  }
  try {
    const result = await engine.run(
      request.op === "page" ? { ...request, compactRanges: true } : request,
      controller.signal,
      (result) => {
        if (!controller.signal.aborted) {
          if (request.op === "page") result.hits = sentSegments.compact(result.hits);
          if (request.op === "page" && !result.complete)
            return new Promise<boolean>((resolve, reject) => {
              const sequence = ++previewSequence;
              const waiting = {
                id,
                sequence,
                accept(accepted: boolean) {
                  finish();
                  resolve(accepted);
                },
              };
              const finish = () => {
                controller.signal.removeEventListener("abort", abort);
                if (pagePreview === waiting) pagePreview = null;
              };
              const abort = () => {
                finish();
                reject(controller.signal.reason);
              };
              pagePreview = waiting;
              controller.signal.addEventListener("abort", abort, { once: true });
              try {
                postMessage({
                  id,
                  result,
                  page: true,
                  corpusVersion: request.corpusVersion,
                  pagePreview: sequence,
                });
              } catch (error) {
                finish();
                reject(error);
              }
            });
          postMessage({ id, result, page: request.op === "page", corpusVersion: request.corpusVersion });
        }
      },
    );
    if (!controller.signal.aborted) {
      if (request.op === "page") {
        result.hits = sentSegments.compact(result.hits);
      }
      postMessage({ id, result, page: request.op === "page", corpusVersion: request.corpusVersion });
    }
  } catch (error) {
    if (!controller.signal.aborted)
      postMessage({ id, result: { hits: [], total: 0, complete: true, error: (error as Error).message } });
  }
};
