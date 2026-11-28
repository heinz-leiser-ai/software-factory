# Stack

- **Sprache / Laufzeit:** TypeScript; der Runner läuft mit Bun, Tests und Demo mit Node 24.
- **Oberfläche:** statisches HTML/CSS/JS, kein Framework, kein Build-Schritt.
- **Datenhaltung:** Dateien unter `/var/lib/software-factory` und die Docker-API; keine Datenbank.
- **Login:** Basic Auth über Caddy für die Live-Route; im Demo-Modus keins.
- **Tests:** `node --test` (Runner und Live-Modul).
- **Paketmanager:** keiner. Der Runner nutzt Bun, die Tests und die Demo Node.
- **Hosting:** Hostinger VPS, systemd, Caddy, Docker.
- **Stack-Packs:** keins; die Konventionen stehen in diesem Dokument.

## Konventionen

- Neue Logik bekommt einen Test in derselben PR.
- Das Live-Modul nutzt ausschliesslich `node:`-Module (`node:http`, `node:fs`, `node:path`), damit es unter Bun und Node läuft.
- Keine beliebigen Dateipfade aus der URL; Job-Ordner werden über Container-Labels aufgelöst.
- Keine Secrets in Antworten oder Logs; die Redaction des Runners gilt auch für die Live-Ansicht.
- Oberflächentexte auf Deutsch (Schweizer Schreibung, «ss» statt «ß»).
- Kein `any`; Typen explizit, wo sie die Lesbarkeit erhöhen.
- Die Live-Route wird aus `caddyConfig` erzeugt, nicht von Hand in die Caddyfile geschrieben.
- Standardwerte sind sicher: `live.enabled` und `live.allowStop` sind aus.

## Befehle

- Tests: `node --test runner/main.test.ts live/live.test.ts`
- Demo: `node live/demo.mjs` (Port über `PORT`, Standard 3000)
- Auf dem Server: `factory-rollout` (pull, Image bauen, Dienst neu starten)
