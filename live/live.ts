// Live-Leitstand: HTTP-Server und Anzeige-Daten.
// Ausschliesslich node:-Importe, damit das Modul unter Bun und Node läuft.
// Die Oberfläche liegt unter live/ui/ und nutzt relative URLs.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./redact.ts";

export { redact };

/** Konfiguration des Live-Servers; wird auch vom Runner genutzt. */
export type LiveConfig = {
  enabled: boolean;
  port: number;
  allowStop: boolean;
  password?: string;
  publicUrl?: string;
  staleAfterSeconds: number;
  quietAfterSeconds: number;
};

/** Sichere Standardwerte: der Live-Server ist aus und nur lokal erreichbar. */
export const LIVE_DEFAULTS = {
  enabled: false,
  port: 7350,
  allowStop: false,
  staleAfterSeconds: 600,
  quietAfterSeconds: 120,
} as const;

export type Health = "ok" | "quiet" | "stale" | "no-events" | "exited";

export type Activity = { tool: string; detail?: string; at: string };

export type JobContainer = {
  name: string;
  image?: string;
  running?: boolean;
  exitCode?: number | null;
};

export type JobView = {
  id: string;
  repo: string;
  issue: number;
  issueUrl: string;
  phase: "check" | "build" | "accept" | "improve" | string;
  mode: string;
  status: string | null;
  step: string | null;
  startedAt: string;
  elapsedSec: number;
  activity: Activity | null;
  lastLog: string | null;
  lastEventAt: string | null;
  health: Health;
  lastEventAgeSec?: number | null;
  pr: string | null;
  summary: string | null;
  container?: JobContainer;
};

export type RunnerInfo = {
  lastTickAt: string | null;
  pollSeconds: number;
  maxParallel: number;
  usedSlots: number;
  freeSlots: number;
};

export type RecentJob = {
  repo: string;
  issue: number;
  phase: string;
  mode: string;
  status: string;
  seconds: number | null;
  pr: string | null;
  finishedAt: string | null;
};

export type Overview = {
  now: string;
  demo?: boolean;
  runner: RunnerInfo;
  jobs: JobView[];
  recent: RecentJob[];
};

/** Ein abgeschnittener Log-Block, z. B. für claude.jsonl oder claude.err. */
export type LogChunk = { lines: string[]; truncated: boolean; note?: string };

/** Antwort des Log-Endpunkts: je ein Block für claude.jsonl und claude.err. */
export type LogResponse = {
  jobId: string;
  truncated: boolean;
  note?: string;
  jsonl?: LogChunk;
  err?: LogChunk;
};

/**
 * Datenquelle des Leitstands. `job` und `log` liefern Details und den Log-Tail;
 * Quellen ohne diese Endpunkte lassen die Methoden weg.
 */
export type LiveSource = {
  overview(now: Date): Promise<Overview> | Overview;
  job?(id: string, now: Date): Promise<JobView | null> | JobView | null;
  log?(id: string, tail: number): Promise<LogResponse | null> | LogResponse | null;
};

// ---------- Sicherer Dateizugriff ----------
// Dateien im Job-Ordner kommen aus dem Container. Gelesen werden nur normale
// Dateien (keine Symlinks, Pipes oder Geräte) und höchstens die letzten Bytes.

export type SafeRead = {
  text: string;
  mtimeMs: number;
  /** Ab welchem Byte des Gesamtinhalts gelesen wurde; > 0 heisst gekürzt. */
  start: number;
  /** Gesamtgrösse der Datei in Bytes. */
  size: number;
};

/** Liest eine normale Datei und liefert ihren Inhalt und ihre mtime. */
export function readLiveFileInfo(path: string, maxBytes = 1_000_000): SafeRead | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, Math.max(0, Math.floor(maxBytes)));
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return {
      text: buf.subarray(0, off).toString("utf8"),
      mtimeMs: st.mtimeMs,
      start,
      size: st.size,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Wie readLiveFileInfo, aber nur der Text; `null` bei Links, Pipes und Fehlern. */
export function readLiveFile(path: string, maxBytes = 1_000_000): string | null {
  return readLiveFileInfo(path, maxBytes)?.text ?? null;
}

// ---------- Redaction ----------
// Alles, was in API-Antworten oder in die Oberfläche geht, läuft durch `redact`
// aus live/redact.ts; der Runner nutzt dieselbe Funktion.

/** Redigiert jedes String-Feld einer JSON-fähigen Struktur, ohne sie zu verändern. */
function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactDeep(entry);
    return out as T;
  }
  return value;
}

// ---------- Parser für claude.jsonl ----------
// Stream-JSON von `claude -p`: eine JSON-Zeile pro Event. Es werden nur
// vollständige Zeilen gelesen; eine abgeschnittene letzte Zeile fällt weg.

export type ClaudeLogSummary = {
  activity: Activity | null;
  lastEventAt: string | null;
  lastLog: string | null;
};

const MAX_DETAIL = 120;

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function detailOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["file_path", "command", "path", "pattern", "query", "url", "description"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return collapse(value).slice(0, MAX_DETAIL);
    }
  }
  return undefined;
}

function lastToolUse(event: Record<string, unknown>): { name: string; detail?: string } | null {
  const message = event.message;
  if (!message || typeof message !== "object") return null;
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return null;
  let found: { name: string; detail?: string } | null = null;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const use = block as Record<string, unknown>;
    if (use.type !== "tool_use") continue;
    const name = typeof use.name === "string" ? use.name : "Tool";
    const detail = detailOf(use.input);
    found = detail ? { name, detail } : { name };
  }
  return found;
}

/**
 * Liest das Event-Log eines oder mehrerer `claude -p`-Läufe.
 * Ein neues Event nach einem `result` oder eine neue `session_id` beginnt
 * einen neuen Lauf; die Aktivität gilt für den aktuellen Lauf.
 */
export function parseClaudeJsonl(text: string, fallbackAt: string | null = null): ClaudeLogSummary {
  let activity: Activity | null = null;
  let lastTimestamp: string | null = null;
  let sawResult = false;
  let currentSession: string | null = null;
  let sawCompleteEvent = false;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;

    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      event = parsed as Record<string, unknown>;
    } catch {
      continue; // abgeschnittene oder beschädigte Zeile
    }

    sawCompleteEvent = true;
    const type = typeof event.type === "string" ? event.type : "";
    const session = typeof event.session_id === "string" ? event.session_id : null;
    const timestamp = typeof event.timestamp === "string" ? event.timestamp : null;

    if (session && currentSession !== null && session !== currentSession) {
      activity = null;
      sawResult = false;
    }
    if (type !== "result" && sawResult) {
      activity = null;
      sawResult = false;
    }
    if (session) currentSession = session;
    if (type === "result") sawResult = true;
    if (timestamp) lastTimestamp = timestamp;

    if (type === "assistant") {
      const use = lastToolUse(event);
      if (use) {
        activity = {
          tool: redact(use.name),
          ...(use.detail ? { detail: redact(use.detail) } : {}),
          at: timestamp ?? fallbackAt ?? lastTimestamp ?? new Date(0).toISOString(),
        };
      }
    }
  }

  const lastEventAt = lastTimestamp ?? (sawCompleteEvent ? fallbackAt : null);
  const lastLog = activity
    ? redact(`${activity.tool}${activity.detail ? ` ${activity.detail}` : ""}`)
    : null;
  return { activity, lastEventAt, lastLog };
}

// ---------- Collector: echte Jobs aus Docker und Job-Ordnern ----------

export type DockerSourceOptions = {
  /** Wurzel der Job-Ordner und Metriken. */
  dataDir: string;
  /** Allowlist der Repos; nur diese Job-Ordner werden gelesen. */
  repos: string[];
  /** Repo des Verbesserungslaufs (`sf.improve=1`). */
  factoryRepo?: string;
  maxParallel: number;
  pollSeconds: number;
  /** Injizierbare Docker-Abfrage, damit Tests ohne Docker laufen. */
  docker: (args: string[]) => Promise<string>;
  /**
   * Zeitpunkt des letzten abgeschlossenen Runner-Ticks. Der Runner reicht hier
   * seine Laufzeit-Information nach; ohne Funktion bleibt das Feld `null`.
   */
  lastTickAt?: () => string | null;
  staleAfterSeconds?: number;
  quietAfterSeconds?: number;
};

type DockerInspect = {
  Name?: string;
  Config?: { Labels?: Record<string, string>; Image?: string };
  State?: { Running?: boolean; StartedAt?: string; ExitCode?: number };
};

type JobStatusFile = {
  status?: unknown;
  step?: unknown;
  phase?: unknown;
  summary?: unknown;
  question?: unknown;
  pr?: unknown;
  unresolved?: unknown;
};

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_JSONL_BYTES = 512 * 1024;
const MAX_ERR_BYTES = 4096;
const MAX_LAST_LOG = 200;
/** Gemeinsames Lesebudget pro Log-Anfrage; claude.err und claude.jsonl teilen es. */
const MAX_LOG_BYTES = 512 * 1024;
/** Reserve für die JSON-Hülle, damit die Antwort selbst unter 512 KB bleibt. */
const MAX_LOG_JSON_OVERHEAD = 32 * 1024;
const MAX_LOG_READ_BYTES = MAX_LOG_BYTES - MAX_LOG_JSON_OVERHEAD;
const MAX_METRICS_BYTES = 512 * 1024;
const RECENT_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_TAIL = 300;
const MAX_TAIL = 1000;
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Job-IDs sind Container-Namen; keine Pfade, keine Punkt-Punkt-Segmente. */
function validJobId(id: string): boolean {
  return SAFE_JOB_ID.test(id) && !id.includes("..");
}

function validRepo(repo: string): boolean {
  if (!REPO_PATTERN.test(repo)) return false;
  return repo.split("/").every((part) => part !== "." && part !== "..");
}

/**
 * Löst den Job-Ordner ausschliesslich aus Repo und Issue auf. Nur ein echtes
 * Verzeichnis ist ein Ziel; ein Symlink oder eine fehlende Datei ergibt `null`.
 * `O_NOFOLLOW` auf den Dateien schützt nicht gegen einen verlinkten Ordner.
 */
export function jobDirFor(dataDir: string, repo: string, issue: number): string | null {
  if (!validRepo(repo) || !Number.isInteger(issue) || issue <= 0) return null;
  const dir = join(dataDir, "jobs", `${repo.replace("/", "__")}__${issue}`);
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    return dir;
  } catch {
    return null;
  }
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function validIso(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

function ageSeconds(at: string | null, nowMs: number): number | null {
  if (!at) return null;
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.round((nowMs - ms) / 1000));
}

/** Belegte und freie Plätze; der freie Anteil wird nie negativ. */
export function computeSlots(
  maxParallel: number,
  runningCount: number,
): { usedSlots: number; freeSlots: number } {
  const total = Number.isFinite(maxParallel) ? Math.max(0, Math.floor(maxParallel)) : 0;
  const used = Number.isFinite(runningCount) ? Math.max(0, Math.floor(runningCount)) : 0;
  return { usedSlots: used, freeSlots: Math.max(0, total - used) };
}

function metricString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function metricSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

/** Nur absolute http(s)-Links werden als PR-Link übernommen. */
function metricPr(value: unknown): string | null {
  const text = metricString(value);
  return text && /^https?:\/\//i.test(text) ? text : null;
}

/**
 * Wählt aus den Zeilen von `metrics.jsonl` die abgeschlossenen Läufe der letzten
 * 60 Minuten, neueste zuerst. Einträge ausserhalb des Fensters und beschädigte
 * Zeilen fallen weg; Einträge ohne `pr` stammen aus älteren Runner-Versionen und
 * bleiben gültig.
 *
 * Der Rand ist inklusiv: genau 60 Minuten alte Einträge zählen noch.
 */
export function recentJobs(lines: readonly string[], now: Date | number): RecentJob[] {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const cutoff = nowMs - RECENT_WINDOW_MS;
  const selected: { ms: number; job: RecentJob }[] = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // abgeschnittene oder beschädigte Zeile
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

    const record = parsed as Record<string, unknown>;
    const finishedAt = validIso(record.t);
    const repo = metricString(record.repo);
    const issue =
      typeof record.issue === "number" && Number.isInteger(record.issue) && record.issue >= 0
        ? record.issue
        : null;
    const phase = metricString(record.phase);
    const mode = metricString(record.mode);
    const status = metricString(record.status);
    if (!finishedAt || !repo || issue === null || !phase || !mode || !status) continue;

    const ms = Date.parse(finishedAt);
    if (ms < cutoff || ms > nowMs) continue;

    selected.push({
      ms,
      job: {
        repo,
        issue,
        phase,
        mode,
        status,
        seconds: metricSeconds(record.seconds),
        pr: metricPr(record.pr),
        finishedAt,
      },
    });
  }

  selected.sort((a, b) => b.ms - a.ms);
  return selected.map((entry) => entry.job);
}

/** Eingabe der reinen Gesundheitsableitung; Schwellen sind optional. */
export type HealthInput = {
  running: boolean;
  lastEventAt: string | null;
  quietAfterSeconds?: number;
  staleAfterSeconds?: number;
  now: Date | number;
};

/**
 * Leitet den Gesundheitszustand eines Jobs allein aus Laufzeit, letztem Event
 * und Schwellen ab. Reine Funktion ohne Seiteneffekte.
 *
 * `!running` → `exited`; kein gültiges Event → `no-events`;
 * Alter < quiet → `ok`; Alter ≤ stale → `quiet`; erst darüber → `stale`.
 */
export function healthOf(input: HealthInput): Health {
  if (!input.running) return "exited";

  const nowMs = typeof input.now === "number" ? input.now : input.now.getTime();
  const eventMs =
    input.lastEventAt === null ? Number.NaN : Date.parse(input.lastEventAt);
  if (Number.isNaN(eventMs)) return "no-events";

  const ageMs = Math.max(0, nowMs - eventMs);
  const quiet = input.quietAfterSeconds ?? LIVE_DEFAULTS.quietAfterSeconds;
  const stale = input.staleAfterSeconds ?? LIVE_DEFAULTS.staleAfterSeconds;
  if (ageMs < quiet * 1000) return "ok";
  if (ageMs <= stale * 1000) return "quiet";
  return "stale";
}

async function dockerNames(
  docker: (args: string[]) => Promise<string>,
  filter: string,
): Promise<string[]> {
  try {
    const out = await docker(["ps", "-a", "--filter", filter, "--format", "{{.Names}}"]);
    return out.split("\n").map((name) => name.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function dockerInspect(
  docker: (args: string[]) => Promise<string>,
  name: string,
): Promise<DockerInspect | null> {
  try {
    const parsed: unknown = JSON.parse(await docker(["inspect", name]));
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const first = parsed[0];
    return first && typeof first === "object" ? (first as DockerInspect) : null;
  } catch {
    return null;
  }
}

function readStatusFile(dir: string): JobStatusFile {
  const raw = readLiveFile(join(dir, "status.json"), 200_000);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JobStatusFile)
      : {};
  } catch {
    return {};
  }
}

function lastLine(text: string | null): string | null {
  if (!text) return null;
  const lines = text.split("\n").map((entry) => entry.trim()).filter(Boolean);
  const last = lines.length > 0 ? lines[lines.length - 1] : "";
  return last ? redact(collapse(last).slice(0, MAX_LAST_LOG)) : null;
}

/** Zerlegt einen Logtext in Zeilen, ohne die leere Zeile nach dem letzten Umbruch. */
function splitLogLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Baut einen Log-Block aus dem gelesenen Dateiende. Eine wegen des Leselimits
 * mitten in der Datei beginnende erste Zeile wird verworfen; die letzten `tail`
 * Zeilen bleiben erhalten. Jede Zeile läuft durch die Redaction.
 */
function logChunk(
  read: SafeRead | null,
  tail: number,
  missingName: string,
  budgetBytes: number,
): LogChunk {
  if (!read) {
    return { lines: [], truncated: false, note: `${missingName} fehlt.` };
  }

  let lines = splitLogLines(read.text);
  const windowTruncated = read.start > 0 && lines.length > 0;
  if (windowTruncated) lines = lines.slice(1);

  const lineTruncated = lines.length > tail;
  const kept = lineTruncated ? lines.slice(lines.length - tail) : lines;
  const redacted = kept.map((entry) => redact(entry));

  const notes: string[] = [];
  if (windowTruncated) {
    notes.push(
      `Datei auf ${Math.round(budgetBytes / 1024)} KB begrenzt; Anfang abgeschnitten.`,
    );
  }
  if (lineTruncated) notes.push(`Nur die letzten ${redacted.length} Zeilen.`);

  return {
    lines: redacted,
    truncated: windowTruncated || lineTruncated,
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}

/** Baut die Antwort des Log-Endpunkts aus den gelesenen Rohdaten. */
export function buildLogResponse(
  jobId: string,
  jsonlRead: SafeRead | null,
  errRead: SafeRead | null,
  tail: number,
): LogResponse {
  const jsonl = logChunk(jsonlRead, tail, "claude.jsonl", MAX_LOG_READ_BYTES);
  const err = logChunk(errRead, tail, "claude.err", MAX_ERR_BYTES);
  const truncated = jsonl.truncated || err.truncated;
  return {
    jobId,
    truncated,
    ...(truncated ? { note: "Ein Teil des Logs wurde gekürzt." } : {}),
    jsonl,
    err,
  };
}

function emptyLogResponse(jobId: string, note: string): LogResponse {
  return {
    jobId,
    truncated: false,
    jsonl: { lines: [], truncated: false, note },
    err: { lines: [], truncated: false, note },
  };
}

/**
 * Liest claude.err und claude.jsonl eines Job-Ordners mit einem gemeinsamen
 * Lesebudget. claude.err bekommt höchstens 4 KB, claude.jsonl den Rest.
 */
function readJobLog(jobId: string, dir: string, tail: number): LogResponse {
  const err = readLiveFileInfo(join(dir, "claude.err"), MAX_ERR_BYTES);
  const errBytes = err ? err.size - err.start : 0;
  const jsonlBudget = Math.max(0, MAX_LOG_READ_BYTES - errBytes);
  const jsonl = readLiveFileInfo(join(dir, "claude.jsonl"), jsonlBudget);
  return buildLogResponse(jobId, jsonl, err, tail);
}

type LogTarget = { kind: "regular"; dir: string } | { kind: "improve" };

/**
 * Löst eine Job-ID ausschliesslich über Container-Labels und die Repo-Allowlist
 * auf. Die URL liefert nie einen Pfad; ohne gültige Labels gibt es kein Ziel.
 */
async function resolveLogTarget(
  id: string,
  opts: DockerSourceOptions,
): Promise<LogTarget | null> {
  if (!validJobId(id)) return null;

  const info = await dockerInspect(opts.docker, id);
  if (!info) return null;

  const labels = info.Config?.Labels ?? {};
  if (labels["sf.improve"] === "1") return { kind: "improve" };

  const repo = optionalString(labels["sf.repo"]) ?? "";
  if (!validRepo(repo) || !opts.repos.includes(repo)) return null;

  const issue = Number(labels["sf.issue"]);
  if (!Number.isInteger(issue) || issue <= 0) return null;

  const dir = jobDirFor(opts.dataDir, repo, issue);
  if (!dir) return null;
  return { kind: "regular", dir };
}

function containerInfo(
  name: string,
  info: DockerInspect,
): { name: string; image?: string; running: boolean; exitCode: number | null } {
  return {
    name,
    ...(info.Config?.Image ? { image: info.Config.Image } : {}),
    running: info.State?.Running === true,
    exitCode: typeof info.State?.ExitCode === "number" ? info.State.ExitCode : null,
  };
}

function regularJob(
  name: string,
  info: DockerInspect,
  nowMs: number,
  opts: DockerSourceOptions,
): JobView | null {
  const labels = info.Config?.Labels ?? {};
  const repo = optionalString(labels["sf.repo"]) ?? "";
  if (!validRepo(repo) || !opts.repos.includes(repo)) return null;

  const issue = Number(labels["sf.issue"]);
  if (!Number.isInteger(issue) || issue <= 0) return null;

  const running = info.State?.Running === true;
  // Fehlt der Ordner oder ist er ein Symlink, bleibt der Job sichtbar, aber ohne
  // Inhalte aus dem Ordner (Status, Aktivität, Log).
  const dir = jobDirFor(opts.dataDir, repo, issue);
  const status = dir ? readStatusFile(dir) : {};
  const jsonl = dir ? readLiveFileInfo(join(dir, "claude.jsonl"), MAX_JSONL_BYTES) : null;
  const parsed = parseClaudeJsonl(
    jsonl?.text ?? "",
    jsonl ? new Date(jsonl.mtimeMs).toISOString() : null,
  );
  const errTail = dir ? lastLine(readLiveFile(join(dir, "claude.err"), MAX_ERR_BYTES)) : null;

  const startedAt =
    validIso(info.State?.StartedAt) ?? new Date(nowMs).toISOString();
  const startedMs = Date.parse(startedAt);
  const elapsedSec = Number.isNaN(startedMs)
    ? 0
    : Math.max(0, Math.round((nowMs - startedMs) / 1000));

  const phase = optionalString(status.phase) ?? optionalString(labels["sf.phase"]) ?? "build";
  const mode = optionalString(labels["sf.mode"]) ?? "new";
  const summary = optionalString(status.summary) ?? optionalString(status.question);
  const statusText = optionalString(status.status);
  const stepText = optionalString(status.step);
  const pr = optionalString(status.pr);
  const lastEventAt = parsed.lastEventAt;

  return {
    id: name,
    repo,
    issue,
    issueUrl: `https://github.com/${repo}/issues/${issue}`,
    phase: redact(phase),
    mode: redact(mode),
    status: statusText ? redact(statusText) : null,
    step: stepText ? redact(stepText) : null,
    startedAt,
    elapsedSec,
    activity: parsed.activity,
    lastLog: parsed.lastLog ?? errTail,
    lastEventAt,
    health: healthOf({
      running,
      lastEventAt,
      quietAfterSeconds: opts.quietAfterSeconds,
      staleAfterSeconds: opts.staleAfterSeconds,
      now: nowMs,
    }),
    lastEventAgeSec: ageSeconds(lastEventAt, nowMs),
    pr: pr ? redact(pr) : null,
    summary: summary ? redact(summary) : null,
    container: containerInfo(name, info),
  };
}

function improveJob(
  name: string,
  info: DockerInspect,
  nowMs: number,
  opts: DockerSourceOptions,
): JobView {
  const running = info.State?.Running === true;
  const startedAt = validIso(info.State?.StartedAt) ?? new Date(nowMs).toISOString();
  const startedMs = Date.parse(startedAt);
  const elapsedSec = Number.isNaN(startedMs)
    ? 0
    : Math.max(0, Math.round((nowMs - startedMs) / 1000));

  return {
    id: "sf-improve",
    repo: opts.factoryRepo ?? "",
    issue: 0,
    issueUrl: "",
    phase: "improve",
    mode: "improve",
    status: null,
    step: null,
    startedAt,
    elapsedSec,
    activity: null,
    lastLog: null,
    lastEventAt: null,
    health: healthOf({
      running,
      lastEventAt: null,
      quietAfterSeconds: opts.quietAfterSeconds,
      staleAfterSeconds: opts.staleAfterSeconds,
      now: nowMs,
    }),
    lastEventAgeSec: null,
    pr: null,
    summary: null,
    container: containerInfo(name, info),
  };
}

/**
 * Erzeugt eine `LiveSource`, die echte Container und Job-Ordner liest.
 * Die Docker-Abfrage ist injiziert; ohne Docker (Tests) liefert sie leere Listen.
 */
export function createDockerSource(opts: DockerSourceOptions): LiveSource {
  async function overview(now: Date): Promise<Overview> {
    const nowMs = now.getTime();
    const jobs: JobView[] = [];

    for (const name of await dockerNames(opts.docker, "label=software-factory=1")) {
      const info = await dockerInspect(opts.docker, name);
      if (!info) continue;
      const job = regularJob(name, info, nowMs, opts);
      if (job) jobs.push(job);
    }

    for (const name of await dockerNames(opts.docker, "label=sf.improve=1")) {
      const info = await dockerInspect(opts.docker, name);
      if (!info) continue;
      jobs.push(improveJob(name, info, nowMs, opts));
    }

    const usedSlots = jobs.filter((job) => job.container?.running === true).length;
    const slots = computeSlots(opts.maxParallel, usedSlots);
    const metrics = readLiveFile(join(opts.dataDir, "metrics.jsonl"), MAX_METRICS_BYTES);
    return {
      now: now.toISOString(),
      runner: {
        lastTickAt: opts.lastTickAt?.() ?? null,
        pollSeconds: opts.pollSeconds,
        maxParallel: opts.maxParallel,
        usedSlots: slots.usedSlots,
        freeSlots: slots.freeSlots,
      },
      jobs,
      recent: metrics ? recentJobs(metrics.split("\n"), now) : [],
    };
  }

  return {
    overview,
    async job(id: string, now: Date): Promise<JobView | null> {
      if (!validJobId(id)) return null;
      // Dieselbe Sicht wie die Übersicht: nur Jobs aus der Allowlist.
      const data = await overview(now);
      return data.jobs.find((entry) => entry.id === id) ?? null;
    },
    async log(id: string, tail: number): Promise<LogResponse | null> {
      if (!validJobId(id)) return null;
      const target = await resolveLogTarget(id, opts);
      if (!target) return null;
      if (target.kind === "improve") {
        return emptyLogResponse(id, "Der Verbesserungslauf hat keinen Job-Ordner.");
      }
      return readJobLog(id, target.dir, tail);
    },
  };
}

const UI_INDEX = fileURLToPath(new URL("./ui/index.html", import.meta.url));

function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res, status, JSON.stringify(redactDeep(body)), "application/json; charset=utf-8");
}

type Tail = { ok: true; value: number } | { ok: false; error: string };

/** Standard 300; nur ganze Zahlen von 1 bis 1000 sind erlaubt. */
function parseTail(raw: string | null): Tail {
  if (raw === null) return { ok: true, value: DEFAULT_TAIL };
  const error = "Ungültiger tail-Wert: erwartet eine ganze Zahl zwischen 1 und 1000.";
  if (!/^[0-9]+$/.test(raw)) return { ok: false, error };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TAIL) {
    return { ok: false, error };
  }
  return { ok: true, value };
}

/**
 * Erzeugt den HTTP-Server. Alle Antworten sind nicht cachebar; Fehler enthalten
 * keine Pfade, Stacktraces oder Secrets.
 */
export function createLiveServer(opts: {
  source: LiveSource;
  demo?: boolean;
  now?: () => Date;
}): Server {
  const clock = opts.now ?? (() => new Date());

  return createServer(async (req, res) => {
    try {
      if ((req.method ?? "GET") !== "GET") {
        sendText(res, 405, "Methode nicht erlaubt");
        return;
      }

      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/" || url.pathname === "/index.html") {
        try {
          sendText(res, 200, readFileSync(UI_INDEX, "utf8"), "text/html; charset=utf-8");
        } catch {
          sendText(res, 500, "Oberfläche nicht verfügbar");
        }
        return;
      }

      if (url.pathname === "/api/overview") {
        const now = clock();
        const overview = await opts.source.overview(now);
        const payload: Overview = { ...overview, now: now.toISOString() };
        if (opts.demo) payload.demo = true;
        sendJson(res, 200, payload);
        return;
      }

      const logMatch = /^\/api\/jobs\/([^/]+)\/log$/.exec(url.pathname);
      if (logMatch) {
        let id: string;
        try {
          id = decodeURIComponent(logMatch[1]);
        } catch {
          sendJson(res, 400, { error: "Ungültige Job-ID" });
          return;
        }
        const tail = parseTail(url.searchParams.get("tail"));
        if (!tail.ok) {
          sendJson(res, 400, { error: tail.error });
          return;
        }
        if (!validJobId(id)) {
          sendJson(res, 400, { error: "Ungültige Job-ID" });
          return;
        }
        const log = opts.source.log ? await opts.source.log(id, tail.value) : null;
        if (!log) {
          sendJson(res, 404, { error: "Job nicht gefunden" });
          return;
        }
        sendJson(res, 200, log);
        return;
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
      if (jobMatch) {
        let id: string;
        try {
          id = decodeURIComponent(jobMatch[1]);
        } catch {
          sendJson(res, 400, { error: "Ungültige Job-ID" });
          return;
        }
        if (!validJobId(id)) {
          sendJson(res, 400, { error: "Ungültige Job-ID" });
          return;
        }
        const job = opts.source.job ? await opts.source.job(id, clock()) : null;
        if (!job) {
          sendJson(res, 404, { error: "Job nicht gefunden" });
          return;
        }
        sendJson(res, 200, job);
        return;
      }

      sendText(res, 404, "Nicht gefunden");
    } catch {
      if (!res.headersSent) {
        sendText(res, 500, "Interner Fehler");
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

/** Startet den Server und löst auf, sobald er hört; Startfehler werden abgelehnt. */
export function startLiveServer(opts: {
  host: string;
  port: number;
  source: LiveSource;
  demo?: boolean;
}): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    const server = createLiveServer({ source: opts.source, demo: opts.demo });
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(opts.port, opts.host);
  });
}
