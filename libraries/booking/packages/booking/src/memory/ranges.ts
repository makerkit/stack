/** Immutable AVL node for non-overlapping blocking ranges on one tenant/resource. */
export interface RangeNode {
  start: string;
  end: string;
  bookingId: string;
  height: number;
  left: RangeNode | undefined;
  right: RangeNode | undefined;
}

function height(node: RangeNode | undefined): number {
  return node?.height ?? 0;
}

function node(
  value: RangeNode,
  left: RangeNode | undefined,
  right: RangeNode | undefined,
): RangeNode {
  return { ...value, left, right, height: Math.max(height(left), height(right)) + 1 };
}

function rotateLeft(root: RangeNode): RangeNode {
  const next = root.right!;
  return node(next, node(root, root.left, next.left), next.right);
}

function rotateRight(root: RangeNode): RangeNode {
  const next = root.left!;
  return node(next, next.left, node(root, next.right, root.right));
}

function balance(root: RangeNode): RangeNode {
  const difference = height(root.left) - height(root.right);
  if (difference > 1) {
    let left = root.left!;
    if (height(left.left) < height(left.right)) left = rotateLeft(left);
    return rotateRight(node(root, left, root.right));
  }
  if (difference < -1) {
    let right = root.right!;
    if (height(right.right) < height(right.left)) right = rotateRight(right);
    return rotateLeft(node(root, root.left, right));
  }
  return root;
}

/** Inserts a checked non-overlapping range, copying only its search path. */
export function insertRange(root: RangeNode | undefined, value: RangeNode): RangeNode {
  if (root === undefined) return value;
  if (value.start < root.start)
    return balance(node(root, insertRange(root.left, value), root.right));
  return balance(node(root, root.left, insertRange(root.right, value)));
}

/**
 * Removes a booking's range while preserving transaction snapshots of the old tree.
 * The range of an overdue hold may have been released already, and its start may now
 * belong to another booking, so a range owned by someone else is left in place.
 */
export function removeRange(
  root: RangeNode | undefined,
  start: string,
  bookingId: string,
): RangeNode | undefined {
  if (root === undefined) return undefined;
  if (start < root.start) {
    return balance(node(root, removeRange(root.left, start, bookingId), root.right));
  }
  if (start > root.start) {
    return balance(node(root, root.left, removeRange(root.right, start, bookingId)));
  }
  if (root.bookingId !== bookingId) return root;
  if (root.left === undefined) return root.right;
  if (root.right === undefined) return root.left;

  let successor = root.right;
  while (successor.left !== undefined) successor = successor.left;
  const right = removeRange(root.right, successor.start, successor.bookingId);
  return balance(node(successor, root.left, right));
}

/** Tests half-open overlap, ignoring the booking being rescheduled or reactivated. */
export function overlapsRange(
  root: RangeNode | undefined,
  start: string,
  end: string,
  bookingId: string,
): boolean {
  if (root === undefined) return false;
  if (root.start >= end) return overlapsRange(root.left, start, end, bookingId);
  if (root.end <= start) return overlapsRange(root.right, start, end, bookingId);
  if (root.bookingId !== bookingId) return true;
  return (
    overlapsRange(root.left, start, end, bookingId) ||
    overlapsRange(root.right, start, end, bookingId)
  );
}

/** Yields overlapping ranges lazily so bounded reads can stop at the first excess match. */
export function* findRanges(
  root: RangeNode | undefined,
  start: string,
  end: string,
): Generator<RangeNode> {
  const pending: RangeNode[] = [];
  if (root !== undefined) pending.push(root);

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.start < end && current.end > start) yield current;
    if (current.start < end && current.right !== undefined) pending.push(current.right);
    if (current.end > start && current.left !== undefined) pending.push(current.left);
  }
}
