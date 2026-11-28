// Tests für das Live-Modul und den Demo-Modus.
// Ausführen: node --test live/live.test.ts   (kein Docker, keine echten Job-Ordner)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startLiveServer, type LiveSource, type Overview } from "./live.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/overview.json", import.meta.url), "utf8"),
) as Overview;

function fixtureSource(): LiveSource {
  return {
    overview(now: Date): Overview {
      return { ...fixture, now: now.toISOString() };
    },
  };
}

async function withDemoServer(
  fn: (base: string) => Promise<void>,
  source: LiveSource = fixtureSource(),
): Promise<void> {
  const server = await startLiveServer({ host: "127.0.0.1", port: 0, source, demo: true });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Der Server hat keine TCP-Adresse.");
  }
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test("Demo-Server liefert die Startseite mit relativen URLs", async () => {
  await withDemoServer(async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const html = await res.text();
    assert.ok(html.includes("<!doctype html>"));
    assert.ok(html.includes('"api/overview"'), "die Oberfläche nutzt eine relative API-URL");
    assert.ok(!html.includes('"/api/'), "keine absoluten API-URLs in der Oberfläche");
    assert.match(html, /2000/, "die Oberfläche pollt alle 2000 ms");
  });
});

test("Demo-Server liefert die Übersicht als JSON mit erwarteter Form", async () => {
  await withDemoServer(async (base) => {
    const res = await fetch(`${base}/api/overview`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const data = (await res.json()) as Overview;
    assert.equal(typeof data.now, "string");
    assert.equal(data.demo, true);
    assert.equal(typeof data.runner.maxParallel, "number");
    assert.equal(typeof data.runner.usedSlots, "number");
    assert.equal(typeof data.runner.freeSlots, "number");
    assert.ok(Array.isArray(data.jobs));
    assert.ok(Array.isArray(data.recent));
    assert.ok(data.jobs.length > 0, "mindestens eine Job-Karte");
    for (const job of data.jobs) {
      assert.equal(typeof job.repo, "string");
      assert.equal(typeof job.issue, "number");
      assert.equal(typeof job.issueUrl, "string");
      assert.equal(typeof job.phase, "string");
      assert.equal(typeof job.elapsedSec, "number");
      assert.equal(typeof job.health, "string");
    }
  });
});

test("Fixtures decken mehrere Jobs und Phasen ab", () => {
  assert.ok(fixture.jobs.length >= 2, "mehrere Jobs");
  const phases = new Set(fixture.jobs.map((job) => job.phase));
  assert.ok(phases.size >= 2, "mehrere Phasen");
  assert.ok(
    fixture.jobs.some((job) => job.container?.running === true),
    "mindestens ein laufender Job",
  );
  assert.ok(fixture.recent.length >= 1, "mindestens ein Eintrag in «zuletzt fertig»");
});

test("Unbekannte Routen liefern 404, Nicht-GET 405", async () => {
  await withDemoServer(async (base) => {
    const missing = await fetch(`${base}/gibt-es-nicht`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");

    const unknownJob = await fetch(`${base}/api/jobs/gibt-es-nicht`);
    assert.equal(unknownJob.status, 404);

    const post = await fetch(`${base}/api/overview`, { method: "POST" });
    assert.equal(post.status, 405);
  });
});
