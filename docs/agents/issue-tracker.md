# Issue tracker: GitHub

Issues und Specs für dieses Repo liegen als GitHub-Issues in `heinz-leiser-ai/software-factory`. Für alle Operationen wird die `gh`-CLI benutzt.

## Konventionen

- **Issue anlegen:** `gh issue create --title "..." --body "..."`. Für mehrzeilige Texte ein Heredoc benutzen.
- **Issue lesen:** `gh issue view <nummer> --json number,title,body,labels,comments`.
- **Issues auflisten:** `gh issue list --state open --json number,title,body,labels,comments` mit passenden `--label`- und `--state`-Filtern.
- **Sub-Issue anlegen:** `gh issue create --parent <elternnummer> ...` oder `gh issue edit <elternnummer> --add-sub-issue <kindnummer>` (gh 2.94+).
- **Blockieren:** native Abhängigkeiten mit `gh issue create --blocked-by <n>,<n> ...` oder `gh issue edit <kind> --add-blocked-by <blocker>` (gh 2.94+). Ein Ticket ist startbar, wenn alle Blocker geschlossen sind.
- **Offene Blocker zählen:** `gh api repos/heinz-leiser-ai/software-factory/issues/<n> --jq .issue_dependencies_summary.blocked_by`.
- **Kommentieren:** `gh issue comment <nummer> --body "..."`.
- **Label setzen / entfernen:** `gh issue edit <nummer> --add-label "..."` / `--remove-label "..."`.
- **Schliessen:** zuerst den Grund kommentieren, dann `gh issue close <nummer>`.

Das Repo ist ein Fork. `gh` kann standardmässig das Upstream-Repo vorschlagen; vor dem ersten `gh issue create` einer Sitzung mit `gh repo view --json nameWithOwner` prüfen, dass `heinz-leiser-ai/software-factory` das Ziel ist.

## Pull Requests als Triage-Fläche

**PRs als Anfrage-Fläche: nein.** Externe PRs laufen nicht durch dieselben Labels und Zustände wie Issues.

## Wenn ein Skill «publish to the issue tracker» sagt

Ein GitHub-Issue anlegen.

## Wenn ein Skill «fetch the relevant ticket» sagt

Das Issue wie oben lesen.
