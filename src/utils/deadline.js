// Rejects with `makeError()` when `work` has not settled within `ms`.
// The work itself is not cancelled; its late result is ignored.
export const withDeadline = (work, ms, makeError) => {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([Promise.resolve(work), expired]).finally(() =>
    clearTimeout(timer),
  );
};
