// Deliberately conservative patterns, not a general DLP or secret detector.
const SECRET_PATTERNS = [
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}\b/,
  /\bpat[A-Za-z0-9]{14}\.[A-Za-z0-9]{20,}\b/,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  /\bBearer[ \t]+[A-Za-z0-9._~+/-]{16,}={0,2}/i,
  /\b(?:api[_ -]?key|client[_ -]?secret|password|passwd|authorization|access[_ -]?token|refresh[_ -]?token)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?[A-Za-z0-9_./+:-]{8,}/i,
];

export function containsSecret(text) {
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

// Phone patterns require + or common separators to avoid redacting market prices.
const PERSONAL_PATTERNS = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  /\+\d[\d ()-]{7,}\d/g,
  /\b\d{3,5}[ -]\d{3,5}[ -]\d{3,6}\b/g,
  /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){11,30}\b/g,
  /(^|\s)@[\p{L}\p{N}_]{2,}/gu,
];
const LINK_PATTERN = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;

export function minimizeText(text) {
  let redactions = 0;
  let clean = text;
  for (const pattern of [...PERSONAL_PATTERNS, LINK_PATTERN]) {
    clean = clean.replace(pattern, () => {
      redactions += 1;
      return '[REDACTED]';
    });
  }
  return { text: clean, redactions };
}

export function hasPersonalDataOrLinks(text) {
  return minimizeText(text).redactions > 0;
}
