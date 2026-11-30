-- m_health_daily: app health per IST day (MUL-154 events): kind 'error' (app_error by type),
-- 'api_slow' (calls over 3 s by endpoint group, ms) and 'web_vital' (LCP/INP in ms, CLS), per
-- screen, app version and platform, with p50/p75/p95 and the count rated poor. Essential
-- events, so opted-out learners are included (aggregate counts only).
CREATE TABLE IF NOT EXISTS `{{project}}.{{dataset}}.m_health_daily` (
  event_date DATE,
  kind STRING,
  name STRING,
  screen STRING,
  app_version STRING,
  platform STRING,
  events INT64,
  users INT64,
  p50 FLOAT64,
  p75 FLOAT64,
  p95 FLOAT64,
  poor INT64,
  modelled_at TIMESTAMP,
  device_type STRING,
  os STRING,
  os_version STRING,
  users_hll BYTES
)
PARTITION BY event_date
CLUSTER BY kind, name
OPTIONS (description = 'Errors, slow API calls and web vitals per IST day (model).');

-- Device details (design/device-insights): errors and failures per device type, OS and OS version;
-- users_hll is the day's HLL sketch of the people, so a date range counts each learner once.
ALTER TABLE `{{project}}.{{dataset}}.m_health_daily`
  ADD COLUMN IF NOT EXISTS device_type STRING,
  ADD COLUMN IF NOT EXISTS os STRING,
  ADD COLUMN IF NOT EXISTS os_version STRING,
  ADD COLUMN IF NOT EXISTS users_hll BYTES;
