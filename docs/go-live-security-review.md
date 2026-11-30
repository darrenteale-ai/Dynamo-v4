# Dynamo go-live security review

*30 November 2026, by Claude for Darren Teale. Live code at commit `58cf790` (branch `dynamo-app`), Railway project profound-bravery. Practical review, not a penetration test or legal advice.*

## Summary

No passwords, keys or tokens are exposed anywhere we can see. One real vulnerability (an out-of-date image library) was found and fixed, and a dangerous leftover switch was removed. Before go-live, the main jobs are housekeeping and rotation: make the code private, remove old settings that still hold an old password, replace the Microsoft secret that sat in a OneDrive file, and seal the remaining keys.

## 1. Exposed credentials check

| Where | Result |
|---|---|
| GitHub history, both branches (80 commits, 198 file versions) | **No real secrets.** Only old *default* passwords from before 26 Nov (`ChangeMe123!`, `Password123!`, `dev-secret-change-me`). The current code no longer uses them. |
| Current code and screens | No secrets. All keys come from Railway settings. |
| Project documents | No secrets. `claude/dynamo-app-source.tsx` and `claude/dynamo-app-loader.tsx` are obsolete code copies from October, containing the old defaults. Delete them. |
| Railway logs (last 7 days) | No passwords, keys or tokens. The old admin-password log line (before 26 Nov) has expired. |
| Database | Not reachable from the internet (no public address). Only the app can reach it. |
| File store | Private. Files are handed out only through 5-minute signed links. |
| Railway settings | 108 set, about 12 needed. `SEED_ADMIN_PASSWORD` (readable copy of the original admin password) and `RESET_ADMIN_HASH` (a scrambled admin password) are leftovers and should go. |
| Microsoft client secret | Stored sealed in Railway, but it also sat in a text file in OneDrive (synced to the cloud, with version history and a recycle bin). **Rotate it.** |

## 2. Fixed in this review (live)

- **Image library `sharp` updated 0.34.5 → 0.35.6.** The old version had three high-severity known flaws. It converts photos sent through the **public, no-login** incident form when a PDF is made. Tested end to end: public report with a photo → PDF with the photo included.
- **Removed the `PURGE_SNAPSHOTS` start-up switch.** If it had ever been set to 1, every backup would have been deleted at every restart.
- **Removed the old screens-from-settings fallback**, so the 80 or so leftover settings (`DYNAMO_HTML_B64_*`, `FRONTEND_B64_*`, `APP_CODE_*`, …) are no longer read and can be deleted safely.
- Dependency audit now reports **no known vulnerabilities**.

## 3. App security: what's in good shape

- Managers/admins only, with two-factor sign-in enforced or Microsoft MFA. Sessions last 12 hours and are re-checked against the database on every request.
- Sign-in lockout (5 tries per account, 20 per connection, per 15 minutes) and limits on every public form.
- Section switches and admin-only areas are enforced on the server and tested by the permission suite (all pass; one known false alarm where the Datix list is visible by design).
- Datix limited to named staff. Controlled drugs register can't be edited or deleted. Audit log can't be edited at all.
- Database commands use safe parameters. The few raw ones only accept real table and column names.
- Security headers on every response (HSTS, no framing, no sniffing, strict referrer, no caching of personal data).
- Public crew pages reveal no personal data (bag numbers and vehicle registrations only).
- Invite and reset links store only a scrambled version of each link. They are single-use and expire.

## 4. To do before go-live

| # | Action | Who | Why |
|---|---|---|---|
| 1 | **Make the GitHub repository private** and protect the `dynamo-app` branch | Darren (or Claude, if GitHub allows) | It's public: anyone can read the full code and security design. No secrets are in it, but it helps an attacker. |
| 2 | **Rotate the Microsoft client secret** | Nathan creates a new one; Darren pastes it into Railway (sealed); Nathan deletes the old one | The old one sat in a OneDrive file. |
| 3 | **Change Darren's Dynamo password**, then delete `SEED_ADMIN_PASSWORD` and `RESET_ADMIN_HASH` and the other unused settings | Darren changes password; Claude removes the settings | Old copies of an admin password sit in Railway. |
| 4 | **Rotate `JWT_SECRET`** (the key that signs sessions) to a new 64-character random value, sealed | Darren | Cheap now (it only signs everyone out), and nobody can say who has seen the old one. |
| 5 | **Seal** `JWT_SECRET`, `BUCKET_SECRET_ACCESS_KEY`, `MFA_ENCRYPTION_KEY` in Railway. Copy `MFA_ENCRYPTION_KEY` to MyGlue **first** | Darren | Sealed values can't be read back by anyone, including through tokens. **Never change `MFA_ENCRYPTION_KEY`.** |
| 6 | Turn on two-factor for Railway, GitHub and MyGlue. Review Railway and GitHub tokens and delete unknown ones | Darren | These accounts can change the live app. |
| 7 | Add a second admin. Remove the admin account directly assigned to the Entra app | Darren / Nathan | Lock-out protection; MFA policy coverage. |
| 8 | Delete the secret text file from OneDrive and empty both stages of the OneDrive recycle bin | Darren | Completes item 2. |

**Not rotating** (no sign of exposure, and rotating carries risk): the database password and the file-store keys. `MFA_ENCRYPTION_KEY` must never be changed.

## 5. Recommended soon after

- **Serve the screen libraries from Dynamo itself and add a Content Security Policy.** React and the in-browser compiler currently load from public sites (esm.sh, cdnjs) each time the page opens. If one of those were compromised, it could read sessions and data. Self-hosting removes that risk and makes pages load faster.
- Replace the outside QR picture service (api.qrserver.com, used for the incident-report QR) with Dynamo's built-in QR generator. Only the form's web address is sent, never personal data.
- Upgrade Railway to Pro: database backups and a second seat. Resolve the health-data gap in Railway's data processing agreement (see SEED §9a).
- An **independent penetration test** before relying on Dynamo for real patient data, as Total Group recommended.
- Quarterly: review access register, tokens and admin accounts; run a restore test.
