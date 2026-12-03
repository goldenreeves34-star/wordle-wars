-- Dec 3, 2026: a chat push also puts a red badge on the app icon, so the push note says what kind it is.
ALTER TABLE push_notes ADD COLUMN kind TEXT NOT NULL DEFAULT '';
INSERT INTO history (at, by, action, detail) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration', '0005_push_kind', 'push_notes.kind');
