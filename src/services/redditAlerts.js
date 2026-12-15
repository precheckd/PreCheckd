// Reddit Replies: F5Bot emails a match (a post or comment on Reddit or elsewhere that mentions a keyword). Mail to the alert
// address (REDDIT_ALERT_ALIAS, default redditalerts@in.precheckd.com) is parsed here, saved as a RedditAlert, triaged and given
// two draft replies by the AI, and shown on the staff "Reddit Replies" page. NOTHING is ever posted by this code: Kent reads the
// thread, edits a draft and posts by hand. We never load Reddit pages (we only see F5Bot's short snippet), never auto-post,
// never create accounts and never get around a ban.
const crypto = require('crypto');
const RedditAlert = require('../models/RedditAlert');
const SubredditNote = require('../models/SubredditNote');

const ALIAS = (process.env.REDDIT_ALERT_ALIAS || 'redditalerts').toLowerCase();
const SENDERS = (process.env.REDDIT_ALERT_SENDERS || 'alerts@f5bot.com,kent@precheckd.com,forwarding-noreply@google.com').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const MODEL = process.env.REDDIT_MODEL || process.env.CHAT_MODEL || 'claude-haiku-4-5-20251001';
const API_URL = 'https://api.anthropic.com/v1/messages';
const DAILY_DRAFTS = Number(process.env.REDDIT_DRAFTS_PER_DAY) || 30;
const BRAND = /pre-?checkd/i;
const apiKey = () => process.env.ANTHROPIC_API_KEY || '';
// Draft replies are OFF unless REDDIT_DRAFTS=on (Kent, Dec 15: just show him the post and he works on the reply with Claude).
const draftsOn = () => process.env.REDDIT_DRAFTS === 'on';
const adminBase = () => `https://${process.env.ADMIN_HOSTNAME || 'admin.precheckd.com'}`;
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Rules Kent has saved per subreddit. Only what he has actually seen is stated here; the rest he adds on the page.
const DEFAULT_NOTES = {
  recruitinghell: 'Rules (from the sidebar): be civil, no spam, stay on topic, nothing racist or sexist, no direct links to a job, NO AI SLOP, no personal information, respect the mods. Posters are often frustrated job seekers: empathy first, no pitch.'
};
const FALLBACK_NOTE = 'No rules saved for this subreddit yet. Be conservative: help first, no links, mention PreCheckd only if it is directly relevant and then with a short founder disclosure.';

// --- Parsing -----------------------------------------------------------------

function decode(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&rsquo;/g, "'");
}

// HTML to plain text, keeping each link as [[url|text]] so the post link survives.
function htmlToLinkedText(html) {
  return decode(String(html || '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => `[[${decode(href)}|${text.replace(/<[^>]+>/g, '').trim()}]]`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

const ITEM = /(Reddit|Hacker News|Lobsters)\s+(Posts?|Comments?|Stories|Submissions?)\s*(?:\(([^)]*)\))?\s*:\s*\[\[([^|\]]+)\|([\s\S]*?)\]\]\s*by\s+(\S+)[ \t]*\n?([\s\S]*?)(?=\n\s*(?:Reddit|Hacker News|Lobsters)\s+(?:Posts?|Comments?|Stories|Submissions?)\b|\nDo you have comments|\n\s*Searching for|\n\s*Want to advertise|$)/g;

// Returns the matches in one F5Bot email: [{ keyword, source, kind, subreddit, url, title, author, snippet }]
function parseAlert(html, text) {
  const body = html ? htmlToLinkedText(html) : String(text || '');
  const parts = body.split(/Keyword:\s*["“]([^"”\n]+)["”]/);
  const out = [];
  for (let i = 1; i < parts.length; i += 2) {
    const keyword = parts[i].trim();
    const section = parts[i + 1] || '';
    let m;
    ITEM.lastIndex = 0;
    while ((m = ITEM.exec(section))) {
      const url = m[4].trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const sub = (m[3] || '').match(/\/r\/([A-Za-z0-9_]+)/);
      out.push({
        keyword, source: m[1], kind: /^comment/i.test(m[2]) ? 'comment' : 'post',
        subreddit: sub ? sub[1].toLowerCase() : '', url, title: m[5].replace(/\s+/g, ' ').trim().slice(0, 300),
        author: m[6].replace(/[^\w-]/g, '').slice(0, 40), snippet: m[7].replace(/\s+/g, ' ').trim().slice(0, 1200)
      });
    }
  }
  return out;
}

const keyFor = (a) => crypto.createHash('sha1').update(`${a.url}|${(a.snippet || '').slice(0, 100)}`).digest('hex');

// --- Notes -------------------------------------------------------------------

const cleanSub = (s) => String(s || '').toLowerCase().replace(/^\/?r\//, '').replace(/[^a-z0-9_]/g, '').slice(0, 40);
async function noteFor(sub) {
  const name = cleanSub(sub);
  if (!name) return '';
  const row = await SubredditNote.findOne({ name });
  return (row && row.notes) || DEFAULT_NOTES[name] || FALLBACK_NOTE;
}
async function saveNote(sub, notes) {
  const name = cleanSub(sub);
  if (!name) return null;
  return SubredditNote.findOneAndUpdate({ name }, { $set: { notes: String(notes || '').slice(0, 2000) } }, { upsert: true, new: true });
}
async function listNotes() {
  const rows = await SubredditNote.find({}).sort({ name: 1 });
  const seen = new Set(rows.map((r) => r.name));
  return [...rows.map((r) => ({ name: r.name, notes: r.notes })), ...Object.keys(DEFAULT_NOTES).filter((n) => !seen.has(n)).map((n) => ({ name: n, notes: DEFAULT_NOTES[n] }))];
}

// --- Draft writer ------------------------------------------------------------

const FACTS = `Facts about PreCheckd you may use (nothing else may be claimed):
- Candidates verify their identity with an ID check; we confirm their jobs and degrees directly with employers and schools; they can take skills tests that have cheating checks.
- Recruiters are ID-verified (email, phone, government ID, face check) before they can post a job.
- Recruiters must set a close date on every job and record an outcome, and every rejection tells the candidate an area to work on.
- There is NO AI scoring or ranking of candidates.
- There is a free tool that checks a recruiter's email address (domain age, whether the website is live, whether others reported the sender).`;

function prompt(a, note) {
  return `You help Kent, a real person who is building PreCheckd (a verified marketplace for tech hiring), write replies to Reddit posts by hand. You see only a short snippet from an alert email, not the whole thread.

${FACTS}

Subreddit notes for r/${a.subreddit || 'unknown'}: ${note}

Alert:
Keyword matched: ${a.keyword}
Type: ${a.kind} (${a.kind === 'comment' ? 'a comment inside a thread; the thread title is below' : 'a top-level post'})
Thread title: ${a.title}
Author of the matched text: ${a.author}
Snippet: ${a.snippet}
${a.isBrand ? 'This mentions PreCheckd itself. Be thankful and factual, answer questions with the facts above only, never argue.' : ''}

Decide:
- relevance: "high" if Kent can add real help and the person would welcome it; "low" if marginal (deep in a chain, little context, not asking anything); "noise" if there is nothing to answer (a meme, a rant with no question, unrelated).
- target: "post" if replying to the original post is the better move, "comment" if replying to the matched comment is, based on what you can see.
- needs_context: true if a good reply depends on the parent comment or the post body that you cannot see.

Then write 2 different replies unless relevance is "noise" (then none). Rules: plain, conversational, a real person typing; 40 to 110 words; help first; NO links or URLs; no emojis, no headings, no bullet lists, no em dashes; do not start with "I'm sorry to hear"; never claim personal experiences; do not mention PreCheckd unless it is directly relevant and the notes allow it, and then say "I'm building PreCheckd" in one short plain sentence; never mention pricing, lawyers or legal approval. If the reply depends on unseen context, say what you are assuming in one short clause.

Return only JSON: {"relevance":"high|low|noise","target":"post|comment","needs_context":true|false,"why":"one short sentence for Kent","drafts":["...","..."]}`;
}

function clean(text) {
  return String(text || '').replace(/https?:\/\/\S+/gi, '').replace(/\s*[—–]\s*/g, ', ').replace(/[*_`#]/g, '').replace(/\s+\n/g, '\n').trim().slice(0, 900);
}

function parseResult(raw) {
  let o;
  try { o = JSON.parse(String(raw).replace(/^```json\s*|```$/g, '').trim()); } catch (e) { return null; }
  const relevance = ['high', 'low', 'noise'].includes(o.relevance) ? o.relevance : 'low';
  const drafts = relevance === 'noise' ? [] : (Array.isArray(o.drafts) ? o.drafts : []).map(clean).filter((d) => d.length >= 20).slice(0, 2);
  return { relevance, replyTarget: o.target === 'comment' ? 'comment' : 'post', needsContext: Boolean(o.needs_context), why: String(o.why || '').replace(/[<>]/g, '').slice(0, 200), drafts };
}

async function draftsToday(now = new Date()) {
  const day = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  day.setHours(0, 0, 0, 0);
  const offset = now.getTime() - new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' })).getTime();
  return RedditAlert.countDocuments({ draftedAt: { $gte: new Date(day.getTime() + offset) } });
}

// Triage and write drafts for one alert. Fills the alert in and saves it; never throws on AI trouble.
async function draftFor(alert, { fetchImpl = fetch, now = new Date() } = {}) {
  if (!draftsOn()) return { skipped: 'off' };
  if (!apiKey()) return { skipped: 'no key' };
  if (await draftsToday(now) >= DAILY_DRAFTS) return { skipped: 'daily limit' };
  try {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 20000);
    const res = await fetchImpl(API_URL, { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 700, temperature: 0.7, messages: [{ role: 'user', content: prompt(alert, await noteFor(alert.subreddit)) }] }) });
    clearTimeout(timer);
    if (!res.ok) { console.error('[reddit] draft API error:', res.status); return { skipped: 'api' }; }
    const data = await res.json();
    const out = parseResult((data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
    if (!out) return { skipped: 'parse' };
    Object.assign(alert, { relevance: out.relevance, replyTarget: out.replyTarget, needsContext: out.needsContext, why: out.why, drafts: out.drafts, draftedAt: new Date() });
    alert.status = out.relevance === 'noise' && !alert.isBrand ? 'ignored' : 'drafted';
    await alert.save();
    return { ok: true };
  } catch (e) { console.error('[reddit] draft failed:', e.name === 'AbortError' ? 'timeout' : e.message); return { skipped: 'error' }; }
}

// Kent's own Reddit names: his comments match the alert keywords too, so they never become alerts.
// Kent_Builds is built in; REDDIT_MY_USERNAMES (comma list, in Render) adds more.
const myNames = () => ['kent_builds'].concat(String(process.env.REDDIT_MY_USERNAMES || '').split(',')).map((n) => n.trim().replace(/^u\//i, '').toLowerCase()).filter(Boolean);
const isMine = (author) => Boolean(author) && myNames().includes(String(author).replace(/^u\//i, '').toLowerCase());

// --- Intake ------------------------------------------------------------------

async function addAlert(item, extra = {}, opts = {}) {
  if (isMine(item.author)) return null;
  const fields = { ...item, ...extra, isBrand: BRAND.test(`${item.keyword} ${item.title} ${item.snippet}`) && BRAND.test(item.keyword || '') };
  const dedupeKey = keyFor(fields);
  if (await RedditAlert.findOne({ dedupeKey })) return null;
  let alert;
  try { alert = await RedditAlert.create({ ...fields, dedupeKey }); } catch (e) { if (e && e.code === 11000) return null; throw e; }
  await draftFor(alert, opts);
  if (alert.isBrand) await brandEmail(alert).catch((e) => console.error('[reddit] brand email failed:', e.message));
  return alert;
}

async function brandEmail(a) {
  return require('./emailService').sendStaffAlertEmail({
    subject: 'Someone mentioned PreCheckd', headline: 'PreCheckd was mentioned',
    paragraphs: [`${esc(a.source)}${a.subreddit ? ' r/' + esc(a.subreddit) : ''}: ${esc(a.title)}`, `"${esc(a.snippet.slice(0, 300))}"`],
    buttonUrl: `${adminBase()}/reddit-replies`, buttonLabel: 'Open Reddit Replies'
  });
}

// Mail to the alert address. `full` is the fetched Resend message. Only known senders are accepted.
async function handleMessage({ emailId, from, subject, html, text }, opts = {}) {
  const address = String(from || '').toLowerCase().match(/<?([^<>\s]+@[^<>\s]+)>?\s*$/);
  const sender = address ? address[1] : '';
  if (!SENDERS.includes(sender)) return { dropped: true };
  const items = parseAlert(html, text);
  let added = 0;
  for (const item of items) { if (await addAlert(item, { emailId }, opts)) added++; }
  if (!items.length) {
    const raw = (html ? htmlToLinkedText(html) : String(text || '')).slice(0, 3000);
    const key = crypto.createHash('sha1').update(`${emailId}|other`).digest('hex');
    if (!(await RedditAlert.findOne({ dedupeKey: key }))) {
      await RedditAlert.create({ dedupeKey: key, emailId, kind: 'other', status: 'other', title: String(subject || '(no subject)').slice(0, 200), rawText: raw });
      added++;
    }
  }
  return { added, parsed: items.length };
}

// Pasted text from the staff page (fallback when an alert did not arrive or parse).
async function addPasted({ title, subreddit, text, kind, url, author }, opts = {}) {
  const snippet = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
  if (!snippet && !title) return null;
  const item = { source: 'Reddit', kind: kind === 'comment' ? 'comment' : 'post', keyword: 'pasted', subreddit: cleanSub(subreddit), url: /^https?:\/\//i.test(url || '') ? String(url).trim() : '', title: String(title || '').slice(0, 300), author: String(author || '').slice(0, 40), snippet };
  const alert = await RedditAlert.create({ ...item, dedupeKey: crypto.randomBytes(12).toString('hex') });
  await draftFor(alert, opts);
  return alert;
}

// --- Staff page --------------------------------------------------------------

const waitingFilter = { status: { $in: ['new', 'drafted'] }, kind: { $ne: 'other' } };
const waitingCount = () => RedditAlert.countDocuments(waitingFilter);

async function listQueue() {
  const waiting = (await RedditAlert.find(waitingFilter).sort({ receivedAt: -1 }).limit(100)).map((r) => r.toObject ? r.toObject() : r).filter((r) => !isMine(r.author));
  const rank = { high: 0, '': 1, low: 2, noise: 3 };
  waiting.sort((a, b) => (Number(Boolean(b.isBrand)) - Number(Boolean(a.isBrand))) || (rank[a.relevance] - rank[b.relevance]) || (new Date(b.receivedAt) - new Date(a.receivedAt)));
  const ignored = await RedditAlert.find({ status: 'ignored' }).sort({ receivedAt: -1 }).limit(20);
  const other = await RedditAlert.find({ status: 'other' }).sort({ receivedAt: -1 }).limit(10);
  const recent = await RedditAlert.find({ status: { $in: ['posted', 'skipped'] } }).sort({ handledAt: -1 }).limit(10);
  return { waiting, ignored, other, recent };
}

async function setStatus(id, status) {
  const a = await RedditAlert.findById(id);
  if (!a) return null;
  if (status === 'restore') a.status = a.drafts.length ? 'drafted' : 'new';
  else { a.status = status; a.handledAt = new Date(); }
  await a.save();
  return a;
}

async function redraft(id, opts) {
  const a = await RedditAlert.findById(id);
  if (!a || a.kind === 'other') return { error: 'missing' };
  const r = await draftFor(a, opts);
  return r;
}

module.exports = { isMine, draftsOn, ALIAS, SENDERS, parseAlert, htmlToLinkedText, keyFor, addAlert, handleMessage, addPasted, draftFor, parseResult, clean, prompt, noteFor, saveNote, listNotes, waitingCount, listQueue, setStatus, redraft, cleanSub, DAILY_DRAFTS, DEFAULT_NOTES };
