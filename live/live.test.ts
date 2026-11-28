// Tests für das Live-Modul und den Demo-Modus.
// Ausführen: node --test live/live.test.ts   (kein Docker, keine echten Job-Ordner)

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDockerSource,
  healthOf,
  parseClaudeJsonl,
  readLiveFile,
  redact,
  startLiveServer,
  type DockerSourceOptions,
  type JobView,
  type LiveSource,
  type Overview,
} from "./live.ts";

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

test("Oberfläche nennt Stillstand, Beendet und fehlendes Log", async () => {
  await withDemoServer(async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes("keine neuen Events"), "Warnhinweis bei quiet/stale");
    assert.ok(html.includes("Noch kein Log"), "no-events ist als «Noch kein Log» benannt");
    assert.ok(html.includes("Beendet"), "exited ist als «Beendet» benannt");
    assert.ok(html.includes("lastEventAgeSec"), "die Oberfläche nutzt das Event-Alter");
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

// ---------- Hilfen für echte Daten (kein Docker, keine echten Job-Ordner) ----------

const tmp = (): string => mkdtempSync(join(tmpdir(), "sf-live-test-"));
const line = (value: unknown): string => JSON.stringify(value) + "\n";

const REPO = "acme/widget";
const REPO_DIR = REPO.replace("/", "__");

function jobDir(dataDir: string, repo = REPO, issue = 7): string {
  const dir = join(dataDir, "jobs", `${repo.replace("/", "__")}__${issue}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type InspectFixture = {
  labels: Record<string, string>;
  running: boolean;
  startedAt?: string;
  exitCode?: number;
  image?: string;
};

type DockerFixture = {
  normal?: string[];
  improve?: string[];
  inspect: Record<string, InspectFixture>;
};

/** Simuliert `docker ps` und `docker inspect` ohne Docker. */
function fakeDocker(fixture: DockerFixture): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    if (args[0] === "ps") {
      const names = args.includes("label=sf.improve=1")
        ? fixture.improve ?? []
        : fixture.normal ?? [];
      return names.length ? names.join("\n") + "\n" : "";
    }
    if (args[0] === "inspect") {
      const name = args[1];
      const info = fixture.inspect[name];
      if (!info) throw new Error("Container nicht gefunden");
      return JSON.stringify([
        {
          Name: `/${name}`,
          Config: {
            Labels: info.labels,
            Image: info.image ?? "software-factory-job:latest",
          },
          State: {
            Running: info.running,
            StartedAt: info.startedAt ?? "2026-11-28T10:00:00Z",
            ExitCode: info.exitCode ?? 0,
          },
        },
      ]);
    }
    throw new Error(`Unerwarteter Docker-Aufruf: ${args.join(" ")}`);
  };
}

function sourceWith(fixture: DockerFixture, extra: Partial<DockerSourceOptions> = {}) {
  return createDockerSource({
    dataDir: tmp(),
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker(fixture),
    ...extra,
  });
}

const NOW = new Date("2026-11-28T10:05:00Z");

// ---------- Gesundheit als reine Funktion ----------

const HEALTH_NOW = new Date("2026-11-28T12:00:00Z");

/** ISO-Zeitstempel, der genau `ageSec` Sekunden vor `now` liegt. */
function eventAt(now: Date, ageSec: number): string {
  return new Date(now.getTime() - ageSec * 1000).toISOString();
}

test("healthOf: exited, sobald der Container nicht läuft", () => {
  assert.equal(
    healthOf({ running: false, lastEventAt: eventAt(HEALTH_NOW, 5), now: HEALTH_NOW }),
    "exited",
  );
  assert.equal(
    healthOf({ running: false, lastEventAt: null, now: HEALTH_NOW }),
    "exited",
  );
});

test("healthOf: no-events ohne letzten oder mit ungültigem Event-Zeitpunkt", () => {
  assert.equal(healthOf({ running: true, lastEventAt: null, now: HEALTH_NOW }), "no-events");
  assert.equal(
    healthOf({ running: true, lastEventAt: "kein-datum", now: HEALTH_NOW }),
    "no-events",
  );
});

test("healthOf: ok, quiet und stale an festen Zeitpunkten mit den Standardwerten", () => {
  const at = (ageSec: number) =>
    healthOf({ running: true, lastEventAt: eventAt(HEALTH_NOW, ageSec), now: HEALTH_NOW });

  assert.equal(at(0), "ok");
  assert.equal(at(119), "ok");
  assert.equal(at(120), "quiet", "exakt quietAfterSeconds ist quiet");
  assert.equal(at(599), "quiet");
  assert.equal(at(600), "stale", "exakt staleAfterSeconds ist stale");
  assert.equal(at(601), "stale");
});

test("healthOf: konfigurierbare Schwellen 60/300", () => {
  const at = (ageSec: number) =>
    healthOf({
      running: true,
      lastEventAt: eventAt(HEALTH_NOW, ageSec),
      quietAfterSeconds: 60,
      staleAfterSeconds: 300,
      now: HEALTH_NOW,
    });

  assert.equal(at(59), "ok");
  assert.equal(at(60), "quiet", "exakt quietAfterSeconds ist quiet");
  assert.equal(at(299), "quiet");
  assert.equal(at(300), "stale", "exakt staleAfterSeconds ist stale");
  assert.equal(at(3000), "stale");
});

test("healthOf: akzeptiert now als Zahl oder Date", () => {
  const lastEventAt = eventAt(HEALTH_NOW, 90);
  assert.equal(healthOf({ running: true, lastEventAt, now: HEALTH_NOW }), "ok");
  assert.equal(healthOf({ running: true, lastEventAt, now: HEALTH_NOW.getTime() }), "ok");
});

// ---------- Parser für claude.jsonl ----------

test("Parser nimmt die letzte vollständige Zeile und unterscheidet Tool-Use von Result", () => {
  const text =
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:00:01Z",
      message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "live/live.ts" } }] },
    }) +
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:00:02Z",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm run test:e2e" } }] },
    }) +
    line({ type: "result", session_id: "s1", timestamp: "2026-11-28T10:00:03Z", result: "fertig" });

  const parsed = parseClaudeJsonl(text);
  assert.equal(parsed.activity?.tool, "Bash");
  assert.equal(parsed.activity?.detail, "npm run test:e2e");
  assert.equal(parsed.lastEventAt, "2026-11-28T10:00:03Z");
  assert.equal(parsed.lastLog, "Bash npm run test:e2e");
});

test("Parser ignoriert eine abgeschnittene letzte Zeile", () => {
  const text =
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:00:01Z",
      message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "docs/stack.md" } }] },
    }) +
    line({ type: "result", session_id: "s1", timestamp: "2026-11-28T10:00:02Z" }) +
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"comm';

  const parsed = parseClaudeJsonl(text);
  assert.equal(parsed.activity?.tool, "Read");
  assert.equal(parsed.lastEventAt, "2026-11-28T10:00:02Z");
});

test("Parser verkraftet mehrere Läufe in einer Datei; Aktivität gilt für den aktuellen Lauf", () => {
  const text =
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:00:01Z",
      message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "alt.ts" } }] },
    }) +
    line({ type: "result", session_id: "s1", timestamp: "2026-11-28T10:00:02Z" }) +
    line({ type: "system", subtype: "init", session_id: "s2", timestamp: "2026-11-28T10:01:00Z" }) +
    line({
      type: "assistant",
      session_id: "s2",
      timestamp: "2026-11-28T10:01:01Z",
      message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "neu.ts" } }] },
    }) +
    line({ type: "result", session_id: "s2", timestamp: "2026-11-28T10:01:02Z" });

  const parsed = parseClaudeJsonl(text);
  assert.equal(parsed.activity?.tool, "Read");
  assert.equal(parsed.activity?.detail, "neu.ts");
  assert.equal(parsed.lastEventAt, "2026-11-28T10:01:02Z");
});

test("Parser setzt die Aktivität zurück, wenn nach einem Result ein neuer Lauf beginnt", () => {
  const text =
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:00:01Z",
      message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "alt.ts" } }] },
    }) +
    line({ type: "result", session_id: "s1", timestamp: "2026-11-28T10:00:02Z" }) +
    line({ type: "system", subtype: "init", session_id: "s2", timestamp: "2026-11-28T10:01:00Z" });

  const parsed = parseClaudeJsonl(text);
  assert.equal(parsed.activity, null);
  assert.equal(parsed.lastEventAt, "2026-11-28T10:01:00Z");
});

test("Parser nutzt ohne Event-Zeit die Datei-mtime als Fallback", () => {
  const text = line({
    type: "assistant",
    session_id: "s1",
    message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "TODO" } }] },
  });
  const parsed = parseClaudeJsonl(text, "2026-11-28T09:59:00Z");
  assert.equal(parsed.lastEventAt, "2026-11-28T09:59:00Z");
  assert.equal(parsed.activity?.tool, "Grep");
});

test("Parser liefert bei einer leeren Datei kein Event", () => {
  const parsed = parseClaudeJsonl("", "2026-11-28T09:59:00Z");
  assert.equal(parsed.activity, null);
  assert.equal(parsed.lastEventAt, null);
  assert.equal(parsed.lastLog, null);
});

test("Parser kürzt lange Details", () => {
  const text = line({
    type: "assistant",
    session_id: "s1",
    message: {
      content: [{ type: "tool_use", name: "Bash", input: { command: "x".repeat(500) } }],
    },
  });
  const parsed = parseClaudeJsonl(text);
  assert.ok(parsed.activity?.detail);
  assert.ok((parsed.activity?.detail ?? "").length <= 120);
});

// ---------- Sicherer Dateizugriff ----------

test("readLiveFile liest normale Dateien und nur das Ende", () => {
  const dir = tmp();
  const path = join(dir, "log");
  writeFileSync(path, "a".repeat(5000) + "ENDE");
  assert.equal(readLiveFile(path), "a".repeat(5000) + "ENDE");
  assert.equal(readLiveFile(path, 4), "ENDE");
});

test("readLiveFile folgt keinem Symlink und ignoriert Pipes", () => {
  const dir = tmp();
  writeFileSync(join(dir, "geheim"), "TOKEN=abc");
  symlinkSync(join(dir, "geheim"), join(dir, "link"));
  assert.equal(readLiveFile(join(dir, "link")), null);

  execFileSync("mkfifo", [join(dir, "pipe")]);
  assert.equal(readLiveFile(join(dir, "pipe")), null);
});

// ---------- Redaction ----------

test("redact entfernt Tokens, Header und Zugangsdaten", () => {
  const out = redact(
    [
      "x sk-ant-oat01-AbC_d-ef y",
      "ghp_0123456789abcdefghijABCDEF",
      "github_pat_11AAAAAAA0123456789_abcdefghij",
      "GH_TOKEN=geheim",
      "CLAUDE_CODE_OAUTH_TOKEN=oauth",
      "ANTHROPIC_API_KEY=key",
      "ANTHROPIC_CUSTOM_HEADERS=Authorization: Bearer abcd",
      "Authorization: Bearer eyJhbGciOi",
    ].join("\n"),
  );
  assert.ok(!out.includes("sk-ant-oat01"));
  assert.ok(!out.includes("ghp_0123"));
  assert.ok(!out.includes("github_pat_11"));
  assert.ok(!out.includes("geheim"));
  assert.ok(!out.includes("oauth"));
  assert.ok(!out.includes("ANTHROPIC_API_KEY=key"));
  assert.ok(!out.includes("eyJhbGciOi"));
  assert.ok(out.includes("[Zugangsdaten entfernt]"));
});

// ---------- Collector mit injizierter Docker-Abfrage ----------

test("Collector liest einen Job ohne status.json", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  writeFileSync(
    join(dir, "claude.jsonl"),
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:04:50Z",
      message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "live/live.ts" } }] },
    }),
  );

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 1);
  const job = overview.jobs[0];
  assert.equal(job.status, null);
  assert.equal(job.step, null);
  assert.equal(job.activity?.tool, "Edit");
  assert.equal(job.activity?.detail, "live/live.ts");
  assert.equal(job.lastEventAt, "2026-11-28T10:04:50Z");
  assert.equal(job.health, "ok");
  assert.equal(job.lastEventAgeSec, 10);
  assert.equal(job.elapsedSec, 300);
  assert.equal(job.issueUrl, "https://github.com/acme/widget/issues/7");
  assert.equal(job.container?.running, true);
});

test("Collector zeigt einen Job mit Status, aber ohne Log, als no-events", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  writeFileSync(
    join(dir, "status.json"),
    JSON.stringify({ status: "working", step: "implementing", phase: "build", summary: "Baut die Ansicht." }),
  );

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const job = (await source.overview(NOW)).jobs[0];
  assert.equal(job.status, "working");
  assert.equal(job.step, "implementing");
  assert.equal(job.summary, "Baut die Ansicht.");
  assert.equal(job.activity, null);
  assert.equal(job.lastEventAt, null);
  assert.equal(job.lastEventAgeSec, null);
  assert.equal(job.health, "no-events");
  assert.equal(job.lastLog, null);
});

test("Collector wendet konfigurierbare Gesundheitsschwellen an", async () => {
  const dataDir = tmp();
  const writeEvent = (issue: number, timestamp: string): void => {
    const dir = jobDir(dataDir, REPO, issue);
    writeFileSync(
      join(dir, "claude.jsonl"),
      line({
        type: "assistant",
        session_id: `s${issue}`,
        timestamp,
        message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }] },
      }),
    );
  };
  writeEvent(7, "2026-11-28T10:03:30Z"); // 90 s alt
  writeEvent(8, "2026-11-28T09:59:10Z"); // 350 s alt

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    quietAfterSeconds: 60,
    staleAfterSeconds: 300,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7", "sf-acme-widget-8"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
        "sf-acme-widget-8": {
          labels: { "sf.repo": REPO, "sf.issue": "8", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const jobs = (await source.overview(NOW)).jobs;
  assert.equal(jobs.length, 2);
  const job7 = jobs.find((job) => job.issue === 7);
  const job8 = jobs.find((job) => job.issue === 8);
  assert.equal(job7?.health, "quiet");
  assert.equal(job7?.lastEventAgeSec, 90);
  assert.equal(job8?.health, "stale");
  assert.equal(job8?.lastEventAgeSec, 350);
});

test("Collector kennzeichnet einen beendeten Container als exited", async () => {
  const source = createDockerSource({
    dataDir: tmp(),
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: false,
          startedAt: "2026-11-28T10:00:00Z",
          exitCode: 0,
        },
      },
    }),
  });

  const job = (await source.overview(NOW)).jobs[0];
  assert.equal(job.health, "exited");
  assert.equal(job.container?.running, false);
  assert.equal(job.container?.exitCode, 0);
});

test("Collector zeigt den Verbesserungslauf als eigenen Job", async () => {
  const source = createDockerSource({
    dataDir: tmp(),
    repos: [REPO],
    factoryRepo: "acme/factory",
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: [],
      improve: ["sf-improve"],
      inspect: {
        "sf-improve": {
          labels: { "sf.improve": "1" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 1);
  const job = overview.jobs[0];
  assert.equal(job.id, "sf-improve");
  assert.equal(job.repo, "acme/factory");
  assert.equal(job.issue, 0);
  assert.equal(job.issueUrl, "");
  assert.equal(job.phase, "improve");
  assert.equal(job.mode, "improve");
  assert.equal(job.health, "no-events");
  assert.equal(overview.runner.usedSlots, 1);
  assert.equal(overview.runner.freeSlots, 3);
});

test("Collector füllt RunnerInfo und liefert ohne Docker leere Listen", async () => {
  const source = sourceWith({ inspect: {} }, { maxParallel: 3, pollSeconds: 45 });
  const overview = await source.overview(NOW);
  assert.equal(overview.runner.maxParallel, 3);
  assert.equal(overview.runner.pollSeconds, 45);
  assert.equal(overview.runner.lastTickAt, null);
  assert.equal(overview.runner.usedSlots, 0);
  assert.equal(overview.runner.freeSlots, 3);
  assert.deepEqual(overview.jobs, []);
  assert.deepEqual(overview.recent, []);
});

test("Collector liest von claude.jsonl höchstens die letzten 512 KB", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  const path = join(dir, "claude.jsonl");
  const old = line({
    type: "assistant",
    session_id: "s0",
    message: { content: [{ type: "tool_use", name: "OldTool", input: { file_path: "alt.ts" } }] },
  });
  const padding = "x".repeat(600 * 1024) + "\n";
  const recent = line({
    type: "assistant",
    session_id: "s1",
    timestamp: "2026-11-28T10:04:50Z",
    message: { content: [{ type: "tool_use", name: "NewTool", input: { file_path: "neu.ts" } }] },
  });
  writeFileSync(path, old + padding + recent);

  const text = readLiveFile(path, 512 * 1024);
  assert.ok(text);
  assert.ok((text ?? "").length <= 512 * 1024);
  assert.ok(!(text ?? "").includes("OldTool"));

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const job = (await source.overview(NOW)).jobs[0];
  assert.equal(job.activity?.tool, "NewTool");
});

test("Collector ignoriert Job-Ordner ausserhalb der Allowlist", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, "evil/other", 1);
  writeFileSync(join(dir, "claude.err"), "SECRET-AUSSERHALB");

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-evil-other-1"],
      inspect: {
        "sf-evil-other-1": {
          labels: { "sf.repo": "evil/other", "sf.issue": "1", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 0);
  assert.ok(!JSON.stringify(overview).includes("SECRET-AUSSERHALB"));
});

test("Collector ignoriert ungültige Repo-Labels", async () => {
  const source = createDockerSource({
    dataDir: tmp(),
    repos: [REPO, "../../etc"],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-boese"],
      inspect: {
        "sf-boese": {
          labels: { "sf.repo": "../../etc", "sf.issue": "1", "sf.phase": "build", "sf.mode": "new" },
          running: true,
        },
      },
    }),
  });

  assert.equal((await source.overview(NOW)).jobs.length, 0);
});

test("Collector folgt keinen Symlinks aus dem Job-Ordner", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  const outside = join(tmp(), "geheim");
  writeFileSync(outside, "TOPSECRET");
  symlinkSync(outside, join(dir, "claude.err"));
  symlinkSync(outside, join(dir, "claude.jsonl"));
  symlinkSync(outside, join(dir, "status.json"));

  const source = createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels: { "sf.repo": REPO, "sf.issue": "7", "sf.phase": "build", "sf.mode": "new" },
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
  });

  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 1);
  assert.equal(overview.jobs[0].lastLog, null);
  assert.equal(overview.jobs[0].summary, null);
  assert.equal(overview.jobs[0].activity, null);
  assert.ok(!JSON.stringify(overview).includes("TOPSECRET"));
});

// ---------- API redigiert Antworten ----------

test("API-Antworten sind redigiert", async () => {
  const job: JobView = {
    id: "job-1",
    repo: REPO,
    issue: 7,
    issueUrl: "https://github.com/acme/widget/issues/7",
    phase: "build",
    mode: "new",
    status: "working",
    step: "implementing",
    startedAt: "2026-11-28T10:00:00Z",
    elapsedSec: 300,
    activity: { tool: "Bash", detail: "GH_TOKEN=geheim", at: "2026-11-28T10:04:50Z" },
    lastLog: "Authorization: Bearer eyJhbGciOi",
    lastEventAt: "2026-11-28T10:04:50Z",
    health: "ok",
    pr: null,
    summary: "Key sk-ant-oat01-AbC_d-ef",
    container: { name: "sf-acme-widget-7", running: true },
  };
  const source: LiveSource = {
    overview(now: Date): Overview {
      return {
        now: now.toISOString(),
        runner: { lastTickAt: null, pollSeconds: 30, maxParallel: 4, usedSlots: 1, freeSlots: 3 },
        jobs: [job],
        recent: [],
      };
    },
    job(): JobView {
      return job;
    },
  };

  const server = await startLiveServer({ host: "127.0.0.1", port: 0, source });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Keine TCP-Adresse.");
  try {
    const base = `http://127.0.0.1:${address.port}`;
    for (const path of ["/api/overview", "/api/jobs/job-1"]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200);
      const body = await res.text();
      for (const secret of ["geheim", "eyJhbGciOi", "sk-ant-oat01"]) {
        assert.ok(!body.includes(secret), `${secret} darf in ${path} nicht vorkommen`);
      }
      assert.ok(body.includes("[Zugangsdaten entfernt]"));
      assert.doesNotThrow(() => JSON.parse(body), "redigiertes JSON bleibt gültig");
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});
