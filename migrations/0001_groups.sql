-- Groups (Dec 3, 2026). Run once in the D1 console. Backup before running: bookmark 00000148-00000015-00005136-6eb669253ad948c14fa2411b79f69316 (2026-12-03 15:46 UTC).
-- The family becomes group 1; every current player joins it as a founding member (founding = their month counts in full, as before groups).
-- A group's created_at is its start date for the Board (days before it count for nobody), so the family's is Oct 1, 2026, its first month.
-- (Live run: first inserted with Dec 3, then set to Oct 1 at 16:20 UTC the same day, logged in history as groupStart.)
CREATE TABLE groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}');
CREATE TABLE memberships (group_id INTEGER NOT NULL, player_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', status TEXT NOT NULL DEFAULT 'pending', joined TEXT NOT NULL DEFAULT '', founding INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (group_id, player_id));
CREATE INDEX memberships_player ON memberships(player_id);
INSERT INTO groups (id, name, created_by, created_at) VALUES (1, 'Wordle Wars Family', 'golden', '2026-10-01T12:00:00Z');
INSERT INTO memberships (group_id, player_id, role, status, joined, founding) SELECT 1, id, CASE WHEN id = 'golden' THEN 'admin' ELSE 'member' END, 'active', joined, 1 FROM players;
-- champions and adjustments get group_id in their keys (rebuilt: copy, then swap).
CREATE TABLE champions_new (group_id INTEGER NOT NULL DEFAULT 1, month TEXT NOT NULL, players TEXT NOT NULL, total INTEGER, note TEXT NOT NULL DEFAULT '', PRIMARY KEY (group_id, month));
INSERT INTO champions_new (group_id, month, players, total, note) SELECT 1, month, players, total, note FROM champions;
DROP TABLE champions;
ALTER TABLE champions_new RENAME TO champions;
CREATE TABLE adjustments_new (group_id INTEGER NOT NULL DEFAULT 1, player TEXT NOT NULL, month TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, through TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', PRIMARY KEY (group_id, player, month));
INSERT INTO adjustments_new (group_id, player, month, total, through, note) SELECT 1, player, month, total, through, note FROM adjustments;
DROP TABLE adjustments;
ALTER TABLE adjustments_new RENAME TO adjustments;
ALTER TABLE talk ADD COLUMN group_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX talk_group ON talk(group_id, at);
INSERT INTO history (at, by, action, detail) VALUES ('2026-12-03T15:50:00Z', 'migration', 'groups', '{"group":1,"name":"Wordle Wars Family","members":"every player, founding"}');
