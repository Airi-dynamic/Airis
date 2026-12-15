import type { AnnotatedText, DslLabel, RelativeTextRange } from "./text.ts";
export interface TimelineLocation {
  readonly line: number;
  readonly span: RelativeTextRange;
}
export interface TimelineDetail extends TimelineLocation {
  readonly item: DslLabel;
  readonly children: readonly TimelineDetail[];
}
interface TimelineRowBase extends TimelineLocation {
  readonly it: DslLabel;
  readonly children: readonly TimelineDetail[];
}
export type TimelineRow =
  | (TimelineRowBase & { readonly type: "phase" | "branch" | "prose" | "global" })
  | (TimelineRowBase & {
      readonly type: "event";
      readonly label: string;
      readonly labelText: AnnotatedText<"prose">;
      readonly start?: number;
      readonly laneSpan?: number;
      readonly from?: string;
      readonly to?: string;
    });
export interface TimelineIR {
  readonly dialect: "chronology";
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly kind: "chronology";
  readonly mode: "single" | "multi";
  readonly title: string;
  readonly lanes: readonly (TimelineLocation & {
    readonly id: string;
    readonly label: string;
    readonly labelText: AnnotatedText<"prose">;
    readonly item: DslLabel;
  })[];
  readonly rows: readonly TimelineRow[];
  readonly tail: readonly string[];
  readonly proseSpans: readonly RelativeTextRange[];
  readonly span: RelativeTextRange;
}
