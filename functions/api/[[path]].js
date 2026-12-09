// Wordle Wars API: the page's calls, backed by the D1 database "wordle-wars" (binding DB).
// POST /api/<fn> with {args:[...]}: saveScore, saveTalk, removeScore, addPlayer, practiceGet, practiceGuess, pushNote,
// and (these also see the signed-in account) me, authEmail, authCode, authGoogle, logout, setName, setReminder, practiceStart, dailyGet, dailyGuess,
// getData, chatGet, chatPost, chatDelete, chatPushSet, adminList, adminApprove, adminKick, announce, pushOn, pushOff, pushTest.
// Groups (Dec 3, 2026): getData and the chat calls take a group id first and refuse anyone who isn't an active member of it.
// myGroups (with the join requests for every group the player admins), createGroup, joinGroup (invite code), leaveGroup,
// and groupAdmin (the group admin's tools: approve, decline, remove, makeAdmin, rename, newCode, recap, roast, period, reset, delete).
// Same rules and answer shapes as the old Apps Script, so the page only swapped its call() helper.
// Key-protected (header x-key = secret WW_KEY): GET /api/remind (who gets tonight's 8 PM email, on unless they opted out; goes to the reminder email or else the sign-in email; the Apps Script sends it),
// POST /api/push/send (8 PM push to phones whose player hasn't logged or played today; the Apps Script triggers it),
// POST /api/admin/import (copy everything from the old sheet) and GET /api/admin/compare (old answer vs new, row for row).
import { ANSWERS, ALLOWED } from "../../lib/words.js";

const TZ = "America/Chicago";
const TALK_MAX = 500; // a chat message
// The new way: today's Wordle logs its own score. Nov 25 to 30 is a test run (kept in the daily table, no crown);
// from Dec 1 the old Log tab is closed for new days and today's Wordle writes straight into scores.
const TRIAL_START = "2026-11-25", CUTOVER = "2026-12-01";
const ADMIN = "goldenreeves34@gmail.com";
const FROM = "Wordle Wars <noreply@reevesrestorations.com>";
const SCRIPT_URL ="https://script.google.com/macros/s/AKfycbxA7vOHXjLNmuVIoh2dwcK9WDefszC05_E5DRNbcLeIkQEJ-Mq8ufyxjcpAQcWzd8ip/exec";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
class Oops extends Error {}

function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const dayOf = iso => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
// Missed days (Dec 6, 2026): a player can go back and play any missed day from CUTOVER through yesterday.
function pastDate(date) {
  date = String(date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < CUTOVER || date >= today()) throw new Oops("You can only go back to a missed day since Dec 1.");
  return date;
}
function addDays(s, n) {
  const p = s.split("-").map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2]) + n * 864e5).toISOString().slice(0, 10);
}
function puzzleOf(s) {
  const p = s.split("-").map(Number);
  return Math.round((Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(2021, 5, 19)) / 864e5);
}
function checkDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Oops("That date looks wrong.");
  const t = today(), first = t.slice(0, 8) + "01", y = addDays(t, -1);
  const start = y < first ? y : first;
  if (date > t || date < start) throw new Oops("You can only log days from this month.");
}
const cleanTalk = text => String(text || "").replace(/[<>]/g, "").replace(/\r/g, "").trim().slice(0, TALK_MAX);
const log = (db, action, detail) => db.prepare("INSERT INTO history (at, by, action, detail) VALUES (?, 'website', ?, ?)")
  .bind(new Date().toISOString(), action, JSON.stringify(detail));
async function playerExists(db, id) {
  return !!(await db.prepare("SELECT 1 FROM players WHERE id = ?").bind(id).first());
}
function talkStmt(db, group, player, date, text) {
  const at = new Date().toISOString();
  // OR IGNORE: a double tap in the same millisecond must not roll back the score saved with it.
  return db.prepare("INSERT OR IGNORE INTO talk (id, player, date, puzzle, text, at, group_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(at + "_" + player, player, date, puzzleOf(date), text, at, group);
}

// Colors for a guess: g = right spot, y = in the word elsewhere, x = not in it (repeat letters handled like Wordle).
function marks(answer, guess) {
  const m = Array(5).fill("x"), left = {};
  for (let i = 0; i < 5; i++) {
    if (guess[i] === answer[i]) m[i] = "g";
    else left[answer[i]] = (left[answer[i]] || 0) + 1;
  }
  for (let i = 0; i < 5; i++) if (m[i] === "x" && left[guess[i]]) { m[i] = "y"; left[guess[i]]--; }
  return m.join("");
}
function gameView(answer, rows) {
  const won = rows.includes(answer), over = won || rows.length >= 6;
  return { rows: rows.map(w => ({ w, m: marks(answer, w) })), status: won ? "won" : over ? "lost" : "playing", ...(over ? { answer } : {}) };
}

// ---------- Today's word: a fixed shuffle of ANSWERS seeded by the secret WW_KEY, one word per day from TRIAL_START ----------
// No repeats until the list runs out. Editing ANSWERS reshuffles the days after that edit.
let ORDER = null;
async function dailyOrder(env) {
  if (ORDER) return ORDER;
  if (!env.WW_KEY) throw new Error("WW_KEY is not set.");
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ww-daily:" + env.WW_KEY)));
  let s = (h[0] | h[1] << 8 | h[2] << 16 | h[3] << 24) >>> 0;
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const a = ANSWERS.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return (ORDER = a);
}
const dayIndex = date => Math.round((Date.parse(date) - Date.parse(TRIAL_START)) / 864e5);
async function wordFor(env, date) {
  const o = await dailyOrder(env), n = o.length;
  return o[((dayIndex(date) % n) + n) % n];
}

// ---------- Accounts and sessions ----------
const enc = s => new TextEncoder().encode(s);
async function sha(s) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(s)))].map(x => x.toString(16).padStart(2, "0")).join("");
}
const randHex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, "0")).join("");
const cleanEmail = e => String(e || "").trim().toLowerCase().slice(0, 120);
const cleanName = n => String(n || "").replace(/[<>]/g, "").trim().slice(0, 20);
const COOKIE = "ww_s";
async function getAccount(db, request) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)ww_s=([a-f0-9]{64})/);
  if (!m) return null;
  return db.prepare("SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.token = ? AND s.expires > ? AND a.status <> 'kicked'")
    .bind(await sha(m[1]), new Date().toISOString()).first();
}
function meView(a, env) {
  const base = { googleClientId: env.GOOGLE_CLIENT_ID || "", emailReady: !!env.RESEND_API_KEY, vapidKey: env.VAPID_PUBLIC || "" };
  if (!a) return { ...base, signedIn: false };
  return { ...base, signedIn: true, email: a.email, name: a.name, status: a.status, player: a.player, admin: a.email === ADMIN };
}
// Signs an email in (making the account the first time) and sets the session cookie.
// An email that matches a player's reminder email is linked to that player and approved; anyone else waits for Golden.
async function login(c, email, name) {
  const { db, env } = c;
  let a = await db.prepare("SELECT * FROM accounts WHERE email = ?").bind(email).first();
  if (a && a.status === "kicked") throw new Oops("This account was removed from Wordle Wars.");
  const now = new Date(), steps = [];
  if (!a) {
    const p = await db.prepare("SELECT id, name FROM players WHERE lower(email) = ? AND id NOT IN (SELECT player FROM accounts) ORDER BY rowid").bind(email).first();
    // No site-wide approval since Dec 3, 2026: a new account plays right away and counts only in groups that let it in.
    a = { id: randHex(12), email, name: p ? p.name : cleanName(name), player: p ? p.id : "", status: "approved" };
    // A name already on the board makes no new player (it may be them with another email): the account waits on the name
    // screen and shows on Golden's Admin page, where he can link it to their player.
    if (!a.player && a.name && !(await nameTaken(db, a.name))) { const np = await newPlayer(db, a.name); a.player = np.id; steps.push(np.stmt); }
    steps.push(db.prepare("INSERT INTO accounts (id, email, name, player, status, created) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(a.id, a.email, a.name, a.player, a.status, now.toISOString()), log(db, "signup", { email, player: a.player, status: a.status }));
  }
  const token = randHex(32);
  steps.push(
    db.prepare("DELETE FROM sessions WHERE expires < ?").bind(now.toISOString()),
    db.prepare("INSERT INTO sessions (token, account, expires) VALUES (?, ?, ?)").bind(await sha(token), a.id, new Date(+now + 365 * 864e5).toISOString()),
  );
  await db.batch(steps);
  return new Response(JSON.stringify(meView(a, env)), { headers: {
    "content-type": "application/json", "cache-control": "no-store",
    "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`,
  } });
}
async function nameTaken(db, name) {
  return !!(await db.prepare("SELECT 1 FROM players WHERE lower(name) = lower(?)").bind(name).first());
}
// A new player row for an account, with a unique slug id. Returns the id and the insert (to run in a batch).
async function newPlayer(db, name) {
  const taken = (await db.prepare("SELECT id FROM players").all()).results.map(r => r.id);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24) || "player";
  let id = base, k = 2;
  while (taken.includes(id)) { id = base + k; k++; }
  return { id, stmt: db.prepare("INSERT INTO players (id, name, ord, remind, email, joined) VALUES (?, ?, ?, 1, '', ?)").bind(id, name, taken.length + 1, today()) };
}
function needPlayer(c) {
  const a = c.account;
  if (!a) throw new Oops("Sign in first.");
  if (a.status !== "approved") throw new Oops("Golden still needs to approve your account.");
  if (!a.player) throw new Oops("Your account isn't linked to a player yet.");
  return a;
}
function needAdmin(c) {
  if (!c.account || c.account.email !== ADMIN) throw new Oops("Only Golden can do that.");
}

// The signed-in player must be an active member of the group. A group that doesn't exist gets the same refusal,
// so nobody can learn a group exists from its id.
async function needMember(c, group) {
  if (!c.account) throw new Oops("Sign in on the Play tab to see the Board.");
  const a = needPlayer(c), g = Number(group);
  const m = Number.isInteger(g) && await c.db.prepare("SELECT 1 FROM memberships WHERE group_id = ? AND player_id = ? AND status = 'active'").bind(g, a.player).first();
  if (!m) throw new Oops("You're not in that group.");
  return g;
}

// ---------- Group helpers ----------
const ROASTS = ["clean", "spicy", "unhinged"]; // the weekly recap's roast level (prompt 4)
const KINDS = ["month", "week", "2week"]; // champ periods: calendar month, Monday to Sunday, fixed two-week blocks from Mon Nov 30, 2026
const startOf = g => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(g.created_at));
function settingsOf(g) { try { return JSON.parse(g.settings || "{}") || {}; } catch { return {}; } }
// Last day of the calendar period of this kind that holds date d (same math as periodBounds in public/index.html).
function periodEnd(kind, d) {
  if (kind === "month") { const p = d.split("-").map(Number); return new Date(Date.UTC(p[0], p[1], 0)).toISOString().slice(0, 10); }
  const n = kind === "week" ? 7 : 14, k = Math.floor((Date.parse(d) - Date.parse("2026-11-30")) / 864e5 / n);
  return addDays("2026-11-30", k * n + n - 1);
}
// A group name: 2 to 30 characters, at least 2 letters or numbers, no links.
function cleanGroupName(n) {
  n = String(n || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  if (n.length < 2 || n.length > 30) throw new Oops("Give the group a name of 2 to 30 characters.");
  if ((n.match(/[a-z0-9]/gi) || []).length < 2 || /https?:|www\.|\.(com|net|org|io|ly)\b/i.test(n) || /(.)\1{5,}/.test(n)) throw new Oops("Pick a real name for the group.");
  return n;
}

// One group's Board, Champs, Players and talk: only its active members, and only their scores from the day they joined it
// (founding members of the family group count from the start, as before groups). start: the day the group began (Central);
// the page counts nothing before it, and 6 a day for a member's days before their join day (since).
async function getData(c, group) {
  const db = c.db, g = await needMember(c, group);
  const mem = "JOIN memberships m ON m.player_id = x.player AND m.group_id = ?1 AND m.status = 'active'";
  const [gr, p, s, a, ch, t, d, rq] = await db.batch([
    db.prepare("SELECT name, created_at, settings, invite FROM groups WHERE id = ?").bind(g),
    db.prepare("SELECT p.*, m.joined AS since, m.founding, m.role FROM memberships m JOIN players p ON p.id = m.player_id WHERE m.group_id = ?1 AND m.status = 'active' ORDER BY p.rowid").bind(g),
    db.prepare("SELECT x.* FROM scores x " + mem + " WHERE m.founding = 1 OR x.date >= m.joined ORDER BY x.rowid").bind(g),
    db.prepare("SELECT * FROM adjustments WHERE group_id = ? ORDER BY rowid").bind(g),
    db.prepare("SELECT * FROM champions WHERE group_id = ? ORDER BY rowid").bind(g),
    db.prepare("SELECT * FROM talk WHERE group_id = ? ORDER BY at DESC LIMIT 30").bind(g), // newest first; the page's unread dot on Chat
    db.prepare("SELECT x.player, x.date, x.score FROM daily x " + mem + " WHERE x.score IS NOT NULL AND x.date < ?2 ORDER BY x.date").bind(g, CUTOVER),
    db.prepare("SELECT p.id, p.name FROM memberships m JOIN players p ON p.id = m.player_id WHERE m.group_id = ? AND m.status = 'pending' ORDER BY m.rowid").bind(g),
  ]);
  const row = gr.results[0], set = settingsOf(row), start = startOf(row);
  const role = (p.results.find(x => x.id === c.account.player) || {}).role;
  return {
    group: g, name: row.name, role, invite: row.invite,
    periods: set.periods && set.periods.length ? set.periods : [{ from: start, kind: "month" }],
    resets: Array.isArray(set.resets) ? set.resets : [],
    recap: set.recap !== false, roast: ROASTS.includes(set.roast) ? set.roast : "clean",
    requests: role === "admin" ? rq.results : [],
    start,
    players: p.results.map(x => ({ id: x.id, name: x.name, order: Number(x.ord) || 99, remind: !!x.remind, joined: x.since, since: x.founding ? "" : x.since, role: x.role })),
    // late: the day (Central) a missed day was played, when after the day itself. The page counts it only if it was played
    // by the end of that group's champ period; after that it's just for fun and the day stays a 7.
    scores: s.results.map(x => ({ id: x.id, player: x.player, puzzle: x.puzzle, date: x.date, month: x.month, guesses: x.guesses,
      ...(x.date >= CUTOVER && x.at && dayOf(x.at) > x.date ? { late: dayOf(x.at) } : {}) })),
    adj: a.results.map(x => ({ player: x.player, month: x.month, total: Number(x.total) || 0, through: x.through })),
    champs: ch.results.map(x => ({ id: x.month, players: String(x.players).split(",").map(v => v.trim().toLowerCase()).filter(String), total: x.total == null ? null : Number(x.total) })),
    talk: t.results.map(x => ({ id: x.id, player: x.player, kind: x.kind, date: x.date, puzzle: x.puzzle, text: x.text, at: x.at })),
    trial: d.results.map(x => ({ player: x.player, date: x.date, guesses: x.score })),
    today: today(),
  };
}

const ACTIONS = {
  async saveScore(db, player, date, guesses, talk) {
    player = String(player); date = String(date); guesses = Number(guesses);
    if (!(await playerExists(db, player))) throw new Oops("Pick your name first.");
    checkDate(date);
    if (today() >= CUTOVER) throw new Oops("Scores log themselves now. Play today's Wordle on the Play tab.");
    if (!(guesses >= 1 && guesses <= 7 && Math.floor(guesses) === guesses)) throw new Oops("Pick 1 to 6, or X.");
    const n = puzzleOf(date), id = n + "_" + player, text = cleanTalk(talk);
    const steps = [
      db.prepare("INSERT INTO scores (id, player, puzzle, date, month, guesses, at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET guesses = excluded.guesses, at = excluded.at")
        .bind(id, player, n, date, date.slice(0, 7), guesses, new Date().toISOString()),
      log(db, "saveScore", { player, date, guesses }),
    ];
    if (text) steps.push(talkStmt(db, 1, player, date, text), log(db, "saveTalk", { player, date, text }));
    await db.batch(steps);
    return { ok: true };
  },

  async saveTalk(db, player, text) {
    player = String(player); text = cleanTalk(text);
    if (today() >= CUTOVER) throw new Oops("Sign in on the Play tab to talk trash.");
    if (!(await playerExists(db, player))) throw new Oops("Pick your name first.");
    if (!text) throw new Oops("Type some trash talk first.");
    const date = today();
    await db.batch([talkStmt(db, 1, player, date, text), log(db, "saveTalk", { player, date, text })]);
    return { ok: true };
  },

  async removeScore(db, player, date) {
    player = String(player); date = String(date);
    checkDate(date);
    if (today() >= CUTOVER) throw new Oops("Scores log themselves now.");
    const id = puzzleOf(date) + "_" + player;
    await db.batch([db.prepare("DELETE FROM scores WHERE id = ?").bind(id), log(db, "removeScore", { player, date })]);
    return { ok: true };
  },

  async addPlayer(db, name) {
    name = String(name || "").replace(/[<>]/g, "").trim().slice(0, 20);
    if (!name) throw new Oops("Type a name first.");
    if (today() >= CUTOVER) throw new Oops("New players sign up on the Play tab.");
    const taken = (await db.prepare("SELECT id FROM players").all()).results.map(r => r.id);
    if (taken.length >= 30) throw new Oops("The roster is full.");
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24) || "player";
    let id = base, k = 2;
    while (taken.includes(id)) { id = base + k; k++; }
    await db.batch([
      db.prepare("INSERT INTO players (id, name, ord, remind, email, joined) VALUES (?, ?, ?, 0, '', ?)").bind(id, name, taken.length + 1, today()),
      log(db, "addPlayer", { id, name }),
    ]);
    return { ok: true };
  },

  // The service worker asks this when a push lands: the note waiting for this phone (a join request, say), or null for the
  // 8 PM "today's word" push. A note is read once and is good for 10 minutes. The push address is the phone's own secret.
  async pushNote(db, endpoint) {
    endpoint = String(endpoint || "");
    const n = await db.prepare("SELECT text, kind FROM push_notes WHERE endpoint = ? AND at > ?").bind(endpoint, new Date(Date.now() - 600e3).toISOString()).first();
    await db.prepare("DELETE FROM push_notes WHERE endpoint = ?").bind(endpoint).run();
    return { note: n ? n.text : null, kind: n ? n.kind : "" }; // kind "chat": sw.js adds one to the icon's red badge
  },

  // Practice Wordle: anyone, unlimited, never touches the scoreboard (practiceStart is in SESSION_ACTIONS).
  async practiceGet(db, id) {
    const g = await db.prepare("SELECT answer, guesses FROM practice WHERE id = ?").bind(String(id)).first();
    if (!g) throw new Oops("That game expired. Start a new one.");
    return gameView(g.answer, g.guesses ? g.guesses.split(",") : []);
  },

  async practiceGuess(db, id, guess) {
    id = String(id); guess = String(guess || "").toLowerCase();
    const g = await db.prepare("SELECT answer, guesses FROM practice WHERE id = ?").bind(id).first();
    if (!g) throw new Oops("That game expired. Start a new one.");
    const rows = g.guesses ? g.guesses.split(",") : [];
    if (rows.length >= 6 || rows.includes(g.answer)) throw new Oops("That game is over.");
    if (!/^[a-z]{5}$/.test(guess)) throw new Oops("Five letters, please.");
    if (!ALLOWED.has(guess)) throw new Oops("Not in the word list.");
    rows.push(guess);
    await db.prepare("UPDATE practice SET guesses = ? WHERE id = ?").bind(rows.join(","), id).run();
    const v = gameView(g.answer, rows);
    return { marks: v.rows[rows.length - 1].m, status: v.status, ...(v.answer ? { answer: v.answer } : {}) };
  },

};

// Calls that see the signed-in account: c = { db, env, request, account }.
const SESSION_ACTIONS = {
  me: c => meView(c.account, c.env),

  // Only the signed-in player's own reminder (Golden can change anyone's).
  async setReminder(c, id, on, email) {
    const db = c.db, a = needPlayer(c);
    id = String(id); email = String(email || "").trim();
    if (id !== a.player && a.email !== ADMIN) throw new Oops("You can only change your own reminder.");
    if (on && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Oops("That email address doesn't look right.");
    if (!(await playerExists(db, id))) throw new Oops("That player is gone.");
    const stmt = on
      ? (email ? db.prepare("UPDATE players SET remind = 1, email = ? WHERE id = ?").bind(email, id) : db.prepare("UPDATE players SET remind = 1 WHERE id = ?").bind(id))
      : db.prepare("UPDATE players SET remind = 0, email = '' WHERE id = ?").bind(id);
    await db.batch([stmt, log(db, "setReminder", { id, on: !!on, by: a.player })]);
    return { ok: true };
  },

  async pushOn(c, id, endpoint) {
    id = String(id); endpoint = String(endpoint || "");
    if (!pushOk(endpoint)) throw new Oops("That phone's push address isn't one we can use.");
    if (!(await playerExists(c.db, id))) throw new Oops("That player is gone.");
    await c.db.batch([
      c.db.prepare("INSERT INTO push_subs (endpoint, player, at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET player = excluded.player").bind(endpoint, id, new Date().toISOString()),
      log(c.db, "pushOn", { id }),
    ]);
    return { ok: true };
  },

  async pushOff(c, endpoint) {
    await c.db.batch([c.db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(String(endpoint || "")), log(c.db, "pushOff", {})]);
    return { ok: true };
  },

  // Sends one push to this phone right now, so it can be checked without waiting for 8 PM.
  async pushTest(c, endpoint) {
    endpoint = String(endpoint || "");
    if (!(await c.db.prepare("SELECT 1 FROM push_subs WHERE endpoint = ?").bind(endpoint).first())) throw new Oops("Turn push on first.");
    const status = await sendPush(c.env, endpoint);
    if (status < 200 || status > 299) throw new Oops("The push didn't go through (" + status + ").");
    return { ok: true };
  },

  async authEmail(c, email) {
    const { db, env, request } = c;
    email = cleanEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Oops("That email address doesn't look right.");
    if (!env.RESEND_API_KEY) throw new Oops("Email sign-in isn't ready yet. Use Continue with Google.");
    const ip = request.headers.get("cf-connecting-ip") || "", now = Date.now();
    const r = await db.prepare("SELECT (SELECT count(*) FROM codes WHERE ip = ? AND at > ?) AS ipn, (SELECT count(*) FROM codes WHERE email = ? AND at > ?) AS recent")
      .bind(ip, new Date(now - 3600e3).toISOString(), email, new Date(now - 60e3).toISOString()).first();
    if (r.recent) throw new Oops("A code is on its way. Give it a minute before asking again.");
    if (r.ipn >= 10) throw new Oops("Too many codes from here. Try again in an hour.");
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, "0");
    const sent = await resend(env, "emails", { from: FROM, to: [email], subject: code + " is your Wordle Wars code",
      text: "Your Wordle Wars sign-in code is " + code + ". It works for 10 minutes.\n\nIf you didn't ask for this, you can ignore this email." });
    if (!sent.ok) { console.error("resend", sent.status, await sent.text()); throw new Oops("Couldn't send the email. Try again in a minute."); }
    await db.batch([
      db.prepare("DELETE FROM codes WHERE at < ?").bind(new Date(now - 864e5).toISOString()),
      db.prepare("INSERT INTO codes (email, ip, code_hash, at, tries) VALUES (?, ?, ?, ?, 0)").bind(email, ip, await sha(email + ":" + code), new Date(now).toISOString()),
    ]);
    return { sent: true };
  },

  async authCode(c, email, code) {
    const { db } = c;
    email = cleanEmail(email); code = String(code || "").replace(/\D/g, "");
    const row = await db.prepare("SELECT id, code_hash, tries FROM codes WHERE email = ? AND at > ? ORDER BY at DESC LIMIT 1")
      .bind(email, new Date(Date.now() - 600e3).toISOString()).first();
    if (!row || row.tries >= 5) throw new Oops("That code expired. Ask for a new one.");
    if (row.code_hash !== await sha(email + ":" + code)) {
      await db.prepare("UPDATE codes SET tries = tries + 1 WHERE id = ?").bind(row.id).run();
      throw new Oops("That code doesn't match. Check the email and try again.");
    }
    await db.prepare("DELETE FROM codes WHERE email = ?").bind(email).run();
    return login(c, email, "");
  },

  async authGoogle(c, credential) {
    const { env } = c;
    if (!env.GOOGLE_CLIENT_ID) throw new Oops("Google sign-in isn't ready yet.");
    const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(credential || "")));
    const t = r.ok ? await r.json() : null;
    if (!t || t.aud !== env.GOOGLE_CLIENT_ID || !["accounts.google.com", "https://accounts.google.com"].includes(t.iss) ||
      String(t.email_verified) !== "true" || !t.email) throw new Oops("Google sign-in didn't go through. Try again.");
    return login(c, cleanEmail(t.email), t.given_name || t.name || "");
  },

  async logout(c) {
    const m = (c.request.headers.get("cookie") || "").match(/(?:^|;\s*)ww_s=([a-f0-9]{64})/);
    if (m) await c.db.prepare("DELETE FROM sessions WHERE token = ?").bind(await sha(m[1])).run();
    return new Response(JSON.stringify(meView(null, c.env)), { headers: {
      "content-type": "application/json", "cache-control": "no-store", "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    } });
  },

  // The name a new account wants on the board: makes its player (no waiting for Golden since Dec 3, 2026).
  async setName(c, name) {
    const a = c.account;
    if (!a) throw new Oops("Sign in first.");
    if (a.player) throw new Oops("Your name is set by your player.");
    name = cleanName(name);
    if (!name) throw new Oops("Type a name first.");
    if (await nameTaken(c.db, name)) throw new Oops("That name's taken. If it's you, ask Golden to link this account to your scores. If not, add a last initial.");
    const np = await newPlayer(c.db, name);
    await c.db.batch([np.stmt, c.db.prepare("UPDATE accounts SET name = ?, player = ? WHERE id = ?").bind(name, np.id, a.id), log(c.db, "newPlayer", { email: a.email, player: np.id })]);
    return meView({ ...a, name, player: np.id }, c.env);
  },

  async practiceStart(c) {
    const { db, env } = c, id = randHex(16), now = Date.now(), t = today();
    // Never hand out a word that's coming up as today's Wordle in the next 30 days.
    const soon = new Set();
    for (let i = 0; i <= 30; i++) soon.add(await wordFor(env, addDays(t, i)));
    const pool = ANSWERS.filter(w => !soon.has(w));
    await db.batch([
      db.prepare("DELETE FROM practice WHERE at < ?").bind(new Date(now - 2 * 864e5).toISOString()),
      db.prepare("INSERT INTO practice (id, answer, guesses, at) VALUES (?, ?, '', ?)")
        .bind(id, pool[Math.floor(Math.random() * pool.length)], new Date(now).toISOString()),
    ]);
    return { id };
  },

  // Today's Wordle: one game per player per day. The answer stays here; the page gets colors, and the word only once the game ends.
  // With a date: a missed day (pastDate). Without one: today's game plus missed, the days since the player joined
  // (from CUTOVER, at most 60 back) they haven't finished.
  async dailyGet(c, day) {
    const a = needPlayer(c), date = day ? pastDate(day) : today();
    const g = await c.db.prepare("SELECT guesses FROM daily WHERE id = ?").bind(date + "_" + a.player).first();
    const out = { date, ...gameView(await wordFor(c.env, date), g && g.guesses ? g.guesses.split(",") : []) };
    if (day) return out;
    const p = await c.db.prepare("SELECT joined FROM players WHERE id = ?").bind(a.player).first();
    const from = [CUTOVER, addDays(date, -60), p && /^\d{4}-\d{2}-\d{2}$/.test(p.joined) ? p.joined : ""].sort().pop();
    const done = new Set((await c.db.prepare("SELECT date FROM daily WHERE player = ? AND date >= ? AND score IS NOT NULL").bind(a.player, from).all()).results.map(r => r.date));
    out.missed = [];
    for (let d = addDays(date, -1); d >= from; d = addDays(d, -1)) if (!done.has(d)) out.missed.push(d);
    return out;
  },

  async dailyGuess(c, guess, day) {
    const { db, env } = c, a = needPlayer(c), date = day ? pastDate(day) : today(), id = date + "_" + a.player;
    guess = String(guess || "").toLowerCase();
    if (!/^[a-z]{5}$/.test(guess)) throw new Oops("Five letters, please.");
    if (!ALLOWED.has(guess)) throw new Oops("Not in the word list.");
    await db.prepare("INSERT OR IGNORE INTO daily (id, player, account, date, guesses, score, at) VALUES (?, ?, ?, ?, '', NULL, ?)")
      .bind(id, a.player, a.id, date, new Date().toISOString()).run();
    const g = await db.prepare("SELECT guesses FROM daily WHERE id = ?").bind(id).first();
    const answer = await wordFor(env, date), before = g.guesses ? g.guesses.split(",") : [];
    if (before.length >= 6 || before.includes(answer)) throw new Oops(day ? "You already finished that day's Wordle." : "You already finished today's Wordle.");
    const rows = before.concat(guess), v = gameView(answer, rows);
    const score = v.status === "won" ? rows.length : v.status === "lost" ? 7 : null;
    // Only counts if nobody else wrote in between: stops sending many guesses at once to see extra colors.
    const r = await db.prepare("UPDATE daily SET guesses = ?, score = ?, at = ? WHERE id = ? AND guesses = ?")
      .bind(rows.join(","), score, new Date().toISOString(), id, g.guesses).run();
    if (!r.meta.changes) throw new Oops("One guess at a time. Try again.");
    if (score != null) {
      const steps = [log(db, "dailyDone", { player: a.player, date, score, ...(day ? { late: today() } : {}) })];
      if (date >= CUTOVER) steps.push(db.prepare("INSERT INTO scores (id, player, puzzle, date, month, guesses, at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET guesses = excluded.guesses, at = excluded.at")
        .bind(puzzleOf(date) + "_" + a.player, a.player, puzzleOf(date), date, date.slice(0, 7), score, new Date().toISOString()));
      await db.batch(steps);
    }
    return { marks: v.rows[rows.length - 1].m, status: v.status, ...(v.answer ? { answer: v.answer } : {}) };
  },

  getData: (c, group) => getData(c, group),

  // ---------- Chat (Dec 3, 2026): one group chat per group, in the talk table. kind 'announcer' is the weekly recap. ----------
  async chatGet(c, group) {
    const g = await needMember(c, group);
    const r = await c.db.prepare("SELECT id, player, kind, text, at FROM talk WHERE group_id = ? ORDER BY at DESC LIMIT 100").bind(g).all();
    return { group: g, chat: r.results.reverse() };
  },

  async chatPost(c, group, text) {
    const g = await needMember(c, group), a = c.account, date = today();
    text = cleanTalk(text);
    if (!text) throw new Oops("Type a message first.");
    await c.db.batch([talkStmt(c.db, g, a.player, date, text), log(c.db, "chatPost", { group: g, player: a.player, date, text })]);
    // Push to members who turned chat notifications on (not the sender), at most one push per group per minute.
    const now = new Date(), gate = await c.db.prepare("UPDATE groups SET chat_pushed = ? WHERE id = ? AND chat_pushed < ?")
      .bind(now.toISOString(), g, new Date(+now - 60e3).toISOString()).run();
    if (gate.meta.changes) {
      const [to, info] = await c.db.batch([
        c.db.prepare("SELECT player_id FROM memberships WHERE group_id = ? AND status = 'active' AND chat_push = 1 AND player_id <> ?").bind(g, a.player),
        c.db.prepare("SELECT (SELECT name FROM groups WHERE id = ?) AS gname, (SELECT name FROM players WHERE id = ?) AS pname").bind(g, a.player),
      ]);
      const i = info.results[0], body = (i.pname || "Someone") + " in " + i.gname + ": " + text;
      if (to.results.length) await pushTo(c.db, c.env, to.results.map(x => x.player_id), body.length > 140 ? body.slice(0, 139) + "…" : body, "chat");
    }
    return SESSION_ACTIONS.chatGet(c, g);
  },

  // Chat notifications for this group, on this player's phones with push on. Off by default.
  async chatPushSet(c, group, on) {
    const g = await needMember(c, group), a = c.account;
    await c.db.batch([c.db.prepare("UPDATE memberships SET chat_push = ? WHERE group_id = ? AND player_id = ?").bind(on ? 1 : 0, g, a.player), log(c.db, "chatPush", { group: g, by: a.player, on: !!on })]);
    return SESSION_ACTIONS.myGroups(c);
  },

  // A sender deletes their own message; the group's admin can delete any.
  async chatDelete(c, group, id) {
    const g = await needMember(c, group), a = c.account, db = c.db;
    const msg = await db.prepare("SELECT player, kind, text FROM talk WHERE id = ? AND group_id = ?").bind(String(id), g).first();
    if (!msg) throw new Oops("That message is gone.");
    const mine = msg.kind !== "announcer" && msg.player === a.player;
    if (!mine && (await db.prepare("SELECT role FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, a.player).first()).role !== "admin")
      throw new Oops("You can only delete your own messages.");
    await db.batch([db.prepare("DELETE FROM talk WHERE id = ? AND group_id = ?").bind(String(id), g), log(db, "chatDelete", { group: g, by: a.player, id: String(id), player: msg.player, text: msg.text })]);
    return SESSION_ACTIONS.chatGet(c, g);
  },

  // ---------- Groups ----------
  // The signed-in player's own groups (active, and ones they asked to join). Never anyone else's.
  // seen (optional, from the page): {group id: the newest chat message time this phone has seen}; each active group then
  // carries unread, the messages since then that aren't the player's own (the icon's red badge counts them).
  async myGroups(c, seen) {
    const a = needPlayer(c), sn = {};
    if (seen && typeof seen === "object") for (const [k, v] of Object.entries(seen)) if (/^\d+$/.test(k)) sn[k] = String(v).slice(0, 40);
    const unread = seen ? ", CASE WHEN m.status = 'active' THEN (SELECT count(*) FROM talk t WHERE t.group_id = g.id AND t.at > COALESCE(json_extract(?2, '$.\"' || g.id || '\"'), '') " +
      "AND (t.kind = 'announcer' OR t.player <> ?1)) ELSE 0 END AS unread" : "";
    const [r, q] = await c.db.batch([
      c.db.prepare("SELECT g.id, g.name, m.role, m.status, m.chat_push" + unread + " FROM memberships m JOIN groups g ON g.id = m.group_id WHERE m.player_id = ?1 ORDER BY g.id").bind(...(seen ? [a.player, JSON.stringify(sn)] : [a.player])),
      // Join requests waiting in every group this player admins (the page's pop-up and red count). Nobody else sees them.
      c.db.prepare("SELECT r.group_id AS grp, g.name AS gname, p.id, p.name FROM memberships me JOIN memberships r ON r.group_id = me.group_id AND r.status = 'pending' " +
        "JOIN groups g ON g.id = me.group_id JOIN players p ON p.id = r.player_id WHERE me.player_id = ? AND me.role = 'admin' AND me.status = 'active' ORDER BY r.rowid").bind(a.player),
    ]);
    return { groups: r.results, requests: q.results };
  },

  // A new group starts today (Central): days before it count for nobody, so everyone starts at 0. Its maker is its admin.
  async createGroup(c, name, kind) {
    const a = needPlayer(c), db = c.db;
    name = cleanGroupName(name);
    kind = KINDS.includes(kind) ? kind : "month";
    if ((await db.prepare("SELECT count(*) AS n FROM groups WHERE created_by = ?").bind(a.player).first()).n >= 5) throw new Oops("You can make up to 5 groups.");
    const t = today();
    const g = (await db.prepare("INSERT INTO groups (name, created_by, created_at, settings, invite) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .bind(name, a.player, new Date().toISOString(), JSON.stringify({ periods: [{ from: t, kind }] }), randHex(12)).first()).id;
    await db.batch([
      db.prepare("INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (?, ?, 'admin', 'active', ?, 0)").bind(g, a.player, t),
      log(db, "createGroup", { group: g, name, kind, by: a.player }),
    ]);
    return { group: g };
  },

  // Opening an invite link: asks to join. The group's admin approves or declines.
  async joinGroup(c, code) {
    const a = needPlayer(c), db = c.db;
    code = String(code || "").toLowerCase();
    const g = /^[a-f0-9]{24}$/.test(code) && await db.prepare("SELECT id, name FROM groups WHERE invite = ?").bind(code).first();
    if (!g) throw new Oops("That invite link doesn't work anymore. Ask for a new one.");
    const m = await db.prepare("SELECT status FROM memberships WHERE group_id = ? AND player_id = ?").bind(g.id, a.player).first();
    if (!m) {
      await db.batch([
        db.prepare("INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (?, ?, 'member', 'pending', '', 0)").bind(g.id, a.player),
        log(db, "joinRequest", { group: g.id, by: a.player }),
      ]);
      const admins = (await db.prepare("SELECT player_id FROM memberships WHERE group_id = ? AND role = 'admin' AND status = 'active'").bind(g.id).all()).results.map(x => x.player_id);
      const who = await db.prepare("SELECT name FROM players WHERE id = ?").bind(a.player).first();
      await pushTo(db, c.env, admins, (who ? who.name : "Someone") + " wants to join " + g.name + ". Open Wordle Wars to let them in.");
    }
    return { group: g.id, name: g.name, status: m ? m.status : "pending" };
  },

  async leaveGroup(c, group) {
    const g = await needMember(c, group), a = c.account, db = c.db;
    const rows = (await db.prepare("SELECT player_id, role FROM memberships WHERE group_id = ? AND status = 'active'").bind(g).all()).results;
    if (rows.length === 1) throw new Oops("You're the last one here. Delete the group instead.");
    if (rows.find(r => r.player_id === a.player).role === "admin" && rows.filter(r => r.role === "admin").length === 1) throw new Oops("Make someone else admin before you leave.");
    await db.batch([db.prepare("DELETE FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, a.player), log(db, "leaveGroup", { group: g, by: a.player })]);
    return { left: true };
  },

  // The group admin's tools. Scores always stay with the player; removing someone only takes them off this group's board.
  async groupAdmin(c, group, op, target, value) {
    const g = await needMember(c, group), a = c.account, db = c.db;
    const mine = await db.prepare("SELECT role FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, a.player).first();
    if (mine.role !== "admin") throw new Oops("Only this group's admin can do that.");
    target = String(target || "");
    const tm = target && await db.prepare("SELECT status FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, target).first();
    const row = await db.prepare("SELECT * FROM groups WHERE id = ?").bind(g).first(), set = settingsOf(row), t = today();
    const steps = [];
    const setSettings = () => db.prepare("UPDATE groups SET settings = ? WHERE id = ?").bind(JSON.stringify(set), g);
    if (op === "approve" || op === "decline") {
      if (!tm || tm.status !== "pending") throw new Oops("That request is gone.");
      // Approved members join on their approval date (6s for the days of the current period they missed).
      steps.push(op === "approve" ? db.prepare("UPDATE memberships SET status = 'active', joined = ? WHERE group_id = ? AND player_id = ?").bind(t, g, target)
        : db.prepare("DELETE FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, target));
    } else if (op === "remove" || op === "makeAdmin") {
      if (!tm || tm.status !== "active") throw new Oops("They're not in this group.");
      if (target === a.player) throw new Oops("That's you. Use Leave group.");
      steps.push(op === "remove" ? db.prepare("DELETE FROM memberships WHERE group_id = ? AND player_id = ?").bind(g, target)
        : db.prepare("UPDATE memberships SET role = 'admin' WHERE group_id = ? AND player_id = ?").bind(g, target));
    } else if (op === "rename") {
      value = cleanGroupName(value);
      steps.push(db.prepare("UPDATE groups SET name = ? WHERE id = ?").bind(value, g));
    } else if (op === "newCode") {
      steps.push(db.prepare("UPDATE groups SET invite = ? WHERE id = ?").bind(randHex(12), g)); // the old link stops working
    } else if (op === "recap") {
      set.recap = !!value; value = set.recap; // the Monday recap in this group's chat (on unless turned off)
      steps.push(setSettings());
    } else if (op === "roast") {
      if (!ROASTS.includes(value)) throw new Oops("Pick clean, spicy or unhinged.");
      set.roast = value;
      steps.push(setSettings());
    } else if (op === "period") {
      // A change takes effect when the current period ends, never in the middle (right away only on the group's first day).
      if (!KINDS.includes(value)) throw new Oops("Pick weekly, every two weeks or monthly.");
      let list = (set.periods && set.periods.length ? set.periods : [{ from: startOf(row), kind: "month" }]).filter(p => p.from <= t);
      const cur = list[list.length - 1];
      if (cur.from === t && list.length === 1) cur.kind = value;
      else if (cur.kind !== value) list.push({ from: addDays(periodEnd(cur.kind, t), 1), kind: value });
      set.periods = list;
      steps.push(setSettings());
    } else if (op === "reset") {
      // Everyone back to 0 from today: the current period's counting starts over today (days before it in this period count for nobody).
      set.resets = (Array.isArray(set.resets) ? set.resets : []).filter(d => d < t).concat(t);
      steps.push(setSettings());
    } else if (op === "delete") {
      if (g === 1) throw new Oops("The family group can't be deleted.");
      for (const tb of ["memberships", "talk", "champions", "adjustments"]) steps.push(db.prepare("DELETE FROM " + tb + " WHERE group_id = ?").bind(g));
      steps.push(db.prepare("DELETE FROM groups WHERE id = ?").bind(g));
    } else throw new Oops("Not found.");
    steps.push(log(db, "group_" + op, { group: g, by: a.player, ...(target ? { target } : {}), ...(value !== undefined ? { value } : {}) }));
    await db.batch(steps);
    return op === "delete" ? { deleted: true } : getData(c, g);
  },

  // ---------- Golden only ----------
  async adminList(c) {
    needAdmin(c);
    const [a, p] = await c.db.batch([
      c.db.prepare("SELECT id, email, name, player, status, created FROM accounts WHERE status <> 'kicked' ORDER BY status = 'approved', created"),
      c.db.prepare("SELECT id, name FROM players ORDER BY ord, name"),
    ]);
    return { accounts: a.results, players: p.results, mailCount: (await mailList(c.db)).length };
  },

  // Announcement email from the no-reply address: test = only to Golden; otherwise one email per player address on file.
  // Only the count goes back to the page, never an address.
  async announce(c, subject, message, test) {
    needAdmin(c);
    const { db, env } = c;
    subject = String(subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 150);
    message = String(message || "").replace(/\r/g, "").trim().slice(0, 10000);
    if (!subject || !message) throw new Oops("Fill in the subject and the message.");
    if (!env.RESEND_API_KEY) throw new Oops("Email isn't set up on the server yet.");
    const to = test ? [ADMIN] : await mailList(db), html = mailHtml(message);
    let sent = 0;
    for (let i = 0; i < to.length; i += 100) { // Resend's batch call: up to 100 separate emails per call
      const r = await resend(env, "emails/batch", to.slice(i, i + 100).map(e => ({ from: FROM, to: [e], subject, text: message, html })));
      if (!r.ok) { console.error("resend", r.status, await r.text()); break; }
      sent += Math.min(100, to.length - i);
    }
    await log(db, "announce", { by: c.account.player || c.account.email, subject, count: sent, test: !!test }).run();
    if (sent < to.length) throw new Oops(sent ? "Only " + sent + " of " + to.length + " went out. Check Resend before trying again." : "Couldn't send the email. Try again in a minute.");
    return { sent };
  },

  // Approve an account: link it to an existing player (their history carries over) or, with no player id, make a new player.
  async adminApprove(c, id, player) {
    needAdmin(c);
    const { db } = c;
    const a = await db.prepare("SELECT * FROM accounts WHERE id = ? AND status <> 'kicked'").bind(String(id)).first();
    if (!a) throw new Oops("That account is gone.");
    const steps = [];
    player = String(player || "");
    if (player) {
      if (!(await playerExists(db, player))) throw new Oops("That player is gone.");
      if (await db.prepare("SELECT 1 FROM accounts WHERE player = ? AND id <> ? AND status <> 'kicked'").bind(player, a.id).first())
        throw new Oops("Another account already plays as them.");
    } else {
      const np = await newPlayer(db, cleanName(a.name) || a.email.split("@")[0].slice(0, 20));
      player = np.id; steps.push(np.stmt);
    }
    // Groups let people in themselves now (join requests), so approval no longer adds anyone to a group.
    steps.push(db.prepare("UPDATE accounts SET status = 'approved', player = ? WHERE id = ?").bind(player, a.id), log(db, "approve", { email: a.email, player }));
    await db.batch(steps);
    return SESSION_ACTIONS.adminList(c);
  },

  // Kick: the account can't sign in again, and that player's scores, games, trash talk and spot on the board are wiped.
  async adminKick(c, id) {
    needAdmin(c);
    const { db } = c;
    const a = await db.prepare("SELECT * FROM accounts WHERE id = ?").bind(String(id)).first();
    if (!a) throw new Oops("That account is gone.");
    if (a.email === ADMIN) throw new Oops("You can't kick yourself.");
    const steps = [
      db.prepare("UPDATE accounts SET status = 'kicked', player = '' WHERE id = ?").bind(a.id),
      db.prepare("DELETE FROM sessions WHERE account = ?").bind(a.id),
      log(db, "kick", { email: a.email, player: a.player }),
    ];
    if (a.player) for (const t of ["scores", "daily", "talk", "adjustments"]) steps.push(db.prepare("DELETE FROM " + t + " WHERE player = ?").bind(a.player));
    if (a.player) steps.push(db.prepare("DELETE FROM memberships WHERE player_id = ?").bind(a.player), db.prepare("DELETE FROM players WHERE id = ?").bind(a.player));
    await db.batch(steps);
    return SESSION_ACTIONS.adminList(c);
  },
};

// ---------- email ----------
function resend(env, path, body) {
  return fetch("https://api.resend.com/" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
// Every player's address on file (their sign-in account's email, else their reminder email), lowercased, no repeats.
async function mailList(db) {
  const rows = (await db.prepare("SELECT COALESCE((SELECT a.email FROM accounts a WHERE a.player = p.id AND a.status = 'approved' ORDER BY a.created LIMIT 1), p.email, '') AS email FROM players p").all()).results;
  return [...new Set(rows.map(r => cleanEmail(r.email)).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
}
// Plain text to simple HTML: blank lines split paragraphs, lines starting with "- " become bullets.
function mailHtml(text) {
  const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text.split(/\n\s*\n/).map(block => {
    let out = "", p = [], li = [];
    const flush = () => {
      if (p.length) out += "<p>" + p.join("<br>") + "</p>";
      if (li.length) out += "<ul>" + li.map(x => "<li>" + x + "</li>").join("") + "</ul>";
      p = []; li = [];
    };
    for (const line of block.split("\n")) {
      if (line.startsWith("- ")) { if (p.length) flush(); li.push(esc(line.slice(2))); }
      else { if (li.length) flush(); p.push(esc(line)); }
    }
    flush();
    return out;
  }).join("\n");
}

// ---------- push ----------
// Classic Web Push with no payload (never Declarative Web Push: iPhone then skips the service worker). The service worker
// in public/sw.js shows the notification when the empty push arrives.
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com)$/;
function pushOk(endpoint) {
  try { const u = new URL(endpoint); return u.protocol === "https:" && endpoint.length < 800 && PUSH_HOSTS.test(u.hostname); } catch { return false; }
}
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
async function sendPush(env, endpoint) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) throw new Oops("Push isn't set up on the server yet.");
  const pub = unb64u(env.VAPID_PUBLIC);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)) },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:" + ADMIN })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc(head + "." + claims)));
  const r = await fetch(endpoint, { method: "POST", headers: { authorization: "vapid t=" + head + "." + claims + "." + b64u(sig) + ", k=" + env.VAPID_PUBLIC, ttl: "3600", urgency: "high" } });
  return r.status;
}
// A push with a note (shown by public/sw.js) to every phone with push on for these players. Never fails the call it rides on.
async function pushTo(db, env, players, text, kind = "") {
  try {
    const subs = (await db.prepare("SELECT endpoint FROM push_subs WHERE player IN (SELECT value FROM json_each(?))").bind(JSON.stringify(players)).all()).results;
    for (const s of subs) {
      await db.prepare("INSERT INTO push_notes (endpoint, text, at, kind) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET text = excluded.text, at = excluded.at, kind = excluded.kind")
        .bind(s.endpoint, text, new Date().toISOString(), kind).run();
      const status = await sendPush(env, s.endpoint).catch(() => 0);
      if (status === 404 || status === 410) await db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(s.endpoint).run();
    }
  } catch (e) { console.error("pushTo", e); }
}
// Phones whose player has neither logged a score today nor finished today's Wordle.
async function pushDue(db, env) {
  const t = today();
  const subs = (await db.prepare(
    "SELECT endpoint FROM push_subs WHERE player NOT IN (SELECT player FROM scores WHERE date = ?1) AND player NOT IN (SELECT player FROM daily WHERE date = ?1 AND score IS NOT NULL)"
  ).bind(t).all()).results;
  let sent = 0, gone = 0, failed = 0;
  for (const s of subs) {
    const status = await sendPush(env, s.endpoint).catch(() => 0);
    if (status === 404 || status === 410) { gone++; await db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(s.endpoint).run(); }
    else if (status >= 200 && status < 300) sent++;
    else failed++;
  }
  return { today: t, due: subs.length, sent, gone, failed };
}

// ---------- key-protected ----------
async function remindList(db) {
  const t = today();
  const rows = (await db.prepare(
    "SELECT id, name, email FROM (SELECT p.id, p.name, p.rowid AS r, COALESCE(NULLIF(p.email, ''), (SELECT a.email FROM accounts a WHERE a.player = p.id AND a.status = 'approved' ORDER BY a.created LIMIT 1), '') AS email" +
    " FROM players p WHERE p.remind = 1 AND p.id NOT IN (SELECT player FROM scores WHERE date = ?)) WHERE email <> '' ORDER BY r"
  ).bind(t).all()).results;
  return { today: t, puzzle: puzzleOf(t), players: rows };
}

async function fetchSheet(env) {
  const r = await fetch(SCRIPT_URL + "?export=" + encodeURIComponent(env.WW_KEY));
  const o = await r.json().catch(() => null);
  if (!o || !o.tabs) throw new Error("The old sheet didn't answer the export (status " + r.status + ").");
  return o;
}

async function importSheet(db, env) {
  // One-time copy from the old sheet. Once the site is live it would wipe newer scores, so it refuses.
  if ((await db.prepare("SELECT count(*) AS n FROM history WHERE by = 'website'").first()).n)
    throw new Oops("The database is live; importing from the frozen sheet would erase newer scores.");
  const { tabs } = await fetchSheet(env);
  const num = v => (v === "" || v == null ? null : Number(v));
  const steps = ["players", "scores", "adjustments", "champions", "talk"].map(t => db.prepare("DELETE FROM " + t));
  for (const p of tabs.Players) steps.push(db.prepare("INSERT INTO players (id, name, ord, remind, email, joined) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(p.id, p.name, Number(p.order) || 99, String(p.remind).toUpperCase() === "TRUE" ? 1 : 0, p.email || "", p.joined || ""));
  for (const s of tabs.Scores) steps.push(db.prepare("INSERT INTO scores (id, player, puzzle, date, month, guesses, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(s.id, s.player, Number(s.puzzle), s.date, String(s.month).slice(0, 7), Number(s.guesses), s.at || ""));
  for (const a of tabs.Adjustments) steps.push(db.prepare("INSERT INTO adjustments (player, month, total, through, note) VALUES (?, ?, ?, ?, ?)")
    .bind(a.player, String(a.month).slice(0, 7), Number(a.total) || 0, a.through || "", a.note || ""));
  for (const c of tabs.Champions) steps.push(db.prepare("INSERT INTO champions (month, players, total, note) VALUES (?, ?, ?, ?)")
    .bind(String(c.month).slice(0, 7), c.players || "", num(c.total), c.note || ""));
  for (const t of tabs.Talk) steps.push(db.prepare("INSERT INTO talk (id, player, date, puzzle, text, at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(t.id, t.player, t.date, Number(t.puzzle), t.text, t.at));
  steps.push(db.prepare("INSERT INTO history (at, by, action, detail) VALUES (?, 'import', 'import', ?)")
    .bind(new Date().toISOString(), JSON.stringify(Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, v.length])))));
  await db.batch(steps); // one transaction: all or nothing
  return { imported: Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, v.length])) };
}

async function compare(db, env) {
  const old = (await fetchSheet(env)).data, now = await getData(db);
  const key = x => JSON.stringify(x);
  const out = {};
  for (const part of ["players", "scores", "adj", "champs", "talk"]) {
    const a = old[part].map(key), b = now[part].map(key);
    out[part] = { sheet: a.length, database: b.length, only_in_sheet: a.filter(x => !b.includes(x)), only_in_database: b.filter(x => !a.includes(x)) };
  }
  out.match = Object.values(out).every(p => !p.only_in_sheet.length && !p.only_in_database.length);
  return out;
}

export async function onRequest({ request, env, params }) {
  const path = (params.path || []).join("/");
  try {
    if (path === "remind" || path === "push/send" || path.startsWith("admin/")) {
      if (!env.WW_KEY || request.headers.get("x-key") !== env.WW_KEY) return json({ error: "Not allowed." }, 403);
      if (path === "remind" && request.method === "GET") return json(await remindList(env.DB));
      if (path === "push/send" && request.method === "POST") return json(await pushDue(env.DB, env));
      if (path === "admin/import" && request.method === "POST") return json(await importSheet(env.DB, env));
      if (path === "admin/compare" && request.method === "GET") return json(await compare(env.DB, env));
      return json({ error: "Not found." }, 404);
    }
    const fn = Object.hasOwn(ACTIONS, path) ? ACTIONS[path] : null;
    const sfn = Object.hasOwn(SESSION_ACTIONS, path) ? SESSION_ACTIONS[path] : null;
    if ((!fn && !sfn) || request.method !== "POST") return json({ error: "Not found." }, 404);
    const body = await request.json().catch(() => ({}));
    const args = Array.isArray(body.args) ? body.args : [];
    if (fn) return json(await fn(env.DB, ...args));
    const out = await sfn({ db: env.DB, env, request, account: await getAccount(env.DB, request) }, ...args);
    return out instanceof Response ? out : json(out);
  } catch (e) {
    if (e instanceof Oops) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: "Something went wrong on our end. Try again." }, 500);
  }
}
