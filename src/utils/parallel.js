// Helpers for running INDEPENDENT database calls at the same time.
//
// Three settings (all optional):
//   PARALLEL_QUERIES=false     run everything these helpers cover one after another, as before 1.7.4
//   MAX_PARALLEL_FARMERS=3     how many farmers of one request are read at the same time
//   MAX_PARALLEL_BATCHES=3     how many crop batches (100 village+survey pairs each) are sent at the same time
// A limit that is not a whole number of at least 1 (such as 0, 2.5 or 3x) falls back to the default.
const PARALLEL = process.env.PARALLEL_QUERIES !== 'false';

function limitFrom(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

const MAX_PARALLEL_FARMERS = limitFrom(process.env.MAX_PARALLEL_FARMERS, 3);
const MAX_PARALLEL_BATCHES = limitFrom(process.env.MAX_PARALLEL_BATCHES, 3);

// Runs fn(item, index) for every item, at most `limit` at a time, and returns the results IN THE ORDER OF THE
// ITEMS (not the order they finished), so the answer is identical to running them one by one. If one fails, no
// further items are started and the first error is thrown. With PARALLEL_QUERIES=false the limit is 1.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const workers = Array.from({ length: Math.min(PARALLEL ? limit : 1, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

module.exports = { PARALLEL, MAX_PARALLEL_FARMERS, MAX_PARALLEL_BATCHES, mapLimit };
