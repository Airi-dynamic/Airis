export type SequenceNode<S extends object> = Readonly<
  S & {
    count: number;
    height: number;
    left?: SequenceNode<S>;
    right?: SequenceNode<S>;
  }
>;
export interface MeasuredSequence<T, S extends object> {
  capture(values: readonly T[], observe?: () => void): SequenceNode<S> | null;
  replace(root: SequenceNode<S> | null, index: number, value: T, observe?: () => void): SequenceNode<S>;
  splice(
    root: SequenceNode<S> | null,
    index: number,
    remove: number,
    values: readonly T[],
    observe?: () => void,
  ): SequenceNode<S> | null;
  split(
    root: SequenceNode<S> | null,
    index: number,
    observe?: () => void,
  ): readonly [SequenceNode<S> | null, SequenceNode<S> | null];
  join(
    left: SequenceNode<S> | null,
    right: SequenceNode<S> | null,
    observe?: () => void,
  ): SequenceNode<S> | null;
}
export function measuredSequence<T, S extends object>(summary: {
  leaf(value: T): S;
  branch(left: SequenceNode<S>, right: SequenceNode<S>): S;
}): MeasuredSequence<T, S>;
