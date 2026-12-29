# Making Dynamo GDPR-compliant

*Not legal advice — this is a practical engineering + process checklist based on Dynamo's actual data model. For a legal sign-off (especially on the "special category data" point below), get input from whoever handles compliance/legal at Medical Emergency Solutions, or a data protection consultant.*

## Update — 29 December 2026 (staff page sign-in details)

- The Staff page now shows managers/admins each person's **last successful sign-in** (taken from the existing `audit_log`) next to their two-factor status, plus a clearer Reset password button (existing one-time link). No new data stored. Darren asked for a "show password" option: not built, because passwords are only stored as one-way hashes and showing them would require storing them readably (Art. 32).

## Update — 29 December 2026 (incident categories)

- New incident categories **General** and **Other**. Other asks the reporter to type the incident type (`incidents.category_other`, up to 100 characters); the form says no names or patient details. It's shown with the incident and in incident emails (as "Other: …"), alongside the reference, location and time; descriptions and patient details are still never emailed. Covered as part of the incident record (exports, retention, backups). Minimal new data; no new outside service.

## Update — 21 December 2026 (risk register)

- **Risk Register** under Incident Reporting (managers with the section). Mostly organisational data; personal data is limited to the risk owner (usually a role, sometimes a name), free-text notes, and which manager added or changed each risk (`risk_register.created_by`/`updated_by`, `risk_register_events` actor name and change text). Covered by: subject access export (`riskRecords`, `riskHistory`), anonymise (name replaced in owner, notes and history), backups. Risks are governance records, archived not deleted; no automatic retention. Spreadsheet import is read in memory and not stored (`RISK_IMPORT` in `audit_log`). Privacy notice line added. Notes should not hold patient or health details. No new outside service.

## Update — 21 December 2026 (incident editing and audit trail)

- **Only the investigator can edit an incident** (renamed the same day from "responsible manager"; one Investigator per incident, the sign-off investigator name is filled in from it, so no new data): the form, photos and statements, corrective actions and policy links. Everyone else, admins included, has read-only access. Any manager can allocate an unallocated incident; admins can reallocate. Enforced on the server. Tightens access to health data (Art. 5(1)(f), Art. 32).
- **Deleting photos and statements:** the investigator can delete a file from an open incident with a reason (for example the wrong patient's document uploaded). The file is removed from the EU bucket for good; the audit trail keeps only the file name, who, when and the reason. Supports data minimisation and accuracy (Art. 5(1)(c)/(d)). Dynamo's backups copy the database only, not the files, so after deletion only the file's record (name, size, uploader) remains in backups taken earlier, until they expire (30 days by default).
- **Audit trail now keeps every note in full** (admin notes, outcome, recommendations, lessons learnt, duty of candour notes) each time it's written or changed, plus old → new values for other form fields, and attachment adds/renames and policy links. This means `incident_audit_log` now holds copies of note text, which may include names or health details. Already covered: incident subject access exports include the audit trail; anonymise on request replaces the person's name in audit entries when "include audit trail" is ticked; incident retention wipes audit details with the incident; backups include it; it's in the PDF export. Managers should keep notes factual.

## Update — 17 December 2026 (same day rule for staff)

- A crew member on a Frontline shift can't normally be booked on an event starting the same day (and the other way round). A manager can still do it with a reason and comment. New personal data in `rota_same_day_overrides`: which crew member, the other booking, the reason, the manager's comment and which manager. Covered by the subject access export (`rotaSameDayOverrides`), anonymise and leavers retention (comment wiped), deleted with the booking, included in backups; privacy notice rota line updated. Managers should keep comments factual and avoid health details. No new outside service.

## Update — 12 December 2026 (rota golden rules)

- Two **golden rules** now limit how crew can be booked: maximum hours in any N days, and for crew marked **4 on / 4 off** a maximum number of Core/Short shifts in a row. New personal data: one yes/no field on each crew record (`crew_members.four_on_four_off`, the person's work pattern), visible to managers with Staff or Rota access; included in the subject access export with the rest of the crew record and removed with it. The rules use existing rota bookings only; nothing else is stored. Admin changes to the limits are logged in `gdpr_log` (GOLDEN_RULE_CHANGED). Supports working-time safeguards (Working Time Regulations: rest and maximum hours).

## Update — 10 December 2026 (rota compliance check on hold)

- The rota's Compliance Centre check is **on hold** (Darren's decision): crew can be booked whatever their record says, and while it's off rota managers no longer see the names of anyone's missing or expired items. Admins can turn it back on from the rota pages; each change is logged in `gdpr_log`. No new personal data.

## Update — 8 December 2026 (privacy notice wording)

- The privacy notice now names the controller as **Medical Emergency Solutions Limited** (the registered company name; was "Medical Emergency Solutions") and ends with a copyright line. No change to the data held.

## Update — 8 December 2026 (adding accounts)

- Only admins can now add manager or admin accounts (previously managers could add managers). Enforced on the server. Tightens access control (Art. 32); no new personal data.

## Update — 8 December 2026 (who can open case notes)

- Case Notes moved into the Incident Reporting section. Access now follows the **Incident Reporting** section switch (was Resources, now labelled Staff). Managers with Incident Reporting but not Staff can now read case notes; managers with Staff but not Incident Reporting no longer can. Admins unchanged. Enforced on the server. No new personal data; exports, anonymise and retention for case notes unchanged.
- Action: Darren to check which managers have Incident Reporting switched on, since case notes may hold patient details (data map row `case_notes`).

## Update — 8 December 2026 (equipment defects)

- **Equipment defect QR form (crew, no login)** and an Equipment Defects page for managers with the new **Equipment** section. New personal data: the crew member's **name** on each report, plus where the equipment is (vehicle / call sign / station), the description and optional **photos** (EU bucket, `equipment-defects/`; the form says to photograph the equipment only, not people or patients; only image files accepted). Managers' names on updates come from their staff account. Urgent emails when something is not safe leave out crew names. Covered by: subject access export (`equipmentDefectsReported`), anonymise (name replaced), retention (names removed from resolved reports after the "Vehicle checks" period; the equipment record is kept), backups, privacy notice (new line, and equipment added to the defects retention line). Lawful basis as for vehicle defects (legitimate interests / health and safety of equipment). No new outside service.

## Update — 5 December 2026 (rota checks the Compliance Centre)

- **Crew can't be booked if their Compliance Centre record has anything required missing or expired** (Darren's decision; no override). To show why, managers with the **Rota** section now see, in the rota crew list and refusal message, the *names* of a crew member's missing or expired items (for example "DBS check (enhanced) missing"). They don't see dates, certificate numbers, copies or DBS details (still HR access only). No new data is stored and nothing new is logged beyond the usual audit log. No new outside service.

## Update — 5 December 2026 (crew in the Compliance Centre)

- **Crew on the crew list now have compliance records** (DBS, registration, driving licence, right to work, ID, mandatory training, with copies) in the Compliance Centre, not just staff with Dynamo accounts. Same access rules: managers with the Compliance Centre section and admins; DBS numbers and copies only for HR access (max 4). Files stay in the EU bucket (`compliance/`). No new outside service.
- **Data protection tools cover them:** the subject access export includes `crewComplianceRecords`; anonymising a crew member (request or leavers retention) deletes their compliance records, exemptions and files; history entries naming them are anonymised as before. Removing someone from the crew list keeps their records (they come back if restored) until the leavers period anonymises them.
- **Privacy notice** updated: compliance records now cover crew, and the retention line says records are deleted when the staff account or crew-list entry is anonymised.

## Update — 5 December 2026 (crew import from a spreadsheet)

- **Bulk crew import** on Staff → Crew (managers with Resources or Rota). Adds the same crew details as the one-by-one form (name, grade, phone, email, rota, base, notes) into `crew_members`, so it's covered by the existing export, anonymise and retention for crew. The uploaded file is read in memory and **not stored**; nothing is logged except counts (`CREW_IMPORT` in `audit_log`). Spreadsheets of staff details should be uploaded straight into Dynamo, not shared in chat or email. No new outside service.

## Update — 5 December 2026 (frontline rota: locked vehicles, grades)

- **Locked-vehicle override on the Frontline Rota.** When a manager allocates a vehicle that's already on an overlapping shift or event, they must give a reason and a comment. Stored on the shift: reason, comment, the manager's staff account (`rota_shifts.vehicle_override_by`, name shown from the account, so anonymising the account covers it) and the time. Included in the subject access export (`rotaVehicleOverrides`) and backups. The comment box should describe the vehicle situation, not people's health or conduct. No new outside service.
- **Grades AAP and FAR removed; NQP2 added; "grades that can fill this place" on frontline shifts.** No new personal data: crew/managers who held AAP or FAR now show "Other" until a manager sets the right grade.

## Update — 3 December 2026 (new incident emails)

- **"New incident reported" email** to admins and managers with the Safety section for every new incident. Data minimisation as for other alerts: reference, category, location, time and how it was reported (for reports entered in Dynamo, the manager's name) plus a link; never the description or patient details. Each send logged in `audit_log`; switch in Settings (changes logged in `gdpr_log`). No new outside service (Microsoft 365 mailbox).

## Update — 3 December 2026 (IPC audits by QR code)

- **IPC audits can now be filled in by anyone with the QR code, without signing in** (Darren's decision). New personal data: the name the person types (stored as the auditor's name, `ipc_audits.source = 'QR'`) and any notes. The public form shows only questions, stations and vehicle numbers (no names or past results), asks for no patient details or colleagues' names, and is rate-limited. Covered by the existing subject access export (matched on auditor name and notes), anonymise and privacy notice (updated to mention the QR code). No new outside service.

## Update — 3 December 2026 (Infection Prevention and Control)

- **IPC audits and medical gases.** New personal data: the **auditor's name** on each IPC audit (managers only; audits don't record the names of staff observed, and the notes box says so) and **crew names on medical gas cylinder sign-outs / sign-ins** made through the no-login QR form `/gases` (name, cylinder, vehicle and call sign, times, level, notes). Access: managers/admins with the IPC section (server-enforced); the public form's cylinder list shows no names. Covered by: subject access export (`ipcAudits`, `ipcActionsOwned`, `medicalGasMovements`), anonymise (auditor and gas movement names replaced), retention (gas movement names and notes removed after the "Medication records" period; audits kept as infection control records), backups, privacy notice (new lines for both, and gas records added to the medication retention line). Lawful basis: legal obligation / legitimate interests in infection control and medicines management (oxygen and Entonox are medicines). No new outside service.

## Update — 3 December 2026 (merging duplicate incidents)

- **Merging duplicate incident reports.** No new personal data and no new outside service. A merged duplicate isn't deleted: it's closed and kept read-only as the original record, so subject access exports, anonymise and retention still find it as before. Its photos, statements and other linked records move to the kept incident and are then covered by that incident's retention. The kept incident shows the duplicate's report, and each time it's opened a VIEWED entry is written to the duplicate's audit trail too (same accountability as opening it directly). Merges and undos (admins only) are recorded in both incidents' audit trails and in `incident_merges` (included in backups).

## Update — 2 December 2026 (rota)

- **Frontline and events rota, with a crew list.** New personal data: **crew members who don't sign in** (name, grade, phone, optional email, base, which rota, free-text notes) in `crew_members`, plus who is booked on which frontline shift / event place (`rota_shift_crew`, `rota_event_places`); managers' rota grade (`users.grade`). Access: managers/admins with the Rota or Resources section only (server-enforced). Covered by: subject access export (`crewRecords`, `rotaShifts`, `rotaEventPlaces`, matched by name/email and by staff account), anonymise (crew details replaced with "Removed crew member #id", phone/email/notes cleared; rota history kept without the name), retention (crew removed from the list are anonymised after the "leavers" period), backups, privacy notice (new crew list wording and retention line). Lawful basis: employment/contract and legitimate interests in planning cover. Notes field should not hold health details (e.g. reasons for sickness). No new outside service.

## Update — 2 December 2026

- **Vehicle defect and Out of Service (OOS) QR forms (crew, no login).** New personal data: crew names (defect reporter; OOS crew names and who logged back in service), call sign, location and optional **defect photos** (EU bucket, `fleet-defects/`; form tells crews to photograph the fault only, not people or patients; only image files accepted). Names are left out of the alert emails. Covered by: subject access export (`vehicleDefectsReported`, new `vehicleOutOfService`), anonymise (names replaced), retention (crew names removed from finished OOS records and resolved shift defects after the "Vehicle checks" period; the vehicle history is kept), backups, privacy notice. Lawful basis as for vehicle checks (legitimate interests / health and safety of vehicles). No new outside service.

## Update — 1 December 2026

- **Sign-in monitor (admins, System Health).** Uses the existing `audit_log` sign-in records; wrong passwords for a real account are now recorded against that account (previously only the typed email). Shows failed sign-ins per person, IP addresses and whether a correct password was followed by a wrong two-factor code (likely compromised password). Admins can lock a password (logged `PASSWORD_LOCKED`) and clear down the counter (logged `SECURITY_CLEARED`; no audit rows changed). Supports Art. 32 (detecting compromised credentials) and breach detection; covered by the staff-monitoring DPIA point already listed.
- **Compliance Centre and Recruitment Centre (managers/admins with the section).** New personal data: **job applicants** (name, contact details, town, right-to-work declaration, licence, registration, experience, optional CV, interview time, notes, pre-employment check results incl. **DBS = criminal offence data, UK GDPR Art. 10**) and **staff compliance records** (DBS, registration, licence, right to work, ID, training, with copies). Safeguards: DBS details/copies and CVs only for up to 4 people with **HR access** (granted by an admin with HR access, logged in `gdpr_log`); application form doesn't ask about health or convictions; consent/acknowledgement of the privacy notice recorded; spam trap and rate limit on `/apply`. Retention: new setting "Unsuccessful job applicants" (deleted with files; 6 months usual); staff compliance records deleted when the account is anonymised (leavers period). In subject access exports (`jobApplications`, `complianceRecords`; DBS/CV only for HR-access admins) and anonymise (applicant by email → deleted). Files in EU bucket (`compliance/`, `recruitment/`). Privacy notice updated (Art. 6(1)(b)/(c), Art. 10 with DPA 2018 Sch. 1). **To do (organisational):** an appropriate policy document for criminal offence data (DPA 2018 Sch. 1 Part 4), DPIA update covering recruitment and DBS, confirm DBS is only requested for eligible roles, and note that Railway's DPA excludes special-category data (DBS is criminal offence data; check with the compliance lead).
- **Policy Centre (managers and admins only).** New tables `policies`, `policy_versions`, `policy_events`, `incident_policies`; documents in the EU bucket under `policies/`. Personal data: staff account ids of the owner, uploader, approver and whoever links a policy (names shown from the staff account, so anonymising the account covers them), plus free-text history/decision notes (anonymised with the person). Included in subject access exports (`policyRecords`) and backups. No automatic deletion: policies are governance records kept while in use and then archived. Privacy notice updated. Policy documents themselves shouldn't contain patient data.
- **Medication Store spreadsheet import (admins only).** Reads only the stock summary (medicine, reorder level, stock, pack size, temperatures) and batch numbers/expiries. The per-drug sheets also hold staff and witness names: these are **not read or stored**. The uploaded file isn't kept. Each import is logged in `audit_log` (MED_STORE_IMPORT). Expiry confirmations record who confirmed (same as other stock movements, covered by the "Medication records" retention setting). No new personal data, no new outside service (the reader runs inside Dynamo).

## Update — 30 November 2026

- **Old US file store deleted.** Before deleting, Dynamo's copy check ran (13:15 UTC): 21 files found, all 21 already in the EU bucket with matching sizes, 0 missing, 0 failed (logged in `gdpr_log` as STORAGE_MIGRATION). Bucket `dynamo-documents` (sjc) was then deleted, and the five `LEGACY_BUCKET_*` variables removed from `dynamo-app` (redeployed 13:45 UTC, healthy).
- **Database snapshot** taken before the clean-up: `backups/db-snapshot-2026-11-30T13-15-20-778Z.json` in the EU bucket (logged as DB_SNAPSHOT). It holds personal and health data: keep only the latest few snapshots and delete older ones under the retention schedule.
- **No Railway backups exist:** the workspace is on the Hobby plan, which allows 0 volume backups. Plan in `docs/railway-api-and-backups.md` (Pro plan + scheduled backups, weekly encrypted copy to a restricted SharePoint site via Microsoft Graph `Sites.Selected`, quarterly restore test).
- ✅ **No personal data left in the USA (30 Nov 17:53 UTC).** After confirming the live app only uses the Amsterdam database and EU bucket (Railway network and DNS logs) and the old US services had no traffic, Darren approved deleting the old `Dynamo-v4` service, `Postgres-QGT-` and its 5 GB volume, and the two unattached `Dynamo-Rota` volumes. Their old rota data is permanently erased (no copy kept).
- **Security changes:** Show/Hide button on password boxes (sign-in, staff, settings); the controlled drugs witness password deliberately has none. Browsers are now told which box is the current vs new password. No new personal data.
- **Test data cleared before go-live (14:02 UTC):** all incidents (13, with 147 history entries, 3 attachments and 9 photo files), vehicles (2, with checks and defects), drug bags, medication store, meetings and case notes. A snapshot was taken first (`backups/db-snapshot-2026-11-30T14-02-32-945Z.json`) and the action is in `gdpr_log` as TEST_DATA_CLEARED. Staff, settings, Datix, CD register and the data protection log were kept. The snapshots in `backups/` still contain the old test data: delete them once go-live is confirmed and newer backups exist.
- **Section switches for managers (least-privilege access):** managers only reach the sidebar sections an admin switches on (new `users.menu_access`, default none), enforced on the server. Every change is logged in `gdpr_log` as MENU_ACCESS_CHANGED. Supports Art. 5(1)(f) and Art. 32 (access limited to need).
- **Invite and reset links (no more temporary passwords):** new staff set their own password from a one-time link (invite 72 h, reset 24 h); only a SHA-256 hash of each link is stored (`account_links`), earlier links are cancelled when a new one is made, sessions end when a password is reset, and creation/use is logged in `gdpr_log`. Links are sent by the admin through Outlook/Teams (no new email provider). Housekeeping to add later: delete used/expired `account_links` rows after 30 days.
- **Backups:** Admin → Backups page with automatic daily backups, 30-day retention (configurable 7–365, newest 3 kept), restore test, real restore (safety backup first; never deletes CD register, audit log or data protection log), download/upload, and a task log (`backup_jobs`). All actions logged in `gdpr_log` and the audit log. Downloaded copies hold all personal data: store only where directors can access (e.g. restricted OneDrive folder) and delete under the same retention. Snapshots include `audit_log`.
- **System Health dashboard** (admins): traffic lights for app, database, file store, backups, security, sign-in, jobs and data protection settings.
- **Only one account (Darren) exists in Dynamo.** Add a second admin so a locked-out admin can be reset.
- **Audit log live:** every sign-in (and failed attempt), view, open, change, delete, export and refused request is recorded in `audit_log` with who, when, what record, result and IP address. Append-only (database trigger), deleted automatically after 6 years, admin-only screen, Datix entries only for admins with Datix access, included in subject access exports, not anonymised on request (integrity of the log). Lawful basis drafted as legitimate interests (Art. 6(1)(f)); **needs a short legitimate interests assessment and a DPIA update (staff monitoring), and staff should be told** — privacy notice updated. Not in the JSON snapshots (size); covered by Railway volume backups once on Pro.
- **Sign in with Microsoft live:** Entra ID in MES's own tenant (Microsoft is already MES's processor under M365). Only the Microsoft account ID (`users.ms_oid`), email and name are received; Dynamo sends nothing to Microsoft. MFA enforced by Conditional Access for the "Dynamo Users" group. Privacy notice updated. Note: an admin account was directly assigned to the Entra app outside the group (not covered by the MFA policy) — remove it or add it to the group.
- **Emails sent through MES's own Microsoft 365 (30 Nov 2026):** Dynamo sends invites, reset links, incident/deadline alerts, report receipts and the Monday weekly summary from one company mailbox (`MAIL_FROM`) via Microsoft Graph, using the existing Entra app. No new processor (Microsoft is already MES's processor under M365; data stays with Microsoft). The app's send permission is limited by Exchange to that one mailbox (RBAC for Applications), so it can't read mail or send as anyone else. Emails carry names, incident reference/category and links, never incident descriptions or patient details. Each email (recipients, subject, kind, result; no body) is logged in `audit_log` (EMAIL_SENT / EMAIL_FAILED, 6 years) and included in subject access exports (`emailsSent`). Weekly summary can be switched off (logged in `gdpr_log`). Resend is no longer needed; keep `RESEND_API_KEY` unset.

## Backend GDPR review — 26 November 2026

Reviewed the live code (`Dynamo-v4@dynamo-app`, commit 54330c3, deployed 24 Nov) and the Railway setup. **Verdict: not yet ready to call GDPR-compliant.** The data-protection features are solid; the gaps are access control, leftover US data and configuration.

### Must fix before sign-off

**26 Nov update:** items 1, 4 (medication retention) and 5 (IP spoofing), plus the hard-coded passwords and password rule, were fixed in commit `e51e5a1` (live 14:10 UTC). Two-factor sign-in followed in commit `5bb3ab2`. Storage check on boot showed all 20 files already in the EU bucket, so `LEGACY_BUCKET_*` can be removed.

1. ✅ *Fixed 26 Nov.* **Managers can make themselves admin.** `POST /api/staff` and `PUT /api/staff/:id` accept `role: "ADMIN"` from any manager (including on their own account), and `/api/staff/reset-password` lets a manager reset an admin's password and see the temporary one. This undoes the "admins only" protection on `/gdpr` (exports, anonymise, retention). Restrict role changes and admin password resets to admins.
2. ✅ **Personal data in the USA — done 30 Nov.** All US services and volumes deleted (see update above). That covered: the US bucket `dynamo-documents` and `LEGACY_BUCKET_*`; service `Dynamo-v4` (sfo, ran `prisma db push`); `Postgres-QGT-` with its 5 GB volume (sfo); and the two unattached `Dynamo-Rota` volumes (sfo).
3. **Privacy notice has no contact details.** `PRIVACY_CONTACT_EMAIL`, `PRIVACY_CONTACT_ADDRESS`, `PRIVACY_DPO_NAME` aren't set on `dynamo-app` (Art. 13 requires the controller's contact details).
4. **Retention gaps.** Retention is off until periods are entered on `/gdpr` (check it has been done). ✅ *Fixed 26 Nov:* new "Medication records" setting (min 24 months) removes names from drug bag sign-outs, bag history and stock movements.
5. ✅ *Fixed 26 Nov.* IP spoofing fixed (uses Railway's `X-Real-IP`); **two-factor sign-in** (authenticator app + 10 recovery codes) required for every account since commit `5bb3ab2` (live 14:34 UTC). Secrets encrypted with `MFA_ENCRYPTION_KEY` (Railway variable — never change it, or everyone must set up again). Emergency switches: `MFA_REQUIRED=0` turns the requirement off; `MFA_RESET_EMAIL=<email>` resets one account at start-up (remove afterwards).

### Should fix
- ✅ *Fixed 26 Nov* (no fallbacks; 12+ character rule; temp password shown once). Was: hard-coded fallbacks: `JWT_SECRET` → `dev-secret-change-me`, admin → `ChangeMe123!`, new staff with no password → `Password123!`. No password strength rule. Remove fallbacks (fail to start instead) and require a strong password.
- Remove leftover variables: `SEED_ADMIN_PASSWORD`, `RESET_ADMIN_HASH`, `SNAPSHOT_ON_BOOT`, `PURGE_SNAPSHOTS`, `APP_CODE_*`, `APP_NEXT_*`, `DUMP_FRONTEND`. The bucket's `backups/` folder now holds the 30 Nov snapshot (kept as the current backup); delete any older snapshots.
- ✅ *Fixed 26 Nov (`02f7f1f`).* Staff "Remove" no longer hard-deletes: the account is kept but signed out and blocked, listed under Staff → Removed staff (restorable), and anonymised by the leaver retention period. Logged in `gdpr_log`.
- Logs include email addresses (e.g. "Skipping … email to …"). The escalation sweep also re-logs the same five 14/11 incidents every few seconds because nothing is marked escalated when email is off.
- Alert emails: now sent via MES's Microsoft 365 once Total Group allows the Dynamo app to send from the Dynamo mailbox and `MAIL_FROM` is set (no Resend needed).
- Railway Hobby plan: no backups (confirmed 30 Nov); DPA cover still to confirm.
- **Railway's DPA excludes special-category data** (Exhibit A: "Sensitive Data or Special Categories of Data: None"; Railway won't amend it). Dynamo's incidents, attachments, Datix documents and CD register hold health data, so hosting terms don't cover them. Needs legal advice and a hosting decision (see SEED.md §9a). Added 30 Nov.

### Already in place
Short sessions re-checked against the database, security headers and `no-store`, reason-required access to incidents with audit entries (24 Nov), incident list no longer carries clinical details, subject-access export and anonymise covering all modules including drug bags, `gdpr_log`, data minimisation in emails, live app/database/bucket in Amsterdam.

Organisational items in §2 below still apply.

## Status — updated 9 October 2026

**Where the live app is:** Railway service `dynamo-app` (project `profound-bravery`, Amsterdam), free plan.

### How the app is deployed (changed 9 Oct — read before changing it)

- Since 9 Oct the app builds from GitHub: repo **`darrenteale-ai/Dynamo-v4`, branch `dynamo-app`** (files: `index.tsx`, `frontend.html`, `guide.html`, `package.json`, `railway.json`). Pushing to that branch redeploys automatically.
- Railway service settings: start command `bun index.tsx`, healthcheck `/api/health` (120 s). With the healthcheck, the old version keeps serving until the new one is healthy.
- **Never merge into `main` of Dynamo-v4.** (The old `Dynamo-v4` service that deployed from `main` and ran `prisma db push` was deleted on 30 Nov 2026; the rule stays.)
- The frontend is `frontend.html` in the branch. The `FRONTEND_B64_*` / `DYNAMO_HTML_B64_*` variables are only a fallback if that file is missing.
- Obsolete since 9 Oct (safe to delete in the dashboard): `APP_CODE_*`, `APP_NEXT_*`, `DUMP_FRONTEND`, and the project doc `claude/dynamo-app-loader.tsx`. The project copy `claude/dynamo-app-source.tsx` is from 6 Oct and out of date — the GitHub branch is the source of truth.
- 9 Oct incident: switching from the old Function setup to the repo kept the old start command, giving ~4 min downtime (10:42–10:46 UTC); restored by rolling back, then redeployed cleanly at 10:47 UTC.
- Note: Dynamo-v4 is a **public** repo, so the app's source is publicly visible (no secrets are in it — all are Railway variables). History scanned 30 Nov: no real secrets found.

### Fleet Management (live 9 Oct)

- Sidebar tab **Fleet Management** (admins/managers): vehicles with MOT / service / insurance / tax due dates (overdue / due within 30 days), daily checks, defects (open / resolve).
- Crew daily vehicle check form at **`/vdi`** (no login; `?reg=AB12CDE` pre-selects a vehicle). **Print QR codes** (`/fleet/qr`) prints one code per vehicle plus a general one.
- Failed check items need a note and create a defect; managers are emailed (once `RESEND_API_KEY` is set).
- GDPR: vehicle checks are included in subject-access exports and anonymisation (matched by name); retention setting "Vehicle checks" (min 12 months) on `/gdpr`; privacy notice updated.
- Also fixed: name-only / email-only searches on `/gdpr` crashed (invalid null-byte placeholder).

### Company Assets (live 9 Oct, removed from the app 6 Nov)

- **6 Nov 2026: removed at Darren's request** (commit `e10b27c`). The page, sidebar item and `/api/assets` endpoints are gone. The `assets` and `asset_issues` tables and their data are **kept** and remain in subject-access exports and anonymisation. Delete the data only if Darren asks (permanent).
- What it was: sidebar section **ASSETS → Company Assets** (admins/managers): equipment register with asset tag (auto `A-0001`…), category, make/model, serial, usual location, status, purchase date/cost, and service / calibration / PAT due dates. Issue an item to a named person and/or a vehicle; return records condition. Full history per item.
- GDPR: equipment issued to a person is included in subject-access exports and anonymisation (matched by name); privacy notice mentions it. No automatic retention for issue records.

### QR incident report form (6 Nov)

- Location on `/report` is now a required dropdown: LUTON BASE, STEVENAGE (Southall removed 3 Dec 2026, no longer an MES station). No new personal data.

### Live now

- **Security (Art. 32)**: admin password no longer logged; login lockout (5 fails per account / 20 per IP per 15 min); 12-hour sessions re-checked against the database on every request; security headers + `no-store` on API responses; alert emails no longer contain incident descriptions; public report form throttled (20/hour/IP).
- **Data subject rights** at `/gdpr` (admins only): search a person by staff account / email / name, download a subject-access export (JSON, with a redaction warning), anonymise a person (requires typing ANONYMISE; clinical free text is listed for manual redaction, not auto-edited).
- **Retention** at `/gdpr`: **off until periods are entered** (incidents min 36 months, case notes min 12, vehicle checks min 12, medication records min 24, Datix documents min 36). Preview before running; runs about daily once set.
- **Accountability**: `gdpr_log` table records every export, anonymisation, retention run and storage operation.
- **Privacy notice** at `/privacy`, linked from every page. Says data is held in the EU (Amsterdam). Contact details via env vars `PRIVACY_CONTACT_EMAIL`, `PRIVACY_CONTACT_ADDRESS`, `PRIVACY_DPO_NAME` (currently blank). Lawful-basis wording is a draft for legal review.

### Moving data out of the USA — done for the live app

| Item | Was | Now |
|---|---|---|
| Photos/documents bucket | `dynamo-documents`, US West | `dynamo-documents-eu`, Amsterdam; all 18 files copied and size-verified (6 Oct); re-checked 30 Nov (21 files, all present) and the US bucket deleted |
| App (`dynamo-app`) | US West | Amsterdam (6 Oct) |
| Database (`Postgres` + volume) | US West | Amsterdam — migrated 7 Oct; record counts identical before and after |

Remaining clean-up:
1. ✅ *Done 30 Nov.* Remove the `LEGACY_BUCKET_*` variables.
2. ✅ *Done 30 Nov.* Delete the old US bucket `dynamo-documents`.
3. ✅ *Done 30 Nov.* Old `Dynamo-v4` service, `Postgres-QGT-` and the `Dynamo-Rota` volumes deleted.

### Other findings

- **Default admin password** was `ChangeMe123!` and was written to the logs on every restart — change it if not done.
- Dynamo repos on GitHub are **public**; consider making them private.
- Emails go through MES's Microsoft 365 (see 30 Nov note); Resend not used.
- Railway Hobby plan: no backups (confirmed 30 Nov); check Railway's DPA and terms cover this use.

## 1. What personal data Dynamo holds

| Table | Personal data | Notes |
|---|---|---|
| `users` | name, email, phone, password hash, role, section access, Microsoft account ID | Staff accounts |
| `incidents` | reporter, crew names, `people_involved`, `description`, `location`, `reporter_email`, vehicle reg | **Likely special category (health) data** |
| `incident_attachments` | photos/files | Same special-category concern |
| `corrective_actions`, `safety_alerts`, `safety_alert_acks` | staff names | Lower risk |
| `incident_audit_log` | actor name + details (incl. reason for opening) | Accountability evidence |
| `case_notes` / `case_note_entries` | free text, author | Check for patient data |
| `vehicles` | none (registrations, due dates) | — |
| `crew_members`, `rota_shifts`, `rota_shift_crew`, `rota_events`, `rota_event_resources`, `rota_event_places` | crew names, grades, phone/email, base, notes; who works which shift/event | Added 2 Dec; in exports; anonymised on request and after the leavers period once removed |
| `rota_same_day_overrides` | which crew member was booked on the Frontline and Events Rota on the same day, the reason and comment the manager gave, and which manager | Added 17 Dec 2026 (same day rule for staff); in subject access exports (`rotaSameDayOverrides`, both about the person and made by them); comment wiped when the crew member is anonymised (request or leavers retention); deleted with the shift or event booking; in backups. Privacy notice rota line updated. |
| `risk_register`, `risk_register_events` | risk owner (role or name), notes, who added/changed each risk and what changed | Added 21 Dec 2026; in exports; anonymise; archived not deleted; in backups |
| `vdi_checks`, `vehicle_defects`, `vehicle_oos` | crew member names, defect notes and photos, out of service reasons and times | Low risk; retention setting available (names removed) |
| `equipment_defects` (+ photos under `equipment-defects/`) | crew member's name, where the equipment is, fault description, photos, manager notes | Added 8 Dec; in exports; anonymise; names removed from resolved reports after the "Vehicle checks" period |
| `ipc_audit_types`, `ipc_audits`, `ipc_actions` | auditor's name and account, action owners, free-text notes | Added 3 Dec; in exports; auditor name anonymised on request; kept as infection control records |
| `gas_cylinders`, `gas_movements` | crew names on cylinder sign-out / sign-in, vehicle, call sign, notes | Added 3 Dec; in exports; anonymise; names removed after the "Medication records" period |
| `drug_bags`, `drug_bag_movements`, `drug_bag_events` | crew names, crew mate, event attended, who signed in/out | Covered by export and anonymise; "Medication records" retention setting |
| `med_items`, `med_batches`, `med_movements` | name of person making each stock movement | "Medication records" retention setting |
| `cd_drugs`, `cd_entries` | person making each entry, witness name/role, administered by, patient record reference | Controlled drugs register (added 27 Nov): in subject-access exports; kept ≥ 2 years from last entry; not anonymised (Misuse of Drugs Regulations 2001, legal obligation) |
| `meetings`, `meeting_actions` | chair, attendees, action owners, notes | In subject-access exports |
| `datix_documents`, `datix_events`, `datix_trusts` (+ files in EU bucket under `datix/`) | documents from NHS trusts' Datix (may include patient health data), uploader, who opened/edited; trust contact name/email | **Likely special category**; export lists matches (files checked by hand); retention setting "Datix documents" (min 36 months) deletes file + record. Added 26 Nov (`e7fd9fe`). |
| `assets` | none (equipment details) | Module removed from the app 6 Nov; data kept |
| `asset_issues` | name of person issued to, notes, issuing/returning manager | Module removed 6 Nov; data kept; still covered by export and anonymise |
| `gdpr_log` | acting admin's name | Record of data protection actions |
| `audit_log` | staff member's name, role and account ID; what they viewed/changed; IP address; attempted email on failed sign-ins | Added 30 Nov; append-only; 6 years; in subject access exports |
| `account_links` | which staff account a one-time invite/reset link belongs to, who made it, when (hash of the link only) | Added 30 Nov; deleted with the account |
| Bucket `backups/` | full-database JSON snapshots (all tables above, incl. audit log) | Automatic daily; deleted after the backup retention period (default 30 days) |
| `backup_jobs` | name of the admin who ran each backup/restore task | Added 30 Nov |
| `policies`, `policy_versions`, `policy_events`, `incident_policies` (+ files in EU bucket under `policies/`) | staff account ids of policy owner, uploader, approver, archiver and who linked a policy; names in history notes | Added 1 Dec; in subject access exports; history anonymised with the person; kept as governance records |
| `vacancies`, `candidates`, `candidate_checks`, `candidate_events` (+ files under `recruitment/`) | job applicants' details, CVs, interview notes, pre-employment checks incl. DBS (criminal offence data) | Added 1 Dec; DBS/CVs HR access only; retention "Unsuccessful job applicants"; export + delete on request |
| `compliance_types`, `compliance_records`, `compliance_exemptions`, `compliance_events` (+ files under `compliance/`) | staff and crew DBS (criminal offence data), registration, licence, right to work, ID, training records and copies | Added 1 Dec (crew 5 Dec); DBS details HR access only; deleted when the staff account or crew-list entry is anonymised; in exports |

## 2. Organisational work still needed (can't be done in code)

- Confirm lawful basis + Article 9 condition; legal review of `/privacy`; set the contact env vars.
- Record of Processing Activities (ROPA) — §1 is the data map.
- Retention schedule — decide periods, enter on `/gdpr`.
- DPAs with Railway and the storage provider (Resend no longer used; email goes via Microsoft 365). Railway's DPA doesn't cover special-category data (see above). Total Group's DPA covers only their engineers' access.
- DPIA (health data + staff audit logging + recruitment and DBS checks).
- Appropriate policy document for criminal offence data (DBS), DPA 2018 Schedule 1 Part 4.
- Breach procedure (72-hour ICO notification).
- Named data protection lead / DPO.
- Confirm encryption at rest for Postgres and the bucket.
