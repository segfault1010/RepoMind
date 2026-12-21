export const options = {
  fields: ["path", "symbol", "text"],
  storeFields: ["symbol", "start"],
  tokenize: (text) => text.split(/[^a-zA-Z0-9]+/).filter(Boolean),
};
export function rank(vector, parts) {
  if (vector.length !== 384) throw Error("Unexpected BGE dimensions");
  const scores = [];
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 384) {
      let score = 0;
      for (let j = 0; j < 384; j++) score += vector[j] * part[i + j];
      scores.push({ id: scores.length, score });
    }
  }
  return scores.sort((a, b) => b.score - a.score);
}
export function fuse(...lists) {
  const scores = new Map();
  for (const list of lists)
    list
      .slice(0, 50)
      .forEach(({ id }, i) =>
        scores.set(id, (scores.get(id) || 0) + 1 / (61 + i)),
      );
  return [...scores.keys()]
    .sort((a, b) => scores.get(b) - scores.get(a))
    .slice(0, 10);
}

export function keyword(index, query) {
  const tokens = new Set(query.split(/[^a-zA-Z0-9_]+/));
  function exact(row) {
    return Number(tokens.has(row.symbol.split(".").at(-1)));
  }
  return index
    .search(query, { boost: { symbol: 5, path: 2 }, prefix: true })
    .sort(
      (a, b) =>
        exact(b) - exact(a) ||
        (exact(a) && a.symbol === b.symbol ? a.start - b.start : 0) ||
        b.score - a.score,
    );
}
