import { ensureDiagramRuntime } from "../diagram-runtime";
import type { LogicalComponentPresentation } from "../../logical/state/logical-component-state";
import type { LogicalDocument, LogicalDocumentPaths } from "../../logical/logical-document";
import type { RetainedReadingComponent } from "../../reading/windows/reading-component";

export type DiagramPreparationOptions = {
  signal: AbortSignal;
  document?: LogicalDocument;
  paths?: LogicalDocumentPaths;
  live: HTMLElement;
  /** Ordinary reader commits may retain a matching live component window. */
  reuseLive?: boolean;
  retained?: ReadonlyMap<string, RetainedReadingComponent>;
  /** Native neighbours support flow measurement without demanding their scene. */
  include?: (figure: HTMLElement) => boolean;
  readState?: (keys: string[], signal: AbortSignal) => Promise<Map<string, unknown>>;
  componentPresentation?: LogicalComponentPresentation;
  targets: ({ kind: "owner"; id: string } | { kind: "node"; key: string })[];
};
export type { PreparedReadingComponents as PreparedDiagrams } from "../../reading/windows/reading-component";
import type { PreparedReadingComponents as PreparedDiagrams } from "../../reading/windows/reading-component";

declare global {
  interface Window {
    __airiDiagramRetain?: (
      figure: HTMLElement,
      document: LogicalDocument,
      signal: AbortSignal,
    ) => RetainedReadingComponent | undefined;
    __airiDiagramPrepare?: (
      root: HTMLElement,
      options: DiagramPreparationOptions,
    ) => Promise<PreparedDiagrams>;
  }
}

export function retainDiagramComponent(
  figure: HTMLElement,
  document: LogicalDocument,
  signal: AbortSignal,
): RetainedReadingComponent | undefined {
  // A mounted controller already belongs to the loaded classic runtime.
  // Merely retaining prose must not load that optional runtime.
  return window.__airiDiagramRetain?.(figure, document, signal);
}

/** A native component joins its reader's preparation, without activating
 * private controllers, publishing presentation edits, or opening another
 * document. The ordinary runtime remains the renderer and geometry owner. */
export async function prepareDiagramComponents(
  root: HTMLElement,
  options: DiagramPreparationOptions,
): Promise<PreparedDiagrams> {
  if (
    ![...root.querySelectorAll<HTMLElement>("[data-diagram]")].some(
      (figure) => !options.include || options.include(figure),
    )
  )
    return { validate() {}, commit() {}, release() {} };
  await ensureDiagramRuntime();
  options.signal.throwIfAborted();
  if (!window.__airiDiagramPrepare) throw Error("图形运行时缺少原生准备接口");
  return window.__airiDiagramPrepare(root, options);
}
