/** Address-owned AVL edits. Only paths needed by split/join are opened; the
 * codec owns summaries, validation and publication of every new branch. */
export function persistentMeasuredSequence({ read, branch, signal, unavailable, validateChildren }) {
  const check = (node) => {
    signal?.throwIfAborted();
    if (
      node &&
      (!Number.isSafeInteger(node.value?.count) ||
        node.value.count < 1 ||
        !Number.isSafeInteger(node.value.height) ||
        node.value.height < 1 ||
        node.value.height > 64)
    )
      throw unavailable();
    if (
      node &&
      (node.value.left || node.value.right
        ? !node.value.left || !node.value.right || node.value.count < 2 || node.value.height < 2
        : node.value.count !== 1 || node.value.height !== 1)
    )
      throw unavailable();
    return node;
  };
  const open = async (body) => check({ body, value: await read(body) });
  const children = async (node) => {
    check(node);
    if (!node.value.left || !node.value.right) throw unavailable();
    const pair = await Promise.all([open(node.value.left), open(node.value.right)]);
    if (
      pair[0].value.count + pair[1].value.count !== node.value.count ||
      1 + Math.max(pair[0].value.height, pair[1].value.height) !== node.value.height ||
      Math.abs(pair[0].value.height - pair[1].value.height) > 1
    )
      throw unavailable();
    validateChildren?.(node.value, pair[0].value, pair[1].value);
    return pair;
  };
  const height = (node) => node?.value.height ?? 0;
  const combine = (left, right) => (!left ? right : !right ? left : branch(left, right));
  const balance = async (left, right) => {
    if (height(left) > height(right) + 1) {
      const [a, b] = await children(left);
      if (height(a) >= height(b)) return combine(a, await combine(b, right));
      const [c, d] = await children(b);
      return combine(await combine(a, c), await combine(d, right));
    }
    if (height(right) > height(left) + 1) {
      const [a, b] = await children(right);
      if (height(b) >= height(a)) return combine(await combine(left, a), b);
      const [c, d] = await children(a);
      return combine(await combine(left, c), await combine(d, b));
    }
    return combine(left, right);
  };
  const join = async (left, right) => {
    check(left);
    check(right);
    if (!left) return right;
    if (!right) return left;
    if (height(left) > height(right) + 1) {
      const [a, b] = await children(left);
      return balance(a, await join(b, right));
    }
    if (height(right) > height(left) + 1) {
      const [a, b] = await children(right);
      return balance(await join(left, a), b);
    }
    return combine(left, right);
  };
  const split = async (root, index) => {
    check(root);
    if (!Number.isSafeInteger(index) || index < 0 || index > (root?.value.count ?? 0)) throw unavailable();
    if (!index) return [null, root];
    if (index === root.value.count) return [root, null];
    const [left, right] = await children(root);
    if (index < left.value.count) {
      const [a, b] = await split(left, index);
      return [a, await join(b, right)];
    }
    if (index === left.value.count) return [left, right];
    const [a, b] = await split(right, index - left.value.count);
    return [await join(left, a), b];
  };
  const capture = async (rows) => {
    const build = async (from, to) => {
      if (from === to) return null;
      if (to - from === 1) return check(rows[from]);
      const middle = (from + to) >>> 1;
      return combine(await build(from, middle), await build(middle, to));
    };
    return build(0, rows.length);
  };
  return Object.freeze({ open, children, join, split, capture });
}
