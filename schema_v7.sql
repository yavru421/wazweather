-- WaZWeather v6 D1 Schema Migration (Users, Saved Locations, Daily FDD Ice Tracker)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  gps_auto_mode INTEGER DEFAULT 0,
  temp_units TEXT DEFAULT 'F',
  default_radar_layer TEXT DEFAULT 'radar',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_locations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL,
  city_name TEXT NOT NULL,
  zip_code TEXT,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  is_default INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_saved_locations_user ON saved_locations(user_id);

CREATE TABLE IF NOT EXISTS daily_fdd (
  obs_date TEXT PRIMARY KEY,
  mean_temp_f REAL NOT NULL,
  fdd_delta REAL NOT NULL,
  cumulative_fdd REAL NOT NULL,
  updated_at TEXT NOT NULL
);
