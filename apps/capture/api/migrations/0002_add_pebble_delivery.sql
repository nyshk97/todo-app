-- Pebble Index 01（指輪）の Webhook から入った分の、再送の見分けと届くまでの遅れ（2026-12-01）
ALTER TABLE captures ADD COLUMN delivery_id TEXT;  -- X-Index-Delivery（同じ録音なら再送でも同じ値）。ショートカットからは NULL
ALTER TABLE captures ADD COLUMN recorded_at TEXT;  -- 入口で録った時刻（Pebble の recordedAt）。JST の "YYYY-MM-DD HH:MM:SS"。created_at との差が届くまでの遅れ

-- 同じ録音を2回入れない。NULL どうしはぶつからない（SQLite の UNIQUE は NULL を別の値として扱う）
CREATE UNIQUE INDEX idx_captures_delivery_id ON captures(delivery_id);
