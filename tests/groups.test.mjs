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
  INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (1, 'Family', 'ann', '2026-10-01T12:00:00Z', 'a1'), (2, 'Station', 'bob', '${first}T12:00:00Z', 'b2');
  INSERT INTO players (id, name, joined) VALUES ('ann', 'Ann', '${first}'), ('bob', 'Bob', '${first}'), ('cat', 'Cat', '${first}'), ('dan', 'Dan', '${first}');
  INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (1, 'ann', 'admin', 'active', '${first}', 1), (1, 'cat', 'member', 'active', '${first}', 1),
    (2, 'bob', 'admin', 'active', '${first}', 0), (2, 'cat', 'member', 'active', '${t}', 0);
  INSERT INTO scores (id, player, puzzle, date, month, guesses) VALUES ('1_ann', 'ann', 1, '${first}', '${month}', 3),
    ('1_bob', 'bob', 1, '${first}', '${month}', 4), ('1_cat', 'cat', 1, '${first}', '${month}', 5), ('2_cat', 'cat', 2, '${t}', '${month}', 2);
  INSERT INTO champions (group_id, month, players, total) VALUES (1, '2026-10', 'ann', 90), (2, '2026-10', 'bob', 80);
  INSERT INTO adjustments (group_id, player, month, total) VALUES (2, 'bob', '${month}', 9);
  INSERT INTO talk (id, player, date, puzzle, text, at, group_id) VALUES ('t1', 'ann', '${t}', 1, 'family talk', 'a', 1), ('t2', 'bob', '${t}', 1, 'station talk', 'b', 2);
`);
const cookie = {};
for (const p of ["ann", "bob", "cat", "dan", "eve"]) {
  const token = createHash("sha256").update(p).digest("hex");
  cookie[p] = "ww_s=" + token;
  db.raw.prepare("INSERT INTO accounts (id, email, name, player, status, created) VALUES (?, ?, ?, ?, 'approved', 'x')").run(p, p + "@x.com", p, p === "eve" ? "" : p);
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
  for (const fn of ["getData", "chatGet", "chatPost", "chatDelete"]) {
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

test("chat posted in a group lands in that group only", async () => {
  const r = await api("cat", "chatPost", 2, "hello station");
  assert.equal(r.status, 200);
  assert.ok(r.body.chat.some(x => x.text === "hello station"));
  const fam = await api("cat", "getData", 1);
  assert.ok(!fam.body.talk.some(x => x.text === "hello station"));
  assert.match(db.raw.prepare("SELECT detail FROM history WHERE action = 'chatPost'").get().detail, /"group":2,"player":"cat"/);
});

// ---------- Board counting (the page's standings(), run as-is from public/index.html) ----------
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const dates = html.slice(html.indexOf("function toUTC(s)"), html.indexOf("function prevMonth("));
const src = dates + html.slice(html.indexOf("function playerList(){"), html.indexOf("function titlesFor("));
// The page's own counting, with a made-up today: standings, periods and champions.
function page(data, today) {
  const state = { players: Object.fromEntries(data.players.map(p => [p.id, p])), scores: data.scores, adj: data.adj || [], champs: data.champs || {}, start: data.start || "", periods: data.periods || [], resets: data.resets || [] };
  return new Function("state", "todayStr", "DAY", "EPOCH", src + "; return {standings, periodAt, periodBounds, periodsDone, championsList};")(state, () => today, 864e5, 0);
}
function board(data, today, m) {
  return Object.fromEntries(page(data, today).standings(m).map(r => [r.p.id, r.total]));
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

// ---------- Prompt 2: switcher, create, invite, join requests, admin tools, champ periods ----------
const member = (g, p) => db.raw.prepare("SELECT * FROM memberships WHERE group_id = ? AND player_id = ?").get(g, p);

test("the switcher lists only the player's own groups", async () => {
  for (const [who, ids] of [["ann", [1]], ["bob", [2]], ["cat", [1, 2]], ["dan", []]]) {
    const r = await api(who, "myGroups");
    assert.deepEqual(r.body.groups.map(g => g.id), ids, who);
  }
  assert.equal((await api(null, "myGroups")).status, 400);
});

test("create a group: starts today at 0, maker is admin, junk names refused, cap of 5", async () => {
  for (const bad of ["", "x", "https://spam.com", "aaaaaaaaaa", "!!!"]) assert.equal((await api("dan", "createGroup", bad)).status, 400, bad);
  const r = await api("dan", "createGroup", "  Dan's   Crew ", "week");
  assert.equal(r.status, 200);
  const g = r.body.group, d = await api("dan", "getData", g);
  assert.equal(d.body.name, "Dan's Crew");
  assert.equal(d.body.start, t);
  assert.equal(d.body.role, "admin");
  assert.deepEqual(d.body.periods, [{ from: t, kind: "week" }]);
  assert.match(d.body.invite, /^[a-f0-9]{24}$/);
  assert.deepEqual((await api("dan", "myGroups")).body.groups.map(x => [x.id, x.role]), [[g, "admin"]]);
  assert.equal((await api("ann", "getData", g)).body.error, "You're not in that group.");
  for (let i = 0; i < 4; i++) assert.equal((await api("dan", "createGroup", "Extra " + i)).status, 200);
  assert.equal((await api("dan", "createGroup", "One too many")).body.error, "You can make up to 5 groups.");
  assert.match(db.raw.prepare("SELECT detail FROM history WHERE action = 'createGroup'").get().detail, /"by":"dan"/);
});

test("invite link: asks to join, admin lets them in or declines; a new code kills the old link", async () => {
  const g = (await api("bob", "createGroup", "Invite Test")).body.group;
  const code = (await api("bob", "getData", g)).body.invite;
  assert.equal((await api("ann", "joinGroup", "deadbeef")).status, 400);
  const j = await api("ann", "joinGroup", code);
  assert.deepEqual(j.body, { group: g, name: "Invite Test", status: "pending" });
  assert.equal(member(g, "ann").status, "pending");
  assert.equal((await api("ann", "getData", g)).body.error, "You're not in that group."); // pending sees nothing
  assert.deepEqual((await api("bob", "getData", g)).body.requests, [{ id: "ann", name: "Ann" }]);
  const ok = await api("bob", "groupAdmin", g, "approve", "ann");
  assert.equal(ok.status, 200);
  assert.deepEqual([member(g, "ann").status, member(g, "ann").joined], ["active", t]);
  assert.equal((await api("ann", "getData", g)).body.requests.length, 0); // members don't see requests
  await api("cat", "joinGroup", code);
  await api("bob", "groupAdmin", g, "decline", "cat");
  assert.equal(member(g, "cat"), undefined);
  await api("bob", "groupAdmin", g, "newCode");
  assert.equal((await api("cat", "joinGroup", code)).status, 400);
  assert.equal(member(g, "cat"), undefined);
});

test("remove, leave, and admins: scores stay with the player", async () => {
  const g = (await api("bob", "createGroup", "Leave Test")).body.group;
  const code = (await api("bob", "getData", g)).body.invite;
  for (const p of ["ann", "cat"]) { await api(p, "joinGroup", code); await api("bob", "groupAdmin", g, "approve", p); }
  const before = db.raw.prepare("SELECT count(*) AS n FROM scores").get().n;
  assert.equal((await api("bob", "groupAdmin", g, "remove", "cat")).status, 200);
  assert.equal(member(g, "cat"), undefined);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM scores").get().n, before);
  assert.equal((await api("bob", "leaveGroup", g)).body.error, "Make someone else admin before you leave.");
  await api("bob", "groupAdmin", g, "makeAdmin", "ann");
  assert.equal(member(g, "ann").role, "admin");
  assert.equal((await api("bob", "leaveGroup", g)).status, 200);
  assert.equal(member(g, "bob"), undefined);
  assert.equal((await api("ann", "leaveGroup", g)).body.error, "You're the last one here. Delete the group instead.");
  assert.equal((await api("ann", "groupAdmin", g, "delete")).status, 200);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM groups WHERE id = ?").get(g).n, 0);
  assert.equal((await api("ann", "groupAdmin", 1, "delete")).body.error, "The family group can't be deleted.");
});

test("a member who isn't admin can't use any admin tool", async () => {
  const g = (await api("bob", "createGroup", "Admin Test")).body.group;
  await api("cat", "joinGroup", (await api("bob", "getData", g)).body.invite);
  await api("ann", "joinGroup", (await api("bob", "getData", g)).body.invite);
  await api("bob", "groupAdmin", g, "approve", "cat");
  for (const [op, target, value] of [["approve", "ann"], ["decline", "ann"], ["remove", "bob"], ["makeAdmin", "cat"], ["rename", "", "Hacked"], ["newCode"], ["recap", "", false], ["roast", "", "unhinged"], ["period", "", "week"], ["delete"]]) {
    const r = await api("cat", "groupAdmin", g, op, target, value);
    assert.equal(r.body.error, "Only this group's admin can do that.", op);
  }
  assert.equal((await api("ann", "groupAdmin", g, "approve", "ann")).body.error, "You're not in that group."); // pending
  assert.equal((await api("dan", "groupAdmin", g, "delete")).body.error, "You're not in that group.");
  assert.equal(db.raw.prepare("SELECT name FROM groups WHERE id = ?").get(g).name, "Admin Test");
});

test("rename, and a champ period change waits for the next period", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (50, 'Old', 'bob', '2026-11-02T12:00:00Z', 'c50');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (50, 'bob', 'admin', 'active', '2026-11-02', 0);`);
  assert.equal((await api("bob", "groupAdmin", 50, "rename", "", "New Name")).body.name, "New Name");
  assert.equal((await api("bob", "groupAdmin", 50, "students", "", true)).body.error, "Not found."); // the Students setting is gone (Dec 3)
  const r = await api("bob", "groupAdmin", 50, "period", "", "week");
  const end = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7), 1)).toISOString().slice(0, 10); // the 1st of next month
  assert.deepEqual(r.body.periods, [{ from: "2026-11-02", kind: "month" }, { from: end, kind: "week" }]);
  assert.deepEqual((await api("bob", "groupAdmin", 50, "period", "", "month")).body.periods, [{ from: "2026-11-02", kind: "month" }]); // changed back before it started
  const h = db.raw.prepare("SELECT detail FROM history WHERE action = 'group_rename'").get().detail;
  assert.match(h, /"by":"bob"/);
});

test("signing up no longer waits for Golden: picking a name makes the player", async () => {
  const r = await api("eve", "setName", "Eve");
  assert.equal(r.body.player, "eve");
  assert.equal(db.raw.prepare("SELECT player FROM accounts WHERE id = 'eve'").get().player, "eve");
  assert.deepEqual((await api("eve", "myGroups")).body.groups, []);
  assert.equal((await api("eve", "createGroup", "Eve's Group")).status, 200);
});

test("weekly group: a week's champ is crowned after Sunday, and the first week starts on the group's start day", () => {
  // Started Thu Dec 3, weekly. Ann plays every day; Bob only Dec 3.
  const scores = ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"].map(d => sc("ann", d, 3)).concat([sc("bob", "2026-12-03", 2)]);
  const data = { start: "2026-12-03", periods: [{ from: "2026-12-03", kind: "week" }], players: [{ id: "ann", since: "" }, { id: "bob", since: "" }], scores };
  assert.deepEqual(page(data, "2026-12-06").championsList(), []); // Sunday: still going
  const p = page(data, "2026-12-07"), c = p.championsList();
  assert.deepEqual(c.map(x => [x.per.id, x.per.start, x.per.end, x.ids, x.total]), [["2026-12-03", "2026-12-03", "2026-12-06", ["ann"], 12]]);
  assert.deepEqual(p.periodAt("2026-12-07"), { kind: "week", start: "2026-12-07", end: "2026-12-13", id: "2026-12-07" });
});

test("two-week group: fixed back-to-back blocks from Monday Nov 30, 2026", () => {
  const p = page({ start: "2026-12-03", periods: [{ from: "2026-12-03", kind: "2week" }], players: [], scores: [] }, "2027-01-20");
  assert.deepEqual(p.periodBounds("2week", "2026-12-13"), ["2026-11-30", "2026-12-13"]);
  assert.deepEqual(p.periodBounds("2week", "2026-12-14"), ["2026-12-14", "2026-12-27"]);
  assert.deepEqual(p.periodBounds("2week", "2026-11-29"), ["2026-11-16", "2026-11-29"]);
  assert.deepEqual(p.periodsDone().map(x => [x.start, x.end]), [["2026-12-03", "2026-12-13"], ["2026-12-14", "2026-12-27"], ["2026-12-28", "2027-01-10"]]);
});

test("a change of period takes effect when the next period starts", () => {
  // Monthly from Nov 2, switched to weekly from Jan 1 (a Friday): Jan 1 to 3 is a short first week.
  const p = page({ start: "2026-11-02", periods: [{ from: "2026-11-02", kind: "month" }, { from: "2027-01-01", kind: "week" }], players: [], scores: [] }, "2027-01-12");
  assert.deepEqual(p.periodsDone().map(x => [x.kind, x.start, x.end]), [["month", "2026-11-02", "2026-11-30"], ["month", "2026-12-01", "2026-12-31"], ["week", "2027-01-01", "2027-01-03"], ["week", "2027-01-04", "2027-01-10"]]);
});

test("the family's monthly board and champs are unchanged", () => {
  // No period setting = monthly from the group's start (Oct 1). A champions row overrides October.
  const data = { start: "2026-10-01", players: [{ id: "ann", since: "" }, { id: "bob", since: "" }], champs: { "2026-10": { players: ["bob"], total: 90 } },
    scores: [sc("ann", "2026-11-06", 3), sc("bob", "2026-11-06", 4)] };
  const p = page(data, "2026-12-03");
  assert.deepEqual(p.championsList().map(c => [c.month, c.ids]), [["2026-11", ["ann"]], ["2026-10", ["bob"]]]);
  assert.deepEqual(p.periodAt("2026-12-03"), { kind: "month", start: "2026-12-01", end: "2026-12-31", id: "2026-12" });
});

// ---------- Fix list, Dec 3, 2026 ----------
test("join requests: an admin gets every group's requests, a non-admin never sees any, and admin phones get a push note", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (60, 'Req A', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0060'), (61, 'Req B', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0061');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (60, 'bob', 'admin', 'active', '2026-11-02', 0), (61, 'bob', 'admin', 'active', '2026-11-02', 0), (61, 'ann', 'member', 'active', '2026-11-02', 0);
    INSERT INTO push_subs (endpoint, player, at) VALUES ('https://fcm.googleapis.com/bob-phone', 'bob', 'x'), ('https://fcm.googleapis.com/ann-phone', 'ann', 'x');`);
  await api("cat", "joinGroup", "aaaaaaaaaaaaaaaaaaaa0060");
  await api("dan", "joinGroup", "aaaaaaaaaaaaaaaaaaaa0061");
  const reqs = (await api("bob", "myGroups")).body.requests.filter(r => r.grp >= 60);
  assert.deepEqual(reqs, [{ grp: 60, gname: "Req A", id: "cat", name: "Cat" }, { grp: 61, gname: "Req B", id: "dan", name: "Dan" }]);
  assert.deepEqual((await api("ann", "myGroups")).body.requests, []); // a member of Req B, not its admin
  assert.deepEqual((await api("cat", "myGroups")).body.requests, []);
  assert.equal((await api("ann", "getData", 61)).body.requests.length, 0);
  // The admin's phone got a note for the service worker; the member's phone didn't. A note is read once.
  assert.deepEqual((await api(null, "pushNote", "https://fcm.googleapis.com/bob-phone")).body, { note: "Dan wants to join Req B. Open Wordle Wars to let them in.", kind: "" });
  assert.deepEqual((await api(null, "pushNote", "https://fcm.googleapis.com/bob-phone")).body, { note: null, kind: "" });
  assert.deepEqual((await api(null, "pushNote", "https://fcm.googleapis.com/ann-phone")).body, { note: null, kind: "" });
  await api("bob", "groupAdmin", 60, "approve", "cat");
  assert.deepEqual((await api("bob", "myGroups")).body.requests.filter(r => r.grp >= 60).map(r => r.id), ["dan"]);
});

test("setReminder only changes the signed-in player's own reminder", async () => {
  const r = await api("ann", "setReminder", "bob", true, "evil@x.com");
  assert.equal(r.body.error, "You can only change your own reminder.");
  assert.equal(db.raw.prepare("SELECT email FROM players WHERE id = 'bob'").get().email, "");
  assert.equal((await api(null, "setReminder", "ann", false)).status, 400);
  assert.equal((await api("ann", "setReminder", "ann", true, "ann@x.com")).status, 200);
  assert.equal(db.raw.prepare("SELECT email FROM players WHERE id = 'ann'").get().email, "ann@x.com");
});

test("a new account can't take a name already on the board (no new duplicate players)", async () => {
  db.raw.prepare("INSERT INTO accounts (id, email, name, player, status, created) VALUES ('fay', 'fay@x.com', '', '', 'approved', 'x')").run();
  const token = createHash("sha256").update("fay").digest("hex");
  db.raw.prepare("INSERT INTO sessions (token, account, expires) VALUES (?, 'fay', '2999-01-01')").run(createHash("sha256").update(token).digest("hex"));
  cookie.fay = "ww_s=" + token;
  const n = db.raw.prepare("SELECT count(*) AS n FROM players").get().n;
  assert.match((await api("fay", "setName", "ann")).body.error, /taken/);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM players").get().n, n);
  // Google sign-in with a name that's on the board: the account is made, but no player (Golden links it on Admin).
  env.GOOGLE_CLIENT_ID = "cid";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ aud: "cid", iss: "accounts.google.com", email_verified: "true", email: "bob.other@x.com", given_name: "Bob" }));
  try { await api(null, "authGoogle", "token"); } finally { globalThis.fetch = realFetch; }
  assert.equal(db.raw.prepare("SELECT player FROM accounts WHERE email = 'bob.other@x.com'").get().player, "");
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM players").get().n, n);
});

// ---------- Chat tab (prompt 3) ----------
test("chat: oldest first, send, delete your own, admin deletes any, Announcer kept apart, B can't read A", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (70, 'Chat A', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0070'), (71, 'Chat B', 'ann', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0071');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (70, 'bob', 'admin', 'active', '2026-11-02', 0), (70, 'cat', 'member', 'active', '2026-11-02', 0), (70, 'dan', 'member', 'active', '2026-11-02', 0), (71, 'ann', 'admin', 'active', '2026-11-02', 0);
    INSERT INTO talk (id, player, date, puzzle, text, at, group_id, kind) VALUES ('old1', 'cat', '2026-11-03', 1, 'first', '2026-11-03T01:00:00Z', 70, 'player'), ('ann1', '', '2026-11-04', 1, 'Weekly recap', '2026-11-04T01:00:00Z', 70, 'announcer');`);
  assert.equal((await api("ann", "chatGet", 70)).body.error, "You're not in that group.");
  assert.deepEqual((await api("ann", "chatGet", 71)).body.chat, []);
  const sent = await api("cat", "chatPost", 70, "  second <b>  ");
  assert.deepEqual(sent.body.chat.map(x => [x.text, x.kind]), [["first", "player"], ["Weekly recap", "announcer"], ["second b", "player"]]);
  assert.equal((await api("cat", "chatPost", 70, "   ")).status, 400);
  assert.equal((await api("cat", "chatPost", 70, "x".repeat(900))).body.chat.pop().text.length, 500);
  const id = sent.body.chat[2].id;
  assert.equal((await api("dan", "chatDelete", 70, id)).body.error, "You can only delete your own messages.");
  assert.equal((await api("cat", "chatDelete", 70, "ann1")).body.error, "You can only delete your own messages.");
  assert.equal((await api("ann", "chatDelete", 71, id)).body.error, "That message is gone."); // another group's message
  assert.ok(!(await api("cat", "chatDelete", 70, id)).body.chat.some(x => x.id === id));
  const left = (await api("bob", "chatDelete", 70, "old1")).body.chat.map(x => x.id);
  assert.ok(!left.includes("old1") && left.includes("ann1"));
  assert.match(db.raw.prepare("SELECT detail FROM history WHERE action = 'chatDelete' ORDER BY id DESC").get().detail, /"by":"bob".*"text":"first"/);
  // An old stored students flag is ignored: the chat doesn't filter words.
  db.raw.exec(`UPDATE groups SET settings = '{"students":true}' WHERE id = 70`);
  assert.equal((await api("cat", "chatPost", 70, "what the hell")).status, 200);
});

// ---------- Chat push notifications (prompt 3, Part B) ----------
test("chat pushes: off by default, only to members who turned them on (not the sender), one per group per minute", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (80, 'Push Crew', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0080');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (80, 'bob', 'admin', 'active', '2026-11-02', 0), (80, 'cat', 'member', 'active', '2026-11-02', 0), (80, 'dan', 'member', 'active', '2026-11-02', 0);
    INSERT INTO push_subs (endpoint, player, at) VALUES ('https://fcm.googleapis.com/cat-phone', 'cat', 'x'), ('https://fcm.googleapis.com/dan-phone', 'dan', 'x');`);
  const note = async who => (await api(null, "pushNote", "https://fcm.googleapis.com/" + who + "-phone")).body.note;
  assert.equal((await api("cat", "myGroups")).body.groups.find(g => g.id === 80).chat_push, 0);
  await api("bob", "chatPost", 80, "nobody hears this");
  assert.equal(await note("cat"), null);
  assert.equal((await api("cat", "chatPushSet", 80, true)).body.groups.find(g => g.id === 80).chat_push, 1);
  assert.equal((await api("ann", "chatPushSet", 80, true)).body.error, "You're not in that group.");
  db.raw.exec("UPDATE groups SET chat_pushed = '' WHERE id = 80");
  await api("bob", "chatPost", 80, "you up?");
  assert.equal(db.raw.prepare("SELECT kind FROM push_notes WHERE endpoint = 'https://fcm.googleapis.com/cat-phone'").get().kind, "chat"); // sw.js adds it to the red badge
  await api("bob", "chatPost", 80, "second in the same minute"); // bundled: no second push
  assert.equal(await note("cat"), "Bob in Push Crew: you up?");
  assert.equal(await note("dan"), null); // left it off
  await api("cat", "chatPost", 80, "me"); db.raw.exec("UPDATE groups SET chat_pushed = '' WHERE id = 80");
  await api("cat", "chatPost", 80, "me again");
  assert.equal(await note("cat"), null); // never to the sender
  await api("cat", "chatPushSet", 80, false); db.raw.exec("UPDATE groups SET chat_pushed = '' WHERE id = 80");
  await api("bob", "chatPost", 80, "turned off");
  assert.equal(await note("cat"), null);
});

// ---------- Weekly recap settings (prompt 4) ----------
test("recap is on and clean by default; the admin sets roast level; an old students flag is ignored", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (90, 'Recap Crew', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0090');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (90, 'bob', 'admin', 'active', '2026-11-02', 0);`);
  let d = (await api("bob", "getData", 90)).body;
  assert.equal(d.recap, true); assert.equal(d.roast, "clean");
  assert.equal((await api("bob", "groupAdmin", 90, "roast", "", "unhinged")).body.roast, "unhinged");
  assert.equal((await api("bob", "groupAdmin", 90, "roast", "", "savage")).body.error, "Pick clean, spicy or unhinged.");
  assert.equal((await api("bob", "groupAdmin", 90, "recap", "", false)).body.recap, false);
  db.raw.exec(`UPDATE groups SET settings = '{"roast":"unhinged","recap":false,"students":true}' WHERE id = 90`);
  d = (await api("bob", "getData", 90)).body;
  assert.equal(d.roast, "unhinged"); assert.equal(d.students, undefined);
});

// ---------- Red badge for chat (prompt 4) ----------
test("myGroups counts unread chat messages per group since what this phone has seen, never your own", async () => {
  db.raw.exec(`INSERT INTO groups (id, name, created_by, created_at, invite) VALUES (91, 'Badge Crew', 'bob', '2026-11-02T12:00:00Z', 'aaaaaaaaaaaaaaaaaaaa0091');
    INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (91, 'bob', 'admin', 'active', '2026-11-02', 0), (91, 'cat', 'member', 'active', '2026-11-02', 0);
    INSERT INTO talk (id, player, date, puzzle, text, at, group_id, kind) VALUES ('b1', 'bob', '2026-12-01', 1, 'one', '2026-12-01T01:00:00Z', 91, 'player'),
      ('b2', 'bob', '2026-12-02', 1, 'two', '2026-12-02T01:00:00Z', 91, 'player'), ('b3', 'cat', '2026-12-02', 1, 'mine', '2026-12-02T02:00:00Z', 91, 'player'),
      ('b4', '', '2026-12-03', 1, 'recap', '2026-12-03T01:00:00Z', 91, 'announcer');`);
  const un = async seen => (await api("cat", "myGroups", seen)).body.groups.find(g => g.id === 91).unread;
  assert.equal(await un({}), 3); // never opened: bob's two and the Announcer, not cat's own
  assert.equal(await un({ 91: "2026-12-01T01:00:00Z" }), 2);
  assert.equal(await un({ 91: "2026-12-03T01:00:00Z" }), 0);
  assert.equal((await api("cat", "myGroups")).body.groups.find(g => g.id === 91).unread, undefined); // no seen sent: no count
});

// ---------- Announcement email (Golden only) ----------
{
  const token = createHash("sha256").update("gold").digest("hex");
  cookie.gold = "ww_s=" + token;
  db.raw.prepare("INSERT INTO accounts (id, email, name, player, status, created) VALUES ('gold', 'goldenreeves34@gmail.com', 'Golden', '', 'approved', 'x')").run();
  db.raw.prepare("INSERT INTO sessions (token, account, expires) VALUES (?, 'gold', '2999-01-01')").run(createHash("sha256").update(token).digest("hex"));
}
async function withMail(fn) {
  const realFetch = globalThis.fetch, sent = [];
  env.RESEND_API_KEY = "test";
  globalThis.fetch = async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return new Response("{}"); };
  try { return { r: await fn(), sent }; } finally { globalThis.fetch = realFetch; delete env.RESEND_API_KEY; }
}

test("only Golden can send an announcement or see the count", async () => {
  const { r, sent } = await withMail(async () => [await api("ann", "announce", "Hi", "Hello", false), await api(null, "announce", "Hi", "Hello", true), await api("ann", "adminList")]);
  for (const x of r) { assert.equal(x.status, 400); assert.equal(x.body.error, "Only Golden can do that."); }
  assert.equal(sent.length, 0);
});

test("an announcement goes once to each address on file, one email each, and only the count comes back", async () => {
  db.raw.exec(`INSERT INTO players (id, name, email) VALUES ('yan', 'Yan', 'yan@x.com'), ('zed', 'Zed', ''), ('two', 'Two', ' ANN@x.com ');
    UPDATE players SET email = 'dan.reminder@x.com' WHERE id = 'dan';`);
  const { r, sent } = await withMail(() => api("gold", "announce", "Big news", "Hello all\n\n- one\n- two", false));
  assert.equal(r.status, 200);
  assert.equal(JSON.stringify(r.body).includes("@"), false);
  const to = sent.flatMap(s => s.body.map(e => { assert.equal(e.to.length, 1); return e.to[0]; }));
  assert.ok(sent.every(s => s.url.endsWith("/emails/batch")));
  assert.equal(to.length, new Set(to).size); // no repeats
  assert.equal(to.filter(e => e === "ann@x.com").length, 1);
  assert.ok(to.includes("yan@x.com") && to.includes("dan@x.com") && !to.includes("dan.reminder@x.com")); // account email first, else reminder email
  assert.equal(r.body.sent, to.length);
  assert.equal((await api("gold", "adminList")).body.mailCount, to.length);
  assert.equal(sent[0].body[0].html, "<p>Hello all</p>\n<ul><li>one</li><li>two</li></ul>");
  const h = db.raw.prepare("SELECT detail FROM history WHERE action = 'announce' ORDER BY rowid DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(h.detail), { by: "goldenreeves34@gmail.com", subject: "Big news", count: to.length, test: false });
});

test("a test announcement goes only to Golden", async () => {
  const { r, sent } = await withMail(() => api("gold", "announce", "Test", "Just me", true));
  assert.deepEqual(r.body, { sent: 1 });
  assert.deepEqual(sent.flatMap(s => s.body.map(e => e.to)), [["goldenreeves34@gmail.com"]]);
});

// ---------- Missed days (Dec 6, 2026): play a past day late ----------
const day2 = "2026-12-02";
test("a missed day since Dec 1 can be played late; today, the future and before Dec 1 can't", async () => {
  const before = await api("dan", "dailyGet");
  assert.equal(before.status, 200);
  assert.ok(before.body.missed.includes(day2) && !before.body.missed.includes(t) && before.body.missed.every(d => d >= "2026-12-01" && d < t));
  for (const bad of [t, "2999-01-01", "2026-11-30", "junk"]) assert.equal((await api("dan", "dailyGet", bad)).status, 400, bad);
  let r;
  for (const w of ["crane", "pious", "blimp", "dough", "fizzy", "slate"]) { r = await api("dan", "dailyGuess", w, day2); assert.equal(r.status, 200); if (r.body.status !== "playing") break; }
  assert.notEqual(r.body.status, "playing");
  assert.equal((await api("dan", "dailyGuess", "crane", day2)).body.error, "You already finished that day's Wordle.");
  assert.ok(!(await api("dan", "dailyGet")).body.missed.includes(day2));
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM daily WHERE player = 'dan' AND date = ?").get(t).n, 0); // today's game untouched
  db.raw.exec("INSERT INTO memberships (group_id, player_id, role, status, joined, founding) VALUES (1, 'dan', 'member', 'active', '2026-12-01', 1)");
  const s = (await api("dan", "getData", 1)).body.scores.find(x => x.player === "dan" && x.date === day2);
  assert.equal(s.late, t);
  assert.equal((await api("ann", "getData", 1)).body.scores.find(x => x.id === "1_ann").late, undefined); // old rows aren't late
});

test("a late day counts only if played by the end of its champ period; after that it stays an X", () => {
  // Dan missed Sat Dec 5. Weekly group (Mon Nov 30 to Sun Dec 6) and monthly group.
  const late = on => [sc("dan", "2026-12-04", 3), { ...sc("dan", "2026-12-05", 2), late: on }];
  const week = { start: "2026-11-30", periods: [{ from: "2026-11-30", kind: "week" }], players: [{ id: "dan", since: "" }] };
  const wk = { kind: "week", id: "2026-11-30", start: "2026-11-30", end: "2026-12-06" };
  const total = (data, today, per) => page(data, today).standings(per)[0].total;
  assert.equal(total({ ...week, scores: late("2026-12-06") }, "2026-12-08", wk), 5 * 7 + 3 + 2); // played Sunday: counts
  assert.equal(total({ ...week, scores: late("2026-12-07") }, "2026-12-08", wk), 6 * 7 + 3); // played Monday: for fun, still an X
  const mon = { start: "2026-11-01", players: [{ id: "dan", since: "" }], scores: late("2026-12-07") };
  assert.equal(board(mon, "2026-12-08", "2026-12")["dan"], 5 * 7 + 3 + 2); // same month: counts
});

test("reset everyone to 0: admin only, and the period counts from the reset day", async () => {
  const before = (await api("bob", "getData", 2)).body.resets;
  assert.deepEqual((await api("cat", "groupAdmin", 2, "reset")).body.error, "Only this group's admin can do that.");
  const r = await api("bob", "groupAdmin", 2, "reset");
  assert.deepEqual(r.body.resets, [...before.filter(d => d < t), t]);
  assert.deepEqual((await api("bob", "groupAdmin", 2, "reset")).body.resets, r.body.resets); // twice in a day is one reset
  // Page: monthly group, Golden played Dec 1 to 5, reset Dec 6 when the station guys joined; today Dec 8.
  const scores = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"].map(d => sc("gold", d, 3))
    .concat([sc("joe", "2026-12-06", 4), sc("joe", "2026-12-07", 4)]);
  const data = { start: "2026-11-02", resets: ["2026-12-06"], players: [{ id: "gold", since: "" }, { id: "joe", since: "2026-12-06" }, { id: "sam", since: "2026-12-07" }],
    scores: scores.concat([sc("sam", "2026-12-07", 2)]), adj: [{ player: "gold", month: "2026-12", total: 50, through: "2026-12-02" }] };
  const p = page(data, "2026-12-08");
  assert.equal(p.periodAt("2026-12-08").start, "2026-12-06");
  assert.deepEqual(board(data, "2026-12-08", p.periodAt("2026-12-08")), { gold: 6, joe: 8, sam: 6 + 2 });
  // November and January are untouched; December's crown counts Dec 6 on.
  assert.equal(p.periodAt("2026-11-20").start, "2026-11-02");
  const jan = page(data, "2027-01-02");
  assert.deepEqual(jan.championsList().map(c => [c.month, c.ids, c.total]).find(c => c[0] === "2026-12").slice(1), [["gold"], 6 + 24 * 7]);
  assert.equal(jan.periodAt("2027-01-02").start, "2027-01-01");
});
