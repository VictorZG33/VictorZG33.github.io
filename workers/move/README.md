# move

A Cloudflare Worker behind [wentaoz.com/move/](https://wentaoz.com/move/), 装箱单 Packing List, the page for packing to move house. Each thing that goes into a box is photographed into it; the Worker keeps the photo and has Claude name what it shows, so that months later a search finds it again, with its photo and the box it is in.

It has no accounts of its own: it signs people in with 闲聊 Small Talk's. The accounts and their sessions are kept by the `Accounts` Durable Object of the [claude-chat](../claude-chat/) Worker, which this one is bound to (`script_name = "claude-chat"` in `wrangler.toml`), so the name and the password are the same, and whoever can use Small Talk can use the packing list. The page signs in with Small Talk's `POST /login` and keeps a session of its own, apart from the chat's, so signing out of one leaves the other.

The page is linked from nowhere and asks search engines to leave it out, but the repository is public. Keeping it private is this Worker's job: without a session it shows no box, no thing and no name. Each user's boxes, things and photos are their own, kept in an `Inventory` object of theirs that no other account reaches.

## What it does

The Worker:

1. accepts requests only from `https://wentaoz.com` and `https://www.wentaoz.com` (the `Origin` header), and from `DEV_ORIGINS` when it is set,
2. takes the session token from the `Authorization` header (`Bearer <token>`) and asks Small Talk's `Accounts` object whose session it is, then
3. answers one of these, from that user's own `Inventory` object:

| Request | Answer |
| --- | --- |
| `GET /` | everything but the photos: `{ boxes, items, photos }`, `photos` being where the photos are (see below) |
| `POST /boxes` `{ id, code, name, kind, room, note }` | a new box: `{ box }`, or `409 code_taken` when another box has that number (told apart without regard to case) |
| `PUT /boxes/:id` `{ code, name, kind, room, note }` | the box changed: `{ box }`, `404` or `409 code_taken` |
| `DELETE /boxes/:id` | `204`, or `409 not_empty` while anything is in it, so nothing is lost track of |
| `POST /shots` `{ photo, item, box, image, thumb, many }` | a photo taken into a box (`box` null for none), as base64 JPEGs, with what Claude found in it: `{ items }`, one thing, or with `many` up to 20. A thing Claude couldn't name has `status: 'failed'` and why in `info` |
| `POST /items` `{ id, box, name, keywords, note }` | a thing typed in, without a photo: `{ item }` |
| `PUT /items/:id` `{ box?, name?, keywords?, note? }` | the fields sent changed: `{ item }` or `404`. A name given by hand ends a failed naming |
| `DELETE /items/:id` | `204`; its photo goes too, unless another thing found in it remains |
| `POST /items/:id/look` | what Claude now sees in the thing's photo, `{ name, keywords, note }`, for the page to fill in; nothing is changed until the page saves it. `422 { error }` when no name came |
| `GET /p/:object/:photo.jpg`, `GET /p/:object/:photo-s.jpg` | a photo, or its thumbnail, without a session (below) |

`move/move.js` holds the kinds of box, the limits and the checks, and both the page and the Worker import it: the Worker checks everything again before storing it. A token that is missing or no longer works gets `401 bad_session`, and the page asks to sign in again; when the chat's Worker can't be reached, `503 accounts_unreachable`.

The page makes every id itself: a box's 10 characters, a thing's 12 and a photo's 24, from `[a-z0-9]`. A request sent again after a lost connection therefore makes nothing twice: the same box, the same thing or the same photo comes back.

## Photos

The page shrinks a photo on the phone before it goes up, to a JPEG at most 1600 pixels on its long side (plenty to tell what something is and read its label, usually 200 to 400 kB) and a 360-pixel thumbnail for the lists, and shows it in the box at once, named 上传中…, while the next is taken. It sends two at a time. One that the network fails waits (等网络…) and goes again after 2, 5, 10, 20 and then every 30 seconds, or as soon as the phone is back online, under the same ids.

An `<img>` can't send a token, so the photos are served without a session, at an address that is all it takes to see one: the user's object's id (64 hex digits) and the photo's 24 random characters. No one finds a photo without being given its address, and a made-up object id gets `404` without reaching any object. The answers may be cached for a year, as a photo never changes.

## Names

A photo is named by the user's own object, not by the Worker: a Worker's work ends when the page's connection does, while an object asking something of another server stays up until it has the answer (`ctx.waitUntil`). So a phone that loses its signal, or a page closed, right after taking a photo still finds it named; the page, reloaded meanwhile, shows the thing as 识别中… and looks again every few seconds. The same photo sent again while Claude is looking waits for the same answer, and Claude is asked once. A naming lost to a restart of the object, as a new deployment does, shows as failed after three minutes, and the page offers to ask again.

`identify.js` asks Claude Opus 5.5 at low effort, with the photo, whether it shows one thing or several (the page's 一件 and 多件), and a prompt asking for:

- `name`: a few words of Simplified Chinese, at most about 15 characters, specific enough to tell it from similar things: the brand and model when they can be read (小米充电宝 20000mAh), otherwise the kind of thing with a telling detail (蓝色保温杯); a set is one thing (书 ×6);
- `keywords`: 3 to 8 other words someone might search for: synonyms, the English name, the category, the brand, the colour;
- `note`: a sentence when something is worth checking (型号看不清), shown with the thing.

For several things, Claude lists each worth finding later, at most 20, leaving out the packing itself. The answer is JSON in a fixed shape (structured output). The request names the API's server-side fallback (`fallbacks: 'default'`), so when Opus is overloaded another model answers rather than the naming failing. What each naming costs, from the usage the API reports at Small Talk's prices in `chat/chat.js`, goes on the user's month in Small Talk's `Accounts` (`spend`), beside their replies, so the account panel in Small Talk shows it. A photo costs about one to three US cents.

Naming is limited to 30 photos a minute per user (`LOOK_LIMIT` in `wrangler.toml`), faster than anyone packs: past it a photo is still kept, marked 拍得太快, to be named by hand or by asking again.

## Storage

Each user's `Inventory` object is a SQLite-backed Durable Object, named after their Small Talk store (`move:<store>`), which a closed account never hands on to a new one of the same name. It has a row per box in `boxes`, a row per thing in `items` and a row per photo in `photos`, the photo and its thumbnail as JPEG bytes. The things found in one photo share it and its time, in the order Claude listed them.

A photo and its thumbnail take about 0.3 MB, so a thousand photos take about 300 MB. The Workers free plan allows 1 GB in one object and 5 GB in all of the account's objects together, Small Talk's among them, and 100,000 rows written a day, of which a photo takes fewer than ten.

## Setting it up

`.github/workflows/move.yml` deploys the Worker whenever this folder, `move/move.js` or `chat/chat.js` changes on `main`, with the secrets Small Talk already uses: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `CHAT_ANTHROPIC_API_KEY` if it is set, `ANTHROPIC_API_KEY` otherwise. The claude-chat Worker must have been deployed first, since this one is bound to its `Accounts`.

1. Actions → Packing list server → Run workflow (merging to `main` runs it too). The run's summary shows the Worker's address, `https://move.<subdomain>.workers.dev`, which should match `MOVE_ENDPOINT` in `move/index.html`.
2. Open `https://wentaoz.com/move/` and sign in with a Small Talk account. On a phone, *Add to Home Screen* makes it open like an app.

To deploy by hand instead, in this folder:

```sh
npm install
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY   # paste the key when asked
npx wrangler deploy
```

To try it locally, run Small Talk's Worker first, as its README says, then put `ANTHROPIC_API_KEY=...` and `DEV_ORIGINS=http://localhost:8000` in a `.dev.vars` file here (it is git-ignored) and run `npx wrangler dev --port 8788`. The two `wrangler dev`s find each other, so the binding to `Accounts` works locally too. Serve the repository with `python3 -m http.server 8000`, and point `CHAT_ENDPOINT` at `http://localhost:8787` and `MOVE_ENDPOINT` at `http://localhost:8788` in `move/index.html` without committing that. To try it without spending anything, add `ANTHROPIC_BASE_URL=http://localhost:<port>` to `.dev.vars` and answer `POST /v1/messages` on that port with a stand-in.
