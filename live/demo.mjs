#!/usr/bin/env node
// Demo-Einstieg für den Live-Leitstand.
// Startet den echten Server aus live.ts mit Fixture-Daten; kein Docker, keine Job-Ordner.
// Alle Zeitstempel werden relativ zur echten Uhr verschoben, damit die Ansicht aktuell wirkt.

import { readFileSync } from "node:fs";
import { startLiveServer } from "./live.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/overview.json", import.meta.url), "utf8"),
);

function shift(iso, offsetMs) {
  if (typeof iso !== "string" || Number.isNaN(Date.parse(iso))) return iso;
  return new Date(Date.parse(iso) + offsetMs).toISOString();
}

function overview(now) {
  const offsetMs = now.getTime() - Date.parse(fixture.now);

  const jobs = fixture.jobs.map((job) => {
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
    };
  });

  const recent = fixture.recent.map((entry) => ({
    ...entry,
    finishedAt: shift(entry.finishedAt, offsetMs),
  }));

  return {
    now: now.toISOString(),
    demo: true,
    runner: {
      ...fixture.runner,
      lastTickAt: shift(fixture.runner.lastTickAt, offsetMs),
    },
    jobs,
    recent,
  };
}

const source = { overview };
const host = "0.0.0.0";
const port = Number(process.env.PORT ?? 3000);

await startLiveServer({ host, port, source, demo: true });
console.log(`[live-demo] http://${host}:${port} (Demo-Modus, ${fixture.jobs.length} Beispiel-Jobs)`);
