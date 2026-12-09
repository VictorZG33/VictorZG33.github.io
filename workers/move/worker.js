// Cloudflare Worker behind 装箱单 Packing List, the private page at wentaoz.com/move/ for packing to move
// house: each thing packed is photographed into a box, Claude names it, and a search finds it again,
// with its photo and its box. It answers only someone signed in with an account of 闲聊 Small Talk:
// the accounts and their sessions are the claude-chat Worker's, in its Accounts object, which this
// Worker is bound to (see wrangler.toml), so the name and the password are the same. Each user's
// boxes are their own, kept in an Inventory object of theirs (inventory.js).
//
// With a session's token in "Authorization: Bearer <token>", from Small Talk's POST /login:
//   GET    /             -> { boxes, items, photos }: everything but the photos themselves, which are at
//                           <photos><id>.jpg, and the thumbnails at <photos><id>-s.jpg
//   POST   /boxes        { id, code, name, kind, room, note } -> { box } | 409 code_taken
//   PUT    /boxes/:id    { code, name, kind, room, note } -> { box } | 404 | 409 code_taken
//   DELETE /boxes/:id    -> 204 | 409 not_empty
//   POST   /shots        { photo, item, box, image, thumb, many } -> { items }: the photo kept, with what
//                         Claude found in it, one thing or, with `many`, several; an item it couldn't
//                         name has status 'failed' and the reason in `info`
//   POST   /items        { id, box, name, keywords, note } -> { item }: a thing typed in, without a photo
//   PUT    /items/:id    { box?, name?, keywords?, note? } -> { item } | 404
//   DELETE /items/:id    -> 204, its photo going too unless another thing found in it remains
//   POST   /items/:id/look -> { name, keywords, note }: what Claude now sees in the item's photo, for the
//                         page to fill in; nothing is changed | 422 { error } when it gives no name
// and, without a session, as an <img> asks:
//   GET    /p/:object/:photo.jpg, /p/:object/:photo-s.jpg -> a photo, or its thumbnail
//
// A photo's address is all it takes to see it, as an <img> can't send a token: the object's id is
// 64 hex digits and the photo's 24 random characters, so no one finds one without being given it.

import { checkBox, checkItem, checkShot } from '../../move/move.js';

export { Inventory } from './inventory.js';

const ORIGINS = ['https://wentaoz.com', 'https://www.wentaoz.com'];
const BOXES = /^\/boxes\/([a-z0-9]{10})$/;
const ITEMS = /^\/items\/([a-z0-9]{12})(\/look)?$/;
const PHOTOS = /^\/p\/([0-9a-f]{64})\/([a-z0-9]{24})(-s)?\.jpg$/;
const MAX_BODY = 2000000;   // characters: a photo and its thumbnail in base64, and a little more

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// A session is kept by the hash of its token, as Small Talk's Worker makes it
const sha256 = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const tokenOf = (request) => ((request.headers.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{20,100})$/) || [])[1] || '';

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    // DEV_ORIGINS (comma-separated) lets a local copy of the page talk to `wrangler dev`
    const allowed = ORIGINS.includes(origin) || (env.DEV_ORIGINS || '').split(',').includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const json = (status, body) => Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
    const fail = (status, error) => json(status, { error });
    const done = () => new Response(null, { status: 204, headers: cors });
    // What the user's object answered: its error as a status, or `ok` with what it gave
    const answer = (r, ok) => (r && r.error ? fail({ not_found: 404, code_taken: 409, not_empty: 409, item_taken: 409 }[r.error] || 400, r.error) : ok(r));

    const { method } = request;
    if (method === 'OPTIONS') return done();
    const { pathname } = new URL(request.url);

    // Photos, for <img>s, which send no Origin and no token: the address is the key
    const p = pathname.match(PHOTOS);
    if (p) {
      if (method !== 'GET' && method !== 'HEAD') return fail(405, 'GET only');
      let inventory;
      try { inventory = env.INVENTORY.get(env.INVENTORY.idFromString(p[1])); } catch { return fail(404, 'not found'); }
      const jpeg = await inventory.photo(p[2], !!p[3]);
      if (!jpeg) return fail(404, 'not found');
      return new Response(method === 'HEAD' ? null : jpeg, { headers: {
        ...cors, 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.byteLength), 'Cache-Control': 'private, max-age=31536000, immutable' } });
    }

    // Browsers send Origin on every cross-site request, so other websites can't use the Worker.
    // Scripts can fake it, which is what the accounts are for.
    if (!allowed) return fail(403, 'origin not allowed');
    const token = tokenOf(request);
    if (!token) return fail(401, 'bad_session');
    const accounts = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
    let me;
    try { me = await accounts.session(await sha256(token)); } catch { return fail(503, 'accounts_unreachable'); }
    if (!me) return fail(401, 'bad_session');
    // Named after the user's Small Talk store, which a closed account never hands on to a new one of the same name
    const objectId = env.INVENTORY.idFromName('move:' + me.store);
    const inventory = env.INVENTORY.get(objectId);

    let x = null;
    if (method === 'POST' || method === 'PUT') {
      const text = await request.text();
      if (text.length > MAX_BODY) return fail(413, 'too_big');
      try { x = text ? JSON.parse(text) : {}; } catch { return fail(400, 'bad json'); }
    }

    if (pathname === '/') {
      if (method !== 'GET') return fail(405, 'GET only');
      const photos = `${new URL(request.url).origin}/p/${objectId.toString()}/`;
      return new Response(await inventory.all(photos), { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    if (pathname === '/boxes') {
      if (method !== 'POST') return fail(405, 'POST only');
      const problem = checkBox(x, true);
      if (problem) return fail(400, problem);
      return answer(await inventory.addBox(x), (r) => json(200, r));
    }
    const b = pathname.match(BOXES);
    if (b) {
      if (method === 'DELETE') return answer(await inventory.dropBox(b[1]), done);
      if (method !== 'PUT') return fail(405, 'PUT or DELETE only');
      const problem = checkBox(x, false);
      if (problem) return fail(400, problem);
      return answer(await inventory.editBox(b[1], x), (r) => json(200, r));
    }

    if (pathname === '/shots') {
      if (method !== 'POST') return fail(405, 'POST only');
      const problem = checkShot(x);
      if (problem) return fail(400, problem);
      // Naming costs, so it is counted: past the limit the photo is still kept, unnamed, to be named later
      let ask = true;
      if (env.LOOK_LIMIT) ({ success: ask } = await env.LOOK_LIMIT.limit({ key: me.id }));
      return answer(await inventory.shot(x, me.id, ask, ask ? '' : 'rate_limited'), (r) => json(200, r));
    }

    if (pathname === '/items') {
      if (method !== 'POST') return fail(405, 'POST only');
      const problem = checkItem(x, true);
      if (problem) return fail(400, problem);
      return answer(await inventory.addItem(x), (r) => json(200, r));
    }
    const i = pathname.match(ITEMS);
    if (i) {
      if (i[2]) {
        if (method !== 'POST') return fail(405, 'POST only');
        if (env.LOOK_LIMIT && !(await env.LOOK_LIMIT.limit({ key: me.id })).success) return fail(429, 'rate_limited');
        const r = await inventory.lookAgain(i[1], me.id);
        return r.error === 'not_found' ? fail(404, r.error) : r.error ? json(422, r) : json(200, r);
      }
      if (method === 'DELETE') return answer(await inventory.dropItem(i[1]), done);
      if (method !== 'PUT') return fail(405, 'PUT or DELETE only');
      const problem = checkItem(x, false);
      if (problem) return fail(400, problem);
      return answer(await inventory.editItem(i[1], x), (r) => json(200, r));
    }

    return fail(404, 'not found');
  },
};
