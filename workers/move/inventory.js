// One user's boxes, the things in them and their photos, for the Worker in worker.js: a SQLite-backed
// Durable Object of their own, the kind the Workers free plan offers. A row per box in `boxes`, per
// thing in `items`, and per photo in `photos`, the photo and its thumbnail as JPEG bytes.
//
// A photo is named here, not in the Worker (see `shot`): a Worker's work ends when the page's
// connection does, while an object asking something of another server stays up until it has the
// answer, so a phone that loses its signal right after taking a photo still finds it named.
//
// A Durable Object runs one call at a time and nothing between a check and its write waits, so two
// requests can't both take a box's code or both store a photo.

import { DurableObject } from 'cloudflare:workers';
import { identify, Unnamed } from './identify.js';
import { KINDS, LIMITS, newId, ID_LENGTH, tidy, tidyNote, keywordsOf } from '../../move/move.js';

// A photo still being named after this long has lost its request, as when a new deployment restarted
// the object: it is marked failed, so the page offers to name it again
const STUCK = 3 * 60 * 1000;

// base64 to bytes and back, with the runtime's own functions where it has them
const bytesOf = (b64) => {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const base64Of = (buf) => {
  const bytes = new Uint8Array(buf);
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

const BOX_COLUMNS = 'id, code, name, kind, room, note, created, updated';
const ITEM_COLUMNS = 'id, box, photo, name, keywords, note, status, info, ord, created, updated';
const itemOf = (row) => ({ ...row, keywords: JSON.parse(row.keywords || '[]') });

export class Inventory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS boxes (id TEXT PRIMARY KEY, code TEXT NOT NULL COLLATE NOCASE UNIQUE, name TEXT NOT NULL,
      kind TEXT NOT NULL, room TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
    // `status` is '' for a named item, 'pending' while Claude looks, 'failed' when it gave no name, with
    // why in `info`; for a named one, `info` is what Claude thought worth checking, if anything. The
    // things found in one photo share its `created` and keep the order Claude listed them in, `ord`.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, box TEXT, photo TEXT, name TEXT NOT NULL, keywords TEXT NOT NULL,
      note TEXT NOT NULL, status TEXT NOT NULL, info TEXT NOT NULL, ord INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS items_box ON items (box)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS items_photo ON items (photo)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, full BLOB NOT NULL, thumb BLOB NOT NULL, created INTEGER NOT NULL)');
    this.naming = new Map();   // photo id -> the promise of its naming, while Claude looks
  }

  #box(id) { return this.sql.exec(`SELECT ${BOX_COLUMNS} FROM boxes WHERE id = ?`, id).toArray()[0] || null; }
  #item(id) { const row = this.sql.exec(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?`, id).toArray()[0]; return row ? itemOf(row) : null; }
  #itemsOf(photo) { return this.sql.exec(`SELECT ${ITEM_COLUMNS} FROM items WHERE photo = ? ORDER BY ord`, photo).toArray().map(itemOf); }
  #codeTaken(code, id) { return this.sql.exec('SELECT 1 FROM boxes WHERE code = ? AND id != ?', code, id).toArray().length > 0; }

  // Everything but the photos, as the JSON the Worker sends: { boxes, items, photos }, `photos` being
  // where the photos are (the Worker's address for this object's)
  all(photos) {
    const cutoff = Date.now() - STUCK;
    for (const row of this.sql.exec("SELECT id, photo FROM items WHERE status = 'pending' AND updated < ?", cutoff).toArray()) {
      if (!this.naming.has(row.photo)) this.sql.exec("UPDATE items SET status = 'failed', info = 'interrupted' WHERE id = ?", row.id);
    }
    const boxes = this.sql.exec(`SELECT ${BOX_COLUMNS} FROM boxes`).toArray();
    const items = this.sql.exec(`SELECT ${ITEM_COLUMNS} FROM items ORDER BY created DESC, ord`).toArray().map(itemOf);
    return JSON.stringify({ boxes, items, photos });
  }

  // ---------- boxes ----------
  // A new box; the same id sent again gets the box it made. { box } or { error }.
  addBox(x) {
    const had = this.#box(x.id);
    if (had) return { box: had };
    const code = tidy(x.code, LIMITS.code);
    if (this.#codeTaken(code, x.id)) return { error: 'code_taken' };
    const now = Date.now();
    this.sql.exec('INSERT INTO boxes (id, code, name, kind, room, note, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      x.id, code, tidy(x.name, LIMITS.name), x.kind, tidy(x.room, LIMITS.room), tidyNote(x.note), now, now);
    return { box: this.#box(x.id) };
  }

  editBox(id, x) {
    if (!this.#box(id)) return { error: 'not_found' };
    const code = tidy(x.code, LIMITS.code);
    if (this.#codeTaken(code, id)) return { error: 'code_taken' };
    this.sql.exec('UPDATE boxes SET code = ?, name = ?, kind = ?, room = ?, note = ?, updated = ? WHERE id = ?',
      code, tidy(x.name, LIMITS.name), Object.hasOwn(KINDS, x.kind) ? x.kind : 'carton', tidy(x.room, LIMITS.room), tidyNote(x.note), Date.now(), id);
    return { box: this.#box(id) };
  }

  // Only an empty box goes, so nothing in it is lost track of
  dropBox(id) {
    if (!this.#box(id)) return { error: 'not_found' };
    if (this.sql.exec('SELECT 1 FROM items WHERE box = ? LIMIT 1', id).toArray().length) return { error: 'not_empty' };
    this.sql.exec('DELETE FROM boxes WHERE id = ?', id);
    return {};
  }

  // ---------- items ----------
  // One typed in, without a photo, such as 冬季衣服 for a box of clothes
  addItem(x) {
    const had = this.#item(x.id);
    if (had) return { item: had };
    if (x.box && !this.#box(x.box)) return { error: 'no_box' };
    const name = tidy(x.name, LIMITS.name);
    if (!name) return { error: 'no_name' };
    const now = Date.now();
    this.sql.exec(`INSERT INTO items (id, box, photo, name, keywords, note, status, info, ord, created, updated) VALUES (?, ?, NULL, ?, ?, ?, '', '', 0, ?, ?)`,
      x.id, x.box || null, name, JSON.stringify(keywordsOf(x.keywords)), tidyNote(x.note), now, now);
    return { item: this.#item(x.id) };
  }

  // Changes the fields sent. A name given by hand ends a failed or unfinished naming, and with a new
  // name, what Claude said to check about the old one goes.
  editItem(id, x) {
    const it = this.#item(id);
    if (!it) return { error: 'not_found' };
    if (x.box !== undefined && x.box !== null && !this.#box(x.box)) return { error: 'no_box' };
    const name = x.name !== undefined ? tidy(x.name, LIMITS.name) : it.name;
    const byHand = x.name !== undefined && name && (name !== it.name || it.status);
    this.sql.exec('UPDATE items SET box = ?, name = ?, keywords = ?, note = ?, status = ?, info = ?, updated = ? WHERE id = ?',
      x.box !== undefined ? x.box : it.box, name,
      JSON.stringify(x.keywords !== undefined ? keywordsOf(x.keywords) : it.keywords),
      x.note !== undefined ? tidyNote(x.note) : it.note,
      byHand ? '' : it.status, byHand ? '' : it.info, Date.now(), id);
    return { item: this.#item(id) };
  }

  // An item goes, and its photo with it unless another thing found in the same photo still has it
  dropItem(id) {
    const it = this.#item(id);
    if (!it) return {};
    this.sql.exec('DELETE FROM items WHERE id = ?', id);
    if (it.photo && !this.sql.exec('SELECT 1 FROM items WHERE photo = ? LIMIT 1', it.photo).toArray().length) {
      this.sql.exec('DELETE FROM photos WHERE id = ?', it.photo);
    }
    return {};
  }

  // A photo's JPEG bytes, or its thumbnail's; null if there is none
  photo(id, small) {
    const row = this.sql.exec(`SELECT ${small ? 'thumb' : 'full'} AS jpeg FROM photos WHERE id = ?`, id).toArray()[0];
    return row ? row.jpeg : null;
  }

  // A photo as base64, for Claude to look at again
  photoBase64(id) {
    const bytes = this.photo(id, false);
    return bytes ? base64Of(bytes) : null;
  }

  // ---------- photos taken into a box ----------
  // Keeps the photo with an item for it, still unnamed, then asks Claude what it shows and names the
  // item, adding one for each other thing found when the photo is of several. Answers { items }, the
  // items of that photo, once named; or { error }. The same photo sent again, as by a page whose
  // request may not have got here, is kept once and named once: it gets the items it made, waiting
  // for their naming if that is still going on. `ask` false skips Claude, the item marked failed with
  // `why`, as when the user has taken photos faster than the rate limit lets them be named.
  async shot(x, user, ask = true, why = '') {
    if (this.sql.exec('SELECT 1 FROM photos WHERE id = ?', x.photo).toArray().length) {
      if (this.naming.has(x.photo)) return this.naming.get(x.photo);
      const items = this.#itemsOf(x.photo);
      // Its naming was lost (the object restarted, say): ask again, the photo being here
      if (ask && items.length === 1 && items[0].status === 'pending') return this.#name(x.photo, items[0].id, x.image, x.many, user);
      return { items };
    }
    if (x.box && !this.#box(x.box)) return { error: 'no_box' };
    if (this.#item(x.item)) return { error: 'item_taken' };
    const now = Date.now();
    this.sql.exec('INSERT INTO photos (id, full, thumb, created) VALUES (?, ?, ?, ?)', x.photo, bytesOf(x.image), bytesOf(x.thumb), now);
    this.sql.exec(`INSERT INTO items (id, box, photo, name, keywords, note, status, info, ord, created, updated) VALUES (?, ?, ?, '', '[]', '', ?, ?, 0, ?, ?)`,
      x.item, x.box || null, x.photo, ask ? 'pending' : 'failed', ask ? '' : why, now, now);
    if (!ask) return { items: this.#itemsOf(x.photo) };
    return this.#name(x.photo, x.item, x.image, x.many, user);
  }

  // What Claude now sees in an item's photo, as { name, keywords, note }, for the page to fill in;
  // nothing is changed. { error } with why when there is no answer.
  async lookAgain(id, user) {
    const it = this.#item(id);
    if (!it) return { error: 'not_found' };
    const image = it.photo && this.photoBase64(it.photo);
    if (!image) return { error: 'no_photo' };
    let r;
    try {
      r = await identify(this.env, image, false);
    } catch (e) {
      if (!(e instanceof Unnamed)) return { error: 'upstream' };
      this.#spend(user, e.cost);
      return { error: e.reason };
    }
    this.#spend(user, r.cost);
    if (!r.items.length) return { error: 'nothing:' + r.note };
    return { ...r.items[0], note: r.note };
  }

  // Starts the naming, which goes on whatever becomes of the request that started it, and answers
  // when it is done
  #name(photo, item, image, many, user) {
    const run = this.#identify(photo, item, image, many, user).finally(() => this.naming.delete(photo));
    this.naming.set(photo, run);
    this.ctx.waitUntil(run);
    return run;
  }

  async #identify(photo, item, image, many, user) {
    let found = [], note = '', failed = '';
    try {
      const r = await identify(this.env, image, many);
      this.#spend(user, r.cost);
      found = r.items;
      note = r.note;
      if (!found.length) failed = 'nothing:' + note;
    } catch (e) {
      if (e instanceof Unnamed) {
        if (e.cost) this.#spend(user, e.cost);
        failed = e.reason;
      } else {
        failed = 'upstream';
      }
    }
    // The item may have been deleted meanwhile, or named by hand, or moved to another box
    const it = this.#item(item);
    if (it && it.status === 'pending') {
      const now = Date.now();
      if (failed) {
        this.sql.exec("UPDATE items SET status = 'failed', info = ?, updated = ? WHERE id = ?", failed, now, item);
      } else {
        const [first, ...rest] = found;
        this.sql.exec("UPDATE items SET name = ?, keywords = ?, status = '', info = ?, updated = ? WHERE id = ?",
          first.name, JSON.stringify(first.keywords), note, now, item);
        rest.forEach((x, i) => {
          this.sql.exec(`INSERT INTO items (id, box, photo, name, keywords, note, status, info, ord, created, updated) VALUES (?, ?, ?, ?, ?, '', '', '', ?, ?, ?)`,
            newId(ID_LENGTH.item), it.box, photo, x.name, JSON.stringify(x.keywords), i + 1, it.created, now);
        });
      }
    }
    return { items: this.#itemsOf(photo) };
  }

  // What Claude cost goes on the user's month, beside their Small Talk replies; a failure to count it
  // doesn't fail the naming
  #spend(user, cost) {
    if (!cost || !this.env.ACCOUNTS) return;
    const accounts = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
    this.ctx.waitUntil(Promise.resolve(accounts.spend(user, cost, 0, 0)).catch(() => {}));
  }
}
