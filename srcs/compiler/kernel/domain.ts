import type { AnalyticIR } from "./analytic.ts";
import type { Value } from "./value.ts";
import { canonical } from "./value.ts";
import type { MatrixIR } from "./text.ts";
import type { OwnershipIR } from "./ownership.ts";
import type { GmatrixIR } from "./gmatrix.ts";
import type { GaugeIR } from "./gauge.ts";
import type { CallchainIR } from "./callchain.ts";
import type { FiletreeIR } from "./filetree.ts";
import type { SwimlaneIR } from "./swimlane.ts";
import type { ChainIR } from "./chain.ts";
import type { ContextIR } from "./context.ts";
import type { BytelayoutIR } from "./bytelayout.ts";
import type { DiagramIR } from "./diagram.ts";
import type { TimelineIR } from "./timeline.ts";

/** Each registered dialect owns a dedicated immutable semantic model.
 * JSON is an external encoding, not the in-process domain abstraction. */
export interface DomainModels {
  gantt: AnalyticIR<"gantt">;
  quadrant: AnalyticIR<"quadrant">;
  eventmodel: AnalyticIR<"eventmodel">;
  intervals: AnalyticIR<"intervals">;
  fishbone: AnalyticIR<"fishbone">;
  structure: AnalyticIR<"structure">;
  table: MatrixIR;
  context: ContextIR;
  ownership: OwnershipIR;
  scale: GaugeIR;
  mathmatrix: GmatrixIR;
  calltree: CallchainIR;
  filetree: FiletreeIR;
  diagram: DiagramIR;
  flow: ChainIR;
  bytelayout: BytelayoutIR;
  chronology: TimelineIR;
  sequence: SwimlaneIR;
}
export type DialectRecord<K extends keyof DomainModels = keyof DomainModels> = {
  [D in K]: DomainRecord<DomainModels[D]> & { readonly dialect: D };
}[K];

export interface Point {
  readonly line: number;
  readonly column: number;
  readonly offset: number;
}
export interface AuthorRange {
  readonly start: Point;
  readonly end: Point;
}
export interface DomainInput<Name extends string = string> {
  readonly dialect: Name;
  readonly body: string;
  readonly meta: string;
  readonly review: Value | null;
  readonly sourceBinding?: ContextSourceBinding;
}
/** Frozen locations only. Authored explanation text remains in the Context body;
 * ordered notes here exist solely to read legacy card-reference metadata. */
export interface ContextSourceBinding {
  readonly header: {
    readonly source: string;
    readonly lines: string;
    readonly rangeHeaderIndex?: number;
  } | null;
  readonly cards: readonly {
    readonly id: string;
    readonly targets: readonly {
      readonly source: string;
      readonly lines: string;
      readonly note?: string;
    }[];
  }[];
}
function isSourceBinding(value: unknown): value is ContextSourceBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as ContextSourceBinding;
  const target = (item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const t = item as { source?: unknown; lines?: unknown; note?: unknown };
    return (
      typeof t.source === "string" &&
      Boolean(t.source) &&
      typeof t.lines === "string" &&
      Boolean(t.lines) &&
      (t.note === undefined || typeof t.note === "string")
    );
  };
  return (
    (binding.header === null ||
      (target(binding.header) &&
        (binding.header.rangeHeaderIndex === undefined ||
          (Number.isSafeInteger(binding.header.rangeHeaderIndex) &&
            binding.header.rangeHeaderIndex >= 0)))) &&
    Array.isArray(binding.cards) &&
    binding.cards.every(
      (card) =>
        card &&
        typeof card.id === "string" &&
        Boolean(card.id) &&
        Array.isArray(card.targets) &&
        card.targets.length > 0 &&
        card.targets.every(target),
    )
  );
}
/** Content is shareable; occurrence and author coordinates are not. Source-code
 * coordinates belong to unresolved source references in the dialect model, not
 * to this author range. Never substitute a window-model URI for either identity. */
export interface DomainRecord<Model = unknown> {
  readonly dialect: string;
  readonly content: string;
  readonly occurrence: string;
  readonly origin: { readonly document: string; readonly range: AuthorRange | null };
  readonly model: Model;
}
export interface DomainExtension<Model = unknown, Name extends string = string> {
  readonly name: Name;
  readonly version: number;
  parse(input: DomainInput<Name>): Model;
  validate(value: unknown): value is Model;
}
export type DomainDefinitionFor<Models extends object> = {
  [K in keyof Models & string]: DomainExtension<Models[K], K>;
}[keyof Models & string];

/** One captured operation registry per runtime. TypeScript consumers get the
 * model belonging to the selected dialect, rather than an arbitrary JSON value.
 * External implementations still have to validate their own cross-field rules. */
export class DomainRegistry<Models extends object = DomainModels> {
  private readonly definitions = new Map<string, DomainExtension>();
  constructor(definitions: Iterable<DomainDefinitionFor<Models>>) {
    for (const definition of definitions) {
      if (
        !definition ||
        !definition.name ||
        !Number.isSafeInteger(definition.version) ||
        definition.version < 1 ||
        typeof definition.parse !== "function" ||
        typeof definition.validate !== "function"
      )
        throw Error("invalid domain definition");
      if (this.definitions.has(definition.name))
        throw Error("duplicate domain definition: " + definition.name);
      this.definitions.set(definition.name, Object.freeze({ ...definition }));
    }
  }
  get<K extends keyof Models & string>(name: K): DomainExtension<Models[K], K> {
    const definition = this.definitions.get(name);
    if (!definition) throw Error("unknown domain definition: " + name);
    return definition as DomainExtension<Models[K], K>;
  }
  entries(): IterableIterator<[string, DomainExtension]> {
    return this.definitions.entries();
  }
}
export function isDomainInput(input: unknown): input is DomainInput {
  if (!input || typeof input !== "object") return false;
  const value = input as Partial<DomainInput>;
  if (
    typeof value.dialect !== "string" ||
    typeof value.body !== "string" ||
    typeof value.meta !== "string" ||
    !Object.hasOwn(value, "review")
  )
    return false;
  try {
    canonical(value.review);
    if (Object.hasOwn(value, "sourceBinding")) {
      if (value.dialect !== "context" || !isSourceBinding(value.sourceBinding)) return false;
      canonical(value.sourceBinding);
    }
    return true;
  } catch {
    return false;
  }
}
function isPoint(value: unknown): value is Point {
  if (!value || typeof value !== "object") return false;
  const p = value as Point;
  return (
    Number.isSafeInteger(p.line) &&
    p.line > 0 &&
    Number.isSafeInteger(p.column) &&
    p.column > 0 &&
    Number.isSafeInteger(p.offset) &&
    p.offset >= 0
  );
}
export function isDomainRecord(input: unknown): input is DomainRecord {
  if (!input || typeof input !== "object") return false;
  const r = input as DomainRecord;
  const range = r.origin?.range;
  return (
    typeof r.dialect === "string" &&
    /^[a-f0-9]{64}$/u.test(r.content) &&
    typeof r.occurrence === "string" &&
    Boolean(r.occurrence) &&
    typeof r.origin?.document === "string" &&
    (range === null ||
      Boolean(
        range && isPoint(range.start) && isPoint(range.end) && range.end.offset >= range.start.offset,
      )) &&
    Object.hasOwn(r, "model")
  );
}
