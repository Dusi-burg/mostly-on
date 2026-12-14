// Notices when the controller was blocked: everything runs on one thread, so
// while one piece of work holds it (a slow synchronous call, a large catalog
// query), nothing else runs, and the dashboard waits for its answers. A timer
// that fires much later than it was due shows how long that was; the log line
// says so, to help find the cause.
import { log } from './log.js';

const TICK_MS = 500;
const REPORT_MS = 1000; // blocked at least this long: worth a log line

let timer = null;

export function start() {
    let prev = performance.now();
    timer = setInterval(() => {
        const now = performance.now();
        const ms = Math.round(now - prev - TICK_MS); // how much later than due this tick ran
        prev = now;
        if (ms >= REPORT_MS) log.warn('The controller was blocked: requests and other work waited meanwhile', { blockedMs: ms });
    }, TICK_MS);
    timer.unref?.();
}

export function stop() {
    clearInterval(timer);
    timer = null;
}
