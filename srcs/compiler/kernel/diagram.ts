import type { AnnotatedText, AnnotationText, RelativeTextRange } from "./text.ts";
type DiagramAttributes = AnnotationText<"prose", "prose"> & {
  readonly port?: string;
  readonly shape?: "rect" | "round" | "cylinder" | "diamond" | "circle" | "queue";
  readonly color?: string;
  readonly guard?: AnnotatedText<"code">;
  readonly effect?: AnnotatedText<"code">;
};
interface NodeBase {
  readonly id: string;
  readonly label: AnnotatedText<"code">;
  readonly order: number;
  readonly attributes: DiagramAttributes;
}
interface DiagramGroup {
  readonly attributes?: DiagramAttributes;
  readonly id: string;
  readonly label: AnnotatedText<"code">;
  readonly order: number;
  readonly nodeIds: readonly string[];
}
interface DiagramBase {
  readonly dialect: "diagram";
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly title: string;
  readonly heading: AnnotatedText<"code">;
  readonly direction: "down" | "right";
  readonly edges: readonly {
    readonly id: string;
    readonly source: string;
    readonly target: string;
    readonly arrow: "->" | "=>" | "-->" | "<->";
    readonly kind: "normal" | "emphasis" | "weak" | "bidirectional";
    readonly label: AnnotatedText<"code">;
    readonly hot: boolean;
    readonly relationText: AnnotatedText<"prose">;
    readonly attributes: DiagramAttributes;
  }[];
  readonly span: RelativeTextRange;
  readonly locations: Readonly<Record<"nodes" | "groups" | "edges", readonly (RelativeTextRange | null)[]>>;
  readonly annotationOrder: Readonly<Record<"nodes" | "edges", readonly (readonly string[])[]>>;
}
export type DiagramIR = DiagramBase &
  (
    | {
        readonly profile: "statechart";
        readonly groups: readonly [];
        readonly nodes: readonly (NodeBase &
          (
            | { readonly kind: "state"; readonly hot: boolean; readonly pseudo?: never }
            | { readonly kind: "start" | "end"; readonly pseudo: true }
          ))[];
      }
    | {
        readonly profile: "topology";
        readonly groups: readonly DiagramGroup[];
        readonly nodes: readonly (NodeBase & {
          readonly kind: "component";
          readonly hot: boolean;
          readonly groupId: string | null;
          readonly details: readonly AnnotatedText<"prose">[];
        })[];
      }
  );
