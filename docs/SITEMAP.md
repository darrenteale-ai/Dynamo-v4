# Dynamo site map

**Keep this file up to date with every change.** Any change that adds, removes, renames or moves a screen, a crew QR page, a web address, a Railway service, a variable or a storage location must update this file in the same commit, and add a line to the change log at the bottom.

*Last checked: 30 November 2026, against Railway (live) and GitHub branch `dynamo-app`.*

---

## 1. Railway inventory (what is running and where)

### Project: profound-bravery (production environment)

| Item | Type | Region | What it is | Status | Keep? |
|---|---|---|---|---|---|
| **dynamo-app** | App service | Amsterdam (EU) | The live Dynamo app. Deploys automatically from GitHub `dynamo-app`. Start `bun index.tsx`, health check `/api/health` (120 s). 1 copy running. | Online, last deploy 30 Nov 2026 | ✅ Live |
| **Postgres** | Database | Amsterdam (EU) | Dynamo's database. Volume `postgres-volume` (500 MB). | Online | ✅ Live |
| **dynamo-documents-eu** | File bucket | Amsterdam (EU) | Photos and files. `datix/` = Datix documents, `incidents/` = incident photos. | Active | ✅ Live |

**Custom domain** `dynamo.medicalemergencysolutions.co.uk` **live since 1 Dec 2026** (verified, certificate valid; CNAME `dynamo` → `v7us3i97.up.railway.app` in GoDaddy). Microsoft sign-in works on it (second Entra redirect address added by Total Group). The old `dynamo-app-production.up.railway.app` still works too; switch-over (`PUBLIC_URL` + forward from the old address) is on hold until Darren says go. Not set up in Railway: private networking, tracing, observability dashboard, monitors/alerts, volume backups (Hobby plan allows none). **Dynamo now does its own daily database backups** (Admin → Backups) and has its own System Health dashboard; see `docs/railway-api-and-backups.md`. Database volume: about 0.12 GB used of 500 MB (30 Nov 2026).

### Project: Dynamo-Rota (production environment)

Empty since 30 Nov 2026 (no services, volumes or buckets). The project itself can be deleted in the Railway dashboard (Project → Settings → Danger).

### Variables on dynamo-app (names only, never values)

97 variables are set (30 Nov). Only about 10 are actually needed.

| Group | Names | Notes |
|---|---|---|
| Needed | `DATABASE_URL`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`, `BUCKET_ACCESS_KEY_ID`, `BUCKET_SECRET_ACCESS_KEY`, `BUCKET_NAME`, `BUCKET_ENDPOINT`, `BUCKET_REGION`, `SEED_ADMIN_EMAIL` | **Never change or delete `MFA_ENCRYPTION_KEY`.** |
| Microsoft sign-in (set 30 Nov) | `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET` (sealed; expires about Nov 2028, see MyGlue) | Entra app "Dynamo" in tenant Medical Event Solutions; only members of Entra group "Dynamo Users" can sign in; Conditional Access "Dynamo – require MFA". |
| Email (to set once Total Group has done their part) | `MAIL_FROM` (the Dynamo mailbox address), optional `MAIL_FROM_NAME` | Sends through Microsoft 365 using the `MS_*` app above; no new secret. |
| Privacy notice (set 1 Dec) | `PRIVACY_CONTACT_EMAIL`, `PRIVACY_CONTACT_ADDRESS`, `PRIVACY_LAST_UPDATED` | Shown on `/privacy`. `PRIVACY_DPO_NAME` still blank (no named lead yet). |
| Not set yet (optional) | `DIGEST_SECRET`, `PUBLIC_URL`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `PRIVACY_DPO_NAME`, `PRIVACY_CONTROLLER`, `PRIVACY_HOSTING_LOCATION` | Without `DIGEST_SECRET` the weekly digest and scheduled retention trigger can't be called. |
| Emergency switches (not set; leave unset) | `MFA_REQUIRED`, `MFA_RESET_EMAIL` | Only for emergencies. |
| Leftovers to remove | `SEED_ADMIN_PASSWORD`, `RESET_ADMIN_HASH`, `SNAPSHOT_ON_BOOT`, `PURGE_SNAPSHOTS`, `APP_CODE_*` (9), `APP_NEXT_*` (4), `DUMP_FRONTEND`, `DYNAMO_DEPLOY_TRIGGER`, `FRONTEND_B64_*` (3), `FRONTEND_SHA256`, `DYNAMO_HTML_B64_*` (about 60) | See SEED.md to-do 2 and 5. |

---

## 2. App site map (what people see)

```mermaid
flowchart TD
  A[dynamo-app-production.up.railway.app] --> L[/login + two-factor/]
  A --> Q[Crew QR pages, no login]
  A --> P[Public pages]
  L --> D[Dashboard, always shown; sections below fold open/shut]
  D --> S1[Safety & Compliance]
  D --> S2[Managers' Meetings]
  D --> S3[Medication]
  D --> S4[Datix]
  D --> S12[Rota]
  D --> S13[Infection Prevention & Control]
  S13 --> S13a[IPC Dashboard] & S13b[IPC Audits] & S13c[Medical Gases]
  S12 --> S12a[Frontline Rota] & S12b[Events Rota]
  D --> S5[Fleet]
  D --> S14[Equipment] --> S14a[Equipment Defects]
  D --> S6[Staff]
  D --> S7[Account]
  S1 --> S1a[Incident Reporting] & S1b[Corrective Actions] & S1c[Safety Alerts]
  S2 --> S2a[Daily Meeting] & S2b[Weekly Meeting]
  S3 --> S3a[Medication Dashboard] & S3b[Drug Bag Sign In/Out] & S3c[Medication Store] & S3d[Controlled Medication]
  S4 --> S4a[Datix Dashboard] & S4b[Datix Documents]
  S5 --> S5a[Fleet Management]
  S6 --> S6a[Staff]
  S1 --> S1d[Case Notes]
  D --> S9[Policy Centre] & S10[Compliance Centre] & S11[Recruitment Centre]
  S7 --> S7a[Settings] --> G[/guide/]
  D --> S8[Admin, admins only]
  S8 --> S8a[System Health] & S8b[Backups] & S8c[Audit Log]
  Q --> Q1[/report/] & Q2[/vdi/] & Q3[/drug-bag/] & Q4[/apply/] & Q5[/defect/] & Q6[/oos/] & Q7[/gases/] & Q8[/ipc-audit/] & Q9[/equipment-defect/]
  P --> P1[/privacy/] & P2[/gdpr admins/]
```

### Signed-in screens (managers and admins, two-factor required)

**Section switches (since 30 Nov 2026):** admins see every section. Managers only see the sections an admin has switched on for them (stored in `users.menu_access`; keys `safety`, `meetings`, `medication`, `datix`, `fleet`, `resources`, `policies`, `compliance`, `recruitment`, `rota`, `ipc`, `equipment`). Dashboard and Settings are always available. New managers start with none. Enforced on the server for every `/api/...` request (`sectionsForRequest` in `index.tsx`), with these shared reads: current staff list (open to all managers, for name pickers), incident list (Safety or Datix), vehicle list (Fleet, Medication, Rota or IPC), crew list (Resources or Rota). "Who sees it" below means admins, plus managers with that section switched on.

| Sidebar section | Screen | Address | Who sees it | Main data |
|---|---|---|---|---|
| — | Dashboard | `/dashboard` (home) | Managers, admins | Summary of all modules; Fleet panel (cards + needs attention) for those with Fleet |
| INCIDENT REPORTING (was Safety & Compliance) | Incident Reports | `/incidents` | Managers, admins (merge: Safety managers; undo merge: admins) | incidents, incident_attachments, incident_audit_log, incident_deadline_alerts, incident_merges |
| | Corrective Actions | `/actions` | Managers, admins | corrective_actions |
| | Safety Alerts | `/safety-alerts` | Managers, admins | safety_alerts, safety_alert_acks |
| | Case Notes (moved here 8 Dec 2026) | `/case-notes` | Managers, admins (section `safety`) | case_notes, case_note_entries |
| MANAGERS' MEETINGS | Daily Meeting | `/meetings/daily` (+ `/meetings/daily/:id`) | Managers, admins | meetings, meeting_actions |
| | Weekly Meeting | `/meetings/weekly` (+ `/meetings/weekly/:id`) | Managers, admins | meetings, meeting_actions |
| MEDICATION | Medication Dashboard | `/medication-dashboard` | Managers, admins | all medication tables |
| | Drug Bag Sign In / Sign Out | `/medication` | Managers, admins | drug_bags, drug_bag_movements, drug_bag_events |
| | Medication Store | `/medication-store` (Import from spreadsheet: admins only) | Managers, admins | med_items, med_batches, med_movements |
| | Controlled Medication | `/controlled-drugs` (+ `/controlled-drugs/:id` register) | Managers, admins | cd_drugs, cd_entries (no edit or delete) |
| DATIX | Datix Dashboard | `/datix-dashboard` | Managers, admins (documents only for Datix-access staff, max 4) | datix_documents, datix_trusts, datix_events |
| | Datix Documents | `/datix` | Same as above | Same, files in bucket `datix/` |
| ROTA | Frontline Rota | `/rota/frontline` | Managers, admins (section `rota`) | rota_shifts, rota_shift_crew (+ crew_members, users.grade, vehicles). Week view: a column per day, call sign and registration on each shift card (vehicle type on hover); shift types Core, Short and Ad-hoc; usual-time buttons; areas Luton / Stevenage / St Albans; grades needed per empty crew place; a vehicle that is off road / in maintenance in Fleet, out of service at those times, or already on an overlapping shift/event is locked (🔒) and needs a reason + comment to allocate; shifts on a vehicle later marked off road show a red label |
| | Events Rota | `/rota/events` | Same | rota_events, rota_event_resources, rota_event_places |
| INFECTION PREVENTION & CONTROL (IPC) | IPC Dashboard | `/ipc` | Managers, admins (section `ipc`) | ipc_audit_types, ipc_audits, ipc_actions, gas_cylinders |
| | IPC Audits (tabs: Audits, Actions, Questions, QR code) | `/ipc/audits` | Same (questions, score bands and deleting audits: admins only) | ipc_audit_types, ipc_audits, ipc_actions |
| | Medical Gases (tabs: Cylinders, Sign out / sign in log) | `/ipc/gases` | Same | gas_cylinders, gas_movements |
| FLEET | Fleet Management | `/fleet` | Managers, admins | vehicles, vdi_checks, vehicle_defects, vehicle_oos |
| EQUIPMENT | Equipment Defects | `/equipment` | Managers, admins (section `equipment`; delete: admins only) | equipment_defects (refs ED-xxxx); photos in bucket `equipment-defects/` |
| STAFF (was Resources; switch key still `resources`) | Staff (tabs: Staff = managers, admins and crew in one list with filters for skill grade, Managers/Admins/Crew and Frontline/Events rota; Removed staff; Removed crew) | `/staff` | Managers, admins (only admins add manager/admin accounts and manage admin accounts); Crew tabs also with Rota | users, crew_members |
| COMPLIANCE CENTRE | Compliance Centre | `/compliance` (tabs: Matrix, Needs attention, Documents and training list (admins)) | Managers, admins; DBS details/files only for HR access (max 4). People = active Dynamo users **and** active crew-list members | compliance_types, compliance_records, compliance_exemptions, compliance_events (each row belongs to `user_id` or `crew_id`); files in bucket `compliance/` |
| RECRUITMENT CENTRE | Recruitment Centre | `/recruitment` (tabs: Applicants, Vacancies, Application form) | Managers, admins; CVs and DBS checks only for HR access | vacancies, candidates, candidate_checks, candidate_events; files in bucket `recruitment/` |
| POLICY CENTRE | Policy Centre | `/policies` | Managers, admins (approve / reject / archive / review date: admins only, never their own upload) | policies, policy_versions, policy_events, incident_policies; files in bucket `policies/` |
| ACCOUNT | Settings | `/settings` | Everyone signed in | app_settings, own two-factor and recovery codes |
| ADMIN | System Health | `/system` | Admins only | live checks (app, database size, file store, backups, security, sign-in, jobs, settings) |
| | Backups | `/backups` | Admins only | backup_jobs, snapshots in bucket `backups/` |
| | Audit Log | `/audit` | Admins only (Datix entries only for admins with Datix access) | audit_log (append-only, 6-year retention) |

Any unknown address sends you to the Dashboard.

### Crew QR pages (no login)

| Page | Address | What it does | Print QR codes at |
|---|---|---|---|
| Incident report | `/report` | Report an incident or near miss (anonymous allowed for near misses). Location dropdown: LUTON BASE, STEVENAGE. Up to 6 photos. | `/report/qr` |
| Daily vehicle check | `/vdi` (`?reg=AB12CDE` pre-selects) | Vehicle daily inspection and defects | `/fleet/qr` |
| Vehicle defect on shift | `/defect` (one code for all vehicles; crew pick the registration) | Fault found while out on shift: category, description, safe to continue?, mileage, location, up to 4 photos (bucket `fleet-defects/`) | `/fleet/qr/defect` (A4 poster or 9 stickers, no sign-in) |
| Out of service (OOS) | `/oos` (one code for all vehicles; `&defect=<id>` links a defect) | Start/finish times, reason, crew names; same code again to go back in service | `/fleet/qr/oos` (A4 poster or 9 stickers, no sign-in) |
| Vehicle QR sheet | `/fleet/qr/sheet` (`?vehicle=<id>` picks one) | One A4 page per vehicle with all four crew codes: that vehicle's daily check, vehicle defect, out of service, incident report. Needs a manager sign-in (reads `/api/fleet/qr`, which now also returns the shared codes) | Fleet Management → Crew QR forms → Print vehicle sheets |
| Equipment defect | `/equipment-defect` (`?reg=` pre-selects a vehicle) | Faulty equipment: name, where (vehicle / Luton Base / Stevenage / other), equipment type, serial or asset number, description, safe to use?, taken out of use?, up to 4 photos. URGENT email when not safe. Rate-limited like the vehicle forms | `/equipment/qr` (A4 poster or 9 stickers, no sign-in) |
| Drug bag | `/drug-bag` | Sign a drug bag out or in | `/medication/qr` |
| IPC audit | `/ipc-audit` (`?audit=<type id>&station=<station>` or `&vehicle=<reg>` pre-selects) | Fill in any active IPC audit without signing in: name, station / vehicle / what was audited, Yes/No/N/A answers with a note for each No, notes. Scored like manager audits; saved with `source='QR'`. Dates within the last 14 days; Luton Base / Stevenage only; 30 per hour per connection. Setup shows questions, stations and vehicle numbers only | `/ipc/qr` (one generic code since 8 Dec 2026: A4 poster or 9 stickers, no sign-in; the form's drop-downs choose the audit and station/vehicle) |
| Medical gases | `/gases` | Sign an oxygen / Entonox cylinder out (cylinder, name, vehicle) or in (how full). Cylinder list shows no names; expired cylinders can't be signed out; 40 per hour per connection | `/ipc/gases/qr` (A4 poster or 9 stickers, no sign-in) |
| Incident QR print page | `/report/qr` (image `/report/qr.svg`) | Printable incident-report QR: A4 poster or 9 stickers. Holds only the public form address, no sign-in needed. | Incident Reporting → Show QR code → Print QR code |
| Job application form | `/apply` (`?job=<id>` pre-selects a vacancy; QR image `/apply/qr.svg`) | Candidates apply for open public vacancies or generally; optional CV; privacy consent; spam trap; 10 per hour per connection | Recruitment Centre → Application form tab |
| Set password | `/set-password?token=…` | Staff set their own password from a one-time invite (72 h) or reset (24 h) link | — |

### Other pages

| Page | Address | Who |
|---|---|---|
| Sign in (Sign in with Microsoft, or password + two-factor) | `/login` | Managers, admins |
| Privacy notice | `/privacy` | Everyone, linked from every page |
| Data protection tools | `/gdpr` (tabs: Person request, Retention, Backups, Log) | Admins only (Datix documents only for admins with Datix access) |
| User guide (v8.0; hovering the **?** button at the top of every signed-in page and on `/gdpr` shows that page's section in a pop-up) | `/guide` | Everyone, linked from Settings |
| Health check | `/api/health` | Railway |

---

## 3. Behind the scenes (server address groups)

Each screen talks to the server through these groups. Listed so we can spot leftovers.

| Group | Used by |
|---|---|
| `/api/auth/*`, `/api/me/*` | Sign in, two-factor, recovery codes |
| `/api/auth/config`, `/api/auth/microsoft/start`, `/callback`, `/exchange` | Sign in with Microsoft (Entra ID, MES tenant only; redirect `https://dynamo-app-production.up.railway.app/api/auth/microsoft/callback`) |
| `/api/incidents*`, `/api/actions`, `/api/safety-alerts` | Safety & Compliance (`/api/incidents/changes`: background change marker polled every 20 s by the open incident list; not audited) |
| `/api/meetings` | Managers' Meetings |
| `/api/compliance/*` | Compliance Centre |
| `/api/recruitment/*` | Recruitment Centre |
| `/api/policies*`, `/api/policy-versions/*` | Policy Centre (`/api/policies/incident-links` also needs Safety & Compliance) |
| `/api/medication/*`, `/api/med-store/*`, `/api/cd/*` | Medication |
| `/api/datix/*` | Datix |
| `/api/fleet/*` | Fleet |
| `/api/equipment/*` (summary, types, defects, photos), `/api/public/equipment/*` (setup, defect) | Equipment defects |
| `/api/rota/*` (shifts, copy-week, events, resources, people, availability, vehicle-availability, summary) | Rota |
| `/api/crew*` (incl. `POST /api/crew/import`, `?preview=1`) | Crew list (Staff → Crew; Resources or Rota) |
| `/api/ipc/*` (summary, types, settings, audits, actions, gases, gas-movements, qr) | Infection Prevention and Control |
| `/api/staff*` | Staff (switch `resources`) |
| `/api/case-notes` | Incident Reporting (switch `safety`, since 8 Dec 2026) |
| `/api/settings` | Settings |
| `/api/staff/:id/link`, `/api/staff/reset-password` | Make one-time invite / reset links (Staff page, Settings) |
| `/api/account-link` | Public: check and use a one-time link (set-password page) |
| `/api/audit`, `/api/audit/export` | Audit Log screen and CSV (admins only) |
| `/api/system/health` | System Health dashboard (admins only) |
| `/api/system/signins`, `/api/system/security/clear`, `/api/system/signins/:id/lock-password` | Sign-in monitor on System Health: failed sign-ins per person, clear-down, lock a compromised password (admins only) |
| `/api/email/status`, `/settings`, `/test`, `/digest-now` | Settings → Emails from Dynamo (status for managers; changes admins only) |
| `/api/staff/invite-all` | Staff page: email invites to everyone not set up (admins only) |
| `/api/backups`, `/run`, `/test`, `/restore`, `/settings`, `/purge`, `/download`, `/upload` | Backups page (admins only) |
| `/api/public/incidents`, `/api/public/vdi*`, `/api/public/drug-bags*`, `/api/public/gases*`, `/api/public/ipc*`, `/api/public/vacancies`, `/api/public/apply` | Crew QR pages and the job application form (no login) |
| `/api/gdpr/*` | Data protection tools (export, anonymise, retention, log, search, storage) |
| `/api/cron/sweep`, `/api/digest/run` | Deadline sweep, weekly digest (need `DIGEST_SECRET`) |
| `/api/assets*` | **Leftover code.** Company Assets was removed on 6 Nov; this code is still in `index.tsx` but not connected. Safe to delete in a future tidy-up. |

## 4. Where data is stored

| Store | Location | Contents |
|---|---|---|
| Postgres (Railway) | Amsterdam | All tables listed in SEED.md section 8, including unused `assets` and `asset_issues` |
| Bucket dynamo-documents-eu | Amsterdam | `datix/`, `policies/` (policy documents, every version kept), `compliance/` (staff document and certificate copies), `equipment-defects/` (equipment defect photos), `recruitment/` (CVs and pre-employment check copies; deleted with the applicant), `incidents/` (emptied 30 Nov before go-live), `backups/` (database snapshots; latest 30 Nov 14:02, taken just before the test data was cleared) |
| Old US stores | — | **None left.** US bucket deleted 30 Nov; old US app, US database (Postgres-QGT-) and its volume, and both Dynamo-Rota volumes deleted 30 Nov 17:53 UTC. |

## 5. Access register (who can get into what)

**Never write passwords, keys or codes here.** Record only the system, who has access, what level, where the login is kept and whether two-factor is on. Review every 3 months and whenever someone joins, leaves or changes role. Darren to fill in the blanks.

| System | What it controls | Who has access | Level | Login kept in | Two-factor on? | Last reviewed |
|---|---|---|---|---|---|---|
| Railway account (workspace "My Projects") | Live app, database, file store, all app secret keys | Darren | Owner | ? | ? | |
| GitHub account darrenteale-ai | Dynamo code (public repo); pushing to `dynamo-app` changes the live app | Darren | Owner | ? | ? | |
| Railway ↔ GitHub link | Lets Railway read the code and redeploy | Railway GitHub app | Read code | GitHub → Settings → Applications | n/a | |
| claude.ai account (Claude) | Claude's access to Railway and GitHub via connectors | Darren | Owner | ? | ? | |
| Microsoft 365 tenant (Medical Event Solutions) | Email, staff accounts, Dynamo sign-in (Entra app "Dynamo", group "Dynamo Users") | Total Group (Global Admin, billing) | Global Admin | Total Group | ? | |
| Entra app "Dynamo" client secret | Lets Dynamo complete Microsoft sign-ins | Railway (sealed) + MyGlue backup | n/a | MyGlue | n/a | Expires ~Nov 2028 |
| Microsoft 365 tenant (MES) | | Darren / directors | ? | ? | ? | |
| Dynamo admin accounts | Everything in Dynamo, admin accounts, GDPR tools | See Staff page in Dynamo | Admin | Each person (own password + authenticator) | Yes, enforced | |
| Dynamo Datix access (max 4) | Datix documents | Two directors, Darren, Clinical Team Manager | Datix | n/a (permission on account) | Yes, enforced | |
| Dynamo HR access (max 4) | DBS details and copies, applicants' CVs | Darren (first holder); granted by an admin with HR access | HR | n/a (permission on account) | Yes, enforced | |
| Domain / DNS (if a custom domain is added) | Web address | | | | | |
| Dynamo mailbox in Microsoft 365 (`MAIL_FROM`, to be created by Total Group) | Emails sent by Dynamo; the Entra app "Dynamo" may send from this mailbox only | Total Group (mailbox admin); Dynamo app (send only) | Application Mail.Send, scoped to that mailbox | Total Group | n/a (shared mailbox, no sign-in) | |

### App secret keys (stored only in Railway, on dynamo-app)

| Key name | What it unlocks | If it leaks | Notes |
|---|---|---|---|
| `DATABASE_URL` | The whole database | Full data breach | Set by Railway from the Postgres service |
| `JWT_SECRET` | Signing people in | Someone could pretend to be any user | Changing it signs everyone out (safe) |
| `MFA_ENCRYPTION_KEY` | Everyone's two-factor setup | Weakens two-factor | **Never change or delete** |
| `BUCKET_ACCESS_KEY_ID`, `BUCKET_SECRET_ACCESS_KEY` | Photos and Datix files | Files breach | Can be reset in Railway bucket settings |
| `SEED_ADMIN_PASSWORD`, `RESET_ADMIN_HASH` | Old admin login | Unnecessary risk | **Delete** (leftovers) |

Recommended: mark the live keys as *sealed* in Railway (nobody can read them back once set), keep human logins in a business password manager with EU data storage and emergency access for a second director, and turn on two-factor for every account above.

## 6. Removed on purpose (don't rebuild unless Darren asks)

Rota, Newsroom, Documents, Events, Onboarding, Company Assets (6 Nov 2026; data kept). (The old rota Policy Centre was removed; a new Policy Centre was built on 1 Dec 2026 at Darren's request.)

---

## Change log

| Date | Change | By |
|---|---|---|
| 30 Nov 2026 | Site map created from Railway inventory and code at `4a7581c`. | Claude for Darren |
| 30 Nov 2026 | Access register added (section 5). | Claude for Darren |
| 30 Nov 2026 | Railway plan (Hobby, no backups) and volume usage noted; API and backup doc added. | Claude for Darren |
| 30 Nov 2026 | Show/Hide button on password boxes (sign-in, Staff add/edit, Settings). Guide v1.6. | Claude for Darren |
| 30 Nov 2026 | Concertina sidebar: Dashboard pinned at top, each section folds open/shut, remembered per browser, current section opens automatically. Guide v1.7. | Claude for Darren |
| 30 Nov 2026 | US bucket `dynamo-documents` deleted after copy check (21/21 files in EU, 0 missing); `LEGACY_BUCKET_*` (5) removed; database snapshot taken first. | Claude for Darren |
| 30 Nov 2026 | **Test data cleared before go-live** (14:02 UTC): 13 incidents (+147 history entries, 3 attachments, 9 photo files), 2 vehicles (+3 checks, 7 defects), 2 drug bags, medication store (1 item), 1 meeting, 2 case notes. Kept: staff, settings, Datix, CD register, data protection log. Snapshot `backups/db-snapshot-2026-11-30T14-02-32-945Z.json` taken first; logged as TEST_DATA_CLEARED. One-off code removed again. | Claude for Darren |
| 30 Nov 2026 | Section switches for managers (per sidebar section, off by default, admin-only to change, logged as MENU_ACCESS_CHANGED, enforced on the server). New column `users.menu_access`. Guide v1.8. | Claude for Darren |
| 30 Nov 2026 | Backups tab on `/gdpr`: take backup now, list backups (`GET /api/gdpr/storage/backups`), restore test (`POST /api/gdpr/storage/restore-test`, loads latest snapshot into a temporary schema, compares counts, drops it; logged as RESTORE_TEST). Guide v1.9. | Claude for Darren |
| 30 Nov 2026 | Invite and password reset links: new staff added without a password get a one-time invite link (72 h); Staff page Invite link / Reset link buttons; Settings password reset now makes reset links (24 h) instead of temporary passwords. New page `/set-password`, new table `account_links` (token hashes only). Logged as INVITE_LINK_CREATED, RESET_LINK_CREATED, INVITE_ACCEPTED, PASSWORD_RESET_BY_LINK. Guide v2.0. | Claude for Darren |
| 30 Nov 2026 | **Audit log**: every sign-in (and failure), view, open, change, delete, export and refused request recorded in new append-only table `audit_log` (database trigger blocks edits/deletes; automatic deletion after 6 years only). Admin-only Audit Log page `/audit` with filters and CSV; Datix entries only for admins with Datix access; included in subject access exports; privacy notice updated. Guide v2.1. | Claude for Darren |
| 30 Nov 2026 | **Sign in with Microsoft** live: Entra ID (tenant Medical Event Solutions) set up by Total Group/Claude; Railway variables `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`; code flow with PKCE, ID token signature/issuer/audience/nonce checked, MFA required (Conditional Access; `amr` checked when present), staff matched by Microsoft account ID (`users.ms_oid`, linked by email on first sign-in). Password + authenticator sign-in kept as backup. Guide v2.2. | Claude for Darren |
| 30 Nov 2026 | **Backups and System Health**: new ADMIN sidebar section (System Health `/system`, Backups `/backups`, Audit Log moved here). Automatic daily database backup (first run 1 minute after start-up, then daily), retention 30 days (newest 3 always kept), backup task log (`backup_jobs`), take/test/restore/download/upload, traffic lights. Restore is all-or-nothing with a safety backup first and never deletes CD register entries, the audit log or the data protection log. Snapshots now also include `audit_log` and `incident_deadline_alerts`. Guide v2.3. | Claude for Darren |
| 30 Nov 2026 | Backups page: spinner and "please wait" bar while a backup, test, upload, restore, settings save or clean-up is running. Guide v2.4. | Claude for Darren |
| 30 Nov 2026 | System Health: Alert emails card removed. Guide v2.5. Note for custom domain: all links, QR codes and the Microsoft return address follow the address in use (or `PUBLIC_URL`); see SEED to-do. | Claude for Darren |
| 30 Nov 2026 | **Emails from Dynamo via Microsoft 365** (Graph, mailbox `MAIL_FROM`, same Entra app): invites and resets emailed automatically, Email invite / Email reset buttons, Email invites to everyone not set up, weekly summary every Monday 07:00 (switchable; `app_settings.digest_auto`, `digest_last_sent_at`), test email, Settings → Emails from Dynamo with recent-email log. Every email logged (EMAIL_SENT/EMAIL_FAILED) in `audit_log` and in subject access exports. Privacy notice updated. Guide v2.6. | Claude for Darren |
| 30 Nov 2026 | **All US resources deleted** (17:53 UTC) after checks: live `dynamo-app` connects only to `postgres.railway.internal` (Amsterdam `Postgres`) and the EU bucket (network-flow and DNS logs); no code/screen references; old US app and DB had no traffic. Deleted: `Dynamo-v4` service (sfo, deployed from `main`), `Postgres-QGT-` service and volume `postgres-volume-6jb1` (5 GB), `Dynamo-Rota` volumes `dynamo-rota-volume` and `postgres-volume`. Live app confirmed healthy afterwards. Nothing deploys from `main` any more. | Claude for Darren |
| 30 Nov 2026 | Custom domain `dynamo.medicalemergencysolutions.co.uk` added in Railway (waiting for GoDaddy DNS). Next: Entra redirect address for the new domain, then `PUBLIC_URL` and a redirect from the old address. | Claude for Darren |
| 30 Nov 2026 | **Go-live security review.** Image library `sharp` updated 0.34.5 → 0.35.6 (3 high-severity known flaws; it processes photos from the public report form for PDFs). Removed start-up switches `SNAPSHOT_ON_BOOT` / `PURGE_SNAPSHOTS` (the latter would delete every backup) and the old frontend-from-variables fallback, so `DYNAMO_HTML_B64_*`, `FRONTEND_B64_*`, `FRONTEND_SHA256`, `SNAPSHOT_ON_BOOT`, `PURGE_SNAPSHOTS` are no longer read. No secrets found in git history, project docs, logs or pages. | Claude for Darren |
| 1 Dec 2026 | Fleet Management → Vehicles: new **Mileage** column (latest mileage from daily checks, with date). Guide v2.7. No new personal data. | Claude for Darren |
| 1 Dec 2026 | Printable incident-report QR (`/report/qr`: A4 poster or 9 stickers, Print button in the Show QR code window). QR now drawn by Dynamo itself (`/report/qr.svg`); outside service api.qrserver.com no longer used. QR sheets keep their colours when printed. Guide v2.8. | Claude for Darren |
| 1 Dec 2026 | Medication Store: **Import from spreadsheet** (admins only, `POST /api/med-store/import`, preview with `?preview=1`; .xlsx read with the `fflate` unzip library, values only, size-capped; controlled drugs and existing items skipped; staff names in the drug sheets are never read). Batches can now have no expiry (**Expiry to confirm**, `med_batches.expiry_date` nullable): counted as usable, issued after dated stock, KPI card and amber label. **Confirm expiry** (`POST /api/med-store/batches/:id/confirm-expiry`) splits it into real batches; movement type `EXPIRY_CONFIRMED`. Audit action `MED_STORE_IMPORT`. Live_Drugs_Store.xlsx tested: 45 medicines, 1,515 units, 3 CDs left out. Guide v2.9. No new personal data. | Claude for Darren |
| 1 Dec 2026 | **? help button** in the top bar of every signed-in page (and on `/gdpr`): opens `/guide#<section>` for the current page in one reusable tab (`HELP_TOPICS` in `frontend.html`; keep in step with guide section ids). Guide highlights the section it opens at. **Fixed:** `/guide` had been returning an error since the 30 Nov security change (the guide-loading lines were removed by mistake); restored. Guide v3.0. | Claude for Darren |
| 1 Dec 2026 | Audit Log: 50 entries per page with a page selector (First / Previous / numbers / Next / Last) instead of "Load more". Uses the existing `limit`/`offset` on `/api/audit`. Guide v3.1. Privacy contact email and address set in Railway (`PRIVACY_CONTACT_EMAIL`, `PRIVACY_CONTACT_ADDRESS`, `PRIVACY_LAST_UPDATED`); retention periods entered by Darren on `/gdpr`. | Claude for Darren |
| 1 Dec 2026 | **50 lines per page on every long list** (21 lists: incidents, actions, safety alerts, case notes, meetings, drug bags in/out and movements, medication stock and movements, CD register entries, Datix documents, trusts and history, staff and removed staff, vehicles, checks, defects, backups and backup tasks), using shared `Paged` + `Pager` components in `frontend.html` (pages on screen; lists still load in full). Audit Log pages on the server. New lists should use `<Paged>`. Guide v3.2. | Claude for Darren |
| 1 Dec 2026 | **? help is now a hover pop-up** (no new tab): `HelpButton` fetches `/guide` once, cuts out the section for the current page (heading to the next heading of the same level), strips scripts/handlers and turns in-guide links into text, and shows it in a scrollable pop-up (hover, focus or tap; Esc/click outside closes). Same on `/gdpr` (plain script). "Full user guide" link kept in the pop-up footer. Guide v3.3. | Claude for Darren |
| 1 Dec 2026 | Incident list **updates itself**: polls new `GET /api/incidents/changes` (incident count + newest incident id + newest incident history id; no personal data; skipped by the audit log) every 20 s while the tab is visible and on returning to the tab, and reloads the list only when the marker changes. Guide v3.4. | Claude for Darren |
| 1 Dec 2026 | Guide review (v3.5): "New in December 2026" box; Dynamo's address in Signing in; forgotten-password FAQ now says reset link (no temporary passwords); how to reach `/gdpr`; what each amber System Health card means; Teams meetings tip. | Claude for Darren |
| 1 Dec 2026 | **Policy Centre** (new sidebar section and section switch `policies`; managers only for now, staff later). Policies with versioned PDF/Word documents (bucket `policies/`), admin approval before publishing (uploader can't approve own version), review dates (default 12 months; overdue/due-soon on the page, Dashboard, System Health card and weekly summary; "Reviewed — no changes"), links to incidents ("Related policies" on the incident page), archive/restore, full history. New tables `policies`, `policy_versions`, `policy_events`, `incident_policies` (added to backups and restore), in subject access exports, policy history anonymised with the person. **Also fixed:** a start-up clean-up left from the old rota app dropped any table called `policies` on every start; removed (it would have wiped the Policy Centre on each deploy). Privacy notice updated. Guide v3.6. | Claude for Darren |
| 1 Dec 2026 | **Compliance Centre** (section `compliance`): documents (DBS, registration, driving licence, right to work, photo ID) and mandatory training per Dynamo user, with validity periods, expiry, due-soon/expired/missing, verify (not own), not-applicable with reason, earlier records, admin-editable list; System Health card, Dashboard panel, weekly summary. **Recruitment Centre** (section `recruitment`): vacancies, applicants with stages, notes/history, 8 pre-employment checks (can't hire until all Done/Not needed), handover of checks to Compliance for people with a Dynamo account; public **/apply** form with QR. **HR access** (`users.hr_access`, max 4, granted by an admin with HR access; logged): DBS details/files and CVs. New tables `compliance_*`, `vacancies`, `candidates`, `candidate_checks`, `candidate_events` (backups/restore, exports, anonymise: applicants by email deleted, staff compliance records deleted with the account). New retention setting "Unsuccessful job applicants" (`retention_applicant_months`). **Also fixed:** the start-up clean-up dropped a table named `compliance_records` on every start (removed); pop-up windows no longer squash tables to zero height in tall windows. Privacy notice updated. Guide v3.7. | Claude for Darren |
| 1 Dec 2026 | **Security card and sign-in monitor.** Failed sign-ins are now grouped per person (wrong passwords for a real account are recorded against it). Amber only when one person has >3 wrong passwords or anyone had right-password-wrong-two-factor-code; red at 3+ wrong codes for one person or >50 failures. Counted since the last **Clear failed sign-ins** (`app_settings.security_cleared_at/by`, logged SECURITY_CLEARED; audit log unchanged), max 7 days. Monitor table (period 24 h / 7 / 30 / 90 days) with **Lock password** (random password, sessions ended, reset link; logged PASSWORD_LOCKED). Guide v3.8. | Claude for Darren |
| 2 Dec 2026 | **Vehicle defect and Out of Service QR forms.** `/defect` (public, `POST /api/public/vdi/defect`, multipart, photos checked by file signature, max 4, rate-limited with the VDI form) adds `vehicle_defects` rows with `source='SHIFT'`, `unsafe`, `reported_call_sign`, `mileage`, `location`, `photos` (new columns; defect `source` also VDI/MANAGER). URGENT email when not safe. `/oos` (`POST /api/public/vdi/oos`, action start/end) writes new table `vehicle_oos` (one open period per vehicle; no future times; finish after start; max 72 h; start within 14 days). Managers: Fleet → **Out of service** tab (`GET/POST /api/fleet/oos`, `PUT /api/fleet/oos/:id`, `DELETE` admins only), filters, totals by vehicle/reason, CSV; defect photos via `GET /api/fleet/defects/:id/photos/:n`; KPI card; QR print pages `/fleet/qr/defect` and `/fleet/qr/oos` (`/api/fleet/qr?kind=`); OOS in meeting snapshots. `vehicle_oos` in backups/restore. GDPR: export `vehicleOutOfService`, anonymise, retention removes crew names under the vehicle checks period, privacy notice. Guide v3.9. | Claude for Darren |
| 2 Dec 2026 | Vehicle defect and Out of Service now have **one QR code each for all vehicles** (Darren's request): `/fleet/qr/defect` and `/fleet/qr/oos` print a single code as an A4 poster or 9 stickers (shared single-code page with the incident QR, `renderReportQrPage`); crews choose the registration from the form's dropdown. Per-vehicle defect/OOS sheets and `/api/fleet/qr?kind=` removed. Guide v4.0. No new personal data. | Claude for Darren |
| 2 Dec 2026 | **Vehicle QR sheet** `/fleet/qr/sheet`: one A4 page per vehicle (registration and call sign at the top) with four codes: daily check for that vehicle, vehicle defect, out of service, incident report. Pick one vehicle or all (one page each). `/api/fleet/qr` also returns `shared` (defect/oos/report codes). Button in Fleet → Crew QR forms. Guide v4.1. No new personal data. | Claude for Darren |
| 2 Dec 2026 | **Mileage on Add / Edit vehicle.** New columns `vehicles.mileage`, `mileage_at`, `mileage_by` (manager name). Vehicles list shows the newer of the manager's entry and the latest daily-check mileage (`lastMileageSource` MANAGER/CHECK; "(entered)" label). Unchanged box on edit isn't sent, so a newer check isn't overwritten. Guide v4.2. No new personal data beyond the manager's name. | Claude for Darren |
| 2 Dec 2026 | **Rota.** New section switch `rota` (sidebar ROTA: Frontline Rota `/rota/frontline`, Events Rota `/rota/events`). Crew list (no sign-in) on Staff → Crew / Removed crew (`/api/crew`, table `crew_members`); managers can be rostered via `users.grade`. Frontline: week grid by call sign (vehicles list), shifts with 2 crew places, type/status/area, repeat, copy last week (as Draft), print, CSV (`rota_shifts`, `rota_shift_crew`, refs FL-xxxx). Events (option A): events with any number of vehicles/teams, each with times and any number of crew places with grade needed (`rota_events`, `rota_event_resources`, `rota_event_places`, refs EV-xxxx). Server refuses double booking across both rotas and a vehicle on two jobs at once. New table names avoid the old start-up DROP list. All new tables in backups/restore. GDPR: export (`crewRecords`, `rotaShifts`, `rotaEventPlaces`), anonymise (crew details removed, history kept), retention (removed crew anonymised after the leavers period), privacy notice. Previewed on branch `rota-preview` first. Guide v4.3. | Claude for Darren |
| 3 Dec 2026 | **Merging duplicate incidents.** On an incident: *Merge a duplicate into this incident* (`POST /api/incidents/:keepId/merge {sourceId}`; managers with Safety & Compliance). The duplicate's attachments, corrective actions, safety alerts, Datix documents, CD register links and policy links move to the kept incident; kept incident takes the higher severity and any RIDDOR/CQC/harm flag; duplicate is closed, read-only, `incidents.merged_into_id`/`merged_at` set. Everything moved is recorded in new table `incident_merges` (in backups/restore) so an admin can undo (`POST /api/incidents/:id/unmerge`). Joined reference (`displayRef`, e.g. `0009 + 0010`) in list, dashboard and incident header; merged reports shown inside the kept incident (opening it logs a VIEWED entry on each duplicate); duplicates hidden from the list unless *Show merged duplicates* is ticked and not counted twice on the dashboard. Previewed on branch `merge-preview`. Guide v4.4. No new personal data. | Claude for Darren |
| 3 Dec 2026 | **Southall removed** (no longer an MES station): incident QR form Location dropdown is now LUTON BASE / STEVENAGE; rota area suggestions Luton / Stevenage; guide updated. Existing records that say Southall are kept unchanged. Guide v4.5. | Claude for Darren |
| 3 Dec 2026 | **Infection Prevention and Control (IPC).** New section switch `ipc` (sidebar: IPC Dashboard `/ipc`, IPC Audits `/ipc/audits`, Medical Gases `/ipc/gases`). Audits filled in by managers only (Darren's choice): 13 starter audit types with standard questions (`ipc_audit_types`, seeded by key, admins edit questions/frequency/active; existing audits keep their own copy of the questions). Answers Yes/No/N/A; score = Yes ÷ (Yes + No); green ≥95, amber ≥85 (`app_settings.ipc_green/ipc_amber`, admins). Refs IPC-xxxx (`ipc_audits`), actions with owner/due (`ipc_actions`). Dashboard due status per station (Luton Base, Stevenage) or per vehicle from each type's frequency. Medical gases register (`gas_cylinders`) and movements (`gas_movements`) with public QR form `/gases` (`/api/public/gases/setup`, `/sign-out`, `/sign-in`) and print page `/ipc/gases/qr`. All new tables in backups/restore. GDPR: export (`ipcAudits`, `ipcActionsOwned`, `medicalGasMovements`), anonymise (auditor and gas names), retention (gas names removed after the medication records period), privacy notice. Previewed on branch `ipc-preview`. Guide v4.6. | Claude for Darren |
| 3 Dec 2026 | **IPC audits by QR code (no login)** — Darren's choice, changing the earlier managers-only rule. Public form `/ipc-audit` (`GET /api/public/ipc/setup`, `POST /api/public/ipc/audits`; name required; same scoring; 14-day date window; 30/hour/IP), new column `ipc_audits.source` (DYNAMO / QR; blue QR label and CSV column). QR codes from `GET /api/ipc/qr` (general + per audit and station / per vehicle) printed at `/ipc/qr`; *Print audit QR codes* buttons on IPC Dashboard and IPC Audits. Privacy notice line updated. Previewed on branch `ipc-qr-preview`. Guide v4.7. | Claude for Darren |
| 3 Dec 2026 | **IPC QR codes on screen**: new *QR codes* tab on IPC Audits (every audit code shown and scannable, filter, Open the form, Print stickers); IPC Dashboard button *Audit QR codes* opens it; Medical Gases *Show QR code* window (code on screen + print). `/api/ipc/qr` also returns `gasesUrl`/`gasesSvg`. Guide v4.8. No new personal data. | Claude for Darren |
| 3 Dec 2026 | **New incident email**: "New incident reported — ref" to admins and managers with the Safety section (`getIncidentAlertEmails`) for every new report (QR or in Dynamo; not to the person who entered it; skipped when an URGENT or HIGH/CRITICAL alert goes instead). Category, location, time, how reported and a link only; never the description. Switch `app_settings.new_incident_emails` (default on) in Settings → Emails from Dynamo (admins; logged in `gdpr_log`). Emails only send once `MAIL_FROM` and a valid `MS_CLIENT_SECRET` are set (3 Dec: test email refused by Microsoft, invalid_client — Darren replacing the secret). Guide v4.9. | Claude for Darren |
| 5 Dec 2026 | **Frontline Rota view.** Week grid changed from a row per call sign to one column per day, shifts in start-time order; the call sign (and registration) now shows at the top of each shift card ("No call sign" if none). Clicking the space under a day adds a shift for that date. Screen-only change, no data or permission changes. Previewed on branch `rota-view-preview`. Guide v5.0. | Claude for Darren |
| 5 Dec 2026 | **Frontline Rota shift types: Core and Ad-hoc only** (Darren's request; RRV, Relief, Training and Standby removed). `ROTA_SHIFT_TYPES = ["CORE", "AD_HOC"]` on the server (anything else saved as Core on create; ignored on update); start-up converts existing shifts of any other type to Core. Ad-hoc shown in orange on cards, filter, key and CSV. Fleet vehicle type RRV unchanged. Previewed on branch `rota-types-preview`. Guide v5.1. No new personal data. | Claude for Darren |
| 5 Dec 2026 | **Frontline Rota matched to MES's current rota** (Darren's screenshot): shift type **Short** added (`ROTA_SHIFT_TYPES` CORE/SHORT/AD_HOC); usual-time buttons 10:00–22:00, 10:00–20:00, 10:30–22:30, 19:00–05:00, 19:30–05:30; Area is a dropdown (Luton, Stevenage, Mid Hertfordshire; older values kept); **grades that can fill each crew place** in new columns `rota_shifts.place1_grades` / `place2_grades` (comma-separated, `placeGrades` in the API; shown in red on the card while unfilled; copied by Copy last week); grades NQP2 and AAP added to `ROTA_GRADES`; Fleet vehicle type suggestions DSA 2 / DSA 3, shown on shift cards and in the CSV. New columns covered by backups/restore automatically. No new personal data. Previewed on branch `rota-match-preview`. Guide v5.2. | Claude for Darren |
| 5 Dec 2026 | **Grades AAP and FAR removed** (`ROTA_GRADES` PARA/NQP1/NQP2/TECH/ECA/OTHER); start-up turns existing AAP/FAR crew and manager grades and event "grade needed" into OTHER and strips them from shift place grade lists. **Locked vehicles on the Frontline Rota:** a vehicle on a not-cancelled shift or event at overlapping times is locked; `GET /api/rota/vehicle-availability` lists them for the shift window (🔒 in the Call sign list); create/update return 409 `vehicleLocked` unless `vehicleOverride {reason, comment}` is given (reasons VEHICLE_SWAP, BACK_TO_BACK, ROTA_CORRECTION, OTHER; comment 3+ characters; applies to all repeat copies). New columns `rota_shifts.vehicle_override_reason/_comment/_by/_at`; checked on update only when vehicle, times or a cancelled status change (existing override kept). Copy last week leaves a locked vehicle off (`vehiclesCleared`). Card shows 🔒; shift window shows who allowed it and why. Subject access export `rotaVehicleOverrides`; GDPR plan updated. Events Rota still refuses vehicle clashes outright. Previewed on branches `grades-preview` and `vehicle-lock-preview`. Guide v5.3. | Claude for Darren |
| 5 Dec 2026 | **Off-road vehicles locked on the Frontline Rota** (Darren: DHG could be added while off road). `rotaVehicleClash` and `/api/rota/vehicle-availability` now also lock vehicles with Fleet status OFF_ROAD or MAINTENANCE, or a `vehicle_oos` period overlapping the shift (open periods count as ongoing); same reason + comment override. `loadShifts` returns `vehicleStatus`; cards show a red "Vehicle off road" / "Vehicle in maintenance" label. No new personal data. Previewed on branch `offroad-preview`. Guide v5.4. | Claude for Darren |
| 5 Dec 2026 | Frontline Rota area **Mid Hertfordshire renamed St Albans** (`ROTA_AREAS`); start-up renames existing shifts. Guide v5.5. No new personal data. | Claude for Darren |
| 5 Dec 2026 | Frontline Rota **repeat shifts up to 6 months** (26 weeks; was 12). Length list: 1–4, 6 weeks, then 2–6 months. Every copy still checked for clashes before anything is saved. Guide v5.6. No new personal data. | Claude for Darren |
| 5 Dec 2026 | **Rotas allocate crew only** (Darren): crew dropdowns on the Frontline and Events Rota list crew members only; server refuses new manager/admin (`u:`) keys on shifts and event places (`checkCrewOnly`; people already booked may stay); Copy last week leaves manager places unfilled. Guide v5.7. No new personal data. | Claude for Darren |
| 5 Dec 2026 | **Import crew from a spreadsheet** (Staff → Crew → *Import from spreadsheet*; `POST /api/crew/import`, `?preview=1`; managers with Resources or Rota). Reads .xlsx (existing `readXlsx`) or .csv (`parseCsv`); header row found in the first 10 rows (Name or First name + Surname; Grade/Role, Mobile/Phone, Email, Rota, Base/Station, Notes); grades recognised from words (`crewGradeFrom`, unknown → OTHER); leading 0 restored on mobiles; skips no-name rows, names/emails already on the crew list and repeats in the file; max 1,000 rows, 5 MB; preview first; insert in one transaction; audit `CREW_IMPORT` (counts only). File not stored. Template CSV download in the window. Guide v5.8. | Claude for Darren |
| 5 Dec 2026 | **Crew in the Compliance Centre.** `compliance_records`, `compliance_exemptions`, `compliance_events` gain `crew_id` (FK crew_members, ON DELETE CASCADE); `user_id` no longer required on records/exemptions; unique (crew_id, type_id) for exemptions. Person keys `u<id>` / `c<id>` in `/api/compliance/people/:key` (bare number = user). Matrix lists active users + active crew (not removed/anonymised), with Everyone / Managers and admins / Crew filter and name search; crew shown as "Crew · grade". Removed crew drop out, restored crew come back with records. Subject access export adds `crewComplianceRecords`; anonymise and retention (crew leavers) delete crew compliance records and files (`deleteCrewCompliance`). Privacy notice updated. Guide v5.9. | Claude for Darren |
| 5 Dec 2026 | Frontline Rota shift window: when grades are ticked for a crew place, its crew list shows those grades first (group named after the grades) and everyone else under **Other grades**, still selectable; an orange note appears if someone outside the picked grades is chosen (`PersonSelect` `grades` prop, `OtherGradeNote`). Screen only; server unchanged (any grade allowed). Previewed on branch `grade-order-preview`. Guide v6.0. No new personal data. | Claude for Darren |
| 5 Dec 2026 | Frontline Rota crew lists: when grades are ticked for a place, other grades are **hidden** until *＋ Show other grades (n)* is chosen in the drop-down (*− Hide other grades* puts it back; someone already booked always shows). Screen only. Previewed on branch `hide-other-grades-preview`. Guide v6.1. No new personal data. | Claude for Darren |
| 5 Dec 2026 | **Rota compliance check** (Darren: missing or expired, no override, Frontline and Events). `crewComplianceGaps` (uses `complianceStatus`: required & missing, or expired; Not applicable ignored; due soon allowed) and `checkCrewCompliance` (only newly added crew) on shift create (incl. repeats), shift update and event resource save; Copy last week leaves non-compliant crew unfilled (`complianceCleared`). `/api/rota/people` returns `complianceGaps` per crew member; crew drop-downs grey them out with the reason. Already-booked people stay. Previewed on branch `compliance-block-preview`. Guide v6.2. | Claude for Darren |
| 7 Dec 2026 | **Fleet panel on the main Dashboard** (`FleetDashPanel`): the five Fleet Management cards (from `/api/fleet/summary`) plus a Needs attention list (not-safe defects, off road / maintenance, MOT/service/insurance/tax overdue or due in 30 days; up to 8 lines), links to `/fleet`. Shown only with the Fleet section. Screen only, no new data. Previewed on branch `dash-fleet-preview`. Guide v6.3. | Claude for Darren |
| 8 Dec 2026 | **Equipment defects** (Darren: type list + serial, own sidebar section, urgent email). New section switch `equipment` (sidebar EQUIPMENT → Equipment Defects `/equipment`). Public QR form `/equipment-defect` (`GET /api/public/equipment/setup`, `POST /api/public/equipment/defect`, multipart, photos checked by file signature, max 4, rate-limited) and print page `/equipment/qr`. New table `equipment_defects` (statuses OPEN / IN_REPAIR / RESOLVED, refs ED-xxxx; in backups/restore); photos in bucket `equipment-defects/`. Managers: `GET/POST /api/equipment/defects`, `PUT /api/equipment/defects/:id`, photos, `DELETE` admins only, `/api/equipment/summary`. URGENT email (`notifyEquipmentDefect`) to admins + managers with the section when not safe; no crew names. GDPR: export `equipmentDefectsReported`, anonymise, retention (names removed from resolved reports after the vehicle checks period), privacy notice. Previewed on branch `equipment-preview`. Guide v6.4. | Claude for Darren |
| 8 Dec 2026 | **IPC audits: one generic QR code** (Darren). `/ipc/qr` now prints a single code for `/ipc-audit` (shared `renderReportQrPage`, A4 poster or 9 stickers, no sign-in); the old per-audit/station/vehicle sticker page (`IPC_QR_PAGE`) removed; `/api/ipc/qr` returns only the general code (plus the gases code). IPC Audits → QR code tab shows the one code. The form still reads `?audit=&station=&vehicle=`, so older stickers keep working. No new personal data. Previewed on branch `ipc-generic-qr-preview`. Guide v6.5. | Claude for Darren |
| 8 Dec 2026 | **Sidebar: "Dashboard" renamed "Main Dashboard"** (Darren). Sidebar item, page heading and help pop-up label changed; route stays `/dashboard`. No new personal data. Previewed on branch `main-dashboard-label`. Guide v6.6. | Claude for Darren |
| 8 Dec 2026 | **Renamed:** sidebar section "Safety & Compliance" → **Incident Reporting**; page "Incident Reporting" → **Incident Reports** (sidebar, heading, top bar, section switch label, new-incident email button, guide). Section key stays `safety`; addresses unchanged. Top bar on the Main Dashboard now says Main Dashboard. No new personal data. Previewed on branch `incident-labels`. Guide v6.7. | Claude for Darren |
| 8 Dec 2026 | **Case Notes moved to Incident Reporting; Resources section replaced by Staff** (Darren: Case Notes follows the Incident Reporting switch; Staff gets its own section). `/api/case-notes` now needs section `safety` (was `resources`); `/case-notes` route guarded by `safety`. Sidebar: Case Notes under INCIDENT REPORTING, new STAFF section with Staff only. Switch key `resources` kept, labelled **Staff** (staff accounts, crew list, password resets). Managers with Resources but not Incident Reporting lose Case Notes. Previewed on branch `casenotes-move`. Guide v6.8. | Claude for Darren |
| 8 Dec 2026 | **Staff page: one list** (Darren). Current staff and Crew tabs merged into one **Staff** tab (users from `/api/staff` + crew from `/api/crew`, name order, Type column) with filters: name search, skill grade, Show Managers / Admins / Crew, Rota Frontline / Events (crew with BOTH match either; managers/admins have no rota). Buttons + Add manager or admin, + Add crew member, Import crew from spreadsheet. Tabs now Staff, Removed staff, Removed crew. Screen only; permissions unchanged; no new personal data. Previewed on branch `staff-combined`. Guide v6.9. | Claude for Darren |
| 8 Dec 2026 | **Only admins can add manager or admin accounts** (Darren). `POST /api/staff` now refuses non-admins (403, "Only an admin can add a manager or admin."); the + Add manager or admin button shows for admins only. Managers can still add/import crew and edit/remove manager accounts as before. Previewed on branch `staff-add-admin-only`. Guide v7.0. | Claude for Darren |
| 8 Dec 2026 | **Copyright notice** (Darren). "© <year> Medical Emergency Solutions Limited. All rights reserved." beside the Privacy notice link on every page served from the app (`privacyLinkSnippet`, replaces `PRIVACY_LINK_SNIPPET`; year worked out each request), at the end of `/privacy`, and in the sidebar footer. Default `PRIVACY.controller` is now "Medical Emergency Solutions Limited" (still overridable with `PRIVACY_CONTROLLER`). Previewed on branch `copyright-notice`. Guide v7.1. | Claude for Darren |
| 10 Dec 2026 | **Rota compliance check on hold** (Darren). New `app_settings.rota_compliance_check` (default FALSE = on hold); `crewComplianceGaps` returns nothing while it's off, so crew can be booked on Frontline and Events whatever their Compliance Centre record says. `GET /api/rota/settings` (rota section), `PUT` admins only, logged in `gdpr_log` as ROTA_COMPLIANCE_CHECK. Yellow/green bar on both rota pages (`RotaComplianceBar`) with Turn check on / Put on hold for admins. Previewed on branch `rota-compliance-hold`. Guide v7.2. | Claude for Darren |
| 12 Dec 2026 | **Golden rules for rota staff allocation** (Darren; never broken, no override, not affected by the compliance on/off switch; `checkGoldenRules` / `checkDaysOnRule` in `index.tsx`). **1. Maximum hours:** no more than `app_settings.golden_max_hours` in any `golden_max_hours_days` days in a row, Frontline + Events together, cancelled excluded; off until set. **2. 4 on / 4 off:** crew with new `crew_members.four_on_four_off` can't be on a Core/Short shift more than `golden_max_days_on` (default 4) days in a row (by shift date); Ad-hoc and Events don't count (rest-day overtime). Checked on shift create (all repeat copies), shift edit (new people; everyone if date/times/type change or un-cancelled), Copy last week (`goldenCleared`), event resource save. `GET/PUT /api/rota/golden-rules` (PUT admins only; logged GOLDEN_RULE_CHANGED in `gdpr_log`). Settings → Golden rules card; rule summary on the rota bar; crew form tick + Staff list label. Previewed on branch `golden-max-hours`. Guide v7.3. | Claude for Darren |
| 12 Dec 2026 | **Repeat: 4 on / 4 off** (Darren). New repeat option `FOUR_ON_FOUR_OFF` on Add shift: the chosen date is day 1, books days where offset % 8 < 4, up to 26 weeks; all copies checked first (clashes, locked vehicles, golden rules) so nothing is half-saved. Previewed on branch `repeat-4on4off`. Guide v7.4. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Allocate 4 on / 4 off** (Darren: put a crew member on shifts already on the rota; skip a day and say why). New `POST /api/rota/shifts/allocate-pattern` {person, vehicleId, startTime, from, weeks ≤26, preview}: on days where offset % 8 < 4 finds the non-cancelled shift on that call sign starting at that time and adds the person to an empty place (grade match preferred); skips with a reason for no shift, already on it, both places filled, clashes/compliance, or a golden rule. `preview=true` saves nothing. "Allocate 4 on / 4 off" button on the Frontline Rota (`AllocatePatternModal`, Check then Add). **Fix:** Settings → Save golden rules and the rota compliance Turn check on / Put on hold buttons sent their data double-encoded and failed; fixed. Previewed on branch `allocate-4on4off`. Guide v7.5. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Allocate 4 on / 4 off: any call sign + shift patterns** (Darren). Call sign now optional (`vehicleId` null) with an **Area** instead (`area`, required when no call sign): each on-day uses any non-cancelled shift in that area starting at the chosen time, preferring an empty place needing the crew member's grade, then any empty place (vehicle may change day to day); new skip reasons "No shift in <area> at this time" and "All n shifts in <area> at this time are full"; results include `callSign`. Window shows **Shift patterns already on the rota** for the call sign or area over the period (start–finish, number of shifts, empty places; from `GET /api/rota/shifts`), click to use. Previewed on branch `allocate-any-callsign`. Guide v7.6. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Frontline Rota shift card borders** (Darren). Every shift card has a blue border (`ROTA_OPEN_COLOUR`) while any crew place is unfilled, whatever the type, and a green border with pale green background (`ROTA_FULL_COLOUR`, class `full`) when every place is filled (cancelled never green). Type no longer sets the border colour; it is written on the card in its own colour. Key under the rota updated. Screen only. Previewed on branch `shift-full-green`. Guide v7.7. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Frontline Rota: more space between shift cards** (Darren). `.rota-shift` margin-bottom 4px → 18px on screen; print keeps 4px. Screen only. Previewed on branch `shift-card-spacing`. Guide v7.8. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Frontline Rota cards line up across days** (Darren: Monday drifted below Tuesday because long vehicle types such as "A&E Ambulance ( B class )" made cards wider and taller). Every card line is one line with a fixed height (call sign row, times, crew, area); long text ends with … and shows in full on hover (vehicle type, names); the registration shrinks first; times never cut. Screen only. Previewed on branch `rota-align`. Guide v7.9. No new personal data. | Claude for Darren |
| 17 Dec 2026 | **Frontline Rota cards show the registration, not the vehicle type** (Darren). Vehicle type chip removed from shift cards; registration shown in bold on the right of the call sign row (vehicle type in its hover text). CSV export still includes the vehicle type. Screen only. Previewed on branch `card-reg`. Guide v8.0. No new personal data. | Claude for Darren |
