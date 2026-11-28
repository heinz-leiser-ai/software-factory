# Live-Leitstand für die Software Factory

**Status:** Konzept, noch kein Code  
**Ziel:** In Echtzeit sehen, was die Factory-Agenten auf dem VPS gerade tun, und bei Bedarf eingreifen.  
**Nicht das Ziel:** agents-deck nachbauen oder das GitHub-Board ersetzen.  
**Entscheidungen (28.11.2026):** Self-Hosting im Factory-Fork; Zugang über `https://factory.leiser.ai/live` mit Basic Auth; MVP nur lesend (kein Stop); eine Maschine; responsive Webseite. Die Spec ist das GitHub-Issue, nicht dieses Dokument.

---

## 1. Kurzfassung

Die Factory ist bereits ein guter Kandidat für eine Live-Ansicht: Der Runner kennt jeden Container, jeder Job schreibt seinen Status und sein Claude-Event-Log auf den Host. Was fehlt, ist eine kleine Oberfläche, die diese Daten zusammenführt.

**Empfehlung:** Ein schlanker, read-only «Live-Leitstand» als Teil des Runners, erreichbar über `127.0.0.1` oder Caddy mit Basic Auth. Eine Karte pro laufendem Job, dazu Phase, Schritt, Laufzeit, letzter Tool-Aufruf, Log-Ende und ein optionaler Stop-Knopf. Das GitHub-Board bleibt der Kanban- und Steuerkanal für Freigaben, Rückfragen und Retries.

**Aufwand:** etwa 2–3 Personentage für ein solides MVP, davon der grösste Teil Oberfläche und Sicherheit. Keine Änderung an der Job-Logik nötig, ausser einem sauberen Stop-Pfad.

---

## 2. Warum agents-deck nicht passt

agents-deck ist ein Kachel-Deck für Agenten, die in **tmux** oder in einem unterstützten Harness laufen (Orca, herdr, cmux). Es kann mehrere Maschinen zusammenschliessen und Agenten auf einer VPS anzeigen und steuern. Für die Factory passt es trotzdem nicht:

- Die Factory startet pro Issue **einen einmaligen `claude -p`-Lauf in einem Docker-Container**.
- Der Lauf ist **non-interaktiv**: `--dangerously-skip-permissions`, kein Terminal, keine Rückfrage, kein tmux.
- agents-deck hat **keinen Docker-Harness**. Die vorhandenen Harnesses sind im Go-Code fest verdrahtet; ein eigener Harness wäre ein Fork.
- Ein «watched» Claude-Session-Modus wäre höchstens lesend und findet Container-Sessions nicht zuverlässig.
- Selbst mit Fork bliebe als echte Steuerung nur «Container stoppen». Antworten, Interrupt und Prompt-Queue setzen ein Terminal voraus, das es hier nicht gibt.

agents-deck ist für deine **lokalen, interaktiven** Claude-Code-Sitzungen weiterhin interessant. Für die Factory wäre es ein Umweg.

---

## 3. Vorhandene Daten

Alles Nötige liegt schon auf dem Server:

| Quelle | Inhalt | Aktualität |
|---|---|---|
| `docker ps` / `docker inspect` | Container, Labels `sf.repo`, `sf.issue`, `sf.phase`, `sf.mode`, Startzeit, Status | bei Abfrage |
| `status.json` im Job-Ordner | `status`, `step`, `phase`, `summary`, `question`, `pr`, `unresolved`, `at` | bei Stage-Wechsel |
| `claude.jsonl` | Stream-Events von Claude Code: Tool-Aufrufe, Assistenten-Texte, Ergebnis | laufend |
| `claude.err` | Fehlerausgabe von Claude Code | laufend |
| `metrics.jsonl` | abgeschlossene Läufe mit Dauer und Ergebnis | pro Lauf |
| GitHub Issue / PR | Titel, Labels, Kommentare, PR-Status | per API oder Link |

Der Runner liest `status.json` bereits für das Board. `claude.jsonl` wird bisher nur am Ende für das Ergebnis gelesen. Genau diese Datei macht die Live-Aktivität sichtbar.

**Wichtig:** `status.json` ändert sich nur bei Stage-Wechseln, nicht bei jedem Tool-Aufruf. Die sekundengenaue Aktivität kommt aus `claude.jsonl`.

---

## 4. Architektur

### Empfohlene Variante: Live-Modul im Runner

```
┌─────────────────────────────────────────────────────────────┐
│ VPS                                                         │
│                                                             │
│  systemd: software-factory                                  │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ Runner (Bun)                                          │  │
│  │  - GitHub/Board-Loop (bestehend)                      │  │
│  │  - Docker-Jobs (bestehend)                            │  │
│  │  - Live-Server auf 127.0.0.1:7350 (neu)               │  │
│  │       ├─ GET /api/overview                            │  │
│  │       ├─ GET /api/jobs/:id                            │  │
│  │       ├─ GET /api/jobs/:id/log                        │  │
│  │       └─ POST /api/jobs/:id/stop  (optional)          │  │
│  └───────────────────────────────────────────────────────┘  │
│           │ reads                    │ reads                │
│           ▼                          ▼                      │
│  /var/lib/software-factory/jobs/   Docker-API               │
│  status.json, claude.jsonl, ...    Container + Labels       │
│                                                             │
│  Caddy (bestehend)                                          │
│  live.factory.leiser.ai → 127.0.0.1:7350, Basic Auth        │
└─────────────────────────────────────────────────────────────┘
```

**Warum im Runner und nicht als eigener Dienst?**

- Der Runner hat bereits Docker-Zugriff, die Job-Ordner, die Konfiguration und die Container-Labels.
- Kein zweiter privilegierter Dienst, keine doppelte Konfiguration.
- Der Live-Server kann nichts, was der Runner nicht schon darf.
- Nachteil: Ein Runner-Neustart unterbricht kurz auch die Live-Ansicht. Das ist für ein Observability-Tool akzeptabel.

**Später möglich:** ein eigener `factory-live`-Dienst, falls die Ansicht unabhängig vom Runner laufen soll. Für das MVP ist das unnötige Komplexität.

### Datenfluss

1. Alle 1–2 Sekunden (oder bei Bedarf) liest das Live-Modul die laufenden Container über `docker ps` und die zugehörigen `status.json`.
2. Es liest die letzten 256–512 KB von `claude.jsonl` und sucht den letzten vollständigen Tool-Aufruf.
3. Es baut daraus ein kompaktes JSON pro Job.
4. Die Oberfläche pollt `/api/overview` alle 2 Sekunden. Das ist bei `maxParallel: 2` und wenigen Jobs völlig ausreichend.
5. Logs werden nur auf Anforderung nachgeladen, nicht dauerhaft im Speicher gehalten.

Bewusst **kein** SSE/WebSocket im MVP: Polling ist einfacher, robuster hinter Caddy und für diese Datenmenge schnell genug. SSE kann später ergänzt werden, wenn die Ansicht flüssiger wirken soll.

---

## 5. Funktionen im MVP

### Übersicht

- Anzahl laufender Jobs, belegte und freie Plätze (`maxParallel`), letzter Runner-Tick.
- Karten für alle laufenden Jobs, inklusive Verbesserungslauf (`sf-improve`), falls aktiv.
- Abschnitt «Zuletzt fertig» für die letzten 30–60 Minuten, damit man sieht, was gerade durchgelaufen ist.
- Filter: alle, Prüfung, Entwicklung, Abnahme, Verbesserung.
- Link zum GitHub-Board und zu den offenen Issues.

### Karte pro Job

- `repo#issue` und Phase: Prüfung / Entwicklung / Abnahme / Verbesserung.
- Status und Schritt: «In Arbeit · Umsetzung», «Abnahme», «Rückfrage» usw.
- Laufzeit seit Container-Start.
- Letzte Aktivität aus `claude.jsonl`: Tool-Name und kurzes Detail, z. B. `Edit src/app/page.tsx`, `Bash npm test`, `Read features/.../spec.md`.
- Letzte Zeile aus `claude.err` oder `status.summary`, falls vorhanden.
- Letzter Event-Zeitpunkt; «seit 4 min keine neuen Events» als Warnhinweis.
- Links: Issue, PR (falls vorhanden), Log öffnen.
- Optional: Stop-Knopf mit Bestätigung.

### Detailansicht

- Vollständiger Log-Tail (200–500 Zeilen), standardmässig nachgeladen.
- Status-JSON im Klartext.
- Container-Infos: ID, Image, Startzeit, Exit-Code.
- Ereignis-Zeitleiste der letzten Tool-Aufrufe.
- Bei beendetem Job: Ergebnis, Dauer, PR-Link.

### Bewusst nicht im MVP

- Kein Antworten auf Rückfragen aus dem Dashboard. Die Factory stellt Fragen über `status.json` und beendet den Lauf; geantwortet wird im Issue.
- Kein Prompt-Eingabe, kein «Weitermachen», kein Input in den Container.
- Kein Mergen, kein Label-Ändern, kein Board-Drag-and-drop.
- Keine Historien-Analyse; dafür gibt es `factory-stats` und `metrics.jsonl`.
- Keine Benutzerverwaltung; ein gemeinsames Basic-Auth-Passwort reicht für den Anfang.

---

## 6. API-Skizze

Alle Endpunkte liegen unter `127.0.0.1:7350` und sind nur über Caddy oder einen SSH-Tunnel erreichbar.

### `GET /api/overview`

```json
{
  "now": "2026-11-28T15:42:00Z",
  "runner": {
    "lastTickAt": "2026-11-28T15:41:52Z",
    "pollSeconds": 60,
    "maxParallel": 2,
    "usedSlots": 1,
    "freeSlots": 1
  },
  "jobs": [
    {
      "id": "sf-heinz-leiser-ai-factory-test-1",
      "repo": "heinz-leiser-ai/factory-test",
      "issue": 1,
      "issueUrl": "https://github.com/heinz-leiser-ai/factory-test/issues/1",
      "phase": "build",
      "mode": "new",
      "status": "working",
      "step": "implementing",
      "startedAt": "2026-11-28T15:12:03Z",
      "elapsedSec": 1797,
      "activity": {
        "tool": "Edit",
        "detail": "src/app/page.tsx",
        "at": "2026-11-28T15:41:55Z"
      },
      "lastLog": "Edit src/app/page.tsx",
      "lastEventAt": "2026-11-28T15:41:55Z",
      "health": "ok",
      "pr": null,
      "summary": null
    }
  ],
  "recent": []
}
```

`health` ist eine abgeleitete Anzeige, kein Docker-Status:

- `ok`: letzter Event weniger als 2 Minuten alt.
- `quiet`: 2–10 Minuten ohne Event; kann ein langer Build sein.
- `stale`: über 10 Minuten ohne Event; gelb/orange warnen.
- `no-events`: Container läuft, aber noch kein `claude.jsonl`.
- `exited`: Container ist beendet, wird noch im «Zuletzt fertig»-Bereich gezeigt.

### `GET /api/jobs/:id`

Liefert dieselben Felder plus Container-Details und den Pfad zum Job-Ordner (nicht den Inhalt).

### `GET /api/jobs/:id/log?tail=300`

Liefert die letzten `tail` Zeilen aus `claude.jsonl` und `claude.err`, jeweils gekürzt und mit einem Hinweis, wenn die Datei grösser ist. Keine beliebigen Dateipfade: Der Job-Ordner wird aus den Docker-Labels abgeleitet, nicht aus der URL.

### `POST /api/jobs/:id/stop`

Nur wenn `live.allowStop` aktiv ist. Ablauf:

1. Job anhand der Container-Labels auflösen.
2. Marker `stop.requested` in den Job-Ordner schreiben.
3. `docker stop -t 15 <name>` ausführen.
4. Der Runner erkennt den Marker beim Auswerten und meldet «Manuell über den Live-Leitstand gestoppt» statt eines technischen Fehlers.
5. Das Issue landet wie bisher auf `Fehlgeschlagen`; ein Kommentar startet den nächsten Versuch.

Der Stop ist absichtlich **kein** Retry. Ein Retry über das Dashboard würde den bestehenden Kommentar-Mechanismus umgehen und müsste als Mensch gegenüber GitHub auftreten. Das ist nicht vorgesehen.

---

## 7. Oberfläche

Ein einziges, schlankes HTML/JS ohne Build-Schritt. Kein React nötig; die Seite besteht aus Cards, Badges und einem Log-Drawer.

```
┌──────────────────────────────────────────────────────────────┐
│  Factory Live         3 laufend · 1 Platz frei · 15:42:00   │
│  [Alle] [Prüfung] [Entwicklung] [Abnahme]     [Board öffnen] │
├──────────────────────────────────────────────────────────────┤
│  ┌────────────────────────┐  ┌────────────────────────┐      │
│  │ factory-test#1         │  │ shop#7                 │      │
│  │ ● In Arbeit · Umsetzung│  │ ● Abnahme              │      │
│  │ 29:57                  │  │ 08:12                  │      │
│  │ Edit src/app/page.tsx   │  │ Bash npm run test:e2e │      │
│  │ vor 5 s                 │  │ vor 22 s               │      │
│  │ [Issue] [Log] [Stop]    │  │ [Issue] [Log] [Stop]   │      │
│  └────────────────────────┘  └────────────────────────┘      │
├──────────────────────────────────────────────────────────────┤
│  Zuletzt fertig                                              │
│  factory-test#2 · Review · PR #4 · vor 12 min                │
└──────────────────────────────────────────────────────────────┘
```

Details:

- Farbe nach Phase, nicht nach GitHub-Status: Prüfung blau, Entwicklung orange, Abnahme violett, Verbesserung grau.
- «quiet» und «stale» mit einem dezenten Warnpunkt, nicht mit einem Modalfenster.
- Auf dem Handy eine Spalte; der Log-Drawer wird zum Vollbild.
- Kein Auto-Scroll im Log, wenn der Benutzer gerade hochgescrollt hat.
- Stop mit Bestätigung: «Job factory-test#1 stoppen? Das Issue geht auf Fehlgeschlagen.»

---

## 8. Sicherheit

Das Dashboard zeigt Code-Ausschnitte, Prompts, Tool-Ausgaben und Fehlerlogs. Es darf nicht ungeschützt im Netz stehen.

**MVP-Regeln:**

1. **Bindung:** ausschliesslich `127.0.0.1:7350`, nie `0.0.0.0`.
2. **Zugriff:** entweder SSH-Tunnel
   ```bash
   ssh -L 7350:127.0.0.1:7350 software-factory
   ```
   oder Caddy unter `live.factory.leiser.ai` mit Basic Auth.
3. **Basic Auth:** Benutzer `factory`, Passwort separat in `/etc/software-factory/config.json` oder `secrets.env`; bcrypt-Hash in der Caddy-Konfiguration. Nicht das Preview-Passwort wiederverwenden.
4. **Stop:** standardmässig aus. Nur einschalten, wenn der Zugriff wirklich geschützt ist. Zusätzlich `Origin`-Prüfung und ein zufälliges CSRF-Token pro Sitzung, weil Browser Basic-Auth-Zugangsdaten automatisch mitschicken.
5. **Keine Pfade aus der URL:** Job-Ordner immer über Container-Labels und eine feste Allowlist auflösen. Keine `..`, keine Symlinks folgen (der Runner hat dafür bereits `readJobFile` mit `O_NOFOLLOW`).
6. **Log-Grössenlimit:** maximal 512 KB pro Anfrage, nur die letzten Zeilen; keine riesigen Tool-Ausgaben in den Browser schieben.
7. **Rate Limit:** höchstens ein Stop pro Job und 10 Sekunden; Audit-Log-Zeile mit Zeit, Job und Ergebnis.
8. **Keine Secrets:** `ANTHROPIC_CUSTOM_HEADERS`, `GH_TOKEN` und ähnliche Werte nie in die Live-Antwort aufnehmen. Der Runner redigiert bereits an einigen Stellen; die Live-Ansicht braucht eine eigene Redaction-Funktion für Log-Zeilen.

**Caddy-Skizze:**

```
live.factory.leiser.ai {
    basic_auth {
        factory <bcrypt-hash>
    }
    reverse_proxy 127.0.0.1:7350
}
```

Port 7350 bleibt in der Firewall zu. Nur 80/443 sind offen.

---

## 9. Konfiguration

```json
{
  "live": {
    "enabled": true,
    "port": 7350,
    "allowStop": false,
    "publicUrl": "https://live.factory.leiser.ai",
    "staleAfterSeconds": 600,
    "quietAfterSeconds": 120
  }
}
```

Standardwerte: `enabled: false`, `allowStop: false`. So kann das Modul ausgeliefert werden, ohne dass es etwas öffnet.

---

## 10. Umsetzungsplan

| Schritt | Inhalt | Aufwand |
|---|---|---|
| 1 | Collector: Container + `status.json` + `claude.jsonl` lesen, Activity ableiten | 0,5–1 Tag |
| 2 | API: `/api/overview`, `/api/jobs/:id`, `/api/jobs/:id/log` | 0,5 Tag |
| 3 | UI: Karten, Filter, Log-Drawer, Auto-Refresh | 0,5–1 Tag |
| 4 | Stop-Pfad: Marker, `docker stop`, Runner-Auswertung | 0,5 Tag |
| 5 | Caddy/Auth, Deploy, Test auf der VPS | 0,5 Tag |

**Gesamt:** 2–3 Personentage. Der Stop-Pfad kann entfallen, wenn im ersten Schritt nur lesen gewünscht ist; dann liegt das MVP bei etwa 1,5–2 Tagen.

### Tests

- Parser: letzte vollständige JSON-Zeile, abgeschnittene letzte Zeile, mehrere `claude -p`-Aufrufe in einer Datei, Tool-Use vs. Result.
- Collector: Job ohne `status.json`, Job mit `status.json` aber ohne Log, beendeter Container, `sf-improve`.
- API: unbekannte Job-ID, Pfad-Manipulation, zu grosse Log-Anfrage.
- Stop: Marker wird geschrieben, Container gestoppt, Runner meldet den richtigen Grund.
- Manuell: Testjob starten, Aktivität beobachten, Log öffnen, Stop, Issue-Kommentar, Neustart.

### Deployment

1. Änderung im Factory-Repo (`runner/` und ggf. `image/`), Tests lokal.
2. Auf der VPS: `git pull` im Factory-Ordner, `systemctl restart software-factory`.
3. Caddy-Konfiguration ergänzen, `caddy reload`.
4. `curl` gegen `https://live.factory.leiser.ai` mit und ohne Auth.
5. Einen Testjob über `factory-test` starten und die Karte prüfen.

SSH auf die VPS erst nach ausdrücklicher Freigabe.

---

## 11. Risiken und Gegenmassnahmen

| Risiko | Gegenmassnahme |
|---|---|
| `claude.jsonl` wird sehr gross | nur die letzten 512 KB lesen, nie die ganze Datei |
| Log enthält Secrets oder Kundendaten | Auth, Redaction, keine öffentliche Freigabe |
| Docker-CLI blockiert | kurze Timeouts, letzte erfolgreiche Antwort cachen |
| Runner ist root und öffnet HTTP | nur localhost, feste Endpunkte, keine Dateipfade aus der URL |
| Stop wird versehentlich ausgelöst | Bestätigung, `allowStop` standardmässig aus, Audit-Log |
| Board und Live-Ansicht widersprechen sich | Board bleibt Source of Truth; Live-Ansicht zeigt nur den laufenden Container |
| `status.json` ist veraltet | Activity aus JSONL hat Vorrang; «quiet/stale» sichtbar machen |

---

## 12. Offene Entscheidungen

1. **Zugriff:** nur SSH-Tunnel oder öffentlich unter `live.factory.leiser.ai` mit Basic Auth?
2. **Stop:** im MVP schon dabei oder zuerst nur lesen?
3. **Historie:** nur «zuletzt fertig» oder auch ein Tag/Woche-Filter aus `metrics.jsonl`?
4. **Mehrere Maschinen:** bleibt es bei dieser VPS, oder soll die Ansicht später weitere Runner zusammenführen?
5. **Mobile:** reicht eine responsive Webseite, oder braucht es eine PWA-Verknüpfung auf dem Home-Bildschirm?

---

## 13. Alternativen

| Alternative | Bewertung |
|---|---|
| **agents-deck forken** | Hoher Aufwand, weil Harness und UI im Go-Code erweitert werden müssten. Selbst dann nur Monitoring und Stop, kein Antworten. Nicht empfohlen. |
| **Factory auf tmux/interaktiv umbauen** | Würde agents-deck nativ passen, verändert aber die Kernarchitektur: keine Ein-Schuss-Container, mehr Zustand, mehr Fehlerquellen. Nicht empfohlen. |
| **Nur GitHub-Board** | Board zeigt Status und Schritt, aber keine Tool-Aktivität und keine Laufzeit. Für «was macht der Agent gerade?» zu grob. |
| **Grafana/Loki/Promtail** | Mächtig, aber für zwei parallele Jobs und eine Handvoll Container overkill. Zusätzliche Infrastruktur und Konfiguration. |
| **`docker logs -f` + `watch`** | Schnellster Prototyp, aber nicht pro Job übersichtlich, nicht mobil und ohne Status-/PR-Kontext. |

---

## 14. Empfehlung

Mit Variante «Live-Modul im Runner» bekommst du in wenigen Tagen genau das, was du brauchst: eine ehrliche Echtzeit-Sicht auf die laufenden Factory-Agenten, ohne die Job-Logik oder das Board umzubauen. agents-deck bleibt ein gutes Werkzeug für lokale, interaktive Sessions, aber nicht für diese Factory.

**Nächster sinnvoller Schritt:** MVP ohne Stop-Pfad bauen (Collector + API + UI, nur lesen), auf der VPS hinter Caddy testen und danach entscheiden, ob der Stop-Knopf dazukommt.
