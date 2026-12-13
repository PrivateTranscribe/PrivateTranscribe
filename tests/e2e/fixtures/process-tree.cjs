/**
 * Which processes belong to a tree, for connection-sampler.cjs and
 * local-only-network.measure.ts.
 *
 * Windows reuses process ids quickly and never updates a parent id. So a pid
 * alone names different processes over a run: a helper of the app that exited,
 * then someone else's browser. Every process here is an instance: a pid plus
 * the time it started. A child's parent is the instance that held the parent
 * pid when the child started, and a connection belongs to the instance that
 * held its pid when it was seen.
 */

/** @typedef {{ pid: number, ppid: number, created: number, name: string, firstSeen: number, lastSeen: number }} Instance */

const keyOf = (instance) => `${instance.pid}@${instance.created}`;

/** pid -> its instances, oldest first. */
function indexByPid(instances) {
  const byPid = new Map();
  for (const instance of instances) {
    if (!byPid.has(instance.pid)) byPid.set(instance.pid, []);
    byPid.get(instance.pid).push(instance);
  }
  for (const list of byPid.values()) list.sort((a, b) => a.created - b.created);
  return byPid;
}

/** The instance that held `pid` at time `at`, or null if none had started. */
function instanceAt(byPid, pid, at) {
  const list = byPid.get(pid);
  if (!list) return null;
  let found = null;
  for (const instance of list) {
    if (instance.created <= at) found = instance;
    else break;
  }
  return found;
}

/**
 * Keys of every instance under the newest instance of `rootPid`, leaving out
 * the newest instance of `excludePid` and everything under it.
 */
function treeOf(instances, rootPid, excludePid) {
  const byPid = indexByPid(instances);
  const childrenOf = new Map();
  for (const child of instances) {
    const parent = instanceAt(byPid, child.ppid, child.created);
    if (!parent || parent === child) continue;
    const key = keyOf(parent);
    if (!childrenOf.has(key)) childrenOf.set(key, []);
    childrenOf.get(key).push(child);
  }
  const root = instanceAt(byPid, rootPid, Infinity);
  const excluded = excludePid == null ? null : instanceAt(byPid, excludePid, Infinity);
  const tree = new Set();
  if (!root) return { tree, byPid };
  const queue = [root];
  while (queue.length) {
    const instance = queue.pop();
    const key = keyOf(instance);
    if (tree.has(key) || instance === excluded) continue;
    tree.add(key);
    queue.push(...(childrenOf.get(key) ?? []));
  }
  return { tree, byPid };
}

module.exports = { keyOf, indexByPid, instanceAt, treeOf };
