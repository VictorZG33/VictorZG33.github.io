// The saved conversations of 闲聊 Small Talk, for the Worker in worker.js. Each user's live in a
// SQLite-backed Durable Object of their own, the kind the Workers free plan offers: a row per
// conversation in `chats`, a row per message in `messages`, a row per file they uploaded in `files`,
// which is how the Worker tells their files from anyone else's, and in `copies` a copy of each PDF,
// for the page's reader, as the Files API gives none back.
//
// Claude's replies are asked for here too, and read to their end whatever happens to the page that
// asked: a phone that loses its signal, or puts the page away, asks for the rest of the same reply
// once it can, from where it had got to. See `ask` below. While one comes, Claude can look through
// the user's other conversations here, and only theirs (`#tool`).
//
// A conversation only ever grows at the end or loses turns from the end (see chat/index.html), so a
// save says how many of the stored messages stay and which follow them. Each save also names the
// version it builds on, and one made from an older copy is refused with the current version, so two
// devices can't overwrite each other's turns. A Durable Object runs one call at a time, and nothing
// in a call waits, so no save can slip in between the check and the write.

import { DurableObject } from 'cloudflare:workers';
import Anthropic from '@anthropic-ai/sdk';
import { buildChatRequest, checkChatInput, costOf, keepable, addUsage, MAX_TOOL_ROUNDS } from '../../chat/chat.js';

// The files a user's messages carry
export const filesIn = (messages) => [...new Set(messages.flatMap((m) => m.role === 'user' && Array.isArray(m.content) ? m.content : [])
  .filter((b) => b.source && b.source.type === 'file').map((b) => b.source.file_id))];

// An answer for the Worker to pass on: an error, or an API error with the API's status and message
const answer = (status, error) => Response.json({ error }, { status });
export const apiAnswer = (e) => {
  const api = e instanceof Anthropic.APIError;
  return answer(api && e.status ? e.status : 502, api ? e.error?.error?.message || e.message : 'upstream error');
};

const REPLY_ID = /^[a-z0-9]{6,32}$/;
const KEEP_REPLY = 24 * 60 * 60 * 1000;   // how long a reply's lines are kept, for a page that comes back late
const SAVE_EVERY = 5000;                   // ms between saves of a reply's new lines while it comes
const BEAT = 15000;                        // a blank line after this long without any, as a quiet connection can be cut
// The status of an error the API reports partway through a reply, by its type
const STATUS = { invalid_request_error: 400, authentication_error: 401, permission_error: 403, not_found_error: 404,
  request_too_large: 413, rate_limit_error: 429, api_error: 500, overloaded_error: 529 };
const encoder = new TextEncoder();
const READ_LIMIT = 24000, READ_EACH = 6000;   // characters of a conversation Claude reads at a time, and of one message in it
// A day and time in the user's time zone, which the page sends: 2026-11-30, or 2026-11-30 21:04
function dater(tz) {
  let zone = 'UTC';
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); zone = tz; } catch {}
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return (t, withTime) => (t ? day.format(t) + (withTime ? ' ' + time.format(t) : '') : 'unknown');
}
const lowered = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());   // as SQLite's lower() does, letters A to Z only

// The words of a message a search looks in: what the user wrote and the names of their files, and
// Claude's replies; not the thinking, the time notes or the search results
function wordsOf(m) {
  if (!m || m.role === 'system') return '';
  const files = Array.isArray(m.files) ? m.files.map((f) => (f && f.name) || '').join(' ') : '';
  const text = typeof m.content === 'string' ? m.content
    : Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('') : '';
  return (files ? files + ' ' + text : text).slice(0, 20000);
}
const INDEX_EACH = 25;   // older messages given their words per call: a few at a time, each call staying light

export class ChatStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL, size INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS messages (chat TEXT NOT NULL, i INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (chat, i))');
    // Added after the first deploy: a conversation's own effort, '' for its model's. SQLite has no
    // ADD COLUMN IF NOT EXISTS, so this fails, harmlessly, once the column is there.
    try { this.sql.exec("ALTER TABLE chats ADD COLUMN effort TEXT NOT NULL DEFAULT ''"); } catch {}
    this.sql.exec('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, added INTEGER NOT NULL)');
    // Added for search: a message's words (wordsOf), filled in for older messages a few at a time
    try { this.sql.exec('ALTER TABLE messages ADD COLUMN words TEXT'); } catch {}
    // Added for the reader: each PDF in parts of a megabyte
    this.sql.exec('CREATE TABLE IF NOT EXISTS copies (file TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file, part))');
    // Added for replies that outlast a lost connection: each reply, and its lines in parts
    this.sql.exec('CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, started INTEGER NOT NULL, state TEXT NOT NULL, lines INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS reply_lines (reply TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (reply, n))');
    this.replies = new Map();   // the replies this object has in memory: id -> { lines, state, saved, parts, waiting, stream, started, stopped }
  }

  // ---------- replies ----------
  // A reply is asked of Claude here, not in the Worker: a Worker's work ends when the page's
  // connection does, while an object asking something of another server stays up until it has its
  // answer (up to 15 minutes), however the page fares. Its events come as newline-delimited JSON,
  // a line each, as BetaMessageStream.fromReadableStream() on the page reads them; they are kept in
  // memory, and saved every few seconds, for a page that has lost its connection to ask for the
  // rest, from the line it had got to, and for a day, for one that comes back late. A reply that
  // fails partway ends with a line { type: 'error', error: { type, message }, status }. What a reply
  // cost goes on its user's month when it ends.

  // `text` is what the page sent: { model, effort, messages, reply }, `reply` the id it gave this
  // reply. The same id asked for again, as by a page whose request may not have got here, gets
  // the same reply: Claude is asked once.
  async ask(text, user) {
    let input;
    try { input = JSON.parse(text); } catch { return answer(400, 'bad json'); }
    const problem = checkChatInput(input);
    if (problem) return answer(400, problem);
    const id = typeof input.reply === 'string' && REPLY_ID.test(input.reply) ? input.reply : crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    if (this.#reply(id)) return this.follow(id, 0);
    // Only files of the user's own: the Files API would read anyone's
    const ids = filesIn(input.messages);
    if (ids.length && !this.owns(ids)) return answer(403, 'not_your_file');
    this.#tidy();
    const client = new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY }), stream = client.beta.messages.stream(buildChatRequest(input));
    try {
      await stream.withResponse();   // an API error (a bad key, an overload) is answered as such, before any line
    } catch (e) {
      return apiAnswer(e);
    }
    if (this.#reply(id)) { stream.abort(); return this.follow(id, 0); }   // asked twice at once: the first one stays
    const r = { lines: [], state: 'running', saved: 0, parts: 0, waiting: new Set(), client, stream, started: Date.now(), stopped: false };
    this.replies.set(id, r);
    this.sql.exec('INSERT INTO replies (id, started, state, lines) VALUES (?, ?, ?, 0)', id, r.started, r.state);
    this.ctx.waitUntil(this.#run(id, r, input, user));
    return this.follow(id, 0);
  }

  // A reply's lines from line `from` on, as they come, until it ends; 404 for one this user hasn't
  async follow(id, from = 0) {
    const r = this.#reply(id);
    if (!r) return answer(404, 'no_reply');
    let at = Math.max(0, Math.min(Math.floor(Number(from)) || 0, r.lines.length)), wake = null, beat = null;
    const quiet = () => { clearTimeout(beat); if (wake) r.waiting.delete(wake); wake = null; };
    const body = new ReadableStream({
      type: 'bytes',
      async pull(controller) {
        for (;;) {
          if (at < r.lines.length) {
            const out = r.lines.slice(at).join('\n') + '\n';
            at = r.lines.length;
            controller.enqueue(encoder.encode(out));
            return;
          }
          if (r.state !== 'running') { controller.close(); return; }
          const beaten = await new Promise((ok) => {
            wake = () => ok(false);
            r.waiting.add(wake);
            beat = setTimeout(() => ok(true), BEAT);
          });
          quiet();
          if (beaten) { controller.enqueue(encoder.encode('\n')); return; }
        }
      },
      cancel: quiet,
    });
    return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
  }

  // The page's stop button: the reply ends here, and stops costing
  stopReply(id) {
    const r = this.replies.get(id);
    if (r && r.state === 'running' && r.stream) { r.stopped = true; r.stream.abort(); }
  }

  // A reply the page has kept in its conversation, and needs no more
  forgetReply(id) {
    this.stopReply(id);
    this.replies.delete(id);
    this.sql.exec('DELETE FROM reply_lines WHERE reply = ?', id);
    this.sql.exec('DELETE FROM replies WHERE id = ?', id);
  }

  // A reply in memory, or read back from storage, as after this object was restarted; null if none
  #reply(id) {
    let r = this.replies.get(id);
    if (r) return r;
    const row = this.sql.exec('SELECT started, state FROM replies WHERE id = ?', id).toArray()[0];
    if (!row) return null;
    const parts = this.sql.exec('SELECT data FROM reply_lines WHERE reply = ? ORDER BY n', id).toArray();
    r = { lines: parts.flatMap((p) => p.data.split('\n')), state: row.state, saved: 0, parts: parts.length, waiting: new Set(), stream: null, started: row.started, stopped: false };
    r.saved = r.lines.length;
    this.replies.set(id, r);
    // One still coming when this object stopped is lost with the connection it was coming on
    if (r.state === 'running') {
      r.state = 'lost';
      r.lines.push(JSON.stringify({ type: 'error', error: { type: 'lost', message: 'the reply was cut off on the server' }, status: 502 }));
      this.#save(id, r);
    }
    return r;
  }

  // Reads a reply to its end, line by line, saving as it goes; then puts what it cost on the user's
  // month. When Claude asks for one of the tools that look through the user's other conversations,
  // they are looked up here, and the reply goes on in a request of its own, with the results; the
  // page gets one reply all the same: the requests' events follow on, with the results between them
  // as a block of the page's own (see toApi in chat/chat.js), and the reply ends with the usage of
  // them all. After MAX_TOOL_ROUNDS of them, Claude answers without tools.
  async #run(id, r, input, user) {
    const req = buildChatRequest(input);
    let messages = req.messages, offset = 0, usage = null, cost = 0, searches = 0, end = null, seen = null, last = null;
    const saving = setInterval(() => this.#save(id, r), SAVE_EVERY);
    try {
      for (let round = 0; ; round++) {
        if (round) r.stream = r.client.beta.messages.stream({ ...req, messages, ...(round >= MAX_TOOL_ROUNDS ? { tool_choice: { type: 'none' } } : {}) });
        r.stream.on('streamEvent', (e, snapshot) => { seen = snapshot; });
        for await (const event of r.stream) {
          if (event.type === 'message_start') { if (!round) this.#push(r, JSON.stringify(event)); }
          else if (event.type === 'message_delta') end = event;
          else if (event.type !== 'message_stop') this.#push(r, JSON.stringify(offset && typeof event.index === 'number' ? { ...event, index: event.index + offset } : event));
        }
        const msg = last = await r.stream.finalMessage();
        seen = null;
        usage = addUsage(usage, msg.usage);
        cost += costOf(input.model, msg.usage) || 0;
        searches += (msg.usage.server_tool_use && msg.usage.server_tool_use.web_search_requests) || 0;
        if (r.stopped) throw new Error('stopped');   // stopped between two requests
        const calls = msg.content.filter((b) => b.type === 'tool_use');
        if (msg.stop_reason !== 'tool_use' || !calls.length) break;
        const answers = calls.map((c) => [c, this.#tool(c, input)]);
        const block = {
          type: 'tool_results',
          results: answers.map(([c, a]) => ({ type: 'tool_result', tool_use_id: c.id, content: a.text, ...(a.error ? { is_error: true } : {}) })),
          seen: Object.fromEntries(answers.map(([c, a]) => [c.id, a.seen])),
          usage: msg.usage,
        };
        const at = offset + msg.content.length;
        this.#push(r, JSON.stringify({ type: 'content_block_start', index: at, content_block: block }));
        this.#push(r, JSON.stringify({ type: 'content_block_stop', index: at }));
        offset = at + 1;
        messages = messages.concat([{ role: 'assistant', content: JSON.parse(JSON.stringify(keepable(msg.content))) }, { role: 'user', content: block.results }]);
      }
      end = end || { type: 'message_delta', delta: { stop_reason: last.stop_reason, stop_sequence: last.stop_sequence ?? null }, usage: {} };
      this.#push(r, JSON.stringify({ ...end, usage: { ...end.usage, ...usage } }));
      this.#push(r, JSON.stringify({ type: 'message_stop' }));
      r.state = 'done';
    } catch (e) {
      // Stopped by the page; cut off on the way from the API; or an error the API sent partway
      const cut = !(e instanceof Anthropic.APIError) || e instanceof Anthropic.APIConnectionError;
      const kind = r.stopped ? 'stopped' : cut ? 'connection_error' : e.error?.error?.type || 'api_error';
      r.state = r.stopped ? 'stopped' : 'failed';
      this.#push(r, JSON.stringify({ type: 'error', error: { type: kind, message: r.stopped ? 'stopped' : cut ? String((e && e.message) || e) : e.error?.error?.message || e.message },
        status: r.stopped ? 499 : cut ? 502 : e.status || STATUS[kind] || 502 }));
    } finally {
      clearInterval(saving);
      this.#save(id, r);
      this.#wake(r);
    }
    // What it cost: each request by its usage, and one stopped partway as far as it got
    const u = seen && seen.usage;
    if (u) {
      cost += costOf(input.model, u) || 0;
      searches += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
    }
    if (usage || u) await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts')).spend(user, cost, searches, 1).catch(() => {});
  }

  // What Claude asked of the user's other conversations: { text } for it, and `seen`, what the page
  // shows of it. Never the conversation the reply is in, which Claude has already.
  #tool(call, input) {
    const here = typeof input.chat === 'string' ? input.chat : '', q = (call && call.input) || {}, when = dater(input.tz);
    if (call.name === 'search_conversations') {
      const terms = String(q.query || '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
      if (!terms.length) return { text: 'Give some words to look for.', error: true, seen: { query: '', found: 0 } };
      const hits = this.find(terms, here);
      return {
        text: hits.length ? hits.map((h) => [`id: ${h.id}`, `title: ${h.title}`, `date: ${when(h.updated)}`, h.snippet && `snippet: ${h.snippet}`].filter(Boolean).join('\n')).join('\n\n')
          : `No other conversation has ${terms.map((t) => `"${t}"`).join(' and ')} in it.`,
        seen: { query: terms.join(' '), found: hits.length },
      };
    }
    if (call.name === 'read_conversation') {
      const id = String(q.id || ''), chat = id && id !== here ? this.read(id) : null;
      if (!chat) return { text: id && id === here ? 'That is this conversation, which you have already.' : `No conversation has the id "${id}".`, error: true, seen: { id } };
      const from = Math.max(0, Math.floor(Number(q.from)) || 0), out = [`title: ${chat.title}`, `last message: ${when(chat.updated, true)}`, ''];
      let size = 0, next = -1;
      for (let i = from; i < chat.messages.length; i++) {
        const m = chat.messages[i];
        if (m.role === 'system') continue;
        let words = wordsOf(m);
        if (words.length > READ_EACH) words = words.slice(0, READ_EACH) + '…(cut)';
        const line = `[${i}] ${m.role}${m.role === 'user' && m.at ? ` (${when(m.at, true)})` : ''}: ${words}`;
        if (size && size + line.length > READ_LIMIT) { next = i; break; }
        out.push(line);
        size += line.length;
      }
      if (next >= 0) out.push('', `(more: call read_conversation again with from: ${next})`);
      return { text: out.join('\n'), seen: { id, title: chat.title } };
    }
    return { text: `There is no tool called ${call.name}.`, error: true, seen: {} };
  }

  #push(r, line) {
    r.lines.push(line);
    this.#wake(r);
  }

  #wake(r) {
    for (const w of r.waiting) w();
    r.waiting.clear();
  }

  // Saves a reply's lines not yet saved, as a part of their own, and its state; not once it is forgotten
  #save(id, r) {
    if (this.replies.get(id) !== r) return;
    if (r.lines.length > r.saved) {
      this.sql.exec('INSERT INTO reply_lines (reply, n, data) VALUES (?, ?, ?)', id, r.parts++, r.lines.slice(r.saved).join('\n'));
      r.saved = r.lines.length;
    }
    this.sql.exec('UPDATE replies SET state = ?, lines = ? WHERE id = ?', r.state, r.saved, id);
  }

  // Lets go of replies older than a day, and of ended ones held in memory for ten minutes
  #tidy() {
    for (const { id } of this.sql.exec('SELECT id FROM replies WHERE started < ?', Date.now() - KEEP_REPLY).toArray()) this.forgetReply(id);
    for (const [id, r] of this.replies) if (r.state !== 'running' && r.started < Date.now() - 10 * 60 * 1000) this.replies.delete(id);
  }

  // A file's copy, a part at a time: put, counted, read back, dropped
  keepPart(fileId, part, data) {
    this.sql.exec('INSERT OR REPLACE INTO copies (file, part, data) VALUES (?, ?, ?)', fileId, part, data);
  }
  parts(fileId) {
    return this.sql.exec('SELECT COUNT(*) AS n FROM copies WHERE file = ?', fileId).one().n;
  }
  part(fileId, part) {
    return (this.sql.exec('SELECT data FROM copies WHERE file = ? AND part = ?', fileId, part).toArray()[0] || {}).data || null;
  }
  dropCopy(fileId) {
    this.sql.exec('DELETE FROM copies WHERE file = ?', fileId);
  }

  // Gives up to n messages saved before there was search their words; how many still lack them
  index(n) {
    for (const r of this.sql.exec('SELECT chat, i, data FROM messages WHERE words IS NULL LIMIT ?', n).toArray()) {
      this.sql.exec('UPDATE messages SET words = ? WHERE chat = ? AND i = ?', wordsOf(JSON.parse(r.data)), r.chat, r.i);
    }
    return this.sql.exec('SELECT COUNT(*) AS n FROM messages WHERE words IS NULL').one().n;
  }

  // The conversations whose title or words have q in them, each with a snippet of the first message
  // that does (none when only the title matched), the latest first; and how many messages are still
  // without their words, so that the page can look again
  search(q) {
    const pending = this.index(INDEX_EACH);
    const k = lowered(q), hits = new Map();
    // instr, not LIKE: a LIKE pattern has at most 50 bytes, 16 Chinese characters
    for (const r of this.sql.exec('SELECT id FROM chats WHERE instr(lower(title), ?) > 0 ORDER BY updated DESC', k)) hits.set(r.id, '');
    for (const r of this.sql.exec('SELECT m.chat, m.words FROM messages m JOIN chats c ON c.id = m.chat WHERE instr(lower(m.words), ?) > 0 ORDER BY c.updated DESC, m.i LIMIT 500', k)) {
      if (!hits.get(r.chat)) hits.set(r.chat, snippet(r.words, q));
    }
    return { hits: [...hits].map(([id, text]) => ({ id, snippet: text })), pending };
  }

  // For Claude's search_conversations: the conversations other than `except` with every one of
  // `terms` in their title or their words, the latest first, at most 10, each with its title, its
  // time, and a longer snippet of its first message with the first term. Older messages get their
  // words first, all of them.
  find(terms, except) {
    for (let i = 0; i < 20 && this.index(500) > 0; i++);   // up to 10,000 a search, a few hundred milliseconds
    const ks = terms.map(lowered), has = '(instr(lower(c.title), ?) > 0 OR EXISTS (SELECT 1 FROM messages m WHERE m.chat = c.id AND instr(lower(m.words), ?) > 0))';
    const found = this.sql.exec(`SELECT c.id, c.title, c.updated FROM chats c WHERE c.id != ? AND ${ks.map(() => has).join(' AND ')} ORDER BY c.updated DESC LIMIT 10`,
      except, ...ks.flatMap((k) => [k, k])).toArray();
    return found.map((c) => {
      const first = this.sql.exec('SELECT words FROM messages WHERE chat = ? AND instr(lower(words), ?) > 0 ORDER BY i LIMIT 1', c.id, ks[0]).toArray()[0];
      return { ...c, snippet: first ? snippet(first.words, terms[0], 40, 200) : '' };
    });
  }

  // Every conversation without its messages, the latest first. Each look at the list also gives a few
  // older messages their words, so that search soon finds everything.
  list() {
    this.index(INDEX_EACH);
    return this.sql.exec('SELECT id, title, model, effort, updated, version, size FROM chats ORDER BY updated DESC').toArray();
  }

  read(id) {
    const chat = this.sql.exec('SELECT id, title, model, effort, updated, version, size FROM chats WHERE id = ?', id).toArray()[0];
    if (!chat) return null;
    chat.messages = this.sql.exec('SELECT data FROM messages WHERE chat = ? ORDER BY i', id).toArray().map((r) => JSON.parse(r.data));
    return chat;
  }

  // { base, keep, append, title, model, effort }, already checked by checkSave in chat/chat.js
  // A save that changes only the title, the model or the effort keeps the time, so the conversation
  // keeps its place in the list
  save(id, { base, keep, append, title, model, effort = '' }) {
    const now = this.sql.exec('SELECT version, size, updated FROM chats WHERE id = ?', id).toArray()[0] || { version: 0, size: 0, updated: 0 };
    if (base !== now.version) return { status: 409, error: 'stale', version: now.version };
    if (keep > now.size) return { status: 400, error: 'bad keep' };
    const version = now.version + 1, size = keep + append.length;
    const updated = append.length || keep < now.size || !now.updated ? Date.now() : now.updated;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM messages WHERE chat = ? AND i >= ?', id, keep);
      append.forEach((m, k) => this.sql.exec('INSERT INTO messages (chat, i, data, words) VALUES (?, ?, ?, ?)', id, keep + k, JSON.stringify(m), wordsOf(m)));
      this.sql.exec(`INSERT INTO chats (id, title, model, effort, updated, version, size) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, model = excluded.model, effort = excluded.effort,
          updated = excluded.updated, version = excluded.version, size = excluded.size`,
      id, title, model, effort || '', updated, version, size);
    });
    return { status: 200, version, updated };
  }

  // Deletes a conversation, and returns the files it carried that no other conversation does (a copy
  // made when two devices answered at once carries the same ones), for the Worker to delete too
  remove(id) {
    const files = new Set();
    for (const { data } of this.sql.exec('SELECT data FROM messages WHERE chat = ?', id)) {
      const m = JSON.parse(data);
      if (m.role === 'user' && Array.isArray(m.content)) {
        for (const b of m.content) if (b && b.source && b.source.type === 'file') files.add(b.source.file_id);
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM messages WHERE chat = ?', id);
      this.sql.exec('DELETE FROM chats WHERE id = ?', id);
    });
    const gone = [...files].filter((f) => !this.uses(f));
    for (const f of gone) {
      this.sql.exec('DELETE FROM files WHERE id = ?', f);
      this.dropCopy(f);
    }
    return gone;
  }

  // Whether any stored message carries this file
  uses(fileId) {
    return this.sql.exec('SELECT 1 FROM messages WHERE instr(data, ?) > 0 LIMIT 1', fileId).toArray().length > 0;
  }

  // A file this user just uploaded
  own(fileId) {
    this.sql.exec('INSERT OR IGNORE INTO files (id, added) VALUES (?, ?)', fileId, Date.now());
  }

  // Whether every one of these files is this user's: one they uploaded, or one their own messages
  // carry, as files uploaded before there were accounts are. Those are written down here once found.
  owns(ids) {
    for (const f of ids) {
      if (this.sql.exec('SELECT 1 FROM files WHERE id = ?', f).toArray().length) continue;
      if (!this.uses(f)) return false;
      this.own(f);
    }
    return true;
  }

  // Lets go of a file this user uploaded and no message carries, for the Worker to delete; false if
  // the file isn't theirs or a message carries it
  release(fileId) {
    if (!this.sql.exec('SELECT 1 FROM files WHERE id = ?', fileId).toArray().length || this.uses(fileId)) return false;
    this.sql.exec('DELETE FROM files WHERE id = ?', fileId);
    this.dropCopy(fileId);
    return true;
  }
}

// Some of the words around the first place q is, without regard to case
function snippet(words, q, before = 16, after = 44) {
  const at = words.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return words.slice(0, before + after);
  const from = Math.max(0, at - before), to = Math.min(words.length, at + q.length + after);
  return (from ? '…' : '') + words.slice(from, to).replace(/\s+/g, ' ') + (to < words.length ? '…' : '');
}
