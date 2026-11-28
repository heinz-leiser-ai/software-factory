# ADR-0001: Live-Leitstand als Modul im Runner

- **Status:** Accepted
- **Datum:** 28.11.2026

## Kontext

Die Factory startet pro Issue einen einmaligen, non-interaktiven Claude-Code-Lauf in einem Docker-Container. Der Runner kennt die Container, die Job-Ordner und die Konfiguration. Das GitHub-Board zeigt Phase und Status, aber keine laufende Tool-Aktivität und keine Laufzeit. Für «Was macht der Agent gerade?» fehlt eine Live-Sicht.

Ein separater Dienst müsste den Docker-Zugriff, die Job-Ordner und die Konfiguration nachbauen. Das wäre ein zweiter privilegierter Prozess mit eigener Deployment- und Sicherheitsfläche. agents-deck passt nicht, weil es keinen Docker-Harness hat und die Factory-Läufe non-interaktiv sind.

## Entscheidung

Der Live-Leitstand wird ein Modul im Runner:

- Der Runner startet einen HTTP-Server auf `127.0.0.1:7350`, wenn `live.enabled` gesetzt ist.
- Das Modul liest die laufenden Container über die Docker-API, `status.json` und die letzten Zeilen von `claude.jsonl`.
- Die Oberfläche ist statisches HTML/CSS/JS ohne Build-Schritt; sie pollt `/api/overview` alle zwei Sekunden.
- Der Zugang läuft über Caddy unter `https://factory.leiser.ai/live` mit Basic Auth. Die Route wird aus `caddyConfig` erzeugt, damit sie beim Neuschreiben der Caddyfile nicht verloren geht.
- Das MVP ist read-only: kein Stop, keine Rückfragen, kein Mergen, keine Historie über «zuletzt fertig» hinaus.
- Ein Demo-Modus mit Fixture-Daten startet ohne Docker und ohne Job-Ordner. Er dient Vorschau und Abnahme im Job-Container.

Der Fork `heinz-leiser-ai/software-factory` wird dafür selbst ein Factory-Projekt: `.factory/setup.json`, `docs/stack.md`, `docs/agents/*.md`, `GLOSSARY.md` und diese ADR liegen im Repo. Die Spec ist ein GitHub-Issue mit dem Label `factory`.

## Konsequenzen

- Ein Runner-Neustart unterbricht kurz auch die Live-Ansicht. Für ein Observability-Werkzeug ist das akzeptabel.
- Das Repo bekommt eine Projektstruktur und Tests, die mit Node laufen. Bun bleibt die Laufzeit des Runners.
- Die echte Docker-Anbindung lässt sich im Job-Container nicht testen; sie wird nach dem Rollout auf der VPS mit einem echten Job geprüft. Die Logik wird über Fixtures und injizierte Docker-Abfragen getestet.
- Ein fehlerhaftes Live-Modul könnte den Runner beim Start stören. Deshalb ist `live.enabled` standardmässig aus, und ein Fehler beim Start des Live-Servers beendet den Runner nicht.
- Die Live-Ansicht ist eine Ergänzung, keine Quelle der Wahrheit. Das Board bleibt der Kanban- und Steuerkanal.
