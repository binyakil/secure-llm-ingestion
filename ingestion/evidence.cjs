'use strict';

function modelTextOutput(response) {
  if (response.status === 'incomplete') throw new Error('INVALID_MODEL_OUTPUT');
  if (!Array.isArray(response.output)) return response.text ?? response;
  const texts = response.output.flatMap(item => Array.isArray(item.content) ? item.content : [])
    .filter(item => Object.hasOwn(item, 'text')).map(item => item.text);
  if (texts.length !== 1) throw new Error('INVALID_MODEL_OUTPUT');
  return texts[0];
}

// Bounded, contiguous excerpts shared by Telegram and YouTube extraction.
function evidenceChoices(text, { overlap = false, crossSentence = false } = {}) {
  const choices = [];
  let characters = 0;
  const segments = text.trim().split(/(?<=[.!?])\s+/u);
  // Keep existing sentence selections first; append windows spanning punctuation.
  if (crossSentence && segments.length > 1) segments.push(text.trim());
  for (const sentence of segments) {
    const words = sentence.trim().split(/\s+/u);
    for (let i = 0; i < words.length; i += overlap ? 1 : 20) {
      if (overlap && i > 0 && words.length - i < 4) break;
      const quote = words.slice(i, i + 20).join(' ');
      if (quote && quote.length <= 500 && !choices.includes(quote)) {
        choices.push(quote); characters += quote.length;
        if (choices.length > 240 || characters > (overlap ? 28000 : 14000)) throw new Error('EVIDENCE_CHOICES_LIMIT');
      }
    }
  }
  if (!choices.length || choices.length > 240 || choices.reduce((n, quote) => n + quote.length, 0) > (overlap ? 28000 : 14000)) throw new Error('EVIDENCE_CHOICES_LIMIT');
  return choices;
}

// Narrow lexical checks for supported subjects/actions, not semantic entailment.
function validateTelegramEvidenceSupport(records, { requireSellAction = false } = {}) {
  const clean = text => String(text ?? '').toLowerCase().replace(/[’‘]/gu, "'");
  const fail = () => { throw new Error('INVALID_EVIDENCE_SUPPORT'); };
  for (const record of records) {
    const quote = clean(record.evidence_quote);
    const prose = clean([record.conditions, record.macro_condition].filter(Boolean).join(' '));
    if (record.asset) {
      const aliases = { BTC: ['btc', 'bitcoin'], ETH: ['eth', 'ethereum'] }[record.asset.toUpperCase()] ?? [record.asset];
      const contains = aliases.some(name => new RegExp(`(^|[^a-z0-9])${clean(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^a-z0-9])`, 'u').test(quote));
      if (!contains) fail();
    }
    if (record.claim_type === 'POSITION' &&
        !/\b(?:remain|position|held|hold|holding|bought|sold|filled|longed|shorted)\b/u.test(quote) &&
        !/\b(?:i am|i'm|we are|we're)\s+(?:(?:still|currently|spot|net)\s+)*(?:long|short)\b/u.test(quote)) fail();
    if (record.claim_type === 'RECOMMENDATION') {
      const againstShort = /\b(?:against|avoid|not|never)\b.{0,30}\bshort(?:ing)?\b/u.test(prose);
      if (againstShort && (!/\b(?:not|never|avoid|against|don't)\b/u.test(quote) || record.direction === 'SHORT')) fail();
      if (record.direction === 'LONG' && !/\b(?:longs?|buy|buys|buying|bought)\b/u.test(quote)) fail();
      if (record.direction === 'SHORT' && !/\b(?:shorts?|sell|selling)\b/u.test(quote)) fail();
      if (requireSellAction && record.direction === 'SELL' &&
          !/\b(?:sell|selling|reduce|trim|close|exit)\b|\btake\s+(?:some\s+|partial\s+)?profits?\b/u.test(quote)) fail();
    }
    if (['FORECAST', 'CONDITIONAL_FORECAST'].includes(record.claim_type) && record.direction === null &&
        /\b(?:up|higher|bounce|rally)\b/u.test(prose) && /\b(?:down|lower|fade|sold|sell)\b/u.test(prose) &&
        (!/\b(?:up|higher|bounce|rally)\b/u.test(quote) || !/\b(?:down|lower|fade|sold|sell)\b/u.test(quote))) fail();
  }
}

function validateClaimEvidence(items, sourceForItem) {
  const normalize = text => text.toLowerCase().replace(/\s+/gu, ' ').trim();
  for (const [index, item] of items.entries()) {
    const quote = item.json.evidence_quote;
    if (typeof quote !== 'string' || !quote.trim()) throw new Error('EVIDENCE_QUOTE_REQUIRED');
    if (quote.trim().split(/\s+/u).length > 20) throw new Error('EVIDENCE_QUOTE_TOO_LONG');
    const transcript = sourceForItem(index);
    if (typeof transcript !== 'string' || !transcript.trim()) throw new Error('SOURCE_TEXT_REQUIRED');
    if (!normalize(transcript).includes(normalize(quote))) throw new Error('UNSUPPORTED_EVIDENCE_QUOTE');
  }
  return items.map((item, index) => ({ json: item.json, pairedItem: { item: index } }));
}

function evidenceNodeCode() {
  return `${validateClaimEvidence.toString()}\nreturn validateClaimEvidence($input.all(), index => $('Require transcript').itemMatching(index).json.content);\n`;
}

module.exports = { validateClaimEvidence, evidenceNodeCode, evidenceChoices, validateTelegramEvidenceSupport, modelTextOutput };
