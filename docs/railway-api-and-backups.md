# Railway API and backups

*Written 30 November 2026 from https://docs.railway.com/integrations/api and the Railway volume backup / point-in-time recovery docs, plus a check of our own account. Review when the Railway plan changes.*

## 1. What the Railway API is

- One GraphQL API at `https://backboard.railway.com/graphql/v2`. It is **the same API the Railway dashboard uses**, so anything you can click in the dashboard can be done with a token.
- That includes: list and change projects, services, environments, domains and deployments; **read every variable's value**; reset database passwords; create, restore and delete volume backups; **delete volumes (permanent)**; read logs.
- Rate limits: Free 100 requests/hour, **Hobby (our plan) 1,000/hour**, Pro 10,000/hour.

## 2. Tokens: what each one exposes

| Token | Reaches | What that means for Dynamo | Use it? |
|---|---|---|---|
| **Account token** | Everything Darren can reach, in every workspace | Full control of the live app, database, file store and every secret key. Can delete everything. | **No.** Only if there's no other way, and revoke straight after. |
| **Workspace token** | Everything in one workspace ("My Projects") | Same as above in practice: both Dynamo projects are in that workspace. | Only for a named tool, stored in MyGlue. |
| **Project token** | One environment of one project | Still exposes the **database password and all secret keys** of production. Treat as the keys to everything. | Best choice if an outside tool ever needs access. One per tool, named, in MyGlue. |
| **OAuth ("Login with Railway")** | Only what was approved | This is how Claude connects. Claude's connector sees variable **names only, not values**. | Already in use. Review in Railway account settings. |

Rules:
1. No Railway token is ever written in code, GitHub, chat or email. Keep any token in MyGlue and list it in the access register (`docs/SITEMAP.md` section 5) by name, holder and expiry only.
2. Check Railway → Account → Tokens every quarter and delete any token nobody can explain.
3. Logs reachable through the API include staff email addresses (SEED to-do 6).

## 3. What Railway offers for backups

| Feature | What it does | Limits |
|---|---|---|
| **Volume backups** (manual) | Copies the whole database disk. Click "Backup" in the Postgres service's Backups tab, or via the API. | Manual backups are capped at 50% of the volume size. Can only be restored into the same project and environment. **Can't be downloaded.** Wiping the volume deletes its backups. Railway says the feature is still under development. |
| **Scheduled backups** | Daily (kept 6 days), weekly (kept 27 days), monthly (kept 89 days). Several schedules can run together. | Paid per GB of changed data, at volume rates. |
| **Restore** | Makes a new volume from the backup and keeps the old one unmounted, then redeploys after you approve. | Takes seconds to minutes. |
| **Point-in-time recovery (Postgres)** | Continuous copy of every database change to a Railway bucket. Restore to any moment in about the last 4 weeks, into a new copy alongside the live one. | Only covers time after it's switched on. You pay for bucket storage. Switching back to the restored copy is manual. |

## 4. Where we are today (checked 30 Nov 2026)

- **Plan: Hobby. It allows 0 volume backups.** So Railway backups, schedules (and almost certainly point-in-time recovery) are **not available** to us.
- Live database volume `postgres-volume` (Amsterdam): about **0.12 GB used of 500 MB**. No backups, no schedules.
- The only copy of the data is the live database itself, plus any JSON snapshots Dynamo has written to the bucket's `backups/` folder in the past.
- Photos and Datix files in bucket `dynamo-documents-eu` have **no second copy**.

## 5. Dynamo's own snapshot (available now)

- The server has a built-in snapshot (`/api/gdpr/storage/snapshot`, admins only). It copies almost every table into a JSON file at `backups/db-snapshot-<date>.json` in the EU bucket, and writes an entry to the data protection log.
- Gaps: there's no button for it on the screens yet; it doesn't include `incident_deadline_alerts`; it doesn't copy the photos/files; there's no one-click restore; and it sits in the same bucket as the live files.
- It holds personal and health data, so old snapshots must be deleted under the retention rules (SEED to-do 5). Keep only the latest few.

## 5b. Built into Dynamo (30 Nov 2026)

**Admin → Backups**: automatic daily backups (kept 30 days, newest 3 always kept), take backup now, restore test, real restore (typed RESTORE, safety backup first, all-or-nothing, never deletes CD register entries, audit log or data protection log), download to OneDrive and upload back, and a backup task log with a traffic light. **Admin → System Health** shows backups alongside database size, file store, security and settings. Steps 2 and 4 of the plan below are now done inside Dynamo; step 1 (Railway Pro volume backups) is still recommended as a second, independent layer, and step 3 (second copy of photos/Datix files) is still to do.

## 6. Recommended backup plan

1. **Upgrade the Railway workspace to Pro** (check the current price at railway.com/pricing). This unlocks volume backups and higher limits, and is also the starting point for the Railway health-data/DPA conversation (SEED 9a). Then:
   - schedule **daily + weekly + monthly** backups on `postgres-volume`;
   - switch on **point-in-time recovery** if the cost is acceptable;
   - take a **manual backup before every risky change** (clean-ups, database changes).
2. **Add a "Take backup now" button** to the data protection page (`/gdpr`) for Dynamo's own snapshot, include the missing table, and run it automatically every week. This gives a copy in a format any developer can read, even outside Railway.
3. **Second copy of photos and files:** copy `dynamo-documents-eu` to a second EU bucket once a week (Railway or another UK/EU provider, flagged to Darren first).
4. **Test a restore every quarter** into a copy, never the live database, and write the result in the change log.
5. Code is backed up by GitHub plus an offline bundle (latest: `Dynamo-v4-code-backup-2026-11-30.bundle`, kept by Darren).

## 7. Before the clean-up of the old US items

The clean-up (old Dynamo-v4 service, Postgres-QGT-, US bucket, Dynamo-Rota volumes, leftover variables) doesn't touch the live database or files. Even so:
1. Take Dynamo's snapshot of the live database first, and check it appears in `backups/`.
2. Copy the live keys you'd need to rebuild (especially `MFA_ENCRYPTION_KEY`) into MyGlue.
3. Decide whether anything in the old US database must be kept. If yes, copy it into the EU first. Railway can't back it up on Hobby, and deleting the volume is permanent.
