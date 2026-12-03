// Groups lock tests: node --test tests/   (Node 22+, no installs; runs the real API against an in-memory SQLite copy of schema.sql)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { onRequest } from "../functions/api/[[path]].js";

// Just enough of Cloudflare D1 for the API: prepare/bind/first/all/run and batch.
function d1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }),
    exec: () => /^\s*select/i.test(sql) ? { results: raw.prepare(sql).all(...args) } : (raw.prepare(sql).run(...args), { results: [] }),
  });
  return { raw, prepare: sql => stmt(sql), batch: async list => { raw.exec("BEGIN"); try { const out = list.map(s => s.exec()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; } } };
}

const db = d1(), env = { DB: db, WW_KEY: "test" };
const t = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const month = t.slice(0, 7), first = month + "-01";
db.raw.exec(`
  INSERT INTO groups (id, name, created_by, created_at) VALUES (1, 'Family', 'ann', '2026-10-01T12:00:00Z'), (2, 'Station', 'bob', '${first}T12:00:00Z');
  INSERT INTO players (id, name, joined) VALUES ('ann', 'Ann', '${first}'), ('bob', 'Bob', '${first}'), ('cat', 'Cat', '${first}');
  INSERT INTO memberships VALUES (1, 'ann', 'admin', 'active', '${first}', 1), (1, 'cat', 'member', 'active', '${first}', 1),
    (2, 'bob', 'admin', 'active', '${first}', 0), (2, 'cat', 'member', 'active', '${t}', 0);
  INSERT INTO scores (id, player, puzzle, date, month, guesses) VALUES ('1_ann', 'ann', 1, '${first}', '${month}', 3),
    ('1_bob', 'bob', 1, '${first}', '${month}', 4), ('1_cat', 'cat', 1, '${first}', '${month}', 5), ('2_cat', 'cat', 2, '${t}', '${month}', 2);
  INSERT INTO champions (group_id, month, players, total) VALUES (1, '2026-10', 'ann', 90), (2, '2026-10', 'bob', 80);
  INSERT INTO adjustments (group_id, player, month, total) VALUES (2, 'bob', '${month}', 9);
  INSERT INTO talk (id, player, date, puzzle, text, at, group_id) VALUES ('t1', 'ann', '${t}', 1, 'family talk', 'a', 1), ('t2', 'bob', '${t}', 1, 'station talk', 'b', 2);
`);
const cookie = {};
for (const p of ["ann", "bob", "cat"]) {
  const token = createHash("sha256").update(p).digest("hex");
  cookie[p] = "ww_s=" + token;
  db.raw.prepare("INSERT INTO accounts (id, email, name, player, status, created) VALUES (?, ?, ?, ?, 'approved', 'x')").run(p, p + "@x.com", p, p);
  db.raw.prepare("INSERT INTO sessions (token, account, expires) VALUES (?, ?, '2999-01-01')").run(createHash("sha256").update(token).digest("hex"), p);
}

async function api(who, fn, ...args) {
  const request = new Request("https://x/api/" + fn, { method: "POST", headers: { "content-type": "application/json", ...(who ? { cookie: cookie[who] } : {}) }, body: JSON.stringify({ args }) });
  const r = await onRequest({ request, env, params: { path: [fn] } });
  return { status: r.status, body: await r.json() };
}

test("a member sees only their own group's board, players, champs and talk", async () => {
  const { status, body } = await api("ann", "getData", 1);
  assert.equal(status, 200);
  assert.deepEqual(body.players.map(p => p.id), ["ann", "cat"]);
  assert.deepEqual(body.scores.map(s => s.id).sort(), ["1_ann", "1_cat", "2_cat"]);
  assert.deepEqual(body.champs, [{ id: "2026-10", players: ["ann"], total: 90 }]);
  assert.deepEqual(body.adj, []);
  assert.deepEqual(body.talk.map(x => x.text), ["family talk"]);
});

test("asking for another group's data is refused, not an empty list", async () => {
  for (const fn of ["getData", "talkPost"]) {
    const r = await api("ann", fn, 2, "hi");
    assert.equal(r.status, 400, fn);
    assert.equal(r.body.error, "You're not in that group.");
    assert.equal(r.body.players, undefined);
  }
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM talk WHERE group_id = 2").get().n, 1);
});

test("a non-member can't tell a real group from a made-up id", async () => {
  const real = await api("ann", "getData", 2), fake = await api("ann", "getData", 999), junk = await api("ann", "getData", "2 OR 1");
  assert.deepEqual(real, fake);
  assert.deepEqual(real, junk);
});

test("signed out gets nothing", async () => {
  const r = await api(null, "getData", 1);
  assert.equal(r.status, 400);
  assert.equal(r.body.players, undefined);
});

test("one score counts in every group, but only from the day the player joined that group", async () => {
  const { body } = await api("bob", "getData", 2);
  assert.deepEqual(body.players.map(p => [p.id, p.since]), [["bob", first], ["cat", t]]);
  assert.deepEqual(body.scores.map(s => s.id).sort(), t === first ? ["1_bob", "1_cat", "2_cat"] : ["1_bob", "2_cat"]);
  assert.deepEqual(body.champs, [{ id: "2026-10", players: ["bob"], total: 80 }]);
  assert.deepEqual(body.talk.map(x => x.text), ["station talk"]);
  const fam = await api("cat", "getData", 1);
  assert.equal(fam.body.players.find(p => p.id === "cat").since, ""); // founding: whole month, as before groups
  assert.equal(body.start, first);
  assert.equal(fam.body.start, "2026-10-01");
});

test("talk posted in a group lands in that group only", async () => {
  const r = await api("cat", "talkPost", 2, "hello station");
  assert.equal(r.status, 200);
  assert.ok(r.body.talk.some(x => x.text === "hello station"));
  const fam = await api("cat", "getData", 1);
  assert.ok(!fam.body.talk.some(x => x.text === "hello station"));
  assert.match(db.raw.prepare("SELECT detail FROM history WHERE action = 'saveTalk'").get().detail, /"group":2,"player":"cat"/);
});

// ---------- Board counting (the page's standings(), run as-is from public/index.html) ----------
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const src = html.slice(html.indexOf("function playerList(){"), html.indexOf("function championsList(){"));
function board(data, today, m) {
  const state = { players: Object.fromEntries(data.players.map(p => [p.id, p])), scores: data.scores, adj: data.adj || [], start: data.start || "" };
  const monthDates = m => Array.from({ length: new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate() }, (_, i) => m + "-" + String(i + 1).padStart(2, "0"));
  const rows = new Function("state", "todayStr", "monthDates", src + "; return standings;")(state, () => today, monthDates)(m);
  return Object.fromEntries(rows.map(r => [r.p.id, r.total]));
}
const sc = (player, date, guesses) => ({ player, date, month: date.slice(0, 7), guesses });

test("rule 1: days before the group started count for nobody; everyone starts at 0", () => {
  // Group started Dec 10; today is Dec 12. Ann played Dec 10 and 11; Bob only Dec 11. Dec 1 to 9 count for nobody.
  const data = { start: "2026-12-10", players: [{ id: "ann", since: "" }, { id: "bob", since: "" }],
    scores: [sc("ann", "2026-12-05", 1), sc("ann", "2026-12-10", 3), sc("ann", "2026-12-11", 4), sc("bob", "2026-12-11", 2)] };
  assert.deepEqual(board(data, "2026-12-12", "2026-12"), { ann: 7, bob: 9 });
});

test("rule 3: a late joiner gets 6 for each day from counting start to the day before they joined, then X for misses", () => {
  // Group started Nov 20 (so December counts from Dec 1). Cat joined Dec 4, played Dec 4, missed Dec 5; today is Dec 6.
  const data = { start: "2026-11-20", players: [{ id: "cat", since: "2026-12-04" }], scores: [sc("cat", "2026-12-04", 3)] };
  assert.deepEqual(board(data, "2026-12-06", "2026-12"), { cat: 6 * 3 + 3 + 7 });
});

test("a group started mid-month: counting starts on the start day, a later joiner gets 6s only from there", () => {
  // Started Dec 10. Bob is a member from the start; Cat joined Dec 13. Today is Dec 14.
  const data = { start: "2026-12-10", players: [{ id: "bob", since: "2026-12-10" }, { id: "cat", since: "2026-12-13" }],
    scores: [sc("bob", "2026-12-10", 2), sc("bob", "2026-12-11", 2), sc("bob", "2026-12-12", 2), sc("bob", "2026-12-13", 2), sc("cat", "2026-12-13", 4)] };
  assert.deepEqual(board(data, "2026-12-14", "2026-12"), { bob: 8, cat: 6 * 3 + 4 });
  // The next month is a normal calendar month for everyone (crowned on the 1st of the month after).
  assert.deepEqual(board({ ...data, scores: [sc("bob", "2027-01-01", 3), sc("cat", "2027-01-02", 3)] }, "2027-01-03", "2027-01"), { bob: 3 + 7, cat: 7 + 3 });
});

test("founding family members count exactly as before groups", () => {
  const data = { start: "2026-10-01", players: [{ id: "ann", since: "" }], scores: [sc("ann", "2026-12-02", 3)],
    adj: [{ player: "ann", month: "2026-11", total: 20, through: "2026-11-05" }] };
  assert.deepEqual(board(data, "2026-12-03", "2026-12"), { ann: 7 + 3 });
});
