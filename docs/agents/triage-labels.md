# Triage Labels

Die Skills sprechen von fünf kanonischen Triage-Rollen. Diese Datei bildet sie auf die tatsächlichen Labels in diesem Repo ab.

| Label in mattpocock/skills | Label in unserem Tracker | Bedeutung |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | Muss noch bewertet werden |
| `needs-info` | `needs-info` | Wartet auf eine Antwort |
| `ready-for-agent` | `factory` | Vollständig spezifiziert, bereit für die Factory |
| `ready-for-human` | `ready-for-human` | Braucht einen Menschen |
| `wontfix` | `wontfix` | Wird nicht umgesetzt |

Wenn ein Skill eine Rolle nennt (z. B. «apply the AFK-ready triage label»), wird die entsprechende Zeile aus dieser Tabelle benutzt.

`/to-spec` setzt `ready-for-agent`; in diesem Repo ist das `factory`. Der Runner pollt offene Issues mit dem Label `factory`. Tickets (Sub-Issues) tragen kein `factory`.
