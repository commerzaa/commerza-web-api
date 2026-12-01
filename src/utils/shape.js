'use strict';
/**
 * PostgreSQL returns lower-case column names, while the legacy API serialised C# class property names
 * (PascalCase, as declared in the model class). Use these to keep the JSON contract identical.
 *
 *   mapRow(row, ['Plid','UserName','Email'])      -> { Plid, UserName, Email }  (missing => null)
 *   mapRows(rows, ['Plid', ...])
 *   mapRows(rows)                                  -> keys unchanged (when the SQL already aliases with quoted names)
 */
function mapRow(row, props) {
  if (!row) return null;
  if (!props) return row;
  const lower = {};
  for (const k of Object.keys(row)) lower[k.toLowerCase()] = row[k];
  const out = {};
  for (const p of props) out[p] = p.toLowerCase() in lower ? lower[p.toLowerCase()] : null;
  return out;
}
const mapRows = (rows, props) => (rows || []).map((r) => mapRow(r, props));

/** .NET / IST DateTime JSON style "2026-12-01T11:37:00+05:30" in Asia/Kolkata (IST). */
const IST_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function netDate(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  const parts = {};
  for (const p of IST_PARTS.formatToParts(x)) parts[p.type] = p.value;
  const hh = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day}T${hh}:${parts.minute}:${parts.second}+05:30`;
}

module.exports = { mapRow, mapRows, netDate };
