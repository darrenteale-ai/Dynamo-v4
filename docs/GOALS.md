# Dynamo goals

*Draft, 30 November 2026. Darren to confirm or change. Review every quarter, and update when a goal is met or dropped.*

## Purpose

Dynamo is Medical Emergency Solutions' clinical governance system. It gives directors and managers one secure place to record, follow up and evidence safety, medication, Datix and fleet work, so MES can show CQC, NHS trusts and insurers that it is safe and well led.

## Principles (always true)

1. **Secure by default.** Managers and admins only, two-factor sign-in for everyone, least access needed (for example Datix limited to 4 people).
2. **Crew never need an account.** Crew use quick QR forms on their phones.
3. **Evidence can't be quietly changed.** Audit trails on incidents, no edits to the controlled drugs register, every data protection action logged.
4. **Data stays in the UK/EU.** No new provider outside the UK/EU without Darren agreeing first.
5. **Simple to run.** Plain screens, a current user guide, and a site map (`docs/SITEMAP.md`) kept up to date with every change.
6. **GDPR built in.** Privacy notice, subject access export, anonymise and retention tools updated with every change that touches personal data.

## Goals

### 1. Get the foundations safe (now – end of January 2027)
- [ ] Remove all personal data from the USA (old Dynamo-v4 service, its database, the old bucket, the two Dynamo-Rota volumes).
- [ ] Clear the leftover Railway variables (about 85 of the 99).
- [ ] Decide hosting: stay on Railway (and resolve that Railway's DPA excludes health data) or move to Azure UK South.
- [x] Daily database backups with restore test and restore, managed in Dynamo (live 30 Nov 2026).
- [ ] Sign the hosting DPA; consider Railway Pro for independent volume backups.
- [ ] Set the privacy contact details and enter retention periods on `/gdpr`.
- [x] System Health dashboard with traffic lights (live 30 Nov 2026).
- [ ] Turn on uptime and error alerts (emails) so we hear about problems before staff do.

### 2. Make sign-in part of Microsoft 365 (by end of February 2027)
- [ ] "Sign in with Microsoft" using MES's own Microsoft 365 accounts (see the SSO plan in SEED.md / chat of 30 Nov).
- [ ] Leavers lose Dynamo access the moment their Microsoft account is turned off.
- [ ] Keep the current password + two-factor sign-in as a break-glass route for one admin.

### 3. Prove it's trustworthy (by end of March 2027)
- [x] Full audit log of who viewed, changed or exported what (live 30 Nov 2026).
- [x] Least-privilege access: section switches per manager (live 30 Nov 2026).
- [x] Invite and reset links instead of temporary passwords (live 30 Nov 2026).
- [x] Backup restore test available on `/gdpr` (live 30 Nov 2026).
- [ ] Independent penetration test before relying on Dynamo for all real data.
- [ ] DPIA, Record of Processing Activities, breach procedure and named data protection lead in place.
- [ ] Make the GitHub repository private.

### 4. Make it more useful day to day (ongoing)
- [ ] Alert emails switched on (Resend EU region, after its DPA is signed).
- [ ] Same Location dropdown on the managers' incident form as on the QR form.
- [ ] Monthly governance report that can go straight to the board / CQC evidence folder.

## How we measure it
- Zero personal data outside the UK/EU.
- 100% of accounts on two-factor (or Microsoft sign-in with MFA).
- Incidents allocated and responded to within the deadlines set in Settings.
- No unplanned downtime longer than 1 hour.
- Site map and user guide match the live app after every change.

## Not goals (stopped on purpose)
Staff rota, Policy Centre, Newsroom, Documents, Events, Onboarding, Company Assets.
