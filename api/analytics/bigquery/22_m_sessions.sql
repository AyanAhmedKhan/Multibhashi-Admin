-- m_sessions: one row per app session (the SDK's session_id: a new one after 30 minutes
-- without activity) per IST day: start, end, duration, events, screens, entry and exit
-- screen, platform, app version. A session that crosses midnight is split at the day boundary.
-- person: the signed-in user_id, else 'anon:<anonymous_id>'. Opted-out rows are left out.
-- Person-level, so partitions expire with the raw events (395 days).
CREATE TABLE IF NOT EXISTS `{{project}}.{{dataset}}.m_sessions` (
  session_date DATE,
  session_id STRING,
  person STRING,
  user_id STRING,
  anonymous_id STRING,
  started_at TIMESTAMP,
  ended_at TIMESTAMP,
  duration_s INT64,
  events INT64,
  screen_views INT64,
  entry_screen STRING,
  exit_screen STRING,
  platform STRING,
  app_version STRING,
  os STRING,
  browser STRING,
  country STRING,
  utm_source STRING,
  modelled_at TIMESTAMP,
  device_type STRING,
  os_version STRING,
  device_model STRING,
  browser_version STRING,
  screen_w INT64,
  screen_h INT64,
  dpr FLOAT64,
  device_memory FLOAT64,
  cpu_cores INT64,
  touch BOOL
)
PARTITION BY session_date
CLUSTER BY user_id
OPTIONS (
  partition_expiration_days = 395,
  description = 'App sessions per IST day (model, rebuilt per partition by analytics:models).'
);

-- Device details (design/device-insights): the session's device type (phone / tablet / computer /
-- unknown) and the first non-null value of each device field. Tables created before them gain the columns here.
ALTER TABLE `{{project}}.{{dataset}}.m_sessions`
  ADD COLUMN IF NOT EXISTS device_type STRING,
  ADD COLUMN IF NOT EXISTS os_version STRING,
  ADD COLUMN IF NOT EXISTS device_model STRING,
  ADD COLUMN IF NOT EXISTS browser_version STRING,
  ADD COLUMN IF NOT EXISTS screen_w INT64,
  ADD COLUMN IF NOT EXISTS screen_h INT64,
  ADD COLUMN IF NOT EXISTS dpr FLOAT64,
  ADD COLUMN IF NOT EXISTS device_memory FLOAT64,
  ADD COLUMN IF NOT EXISTS cpu_cores INT64,
  ADD COLUMN IF NOT EXISTS touch BOOL;
