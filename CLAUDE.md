# Software Factory

Dieses Repo ist die Software Factory und gleichzeitig ihr erstes Self-Hosting-Projekt: Der Live-Leitstand wird hier gebaut. Konzept: `docs/live-factory-dashboard.md`. Stack und Befehle: `docs/stack.md`. Die Spec ist ein GitHub-Issue mit dem Label `factory`, nicht eine Datei unter `features/`.

## Agent skills

### Issue tracker

GitHub-Issues in `heinz-leiser-ai/software-factory`. Siehe `docs/agents/issue-tracker.md`.

### Triage labels

`ready-for-agent` entspricht `factory`. Siehe `docs/agents/triage-labels.md`.

### Domain docs

Single-Context: `GLOSSARY.md` und `docs/adr/`. Siehe `docs/agents/domain.md`.

## Befehle

- Tests: `node --test runner/main.test.ts live/live.test.ts`
- Demo: `node live/demo.mjs` (Port über `PORT`, Standard 3000)
- Auf dem Server: `factory-rollout` (pull, Job-Image bauen, Dienst neu starten)
