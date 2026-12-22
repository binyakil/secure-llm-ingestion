'use strict';

function normalizeTelegramPosts(items, channel) {
  if (!/^[A-Za-z0-9_]{5,32}$/.test(channel)) throw new Error('INVALID_TELEGRAM_CHANNEL');
  const posts = new Map();
  for (const [index, item] of items.entries()) {
    const row = item.json;
    const match = typeof row.source_url === 'string' && row.source_url.match(/^https:\/\/t\.me\/([A-Za-z0-9_]+)\/([1-9][0-9]*)(?:\?.*)?$/);
    if (!match || match[1].toLowerCase() !== channel.toLowerCase()) throw new Error('TELEGRAM_SOURCE_MISMATCH');
    if (typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at))) {
      throw new Error('TELEGRAM_PUBLICATION_DATE_REQUIRED');
    }
    const styles = row.photo_styles ?? [];
    if (!Array.isArray(styles)) throw new Error('TELEGRAM_PHOTO_LIST_REQUIRED');
    const photos = [...new Set(styles.map(style => {
      const url = typeof style === 'string' && style.match(/url\(\s*['"]?(https:\/\/[^'"\s)]+)['"]?\s*\)/i);
      if (!url) throw new Error('TELEGRAM_PHOTO_URL_REQUIRED');
      return url[1];
    }))];
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    const unsupported = Boolean(row.video_urls?.length) || (!text && photos.length === 0);
    const sourceId = `telegram:${channel.toLowerCase()}:${match[2]}`;
    posts.set(sourceId, {
      json: {
        source_id: sourceId,
        source: 'Telegram',
        source_url: `https://t.me/${channel}/${match[2]}`,
        source_author: channel,
        source_published_at: new Date(row.published_at).toISOString(),
        text,
        photo_urls: JSON.stringify(photos),
        has_unsupported_media: unsupported,
      },
      pairedItem: { item: index },
    });
  }
  return [...posts.values()];
}

function telegramPreviewCode(channel) {
  return `${normalizeTelegramPosts.toString()}\nreturn normalizeTelegramPosts($input.all(), ${JSON.stringify(channel)});\n`;
}

module.exports = { normalizeTelegramPosts, telegramPreviewCode };
