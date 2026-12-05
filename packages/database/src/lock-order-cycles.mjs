/**
 * Pure row-lock conflict and cycle detection shared by the integration lock-order checker
 * and the dependency-free CI Check aggregator (`node scripts/ci-check.ts`).
 */

/** @param {string} held @param {string} requested */
export function rowLockModesConflict(held, requested) {
  return (
    held === "UPDATE" ||
    requested === "UPDATE" ||
    (held === "NO KEY UPDATE" && requested !== "KEY SHARE") ||
    (requested === "NO KEY UPDATE" && held !== "KEY SHARE")
  );
}

/**
 * A vertex is an acquisition edge, including both modes. Edges can wait on
 * each other only when the requested mode conflicts with the next holder at
 * their shared resource. SCCs therefore include cycles of every length, even
 * a reader/reader path opposed by a writer/writer path.
 * Return a witness through every cyclic acquisition signature; no length cap.
 */
export function findConflictingLockCycles(edges) {
  const unique = new Map();
  for (const edge of edges) {
    const key = JSON.stringify([
      edge.database,
      edge.from,
      edge.to,
      edge.heldMode,
      edge.requestedMode,
    ]);
    if (edge.from !== edge.to && !unique.has(key)) unique.set(key, edge);
  }
  const vertices = [...unique.values()];
  const outgoing = new Map();
  for (const [index, edge] of vertices.entries()) {
    const key = JSON.stringify([edge.database, edge.from]);
    outgoing.set(key, [...(outgoing.get(key) ?? []), index]);
  }
  const graph = vertices.map((edge) =>
    (outgoing.get(JSON.stringify([edge.database, edge.to])) ?? []).filter((next) =>
      rowLockModesConflict(edge.requestedMode, vertices[next].heldMode),
    ),
  );
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  const visit = (vertex) => {
    indices.set(vertex, indices.size);
    low.set(vertex, indices.get(vertex));
    stack.push(vertex);
    onStack.add(vertex);
    for (const next of graph[vertex]) {
      if (!indices.has(next)) {
        visit(next);
        low.set(vertex, Math.min(low.get(vertex), low.get(next)));
      } else if (onStack.has(next)) {
        low.set(vertex, Math.min(low.get(vertex), indices.get(next)));
      }
    }
    if (low.get(vertex) !== indices.get(vertex)) return;
    const component = [];
    for (;;) {
      const member = stack.pop();
      onStack.delete(member);
      component.push(member);
      if (member === vertex) break;
    }
    if (component.length > 1 || graph[vertex].includes(vertex)) components.push(component);
  };
  for (const index of vertices.keys()) if (!indices.has(index)) visit(index);
  const witnesses = new Map();
  for (const component of components) {
    const members = new Set(component);
    for (const start of component) {
      const queue = [[start]];
      const seen = new Set([start]);
      let witness;
      for (let index = 0; index < queue.length && !witness; index++) {
        const route = queue[index];
        for (const next of graph[route.at(-1)]) {
          if (!members.has(next)) continue;
          if (next === start) {
            witness = route;
            break;
          }
          if (!seen.has(next)) {
            seen.add(next);
            queue.push([...route, next]);
          }
        }
      }
      if (!witness) throw new Error("Cyclic component has no return path");
      const first = witness.indexOf(Math.min(...witness));
      const canonical = [...witness.slice(first), ...witness.slice(0, first)];
      witnesses.set(
        canonical.join(","),
        canonical.map((index) => vertices[index]),
      );
    }
  }
  return [...witnesses.values()];
}

/** Test database isolation must not hide paths that can meet in one deployed Host. */
export function findConflictingApplicationLockCycles(edges) {
  const accountDatabases = new Set(
    edges
      .filter(
        (edge) => edge.from.startsWith("control-plane:") || edge.to.startsWith("control-plane:"),
      )
      .map((edge) => edge.database),
  );
  return findConflictingLockCycles(
    edges.map((edge) => ({
      ...edge,
      database: accountDatabases.has(edge.database) ? "control-plane-schema" : "host-schema",
    })),
  );
}
