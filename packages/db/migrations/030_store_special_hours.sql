-- 日付指定の営業時間（年末年始・臨時休業など）。同じ日の曜日別設定 store_hours より優先される
CREATE TABLE IF NOT EXISTS store_special_hours (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  store_key TEXT NOT NULL,
  date TEXT NOT NULL, -- YYYY-MM-DD (JST)
  open_time TEXT NOT NULL DEFAULT '10:00',
  close_time TEXT NOT NULL DEFAULT '19:00',
  is_closed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(store_key, date)
);
