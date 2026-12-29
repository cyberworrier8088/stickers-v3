// Livelier background dots, for the walkthrough and the dashboard: they drift while you read, and sweep into
// a new pattern when something happens. The two clouds from style.css move at different speeds, so each sweep leaves different dots showing.
// There is nothing to speed up when someone has asked for less motion.
const DRIFT = 3, SWEEP = [75, 50], SWEEP_MS = 1400;
const clouds = [...document.querySelectorAll('.clouds canvas')].flatMap((c) => c.getAnimations());
for (const a of clouds) {
  a.currentTime = 100 * a.effect.getComputedTiming().duration; // room to run backwards
  a.playbackRate = DRIFT;
}
let sweeping = 0;
/** way is 1 for forwards, -1 for backwards */
export function sweep(way = 1) {
  const from = performance.now(), mine = ++sweeping;
  const tick = (now) => {
    if (mine !== sweeping) return; // a newer sweep takes over
    const t = Math.min(1, Math.max(0, now - from) / SWEEP_MS);
    const push = Math.min(1, t * 8) * (1 - t) ** 2; // quick to start, slow to settle
    clouds.forEach((a, i) => { a.playbackRate = DRIFT + way * SWEEP[i] * push; });
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
