'use strict';

/** IST is UTC+05:30 year-round (no DST). */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Terminal / batch.log stamp, e.g. `2026-08-28 10:46:37.924 IST`.
 * Stored JSON fields (analyzedAt, etc.) stay UTC ISO.
 */
function formatIst(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const ms = Number.isFinite(d.getTime()) ? d.getTime() : Date.now();
  return new Date(ms + IST_OFFSET_MS)
    .toISOString()
    .replace('T', ' ')
    .replace('Z', ' IST');
}

module.exports = { formatIst };
