// Live-Leitstand: HTTP-Server und Anzeige-Daten.
// Ausschliesslich node:-Importe, damit das Modul unter Bun und Node läuft.
// Die Oberfläche liegt unter live/ui/ und nutzt relative URLs.

import { readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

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

/** Antwort des Log-Endpunkts (wird in einem späteren Ticket ausgeliefert). */
export type LogResponse = {
  jobId: string;
  lines: string[];
  truncated: boolean;
  note?: string;
  jsonl?: LogChunk;
  err?: LogChunk;
};

/**
 * Datenquelle des Leitstands. `job` und `log` kommen mit einem späteren Ticket;
 * die Methoden sind deshalb optional.
 */
export type LiveSource = {
  overview(now: Date): Promise<Overview> | Overview;
  job?(id: string, now: Date): Promise<JobView | null> | JobView | null;
  log?(id: string, tail: number): Promise<LogResponse | null> | LogResponse | null;
};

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
  sendText(res, status, JSON.stringify(body), "application/json; charset=utf-8");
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

      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
      if (jobMatch) {
        let id: string;
        try {
          id = decodeURIComponent(jobMatch[1]);
        } catch {
          sendJson(res, 404, { error: "Job nicht gefunden" });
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
