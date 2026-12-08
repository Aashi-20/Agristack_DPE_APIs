// Counts how often the Network Manager's introspect API is called, so that it shows up in the logs.
//
// The counters live in memory, per process: they start at 0 when the container starts, and each container (and each
// copy of the app, if you run several) counts for itself. Two things are logged:
//   * one line after EVERY real call to the introspect API (its number, how long it took, the running totals), and
//   * a summary line every INTROSPECT_STATS_LOG_INTERVAL_MS (default 60000 = 1 minute), only when something happened:
//     how many API calls were made, and how many token checks were answered WITHOUT one (from the cache, or from the
//     learned sub -> sender mapping). Set it to 0 to switch the summary off; the line after every call stays.
const WINDOW_MS = 60 * 1000;

function intervalFrom(value) {
  if (value === undefined || value === '') return 60000;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 60000;
}
const SUMMARY_INTERVAL_MS = intervalFrom(process.env.INTROSPECT_STATS_LOG_INTERVAL_MS);

const startedAt = Date.now();
const total = { calls: 0, failed: 0, ms: 0, skippedCache: 0, skippedMapping: 0 };
const fresh = () => ({ calls: 0, failed: 0, ms: 0, skippedCache: 0, skippedMapping: 0 });
let sinceLast = fresh();
let lastSummaryAt = Date.now();
const recent = []; // when each call in the last minute began
let timer = null;

function pruneRecent(now) {
  while (recent.length && now - recent[0] > WINDOW_MS) recent.shift();
}

function logSummary() {
  const s = sinceLast;
  const now = Date.now();
  const seconds = Math.max(1, Math.round((now - lastSummaryAt) / 1000));
  sinceLast = fresh();
  lastSummaryAt = now;
  if (s.calls === 0 && s.skippedCache === 0 && s.skippedMapping === 0) return;
  const avg = s.calls ? Math.round(s.ms / s.calls) : 0;
  console.log(
    `[auth] Introspect summary, last ${seconds} s: ${s.calls} API call(s) (${s.failed} failed, average ${avg} ms), ` +
      `${s.skippedCache} token check(s) answered from the cache, ${s.skippedMapping} from the learned sender mapping | ` +
      `since start: ${total.calls} API call(s), ${total.skippedCache + total.skippedMapping} avoided`
  );
}

function ensureTimer() {
  if (timer || SUMMARY_INTERVAL_MS === 0) return;
  timer = setInterval(logSummary, SUMMARY_INTERVAL_MS);
  timer.unref(); // never keeps the process alive
}

// Call right before the real request to the introspect API.
function beginCall() {
  const now = Date.now();
  total.calls += 1;
  sinceLast.calls += 1;
  recent.push(now);
  pruneRecent(now);
  ensureTimer();
  return { number: total.calls, startedAt: now };
}

// Call when that request has finished. ok = false counts it as failed. Returns what the log line needs.
function endCall(call, ok) {
  const now = Date.now();
  const ms = now - call.startedAt;
  total.ms += ms;
  sinceLast.ms += ms;
  if (!ok) {
    total.failed += 1;
    sinceLast.failed += 1;
  }
  pruneRecent(now);
  return { number: call.number, ms, total: total.calls, lastMinute: recent.length };
}

// A token check that did NOT need the API: reason is 'cache' or 'mapping'.
function noteSkipped(reason) {
  if (reason === 'cache') {
    total.skippedCache += 1;
    sinceLast.skippedCache += 1;
  } else {
    total.skippedMapping += 1;
    sinceLast.skippedMapping += 1;
  }
  ensureTimer();
}

function getIntrospectStats() {
  pruneRecent(Date.now());
  return { startedAt, ...total, lastMinute: recent.length };
}

module.exports = { beginCall, endCall, noteSkipped, getIntrospectStats };
