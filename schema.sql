-- Wordle Wars database (Cloudflare D1 "wordle-wars"). Same columns as the old Google Sheet tabs.
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,               -- slug, like "grammy"
  name TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 99,   -- the sheet's "order" column
  remind INTEGER NOT NULL DEFAULT 0, -- 1 = gets the 8 PM email (everyone on since Dec 2, 2026; 0 = opted out). Blank email = use their sign-in email
  email TEXT NOT NULL DEFAULT '',
  joined TEXT NOT NULL DEFAULT ''    -- yyyy-mm-dd
);
CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,               -- "<puzzle>_<player>"
  player TEXT NOT NULL,
  puzzle INTEGER NOT NULL,
  date TEXT NOT NULL,                -- yyyy-mm-dd, Central time
  month TEXT NOT NULL,               -- yyyy-mm
  guesses INTEGER NOT NULL CHECK (guesses BETWEEN 1 AND 7), -- 7 = X
  at TEXT NOT NULL DEFAULT ''        -- when it was logged (ISO), or "from group chat"
);
CREATE INDEX IF NOT EXISTS scores_date ON scores(date);
CREATE INDEX IF NOT EXISTS scores_month ON scores(month, player);
-- Groups (Dec 3, 2026, migrations/0001_groups.sql). The family is group 1. Scores stay per player: one daily score counts in every group.
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '', -- player id
  created_at TEXT NOT NULL,          -- ISO; its Central date is the group's start: days before it count for nobody
  settings TEXT NOT NULL DEFAULT '{}', -- JSON: periods [{from yyyy-mm-dd, kind month|week|2week}] (champ period changes, each from the day it takes effect), students (ignored since Dec 3, 2026; the setting was removed), recap (false = no Monday recap; on by default), roast (clean|spicy|unhinged, default clean), resets [yyyy-mm-dd] (days the admin reset everyone to 0: the period holding each one counts from that day)
  invite TEXT NOT NULL DEFAULT '',     -- the invite link's code (24 hex); a new code kills the old link (migrations/0002_invites.sql)
  chat_pushed TEXT NOT NULL DEFAULT '' -- when this group's last chat push went out (one a minute at most; migrations/0004_chat_push.sql)
);
CREATE UNIQUE INDEX IF NOT EXISTS groups_invite ON groups(invite);
-- founding = 1: a member from before groups; their months count in full (missed days from the 1st), as they always did.
-- Everyone else: days before joined never count in that group.
CREATE TABLE IF NOT EXISTS memberships (
  group_id INTEGER NOT NULL,
  player_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',   -- admin or member
  status TEXT NOT NULL DEFAULT 'pending', -- active or pending
  joined TEXT NOT NULL DEFAULT '',        -- yyyy-mm-dd
  founding INTEGER NOT NULL DEFAULT 0,
  chat_push INTEGER NOT NULL DEFAULT 0,   -- 1 = this member gets a push for new chat messages in this group (off by default)
  PRIMARY KEY (group_id, player_id)
);
CREATE INDEX IF NOT EXISTS memberships_player ON memberships(player_id);
CREATE TABLE IF NOT EXISTS adjustments (
  group_id INTEGER NOT NULL DEFAULT 1,
  player TEXT NOT NULL,
  month TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,  -- carried-in total covering every day through "through"
  through TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (group_id, player, month)
);
CREATE TABLE IF NOT EXISTS champions (
  group_id INTEGER NOT NULL DEFAULT 1,
  month TEXT NOT NULL,               -- the period: yyyy-mm for a monthly champ, the start date yyyy-mm-dd for weekly and two-week champs
  players TEXT NOT NULL,             -- comma list of player ids
  total INTEGER,
  note TEXT NOT NULL DEFAULT '',
  period_start TEXT NOT NULL DEFAULT '', -- the period's first and last day (yyyy-mm-dd)
  period_end TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (group_id, month)
);
CREATE TABLE IF NOT EXISTS talk (
  id TEXT PRIMARY KEY,               -- "<at>_<player>"
  player TEXT NOT NULL,
  date TEXT NOT NULL,
  puzzle INTEGER NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  group_id INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL DEFAULT 'player' -- player, or announcer (the weekly recap); migrations/0003_chat.sql
);
CREATE INDEX IF NOT EXISTS talk_at ON talk(at);
CREATE INDEX IF NOT EXISTS talk_group ON talk(group_id, at);
-- Practice Wordle games. The answer lives only here; the page only ever sees the colors. Rows older than 2 days are deleted when a new game starts.
CREATE TABLE IF NOT EXISTS practice (
  id TEXT PRIMARY KEY,               -- random game id
  answer TEXT NOT NULL,
  guesses TEXT NOT NULL DEFAULT '',  -- comma list of guesses so far
  at TEXT NOT NULL                   -- when the game started (ISO)
);
-- Sign-in accounts (Nov 25, 2026). status: pending (waiting for Golden), approved, kicked (can't sign in again).
-- player: the players.id this account plays as ('' until Golden links or approves it).
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  player TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created TEXT NOT NULL
);
-- Signed-in phones. token is the SHA-256 of the cookie value, never the value itself.
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account);
-- Email sign-in codes (hashed), kept a day for rate limits.
CREATE TABLE IF NOT EXISTS codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  code_hash TEXT NOT NULL,
  at TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS codes_email ON codes(email, at);
-- Today's Wordle games, one row per player per day. score: guesses to win, 7 for a miss, NULL while playing.
-- Nov 25 to 30 rows are the test run (no crown); from Dec 1 a finished game is also written into scores.
CREATE TABLE IF NOT EXISTS daily (
  id TEXT PRIMARY KEY,               -- "<date>_<player>"
  player TEXT NOT NULL,
  account TEXT NOT NULL,
  date TEXT NOT NULL,
  guesses TEXT NOT NULL DEFAULT '',
  score INTEGER,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS daily_date ON daily(date);
-- Every change and who made it ("website", "import", "chat").
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  by TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
-- Phones that asked for the "you haven't played today's word" push (Nov 25, 2026). One row per phone; endpoint is the phone's push address.
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  player TEXT NOT NULL,
  at TEXT NOT NULL
);
-- A note for the next push to one phone (a join request, a chat message); public/sw.js reads it through pushNote. Good for 10 minutes.
CREATE TABLE IF NOT EXISTS push_notes (
  endpoint TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '' -- 'chat' for a chat message (sw.js adds it to the red badge); migrations/0005_push_kind.sql
);
