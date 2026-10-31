// Notices steady work, for the "Studying? Start the Tidal timer" card. Each key, click,
// scroll or touch marks the 30-second window it falls in. Steady work is at least
// `afterMins * 2` different windows inside the last `afterMins + 1` minutes. At the default
// 2 minutes that is 4 windows, so a brief burst never counts; the 1-minute setting needs only
// 2 windows, so a burst that crosses a window edge can trigger it. Notes keeps its own copy
// (src/lib/studyActivity.ts), because the two apps share no code: keep them the same
// (bench/e2e/drift.spec.ts checks this).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StudyActivity = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const WINDOW_MS = 30 * 1000;
  const MINUTE_MS = 60 * 1000;
  // The longest look-back is 10 + 1 minutes; older windows can never matter again.
  const KEEP_MS = 11 * MINUTE_MS;

  function createStudyActivity() {
    const windows = new Set();
    return {
      note(now) {
        windows.add(Math.floor(now / WINDOW_MS));
        for (const w of windows) if (w * WINDOW_MS <= now - KEEP_MS) windows.delete(w);
      },
      due(now, afterMins) {
        const since = now - (afterMins + 1) * MINUTE_MS;
        let seen = 0;
        for (const w of windows) if (w * WINDOW_MS > since) seen++;
        return seen >= afterMins * 2;
      },
      reset() {
        windows.clear();
      },
    };
  }

  return { createStudyActivity };
});
