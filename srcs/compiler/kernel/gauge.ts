import type { AnnotatedText, DslLabel, DslOrigin, RelativeTextRange } from "./text.ts";
export interface GaugeIR {
  readonly dialect: "scale";
  readonly version: 1;
  readonly title: string;
  readonly axis: AnnotatedText<"prose">;
  readonly domain: {
    readonly min: number;
    readonly max: number;
    readonly minText: string;
    readonly maxText: string;
  };
  readonly scale: "linear" | "log";
  readonly items: readonly {
    readonly kind: "edge" | "mark";
    readonly value: number;
    readonly valueText: string;
    readonly label: DslLabel;
    readonly origin: DslOrigin;
  }[];
  readonly spans: readonly {
    readonly start: number;
    readonly end: number;
    readonly startText: string;
    readonly endText: string;
    readonly label: DslLabel;
    readonly origin: DslOrigin;
  }[];
  readonly prose: readonly string[];
  readonly origin: DslOrigin & {
    readonly axis: RelativeTextRange | null;
    readonly domain: RelativeTextRange | null;
    readonly scale: RelativeTextRange | null;
    readonly prose: readonly (RelativeTextRange | null)[];
  };
}
