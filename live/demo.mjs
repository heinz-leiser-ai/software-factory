#!/usr/bin/env node
// Demo-Einstieg für den Live-Leitstand.
// Startet den echten Server aus live.ts mit Fixture-Daten; kein Docker, keine Job-Ordner.
// Die Fixture-Zeit entspricht dem Start der Demo; alle Zeitstempel werden einmalig
// auf diesen Anker verschoben, damit Laufzeit und Event-Alter mit der Wanduhr laufen.

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildLogResponse,
  computeSlots,
  healthOf,
  readLiveFileInfo,
  startLiveServer,
} from "./live.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/overview.json", import.meta.url), "utf8"),
);

const JOBS_DIR = new URL("./fixtures/jobs/", import.meta.url);
// Gleiches gemeinsames Lesebudget wie in live.ts: erst claude.err (max. 4 KB),
// dann claude.jsonl mit dem Rest. Die Reserve deckt die JSON-Hülle.
const MAX_LOG_BYTES = 512 * 1024;
const MAX_LOG_JSON_OVERHEAD = 32 * 1024;
const MAX_ERR_LOG_BYTES = 4 * 1024;

function shift(iso, offsetMs) {
  if (typeof iso !== "string" || Number.isNaN(Date.parse(iso))) return iso;
  return new Date(Date.parse(iso) + offsetMs).toISOString();
}

/**
 * Baut die Übersicht aus der Fixture. Der Offset zwischen Fixture-Zeit und
 * echter Zeit wird einmalig aus dem Start der Demo berechnet, nicht pro Anfrage
 * aus `now`: sonst würden start- und Event-Zeitpunkte mitwandern und Laufzeit
 * wie Event-Alter blieben für immer stehen.
 */
function buildOverview(base, now, demoStart) {
  const offsetMs = demoStart.getTime() - Date.parse(base.now);
  // Der Runner tickt weiter; «letzter Tick» bleibt deshalb immer gleich alt.
  const tickOffsetMs = now.getTime() - Date.parse(base.now);

  const jobs = base.jobs.map((job) => {
    const startedAt = shift(job.startedAt, offsetMs);
    const elapsedSec = startedAt
      ? Math.max(0, Math.round((now.getTime() - Date.parse(startedAt)) / 1000))
      : job.elapsedSec;
    const lastEventAt = shift(job.lastEventAt, offsetMs);
    return {
      ...job,
      startedAt,
      elapsedSec,
      activity: job.activity
        ? { ...job.activity, at: shift(job.activity.at, offsetMs) }
        : null,
      lastEventAt,
      lastEventAgeSec: lastEventAt
        ? Math.max(0, Math.round((now.getTime() - Date.parse(lastEventAt)) / 1000))
        : (job.lastEventAgeSec ?? null),
      // Wie im Collector pro Anfrage aus dem Event-Alter abgeleitet, damit die
      // Karte nicht «ok» zeigt, während das Event-Alter längst «stale» ist.
      health: healthOf({
        running: job.container?.running === true,
        lastEventAt,
        now: now.getTime(),
      }),
    };
  });

  const recent = base.recent
    .map((entry) => ({
      ...entry,
      finishedAt: shift(entry.finishedAt, offsetMs),
    }))
    .filter((entry) => {
      const ms = typeof entry.finishedAt === "string" ? Date.parse(entry.finishedAt) : Number.NaN;
      return Number.isFinite(ms) && ms >= now.getTime() - 60 * 60 * 1000;
    })
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));

  const usedSlots = jobs.filter((job) => job.container?.running === true).length;
  const { freeSlots } = computeSlots(base.runner.maxParallel, usedSlots);

  return {
    now: now.toISOString(),
    demo: true,
    runner: {
      ...base.runner,
      lastTickAt: shift(base.runner.lastTickAt, tickOffsetMs),
      usedSlots,
      freeSlots,
    },
    jobs,
    recent,
  };
}

/**
 * Fixture-Quelle für den Demo-Modus. Details und Logs kommen ausschliesslich aus
 * den fest eingebauten IDs unter live/fixtures/jobs/; kein Pfad aus der Anfrage.
 */
export function createDemoSource(base = fixture, demoStartMs = Date.now()) {
  const knownIds = new Set(base.jobs.map((job) => job.id));
  // Einmalig festgehalten: die Fixture-Zeit entspricht der Uhrzeit beim Start der
  // Demo. Alle Zeitstempel werden mit demselben festen Offset verschoben, damit
  // Laufzeit und Event-Alter mit der Wanduhr weiterlaufen.
  const demoStart = new Date(demoStartMs);

  function overview(now) {
    return buildOverview(base, now, demoStart);
  }

  function job(id, now) {
    if (typeof id !== "string" || !knownIds.has(id)) return null;
    return overview(now).jobs.find((entry) => entry.id === id) ?? null;
  }

  function log(id, tail) {
    if (typeof id !== "string" || !knownIds.has(id)) return null;

    const dir = new URL(`${id}/`, JOBS_DIR);
    const err = readLiveFileInfo(fileURLToPath(new URL("claude.err", dir)), MAX_ERR_LOG_BYTES);
    const errBytes = err ? err.size - err.start : 0;
    const budget = Math.max(0, MAX_LOG_BYTES - MAX_LOG_JSON_OVERHEAD - errBytes);
    const jsonl = readLiveFileInfo(fileURLToPath(new URL("claude.jsonl", dir)), budget);
    return buildLogResponse(id, jsonl, err, tail);
  }

  return { overview, job, log };
}

function isMainModule() {
  const entry = process.argv[1];
  return typeof entry === "string" && import.meta.url === pathToFileURL(entry).href;
}

if (isMainModule()) {
  const source = createDemoSource();
  const host = "0.0.0.0";
  const port = Number(process.env.PORT ?? 3000);

  await startLiveServer({ host, port, source, demo: true });
  console.log(
    `[live-demo] http://${host}:${port} (Demo-Modus, ${fixture.jobs.length} Beispiel-Jobs)`,
  );
}
