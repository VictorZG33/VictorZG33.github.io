# claude-chat

A Cloudflare Worker that lets [wentaoz.com/chat/](https://wentaoz.com/chat/), 闲聊 Small Talk, chat with Claude on the site's own Anthropic API key, for whoever has an account. Each user signs in with a name and password of their own and sees only their own conversations, kept so that every device they sign in on sees the same ones. The Worker also takes the files a message carries to the Anthropic Files API, fetches PDFs from links, and keeps a copy of each PDF for the page's reader.

The page is linked from nowhere on the site and tells search engines to leave it out, but the repository is public, so anyone can find it. Keeping it private is this Worker's job: without an account it won't call Claude, take a file or show a single conversation, and an account is only opened with the invite code. The accounts therefore guard everything said and sent in the chat, not only the bill.

## What it does

The Worker:

1. accepts requests only from `https://wentaoz.com` (the `Origin` header),
2. allows 20 requests a minute per IP address (the `CHAT_LIMIT` binding in `wrangler.toml`), guesses at passwords and the invite code included; a message and its save take two, and asking for the rest of a reply after a lost connection one more,
3. opens an account (`POST /account`) for whoever sends the invite code, its `CHAT_PASSCODE` secret, and signs people in (`POST /login`), each time handing the page a session token,
4. for anything else, takes that token from the `Authorization` header (`Bearer <token>`) and looks up whose session it is, and then
5. answers one of these, with that user's own conversations and files:

| Request | Answer |
| --- | --- |
| `POST /account` `{ name, password, invite }` | a new account, signed in: `{ token, id, name, first }`. `403 bad_invite`, `400 bad_name` or `weak_password`, or `409 name_taken` |
| `POST /login` `{ name, password }` | `{ token, id, name, first }`, or `401 bad_login` for a wrong name or password alike |
| `POST /logout` | `204`, and the token stops working |
| `GET /` | `{ id, name, first }`, whose session it is, with no call to Claude |
| `POST /password` `{ password, next }` | a new password, given the current one: `204`, and the account's other sessions end, or `403 bad_password` |
| `GET /usage` | what the account's replies cost, by month: `{ mine: [{ month, cost, replies, searches }] }`, and for the first account `all`, every account's this month and last |
| `POST /` `{ model, effort, messages, reply, chat, tz }` | Claude's reply, streamed, searching the web, reading pages and looking through the user's other conversations when it needs to; `reply` is the page's id for it, under which the reply goes on whatever happens to the connection, `chat` the conversation it is in and `tz` the user's time zone (see below). `checkChatInput` in `chat/chat.js` checks the conversation and `buildChatRequest` shapes the request, so the models, the prompt, the tools and `max_tokens` are fixed there, whatever the page sends |
| `GET /replies/:id?from=n` | the same reply's events from the nth on, as they come, or `404 no_reply` |
| `POST /replies/:id/stop` | `204`, and the reply ends: the page's stop button |
| `DELETE /replies/:id` | `204`: the page has kept the reply in its conversation |
| `POST /title` `{ user, files, reply }` | a short name for a conversation, from its first message (its words, and its files' names) and reply, by Claude Haiku 5.5: `{ title }`, `''` when none came that is a title |
| `GET /chats` | every conversation, latest first, without its messages |
| `GET /search?q=` | the conversations with `q` in their title or the words of their messages: `{ hits: [{ id, snippet }], pending }` |
| `GET /chats/:id` | one conversation with its messages |
| `PUT /chats/:id` `{ base, keep, append, title, model, effort }` | saves a conversation (checked by `checkSave` in `chat/chat.js`) |
| `DELETE /chats/:id` | deletes one, and the files only it carried |
| `POST /files` | uploads one file to the Files API: its bytes as the body, its type as `Content-Type`, its name URI-encoded in `X-File-Name`. Answers `{ id, name, size, type }` |
| `POST /files/from-link` `{ url }` | fetches the PDF at an `http` or `https` link and uploads it as `POST /files` does, answering the same. `400 bad_link`, `415 not_pdf` for anything but a PDF, `413 too_big` over 30 MB, `502 link_unreachable`, or `502 link_status_<code>` when the site answers with an error |
| `GET /files/:id` | the copy of one of the user's PDFs, for the reader, or `404 no_copy` for a PDF sent before there were copies |
| `DELETE /files/:id` | deletes one of the user's uploaded files, unless a saved conversation carries it: one taken off a message before sending |

A token that is missing or no longer works gets `401 bad_session`, and the page asks to sign in again. A message or a save that carries someone else's file gets `403 not_your_file`. Without `ANTHROPIC_API_KEY` or `CHAT_PASSCODE`, the Worker answers `503 not_configured`.

## Accounts

Anyone with the invite code can open an account on the page (*注册*): a name of 2 to 24 letters, digits, Chinese characters, `.`, `_` or `-`, told apart without regard to case, and a password of at least 8 characters. After that, they sign in with the name and password alone. The invite code is the `CHAT_PASSCODE` secret, which was the passcode before there were accounts; changing it only changes what new accounts need, and signs nobody out.

The accounts are kept in one SQLite-backed Durable Object, `Accounts` in `accounts.js`, named `accounts`: a row per user in `users` and a row per signed-in device in `sessions`. A password is kept only as a salted PBKDF2-SHA256 hash, and a session only as the SHA-256 of its token, so neither can be read back out of the storage. The hash takes 20,000 rounds, a few milliseconds, since the Workers free plan allows a request 10 ms of CPU time and Workers' maximum of 100,000 would overrun it; on a paid plan `ROUNDS` in `accounts.js` can go up, and the passwords set before keep working. A session lasts until its device signs out, or until it goes unused for 180 days.

Each user's conversations live in a `ChatStore` of their own, named in their row in `users` (`store`), which nobody else's account ever gets. The first account to be opened takes over `chats`, the store that held the conversations from before there were accounts, and the page on a browser that used the passcode hands that account its copies too, so the owner of the site should open theirs first. That browser's page offers to open an account, with the invite code already filled in from the passcode.

Each user can change their password in the page's account panel (their name at the foot of the conversation list), which ends their sessions on other devices. The panel also shows what their replies have cost, by month: the Worker adds up each reply's cost from the usage the API reports (tokens and searches, at the prices in `chat/chat.js`), in the `spend` table of `Accounts`, from the day this was added; a reply stopped partway counts as far as its usage had been reported. The first account sees every account's spending there too, and the others are told so. There is no cap on what an account spends; the workspace's spend limit is the one cap.

装箱单 Packing List (`move/`, and its Worker in [workers/move](../move/)) signs people in with these accounts too: its Worker is bound to `Accounts` and asks it whose a session is (`session`), and adds what naming its photos costs to the user's month (`spend`, with no replies), so the panel's figures include it. Renaming `Accounts` or those two methods means changing that Worker with it.

There is no page for closing accounts or resetting forgotten passwords. The Cloudflare dashboard's [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/) can open the `Accounts` object (Durable Objects, the `claude-chat` Worker's `Accounts`, then Data Studio with the object name `accounts`) and edit its tables:

- To close an account, delete its row in `users`; its sessions stop working at once. Its conversations stay in its store, out of everyone's reach, even of someone who later opens an account under the same name.
- To reset a forgotten password, note the row's `store`, delete the row, and have the person open the account again under the same name; then set `store` in the new row back to what it was, and their conversations are theirs again.

## The conversations

They are kept in one SQLite-backed Durable Object, `ChatStore` in `store.js`: a row per conversation, with its title, model and effort, and a row per message. A column added later (as `effort` was) goes in with `ALTER TABLE` when the object starts, so the conversations already stored keep working. The page only ever adds turns to the end of a conversation or takes them off the end (Claude checks that the conversation behind each of its thinking blocks is unchanged), so a save says how many stored messages stay (`keep`) and sends only the ones after them (`append`). Each save names the version it builds on (`base`). One made from an older copy, as when two devices answer in the same conversation without either seeing the other's turn, is refused with `409` and the current version; the page then keeps its own version as a new conversation,「…（副本）」, rather than overwrite anything.

The page keeps a copy of each conversation in the browser's `localStorage` too, under keys of the account's own, so it opens at once and survives a dropped connection: a save that fails is marked in the conversation list and goes up at the next chance. When the page comes back into view, it looks for what changed on other devices. Signing out on a device (*退出登录*, at the foot of the conversation list) ends the session there and clears the copies the cloud already has; anything not saved yet waits for the same account to sign in again.

The Workers free plan includes SQLite-backed Durable Objects: up to 5 GB stored across the account and 100,000 rows written a day, of which a turn takes three or four. Deploying creates the objects; there is nothing to set up for them.

The last message can be changed and sent again (*编辑*, under it), its files staying with it: it and its reply come off the end and the new turn takes their place, so the turns before it keep their thinking, and the save keeps them (`keep`) and sends only the new turn. A change that brings no answer goes back in its box, and the turn stays as it was. Changing a first message whose title is its own words changes the title with it.

Each conversation's menu in the list (⋯) renames it, has Haiku name it again (*重新起标题*), exports it as a Markdown file (what was said and when, the thinking summaries, searches, pages read and cited, and files by name), or deletes it. A save that changes only a title, a model or an effort keeps the conversation's time, and so its place in the list. After a new conversation's first answer, the page asks `POST /title` for a name when the first message is long (over 20 characters) or only files; a shorter one is its own title, and a title changed by hand is never replaced.

Haiku is shown the conversation as material to name, between `<conversation>` tags, with what to do after it, and told never to answer, comment on or refuse it; it answers in JSON (structured output), a title and nothing else. Given the conversation as a message of its own, as it was at first, it at times answered that instead, or said why it wouldn't name it (「这个标题我给不了——你发的是…」), and that went into the list. Now what comes back is kept only if it is a title (`isTitle` in `chat/chat.js`: short, not a sentence, not starting as those answers did); otherwise the conversation keeps its first words. Titles that went wrong before are named again once the list has been looked at, in the background, ten seconds apart (the Worker takes 20 requests a minute), or given their first words if no name comes; a title of the person's own words is left alone.

The search box above the list searches the titles at once and, a moment after typing stops, the words of every message in the cloud (`GET /search`): what the user wrote, the names of their files, and Claude's replies, but not the thinking, the time notes or the search results. Each message keeps its words in a column of its own for this, filled in as it is saved; messages saved before search get theirs a few at a time, on each look at the list or search, so that no one call takes long, and the page asks again while some are still without.

## Replies that outlast a lost connection

A reply can take minutes: Claude may think for a long while at high effort, and search and read before it answers. On a phone, the connection often doesn't last that long, as when the signal goes in a lift or the page is put away. So the reply isn't asked for by the Worker, whose work ends when the page's connection does, but by the user's own Durable Object (`ask` in `store.js`): an object asking something of another server stays up until it has the answer, for up to 15 minutes, whatever becomes of the page that asked.

The object reads the reply to its end, an event a line, as newline-delimited JSON, and keeps the lines: in memory while it comes, and in its storage (`replies` and `reply_lines`), saved every five seconds, for a day. The page gives each reply an id. When its connection drops, it shows a note under the reply (网络断了…), waits for the network (a second, then two, four, eight, then every fifteen, or at once when the network comes back or the page is looked at again), and asks for the rest of the same reply from the line it had got to (`GET /replies/:id?from=n`). It reads on where it was, the lines it had already read again for its reader, so nothing is shown twice and Claude is asked once. A request that may not have got through is asked again under the same id, and gets the same reply. A reply still coming is noted in the browser (`chat.u.<name>:jobs`), so a page closed or reloaded meanwhile reads on when it opens; a lock keeps two tabs from both reading it on. Once the page has kept a reply in its conversation, it tells the object to forget it (`DELETE /replies/:id`).

Since a lost connection no longer ends a reply, the stop button tells the object to stop (`POST /replies/:id/stop`), and the request to Claude ends there; what the reply cost so far goes on the user's month, as every reply's cost does when it ends, all of it counted by the object. A reply that fails partway, as when the API is overloaded, ends with a line saying so (`{ type: 'error', error: { type, message }, status }`), which the page shows rather than trying again. Two things can still end a reply early: going on for more than 15 minutes with no page reading it, and a new deployment of the Worker, which can restart the objects. The page then gets what had come, marked 回复中断了.

On the free plan, an object is billed for the time it is busy: 13,000 GB-s a day are included, at 128 MB an object about 29 hours of replies a day, shared by replies coming at once. A reply's lines take a few rows written a minute, of the 100,000 a day.

## Files

A message can carry up to ten files: images (JPEG, PNG, GIF, WebP, up to 5 MB), PDFs (up to 30 MB) and plain text (up to 1 MB). The paperclip in the box you type in picks them, and they can be pasted or dragged in as well. The page makes an image at most 2,048 pixels on its long side, as a JPEG, unless it is already that small in one of those four kinds, and sends text files of any extension (`.md`, `.csv`, `.py` …) as plain text. Word, Excel and other documents aren't taken: the API doesn't read them.

Each file goes up as soon as it is picked, through `POST /files`, to the [Files API](https://platform.claude.com/docs/en/build-with-claude/files), which keeps it in the API key's workspace until it is deleted. The message then refers to it by id (`{ type: 'image' | 'document', source: { type: 'file', file_id } }`), so a conversation never carries the bytes, nothing is uploaded twice, and the file stays the same file for as long as the conversation lasts, which Claude's check on its thinking needs. The page keeps each file's name and size with the message, and a thumbnail of each image (a JPEG 240 pixels across) to draw it on any device; the Files API never gives a file back, so only PDFs, of which the Worker keeps a copy (see below), can be opened again. A file taken off before sending is deleted at once; deleting a conversation deletes the files it carried, unless a copy of it (「…（副本）」) carries them too. The Files API itself would read any file of the workspace for anyone who knew its id, so the user's store keeps a row for each file they upload, and the Worker turns away a message or a save that carries a file not theirs. Storing files costs nothing; Claude reads them as input tokens, every message that has them in its conversation: a few thousand for an image (a cent or two on Opus), roughly 1,500 to 3,000 a page for a PDF. The prompt cache makes the messages that follow within a few minutes much cheaper, and the cost under each reply says what each one came to.

The link button beside the paperclip takes a PDF's web address instead. The page can't read other sites itself, so the Worker fetches it (`POST /files/from-link`), checks that it is a PDF (it starts with `%PDF-`) of at most 30 MB, names it as the site does or after the end of the address, and uploads it like any other file; the message keeps the link, shown when the pointer rests on the file. A site that needs a login, or turns away programs, answers with an error, and the page says which.

## Reading PDFs

A PDF opens in a reader beside the conversation, over it on a screen narrower than 1,100 pixels: click one in the box you type in, before it is sent, or in any message. The reader is [pdf.js](https://mozilla.github.io/pdf.js/), loaded from jsDelivr the first time a PDF is opened. It shows which page you are on and zooms, finds words as you type them (Enter for the next, Shift+Enter for the one before), and quotes what you select into the box you type in, with its page (`> 《name》第 N 页：`), so you can ask Claude about that passage. Escape or × closes it.

The reader draws the Worker's own copy of the PDF, as the Files API gives none back. The copy is kept in the user's store, in rows of 1 MB, and read back by `GET /files/:id`, which only finds the user's own. It goes when its file does: taken off before sending, or deleted with the last conversation that carries it. The page keeps the PDFs opened during a visit, up to 64 MB of them, so going back to one fetches nothing. PDFs sent before the reader have no copy, and the reader says so. The copies count towards the Durable Object storage of the Cloudflare account, 5 GB on the free plan, each PDF once however many messages carry it.

## Web search

Claude can search the web while it answers. Every request carries Anthropic's [web search tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) (`WEB_SEARCH` in `chat/chat.js`), and Claude decides when a question needs it: news, prices, weather, anything recent or specific, or when it is asked to look something up. It runs at most five searches a reply. The page shows each search as it runs, with its query, and lists the pages Claude cites under the reply, each once, as links.

Each search costs US$0.01 (US$10 per 1,000) on top of tokens, and the results go into the conversation as input tokens: at full price the first time, from the prompt cache after. The cost under a reply includes its searches. Search is on for every organization unless an administrator turns it off in the Claude Console (Settings → Capabilities); then every message fails with an error that says web search is not enabled.

The results come back encrypted, and go back with the conversation unchanged, so Claude keeps them in later turns. A long run of searches can make the API pause a reply partway (stop reason `pause_turn`): the page sends the reply so far back as it is, and the API carries on with it, up to three times, before the page keeps what came. This is the basic tool, which Claude calls directly; the later versions (`web_search_20260209` and on) first filter the results by running code, which suits long research better than a chat, and adds the code to every reply.

## Reading links

Claude can also read a web page whose address is in the conversation: one the user gave, or one a search or a page already read turned up; the API reads no other. Every request carries Anthropic's [web fetch tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool) (`WEB_FETCH` in `chat/chat.js`), the basic version, for the same reason as search's, with two limits: at most three pages a reply, and each page's text cut to about 20,000 tokens, so that a few pages don't make a conversation too big to store or send. The page shows each page as it is read, then by its title, linked, or says why it couldn't be read (a page that needs JavaScript or a login usually can't be). The text read goes back with the conversation unchanged, like the search results, and isn't drawn, searched or exported.

Reading costs nothing but its tokens: about 2,500 for an average page, at most the 20,000 for a long one, at full price the first time and from the prompt cache after. A PDF, though, comes whole, as base64, however long, and a long one would make the reply too big for the cloud to keep (`MAX_STORED`, a million characters a message). So the prompt asks Claude not to fetch links to PDFs but to point to the link button, which attaches a PDF as a file; and a reply too big to keep all the same isn't kept: its message goes back in the box, with a note saying why. Web fetch is on for every organization unless an administrator turns it off in the Claude Console (Settings → Capabilities); then every message fails with an error that says web fetch is not enabled.

## The user's other conversations

Claude sees only the conversation it is answering, but it can look through the user's others, when they mention one (上次, last time), ask what they talked about before, or ask it to recall something they said. Every request carries two tools of the page's own, defined in `chat/chat.js`: `search_conversations`, which finds the conversations with all of some words in their titles or in what either side wrote (at most ten, the latest first, each with its id, title, date and a snippet), and `read_conversation`, which reads one by its id, what both sides wrote in order, the user's messages with their time, 24,000 characters at a time (6,000 of any one message), with where to read on. Neither reads the contents of files, Claude's thinking or search results, nor the conversation the reply is in, which Claude has already.

They run at the user's own object, while the reply comes (`#tool` in `store.js`): when Claude asks for one, it is looked up there, in that user's conversations and no one else's, and the reply goes on in a request of its own, with the results. The page gets one reply all the same, and keeps it as one: where the results went back to Claude, the reply carries a block of the page's own (`tool_results`), with the results, what the page shows of them, and what the request before them used; `toApi` in `chat.js` turns it back into the messages the API wants before each request. The page shows what Claude looked for, how many conversations it found, and each one it read, by title, which opens it. After four rounds of tools, a reply's last request has no tools, so it answers.

A lookup costs its tokens: each request after one sends the conversation again, from the prompt cache, and the results go in as input, up to the 24,000 characters a conversation read; the cost under a reply adds the requests up, each priced by itself. Dates are in the user's time zone, which the page sends with each message.

The words are matched with SQLite's `instr`, which the list's search box uses too: `LIKE`, which it used before, takes a pattern of at most 50 bytes, 16 Chinese characters, and failed on more.

Each thinking block the models write is bound to everything before it: the system prompt, the tools and the earlier messages. A request that sends one back after any of those changed is refused, unless it asks the API to drop such blocks instead, as every request here does (`block_binding` in `buildChatRequest`, under the beta `thinking-binding-controls-2026-08-01`). The page itself only ever adds to a conversation or takes turns off its end, but adding the search tool, later the fetch tool, and then the tools that look through other conversations, changed the tools and the prompt, so the conversations from before each went on without the reasoning of their earlier turns. Changing either again would do the same to every conversation begun before the change.

## Setting it up

`.github/workflows/claude-chat.yml` deploys the Worker whenever this folder or `chat/chat.js` changes on `main`, with the same Cloudflare secrets as the golf coach and the All Square sync server.

1. Pick an invite code. Whoever has it can open an account, so make it long: four or five random words, or 16 random characters. Any characters work, Chinese included.
2. Store it as the repository secret `CHAT_PASSCODE` (Settings → Secrets and variables → Actions). `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `ANTHROPIC_API_KEY` should already be there, from the golf coach and All Square.
3. Actions → Claude chat server → Run workflow. The run's summary shows the Worker's address, `https://claude-chat.<subdomain>.workers.dev`, which should match `CHAT_ENDPOINT` in `chat/index.html`.
4. Open `https://wentaoz.com/chat/` and open your account first (*注册*), then give the invite code to whoever else should have one. On each device, sign in once; the page keeps the session in that browser's `localStorage`.

The chat uses the same key as the golf coach and All Square's receipt reading, and with it that key's workspace spend limit. To give the chat a key and a limit of its own, create another workspace and key in the [Anthropic Console](https://console.anthropic.com) and store the key as `CHAT_ANTHROPIC_API_KEY`; the workflow uses it in place of `ANTHROPIC_API_KEY`. The workflow uploads the key and the invite code with every deploy, so to change either, update the repository secret and run the workflow again. There is no limit on what one account can spend beyond the 20 requests a minute; the workspace's spend limit is the cap for everyone together.

To deploy by hand instead, in this folder:

```sh
npm install
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY   # paste the key when asked
npx wrangler secret put CHAT_PASSCODE       # and the invite code
npx wrangler deploy
```

To try it locally, put `ANTHROPIC_API_KEY=...` and `CHAT_PASSCODE=...` in a `.dev.vars` file here (it is git-ignored), run `npx wrangler dev --var DEV_ORIGINS:http://localhost:8000`, serve the repository with `python3 -m http.server 8000`, and point `CHAT_ENDPOINT` at `http://localhost:8787` without committing that. The local Durable Objects keep their accounts and conversations under `.wrangler/`, also git-ignored.

## Models, effort and cost

Each conversation uses the model and the effort picked above the box you type in; a change applies from the next message, new conversations start with what was picked last, and the conversation keeps both, on every device. `MODELS` in `chat/chat.js` lists the models with their own effort for chat, which the effort menu offers as *default*, and their prices, which the page uses for the cost under each reply:

| Model | Its own effort | US$ per million tokens in / out | Refusal fallback |
| --- | --- | --- | --- |
| Claude Fable 5.2 | medium | 8 / 40 | yes |
| Claude Opus 5.5 (the default) | low | 4 / 20 | yes |
| Claude Sonnet 5.5 | low | 2 / 10 | no |
| Claude Haiku 5.5 | low | 0.10 / 0.50, five times that past 100,000 tokens of prompt | no |

The effort menu also offers every level the models take: low, medium, high, xhigh and max. A higher level thinks longer before answering, so it answers more carefully, more slowly and at more cost: the thinking is billed as output. Since thinking counts towards `max_tokens`, the request allows 16,000 tokens at low, 32,000 at medium and high, and 64,000 at xhigh and max (`MAX_OUT` in `chat/chat.js`). At xhigh and max a reply can think for minutes before writing a word; the page counts the seconds meanwhile, and the Worker sends a blank line every 15 seconds so that the quiet connection isn't cut on the way. Stopping a reply stops the request to Claude too.

Each request asks for a summary of the thinking (`display: "summarized"`), which the page shows as it comes and folds above the reply once the answer starts. It costs nothing more: the thinking is billed the same whether its summary comes back or not.

Every message sends the conversation so far, but the request caches it, so once a conversation passes the 512 tokens the cache needs, its earlier turns are re-read at a tenth to a fortieth of the price. Changing the effort starts that cache over once, for the next message. On Opus 5.5 at low effort a short exchange costs under a cent, and a message deep into a long conversation a cent or two. Fable 5.2 costs about twice that and thinks longer; Haiku 5.5, a few hundredths of a cent. A reply that searches costs a cent more for each search, plus the tokens of the results.

When Opus's or Fable's safety classifiers decline a message, the request runs it again on the model Anthropic recommends for that case. Haiku 5.5 has no such fallback, and Sonnet 5.5's would run on Claude Sonnet 5, which can't take the time notes the page sends as system messages, so a declined message there comes back to the box to be put another way. Fable 5.2 needs the API key's organization to keep data for 30 days; under zero data retention it answers with an error, and the other models still work. A conversation can change models at any time: the API drops the reasoning a model can't read and carries on.
