import type { DslLabel, RelativeTextRange } from "./text.ts";
type SwimlaneLabel = DslLabel<"code" | "prose" | "comment", "prose">;
interface EventLocation {
  readonly line: number;
  readonly span: RelativeTextRange;
}
export type SwimlaneEvent = EventLocation &
  (
    | {
        readonly kind: "loop";
        readonly mode: "loop" | "when";
        readonly title: SwimlaneLabel;
        readonly exit: SwimlaneLabel;
        readonly exitSpan: RelativeTextRange;
        readonly events: readonly SwimlaneEvent[];
      }
    | { readonly kind: "phase"; readonly title: SwimlaneLabel }
    | { readonly kind: "gap" | "prose"; readonly label: SwimlaneLabel }
    | { readonly kind: "note" | "state" | "step"; readonly lane: number; readonly item: SwimlaneLabel }
    | {
        readonly kind: "msg";
        readonly src: number;
        readonly dst: number;
        readonly arrow: "->" | "=>" | "-->";
        readonly item: SwimlaneLabel;
      }
  );
export interface SwimlaneIR {
  readonly dialect: "sequence";
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly kind: "sequence";
  readonly title: string;
  readonly lanes: readonly (EventLocation & {
    readonly id: string;
    readonly name: SwimlaneLabel;
    readonly role?: "process" | "thread" | "service" | "queue" | "storage" | "external";
  })[];
  readonly events: readonly SwimlaneEvent[];
  readonly proses: readonly string[];
  readonly proseSpans: readonly RelativeTextRange[];
  readonly span: RelativeTextRange;
}
