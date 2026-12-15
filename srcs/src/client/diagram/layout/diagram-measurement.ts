import type {
  DiagramRecordKind,
  DiagramNativeRecord,
  DiagramRecordSource,
} from "../scene/diagram-record-source";
import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { readerGeometry } from "../../reading/layout/reader-geometry";
import { diagramFocusables } from "../scene/diagram-focus";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { decodeReadingImages } from "../../reading/windows/reading-images";
import {
  restoreLogicalComponentFolds,
  type LogicalComponentState,
} from "../../logical/state/logical-component-state";
import type {
  LogicalDocumentInterval,
  LogicalDocumentPaths,
  LogicalWindowPreparation,
} from "../../logical/logical-document";
import { diagramFontEnvironment } from "./diagram-font-environment";
import { diagramCssEnvironment } from "../scene/diagram-css-environment";
import { contentGzipTimings } from "../../resources/content-gzip";
import { payloadDirectoryTimings } from "../../resources/payload-directory";
import { prepareQuadrantNativeWidths, quadrantNativeLabelCap } from "./diagram-quadrant-native";

export type DiagramMeasuredMember = {
  id: string;
  key: string;
  ordinal: number;
  focusCount: number;
  maxWidth?: string;
  width: number;
  height: number;
  signature?: string;
  timeValuesWidth?: number;
  range?: LogicalDocumentInterval;
};
export type DiagramMeasurements = {
  nodes: DiagramMeasuredMember[];
  labels: DiagramMeasuredMember[];
  groupLabels: (DiagramMeasuredMember & { x: number; y: number })[];
  fonts?: string;
};

/** The native layout size is independent of the graph camera transform.
 * Dividing a transformed rectangle can cross a half-pixel rounding boundary
 * even when the underlying member has not reflowed. */
export const diagramMemberSignature = (element: HTMLElement): string =>
  `${element.offsetWidth}x${element.offsetHeight}`;

/** Role-grid semantic shapes reserve a centered native text rectangle.
 * Read all headings before writing heights, so one measured batch performs
 * one native layout rather than one layout for each shaped member. */
export function fitEventmodelShapes(elements: Iterable<HTMLElement>): void {
  const plans: { element: HTMLElement; height: number }[] = [];
  for (const element of elements) {
    if (
      !element.closest('[data-dg-domain="eventmodel"]') ||
      !["diamond", "circle"].includes(element.dataset.dgShape ?? "")
    )
      continue;
    const heading = element.querySelector<HTMLElement>(".dg-node-heading"),
      ratio = Number(getComputedStyle(element).getPropertyValue("--dg-event-shape-safe"));
    if (heading && ratio > 0)
      plans.push({ element, height: Math.max(element.offsetWidth, Math.ceil(heading.offsetHeight / ratio)) });
  }
  for (const { element, height } of plans) element.style.height = height + "px";
}

/** Four bounded record reads and native preparations overlap resource waits; only one batch
 * enters the common hidden reader sandbox for native font/CSS/HTML5 layout.
 * A global producer can consume each measured record directly in its external
 * work store; the bounded legacy path retains its ordinary result arrays. */
export async function measureDiagramRecords(
  source: DiagramRecordSource,
  profile: string,
  viewport: number,
  signal: AbortSignal,
  readState?: LogicalComponentState["read"],
  readRecord?: (kind: DiagramRecordKind, record: DiagramNativeRecord) => void,
  measuredRecord?: (
    kind: "node" | "label" | "group",
    record: DiagramNativeRecord,
    measure: DiagramMeasuredMember & { x?: number; y?: number },
  ) => Promise<void>,
  projectMember?: (member: HTMLElement) => void,
  paths?: LogicalDocumentPaths,
): Promise<DiagramMeasurements> {
  const fonts = diagramCssEnvironment() === null ? undefined : diagramFontEnvironment(),
    sandbox = createMinimapNativeSandbox(undefined, { hidden: true }),
    geometry = readerGeometry(),
    html = getComputedStyle(document.documentElement);
  sandbox.configure({
    width: geometry.content.right - geometry.content.left,
    fontScale: Number(html.getPropertyValue("--font-scale")) || 1,
    codeFontScale: Number(html.getPropertyValue("--code-font-scale")) || 1,
    dslFontScale: Number(html.getPropertyValue("--dsl-font-scale")) || 1,
    theme: document.documentElement.classList.contains("code-light") ? "light" : "dark",
  });
  const result: DiagramMeasurements = { nodes: [], labels: [], groupLabels: [] };
  let complete = false,
    localFonts = false;
  const preparation = new AbortController(),
    abort = () => preparation.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const prepared = [] as {
    kind: "node" | "label" | "group";
    from: number;
    tree: Promise<{ records: DiagramNativeRecord[]; root: HTMLElement; durationMs: number }>;
  }[];
  const trace = new URL(location.href).searchParams.has("reader-timing"),
    gzip = contentGzipTimings(),
    delivery = payloadDirectoryTimings(),
    timing = {
      batches: 0,
      records: 0,
      concurrency: 4,
      prepareMs: 0,
      waitMs: 0,
      restoreMs: 0,
      fontsMs: 0,
      imagesMs: 0,
      layoutMs: 0,
    },
    native: Partial<
      Record<Parameters<NonNullable<LogicalWindowPreparation["observe"]>>[0], { count: number; ms: number }>
    > = {
      range: { count: 0, ms: 0 },
      inline: { count: 0, ms: 0 },
      cached: { count: 0, ms: 0 },
      local: { count: 0, ms: 0 },
      transport: { count: 0, ms: 0 },
      boundaries: { count: 0, ms: 0 },
      descriptors: { count: 0, ms: 0 },
      attributes: { count: 0, ms: 0 },
      text: { count: 0, ms: 0 },
      markup: { count: 0, ms: 0 },
      yield: { count: 0, ms: 0 },
    };
  const prepare = (
    kind: "node" | "label" | "group",
    from: number,
    reading: Promise<DiagramNativeRecord[]> | DiagramNativeRecord[],
  ) => {
    const tree = Promise.resolve(reading).then(async (records) => {
      const started = performance.now();
      const root = await source.prepareRecords(
        records,
        preparation.signal,
        trace
          ? (phase, ms) => {
              const value = (native[phase] ??= { count: 0, ms: 0 });
              value.count++;
              value.ms += ms;
            }
          : undefined,
        paths,
      );
      return { records, root, durationMs: performance.now() - started };
    });
    // A later batch can fail before the front batch is consumed. Its
    // rejection remains owned and drained by this preparation transaction.
    void tree.catch(() => {});
    prepared.push({ kind, from, tree });
  };
  const measure = async () => {
    const batch = prepared.shift()!,
      { kind } = batch,
      waiting = performance.now(),
      { records, root, durationMs } = await batch.tree;
    for (const record of records) readRecord?.(kind, record);
    localFonts ||= Boolean(root.querySelector('style,link[rel="stylesheet"]'));
    const ready = performance.now();
    root.dataset.readingRenderSandbox = "";
    root.inert = true;
    if (readState) await restoreLogicalComponentFolds(root, readState, signal);
    const figure = root.querySelector<HTMLElement>("[data-diagram]")!;
    if (figure.dataset.dgDomain === "scale")
      figure.style.setProperty("--dg-gauge-width", Math.max(760, viewport - 78) + "px");
    prepareQuadrantNativeWidths(figure, viewport);
    if (figure.dataset.dgDomain === "intervals")
      figure.style.setProperty(
        "--tm-register-width",
        Math.max(180, Math.min(240, Math.round(viewport * 0.23))) + "px",
      );
    if (figure.dataset.dgDomain === "gantt")
      figure.style.setProperty(
        "--gn-register-width",
        Math.max(280, Math.min(360, Math.round(viewport * 0.32))) + "px",
      );
    const members = records.map((record) =>
      root.querySelector<HTMLElement>(`[data-logical-node="${record.node.key}"]`)!,
    );
    for (const member of members) {
      projectMember?.(member);
      member.hidden = false;
      member.style.visibility = "visible";
      for (let parent = member.parentElement; parent && parent !== root; parent = parent.parentElement) {
        parent.hidden = false;
        parent.removeAttribute("inert");
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
    }
    const capped = profile === "topology" && kind !== "group" && figure.dataset.dgDomain !== "mathmatrix",
      // Event-model shapes use an explicit width derived from this same
      // variable. Their original intrinsic phase must precede its change.
      intrinsic = capped && figure.dataset.dgDomain === "eventmodel",
      cap =
        figure.dataset.dgDomain === "quadrant"
          ? quadrantNativeLabelCap(figure, viewport)
          : kind === "node"
            ? figure.dataset.dgDomain === "eventmodel"
              ? Math.max(
                  180,
                  Math.min(
                    280,
                    Math.floor(
                      (viewport - 180 - 128) / Math.min(3, Number(figure.dataset.eventStageCount) || 3),
                    ) - 32,
                  ),
                )
              : Math.min(440, Math.max(280, Math.round(viewport * 0.42)))
            : Math.min(360, Math.max(220, Math.round(viewport * 0.34))),
      property = kind === "node" ? "--dg-node-max-width" : "--dg-label-max-width";
    // Native max-content width already clamps at this final maximum.
    // Measuring an unbounded line first cannot change that clamped width,
    // but it lays out a giant label once more at an unused size.
    if (intrinsic) figure.classList.add("is-measuring-intrinsic");
    else if (capped) for (const member of members) member.style.setProperty(property, cap + "px");
    sandbox.body.replaceChildren(root);
    const restored = performance.now();
    await waitForLayoutFonts(root, undefined, signal);
    const fontsReady = performance.now();
    await decodeReadingImages(root, signal, true);
    const imagesReady = performance.now();
    const caps = new Map<HTMLElement, string>();
    let changedCap = intrinsic;
    if (capped) {
      const widths = members.map((member) => Math.ceil(member.getBoundingClientRect().width));
      if (intrinsic) figure.classList.remove("is-measuring-intrinsic");
      members.forEach((member, index) => {
        // A short max-content box stays intrinsic below the maximum. Keep
        // the previous published cap after obtaining that same native box.
        const width = Math.max(kind === "node" ? 150 : 120, Math.min(cap, widths[index])) + "px";
        changedCap ||= member.style.getPropertyValue(property) !== width;
        member.style.setProperty(property, width);
        caps.set(member, width);
      });
    }
    const wrapStarted = performance.now();
    // Short members can still consume this declaration in local styles.
    // Settle the final real layout when their published cap changed.
    if (changedCap) await waitForLayoutFonts(root, undefined, signal);
    const wrapFontsMs = performance.now() - wrapStarted;
    if (kind === "node") fitEventmodelShapes(members);
    for (let at = 0; at < members.length; at++) {
      signal.throwIfAborted();
      const member = members[at],
        record = records[at],
        key = record.node.key;
      const id = record.attributes.get(
        ({ node: "data-dg-node", label: "data-dg-edge-label", group: "data-dg-group" } as const)[kind],
      )!;
      const target = kind === "group" ? member.querySelector<HTMLElement>(":scope > span")! : member;
      const timeValues = member.querySelector<HTMLElement>(".tm-range-values"),
        valuesWidth = timeValues
          ? [...timeValues.children].reduce((sum, value) => sum + (value as HTMLElement).scrollWidth, 0) + 8
          : 0;
      const box = target.getBoundingClientRect(),
        entry = {
          id,
          key,
          ordinal: batch.from + at,
          focusCount: diagramFocusables(member).length,
          ...(timeValues ? { timeValuesWidth: valuesWidth } : {}),
          ...(caps.has(member) ? { maxWidth: caps.get(member) } : {}),
          width: Math.ceil(box.width),
          height: Math.ceil(box.height),
          signature: diagramMemberSignature(target),
          ...(record.range ? { range: record.range } : {}),
        };
      if (kind === "group") {
        const style = getComputedStyle(target),
          parent = getComputedStyle(member);
        const measured = {
          ...entry,
          x: (parseFloat(style.left) || 0) + (parseFloat(parent.borderLeftWidth) || 0),
          y: (parseFloat(style.top) || 0) + (parseFloat(parent.borderTopWidth) || 0),
        };
        if (measuredRecord) await measuredRecord(kind, record, measured);
        else result.groupLabels.push(measured);
      } else if (measuredRecord) await measuredRecord(kind, record, entry);
      else result[kind === "node" ? "nodes" : "labels"].push(entry);
    }
    if (trace) {
      timing.batches++;
      timing.records += records.length;
      timing.prepareMs += durationMs;
      timing.waitMs += ready - waiting;
      timing.restoreMs += restored - ready;
      timing.fontsMs += fontsReady - restored + wrapFontsMs;
      timing.imagesMs += imagesReady - fontsReady;
      timing.layoutMs += performance.now() - imagesReady - wrapFontsMs;
    }
    sandbox.body.replaceChildren();
  };
  try {
    const counts = source.figure.component?.records;
    if (counts) {
      // Published ordinals let the same four slots span role boundaries. A
      // small graph's node, label and group directories can arrive together;
      // native layout still consumes them in their original author order.
      for (const kind of ["node", "label", "group"] as const)
        for (let from = 0; from < counts[kind]; from += 16) {
          const to = Math.min(from + 16, counts[kind]);
          prepare(
            kind,
            from,
            (async () => {
              const records: DiagramNativeRecord[] = [];
              for await (const record of source.recordRange(kind, from, to, preparation.signal, true, paths))
                records.push(record);
              return records;
            })(),
          );
          if (prepared.length === 4) await measure();
        }
      while (prepared.length) await measure();
    } else {
      // Older documents discover their author order through the native layer.
      // Keep that single traversal rather than rescanning it for each batch.
      for (const kind of ["node", "label", "group"] as const) {
        let from = 0,
          batch: DiagramNativeRecord[] = [];
        const enqueue = () => {
          prepare(kind, from, batch);
          from += batch.length;
          batch = [];
        };
        for await (const record of source.records(kind, preparation.signal, true, paths)) {
          batch.push(record);
          if (batch.length === 16) {
            enqueue();
            if (prepared.length === 4) await measure();
          }
        }
        if (batch.length) enqueue();
        while (prepared.length) await measure();
      }
    }
    if (trace)
      console.debug(
        "[diagram timing] measurement",
        JSON.stringify({
          ...timing,
          native,
          gzip: contentGzipTimings(gzip),
          delivery: payloadDirectoryTimings(delivery),
        }),
      );
    complete = true;
    return result;
  } finally {
    preparation.abort();
    signal.removeEventListener("abort", abort);
    await Promise.allSettled(prepared.map((batch) => batch.tree));
    prepared.length = 0;
    sandbox.dispose();
    // Every selected member was laid out and its actual pending fonts were
    // awaited. Existing unused subsets cannot change those settled choices.
    // Fragment-local sheets and any changed font inventory keep the strict
    // global readiness epoch instead of claiming this proof.
    if (complete && !localFonts && fonts && diagramFontEnvironment() === fonts) result.fonts = fonts;
  }
}
