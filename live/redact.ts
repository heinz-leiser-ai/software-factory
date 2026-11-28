// Redaction für öffentliche Texte: Tokens, Header und Zugangsdaten werden ersetzt.
// Reine Funktion ohne node:-Importe; Runner und Live-Ansicht nutzen dieselbe Regel.
// Die Live-Variante ist die Obermenge der Runner-Regeln (zusätzlich Bearer- und
// Authorization-Header).

const REDACTED = "[Zugangsdaten entfernt]";

/** Ersetzt Zugangsdaten in einem Text; die Eingabe bleibt unverändert. */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED)
    .replace(
      /\b(GH_TOKEN|GITHUB_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)=\S+/g,
      `$1=${REDACTED}`,
    )
    .replace(/(ANTHROPIC_[A-Z0-9_]+)=[^\r\n]*/g, `$1=${REDACTED}`)
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b(Authorization\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`);
}
