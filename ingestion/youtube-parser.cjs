'use strict';

function parseYouTubeItems(items, sourceForItem) {
  const output = [];
  for (const [index, item] of items.entries()) {
    const input = item.json;
    let result = input.output?.[0]?.content?.[0]?.text ?? input.text ?? input;
    if (typeof result === 'string') {
      try { result = JSON.parse(result); }
      catch { throw new Error('INVALID_MODEL_JSON'); }
    }
    if (!Array.isArray(result?.records) || result.records.some(record =>
      record === null || typeof record !== 'object' || Array.isArray(record))) {
      throw new Error('INVALID_MODEL_RECORDS');
    }
    if (result.records.length === 0) continue;
    const source = sourceForItem(index);
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('SOURCE_METADATA_REQUIRED');
    }
    for (const record of result.records) {
      output.push({
        json: {
          ...record,
          source: 'YouTube',
          video_url: source.link ?? null,
          source_author: source.author ?? null,
          source_published_at: source.isoDate ?? source.pubDate ?? null,
          source_id: source.id ?? null,
        },
        pairedItem: { item: index },
      });
    }
  }
  return output;
}

function youtubeParserCode() {
  return `${parseYouTubeItems.toString()}\nreturn parseYouTubeItems($input.all(), index => $('RSS Feed Trigger').itemMatching(index).json);\n`;
}

module.exports = { parseYouTubeItems, youtubeParserCode };
