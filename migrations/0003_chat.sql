-- Dec 3, 2026: notes for pushes (join requests, chat) and a sender kind on talk (the Chat tab's Announcer).
CREATE TABLE IF NOT EXISTS push_notes (endpoint TEXT PRIMARY KEY, text TEXT NOT NULL, at TEXT NOT NULL);
ALTER TABLE talk ADD COLUMN kind TEXT NOT NULL DEFAULT 'player';
INSERT INTO history (at, by, action, detail) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration', '0003_chat', 'push_notes table; talk.kind');
