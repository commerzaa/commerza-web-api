'use strict';
const { STORE_TYPE_NAMES } = require('./storeType');

/**
 * Merchant classification and social media links of a shop. Filled in by the partner in Shop Profile, listed in
 * Admin -> Merchant Manager -> Classification & Links, and the links are shown as icons on the shop's website page.
 * Stored in the portal_master columns the old merchant panel used.
 */
const CLASSIFICATIONS = ['Retailer', 'Wholesaler', 'Distributor', 'Manufacturer', 'Service Provider', 'Others'];

/** key = name in the API, column = portal_master column, hosts = sites the link may open (none = any site). */
const LINKS = [
  { key: 'facebook', label: 'Facebook', column: 'facebook', hosts: ['facebook.com', 'fb.com', 'fb.me', 'fb.watch'] },
  { key: 'twitter', label: 'Twitter', column: 'twitter', hosts: ['twitter.com', 'x.com'] },
  { key: 'youtube', label: 'Youtube', column: 'youtube', hosts: ['youtube.com', 'youtu.be'] },
  { key: 'linkedin', label: 'LinkedIn', column: 'linkdin', hosts: ['linkedin.com', 'lnkd.in'] },
  { key: 'telegram', label: 'Telegram', column: 'telegram', hosts: ['t.me', 'telegram.me', 'telegram.org'] },
  { key: 'whatsapp', label: 'Whatsapp Group', column: 'whatsappgrouplink', hosts: ['whatsapp.com', 'wa.me'] },
  { key: 'instagram', label: 'Instagram', column: 'instagram', hosts: ['instagram.com', 'instagr.am'] },
  { key: 'website', label: 'Website', column: 'url', hosts: null },
];
const MAX_LINK = 200; // width of the columns

/** The link as a full web address; '' when it is empty, not a web address, or not on that site. */
function cleanLink(link, value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || /\s/.test(raw)) return '';
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+\.[^/:]+:\d/.test(raw) ? raw : `https://${raw}`);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  const host = url.hostname.toLowerCase();
  if (!/\.[a-z0-9-]{2,}$/.test(host)) return '';
  if (link.hosts && !link.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return '';
  return url.href.length <= MAX_LINK ? url.href : '';
}

/** { facebook: 'https://...', ... } of a portal_master row; only the links that are filled in. */
function linksOf(row) {
  return Object.fromEntries(LINKS.map((l) => [l.key, cleanLink(l, row[l.column])]).filter(([, url]) => url));
}

/**
 * Checks what Shop Profile sent. Fields that were not sent stay as they are.
 * Returns { error } or { values: { <portal_master column>: text } }.
 */
function readShopLinks(body) {
  const values = {};
  if (body.classification !== undefined) {
    const c = String(body.classification || '').trim();
    if (!CLASSIFICATIONS.includes(c)) return { error: 'Select the Merchant Classification' };
    values.classificationtypeid = c;
  }
  if (body.classification_description !== undefined) {
    const d = String(body.classification_description || '').trim();
    if (d.length > 200) return { error: 'Classification Description can be up to 200 characters' };
    values.classificationdescription = d;
  }
  if (body.store_type !== undefined) {
    const s = Number(body.store_type || 0); // 0 = not selected (works like Online)
    if (!Object.keys(STORE_TYPE_NAMES).includes(String(s))) return { error: 'Select the Store Type from the list' };
    values.storetypeid = s;
  }
  if (body.social_links && typeof body.social_links === 'object') {
    for (const l of LINKS) {
      const raw = body.social_links[l.key];
      if (raw === undefined) continue;
      const url = cleanLink(l, raw);
      if (String(raw || '').trim() && !url) {
        return { error: `${l.label} link is not correct. Paste the full ${l.hosts ? `${l.hosts[0]} ` : ''}link (up to ${MAX_LINK} characters)` };
      }
      values[l.column] = url;
    }
  }
  return { values };
}

module.exports = { CLASSIFICATIONS, LINKS, linksOf, readShopLinks };
