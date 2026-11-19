-- 声で言った一言を1回ごとに残す（取り消し・振り分けの見直しの材料）
CREATE TABLE captures (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,          -- 言った文（届いたまま）
  source TEXT,                 -- 入口（ショートカットが送るデバイスのモデル名など）
  keyword TEXT,                -- 型で決まった行き先（todo / shelf / shoplist）。型が無ければ NULL
  method TEXT NOT NULL,        -- 決め方: keyword（型＋AIが題を整えた）/ ai（AIが行き先も決めた）/ fallback（AIが落ちて原文で入れた）/ empty（中身が無く何も入れなかった）
  destination TEXT NOT NULL,   -- todo / shelf / shoplist
  items TEXT NOT NULL,         -- 作った項目の JSON: [{ title, due_date, ok, id, error }]
  ai_model TEXT,
  ai_reason TEXT,
  ai_ms INTEGER,
  ai_error TEXT,               -- AI が落ちた理由（no_key / timeout / refusal / parse / api_error: ...）
  created_at TEXT NOT NULL     -- JST の "YYYY-MM-DD HH:MM:SS"
);

CREATE INDEX idx_captures_created_at ON captures(created_at);
