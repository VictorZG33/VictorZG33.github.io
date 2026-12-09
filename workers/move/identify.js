// What Claude sees in a photo taken while packing, for 装箱单 Packing List (wentaoz.com/move/): a name to
// search for, and other words that would find it. Asked by the user's Inventory object (inventory.js),
// so the answer is kept even if the phone that took the photo has lost its signal by then.
//
// It runs on the key the Worker was deployed with (see .github/workflows/move.yml), and what it costs
// goes on the user's month in 闲聊 Small Talk's accounts, as Small Talk's titles do.

import Anthropic from '@anthropic-ai/sdk';
import { costOf } from '../../chat/chat.js';
import { tidy, keywordsOf, LIMITS, MAX_FOUND } from '../../move/move.js';

// Claude Opus 5.5 at low effort, as All Square reads receipts: telling what something is takes it a
// few seconds, and the person is packing the next thing meanwhile
export const MODEL = 'claude-opus-5-5';
const EFFORT = 'low';

const SYSTEM = `You catalogue a person's belongings as they pack to move house. Each request is one photo, taken as things go into a box, so that months later they can search for something and see which box it is in.

Name what the photo shows, in Simplified Chinese, the way the person would look for it:
- name: a few words, at most about 15 characters, specific enough to tell it from similar things. Give the brand and model when you can read them (小米充电宝 20000mAh, 戴森吹风机); otherwise the kind of thing with a telling detail (蓝色保温杯, 不锈钢汤锅 24cm). A set or a bundle is one item (一盒螺丝, 一捆网线, 书 ×6). Use the usual Chinese word even for something labelled in English, but keep brand names as written.
- keywords: 3 to 8 other words someone might type to find it: synonyms, its English name, its category, what it is for, the brand, the colour. Don't repeat the name.

The request says whether the photo shows one item or several.
- One item: name the main thing, the one in front or in the middle. Ignore the table, a hand holding it, and what is behind it.
- Several items: list each separate thing worth finding later, at most ${MAX_FOUND}, in reading order. Group identical things as one item (书 ×6, with titles in keywords if you can read them). Leave out the packing itself: the box, tape, paper, bubble wrap.

note: one short sentence in Chinese for the person when something is worth checking (型号看不清, 可能是…), otherwise an empty string. If the photo is too dark or blurred to make anything out, or shows no belongings, return no items and say why in note.`;

const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'What it is, a few words' },
          keywords: { type: 'array', items: { type: 'string' }, description: 'Other words that would find it' },
        },
        required: ['name', 'keywords'],
        additionalProperties: false,
      },
    },
    note: { type: 'string' },
  },
  required: ['items', 'note'],
  additionalProperties: false,
};

// The parameters for client.beta.messages.create(). Opus 5.5 always thinks adaptively; the fallback re-runs
// the request on another model if Opus's safety classifiers decline it.
export function buildRequest(image, many) {
  return {
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    output_config: { effort: EFFORT, format: { type: 'json_schema', schema: SCHEMA } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
      { type: 'text', text: many ? 'The photo shows several items.' : 'The photo shows one item.' },
    ] }],
  };
}

// Why a photo got no name, in words the page knows (see REASONS in move/index.html)
export class Unnamed extends Error {
  constructor(reason, cost = 0) {
    super(reason);
    this.reason = reason;
    this.cost = cost;
  }
}

// { items: [{ name, keywords }], note, cost } for a base64 JPEG; throws Unnamed when Claude can't be
// asked or doesn't answer. `cost` is in US$, from the usage.
export async function identify(env, image, many) {
  if (!env.ANTHROPIC_API_KEY) throw new Unnamed('not_configured');
  // ANTHROPIC_BASE_URL is only for trying the Worker locally against a stand-in for the API
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined });
  let message;
  try {
    message = await client.beta.messages.create(buildRequest(image, many));
  } catch (e) {
    const status = e instanceof Anthropic.APIError ? e.status : 0;
    throw new Unnamed(status === 429 || status === 529 ? 'busy' : 'upstream');
  }
  const cost = costOf(message.model || MODEL, message.usage) || 0;
  if (message.stop_reason === 'refusal') throw new Unnamed('refused', cost);
  const block = message.content.find((b) => b.type === 'text');
  if (message.stop_reason !== 'end_turn' || !block) throw new Unnamed('incomplete', cost);
  let r;
  try { r = JSON.parse(block.text); } catch { throw new Unnamed('bad_output', cost); }
  // What comes back is checked like anything else from outside
  const items = (Array.isArray(r && r.items) ? r.items : [])
    .map((x) => ({ name: tidy(x && x.name, LIMITS.name), keywords: keywordsOf(Array.isArray(x && x.keywords) ? x.keywords : []) }))
    .filter((x) => x.name)
    .slice(0, many ? MAX_FOUND : 1);
  return { items, note: tidy(r && r.note, 200), cost };
}
