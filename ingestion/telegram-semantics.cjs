'use strict';

function policyReason(record, source) {
  const quote = String(record.evidence_quote ?? '').toLowerCase().replace(/[’‘]/gu, "'").trim();
  const prose = [record.conditions, record.macro_condition].filter(Boolean).join(' ').toLowerCase();
  const targetQuote = quote.replace(/[–—/]/gu, '-');
  const targetLabel = /^(?:\$?[a-z][a-z0-9._-]{0,79}(?:\s*[:,-]\s*|\s+))?(?:tp\s*\d+|target\s*\d+\s*(?:hit|reached))\b/u.test(targetQuote) &&
    !/\b(?:sell|selling|reduce|trim|close|exit)\b|\btake\s+(?:some\s+|partial\s+)?profits?\b/u.test(quote);
  if (targetLabel && (record.claim_type !== 'OBSERVATION' || record.category !== 'MACRO_CONTEXT' || record.direction !== null ||
      ['entry_price','take_profit','stop_loss'].some(k => record[k] !== null))) return 'TARGET_STAGE_REVIEW';
  const clauses = quote.replace(/[.!?]+$/u, '').split(/\s+(?:and|but|also|then)\s+|\s*[&+]\s*|[,;.!?]+\s*/u)
    .map(s => s.trim().replace(/^(?:(?:and|but|also|then)\b\s*)+/u, '')).filter(Boolean);
  const styleOnly = clauses.length && clauses.every(clause => /^(?:take\s+(?:(?:only|very)\s+)*selective\s+(?:perp(?:etual)?|futures?)\s+trades|(?:be|stay|remain)\s+(?:very\s+)?(?:patient|selective|calm)(?:\s+with\s+leverage)?|sit\s+on\s+(?:your\s+)?hands|trade\s+(?:very\s+)?selectively)$/u.test(clause));
  if (styleOnly) return 'SELECTION_POLICY_REVIEW';
  const management = record.claim_type === 'RECOMMENDATION' && /\bstop(?:\s+loss)?\b/u.test(quote) && /\b(?:be|break[ -]?even|breakeven)\b/u.test(quote);
  if (management) {
    const refs = [...source.matchAll(/\b(\d+(?:\.\d+)?\s*[kK]?)\s*\(\s*(?:(?:my|the|previously)\s+)*(?:shared\s+)?entry(?:\s+shared\s+with\s+you)?\s*\)/gu)];
    if (refs.length > 1) return 'HISTORICAL_ENTRY_REVIEW';
    if (refs.length === 1) {
      const raw = refs[0][1].replace(/\s/gu, '').toLowerCase();
      const number = Number(raw.replace(/k$/u, '')) * (raw.endsWith('k') ? 1000 : 1);
      const values = prose.match(/\b\d+(?:\.\d+)?\s*k?\b/gu) ?? [];
      const hasLevel = values.some(v => Number(v.replace(/\s|k/gu, '')) * (v.trim().endsWith('k') ? 1000 : 1) === number);
      if (!hasLevel || !/\bentry\b/u.test(prose) || !/\b(?:historical|shared|previous|previously|prior)\b/u.test(prose)) return 'HISTORICAL_ENTRY_REVIEW';
    }
  }
  return null;
}

module.exports = { policyReason };
