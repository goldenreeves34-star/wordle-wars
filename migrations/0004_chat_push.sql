-- Dec 3, 2026: chat push notifications, off by default, at most one push per group per minute.
ALTER TABLE memberships ADD COLUMN chat_push INTEGER NOT NULL DEFAULT 0;
ALTER TABLE groups ADD COLUMN chat_pushed TEXT NOT NULL DEFAULT '';
INSERT INTO history (at, by, action, detail) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration', '0004_chat_push', 'memberships.chat_push; groups.chat_pushed');
