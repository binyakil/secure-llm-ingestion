'use strict';

function validateSources(rows) {
  if (!Array.isArray(rows) || rows.length > 100) throw new Error('REGISTRY_LIMIT');
  const entries = rows.map(row => {
    const result = { registry_id: row.id, enabled: row.enabled, platform: row.platform };
    const channel = row.channel_id;
    const validId = typeof channel === 'string' && (row.platform === 'telegram'
      ? /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(channel)
      : row.platform === 'youtube' && /^UC[A-Za-z0-9_-]{22}$/.test(channel));
    if (!validId || typeof row.enabled !== 'boolean') return { ...result, error_code: 'INVALID_SOURCE_CONFIG' };
    const canonical = row.platform === 'telegram' ? `https://t.me/${channel}` : `https://www.youtube.com/channel/${channel}`;
    if (row.canonical_url !== canonical) return { ...result, error_code: 'SOURCE_URL_MISMATCH' };
    return { ...result, channel_id: channel, canonical_url: canonical,
      source_key: `${row.platform}:${row.platform === 'telegram' ? channel.toLowerCase() : channel}`,
      collection_url: row.platform === 'telegram' ? `https://t.me/s/${channel}` : `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}` };
  });
  const counts = new Map();
  for (const entry of entries) if (entry.source_key) counts.set(entry.source_key, (counts.get(entry.source_key) || 0) + 1);
  return entries.map(entry => counts.get(entry.source_key) > 1 ? { ...entry, error_code: 'DUPLICATE_SOURCE' } : entry);
}

function registryCode() {
  return `${validateSources.toString()}\nreturn validateSources($input.all().map(item => item.json)).filter(row => row.enabled !== false && row.platform !== 'youtube').map(json => ({ json }));\n`;
}

module.exports = { validateSources, registryCode };
