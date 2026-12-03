-- Groups, prompt 2 (Dec 3, 2026). Run once in the D1 console, after a backup (Time Travel time and row counts in the build doc's Progress log).
-- Invite codes, champion period dates, and no more site-wide approval (no accounts were pending when this ran).
ALTER TABLE groups ADD COLUMN invite TEXT NOT NULL DEFAULT '';
UPDATE groups SET invite = lower(hex(randomblob(12))) WHERE invite = '';
CREATE UNIQUE INDEX groups_invite ON groups(invite);
ALTER TABLE champions ADD COLUMN period_start TEXT NOT NULL DEFAULT '';
ALTER TABLE champions ADD COLUMN period_end TEXT NOT NULL DEFAULT '';
UPDATE champions SET period_start = month || '-01', period_end = date(month || '-01', '+1 month', '-1 day') WHERE length(month) = 7;
UPDATE accounts SET status = 'approved' WHERE status = 'pending';
INSERT INTO history (at, by, action, detail) VALUES (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'migration', 'invites', '{"groups":"invite codes","champions":"period_start, period_end"}');
