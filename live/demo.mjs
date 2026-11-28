#!/usr/bin/env node
// Demo-Einstieg für den Live-Leitstand.
// Läuft ohne Docker und ohne echte Job-Ordner; dient Vorschau und Abnahme.
// Die echte Ansicht wird später aus dem Runner heraus gestartet und nutzt dieselbe UI.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

const overview = JSON.parse(readFileSync(join(here, "fixtures", "overview.json"), "utf8"));
const html = readFileSync(join(here, "ui", "index.html"), "utf8");

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/overview") {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(overview));
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(html);
    return;
  }

  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Nicht gefunden");
});

server.listen(port, host, () => {
  console.log(`[live-demo] http://${host}:${port}`);
});
