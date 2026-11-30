# Product analytics in the console (MUL-125)

The console side of product analytics: the BigQuery warehouse, the nightly business facts and
SQL models, the Insights pages that read them, the weekly digest, deletion and the
consolidation with the older activity pipeline.

The design is `design/product-analytics/DESIGN.md`, and the binding contracts are in
`design/IMPLEMENTATION-CONTRACTS.md` §0 and §5. The app SDK and the collector (`/e`, a Vercel
Function that writes `events_raw`) are built in the learner app repo.

```
app (web, Android, iOS) ── POST /e ──► collector ── insertAll ──► events_raw / events_dev
                                                                         │
MySQL read replica ── analytics:export-facts ──► fact_* , identities     │
                                                         │               │
                              analytics:models ◄─────────┴───────────────┘
                                     │
                                     ▼
                          m_* model tables ──► Insights (product tabs), weekly digest
```

## 1. Warehouse (MUL-148)

**Dataset.** `product_analytics` in **asia-south1**, in the GCP project named by
`GCP_ANALYTICS_PROJECT`. The DDL is plain SQL in `api/analytics/bigquery/`, applied in file
order. Every statement is idempotent.

| Table | What | Partition / cluster | Retention |
|---|---|---|---|
| `events_raw` | every accepted event (contract §5.4), written by the collector | `event_date` / `event_name, user_id` | 395 days |
| `events_dev` | the same schema, for debug and staging streams | `event_date` / `event_name, user_id` | 30 days |
| `fact_*`, `identities` | business facts from MySQL (§2) | month of the fact date / `td_user_id` | kept |
| `m_sessions`, `m_funnel_steps` | person-level models (§3) | day | 395 days |
| other `m_*` | aggregates (§3) | day or none | kept |

`analytics:bq-setup` also runs `ALTER TABLE … SET OPTIONS (partition_expiration_days = …)` on
both event tables. The retention then holds even if the collector created a table first.

```bash
node ace analytics:bq-setup              # prints the plan and the SQL; changes nothing
node ace analytics:bq-setup --plan-only  # the plan only
node ace analytics:bq-setup --apply      # creates or updates the objects
node ace analytics:check-sql             # dry-runs every statement the console sends (free; runs nothing)
```

**Settings.** These are in `.env.example` and `deploy/.env.production.example`. All are
optional; without them the product tabs say "Product analytics isn't connected yet".

| Variable | Meaning |
|---|---|
| `GCP_ANALYTICS_PROJECT` | the GCP project that holds the dataset and runs the console's jobs |
| `GCP_ANALYTICS_DATASET` | default `product_analytics` |
| `GCP_ANALYTICS_CREDENTIALS_JSON` or `GCP_ANALYTICS_CREDENTIALS_FILE` | the console's service-account key: the JSON (raw or base64), or a path to the key file |

**One-time steps outside the repo.**
1. Pick the project: the one with the billing export, or a new one (decision MUL-142).
2. Create two service accounts:
   - **collector writer**, used by the Vercel Function (`GCP_ANALYTICS_SA_KEY` there): *BigQuery Data Editor* on the dataset only. It needs `insertAll` and no jobs.
   - **console**, used by this API: *BigQuery Data Editor* on the dataset and *BigQuery Job User* on the project. It loads the facts, runs the models and deletes on request.

   *BigQuery Data Editor* is granted on the dataset, which exists only after the first `--apply`. For that first run, grant the console account *BigQuery Data Editor* on the project temporarily (it needs `bigquery.datasets.create`), or have an owner create the dataset first.
3. Run `analytics:bq-setup --apply` once, then after any deploy that changes `api/analytics/bigquery/`.
   Then run `analytics:check-sql`, and again after any deploy that changes product analytics SQL. It dry-runs every statement the console sends: the Insights tabs, the digest, the models, deletions and parity. BigQuery checks each one against the real tables without running it, so the check is free. It exits non-zero and names the statement if BigQuery would refuse one. The unit tests use a fake BigQuery and can't catch that.
4. Add a budget alert on the project, scoped to BigQuery (MUL-148).

## 2. Business facts (MUL-149)

`analytics:export-facts` reads the MySQL `analytics` connection (the read replica when
`DB_ANALYTICS_HOST` is set) and loads BigQuery. It is keyed by the teachers-dashboard
`users.id` (`td_user_id`). The queries select ids, dates, statuses, counts and amounts only:
never a phone, e-mail, name, quiz answer or tutor message.

| Table | Source | Notes |
|---|---|---|
| `fact_users` | `users`, `student_sessions`, `direct_leads` | `verified` = an app session exists (an OTP request alone creates a `users` row); `verified_at` = the first session; UTM and lead source from the first CRM lead |
| `fact_bookings` | `course_bookings` | `paid` = `booking_type` `paid_new`/`paid_renewal` (untyped old rows: a positive rate); `amount` = `rate` (rupees) |
| `fact_payments` | `transactions` (+ its booking) | written only after a Razorpay capture (`payment_status = 'success'`); `captured_at` = the earlier of the booking and the transaction, which the monolith inserts in that order; `gateway_verified` and a hash, never the payment id |
| `fact_class_attendance` | `webinar_class_attendances` (marked present), `webinar_class_user_logs` and `session_call_user_logs` (Join taps) | `class_slot_at` from `webinar_classes` / `session_calls` |
| `fact_quiz_attempts` | `user_quiz_logs`, `webinar_class_quiz_logs`, `session_call_quiz_logs` | the logs the quiz pages read; no answer text |
| `fact_tutor_sessions` | `ai_tutor_chats` (+ turn counts, language) | a chat row is reused across classes, so it is re-exported whenever it changes |
| `identities` | `learner_accounts` (sign-in v2) | skipped until that table exists |

**Idempotent per date range.** Each table's rows go to a staging copy (one load job) and are
swapped in by one transaction. The transaction deletes the target's rows whose date is in the
range, plus any row whose key is in the batch, then inserts the batch. Re-running a range gives
the same table, and a row deleted in MySQL disappears. `--full` replaces whole tables, and
`identities` is always replaced whole.

```bash
node ace analytics:export-facts                    # the last 7 IST days (nightly)
node ace analytics:export-facts --from 2026-11-01 --to 2026-11-07
node ace analytics:export-facts --full             # once, to fill the history in (off-peak)
node ace analytics:export-facts --only fact_users,identities
node ace analytics:export-facts --dry-run          # read and count only: no BigQuery needed
```

**Until sign-in v2 lands, `identities` is empty**, so nothing links the app's `user_id` (the
appspot `_id`) to `td_user_id`. Today `users` holds no appspot id, so the only possible link
would be the phone number, and appspot data isn't readable from here. The models fall back
where they can (§3); the purchase funnel's server steps and sign-up-week cohorts fill in once
`learner_accounts` exists.

## 3. Models (MUL-151)

`analytics:models [--date D | --from A --to B] [--only …] [--print]` builds the model tables for
an IST day; the default is yesterday. The SQL is generated in
`api/app/services/product_analytics/models.ts`, and the definitions (features, funnels) are in
`catalog.ts`. `--print` shows the exact SQL without BigQuery.

| Model | Grain | What |
|---|---|---|
| `m_identity_links` (helper) | anonymous_id | the user an anonymous id was later identified as (latest wins), so pre-login steps join the learner |
| `m_user_firsts` (helper) | learner | first/last seen, first platform and channel, first feature, first value (tutor class, class joined or quiz started) |
| `m_sessions` | session × day | start, end, duration, events, screens, entry/exit screen, platform, version; the device: `device_type` (phone / tablet / computer / unknown) and each device detail's first non-null value in the session |
| `m_screen_daily` | day × screen | views, people (count and HLL sketch), median dwell and a dwell histogram, exits, top 5 previous/next screens |
| `m_feature_daily` | day × feature | people (count and HLL), uses, sessions; `_active` = everyone, the adoption denominator |
| `m_funnel_steps` | funnel × run start day × person | furthest step, when each step was reached, seconds between steps, platform / channel / version of the start |
| `m_retention_weekly` | cohort week × basis × channel × first feature × week | cohort size and actives; additive, so filters sum |
| `m_health_daily` | day × kind × name × screen × version × platform × device type × OS × OS version | errors, slow API calls, web vitals and quiz submit failures (kind `failure`): count, people, p50/p75/p95, poor |

**Idempotent per day.** The helpers merge with min/max. Daily tables replace the day's
partition in one transaction. Funnels rewrite the start days their window still reaches
(D − window − 1 … D), and retention rewrites the last 26 cohort weeks. Re-running a day gives
the same tables. To backfill, run oldest first (`--from … --to …`).

**Funnels** follow `funnel.ts` exactly:
- A step counts only after the step before it, within the funnel's window of the run's start.
- The latest start is kept.
- Over a date range, a learner counts at their furthest run.

In SQL, events are replicated per candidate start day, then levels of running `MAX()` window
functions reproduce the greedy pass. A unit test runs that algorithm against `orderedFunnel()`
on 400 random event sets.

| Funnel | Steps | Window |
|---|---|---|
| `signup` | landing_viewed → auth_identifier_submitted → otp_requested → otp_verified → signup_completed → tutor_session_started / join_opened / quiz_started | 7 days |
| `ai_tutor` | tutor_entry_viewed → tutor_language_selected → tutor_lesson_opened → tutor_session_started → tutor_first_turn → tutor_session_ended (minutes ≥ 5) | 1 day |
| `live_class` | next_class_viewed → join_clicked → join_opened, scoped by `class_type` (the events carry no class id) | 1 day |
| `quiz` | quiz_opened → quiz_started → quiz_question_answered (q_index 0) → quiz_completed | 1 day |
| `purchase` | plans_viewed → plan_selected → checkout_opened → **server** payment captured → **server** booking created (paid, booked) | 3 days |

**Opt-out.** Behavioural models (sessions, screens, features, funnels, retention) leave out
rows with `opted_out = TRUE`. `m_health_daily` keeps them, because they are essential events
counted in aggregate (§5).

**Quality.** After a full run the command counts the day's events, sessions, screens and
features. It fails when there are events but no sessions, and warns when there are no events.
Each model row carries `modelled_at`. The Health tab flags a model older than 26 hours.

## 4. Insights pages and the weekly digest (MUL-152)

**Pages.** Insights gains a second group of tabs, "Product analytics": **Overview, Devices,
Screens, Features, Funnels, Retention, Health**. They sit behind the existing `analytics.read`
permission. The MySQL tabs (Users & growth, Screens & content, AI tutor usage, Quizzes, Cost)
are unchanged.

The API is `GET /api/insights/product/{status,overview,devices,screens,features,funnels,dropoffs,retention,health}`
with `?days=7|14|30|90`; periods end yesterday (IST), the last modelled day. The pages read
only the modelled tables and a few small facts tables, never `events_raw`. Distinct people over a
range come from merging the daily HLL sketches, and answers are cached for 10 minutes.

| State | What the page shows |
|---|---|
| `GCP_ANALYTICS_*` not set | "Product analytics isn't connected yet", naming the missing settings (names only) |
| Tables or first model run missing | "No product analytics data yet", with the commands to run |
| Ready | the page; a footnote gives the period and the opt-out rule |

**Funnels** show all five funnels with step conversion, median time between steps, a
breakdown (platform, channel, app version) and **drop-off lists**. Selecting "Who stopped"
under a step shows where the learners who stopped there came from, by platform, version and
channel. Staff who also hold `learners.read` additionally see the latest 50 learners, linked
to their console page by `td_user_id`; that needs `identities`. Session replays are not linked:
Clarity carries no learner id.

**Devices** (design/device-insights) counts people by device type, OS, OS version, brand,
model, browser, memory and screen. Each person counts once, under their primary device: the
device type, OS and browser they had the most sessions on (ties: the latest), with the details
they reported most often there, so every breakdown adds up to everyone. The details arrive
with the app update; people seen only before it are "Not reported". Model codes are named from
Google Play's supported devices list (`devices:sync-names`, table `console_device_names`); an
unknown code shows as it is, under brand "Other / unknown". iPhones and iPads show their screen
size, because Apple hides the model. The Health tab splits app errors and quiz submit failures by
device type and OS version.

**Weekly digest.** `analytics:weekly-digest` covers the last full Monday–Sunday IST week against
the week before:
- the KPIs: weekly actives, new verified learners, activation, stickiness and sessions;
- the 5 biggest week-on-week changes, ignoring numbers under 20 in both weeks;
- the top drop-off: the funnel step that lost the most learners.

It is sent through the console's mailer (`SMTP_*`) to `ANALYTICS_DIGEST_TO`, a comma-separated
list. `--dry-run` prints the subject, text and HTML instead of sending; `--sample` uses
example numbers, to preview the layout without BigQuery. When product analytics isn't
connected it sends nothing.

## 5. Schedule (host crontab)

The Hostinger server's clock is **UTC**, and the stack runs as compose project
`multibhashi-admin` (the same `-p` the quiz cron lines use). The times below are UTC; IST is
shown next to them. They run before the quiz jobs (21:45 and 22:15 UTC).

```
# 02:00 IST: deletions (see §6)
30 20 * * *  cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace analytics:forget-user --scheduled >> /var/log/mb-admin-analytics-forget.log 2>&1
# 02:30 IST: business facts
0 21 * * *   cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace analytics:export-facts >> /var/log/mb-admin-analytics-facts.log 2>&1
# 03:00 IST: models
30 21 * * *  cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace analytics:models >> /var/log/mb-admin-analytics-models.log 2>&1
# Sunday 04:00 IST: phone model names from Google Play (public list; also run once at deploy)
30 22 * * 6  cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace devices:sync-names >> /var/log/mb-admin-device-names.log 2>&1
# Monday 09:00 IST: weekly digest
30 3 * * 1   cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace analytics:weekly-digest >> /var/log/mb-admin-analytics-digest.log 2>&1
```

The first time:
1. Run `analytics:export-facts --full` (off-peak).
2. Run `analytics:models --from <the first day with events> --to <yesterday>`.

A failing job exits non-zero (cron mails the host owner), and the Health tab marks a source
stale after 26 hours.

## 6. Privacy: opt-out, retention, deletion (MUL-153, server side)

**What is stored.**
- No phone, e-mail, name or free text. The collector rejects phone- and e-mail-like values,
  and the facts export selects ids, dates, statuses and amounts only.
- `user_id` is the appspot `_id`; the facts use the teachers-dashboard `users.id`.

**Opt-out (`context.opted_out`).** Analytics is on for every learner, with an opt-out toggle in
Settings (decision 4).
- Once a learner opts out, the app SDK sends only events of class `essential` in the tracking
  plan: `otp_failed`, `password_login_failed`, `privacy_notice_viewed`/`_dismissed`,
  `analytics_opt_out_changed`, `app_error`, `web_vital`, `api_slow`. Each carries
  `opted_out = true`.
- **Their `analytics` events never arrive**: no screens, features or funnel steps. Clarity
  follows the same switch in the app.
- In the warehouse:
  - the behavioural models (sessions, screens, features, funnels, retention, first-seen)
    leave out every row with `opted_out = TRUE`, even if one slipped through;
  - `m_health_daily` counts those essential events in aggregate (errors and vitals per screen
    and version);
  - `m_identity_links` still records the device link, so a deletion request finds every row.
- Opting back in (`analytics_opt_out_changed` with `opted_out: false`) resumes from that moment.
  Nothing is backfilled.

**Retention.**

| Data | Kept |
|---|---|
| `events_raw` | 395 days (partition expiry in the DDL: no job needed) |
| `events_dev` | 30 days |
| `m_sessions`, `m_funnel_steps` (person-level) | 395 days |
| aggregates (`m_screen_daily`, `m_feature_daily`, `m_retention_weekly`, `m_health_daily`) | kept (counts and HLL sketches, no ids) |
| facts, `identities`, `m_user_firsts`, `m_identity_links` | while the account exists; removed by `analytics:forget-user` |

**Deletion.** `analytics:forget-user <appspot_id | td_user_id> [--dry-run] [--reason …]`:
1. **Resolve the ids.** Find the other id through `identities` (and MySQL `learner_accounts`
   when it exists), plus the anonymous ids of the learner's devices.
2. **Delete their rows.** In `events_raw` and `events_dev`: their events, and their devices'
   *anonymous* events (never another signed-in learner's rows on a shared device). Also every
   fact table, `identities` and the person-level models. Aggregates hold no id.
3. **Log it.** The request goes in `console_analytics_forgotten` (migration 1793000000013,
   append only) and in the audit log. The nightly facts export skips anyone in that table, so
   a MySQL row that still exists doesn't bring them back.

BigQuery can't delete rows still in the streaming buffer (rows the collector wrote minutes to
hours ago), so events from today and yesterday (IST) are left for the next run.
`analytics:forget-user --scheduled` does that run: daily, it re-runs every request from the
last 7 days and forgets accounts that sign-in v2 marked `deleted` in that time.

It runs from the host crontab at 20:30 UTC (02:00 IST); the line is in §5.

**Not covered here** (app and legal side of MUL-153): the notice and the toggle in the app, the
legal review, Clarity masking, and a retention policy for the MySQL activity tables
(`student_activity_events` etc.; see `docs/ANALYTICS_CONSOLIDATION.md`).

## 7. Consolidation with the activity pipeline (MUL-155)

`analytics:parity [--days 14] [--verbose] [--json]` compares, day by day, the concepts both
pipelines carry. On the old side are MySQL `student_sessions` and `student_activity_events`;
on the new side, the BigQuery events and `m_sessions`. The concepts are active learners, time
in app, sessions, quiz opened and completed, recordings played and the quiz telemetry events.

The output says whether the gating concepts have matched for 14 days in a row. It is
read-only and retires nothing. The plan, the mapping and the gates for retiring the old
writes are in `docs/ANALYTICS_CONSOLIDATION.md`.
