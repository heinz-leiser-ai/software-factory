# Domain Docs

So lesen die Engineering-Skills die Domänendokumentation dieses Repos.

## Vor dem Erkunden lesen

- **`GLOSSARY.md`** im Repo-Root.
- **`docs/adr/`**: ADRs lesen, die den betroffenen Bereich berühren.

Wenn eine Datei fehlt, still weiterarbeiten. Keine Lücke melden und nicht vorschlagen, sie anzulegen. Das `/domain-modeling`-Skill (über `/grill-with-docs` und `/improve-codebase-architecture`) legt sie an, wenn Begriffe oder Entscheidungen tatsächlich geklärt werden.

## Dateistruktur

Single-Context-Repo:

```
/
├── GLOSSARY.md
├── docs/adr/
│   └── 0001-live-leitstand-im-runner.md
├── runner/
└── live/
```

## Die Sprache des Glossars benutzen

Wenn ein Output einen Domänenbegriff nennt (Issue-Titel, Refactoring-Vorschlag, Hypothese, Testname), den Begriff so benutzen, wie er in `GLOSSARY.md` steht. Keine Synonyme erfinden, die das Glossar vermeidet.

Wenn ein Begriff fehlt, ist das ein Signal: entweder wird eine Sprache erfunden, die das Projekt nicht benutzt (nochmals prüfen), oder es gibt eine echte Lücke (für `/domain-modeling` notieren).

## ADR-Konflikte melden

Wenn ein Output einer bestehenden ADR widerspricht, das explizit machen, statt sie still zu überschreiben:

> _Widerspricht ADR-0001 (Live-Leitstand im Runner), ist aber trotzdem eine Überlegung wert, weil …_
