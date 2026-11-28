// Tests für das Live-Modul und den Demo-Modus.
// Ausführen: node --test live/live.test.ts   (kein Docker, keine echten Job-Ordner)

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeSlots,
  createDockerSource,
  healthOf,
  parseClaudeJsonl,
  readLiveFile,
  recentJobs,
  redact,
  startLiveServer,
  type DockerSourceOptions,
  type JobView,
  type LiveSource,
  type Overview,
} from "./live.ts";
import { createDemoSource } from "./demo.mjs";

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

async function withServer(
  source: LiveSource,
  fn: (base: string) => Promise<void>,
  options: { demo?: boolean } = {},
): Promise<void> {
  const server = await startLiveServer({
    host: "127.0.0.1",
    port: 0,
    source,
    demo: options.demo,
  });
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

async function withDemoServer(
  fn: (base: string) => Promise<void>,
  source: LiveSource = fixtureSource(),
): Promise<void> {
  await withServer(source, fn, { demo: true });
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

const DEMO_PATH = fileURLToPath(new URL("./demo.mjs", import.meta.url));

/** Reserviert kurz einen freien Port und gibt ihn wieder frei. */
async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Kein freier Port gefunden."));
        return;
      }
      const port = address.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Wartet höchstens fünf Sekunden, bis der Demo-Prozess antwortet. */
async function waitForDemo(
  child: ChildProcess,
  port: number,
  stderr: () => string,
): Promise<void> {
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 5000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Demo-Prozess vorzeitig beendet. ${stderr()}`);
    }
    try {
      const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) });
      await res.text();
      if (res.status === 200) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Demo-Server nicht bereit: ${String(lastError)} ${stderr()}`);
}

/** Beendet den Demo-Prozess, notfalls mit SIGKILL, und wartet auf das Ende. */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([
      once(child, "exit"),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
}

test("Demo-Prozess startet mit freiem Port und liefert Seite und Übersicht", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [DEMO_PATH], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    await waitForDemo(child, port, () => stderr);

    const index = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    assert.ok((await index.text()).includes("<!doctype html>"));

    const overview = await fetch(`http://127.0.0.1:${port}/api/overview`);
    assert.equal(overview.status, 200);
    assert.match(overview.headers.get("content-type") ?? "", /application\/json/);
    const data = (await overview.json()) as Overview;
    assert.equal(data.demo, true);
    assert.ok(Array.isArray(data.jobs) && data.jobs.length > 0, "die Demo liefert Job-Karten");
  } finally {
    await stopChild(child);
  }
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
  assert.equal(at(600), "quiet", "exakt staleAfterSeconds ist noch quiet");
  assert.equal(at(601), "stale");
});

test("healthOf: stale gilt erst über staleAfterSeconds, nicht an der Grenze", () => {
  const atMs = (ageMs: number) =>
    healthOf({
      running: true,
      lastEventAt: new Date(HEALTH_NOW.getTime() - ageMs).toISOString(),
      now: HEALTH_NOW,
    });

  assert.equal(atMs(600_000), "quiet", "exakt 600 s ist quiet");
  assert.equal(atMs(600_001), "stale", "600 s und 1 ms ist stale");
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
  assert.equal(at(300), "quiet", "exakt staleAfterSeconds ist noch quiet");
  assert.equal(at(301), "stale");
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

test("Collector übernimmt den letzten Tick aus der injizierten Funktion", async () => {
  const lastTickAt = () => "2026-11-28T10:04:30.000Z";
  const source = sourceWith({ inspect: {} }, { lastTickAt });
  const overview = await source.overview(NOW);
  assert.equal(overview.runner.lastTickAt, "2026-11-28T10:04:30.000Z");

  await withServer(source, async (base) => {
    const data = (await (await fetch(`${base}/api/overview`)).json()) as Overview;
    assert.equal(data.runner.lastTickAt, "2026-11-28T10:04:30.000Z");
  });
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

test("Collector liest keinen als Symlink angelegten Job-Ordner", async () => {
  const dataDir = tmp();
  const target = join(tmp(), "geheim");
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, "status.json"),
    JSON.stringify({ status: "working", step: "implementing", summary: "GEHEIM-STATUS" }),
  );
  writeFileSync(join(target, "claude.err"), "GEHEIM-ERR\n");
  writeFileSync(join(target, "claude.jsonl"), toolLine("GeheimTool", 1, "GEHEIM-LOG"));
  mkdirSync(join(dataDir, "jobs"), { recursive: true });
  symlinkSync(target, join(dataDir, "jobs", `${REPO_DIR}__7`), "dir");

  const source = regularSource(dataDir);
  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 1, "der Container erscheint weiterhin als Job");
  const job = overview.jobs[0];
  assert.equal(job.status, null);
  assert.equal(job.summary, null);
  assert.equal(job.activity, null);
  assert.equal(job.lastLog, null);
  assert.ok(!JSON.stringify(overview).includes("GEHEIM"), "keine Inhalte aus dem Linkziel");

  await withServer(source, async (base) => {
    const detail = await fetch(`${base}/api/jobs/sf-acme-widget-7`);
    assert.equal(detail.status, 200);
    const detailBody = await detail.text();
    assert.ok(!detailBody.includes("GEHEIM"), "die Detailantwort enthält keine Linkziele");

    const log = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=5`);
    assert.equal(log.status, 404, "für einen Symlink-Ordner gibt es kein Log");
    const logBody = await log.text();
    assert.ok(!logBody.includes("GEHEIM"), "die Logantwort enthält keine Linkziele");
  });
});

// ---------- Details und Log (Ticket #6) ----------

const JOB_LABELS = {
  "sf.repo": REPO,
  "sf.issue": "7",
  "sf.phase": "build",
  "sf.mode": "new",
};

/** Quelle mit genau einem regelmässigen Job im übergebenen Datenverzeichnis. */
function regularSource(
  dataDir: string,
  extra: Partial<DockerSourceOptions> = {},
  labels: Record<string, string> = JOB_LABELS,
): LiveSource {
  return createDockerSource({
    dataDir,
    repos: [REPO],
    maxParallel: 4,
    pollSeconds: 30,
    docker: fakeDocker({
      normal: ["sf-acme-widget-7"],
      inspect: {
        "sf-acme-widget-7": {
          labels,
          running: true,
          startedAt: "2026-11-28T10:00:00Z",
        },
      },
    }),
    ...extra,
  });
}

function toolLine(name: string, index: number, detail = `datei-${index}.ts`): string {
  return line({
    type: "assistant",
    session_id: "s1",
    timestamp: `2026-11-28T10:04:${String(index).padStart(2, "0")}Z`,
    message: {
      content: [{ type: "tool_use", name, input: { file_path: detail } }],
    },
  });
}

test("Collector liefert Job-Details mit denselben Feldern wie die Übersicht", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  writeFileSync(
    join(dir, "status.json"),
    JSON.stringify({ status: "working", step: "implementing", phase: "build", summary: "Baut." }),
  );
  writeFileSync(join(dir, "claude.jsonl"), toolLine("Edit", 1, "live/live.ts"));

  const source = regularSource(dataDir);
  const overview = await source.overview(NOW);
  assert.equal(overview.jobs.length, 1);
  const summary = overview.jobs[0];

  assert.equal(typeof source.job, "function", "die Quelle implementiert job");
  const detail = await source.job?.(summary.id, NOW);
  assert.ok(detail, "bekannte ID liefert Details");
  assert.deepEqual(detail, summary);
  assert.equal(detail.container?.name, "sf-acme-widget-7");
  assert.equal(detail.container?.image, "software-factory-job:latest");
  assert.equal(detail.container?.running, true);
});

test("Collector liefert für unbekannte Job-IDs null", async () => {
  const source = regularSource(tmp());
  assert.equal(await source.job?.("gibt-es-nicht", NOW), null);
});

test("Log liefert claude.jsonl und claude.err getrennt, begrenzt und gekürzt", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  const jsonl = Array.from({ length: 10 }, (_, i) => toolLine(`Tool${i}`, i)).join("");
  writeFileSync(join(dir, "claude.jsonl"), jsonl);
  writeFileSync(join(dir, "claude.err"), "err-1\nerr-2\nerr-3\n");

  await withServer(regularSource(dataDir), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=3`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const data = await res.json();
    assert.equal(data.jobId, "sf-acme-widget-7");
    assert.equal(data.jsonl.lines.length, 3, "höchstens tail Zeilen aus claude.jsonl");
    assert.ok(data.jsonl.lines[2].includes("Tool9"), "die neuesten Zeilen gewinnen");
    assert.equal(data.jsonl.truncated, true);
    assert.match(data.jsonl.note, /letzten 3 Zeilen/);
    assert.equal(data.err.lines.length, 3, "claude.err wird ebenfalls begrenzt");
    assert.equal(data.err.truncated, false);
    assert.equal(data.truncated, true);
    assert.equal(data.lines, undefined, "kein doppeltes Top-Level-lines mehr");
  });
});

test("Log ohne Dateien ist ein leerer Block mit Hinweis, kein Fehler", async () => {
  const dataDir = tmp();
  jobDir(dataDir, REPO, 7); // Ordner vorhanden, aber keine Logdateien

  await withServer(regularSource(dataDir), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=300`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.jsonl.lines, []);
    assert.deepEqual(data.err.lines, []);
    assert.equal(data.jsonl.truncated, false);
    assert.equal(data.err.truncated, false);
    assert.match(data.jsonl.note, /fehlt/);
    assert.match(data.err.note, /fehlt/);
  });
});

test("Log weist ungültige tail-Werte mit 400 und verständlicher Meldung ab", async () => {
  const dataDir = tmp();
  jobDir(dataDir, REPO, 7); // gültige Anfragen brauchen einen echten Job-Ordner
  await withServer(regularSource(dataDir), async (base) => {
    for (const tail of ["abc", "0", "-1", "1.5", "1001", "", "1e3", " 5"]) {
      const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=${encodeURIComponent(tail)}`);
      assert.equal(res.status, 400, `tail=${JSON.stringify(tail)} muss 400 liefern`);
      const data = await res.json();
      assert.match(data.error, /tail/);
      assert.match(data.error, /1 und 1000/);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }

    for (const tail of ["1", "5", "1000"]) {
      const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=${tail}`);
      assert.equal(res.status, 200, `tail=${tail} ist gültig`);
    }

    const withoutTail = await fetch(`${base}/api/jobs/sf-acme-widget-7/log`);
    assert.equal(withoutTail.status, 200, "ohne tail gilt der Standard 300");
  });
});

test("Details und Log weisen Pfad-Manipulation ohne fremde Dateien ab", async () => {
  await withServer(regularSource(tmp()), async (base) => {
    const paths = [
      "/api/jobs/%2e%2e",
      "/api/jobs/%2Fetc%2Fpasswd",
      "/api/jobs/..%2F..%2Fetc%2Fpasswd",
      "/api/jobs/%2e%2e%2fgeheim",
      "/api/jobs/%00",
      "/api/jobs/a%2Fb",
      "/api/jobs/%ZZ",
      "/api/jobs/%2e%2e/log?tail=5",
      "/api/jobs/..%2Fgeheim/log?tail=5",
      "/api/jobs/%00/log?tail=5",
      "/api/jobs/%ZZ/log?tail=5",
    ];
    for (const path of paths) {
      const res = await fetch(`${base}${path}`);
      assert.ok(res.status === 400 || res.status === 404, `${path} => ${res.status}`);
      const body = await res.text();
      assert.ok(!body.includes("root:"), `${path} darf keine fremde Datei lesen`);
      assert.ok(!body.includes("/etc/passwd"), `${path} darf keine Serverpfade nennen`);
    }
  });
});

test("Log ignoriert Container ausserhalb der Allowlist", async () => {
  const dataDir = tmp();
  const outside = jobDir(dataDir, "evil/other", 1);
  writeFileSync(join(outside, "claude.err"), "SECRET-AUSSERHALB\n");

  const source = regularSource(dataDir, {}, {
    "sf.repo": "evil/other",
    "sf.issue": "1",
    "sf.phase": "build",
    "sf.mode": "new",
  });

  await withServer(source, async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=300`);
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.ok(!body.includes("SECRET-AUSSERHALB"));
  });
});

test("Log-Antworten sind redigiert", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  writeFileSync(
    join(dir, "claude.jsonl"),
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: "2026-11-28T10:04:00Z",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "GH_TOKEN=geheim" } }],
      },
    }) + "Authorization: Bearer eyJhbGciOi\n",
  );
  writeFileSync(join(dir, "claude.err"), "sk-ant-oat01-AbC_d-ef\n");

  await withServer(regularSource(dataDir), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=300`);
    assert.equal(res.status, 200);
    const body = await res.text();
    for (const secret of ["geheim", "eyJhbGciOi", "sk-ant-oat01"]) {
      assert.ok(!body.includes(secret), `${secret} darf im Log nicht vorkommen`);
    }
    assert.ok(body.includes("[Zugangsdaten entfernt]"));
    assert.doesNotThrow(() => JSON.parse(body), "redigiertes JSON bleibt gültig");
  });
});

test("Log teilt sich 512 KB gemeinsames Budget und bleibt als Antwort darunter", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  // claude.err nutzt seine 4 KB voll aus, claude.jsonl bekommt den Rest.
  writeFileSync(join(dir, "claude.err"), "e".repeat(4096));
  const entries = Array.from({ length: 1000 }, (_, i) =>
    line({
      type: "assistant",
      session_id: "s1",
      timestamp: `2026-11-28T10:04:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        content: [
          {
            type: "tool_use",
            name: "Read",
            input: { file_path: `datei-${i}-${"x".repeat(480)}.ts` },
          },
        ],
      },
    }),
  );
  writeFileSync(join(dir, "claude.jsonl"), entries.join(""));

  await withServer(regularSource(dataDir), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=1000`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(
      Buffer.byteLength(body, "utf8") <= 512 * 1024,
      "die Antwort bleibt unter 512 KB",
    );

    const data = JSON.parse(body);
    assert.equal(data.lines, undefined, "kein doppeltes Top-Level-lines");
    assert.ok(data.jsonl.lines.length > 0);
    assert.ok(data.err.lines.length > 0);
    assert.ok(
      data.jsonl.lines.join("\n").length + data.err.lines.join("\n").length <= 512 * 1024,
      "claude.err und claude.jsonl teilen das Lesebudget",
    );
  });
});

test("Log begrenzt das Lesen auf 512 KB und weist auf die Kürzung hin", async () => {
  const dataDir = tmp();
  const dir = jobDir(dataDir, REPO, 7);
  const padding = "x".repeat(600 * 1024) + "\n";
  const recent = toolLine("LetztesTool", 59, "neu.ts");
  writeFileSync(join(dir, "claude.jsonl"), padding + recent);
  writeFileSync(join(dir, "claude.err"), "ok\n");

  await withServer(regularSource(dataDir), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=1000`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.jsonl.truncated, true);
    assert.ok(data.jsonl.lines.length <= 1000);
    assert.ok(
      data.jsonl.lines.some((entry: string) => entry.includes("LetztesTool")),
      "die neueste Zeile bleibt erhalten",
    );
    assert.match(data.jsonl.note, /begrenzt/i);
    assert.ok(
      data.jsonl.lines.join("\n").length <= 512 * 1024,
      "höchstens 512 KB aus claude.jsonl",
    );
  });
});

test("Log-Endpunkt akzeptiert nur GET", async () => {
  await withServer(regularSource(tmp()), async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-acme-widget-7/log?tail=5`, { method: "POST" });
    assert.equal(res.status, 405);
  });
});

test("Demo-Quelle liefert Detail und Log eines bekannten Jobs", async () => {
  const source = createDemoSource();
  const demoJob = fixture.jobs[0];

  await withServer(source, async (base) => {
    const detailRes = await fetch(`${base}/api/jobs/${encodeURIComponent(demoJob.id)}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.id, demoJob.id);
    assert.equal(detail.issue, demoJob.issue);
    assert.equal(detail.container?.name, demoJob.container?.name);

    const logRes = await fetch(`${base}/api/jobs/${encodeURIComponent(demoJob.id)}/log?tail=5`);
    assert.equal(logRes.status, 200);
    const logData = await logRes.json();
    assert.equal(logData.jobId, demoJob.id);
    assert.equal(logData.jsonl.lines.length, 5);
    assert.equal(logData.jsonl.truncated, true, "die Fixture hat mehr als 5 Zeilen");
    assert.match(logData.jsonl.note, /letzten 5 Zeilen/);
    assert.ok(logData.err.lines.length > 0, "claude.err der Fixture wird geliefert");

    const unknown = await fetch(`${base}/api/jobs/gibt-es-nicht/log?tail=5`);
    assert.equal(unknown.status, 404);
  }, { demo: true });
});

test("Demo-Fixture enthält eine abgeschnittene Zeile", async () => {
  const source = createDemoSource();

  await withServer(source, async (base) => {
    const res = await fetch(`${base}/api/jobs/sf-heinz-leiser-ai-shop-21/log?tail=300`);
    assert.equal(res.status, 200);
    const data = await res.json();
    const last = data.jsonl.lines[data.jsonl.lines.length - 1];
    assert.match(last, /"comm$/);
    assert.throws(() => JSON.parse(last), "die letzte Zeile ist absichtlich unvollständig");
  }, { demo: true });
});

test("Oberfläche bindet den Log-Drawer relativ und ohne innerHTML ein", async () => {
  await withDemoServer(async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes('id="log-drawer"'), "Log-Drawer vorhanden");
    assert.ok(html.includes('id="log-close"'), "Schliessen-Knopf vorhanden");
    assert.ok(html.includes("showModal"), "der Dialog wird modal geöffnet");
    assert.ok(html.includes("api/jobs/"), "das Log wird relativ geladen");
    assert.ok(html.includes("tail=300"), "der Standard-Tail ist 300");
    assert.ok(!html.includes("innerHTML"), "die Oberfläche nutzt nur textContent");
    assert.ok(html.includes("scrollTop"), "die Scrollposition wird berücksichtigt");
    assert.ok(html.includes("max-width: 480px"), "Vollbild auf schmalen Geräten");
  });
});

// ---------- Slots und «zuletzt fertig» (Ticket #7) ----------

const RECENT_NOW = new Date("2026-11-28T12:00:00Z");
const PR_URL = "https://github.com/acme/widget/pull/9";

function metricLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    t: "2026-11-28T11:30:00.000Z",
    repo: REPO,
    issue: 7,
    phase: "build",
    mode: "new",
    status: "accepted",
    exitCode: 0,
    seconds: 300,
    turns: 3,
    costUsd: 0.1,
    model: "opus",
    pr: PR_URL,
    ...overrides,
  });
}

test("computeSlots zählt belegte und freie Plätze und wird nie negativ", () => {
  assert.deepEqual(computeSlots(4, 0), { usedSlots: 0, freeSlots: 4 });
  assert.deepEqual(computeSlots(4, 2), { usedSlots: 2, freeSlots: 2 });
  assert.deepEqual(computeSlots(4, 4), { usedSlots: 4, freeSlots: 0 });
  assert.deepEqual(computeSlots(4, 7), { usedSlots: 7, freeSlots: 0 });
  assert.deepEqual(computeSlots(0, 0), { usedSlots: 0, freeSlots: 0 });
  assert.deepEqual(computeSlots(-2, -3), { usedSlots: 0, freeSlots: 0 });
});

test("recentJobs nimmt nur Läufe der letzten 60 Minuten, neueste zuerst", () => {
  const lines = [
    metricLine({ t: "2026-11-28T11:00:00.000Z", issue: 1 }), // exakt 60 Minuten alt
    metricLine({ t: "2026-11-28T10:59:59.999Z", issue: 2 }), // eine Millisekunde zu alt
    metricLine({ t: "2026-11-28T11:30:00.000Z", issue: 3 }),
    metricLine({ t: "2026-11-28T11:45:00.000Z", issue: 4 }),
  ];

  const recent = recentJobs(lines, RECENT_NOW);
  assert.deepEqual(recent.map((entry) => entry.issue), [4, 3, 1]);
  assert.deepEqual(recent[0], {
    repo: REPO,
    issue: 4,
    phase: "build",
    mode: "new",
    status: "accepted",
    seconds: 300,
    pr: PR_URL,
    finishedAt: "2026-11-28T11:45:00.000Z",
  });
});

test("recentJobs überspringt kaputte Zeilen und ungültige Einträge", () => {
  const lines = [
    "{kaputt",
    "",
    "null",
    "[]",
    JSON.stringify({ t: "kein-datum", repo: REPO, issue: 5, phase: "build", mode: "new", status: "accepted" }),
    JSON.stringify({ t: "2026-11-28T11:50:00.000Z", repo: REPO, issue: "x", phase: "build", mode: "new", status: "accepted" }),
    JSON.stringify({ t: "2026-11-28T11:50:00.000Z", repo: REPO, issue: 5, phase: "", mode: "new", status: "accepted" }),
    metricLine({ t: "2026-11-28T11:55:00.000Z", issue: 6 }),
  ];

  const recent = recentJobs(lines, RECENT_NOW);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].issue, 6);
});

test("recentJobs übernimmt den PR-Link; alte Einträge ohne pr bleiben gültig", () => {
  const withPr = metricLine({ t: "2026-11-28T11:50:00.000Z", issue: 7 });
  const withoutPr = JSON.stringify({
    t: "2026-11-28T11:40:00.000Z",
    repo: REPO,
    issue: 8,
    phase: "check",
    mode: "rework",
    status: "built",
  });
  const unsafePr = metricLine({
    t: "2026-11-28T11:45:00.000Z",
    issue: 9,
    pr: "javascript:alert(1)",
  });

  const recent = recentJobs([withoutPr, withPr, unsafePr], RECENT_NOW);
  assert.equal(recent.find((entry) => entry.issue === 7)?.pr, PR_URL);
  const old = recent.find((entry) => entry.issue === 8);
  assert.equal(old?.pr, null, "alte Einträge ohne pr-Feld bleiben gültig");
  assert.equal(old?.seconds, null, "fehlende Dauer wird null");
  assert.equal(recent.find((entry) => entry.issue === 9)?.pr, null, "nur http(s)-Links");
});

test("Collector liest «zuletzt fertig» aus metrics.jsonl im Datenverzeichnis", async () => {
  const dataDir = tmp();
  writeFileSync(
    join(dataDir, "metrics.jsonl"),
    [
      metricLine({ t: "2026-11-28T09:00:00.000Z", issue: 1 }), // älter als 60 Minuten
      "{kaputt",
      metricLine({ t: "2026-11-28T10:04:00.000Z", issue: 2 }),
    ].join("\n") + "\n",
  );

  const source = sourceWith({ inspect: {} }, { dataDir });
  const overview = await source.overview(NOW);
  assert.equal(overview.recent.length, 1);
  assert.equal(overview.recent[0].issue, 2);
  assert.equal(overview.recent[0].pr, PR_URL);
});

test("Collector meldet bei mehr laufenden Jobs als Plätzen keine negativen freien Plätze", async () => {
  const normal: string[] = [];
  const inspect: Record<string, InspectFixture> = {};
  for (const issue of [7, 8, 9]) {
    const name = `sf-acme-widget-${issue}`;
    normal.push(name);
    inspect[name] = {
      labels: { "sf.repo": REPO, "sf.issue": String(issue), "sf.phase": "build", "sf.mode": "new" },
      running: true,
      startedAt: "2026-11-28T10:00:00Z",
    };
  }

  const source = createDockerSource({
    dataDir: tmp(),
    repos: [REPO],
    maxParallel: 2,
    pollSeconds: 30,
    docker: fakeDocker({ normal, inspect }),
  });

  const overview = await source.overview(NOW);
  assert.equal(overview.runner.usedSlots, 3);
  assert.equal(overview.runner.freeSlots, 0);
});

test("Fixtures zeigen alle vier Phasen und «zuletzt fertig» der letzten 60 Minuten", async () => {
  const phases = new Set(fixture.jobs.map((job) => job.phase));
  for (const phase of ["check", "build", "accept", "improve"]) {
    assert.ok(phases.has(phase), `Phase ${phase} fehlt in der Fixture`);
  }

  const now = new Date();
  const overview = await createDemoSource().overview(now);
  assert.ok(overview.recent.length >= 1, "die Demo liefert «zuletzt fertig»");
  for (const entry of overview.recent) {
    const ms = Date.parse(entry.finishedAt ?? "");
    assert.ok(Number.isFinite(ms), "jeder Eintrag hat einen Zeitpunkt");
    assert.ok(now.getTime() - ms <= 60 * 60 * 1000, "kein uralter Eintrag");
    assert.ok(now.getTime() - ms >= -60_000, "kein Eintrag aus ferner Zukunft");
  }
  const times = overview.recent.map((entry) => Date.parse(entry.finishedAt ?? ""));
  assert.deepEqual(times, [...times].sort((a, b) => b - a), "neueste zuerst");
  assert.equal(
    overview.runner.usedSlots,
    overview.jobs.filter((job) => job.container?.running === true).length,
    "belegte Plätze passen zu den laufenden Jobs",
  );
});

// ---------- Demo-Zeit läuft mit der Wanduhr (Abnahme-Befunde B-1, B-2) ----------

/** Fester Demo-Start, damit die Zeittests deterministisch bleiben. */
const DEMO_ANCHOR = Date.parse("2026-11-28T15:42:00Z");

function demoSourceAt(demoStartMs = DEMO_ANCHOR) {
  return createDemoSource(fixture, demoStartMs);
}

test("Demo-Laufzeit und Event-Alter wachsen mit der Wanduhr", async () => {
  const source = demoSourceAt();

  const first = (await source.overview(new Date(DEMO_ANCHOR))).jobs.find(
    (job) => job.health === "ok" && job.lastEventAt !== null,
  );
  assert.ok(first, "die Fixture hat einen laufenden Job mit Events");
  const later = (await source.overview(new Date(DEMO_ANCHOR + 6000))).jobs.find(
    (job) => job.id === first.id,
  );
  assert.ok(later, "derselbe Job ist auch sechs Sekunden später da");

  assert.equal(later.elapsedSec, first.elapsedSec + 6, "die Laufzeit zählt weiter");
  assert.equal(
    later.lastEventAgeSec,
    (first.lastEventAgeSec ?? 0) + 6,
    "das Event-Alter wächst",
  );
  assert.equal(
    Date.parse(later.lastEventAt ?? ""),
    Date.parse(first.lastEventAt ?? ""),
    "der Event-Zeitpunkt bleibt fest und rutscht nicht pro Anfrage mit",
  );
  assert.equal(later.activity?.at, first.activity?.at, "auch die Tool-Aktivität bleibt fest");
  assert.equal(
    Date.parse(later.startedAt ?? ""),
    Date.parse(first.startedAt ?? ""),
    "der Startzeitpunkt bleibt fest",
  );
});

test("Demo-Zeitpunkte hängen am Start der Demo, nicht an der Anfrage", async () => {
  const at = new Date(DEMO_ANCHOR + 60_000);
  const overview = await demoSourceAt().overview(at);

  assert.equal(overview.now, at.toISOString(), "«jetzt» ist die echte Anfragezeit");
  const job = overview.jobs[0];
  assert.equal(
    Date.parse(job.startedAt ?? ""),
    at.getTime() - job.elapsedSec * 1000,
    "startedAt bleibt fest, während elapsedSec gegen die Anfragezeit läuft",
  );
  const newest = overview.recent[0];
  assert.ok(newest, "«zuletzt fertig» ist gefüllt");
  assert.equal(
    Date.parse(newest.finishedAt ?? ""),
    Date.parse(fixture.recent[0].finishedAt ?? "") + (DEMO_ANCHOR - Date.parse(fixture.now)),
    "«zuletzt fertig» wird mit demselben festen Start verschoben",
  );
  assert.ok(
    at.getTime() - Date.parse(overview.runner.lastTickAt ?? "") < 60_000,
    "«letzter Tick» bleibt frisch, weil der Runner weiter tickt",
  );
});

test("Demo-Gesundheit folgt dem Event-Alter wie im Collector", async () => {
  const source = demoSourceAt();
  const start = await source.overview(new Date(DEMO_ANCHOR));
  const okJob = start.jobs.find((job) => job.health === "ok");
  const quietJob = start.jobs.find((job) => job.health === "quiet");
  const staleJob = start.jobs.find((job) => job.health === "stale");
  assert.ok(okJob && quietJob && staleJob, "die Demo zeigt ok, quiet und stale");

  const afterThreeMinutes = await source.overview(new Date(DEMO_ANCHOR + 3 * 60_000));
  assert.equal(
    afterThreeMinutes.jobs.find((job) => job.id === okJob.id)?.health,
    "quiet",
    "«ok» wird nach zwei Minuten ruhig",
  );

  const afterElevenMinutes = await source.overview(new Date(DEMO_ANCHOR + 11 * 60_000));
  assert.equal(
    afterElevenMinutes.jobs.find((job) => job.id === quietJob.id)?.health,
    "stale",
    "«quiet» wird nach zehn Minuten veraltet",
  );
  assert.equal(
    afterElevenMinutes.jobs.find((job) => job.id === "sf-improve")?.health,
    "no-events",
    "ohne Events bleibt der Zustand no-events",
  );
});

test("Demo-Daten enthalten einen laufenden Job ohne Events (no-events)", async () => {
  const improve = fixture.jobs.find((job) => job.mode === "improve");
  assert.ok(improve, "die Fixture hat einen Verbesserungslauf");
  assert.equal(improve.lastEventAt, null);
  assert.equal(improve.activity, null);
  assert.equal(improve.lastLog, null);
  assert.equal(improve.lastEventAgeSec, null);
  assert.equal(improve.health, "no-events");

  const overview = await demoSourceAt().overview(new Date(DEMO_ANCHOR));
  const view = overview.jobs.find((job) => job.id === improve.id);
  assert.ok(view, "der Verbesserungslauf ist in der Übersicht");
  assert.equal(view.health, "no-events", "die Übersicht zeigt den Job ohne Events");
  assert.equal(view.lastEventAt, null);
  assert.equal(view.activity, null);
  assert.equal(view.lastLog, null);
  assert.equal(view.status, null, "wie im Collector: kein Status ohne Job-Ordner");
  assert.equal(view.step, null, "wie im Collector: kein Schritt ohne Job-Ordner");
  for (const health of ["ok", "quiet", "stale", "no-events"]) {
    assert.ok(
      overview.jobs.some((job) => job.health === health),
      `die Demo zeigt den Zustand ${health}`,
    );
  }
});

test("Oberfläche enthält Phasenfilter und die Kopfzeilen-Felder", async () => {
  await withDemoServer(async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const label of ["Alle", "Prüfung", "Entwicklung", "Abnahme", "Verbesserung"]) {
      assert.ok(html.includes(label), `Filter ${label} fehlt`);
    }
    assert.ok(html.includes("aria-pressed"), "der Filterzustand ist sichtbar");
    for (const field of ["laufend", "belegt", "frei", "Plätze", "Letzter Tick"]) {
      assert.ok(html.includes(field), `Kopfzeilen-Feld ${field} fehlt`);
    }
    assert.ok(
      html.includes("grid-template-columns: 1fr"),
      "Karten sind bei 375 px einspaltig",
    );
    assert.ok(html.includes("flex-wrap: wrap"), "die Filter umbrechen");
  });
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
