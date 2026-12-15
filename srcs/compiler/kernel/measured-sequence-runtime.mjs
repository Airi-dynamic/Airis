/** Persistent, measured sequence used by compiler order indexes.
 * Branches carry only composable summaries. Edits copy the affected AVL paths;
 * an unchanged subtree remains the same object and can retain derived facts. */
export function measuredSequence({ leaf: summarizeLeaf, branch: summarizeBranch }) {
  const height = (node) => node?.height ?? 0;
  const count = (node) => node?.count ?? 0;
  const leaf = (value, observe) => {
    observe?.();
    return Object.freeze({ ...summarizeLeaf(value), count: 1, height: 1 });
  };
  const branch = (left, right, observe) => {
    if (!left) return right;
    if (!right) return left;
    observe?.();
    return Object.freeze({
      ...summarizeBranch(left, right),
      left,
      right,
      count: left.count + right.count,
      height: 1 + Math.max(left.height, right.height),
    });
  };
  const balance = (left, right, observe) => {
    if (height(left) > height(right) + 1) {
      if (height(left.left) >= height(left.right))
        return branch(left.left, branch(left.right, right, observe), observe);
      const middle = left.right;
      return branch(branch(left.left, middle.left, observe), branch(middle.right, right, observe), observe);
    }
    if (height(right) > height(left) + 1) {
      if (height(right.right) >= height(right.left))
        return branch(branch(left, right.left, observe), right.right, observe);
      const middle = right.left;
      return branch(branch(left, middle.left, observe), branch(middle.right, right.right, observe), observe);
    }
    return branch(left, right, observe);
  };
  const join = (left, right, observe) => {
    if (!left) return right;
    if (!right) return left;
    if (height(left) > height(right) + 1)
      return balance(left.left, join(left.right, right, observe), observe);
    if (height(right) > height(left) + 1)
      return balance(join(left, right.left, observe), right.right, observe);
    return branch(left, right, observe);
  };
  const capture = (values, observe) => {
    const build = (from, to) => {
      if (from === to) return null;
      if (to - from === 1) return leaf(values[from], observe);
      const mid = (from + to) >>> 1;
      return branch(build(from, mid), build(mid, to), observe);
    };
    return build(0, values.length);
  };
  const boundary = (root, index) => {
    if (!Number.isSafeInteger(index) || index < 0 || index > count(root))
      throw Error("invalid sequence boundary");
  };
  const split = (root, index, observe) => {
    boundary(root, index);
    if (index === 0) return [null, root];
    if (index === root.count) return [root, null];
    if (index < root.left.count) {
      const [a, b] = split(root.left, index, observe);
      return [a, join(b, root.right, observe)];
    }
    if (index === root.left.count) return [root.left, root.right];
    const [a, b] = split(root.right, index - root.left.count, observe);
    return [join(root.left, a, observe), b];
  };
  const splice = (root, index, remove, values, observe) => {
    boundary(root, index);
    if (!Number.isSafeInteger(remove) || remove < 0 || index + remove > count(root))
      throw Error("invalid sequence removal");
    if (!Array.isArray(values)) throw Error("invalid sequence insertion");
    if (!remove && !values.length) return root;
    const [before, rest] = split(root, index, observe);
    const [, after] = split(rest, remove, observe);
    return join(join(before, capture(values, observe), observe), after, observe);
  };
  const replace = (root, index, value, observe) => {
    boundary(root, index);
    if (index === count(root)) throw Error("invalid sequence replacement");
    const update = (node, at) =>
      !node.left
        ? leaf(value, observe)
        : at < node.left.count
          ? branch(update(node.left, at), node.right, observe)
          : branch(node.left, update(node.right, at - node.left.count), observe);
    return update(root, index);
  };
  return Object.freeze({ capture, splice, replace, split, join });
}
