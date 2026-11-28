# Glossar

Die Begriffe, die in Spec, Tickets, Code und Oberfläche gleich heissen sollen.

- **Job / Lauf:** Ein Factory-Lauf für genau ein Issue in einem eigenen Docker-Container. Ein Job hat eine Phase und einen Modus.
- **Phase:** Prüfung, Bau, Abnahme oder Verbesserung. Die Phase steht in der ersten Nachricht des Agenten und im Container-Label `sf.phase`.
- **Schritt:** Der aktuelle Abschnitt innerhalb einer Phase, zum Beispiel `checking`, `architecture`, `implementing`, `verifying`.
- **Modus:** `new` für einen neuen Lauf, `rework` für eine Rückgabe, `retry` für einen erneuten Versuch, `improve` für den Verbesserungslauf.
- **Slot:** Ein paralleler Bauplatz. `maxParallel` bestimmt, wie viele Slots es gibt; `usedSlots` und `freeSlots` stehen in der Übersicht.
- **Tick:** Ein Durchlauf des Runner-Loops. Der Runner pollt GitHub und Docker und schreibt `lastTickAt`.
- **Leitstand:** Die Live-Ansicht auf die laufenden Jobs. Read-only; das GitHub-Board bleibt der Steuerkanal.
- **Gesundheit:** Abgeleiteter Zustand eines Jobs: `ok` (letzter Event < 2 min), `quiet` (2–10 min), `stale` (> 10 min), `no-events` (Container läuft, noch kein Log), `exited` (Container beendet).
- **Aktivität:** Der letzte vollständige Tool-Aufruf aus `claude.jsonl`, mit Tool-Name und kurzem Detail.
- **Spec:** Das GitHub-Issue mit den fünf Pocock-Abschnitten. Der Vertrag für den Bau; die Factory ändert den Text nie.
- **Ticket:** Ein Sub-Issue der Spec mit nativen Blockern. Tickets tragen kein `factory`-Label.
- **Vorschau:** Die laufende App eines PR-Branches auf einem eigenen Port, mit Basic Auth.
- **Demo-Modus:** Der Live-Leitstand mit Fixture-Daten, ohne Docker und ohne echte Job-Ordner. Für Vorschau und Abnahme.
- **Rollout:** `factory-rollout` auf dem Server: `git pull`, Job-Image bauen, Dienst neu starten.
