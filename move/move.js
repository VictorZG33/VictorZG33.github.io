// 装箱单 Packing List: the private page at /move/ and the Cloudflare Worker in workers/move both import
// this file. The page uses it to check a box or an item before saving it; the Worker checks the same
// again before storing anything, so the kinds of box, the ids and the limits live in one place.

// The kinds of box, and what the page calls each
export const KINDS = { carton: '纸箱', bin: '塑料箱', bag: '袋子', suitcase: '行李箱', other: '其他' };

// Characters, at most
export const LIMITS = { code: 12, name: 40, room: 24, note: 500, keyword: 24, keywords: 12 };

// Ids are made by the page, so that a request sent again after a dropped connection makes nothing
// twice. A box's is short, as its label's QR code carries it; a photo's is long, as its address is
// all it takes to see it (an <img> can't send a session), so it must be one no one could guess.
export const ID_LENGTH = { box: 10, item: 12, photo: 24 };
export const BOX_ID = /^[a-z0-9]{10}$/;
export const ITEM_ID = /^[a-z0-9]{12}$/;
export const PHOTO_ID = /^[a-z0-9]{24}$/;
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
export function newId(n) {
  let id = '';
  while (id.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 252 && id.length < n) id += ALPHABET[b % 36];   // 252 = 7 × 36, so every character is as likely
    }
  }
  return id;
}

// Photos are shrunk on the phone before they go up, as JPEGs: a photo at most PHOTO_EDGE pixels on
// its long side, plenty to tell what something is and read its label, and a thumbnail for the lists.
// The limits are characters of base64, well above what those sizes come to.
export const PHOTO_EDGE = 1600;
export const THUMB_EDGE = 360;
export const MAX_PHOTO = 1600000;   // about 1.2 MB of JPEG; a photo is usually 200 to 400 kB
export const MAX_THUMB = 120000;
export const MAX_FOUND = 20;        // items Claude may find in one photo of several things

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const isText = (s, max) => typeof s === 'string' && s.length <= max;
const isOptText = (s, max) => s == null || isText(s, max);

// A line of text as it is stored: one line, spaces squeezed, cut to `max`
export const tidy = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
// A note keeps its lines
export const tidyNote = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, LIMITS.note);

// Search words, from a list or from what the person typed: split at commas, 、, semicolons or new
// lines, tidied, without repeats, at most LIMITS.keywords of them
export function keywordsOf(x) {
  const words = Array.isArray(x) ? x : String(x ?? '').split(/[,，、;；\n]+/);
  const seen = new Set(), out = [];
  for (const w of words) {
    const k = tidy(w, LIMITS.keyword);
    if (k && !seen.has(k.toLowerCase())) { seen.add(k.toLowerCase()); out.push(k); }
    if (out.length >= LIMITS.keywords) break;
  }
  return out;
}

// What the page sends for a box: { id?, code, name, kind, room, note }. '' when fine, else why not.
export function checkBox(x, needId) {
  if (!x || typeof x !== 'object') return 'bad input';
  if (needId && !(typeof x.id === 'string' && BOX_ID.test(x.id))) return 'bad id';
  if (!isText(x.code, LIMITS.code) || !tidy(x.code, LIMITS.code)) return 'bad_code';
  if (!isOptText(x.name, LIMITS.name) || !isOptText(x.room, LIMITS.room) || !isOptText(x.note, LIMITS.note)) return 'too_long';
  if (!Object.hasOwn(KINDS, x.kind)) return 'bad kind';
  return '';
}

// What the page sends for an item: { id?, box?, name?, keywords?, note? }. A new item needs an id;
// a change can send only the fields that change. `box` is a box's id, or null for none.
export function checkItem(x, needId) {
  if (!x || typeof x !== 'object') return 'bad input';
  if (needId && !(typeof x.id === 'string' && ITEM_ID.test(x.id))) return 'bad id';
  if (x.box !== undefined && x.box !== null && !(typeof x.box === 'string' && BOX_ID.test(x.box))) return 'bad box';
  if (!isOptText(x.name, LIMITS.name) || !isOptText(x.note, LIMITS.note)) return 'too_long';
  if (x.keywords != null && !(Array.isArray(x.keywords) && x.keywords.length <= 50 && x.keywords.every((k) => isText(k, 200)))) return 'bad keywords';
  return '';
}

// A photo taken into a box: { photo, item, box, image, thumb, many }. `image` and `thumb` are base64
// JPEGs; `item` is the id the first thing Claude finds in it takes; `many` says it shows several.
export function checkShot(x) {
  if (!x || typeof x !== 'object') return 'bad input';
  if (!(typeof x.photo === 'string' && PHOTO_ID.test(x.photo))) return 'bad photo id';
  if (!(typeof x.item === 'string' && ITEM_ID.test(x.item))) return 'bad item id';
  if (x.box !== null && !(typeof x.box === 'string' && BOX_ID.test(x.box))) return 'bad box';
  if (!isText(x.image, MAX_PHOTO) || !BASE64.test(x.image)) return 'bad image';
  if (!isText(x.thumb, MAX_THUMB) || !BASE64.test(x.thumb)) return 'bad thumb';
  if (typeof x.many !== 'boolean') return 'bad many';
  return '';
}

// A photo to name again: { image }
export function checkImage(x) {
  if (!x || typeof x !== 'object' || !isText(x.image, MAX_PHOTO) || !BASE64.test(x.image)) return 'bad image';
  return '';
}
