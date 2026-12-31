import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { sql, S3Client } from "bun";
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  HeadingLevel,
  WidthType,
  BorderStyle,
  AlignmentType,
  Footer,
  ImageRun,
} from "docx";
import { imageSize } from "image-size";
import QRCode from "qrcode";
import { unzipSync, strFromU8 } from "fflate";
import { createHmac, createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual, createPublicKey, verify as cryptoVerify } from "node:crypto";
import PDFDocument from "pdfkit";

// No built-in fallback: a known default secret would let anyone forge a
// sign-in token. Refuse to start without one.
const JWT_SECRET = Bun.env.JWT_SECRET || "";
if (!JWT_SECRET) throw new Error("JWT_SECRET is not set — refusing to start.");
if (JWT_SECRET.length < 32) console.log("WARNING: JWT_SECRET is shorter than 32 characters; set a longer random value.");
const SEED_ADMIN_EMAIL = Bun.env.SEED_ADMIN_EMAIL || "darren.teale@medicalemergencysolutions.co.uk";
// Only used when the admin account doesn't exist yet (a fresh database);
// an existing admin's password is never changed by this. Without the
// variable a random, unknown password is used, so there is never a known
// default; set SEED_ADMIN_PASSWORD before first start on a new database.
const SEED_ADMIN_PASSWORD = Bun.env.SEED_ADMIN_PASSWORD || crypto.randomUUID() + crypto.randomUUID();

const s3 = new S3Client({
  accessKeyId: Bun.env.BUCKET_ACCESS_KEY_ID,
  secretAccessKey: Bun.env.BUCKET_SECRET_ACCESS_KEY,
  bucket: Bun.env.BUCKET_NAME,
  endpoint: Bun.env.BUCKET_ENDPOINT,
  region: Bun.env.BUCKET_REGION || "auto",
});

// ---- Bucket migration (US -> EU) ----
// While LEGACY_BUCKET_* is set, files not yet copied to the primary (EU)
// bucket are still read from the old bucket, and deletes go to both.
// Once every file is copied and verified, LEGACY_BUCKET_* is removed.
const legacyS3 = Bun.env.LEGACY_BUCKET_NAME
  ? new S3Client({
      accessKeyId: Bun.env.LEGACY_BUCKET_ACCESS_KEY_ID,
      secretAccessKey: Bun.env.LEGACY_BUCKET_SECRET_ACCESS_KEY,
      bucket: Bun.env.LEGACY_BUCKET_NAME,
      endpoint: Bun.env.LEGACY_BUCKET_ENDPOINT,
      region: Bun.env.LEGACY_BUCKET_REGION || "auto",
    })
  : null;

async function storageClientFor(key: string): Promise<S3Client> {
  if (!legacyS3) return s3;
  try {
    if (await s3.file(key).exists()) return s3;
  } catch {}
  return legacyS3;
}
async function storageRead(key: string): Promise<ArrayBuffer> {
  return (await storageClientFor(key)).file(key).arrayBuffer();
}
async function storagePresign(key: string): Promise<string> {
  return (await storageClientFor(key)).presign(key, { expiresIn: 300, method: "GET" });
}
async function storageDelete(key: string) {
  await s3.file(key).delete();
  if (legacyS3) await legacyS3.file(key).delete();
}

// Copies every attachment from the legacy bucket to the primary bucket,
// skipping ones already there with the same size. Safe to re-run.
async function migrateBucket() {
  if (!legacyS3) return { error: "No legacy bucket configured" };
  const rows = (await sql`SELECT file_key FROM incident_attachments`) as any[];
  const keys = new Set<string>(rows.map((r) => r.file_key));
  // Also pick up anything in the old bucket that isn't referenced in the DB.
  try {
    let token: string | undefined;
    do {
      const page: any = await legacyS3.list({ maxKeys: 1000, ...(token ? { continuationToken: token } : {}) });
      for (const o of page.contents || []) keys.add(o.key);
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
  } catch (err) {
    console.log(`Bucket migration: could not list legacy bucket: ${err}`);
  }
  let copied = 0, alreadyThere = 0, missingInLegacy = 0, failed = 0;
  const failures: string[] = [];
  for (const key of keys) {
    try {
      const src = legacyS3.file(key);
      if (!(await src.exists())) {
        if (await s3.file(key).exists()) alreadyThere++;
        else { missingInLegacy++; failures.push(`missing: ${key}`); }
        continue;
      }
      const srcSize = (await src.stat()).size;
      const dst = s3.file(key);
      if ((await dst.exists()) && (await dst.stat()).size === srcSize) { alreadyThere++; continue; }
      const stat = await src.stat();
      const buf = await src.arrayBuffer();
      await dst.write(buf, { type: (stat as any).type || "application/octet-stream" });
      if ((await dst.stat()).size !== srcSize) throw new Error("size mismatch after copy");
      copied++;
    } catch (err) {
      failed++;
      failures.push(`${key}: ${err}`);
    }
  }
  return { totalKeys: keys.size, copied, alreadyThere, missingInLegacy, failed, failures: failures.slice(0, 50) };
}

// JSON snapshot of every table, written to the primary bucket. Taken
// before the database region move as a safety copy.
async function snapshotDatabase() {
  const tables = [
    "users", "incidents", "incident_audit_log", "incident_attachments", "corrective_actions",
    "safety_alerts", "safety_alert_acks", "app_settings", "case_notes", "case_note_entries", "gdpr_log",
    "vehicles", "vdi_checks", "vehicle_defects", "vehicle_oos", "crew_members", "rota_shifts", "rota_shift_crew", "rota_events", "rota_event_resources", "rota_event_places", "rota_same_day_overrides", "ipc_audit_types", "ipc_audits", "ipc_actions", "gas_cylinders", "gas_movements", "equipment_defects", "risk_register", "risk_register_events", "assets", "asset_issues",
    "drug_bags", "drug_bag_movements", "drug_bag_events", "med_items", "med_batches", "med_movements",
    "meetings", "meeting_actions", "cd_drugs", "cd_entries",
    "datix_documents", "datix_events", "datix_trusts",
    "incident_deadline_alerts", "audit_log",
    "policies", "policy_versions", "policy_events", "incident_policies", "incident_merges",
    "compliance_types", "compliance_records", "compliance_exemptions", "compliance_events",
    "vacancies", "candidates", "candidate_checks", "candidate_events",
    "invoice_rates", "staff_invoices", "staff_invoice_lines", "staff_invoice_events",
  ];
  const out: Record<string, any[]> = {};
  for (const t of tables) out[t] = (await sql.unsafe(`SELECT * FROM ${t}`)) as any[];
  const key = `backups/db-snapshot-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  await s3.file(key).write(JSON.stringify(out), { type: "application/json" });
  return { key, counts: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length])) };
}

// Lists the database snapshots in the EU bucket, newest first.
async function listBackups() {
  const out: { key: string; size: number; takenAt: string }[] = [];
  let token: string | undefined;
  do {
    const page: any = await s3.list({ prefix: "backups/", maxKeys: 1000, ...(token ? { continuationToken: token } : {}) });
    for (const o of page.contents || []) {
      if (!String(o.key).endsWith(".json")) continue;
      const m = String(o.key).match(/db-snapshot-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
      const takenAt = m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : (o.lastModified || "");
      out.push({ key: o.key, size: o.size ?? 0, takenAt: String(takenAt) });
    }
    token = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (token);
  return out.sort((a, b) => (a.key < b.key ? 1 : -1));
}

// Proves a snapshot can be restored: loads it into a temporary schema shaped
// like the live tables, counts every table, then drops the temporary schema.
// The live tables are never written to.
async function restoreTest(key: string | null) {
  const errors: string[] = [];
  if (!key) {
    const list = await listBackups();
    if (!list.length) return { ok: false, key: "(none)", tables: [] as any[], errors: ["No backups found in the EU file store."] };
    key = list[0].key;
  }
  if (!/^backups\/[\w.-]+\.json$/.test(key)) return { ok: false, key, tables: [] as any[], errors: ["Not a backup file."] };
  const data = JSON.parse(await s3.file(key).text()) as Record<string, any[]>;
  const schema = `restore_test_${Date.now()}`;
  const tables: { table: string; inBackup: number; restored: number; ok: boolean }[] = [];
  try {
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    for (const [t, rows] of Object.entries(data)) {
      if (!/^[a-z_]+$/.test(t)) continue;
      let restored = 0;
      try {
        await sql.unsafe(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING DEFAULTS)`);
        const cols = ((await sql`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ${t}`) as any[]);
        const colTypes = new Map(cols.map((c) => [c.column_name, c.data_type]));
        for (let i = 0; i < rows.length; i += 200) {
          const chunk = rows.slice(i, i + 200).map((r) => {
            const o: Record<string, any> = {};
            for (const [k, v] of Object.entries(r)) {
              if (!colTypes.has(k)) continue;
              const ty = colTypes.get(k);
              o[k] = (ty === "json" || ty === "jsonb") && v !== null && typeof v !== "string" ? JSON.stringify(v) : v;
            }
            return o;
          });
          if (!chunk.length) continue;
          const names = Object.keys(chunk[0]);
          const params: any[] = [];
          const values = chunk.map((o) => "(" + names.map((n) => { params.push(o[n] ?? null); return "$" + params.length; }).join(",") + ")").join(",");
          await sql.unsafe(`INSERT INTO ${schema}.${t} (${names.map((n) => '"' + n + '"').join(",")}) VALUES ${values}`, params);
        }
        const [{ n }] = (await sql.unsafe(`SELECT COUNT(*)::int AS n FROM ${schema}.${t}`)) as any[];
        restored = n;
      } catch (err) {
        errors.push(`${t}: ${String(err).slice(0, 200)}`);
      }
      tables.push({ table: t, inBackup: rows.length, restored, ok: restored === rows.length });
    }
  } finally {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
  }
  return { ok: errors.length === 0 && tables.every((t) => t.ok), key, tables, errors };
}

// ---- Backups: jobs, schedule, restore, health (30 Nov 2026) ----
const SERVER_STARTED_AT = new Date();
let lastSweepAt: Date | null = null;
const VOLUME_SIZE_MB = Number(Bun.env.VOLUME_SIZE_MB) || 500;
async function startJob(kind: string, trigger: string, auth: any) {
  const [j] = await sql`INSERT INTO backup_jobs (kind, trigger, actor_id, actor_name) VALUES (${kind}, ${trigger}, ${auth?.sub ?? null}, ${auth?.name ?? (trigger === "scheduled" ? "Automatic" : null)}) RETURNING id`;
  return j.id as number;
}
async function finishJob(id: number, status: "OK" | "FAILED", f: { key?: string | null; size?: number | null; details?: string | null } = {}) {
  await sql`UPDATE backup_jobs SET finished_at = now(), status = ${status}, backup_key = ${f.key ?? null}, size_bytes = ${f.size ?? null}, details = ${f.details ?? null} WHERE id = ${id}`;
}
async function getBackupSettings() {
  const [r] = await sql`SELECT backup_auto, backup_keep_days FROM app_settings WHERE id = 1`;
  return { auto: r ? !!r.backup_auto : true, keepDays: r?.backup_keep_days ?? 30 };
}
async function runBackup(trigger: "manual" | "scheduled" | "pre-restore", auth: any) {
  const id = await startJob("BACKUP", trigger, auth);
  try {
    const r = await snapshotDatabase();
    const size = (await s3.file(r.key).stat()).size;
    const rows = Object.values(r.counts).reduce((a: number, b: any) => a + Number(b), 0);
    await finishJob(id, "OK", { key: r.key, size, details: `${Object.keys(r.counts).length} tables, ${rows} rows` });
    await logGdpr(auth, "DB_SNAPSHOT", `Database backup (${trigger}) written to EU bucket (${r.key})`);
    return { ok: true, key: r.key, size, counts: r.counts, jobId: id };
  } catch (err: any) {
    await finishJob(id, "FAILED", { details: String(err?.message || err).slice(0, 300) });
    return { ok: false, error: String(err?.message || err), jobId: id };
  }
}
// Deletes backups older than the keep period, always keeping the newest 3.
async function purgeOldBackups(auth: any, trigger: string) {
  const { keepDays } = await getBackupSettings();
  const list = await listBackups();
  const cutoff = Date.now() - keepDays * 86400000;
  const old = list.slice(3).filter((b) => new Date(b.takenAt).getTime() < cutoff);
  if (!old.length) return 0;
  const id = await startJob("PURGE", trigger, auth);
  let n = 0; const fails: string[] = [];
  for (const b of old) { try { await s3.file(b.key).delete(); n++; } catch (e) { fails.push(b.key); } }
  await finishJob(id, fails.length ? "FAILED" : "OK", { details: `${n} backup(s) older than ${keepDays} days deleted${fails.length ? `; ${fails.length} failed` : ""}` });
  await logGdpr(auth, "DB_SNAPSHOT_DELETED", `${n} backup(s) older than ${keepDays} days deleted (retention)`);
  return n;
}
// Called by the 15-minute sweep: one automatic backup a day, then tidy up.
async function maybeScheduledBackup() {
  const { auto } = await getBackupSettings();
  if (!auto) return "off";
  const [last] = await sql`SELECT started_at FROM backup_jobs WHERE kind = 'BACKUP' AND status IN ('OK', 'RUNNING') ORDER BY started_at DESC LIMIT 1`;
  if (last && Date.now() - new Date(last.started_at).getTime() < 23.5 * 3600 * 1000) return "not due";
  await runBackup("scheduled", null);
  await purgeOldBackups(null, "scheduled");
  return "done";
}
async function runRestoreTest(key: string | null, auth: any) {
  const id = await startJob("RESTORE_TEST", "manual", auth);
  try {
    const r = await restoreTest(key);
    await finishJob(id, r.ok ? "OK" : "FAILED", { key: r.key, details: r.ok ? `${r.tables.length} tables, ${r.tables.reduce((n: number, t: any) => n + t.restored, 0)} rows matched` : r.errors.slice(0, 3).join("; ") || "Row counts did not match" });
    await logGdpr(auth, "RESTORE_TEST", `Restore test of ${r.key}: ${r.ok ? "passed" : "FAILED"}`);
    return r;
  } catch (err: any) {
    await finishJob(id, "FAILED", { key, details: String(err?.message || err).slice(0, 300) });
    throw err;
  }
}

// Real restore. Replaces the operational records with the backup's, in one
// transaction (all or nothing), after taking a fresh backup first.
// Never deletes: controlled drugs register entries, the audit log or the data
// protection log (missing rows from the backup are added back). Staff
// accounts are updated/added from the backup; accounts created since are kept.
const RESTORE_REPLACE = [
  "app_settings", "datix_trusts", "vehicles", "incidents", "incident_attachments", "incident_audit_log",
  "incident_deadline_alerts", "corrective_actions", "safety_alerts", "safety_alert_acks", "case_notes",
  "case_note_entries", "vdi_checks", "vehicle_defects", "vehicle_oos", "crew_members", "rota_shifts", "rota_shift_crew", "rota_events", "rota_event_resources", "rota_event_places", "rota_same_day_overrides", "ipc_audit_types", "ipc_audits", "ipc_actions", "gas_cylinders", "gas_movements", "equipment_defects", "risk_register", "risk_register_events", "drug_bags", "drug_bag_movements", "drug_bag_events",
  "med_items", "med_batches", "med_movements", "meetings", "meeting_actions", "datix_documents", "datix_events",
  "assets", "asset_issues", "policies", "policy_versions", "policy_events", "incident_policies", "incident_merges",
  "compliance_types", "compliance_records", "compliance_exemptions", "compliance_events",
  "vacancies", "candidates", "candidate_checks", "candidate_events",
  "invoice_rates", "staff_invoices", "staff_invoice_lines", "staff_invoice_events",
];
async function restoreFromBackup(key: string, auth: any) {
  if (!/^backups\/[\w.-]+\.json$/.test(key)) throw new Error("Not a backup file.");
  const data = JSON.parse(await s3.file(key).text()) as Record<string, any[]>;
  if (!data || !Array.isArray(data.users) || !Array.isArray(data.incidents)) throw new Error("This file doesn't look like a Dynamo backup.");
  const jobId = await startJob("RESTORE", "manual", auth);
  const pre = await runBackup("pre-restore", auth);
  if (!pre.ok) { await finishJob(jobId, "FAILED", { key, details: "Stopped: the safety backup before restoring failed. Nothing was changed." }); throw new Error("The safety backup failed, so nothing was restored."); }
  const summary: Record<string, number> = {};
  try {
    await sql.begin(async (tx: any) => {
      const colsOf = async (t: string) => new Map(((await tx`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${t}`) as any[]).map((c: any) => [c.column_name, c.data_type]));
      const insertRows = async (t: string, rows: any[], conflict: string, nullCols: string[] = []) => {
        if (!rows?.length) return 0;
        const types = await colsOf(t);
        let n = 0;
        for (let i = 0; i < rows.length; i += 200) {
          const chunk = rows.slice(i, i + 200);
          const names = Object.keys(chunk[0]).filter((k) => types.has(k));
          const params: any[] = [];
          const values = chunk.map((r) => "(" + names.map((k) => {
            let v = nullCols.includes(k) ? null : r[k];
            const ty = types.get(k);
            if ((ty === "json" || ty === "jsonb") && v !== null && v !== undefined && typeof v !== "string") v = JSON.stringify(v);
            params.push(v ?? null); return "$" + params.length;
          }).join(",") + ")").join(",");
          const r = await tx.unsafe(`INSERT INTO ${t} (${names.map((k) => '"' + k + '"').join(",")}) VALUES ${values} ${conflict}`, params);
          n += (r as any).count ?? chunk.length;
        }
        return n;
      };
      const upsertAll = (t: string, rows: any[]) => {
        if (!rows?.length) return Promise.resolve(0);
        const names = Object.keys(rows[0]).filter((k) => k !== "id");
        return insertRows(t, rows, `ON CONFLICT (id) DO UPDATE SET ${names.map((k) => `"${k}" = EXCLUDED."${k}"`).join(", ")}`, t === "users" ? ["removed_by"] : []);
      };
      // 1. Staff accounts: update/add (self-reference set afterwards).
      summary.users = await upsertAll("users", data.users);
      for (const u of data.users) if (u.removed_by) await tx`UPDATE users SET removed_by = ${u.removed_by} WHERE id = ${u.id}`;
      // 2. Remove current operational records (children first).
      for (const t of [...RESTORE_REPLACE].reverse()) await tx.unsafe(`DELETE FROM ${t}`);
      // 3. Put the backup's records back (parents first).
      for (const t of RESTORE_REPLACE) {
        if (!Array.isArray(data[t])) continue;
        summary[t] = await insertRows(t, data[t], "", t === "incidents" ? ["related_incident_id", "merged_into_id"] : []);
      }
      for (const r of data.incidents || []) if (r.related_incident_id) await tx`UPDATE incidents SET related_incident_id = ${r.related_incident_id} WHERE id = ${r.id}`;
      for (const r of data.incidents || []) if (r.merged_into_id) await tx`UPDATE incidents SET merged_into_id = ${r.merged_into_id} WHERE id = ${r.id}`;
      // 4. Controlled drugs register: never deleted; add anything missing, relink incidents.
      if (Array.isArray(data.cd_drugs)) summary.cd_drugs = await upsertAll("cd_drugs", data.cd_drugs);
      if (Array.isArray(data.cd_entries)) {
        summary.cd_entries_added = await insertRows("cd_entries", data.cd_entries, "ON CONFLICT (id) DO NOTHING");
        for (const e of data.cd_entries) if (e.incident_id) await tx`UPDATE cd_entries SET incident_id = ${e.incident_id} WHERE id = ${e.id} AND incident_id IS NULL AND EXISTS (SELECT 1 FROM incidents WHERE id = ${e.incident_id})`;
      }
      // 5. Logs are append-only: only add rows the live log is missing.
      if (Array.isArray(data.gdpr_log)) summary.gdpr_log_added = await insertRows("gdpr_log", data.gdpr_log, "ON CONFLICT (id) DO NOTHING");
      if (Array.isArray(data.audit_log)) summary.audit_log_added = await insertRows("audit_log", data.audit_log, "ON CONFLICT (id) DO NOTHING");
      // 6. Make new records continue numbering after the restored ones.
      for (const t of ["users", ...RESTORE_REPLACE, "cd_drugs", "cd_entries", "gdpr_log", "audit_log"]) {
        await tx.unsafe(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${t}), 1), (SELECT COUNT(*) > 0 FROM ${t}))`);
      }
    });
  } catch (err: any) {
    await finishJob(jobId, "FAILED", { key, details: `Nothing was changed (rolled back): ${String(err?.message || err).slice(0, 250)}` });
    await logGdpr(auth, "RESTORE_FAILED", `Restore from ${key} failed and was rolled back: ${String(err?.message || err).slice(0, 200)}`);
    throw new Error(`The restore failed and nothing was changed: ${err?.message || err}`);
  }
  const total = Object.values(summary).reduce((a, b) => a + Number(b), 0);
  await finishJob(jobId, "OK", { key, details: `Restored ${total} rows. Safety backup taken first: ${pre.key}` });
  await logGdpr(auth, "DB_RESTORED", `Database restored from ${key} by ${auth?.name}; safety backup ${pre.key}; ${JSON.stringify(summary)}`);
  return { ok: true, key, safetyBackup: pre.key, summary };
}

// ---- System health (traffic lights) ----
type Light = "green" | "amber" | "red" | "grey";
const worst = (ls: Light[]): Light => (ls.includes("red") ? "red" : ls.includes("amber") ? "amber" : ls.every((l) => l === "grey") ? "grey" : "green");
function ago(d: Date | string | null) {
  if (!d) return "never";
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} hours ago` : `${Math.round(m / 1440)} days ago`;
}
async function backupStatus() {
  const [lastOk] = await sql`SELECT * FROM backup_jobs WHERE kind = 'BACKUP' AND status = 'OK' ORDER BY started_at DESC LIMIT 1`;
  const [lastAny] = await sql`SELECT * FROM backup_jobs WHERE kind = 'BACKUP' ORDER BY started_at DESC LIMIT 1`;
  const [lastTest] = await sql`SELECT * FROM backup_jobs WHERE kind = 'RESTORE_TEST' AND status <> 'RUNNING' ORDER BY started_at DESC LIMIT 1`;
  const settings = await getBackupSettings();
  const hrs = lastOk ? (Date.now() - new Date(lastOk.started_at).getTime()) / 3600000 : Infinity;
  const testDays = lastTest ? (Date.now() - new Date(lastTest.started_at).getTime()) / 86400000 : Infinity;
  const reasons: string[] = [];
  let light: Light = "green";
  if (!lastOk) { light = "red"; reasons.push("No successful backup yet"); }
  else if (hrs > 50) { light = "red"; reasons.push(`Last good backup ${ago(lastOk.started_at)}`); }
  else if (hrs > 26) { light = "amber"; reasons.push(`Last good backup ${ago(lastOk.started_at)}`); }
  if (lastAny && lastAny.status === "FAILED") { light = "red"; reasons.push(`Last backup FAILED ${ago(lastAny.started_at)}`); }
  if (!lastTest) { if (light === "green") light = "amber"; reasons.push("No restore test yet"); }
  else if (lastTest.status === "FAILED") { light = "red"; reasons.push("Last restore test FAILED"); }
  else if (testDays > 35) { if (light === "green") light = "amber"; reasons.push(`Last restore test ${ago(lastTest.started_at)} (do one monthly)`); }
  if (!settings.auto) { if (light === "green") light = "amber"; reasons.push("Automatic daily backups are switched off"); }
  if (!reasons.length) reasons.push(`Last backup ${ago(lastOk.started_at)}; restore test passed ${ago(lastTest.started_at)}`);
  return { light, reasons, lastOk, lastTest, settings };
}
// ---- Sign-in monitor ----
// Groups failed sign-ins per person. Kinds:
//  PASSWORD  wrong password (or account locked after too many);
//  CODE      the password was RIGHT but the two-factor code was wrong. Dynamo only
//            asks for the code after the password is accepted, so this means
//            whoever tried knew the password: if it wasn't the person, the
//            password is compromised and must be changed;
//  MICROSOFT a Microsoft sign-in that was refused.
async function securityClearedAt(): Promise<{ at: Date | null; by: string | null }> {
  const [r] = await sql`SELECT security_cleared_at, security_cleared_by FROM app_settings WHERE id = 1`;
  return { at: r?.security_cleared_at ? new Date(r.security_cleared_at) : null, by: r?.security_cleared_by || null };
}
async function signinMonitor(since: Date) {
  const rows = (await sql`
    SELECT a.actor_id, a.actor_name, a.path, a.status, a.details, a.ip, a.at, u.name AS user_name, u.email AS user_email, u.role AS user_role
    FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
    WHERE a.action = 'SIGN_IN_FAILED' AND a.at >= ${since}
    ORDER BY a.at DESC LIMIT 20000
  `) as any[];
  const people = new Map<string, any>();
  for (const r of rows) {
    if (r.path === "/api/auth/mfa/verify" && String(r.details || "").startsWith(MFA_EXPIRED_MSG)) continue; // timed out, not a wrong code
    const key = r.actor_id ? `u${r.actor_id}` : `e${String(r.actor_name || "unknown").toLowerCase()}`;
    let p = people.get(key);
    if (!p) {
      const attempted = String(r.actor_name || "").match(/^\(attempted: (.*)\)$/)?.[1] || null;
      p = { key, userId: r.actor_id, name: r.user_name || attempted || r.actor_name || "Unknown", email: r.user_email || attempted, role: r.user_role || null,
        knownAccount: !!r.actor_id, wrongPassword: 0, wrongCode: 0, microsoft: 0, lockouts: 0, lastFailure: r.at, firstFailure: r.at, ips: new Set<string>() };
      people.set(key, p);
    }
    if (r.path === "/api/auth/mfa/verify" || r.path === "/api/auth/mfa/enable") p.wrongCode++;
    else if (String(r.path || "").startsWith("/api/auth/microsoft")) p.microsoft++;
    else p.wrongPassword++;
    if (r.status === 429) p.lockouts++;
    if (r.ip) p.ips.add(r.ip);
    p.firstFailure = r.at;
  }
  const list = [...people.values()];
  // Last successful sign-in for each known account (was it them after all?).
  const ids = list.filter((p) => p.userId).map((p) => p.userId);
  const succ = ids.length ? ((await sql`SELECT actor_id, MAX(at) AS at FROM audit_log WHERE action = 'SIGN_IN' AND actor_id = ANY(${ids}) GROUP BY actor_id`) as any[]) : [];
  const succMap = new Map(succ.map((x) => [x.actor_id, x.at]));
  return list.map((p) => {
    const lastSuccess = succMap.get(p.userId) || null;
    const level = p.wrongCode >= 3 ? "red" : p.wrongCode > 0 || p.wrongPassword > 3 ? "amber" : "green";
    return { ...p, ips: [...p.ips].slice(0, 6), lastSuccess, signedInSince: !!(lastSuccess && new Date(lastSuccess) > new Date(p.lastFailure)), level, total: p.wrongPassword + p.wrongCode + p.microsoft };
  }).sort((a, b) => ({ red: 0, amber: 1, green: 2 } as any)[a.level] - ({ red: 0, amber: 1, green: 2 } as any)[b.level] || b.total - a.total);
}

async function systemHealth() {
  const checks: { key: string; title: string; light: Light; summary: string; detail?: string[] }[] = [];
  const up = Math.round((Date.now() - SERVER_STARTED_AT.getTime()) / 60000);
  checks.push({ key: "app", title: "Dynamo app", light: "green", summary: `Online · running ${up < 120 ? up + " min" : Math.round(up / 60) + " hours"}`, detail: [`Version ${String(Bun.env.RAILWAY_GIT_COMMIT_SHA || "local").slice(0, 7)}`, `Started ${SERVER_STARTED_AT.toISOString()}`, `Region ${Bun.env.RAILWAY_REPLICA_REGION || "Amsterdam (EU)"}`] });
  // Database
  try {
    const t0 = performance.now();
    const [{ size }] = await sql`SELECT pg_database_size(current_database())::bigint AS size`;
    const ms = Math.round(performance.now() - t0);
    const mb = Number(size) / 1048576, pct = (mb / VOLUME_SIZE_MB) * 100;
    checks.push({ key: "db", title: "Database", light: pct > 85 || ms > 1500 ? "red" : pct > 70 || ms > 500 ? "amber" : "green", summary: `Connected · ${mb.toFixed(0)} MB of ${VOLUME_SIZE_MB} MB (${pct.toFixed(0)}%) · ${ms} ms`, detail: ["Amber above 70% full, red above 85%: grow the Railway volume before it fills."] });
  } catch (e: any) { checks.push({ key: "db", title: "Database", light: "red", summary: `Not reachable: ${String(e?.message || e).slice(0, 120)}` }); }
  // File store
  try {
    const t0 = performance.now();
    let files = 0, bytes = 0, token: string | undefined;
    do { const page: any = await s3.list({ maxKeys: 1000, ...(token ? { continuationToken: token } : {}) }); for (const o of page.contents || []) { files++; bytes += o.size || 0; } token = page.isTruncated ? page.nextContinuationToken : undefined; } while (token && files < 20000);
    checks.push({ key: "files", title: "File store (photos, Datix, backups)", light: "green", summary: `Reachable · ${files} files · ${(bytes / 1048576).toFixed(1)} MB · ${Math.round(performance.now() - t0)} ms`, detail: ["Bucket dynamo-documents-eu, Amsterdam"] });
  } catch (e: any) { checks.push({ key: "files", title: "File store", light: "red", summary: `Not reachable: ${String(e?.message || e).slice(0, 120)}` }); }
  // Backups
  const b = await backupStatus();
  const list = await listBackups().catch(() => []);
  const newest = list[0];
  checks.push({ key: "backups", title: "Backups", light: b.light, summary: b.reasons[0], detail: [...b.reasons.slice(1), `${list.length} backups kept (${b.settings.keepDays} days)`, newest ? `Newest backup ${(newest.size / 1048576).toFixed(1)} MB` : "No backups"].concat(newest && newest.size > 50 * 1048576 ? ["Backups are getting large (over 50 MB): ask Claude to review"] : []) });
  // Security
  // Counted since the later of the last "clear down" and 7 days ago.
  const cleared = await securityClearedAt();
  const weekAgo = new Date(Date.now() - 7 * 86400000);
  const secSince = cleared.at && cleared.at > weekAgo ? cleared.at : weekAgo;
  const mon = await signinMonitor(secSince);
  const failed = mon.reduce((n, p) => n + p.total, 0);
  const codePeople = mon.filter((p) => p.wrongCode > 0);
  const passwordPeople = mon.filter((p) => p.wrongPassword > 3);
  const [{ refused }] = await sql`SELECT COUNT(*)::int AS refused FROM audit_log WHERE action = 'REFUSED' AND at >= ${secSince}`;
  const noMfa = (await sql`SELECT name FROM users WHERE active AND removed_at IS NULL AND totp_enabled_at IS NULL AND ms_oid IS NULL`) as any[];
  const admins = (await sql`SELECT COUNT(*)::int AS n FROM users WHERE role = 'ADMIN' AND active AND removed_at IS NULL`) as any[];
  const secLights: Light[] = [
    codePeople.some((p) => p.wrongCode >= 3) || failed > 50 ? "red" : codePeople.length || passwordPeople.length ? "amber" : "green",
    noMfa.length ? "amber" : "green", admins[0].n < 2 ? "amber" : "green",
  ];
  const sinceLabel = cleared.at && cleared.at > weekAgo ? `since cleared ${cleared.at.toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "short", timeStyle: "short" })}` : "in the last 7 days";
  checks.push({ key: "security", title: "Security", light: worst(secLights), summary: `${failed} failed sign-in${failed === 1 ? "" : "s"} and ${refused} refused request${refused === 1 ? "" : "s"} ${sinceLabel}`, detail: [
    ...codePeople.map((p) => `Right password, wrong two-factor code: ${p.name} (${p.wrongCode}×)${p.signedInSince ? ", signed in successfully since" : ""}. If it wasn't them, their password is known to someone else: change it`),
    ...passwordPeople.map((p) => `More than 3 wrong passwords: ${p.name} (${p.wrongPassword}×)`),
    noMfa.length ? `Not set up yet (no two-factor and no Microsoft sign-in): ${noMfa.map((u) => u.name).join(", ")}` : "Everyone has two-factor or Microsoft sign-in",
    admins[0].n < 2 ? "Only one admin: add a second admin as a backup" : `${admins[0].n} admins`,
    "Amber: one person with more than 3 wrong passwords, or any right-password-wrong-code. Red: 3+ wrong codes for one person, or over 50 failures. See the sign-in monitor below",
  ] });
  // Sign-in
  checks.push({ key: "signin", title: "Microsoft sign-in", light: MS_ENABLED ? "green" : "amber", summary: MS_ENABLED ? "Set up (Entra ID, MFA by Conditional Access)" : "Not set up", detail: MS_ENABLED ? ["Client secret expires about Nov 2028: renew before then (date in MyGlue)"] : [] });
  // Background jobs
  checks.push({ key: "jobs", title: "Background jobs", light: !lastSweepAt ? (up > 20 ? "red" : "grey") : Date.now() - lastSweepAt.getTime() > 40 * 60000 ? "red" : "green", summary: lastSweepAt ? `Deadline checks, retention and backups last ran ${ago(lastSweepAt)}` : "Not run yet since start-up (runs every 15 minutes)" });
  // Settings
  const r = await getRetentionSettings();
  const retentionSet = !!(r.incidentMonths || r.caseNoteMonths || r.inactiveStaffMonths || r.vdiMonths || r.medMonths || r.datixMonths || r.applicantMonths);
  const contactSet = !!(PRIVACY.contactEmail);
  try {
    const ps = await policySummary();
    checks.push({ key: "policies", title: "Policy Centre", light: !ps.total ? "grey" : ps.overdue.length ? "amber" : "green",
      summary: !ps.total ? "No policies yet" : `${ps.published} of ${ps.total} published · ${ps.overdue.length} review${ps.overdue.length === 1 ? "" : "s"} overdue · ${ps.pending.length} awaiting approval`,
      detail: [...ps.overdue.slice(0, 5).map((p) => `Review overdue: ${p.title}`), ...(ps.dueSoon.length ? [`${ps.dueSoon.length} due for review in the next 30 days`] : [])] });
  } catch {}
  try {
    const cs = await complianceSummary();
    checks.push({ key: "compliance", title: "Compliance Centre", light: !cs.people ? "grey" : cs.expired ? "red" : (cs.dueSoon || cs.missing) ? "amber" : "green",
      summary: `${cs.expired} expired · ${cs.dueSoon} due in 30 days · ${cs.missing} missing`,
      detail: [...cs.attention.slice(0, 5).map((a: any) => `${a.name}: ${a.type} ${a.status === "EXPIRED" ? "expired" : "due"} ${a.expiryDate ? a.expiryDate.split("-").reverse().join("/") : ""}`), "Red if anything has expired; amber if due within 30 days or missing"] });
  } catch {}
  checks.push({ key: "settings", title: "Data protection settings", light: retentionSet && contactSet ? "green" : "amber", summary: `${retentionSet ? "Retention periods set" : "Retention periods not set"} · ${contactSet ? "privacy contact set" : "privacy contact details missing"}`, detail: ["Set retention on the data protection page (/gdpr) and privacy contact details in Railway"] });
  return { overall: worst(checks.map((c) => c.light)), checkedAt: new Date().toISOString(), checks };
}

const RESEND_API_KEY = Bun.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL = Bun.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

// ---- Email sending (30 Nov 2026) ----
// Preferred: MES's own Microsoft 365, sending from one mailbox (MAIL_FROM) via
// Microsoft Graph with the same Entra app as Sign in with Microsoft. Exchange
// limits that app to the one mailbox (RBAC for Applications), so it can't
// read or send as anyone else. Resend is kept only as a fallback.
const MAIL_FROM = (Bun.env.MAIL_FROM || "").trim();
const MAIL_FROM_NAME = (Bun.env.MAIL_FROM_NAME || "Dynamo").trim();
const GRAPH_BASE = (Bun.env.MS_GRAPH_BASE || "https://graph.microsoft.com").replace(/\/$/, "");
function mailProvider(): "microsoft" | "resend" | null {
  if (MAIL_FROM && Bun.env.MS_TENANT_ID && Bun.env.MS_CLIENT_ID && Bun.env.MS_CLIENT_SECRET) return "microsoft";
  if (RESEND_API_KEY) return "resend";
  return null;
}
function mailFromAddress() { return mailProvider() === "microsoft" ? MAIL_FROM : mailProvider() === "resend" ? RESEND_FROM_EMAIL : null; }
let graphTokenCache: { token: string; exp: number } | null = null;
async function getGraphToken(): Promise<string> {
  if (graphTokenCache && graphTokenCache.exp > Date.now() + 60000) return graphTokenCache.token;
  const authority = (Bun.env.MS_AUTHORITY_BASE || "https://login.microsoftonline.com").replace(/\/$/, "");
  const res = await fetch(`${authority}/${Bun.env.MS_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Bun.env.MS_CLIENT_ID!, client_secret: Bun.env.MS_CLIENT_SECRET!, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Microsoft refused the email sign-in (${j.error || res.status})`);
  graphTokenCache = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
  return j.access_token;
}
let lastMailResult: { ok: boolean; at: string; error?: string } | null = null;
// Never throws. Every attempt is written to the audit log (who to, subject,
// kind, result) but never the message body.
async function sendMail(opts: { to: string[]; subject: string; text: string; html: string; kind: string; actor?: any }): Promise<{ ok: boolean; error?: string }> {
  const to = [...new Set(opts.to.map((e) => String(e || "").trim()).filter((e) => /.+@.+\..+/.test(e)))];
  if (!to.length) return { ok: false, error: "No email address" };
  const provider = mailProvider();
  let result: { ok: boolean; error?: string };
  if (!provider) {
    console.log(`Skipping ${opts.kind} email "${opts.subject}": email sending isn't set up`);
    return { ok: false, error: "Email sending isn't set up yet" };
  }
  try {
    if (provider === "microsoft") {
      const token = await getGraphToken();
      const res = await fetch(`${GRAPH_BASE}/v1.0/users/${encodeURIComponent(MAIL_FROM)}/sendMail`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            subject: opts.subject,
            body: { contentType: "HTML", content: opts.html },
            toRecipients: to.map((address) => ({ emailAddress: { address } })),
          },
          saveToSentItems: true,
        }),
      });
      if (res.status === 401) graphTokenCache = null;
      result = res.ok ? { ok: true } : { ok: false, error: `Microsoft 365 refused the email (${res.status}${res.status === 403 ? ": Dynamo isn't allowed to send from " + MAIL_FROM + " yet" : ""})` };
      if (!res.ok) console.log(`Email "${opts.subject}" failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    } else {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: `${MAIL_FROM_NAME} <${RESEND_FROM_EMAIL}>`, to, subject: opts.subject, text: opts.text, html: opts.html }),
      });
      result = res.ok ? { ok: true } : { ok: false, error: `Email service refused the email (${res.status})` };
    }
  } catch (err: any) {
    console.log(`Email "${opts.subject}" threw: ${err}`);
    result = { ok: false, error: String(err?.message || err) };
  }
  lastMailResult = { ok: result.ok, at: new Date().toISOString(), error: result.error };
  writeAudit({
    actorId: opts.actor?.sub ?? null, actorName: opts.actor?.name ?? "Dynamo (automatic)", actorRole: opts.actor?.role ?? null,
    action: result.ok ? "EMAIL_SENT" : "EMAIL_FAILED", section: "email", recordType: opts.kind,
    details: `${opts.kind}: "${opts.subject}" to ${to.join(", ")}${result.ok ? "" : " — " + result.error}`,
  });
  return result;
}
function emailShell(inner: string) {
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1d1b;max-width:600px">${inner}` +
    `<p style="color:#777;font-size:12px;margin-top:24px">Sent automatically by Dynamo, Medical Emergency Solutions. Please don't reply to this email.</p></div>`;
}

// Fire-and-forget style helper: never throws, so a broken email provider can
// never block an incident report from being saved.
async function sendIncidentAckEmail(toEmail: string, ref: string, occurredAt: string) {
  const occurredDate = new Date(occurredAt);
  const occurredLabel = isNaN(occurredDate.getTime())
    ? occurredAt
    : occurredDate.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
  await sendMail({
    to: [toEmail], kind: "Incident report receipt",
    subject: `Incident report received — ${ref}`,
    text:
      `Thank you — your incident report has been received.\n\n` +
      `Reference: ${ref}\n` +
      `Date/time of incident: ${occurredLabel}\n\n` +
      `Please quote this reference in any follow-up correspondence. ` +
      `A manager will review the report and be in touch if further information is needed.\n\n` +
      `This is an automated acknowledgement — please do not reply to this email.`,
    html: emailShell(
      `<p>Thank you &mdash; your incident report has been received.</p>` +
      `<p><strong>Reference:</strong> ${escapeHtml(ref)}<br/>` +
      `<strong>Date/time of incident:</strong> ${escapeHtml(occurredLabel)}</p>` +
      `<p>Please quote this reference in any follow-up correspondence. A manager will review the report and be in touch if further information is needed.</p>`),
  });
}

// Alert email to a list of staff addresses (high severity, urgent QR report,
// overdue escalation, regulatory deadlines, weekly summary). Never throws.
// Returns true only if the email was accepted, so callers that record
// "alert sent" can retry later when email wasn't available.
async function sendAlertEmail(toEmails: string[], subject: string, text: string, html: string, kind = "Alert"): Promise<boolean> {
  const r = await sendMail({ to: toEmails, subject, text, html: emailShell(html), kind });
  return r.ok;
}

// Invite / password reset link by email.
async function emailAccountLink(target: { name: string; email: string }, link: { url: string; expiresAt: any; purpose: string }, auth: any, origin: string) {
  const until = new Date(link.expiresAt).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  const invite = link.purpose === "INVITE";
  const name = escapeHtml(target.name || "");
  const subject = invite ? "Your Dynamo account" : "Reset your Dynamo password";
  const text = invite
    ? `Hi ${target.name},\n\nYou've been given an account on Dynamo, the MES clinical governance system.\n\nOpen this link to set your password (it works once and expires ${until}):\n${link.url}\n\nAfter that, sign in at ${origin} and set up two-factor sign-in with an authenticator app (for example Microsoft Authenticator), or use Sign in with Microsoft.\n`
    : `Hi ${target.name},\n\nHere is your link to set a new Dynamo password (it works once and expires ${until}):\n${link.url}\n\nYour two-factor sign-in stays the same. If you didn't ask for this, tell your manager.\n`;
  const html = invite
    ? `<p>Hi ${name},</p><p>You've been given an account on <strong>Dynamo</strong>, the MES clinical governance system.</p>` +
      `<p><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">Set your password</a></p>` +
      `<p>The link works once and expires <strong>${escapeHtml(until)}</strong>.</p>` +
      `<p>After that, sign in at <a href="${escapeHtml(origin)}">${escapeHtml(origin)}</a> and set up two-factor sign-in with an authenticator app (for example Microsoft Authenticator), or use <strong>Sign in with Microsoft</strong>.</p>`
    : `<p>Hi ${name},</p><p>Here is your link to set a new Dynamo password.</p>` +
      `<p><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">Set a new password</a></p>` +
      `<p>The link works once and expires <strong>${escapeHtml(until)}</strong>. Your two-factor sign-in stays the same. If you didn't ask for this, tell your manager.</p>`;
  return await sendMail({ to: [target.email], subject, text, html: emailShell(html), kind: invite ? "Invite" : "Password reset", actor: auth });
}

// Weekly summary: Mondays from 07:00 UK time, once a week, when switched on.
function londonNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday as string, hour: Number(parts.hour) };
}
async function maybeWeeklyDigest() {
  if (!mailProvider()) return "email not set up";
  const [st] = await sql`SELECT digest_auto, digest_last_sent_at FROM app_settings WHERE id = 1`;
  if (!st || st.digest_auto === false) return "off";
  const { weekday, hour } = londonNow();
  if (weekday !== "Mon" || hour < 7) return "not due";
  if (st.digest_last_sent_at && Date.now() - new Date(st.digest_last_sent_at).getTime() < 5 * 86400000) return "already sent";
  const r = await runDigest();
  if (r.emailSent) await sql`UPDATE app_settings SET digest_last_sent_at = now() WHERE id = 1`;
  return r.emailSent ? `sent to ${r.recipientCount}` : "failed";
}

async function getMgrAndAdminEmails(): Promise<string[]> {
  const rows = await sql`SELECT email FROM users WHERE active = TRUE AND role IN ('ADMIN', 'MANAGER')`;
  return rows.map((r: any) => r.email).filter(Boolean);
}

// Admins, plus managers who have the Safety & Compliance section (the people
// who can open the incident).
async function getIncidentAlertEmails(): Promise<string[]> {
  const rows = await sql`SELECT email FROM users WHERE active = TRUE AND (role = 'ADMIN' OR (role = 'MANAGER' AND 'safety' = ANY(menu_access)))`;
  return rows.map((r: any) => r.email).filter(Boolean);
}

// "New incident reported" email for every new report (QR form or in Dynamo),
// unless an URGENT / HIGH-severity alert has already gone for it. Never
// includes the description. Can be switched off in Settings → Emails.
async function notifyNewIncident(o: { ref: string; category: string | null; location: string | null; occurredAt: any; via: string; origin: string; exclude?: string | null }) {
  const [st] = await sql`SELECT new_incident_emails FROM app_settings WHERE id = 1`;
  if (st && st.new_incident_emails === false) return false;
  const emails = (await getIncidentAlertEmails()).filter((e) => !o.exclude || e.toLowerCase() !== o.exclude.toLowerCase());
  if (!emails.length) return false;
  const cat = o.category ? CATEGORY_LABEL_MAP[o.category] || o.category : "Not specified";
  const d = new Date(o.occurredAt);
  const when = isNaN(d.getTime()) ? String(o.occurredAt || "") : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
  const link = `${o.origin}/incidents`;
  return await sendAlertEmail(
    emails,
    `New incident reported — ${o.ref}`,
    `A new incident has been reported.

Reference: ${o.ref}
Category: ${cat}
Location: ${o.location || "Not specified"}
` +
      `When it happened: ${when}
Reported: ${o.via}

Open Dynamo to read the report and choose the investigator:
${link}`,
    `<p>A new incident has been reported.</p>` +
      `<p><strong>Reference:</strong> ${escapeHtml(o.ref)}<br/><strong>Category:</strong> ${escapeHtml(cat)}<br/>` +
      `<strong>Location:</strong> ${escapeHtml(o.location || "Not specified")}<br/><strong>When it happened:</strong> ${escapeHtml(when)}<br/>` +
      `<strong>Reported:</strong> ${escapeHtml(o.via)}</p>` +
      `<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">Open Incident Reports</a></p>` +
      `<p>The description isn't included in emails; read it in Dynamo.</p>`,
    "New incident"
  );
}

async function notifyHighSeverityIncident(ref: string, category: string | null, location: string | null, _description: string) {
  const emails = await getMgrAndAdminEmails();
  // Data minimisation: the incident description can contain patient health
  // information, so it is no longer copied into emails (which pass through a
  // third-party provider and sit in inboxes). Managers read it in Dynamo.
  const snippet = "Open the incident in Dynamo to read the full report.";
  ref = String(ref); category = category && escapeHtml(category); location = location && escapeHtml(location);
  await sendAlertEmail(
    emails,
    `HIGH/CRITICAL severity incident logged — ${ref}`,
    `A high-severity incident has just been reported.\n\n` +
      `Reference: ${ref}\n` +
      `Category: ${category || "Not specified"}\n` +
      `Location: ${location || "Not specified"}\n\n` +
      `${snippet}\n\n` +
      `Please review it in Dynamo as soon as possible.`,
    `<p>A high-severity incident has just been reported.</p>` +
      `<p><strong>Reference:</strong> ${ref}<br/>` +
      `<strong>Category:</strong> ${category || "Not specified"}<br/>` +
      `<strong>Location:</strong> ${location || "Not specified"}</p>` +
      `<p>${snippet}</p>` +
      `<p>Please review it in Dynamo as soon as possible.</p>`
  );
}

// Sent for QR-form reports where the reporter said someone was hurt or it is
// a safeguarding concern, or the category is safeguarding / violence. The
// public form can't set severity (no login), so this is how a serious report
// reaches managers immediately.
async function notifyUrgentPublicReport(ref: string, category: string | null, location: string | null, reasons: string[]) {
  const emails = await getMgrAndAdminEmails();
  const cat = category ? CATEGORY_LABEL_MAP[category] || category : "Not specified";
  return await sendAlertEmail(
    emails,
    `URGENT: incident reported via QR form — ${ref}`,
    `An incident has been reported through the QR form that needs prompt review.\n\n` +
      `Reference: ${ref}\nCategory: ${cat}\nLocation: ${location || "Not specified"}\n` +
      `Why this was flagged: ${reasons.join("; ")}\n\n` +
      `Open the incident in Dynamo to read the full report, set the severity and harm level, and choose the investigator.`,
    `<p>An incident has been reported through the QR form that needs prompt review.</p>` +
      `<p><strong>Reference:</strong> ${escapeHtml(ref)}<br/><strong>Category:</strong> ${escapeHtml(cat)}<br/>` +
      `<strong>Location:</strong> ${escapeHtml(location || "Not specified")}<br/>` +
      `<strong>Why this was flagged:</strong> ${escapeHtml(reasons.join("; "))}</p>` +
      `<p>Open the incident in Dynamo to read the full report, set the severity and harm level, and choose the investigator.</p>`
  );
}

async function notifyBreachedIncident(ref: string, category: string | null, hoursOverdue: number) {
  const emails = await getMgrAndAdminEmails();
  const daysOverdue = Math.floor(hoursOverdue / 24);
  return await sendAlertEmail(
    emails,
    `ESCALATION: response overdue — ${ref}`,
    `Incident ${ref} has missed its response deadline by more than ${ESCALATION_BREACH_HOURS} hours ` +
      `(roughly ${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue) and no one has actioned it yet.\n\n` +
      `Category: ${category || "Not specified"}\n\n` +
      `Please review and assign it in Dynamo.`,
    `<p>Incident <strong>${ref}</strong> has missed its response deadline by more than ${ESCALATION_BREACH_HOURS} hours ` +
      `(roughly ${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue) and no one has actioned it yet.</p>` +
      `<p><strong>Category:</strong> ${category || "Not specified"}</p>` +
      `<p>Please review and assign it in Dynamo.</p>`
  );
}

const DIGEST_SECRET = Bun.env.DIGEST_SECRET;

// Weekly summary email — composes counts + lists and sends them to every
// active manager/admin. Like the other alert emails this never throws.
async function runDigest(): Promise<{ recipientCount: number; emailSent: boolean }> {
  const daysToRespond = await getDaysToRespond();
  const hoursToAllocate = await getHoursToAllocate();
  const incidentRows = await sql`SELECT * FROM incidents`;
  const incidents = (incidentRows as any[]).map((r) => serializeIncident(r, daysToRespond, hoursToAllocate));
  const openIncidents = incidents.filter((i) => i.status !== "CLOSED");
  const overdueIncidents = incidents.filter((i) => i.responseStatus === "RED");
  const riddor = incidents.filter((i) => i.riddorReportable && i.status !== "CLOSED");
  const cqc = incidents.filter((i) => i.cqcNotifiable && i.status !== "CLOSED");
  const openInc = incidents.filter((i) => i.status !== "CLOSED");
  const riddorOverdue = openInc.filter((i) => i.compliance.riddor?.state === "RED");
  const cqcOutstanding = openInc.filter((i) => i.compliance.cqc && i.compliance.cqc.state !== "DONE");
  const candourOutstanding = openInc.filter((i) =>
    ["DECISION_NEEDED", "RED", "AMBER", "GREEN", "AWAITING_FINDINGS"].includes(i.compliance.candour?.state)
  );
  const weekAgo = new Date(Date.now() - 7 * 86400000);
  const newThisWeek = incidents.filter((i) => new Date(i.createdAt) >= weekAgo);

  const overdueActions = await sql`
    SELECT ca.*, i.ref AS incident_ref FROM corrective_actions ca
    JOIN incidents i ON i.id = ca.incident_id
    WHERE ca.status <> 'DONE' AND ca.due_date IS NOT NULL AND ca.due_date < CURRENT_DATE
    ORDER BY ca.due_date ASC
  `;

  const [{ count: unackedAlerts }] = await sql`
    SELECT COUNT(*) AS count FROM safety_alerts WHERE active = TRUE
  `;

  const lines = [
    `New incidents this week: ${newThisWeek.length}`,
    `Currently open: ${openIncidents.length}`,
    `Overdue response: ${overdueIncidents.length}`,
    `RIDDOR reportable (open): ${riddor.length}`,
    `CQC notifiable (open): ${cqc.length}`,
    `RIDDOR reports overdue: ${riddorOverdue.length}`,
    `CQC notifications not yet sent: ${cqcOutstanding.length}`,
    `Duty of candour outstanding: ${candourOutstanding.length}`,
    ...(await (async () => {
      try {
        const st = await medStoreSummary();
        return [
          `Medicines below minimum stock: ${st.lowStock} (out of stock: ${st.outOfStock})`,
          `Medicine batches expired: ${st.expiredBatches} (expiring in 30 days: ${st.expiringSoonBatches})`,
        ];
      } catch { return []; }
    })()),
    `Overdue corrective actions: ${overdueActions.length}`,
    `Active safety alerts: ${unackedAlerts}`,
    ...(await (async () => {
      try {
        const ps = await policySummary();
        if (!ps.total) return [];
        return [
          `Policy reviews overdue: ${ps.overdue.length}${ps.overdue.length ? " (" + ps.overdue.slice(0, 5).map((p) => p.title).join(", ") + ")" : ""}`,
          `Policies due for review in 30 days: ${ps.dueSoon.length}`,
          `Policy versions awaiting approval: ${ps.pending.length}`,
        ];
      } catch { return []; }
    })()),
    ...(await (async () => {
      try {
        const cs = await complianceSummary();
        const rs = await recruitmentSummary();
        return [
          `Compliance: ${cs.expired} expired, ${cs.dueSoon} due in 30 days, ${cs.missing} missing`,
          `Recruitment: ${rs.openVacancies} open vacancies, ${rs.newApplicants} new applicants, ${rs.interviewsThisWeek} interviews in the next 7 days`,
        ];
      } catch { return []; }
    })()),
  ];
  const listBlock = (label: string, rows: any[]) =>
    rows.length ? `\n${label}:\n` + rows.map((r: any) => `  - ${r.ref}${r.category ? " (" + incidentCategoryLabel(r) + ")" : ""}`).join("\n") : "";

  const text =
    `Weekly Dynamo incident summary\n\n` +
    lines.join("\n") +
    listBlock("Overdue incidents", overdueIncidents) +
    listBlock("RIDDOR reportable", riddor) +
    listBlock("CQC notifiable", cqc) +
    listBlock("RIDDOR reports overdue", riddorOverdue) +
    listBlock("CQC notifications not yet sent", cqcOutstanding) +
    listBlock("Duty of candour outstanding", candourOutstanding) +
    (overdueActions.length
      ? `\nOverdue corrective actions:\n` + (overdueActions as any[]).map((a) => `  - ${a.incident_ref}: ${a.description}`).join("\n")
      : "") +
    `\n\nOpen Dynamo to review in full.`;

  const html =
    `<h2>Weekly Dynamo incident summary</h2><ul>` +
    lines.map((l) => `<li>${l}</li>`).join("") +
    `</ul>` +
    (overdueIncidents.length
      ? `<p><strong>Overdue incidents:</strong> ${overdueIncidents.map((i) => i.ref).join(", ")}</p>`
      : "") +
    (overdueActions.length
      ? `<p><strong>Overdue corrective actions:</strong> ${(overdueActions as any[]).map((a) => `${escapeHtml(a.incident_ref)}: ${escapeHtml(a.description)}`).join("; ")}</p>`
      : "");

  const emails = await getMgrAndAdminEmails();
  const sent = await sendAlertEmail(emails, `Dynamo weekly summary — ${new Date().toLocaleDateString("en-GB", { timeZone: "Europe/London" })}`, text, html, "Weekly summary");
  return { recipientCount: emails.length, emailSent: sent };
}

// Opportunistic escalation sweep: there's no background job runner in this
// deployment, so instead of a cron we check for breached, unescalated
// incidents whenever a manager/admin loads the incidents list (the normal
// path through which the app is used). Each incident is only escalated once
// (escalated_at is set immediately after sending).
async function escalateBreachedIncidents() {
  const daysToRespond = await getDaysToRespond();
  const candidates = await sql`
    SELECT id, ref, category, category_other, occurred_at FROM incidents
    WHERE status <> 'CLOSED' AND escalated_at IS NULL
  `;
  for (const row of candidates as any[]) {
    const hoursLeft = hoursUntilDeadline(row.occurred_at, daysToRespond);
    const hoursOverdue = -hoursLeft;
    if (hoursOverdue >= ESCALATION_BREACH_HOURS) {
      // Only mark as escalated once the email has actually gone, so an
      // unavailable email provider doesn't silently swallow escalations.
      if (await notifyBreachedIncident(row.ref, incidentCategoryLabel(row) || null, hoursOverdue)) {
        await sql`UPDATE incidents SET escalated_at = now() WHERE id = ${row.id}`;
      }
    }
  }
}

// The screens live in the repo as frontend.html (since 9 Oct 2026). The old
// copies kept in Railway variables (DYNAMO_HTML_B64_*, FRONTEND_B64_*) are no
// longer read, so those leftover variables can be deleted.
const FRONTEND_FILE = `${import.meta.dir}/frontend.html`;
if (!(await Bun.file(FRONTEND_FILE).exists())) throw new Error("frontend.html is missing from the deployment");
const INDEX_HTML_RAW = await Bun.file(FRONTEND_FILE).text();
const GUIDE_FILE = `${import.meta.dir}/guide.html`;
const GUIDE_HTML: string | null = (await Bun.file(GUIDE_FILE).exists()) ? await Bun.file(GUIDE_FILE).text() : null;
console.log(`Frontend: using frontend.html from the repo (${INDEX_HTML_RAW.length} chars)`);

async function ensureSchema() {
  // Older deploy attempts may have left behind tables with an incompatible
  // schema (e.g. no auto-incrementing id). Drop and recreate cleanly.
  const [{ exists: needsReset }] = await sql`
    SELECT NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'id' AND column_default IS NOT NULL
    ) AS exists
  `;
  if (needsReset) {
    await sql`DROP TABLE IF EXISTS users CASCADE`;
  }

  // One-time cutover: this app was previously a full rota/HR system. It has
  // been reduced to Incident Reporting only, so every other module's tables
  // (and the data in them) are dropped permanently.
  await sql`DROP TABLE IF EXISTS shift_crew CASCADE`;
  await sql`DROP TABLE IF EXISTS shifts CASCADE`;
  await sql`DROP TABLE IF EXISTS policy_acks CASCADE`;
  // (the old rota "policies" table was dropped here too; that name is now
  // used by the Policy Centre (Dec 2026), so it must never be dropped again.)
  await sql`DROP TABLE IF EXISTS recognitions CASCADE`;
  await sql`DROP TABLE IF EXISTS newsroom_posts CASCADE`;
  await sql`DROP TABLE IF EXISTS documents CASCADE`;
  // (vehicles / vdi_checks were dropped here too; those names are now used by
  // Fleet Management, so they are no longer dropped.)
  await sql`DROP TABLE IF EXISTS event_resource_crew CASCADE`;
  await sql`DROP TABLE IF EXISTS event_resources CASCADE`;
  await sql`DROP TABLE IF EXISTS events CASCADE`;
  // (the old rota "compliance_records" table was dropped here too; that name is
  // now used by the Compliance Centre (Dec 2026), so it must never be dropped.)
  await sql`DROP TABLE IF EXISTS onboarding_checks CASCADE`;

  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      phone TEXT,
      role TEXT NOT NULL DEFAULT 'MANAGER',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMPTZ`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMPTZ`;
  // Two-factor sign-in (authenticator app). Secrets are stored encrypted;
  // recovery codes only as SHA-256 hashes.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret TEXT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMPTZ`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery_hashes JSONB`;
  // Datix access: only these staff (at most DATIX_MAX_AUTHORISED) can open
  // Datix documents. datix_role is shown on the Staff page (e.g. Director).
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS datix_access BOOLEAN NOT NULL DEFAULT FALSE`;
  // HR access (1 Dec 2026): can see DBS details and applicants' CVs. Max HR_MAX_AUTHORISED.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS hr_access BOOLEAN NOT NULL DEFAULT FALSE`;
  // Sidebar sections a manager may use (admins always have every section). Empty = none.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS menu_access TEXT[] NOT NULL DEFAULT '{}'`;
  // Microsoft (Entra ID) account linked on first "Sign in with Microsoft".
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS ms_oid TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS users_ms_oid ON users (ms_oid) WHERE ms_oid IS NOT NULL`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS datix_role TEXT`;
  // "Remove" on the Staff page keeps the account (so records still show who
  // did what) but signs the person out and lists them under Removed.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS removed_by INTEGER REFERENCES users(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ`;
  // Accounts that were already inactive before this column existed start
  // their retention clock now.
  await sql`UPDATE users SET deactivated_at = now() WHERE active = FALSE AND deactivated_at IS NULL`;

  await sql`
    CREATE TABLE IF NOT EXISTS incidents (
      id SERIAL PRIMARY KEY,
      ref TEXT UNIQUE NOT NULL,
      reported_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      location TEXT,
      severity TEXT NOT NULL DEFAULT 'LOW',
      description TEXT NOT NULL,
      people_involved TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      admin_notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS category TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cad_ref TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS call_sign TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS crew_names TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS notified_by TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS date_sent_to_manager DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS info_request_by DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS completed_response_date DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS outcome TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS recommendations TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS lessons_learnt TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS signature_name TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS investigator_name TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS designation TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS sign_off_date DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS responsible_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS on_call_manager_informed BOOLEAN`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS on_call_manager_name TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS on_call_manager_called_at TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS vehicle_reg TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reporter_email TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS riddor_reportable BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cqc_notifiable BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS related_incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS is_anonymous BOOLEAN NOT NULL DEFAULT FALSE`;
  // Merging (3 Dec 2026): a duplicate incident is merged into the one kept.
  // The duplicate stays (closed, read-only) and points at the kept incident.
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS merged_into_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS merged_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS incident_merges (
      id SERIAL PRIMARY KEY,
      target_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      source_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      moved JSONB NOT NULL DEFAULT '{}'::jsonb,
      previous JSONB NOT NULL DEFAULT '{}'::jsonb,
      merged_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      merged_by_name TEXT,
      merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      undone_at TIMESTAMPTZ,
      undone_by_name TEXT
    )
  `;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS likelihood TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS impact TEXT`;

  // ---- Regulatory compliance (duty of candour, RIDDOR, CQC) ----
  // Answer to "Was anyone hurt, or is this a safeguarding concern?" on the
  // public QR form. Not trusted as a severity (no login) but it does alert
  // managers straight away.
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS harm_reported BOOLEAN`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS category_other TEXT`;
  // Duty of candour (Regulation 20). harm_level uses the regulation's own
  // scale, kept separate from the LOW–CRITICAL risk severity.
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS harm_level TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_notifiable TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_decided_by TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_decided_at TIMESTAMPTZ`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_verbal_at DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_apology BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_written_at DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_findings_shared_at DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS doc_notes TEXT`;
  // RIDDOR: type sets the deadline (10 days, or 15 for over-7-day injuries).
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS riddor_type TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS riddor_submitted_at DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS riddor_hse_ref TEXT`;
  // CQC statutory notification ("without delay"): clock starts when flagged.
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cqc_type TEXT`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cqc_flagged_at TIMESTAMPTZ`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cqc_submitted_at DATE`;
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cqc_ref TEXT`;
  await sql`UPDATE incidents SET cqc_flagged_at = created_at WHERE cqc_notifiable = TRUE AND cqc_flagged_at IS NULL`;
  // One row per deadline alert sent, so each "due soon" / "overdue" email
  // goes out once per incident.
  await sql`
    CREATE TABLE IF NOT EXISTS incident_deadline_alerts (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      stage TEXT NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (incident_id, kind, stage)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS incident_audit_log (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      details TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS incident_attachments (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'PHOTO',
      file_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS corrective_actions (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      due_date DATE,
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS safety_alerts (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      active BOOLEAN NOT NULL DEFAULT TRUE
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS safety_alert_acks (
      id SERIAL PRIMARY KEY,
      alert_id INTEGER NOT NULL REFERENCES safety_alerts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (alert_id, user_id)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      days_to_respond INTEGER NOT NULL DEFAULT 5,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS hours_to_allocate INTEGER NOT NULL DEFAULT 24`;
  // Backups (30 Nov 2026): automatic daily backup on/off and how long to keep them.
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS backup_auto BOOLEAN NOT NULL DEFAULT TRUE`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS backup_keep_days INTEGER NOT NULL DEFAULT 30`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS digest_auto BOOLEAN NOT NULL DEFAULT TRUE`;
  // Email managers about every new incident report (3 Dec 2026).
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS new_incident_emails BOOLEAN NOT NULL DEFAULT TRUE`;
  // Rota compliance check on/off (10 Dec 2026, Darren: on hold for now, so it starts off).
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS rota_compliance_check BOOLEAN NOT NULL DEFAULT FALSE`;
  // Golden rule 1 (10 Dec 2026): maximum hours in any N days in a row. NULL hours = not set yet.
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS golden_max_hours NUMERIC(6,2)`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS golden_max_hours_days INT NOT NULL DEFAULT 7`;
  // Golden rule 2 (12 Dec 2026): crew ticked "4 on / 4 off" can't have more than this many Core/Short shifts on days in a row.
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS golden_max_days_on INT NOT NULL DEFAULT 4`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS digest_last_sent_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS backup_jobs (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      trigger TEXT NOT NULL,
      actor_id INTEGER,
      actor_name TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'RUNNING',
      backup_key TEXT,
      size_bytes BIGINT,
      details TEXT
    )
  `;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS candour_target_days INTEGER NOT NULL DEFAULT 10`;
  await sql`
    CREATE TABLE IF NOT EXISTS case_notes (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS case_note_entries (
      id SERIAL PRIMARY KEY,
      case_note_id INTEGER NOT NULL REFERENCES case_notes(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  // ---- Fleet management ----
  await sql`
    CREATE TABLE IF NOT EXISTS vehicles (
      id SERIAL PRIMARY KEY,
      reg TEXT UNIQUE NOT NULL,
      call_sign TEXT,
      vehicle_type TEXT,
      make_model TEXT,
      status TEXT NOT NULL DEFAULT 'AVAILABLE',
      mot_due DATE,
      service_due DATE,
      insurance_due DATE,
      tax_due DATE,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS vdi_checks (
      id SERIAL PRIMARY KEY,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      checked_by TEXT,
      mileage INTEGER,
      results JSONB NOT NULL DEFAULT '[]'::jsonb,
      defect_count INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS vdi_checks_vehicle_created ON vdi_checks (vehicle_id, created_at DESC)`;
  await sql`
    CREATE TABLE IF NOT EXISTS vehicle_defects (
      id SERIAL PRIMARY KEY,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      vdi_check_id INTEGER REFERENCES vdi_checks(id) ON DELETE SET NULL,
      item TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      reported_by TEXT,
      reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ,
      resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      resolution_notes TEXT
    )
  `;

  // Defects reported from the shift defect QR form (2 Dec 2026).
  // Mileage entered by a manager on Add / Edit vehicle (2 Dec 2026).
  await sql`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS mileage INTEGER`;
  await sql`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS mileage_at TIMESTAMPTZ`;
  await sql`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS mileage_by TEXT`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS source TEXT`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS unsafe BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS reported_call_sign TEXT`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS mileage INTEGER`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS location TEXT`;
  await sql`ALTER TABLE vehicle_defects ADD COLUMN IF NOT EXISTS photos JSONB NOT NULL DEFAULT '[]'::jsonb`;
  // Out of service (OOS) periods logged by crews from the OOS QR form.
  await sql`
    CREATE TABLE IF NOT EXISTS vehicle_oos (
      id SERIAL PRIMARY KEY,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      call_sign TEXT,
      crew_names TEXT,
      reason TEXT NOT NULL,
      details TEXT,
      location TEXT,
      started_at TIMESTAMPTZ NOT NULL,
      ended_at TIMESTAMPTZ,
      ended_by_name TEXT,
      defect_id INTEGER REFERENCES vehicle_defects(id) ON DELETE SET NULL,
      source TEXT NOT NULL DEFAULT 'QR',
      manager_notes TEXT,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS vehicle_oos_started ON vehicle_oos (started_at DESC)`;

  // ---- Rota (2 Dec 2026): crew list, frontline rota, events rota ----
  // Table names deliberately differ from the old rota's (shifts, events, ...),
  // which the start-up clean-up above still drops.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS grade TEXT`;
  await sql`
    CREATE TABLE IF NOT EXISTS crew_members (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      grade TEXT,
      phone TEXT,
      email TEXT,
      rotas TEXT NOT NULL DEFAULT 'BOTH',
      base TEXT,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      removed_at TIMESTAMPTZ,
      anonymised_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE crew_members ADD COLUMN IF NOT EXISTS four_on_four_off BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`
    CREATE TABLE IF NOT EXISTS rota_shifts (
      id SERIAL PRIMARY KEY,
      ref TEXT UNIQUE,
      shift_date DATE NOT NULL,
      start_at TIMESTAMPTZ NOT NULL,
      end_at TIMESTAMPTZ NOT NULL,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      call_sign TEXT,
      shift_type TEXT NOT NULL DEFAULT 'CORE',
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      area TEXT,
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS rota_shifts_date ON rota_shifts (shift_date)`;
  // 5 Dec 2026: MES frontline shifts are Core, Short or Ad-hoc only (RRV, Relief, Training, Standby removed at Darren's request).
  await sql`UPDATE rota_shifts SET shift_type = 'CORE' WHERE shift_type NOT IN ('CORE', 'SHORT', 'AD_HOC')`;
  // Grades that can fill each crew place (comma-separated, e.g. "PARA,NQP1,NQP2"); shown when the place is unfilled.
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS place1_grades TEXT`;
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS place2_grades TEXT`;
  // 5 Dec 2026: area "Mid Hertfordshire" renamed "St Albans" (Darren's request).
  await sql`UPDATE rota_shifts SET area = 'St Albans' WHERE area = 'Mid Hertfordshire'`;
  // A vehicle already on an overlapping shift/event is locked; a manager can still allocate it with a reason
  // and comment (5 Dec 2026), recorded here.
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS vehicle_override_reason TEXT`;
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS vehicle_override_comment TEXT`;
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS vehicle_override_by INTEGER REFERENCES users(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE rota_shifts ADD COLUMN IF NOT EXISTS vehicle_override_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS rota_shift_crew (
      id SERIAL PRIMARY KEY,
      shift_id INTEGER NOT NULL REFERENCES rota_shifts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      crew_id INTEGER REFERENCES crew_members(id) ON DELETE SET NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      UNIQUE (shift_id, position)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rota_events (
      id SERIAL PRIMARY KEY,
      ref TEXT UNIQUE,
      name TEXT NOT NULL,
      venue TEXT,
      client TEXT,
      event_date DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS rota_events_date ON rota_events (event_date)`;
  await sql`
    CREATE TABLE IF NOT EXISTS rota_event_resources (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES rota_events(id) ON DELETE CASCADE,
      label TEXT,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      start_at TIMESTAMPTZ NOT NULL,
      end_at TIMESTAMPTZ NOT NULL,
      notes TEXT,
      sort INTEGER NOT NULL DEFAULT 0
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rota_event_places (
      id SERIAL PRIMARY KEY,
      resource_id INTEGER NOT NULL REFERENCES rota_event_resources(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      grade_needed TEXT,
      crew_id INTEGER REFERENCES crew_members(id) ON DELETE SET NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `;
  // Same day rule for staff (17 Dec 2026): who was put on the Frontline and Events Rota on the same day anyway, and why.
  await sql`
    CREATE TABLE IF NOT EXISTS rota_same_day_overrides (
      id SERIAL PRIMARY KEY,
      shift_id INTEGER REFERENCES rota_shifts(id) ON DELETE CASCADE,
      resource_id INTEGER REFERENCES rota_event_resources(id) ON DELETE CASCADE,
      crew_id INTEGER REFERENCES crew_members(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      other_ref TEXT,
      reason TEXT NOT NULL,
      comment TEXT,
      by_user INTEGER REFERENCES users(id) ON DELETE SET NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  // 5 Dec 2026: grades AAP and FAR removed (not used by MES). Anyone still holding one becomes "Other";
  // they are taken out of shift "grades that can fill this place" lists.
  await sql`UPDATE crew_members SET grade = 'OTHER' WHERE grade IN ('AAP', 'FAR')`;
  await sql`UPDATE users SET grade = 'OTHER' WHERE grade IN ('AAP', 'FAR')`;
  await sql`UPDATE rota_event_places SET grade_needed = 'OTHER' WHERE grade_needed IN ('AAP', 'FAR')`;
  for (const col of ["place1_grades", "place2_grades"]) {
    await sql.unsafe(`UPDATE rota_shifts SET ${col} = NULLIF(array_to_string(array_remove(array_remove(string_to_array(${col}, ','), 'AAP'), 'FAR'), ','), '') WHERE ${col} ~ '(^|,)(AAP|FAR)(,|$)'`);
  }

  // ---- Infection Prevention and Control (3 Dec 2026) ----
  await ensureIpcSchema();
  // ---- Equipment defects (8 Dec 2026) ----
  await ensureEquipmentSchema();
  await ensureRiskSchema();
  await ensureInvoiceSchema();

  // ---- Medication: drug bags, sign-out / sign-in, history ----
  await sql`
    CREATE TABLE IF NOT EXISTS drug_bags (
      id SERIAL PRIMARY KEY,
      bag_number TEXT UNIQUE NOT NULL,
      bag_type TEXT,
      status TEXT NOT NULL DEFAULT 'AVAILABLE',
      seal_number TEXT,
      expiry_date DATE,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS drug_bag_movements (
      id SERIAL PRIMARY KEY,
      bag_id INTEGER NOT NULL REFERENCES drug_bags(id) ON DELETE CASCADE,
      signed_out_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      signed_out_to TEXT NOT NULL,
      second_crew TEXT,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      call_sign TEXT,
      seal_out TEXT,
      out_notes TEXT,
      issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      returned_at TIMESTAMPTZ,
      returned_by TEXT,
      seal_in TEXT,
      seal_intact BOOLEAN,
      drugs_used BOOLEAN,
      return_notes TEXT,
      received_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS drug_bag_movements_bag ON drug_bag_movements (bag_id, signed_out_at DESC)`;
  // Seal colour (green / yellow) replaced seal numbers; deployment is
  // Events or Frontline, with the event name for events.
  await sql`ALTER TABLE drug_bags ADD COLUMN IF NOT EXISTS seal_colour TEXT`;
  await sql`ALTER TABLE drug_bag_movements ADD COLUMN IF NOT EXISTS seal_colour_out TEXT`;
  await sql`ALTER TABLE drug_bag_movements ADD COLUMN IF NOT EXISTS seal_colour_in TEXT`;
  await sql`ALTER TABLE drug_bag_movements ADD COLUMN IF NOT EXISTS deployment TEXT`;
  await sql`ALTER TABLE drug_bag_movements ADD COLUMN IF NOT EXISTS event_name TEXT`;
  // A bag can only be signed out to one crew at a time.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS drug_bag_movements_one_open ON drug_bag_movements (bag_id) WHERE returned_at IS NULL`;
  await sql`
    CREATE TABLE IF NOT EXISTS drug_bag_events (
      id SERIAL PRIMARY KEY,
      bag_id INTEGER NOT NULL REFERENCES drug_bags(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      details TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  // ---- Medication store: stock items, batches (expiry + qty), movements ----
  await sql`
    CREATE TABLE IF NOT EXISTS med_items (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      strength TEXT,
      form TEXT,
      unit TEXT NOT NULL DEFAULT 'units',
      min_qty INTEGER NOT NULL DEFAULT 0,
      location TEXT,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS med_batches (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES med_items(id) ON DELETE CASCADE,
      batch_number TEXT,
      expiry_date DATE NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
      received_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS med_batches_item ON med_batches (item_id, expiry_date)`;
  // Expiry can be unknown ("expiry to confirm"), e.g. opening stock imported
  // from a spreadsheet; it's flagged until someone checks the shelf.
  await sql`ALTER TABLE med_batches ALTER COLUMN expiry_date DROP NOT NULL`;
  await sql`
    CREATE TABLE IF NOT EXISTS med_movements (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES med_items(id) ON DELETE CASCADE,
      batch_id INTEGER REFERENCES med_batches(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reason TEXT,
      reference TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS med_movements_item ON med_movements (item_id, created_at DESC)`;

  // ---- Datix: documents received from NHS trusts' Datix systems ----
  await sql`
    CREATE TABLE IF NOT EXISTS datix_documents (
      id SERIAL PRIMARY KEY,
      file_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content_type TEXT,
      file_size INTEGER,
      datix_ref TEXT,
      trust TEXT,
      notes TEXT,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS datix_documents_uploaded ON datix_documents (uploaded_at DESC)`;
  // NHS trusts that send us Datix documents (managed list).
  await sql`
    CREATE TABLE IF NOT EXISTS datix_trusts (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      short_name TEXT,
      contact_name TEXT,
      contact_email TEXT,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS datix_trusts_name ON datix_trusts (lower(name))`;
  await sql`ALTER TABLE datix_documents ADD COLUMN IF NOT EXISTS trust_id INTEGER REFERENCES datix_trusts(id) ON DELETE SET NULL`;
  // Trust names typed in before the list existed become list entries.
  await sql`
    INSERT INTO datix_trusts (name)
    SELECT DISTINCT ON (lower(trim(trust))) trim(trust) FROM datix_documents
    WHERE trust IS NOT NULL AND trim(trust) <> '' AND trust_id IS NULL
    ON CONFLICT (lower(name)) DO NOTHING
  `;
  await sql`
    UPDATE datix_documents d SET trust_id = t.id FROM datix_trusts t
    WHERE d.trust_id IS NULL AND d.trust IS NOT NULL AND lower(trim(d.trust)) = lower(t.name)
  `;
  // Who uploaded, opened, changed or deleted each document.
  await sql`
    CREATE TABLE IF NOT EXISTS datix_events (
      id SERIAL PRIMARY KEY,
      document_id INTEGER REFERENCES datix_documents(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      details TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  // ---- Controlled drugs register ----
  await sql`
    CREATE TABLE IF NOT EXISTS cd_drugs (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      form TEXT NOT NULL,
      strength TEXT NOT NULL,
      schedule TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT 'units',
      location TEXT NOT NULL,
      min_qty INTEGER NOT NULL DEFAULT 0,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS cd_entries (
      id SERIAL PRIMARY KEY,
      drug_id INTEGER NOT NULL REFERENCES cd_drugs(id) ON DELETE RESTRICT,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      late_reason TEXT,
      supplier TEXT, supplier_address TEXT, reference TEXT, batch TEXT, expiry_date DATE,
      patient_ref TEXT, administered_by TEXT, issued_to TEXT, reason TEXT, notes TEXT,
      counted_qty INTEGER, expected_qty INTEGER, discrepancy BOOLEAN NOT NULL DEFAULT FALSE,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
      corrects_entry_id INTEGER REFERENCES cd_entries(id) ON DELETE RESTRICT,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      witness_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      witness_name TEXT, witness_role TEXT, witness_verified BOOLEAN NOT NULL DEFAULT FALSE,
      authorised_witness_name TEXT, authorised_witness_role TEXT, authorisation TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS cd_entries_drug ON cd_entries (drug_id, occurred_at, id)`;
  // The register can't be altered: block UPDATE (except linking an incident)
  // and DELETE at database level.
  await sql`
    CREATE OR REPLACE FUNCTION cd_entries_protect() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Controlled drug register entries cannot be deleted'; END IF;
      IF (to_jsonb(NEW) - 'incident_id') IS DISTINCT FROM (to_jsonb(OLD) - 'incident_id') THEN
        RAISE EXCEPTION 'Controlled drug register entries cannot be changed; add a correction entry';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql
  `;
  await sql`DROP TRIGGER IF EXISTS cd_entries_protect ON cd_entries`;
  await sql`CREATE TRIGGER cd_entries_protect BEFORE UPDATE OR DELETE ON cd_entries FOR EACH ROW EXECUTE FUNCTION cd_entries_protect()`;

  // ---- Managers' meetings (daily / weekly) ----
  await sql`
    CREATE TABLE IF NOT EXISTS meetings (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      meeting_date DATE NOT NULL,
      chair TEXT,
      attendees TEXT,
      apologies TEXT,
      notes JSONB NOT NULL DEFAULT '{}'::jsonb,
      snapshot JSONB,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      finalised_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      finalised_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (type, meeting_date)
    )
  `;

  // ---- Policy Centre (1 Dec 2026) ----
  // A policy is a standing record; its documents are versions. A version must
  // be approved by an admin (not the person who uploaded it) before it becomes
  // the current version. Staff are referenced by account id so names follow
  // the staff account (and are anonymised with it).
  await sql`
    CREATE TABLE IF NOT EXISTS policies (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      reference TEXT,
      category TEXT,
      description TEXT,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      review_months INTEGER NOT NULL DEFAULT 12,
      next_review_date DATE,
      current_version_id INTEGER,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      archived_at TIMESTAMPTZ,
      archived_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS policy_versions (
      id SERIAL PRIMARY KEY,
      policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
      version_label TEXT,
      file_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content_type TEXT,
      file_size INTEGER,
      change_summary TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      decision_note TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS policy_versions_policy ON policy_versions (policy_id, uploaded_at)`;
  await sql`
    CREATE TABLE IF NOT EXISTS policy_events (
      id SERIAL PRIMARY KEY,
      policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
      version_id INTEGER,
      action TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      details TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS incident_policies (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
      linked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (incident_id, policy_id)
    )
  `;

  // ---- Compliance Centre (1 Dec 2026): documents and training per person ----
  await sql`
    CREATE TABLE IF NOT EXISTS compliance_types (
      id SERIAL PRIMARY KEY,
      code TEXT UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'TRAINING',
      validity_months INTEGER,
      needs_expiry BOOLEAN NOT NULL DEFAULT TRUE,
      restricted BOOLEAN NOT NULL DEFAULT FALSE,
      required BOOLEAN NOT NULL DEFAULT TRUE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      sort INTEGER NOT NULL DEFAULT 100,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS compliance_records (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type_id INTEGER NOT NULL REFERENCES compliance_types(id) ON DELETE CASCADE,
      reference TEXT,
      issued_date DATE,
      expiry_date DATE,
      notes TEXT,
      file_key TEXT,
      file_name TEXT,
      content_type TEXT,
      file_size INTEGER,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      verified_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS compliance_records_user ON compliance_records (user_id, type_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS compliance_exemptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type_id INTEGER NOT NULL REFERENCES compliance_types(id) ON DELETE CASCADE,
      reason TEXT,
      set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      set_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, type_id)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS compliance_events (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      type_id INTEGER,
      record_id INTEGER,
      action TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      details TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  // Crew members (no Dynamo account) in the Compliance Centre (5 Dec 2026):
  // a record / exemption / history entry belongs to either a user or a crew member.
  for (const t of ["compliance_records", "compliance_exemptions", "compliance_events"]) {
    await sql.unsafe(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS crew_id INTEGER REFERENCES crew_members(id) ON DELETE CASCADE`);
  }
  await sql`ALTER TABLE compliance_records ALTER COLUMN user_id DROP NOT NULL`;
  await sql`ALTER TABLE compliance_exemptions ALTER COLUMN user_id DROP NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS compliance_records_crew ON compliance_records (crew_id, type_id)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS compliance_exemptions_crew ON compliance_exemptions (crew_id, type_id) WHERE crew_id IS NOT NULL`;
  {
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM compliance_types`;
    if (n === 0) {
      const seed: [string | null, string, string, number | null, boolean, boolean, number][] = [
        ["DBS", "DBS check (enhanced)", "DOCUMENT", 36, true, true, 10],
        ["REGISTRATION", "Professional registration (HCPC / NMC)", "DOCUMENT", null, true, false, 20],
        ["LICENCE", "Driving licence", "DOCUMENT", null, true, false, 30],
        ["RTW", "Right to work in the UK", "DOCUMENT", null, false, false, 40],
        ["ID", "Photo ID", "DOCUMENT", null, false, false, 50],
        [null, "Basic life support", "TRAINING", 12, true, false, 110],
        [null, "Manual handling", "TRAINING", 36, true, false, 120],
        [null, "Safeguarding adults", "TRAINING", 36, true, false, 130],
        [null, "Safeguarding children", "TRAINING", 36, true, false, 140],
        [null, "Infection prevention and control", "TRAINING", 12, true, false, 150],
        [null, "Information governance and data security", "TRAINING", 12, true, false, 160],
        [null, "Fire safety", "TRAINING", 12, true, false, 170],
        [null, "Conflict resolution", "TRAINING", 36, true, false, 180],
        [null, "Emergency response (blue light) driving", "TRAINING", 36, true, false, 190],
      ];
      for (const [code, name, kind, validity, needsExpiry, restricted, sort] of seed) {
        await sql`INSERT INTO compliance_types (code, name, kind, validity_months, needs_expiry, restricted, sort) VALUES (${code}, ${name}, ${kind}, ${validity}, ${needsExpiry}, ${restricted}, ${sort})`;
      }
    }
  }

  // ---- Recruitment Centre (1 Dec 2026) ----
  await sql`
    CREATE TABLE IF NOT EXISTS vacancies (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      location TEXT,
      employment_type TEXT,
      salary TEXT,
      description TEXT,
      closing_date DATE,
      status TEXT NOT NULL DEFAULT 'OPEN',
      public BOOLEAN NOT NULL DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS candidates (
      id SERIAL PRIMARY KEY,
      vacancy_id INTEGER REFERENCES vacancies(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      town TEXT,
      right_to_work BOOLEAN,
      driving_licence TEXT,
      registration TEXT,
      experience TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      stage TEXT NOT NULL DEFAULT 'APPLIED',
      interview_at TIMESTAMPTZ,
      cv_key TEXT,
      cv_name TEXT,
      cv_type TEXT,
      cv_size INTEGER,
      consent_at TIMESTAMPTZ,
      linked_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_at TIMESTAMPTZ
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS candidate_checks (
      id SERIAL PRIMARY KEY,
      candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'TO_DO',
      check_date DATE,
      expiry_date DATE,
      reference TEXT,
      notes TEXT,
      file_key TEXT,
      file_name TEXT,
      content_type TEXT,
      file_size INTEGER,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (candidate_id, kind)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS candidate_events (
      id SERIAL PRIMARY KEY,
      candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      details TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS meeting_actions (
      id SERIAL PRIMARY KEY,
      meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      due_date DATE,
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ,
      completed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      completion_note TEXT
    )
  `;

  // ---- Company assets ----
  await sql`
    CREATE TABLE IF NOT EXISTS assets (
      id SERIAL PRIMARY KEY,
      asset_tag TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'OTHER',
      make_model TEXT,
      serial_number TEXT,
      location TEXT,
      status TEXT NOT NULL DEFAULT 'AVAILABLE',
      purchase_date DATE,
      purchase_cost NUMERIC(10,2),
      service_due DATE,
      calibration_due DATE,
      pat_due DATE,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS asset_issues (
      id SERIAL PRIMARY KEY,
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      issued_to_name TEXT,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      due_back DATE,
      issue_notes TEXT,
      returned_at TIMESTAMPTZ,
      returned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      return_condition TEXT,
      return_notes TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS asset_issues_asset ON asset_issues (asset_id, issued_at DESC)`;
  // At most one open issue per asset.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS asset_issues_one_open ON asset_issues (asset_id) WHERE returned_at IS NULL`;

  // ---- GDPR support ----
  await sql`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMPTZ`;
  // Retention periods are NULL (= switched off) until an admin sets them.
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_incident_months INTEGER`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_case_note_months INTEGER`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_inactive_staff_months INTEGER`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_last_run_at TIMESTAMPTZ`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_vdi_months INTEGER`;
  // Medication records (drug bag sign-out/in and stock movements): names are
  // removed after this many months; quantities, dates and bag numbers stay.
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_med_months INTEGER`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_datix_months INTEGER`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS retention_applicant_months INTEGER`;
  // Security card "clear down" point: failed sign-ins before this aren't counted
  // on System Health (the audit log itself is never changed).
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS security_cleared_at TIMESTAMPTZ`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS security_cleared_by TEXT`;
  await sql`ALTER TABLE drug_bag_movements ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMPTZ`;
  // Accountability record (Art. 5(2)) of every subject-access export,
  // anonymisation and retention run. Holds no personal data beyond the
  // acting admin's name and a description of what was done.
  await sql`
    CREATE TABLE IF NOT EXISTS gdpr_log (
      id SERIAL PRIMARY KEY,
      action TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      details TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  // One-time links for new staff to set their password (invite) or to reset a
  // forgotten one. Only a hash of the link is stored.
  await sql`
    CREATE TABLE IF NOT EXISTS account_links (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    )
  `;
  // Audit log (30 Nov 2026): who signed in, viewed, changed or exported what.
  // Append-only: rows can't be changed, and can only be deleted by the
  // automatic 6-year clean-up (which sets dynamo.audit_purge for its own
  // transaction). No foreign key on actor_id so history survives account removal.
  await sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      actor_id INTEGER,
      actor_name TEXT,
      actor_role TEXT,
      action TEXT NOT NULL,
      section TEXT,
      method TEXT,
      path TEXT,
      record_type TEXT,
      record_id TEXT,
      status INTEGER,
      ip TEXT,
      details TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS audit_log_actor ON audit_log (actor_id, at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS audit_log_record ON audit_log (record_type, record_id)`;
  await sql`
    CREATE OR REPLACE FUNCTION audit_log_protect() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('dynamo.audit_purge', true) = 'on' AND OLD.at < now() - interval '6 years' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'Audit log entries cannot be changed or deleted';
    END $$ LANGUAGE plpgsql
  `;
  await sql`DROP TRIGGER IF EXISTS audit_log_protect ON audit_log`;
  await sql`CREATE TRIGGER audit_log_protect BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_protect()`;
}

async function seed() {
  const hash = await bcrypt.hash(SEED_ADMIN_PASSWORD, 10);
  await sql`
    INSERT INTO users (name, email, password_hash, role, active)
    VALUES (${"Darren Teale"}, ${SEED_ADMIN_EMAIL}, ${hash}, 'ADMIN', TRUE)
    ON CONFLICT (email) DO UPDATE SET role = 'ADMIN'
  `;
  await sql`INSERT INTO app_settings (id, days_to_respond) VALUES (1, 5) ON CONFLICT (id) DO NOTHING`;
  // Emergency: if the only admin has lost their phone and recovery codes,
  // set MFA_RESET_EMAIL in Railway to their email and redeploy. Their
  // two-factor sign-in is cleared (they set it up again at sign-in) and the
  // reset is logged. Remove the variable afterwards.
  const resetEmail = String(Bun.env.MFA_RESET_EMAIL || "").trim().toLowerCase();
  // First run of Datix access: nobody has it yet, so the main admin gets it
  // and can then grant it to the other authorised staff.
  const [{ n: datixHolders }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE datix_access = TRUE`;
  if (datixHolders === 0) {
    await sql`UPDATE users SET datix_access = TRUE WHERE lower(email) = lower(${SEED_ADMIN_EMAIL}) AND active = TRUE`;
  }
  // Same for HR access: the main admin gets it first and grants it to others.
  const [{ n: hrHolders }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE hr_access = TRUE`;
  if (hrHolders === 0) {
    await sql`UPDATE users SET hr_access = TRUE WHERE lower(email) = lower(${SEED_ADMIN_EMAIL}) AND active = TRUE`;
  }
  if (resetEmail) {
    const rows = await sql`
      UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
        mfa_recovery_hashes = NULL, tokens_valid_after = now()
      WHERE lower(email) = ${resetEmail} AND totp_enabled_at IS NOT NULL RETURNING id
    `;
    for (const r of rows as any[]) {
      await sql`INSERT INTO gdpr_log (action, actor_name, details) VALUES ('MFA_RESET', 'System (MFA_RESET_EMAIL)', ${`Two-factor sign-in reset for staff account #${r.id} via MFA_RESET_EMAIL`})`;
    }
    console.log(`MFA_RESET_EMAIL: ${rows.length ? "reset done" : "nothing to reset"} — remove the variable now.`);
  }
  // Never log credentials (previous versions logged the admin password here).
  console.log(`Seed complete. Admin account: ${SEED_ADMIN_EMAIL}`);
}

// GDPR Art. 32: sessions are kept short, and every request re-checks the
// account in the database, so deactivating/deleting/anonymising a user or
// resetting their password ends their existing sessions immediately rather
// than leaving a token valid for days.
const SESSION_HOURS = 12;

function signToken(user: any, via?: string) {
  return jwt.sign({ sub: user.id, email: user.email, name: user.name, role: user.role, ...(via ? { via } : {}) }, JWT_SECRET, {
    expiresIn: `${SESSION_HOURS}h`,
  });
}

// ---- Menu access for managers (30 Nov 2026) ----
// Admins can use every section. Managers can only use the sidebar sections an
// admin has switched on for them (Dashboard and Settings are always available).
// Enforced here on the server for every request, not just by hiding menus.
const MENU_SECTIONS = ["safety", "meetings", "medication", "datix", "fleet", "resources", "policies", "compliance", "recruitment", "rota", "ipc", "equipment"] as const;
const MENU_SECTION_LABELS: Record<string, string> = {
  safety: "Incident Reporting", meetings: "Managers' Meetings", medication: "Medication",
  datix: "Datix", fleet: "Fleet", resources: "Staff", policies: "Policy Centre",
  compliance: "Compliance Centre", recruitment: "Recruitment Centre", rota: "Rota", ipc: "Infection Prevention and Control",
  equipment: "Equipment",
};
function cleanMenuAccess(v: any): string[] {
  const arr = Array.isArray(v) ? v : [];
  return MENU_SECTIONS.filter((k) => arr.includes(k));
}
// Which sections may use this request (any one is enough). null = not section-bound.
function sectionsForRequest(path: string, method: string, url: URL): string[] | null {
  if (!path.startsWith("/api/")) return null;
  if (/^\/api\/(public|auth|health|gdpr|cron|digest|settings)(\/|$)/.test(path) || path === "/api/me" || path.startsWith("/api/me/")) return null;
  // Staff names are needed by pickers on other pages (responsible manager,
  // meeting attendees, witnesses), so the plain current-staff list stays open.
  if (path === "/api/staff" && method === "GET" && url.searchParams.get("removed") !== "1") return null;
  if (path.startsWith("/api/staff")) return ["resources"];
  // Case notes sit in the Incident Reporting section (8 Dec 2026).
  if (path.startsWith("/api/case-notes")) return ["safety"];
  // The crew list lives on the Staff page but is also used to fill the rota.
  if (path.startsWith("/api/crew")) return ["resources", "rota"];
  // The rota picks call signs from the vehicle list.
  if (path === "/api/fleet/vehicles" && method === "GET") return ["fleet", "medication", "rota", "ipc"];
  if (path.startsWith("/api/rota")) return ["rota"];
  if (path.startsWith("/api/ipc")) return ["ipc"];
  if (path.startsWith("/api/equipment")) return ["equipment"];
  // Datix documents can be linked to an incident, so the Datix page reads the incident list.
  if ((path === "/api/incidents" || path === "/api/incidents/changes") && method === "GET") return ["safety", "datix"];
  if (path.startsWith("/api/incidents") || path.startsWith("/api/actions") || path.startsWith("/api/safety-alerts") || path.startsWith("/api/risks")) return ["safety"];
  if (path.startsWith("/api/meetings")) return ["meetings"];
  if (path.startsWith("/api/policies") || path.startsWith("/api/policy-versions")) return ["policies"];
  if (path.startsWith("/api/compliance")) return ["compliance"];
  if (path.startsWith("/api/recruitment")) return ["recruitment"];
  // Drug bag sign-out picks a vehicle.
  if (path === "/api/fleet/vehicles" && method === "GET") return ["fleet", "medication"];
  if (path.startsWith("/api/fleet")) return ["fleet"];
  if (path.startsWith("/api/medication") || path.startsWith("/api/med-store") || path.startsWith("/api/cd")) return ["medication"];
  if (path.startsWith("/api/datix")) return ["datix"];
  // Invoicing is admins only (admins have every section; managers are never given this one).
  if (path.startsWith("/api/invoicing")) return ["invoicing"];
  return null;
}

async function getAuth(req: Request): Promise<any> {
  const h = req.headers.get("authorization");
  if (!h || !h.startsWith("Bearer ")) return null;
  let payload: any;
  try {
    payload = jwt.verify(h.slice(7), JWT_SECRET);
  } catch {
    return null;
  }
  // A half-way sign-in token (password checked, code not yet) is never a session.
  if (payload.purpose) return null;
  const [user] = await sql`
    SELECT id, name, email, role, active, tokens_valid_after, totp_enabled_at, datix_access, hr_access, menu_access FROM users WHERE id = ${payload.sub}
  `;
  if (!user || !user.active) return null;
  // While two-factor sign-in is required, sessions for accounts that haven't
  // set it up stop working; the person signs in again and sets it up.
  // (Microsoft sign-ins are covered by Microsoft's MFA policy instead.)
  if (MFA_REQUIRED && !user.totp_enabled_at && payload.via !== "microsoft") return null;
  if (user.tokens_valid_after && payload.iat && payload.iat * 1000 < new Date(user.tokens_valid_after).getTime() - 1000) {
    return null;
  }
  // Use current DB values, not the (possibly stale) values baked into the token.
  return { ...payload, sub: user.id, name: user.name, email: user.email, role: user.role, datixAccess: !!user.datix_access, hrAccess: !!user.hr_access, menuAccess: cleanMenuAccess(user.menu_access) };
}

// =====================================================================
// Two-factor sign-in (GDPR Art. 32): a 6-digit code from an authenticator
// app (TOTP, RFC 6238: SHA-1, 30 s, 6 digits) after the password, or a
// one-off recovery code. Required for every account unless the Railway
// variable MFA_REQUIRED is set to "0" (emergency switch).
// =====================================================================
const MFA_REQUIRED = Bun.env.MFA_REQUIRED !== "0";
const MFA_ISSUER = "Dynamo";
// Encryption key for stored authenticator secrets. MFA_ENCRYPTION_KEY should
// be set and never changed (changing it means everyone sets up again).
const MFA_KEY = createHash("sha256").update("dynamo-mfa-v1:" + (Bun.env.MFA_ENCRYPTION_KEY || JWT_SECRET)).digest();
if (!Bun.env.MFA_ENCRYPTION_KEY) console.log("WARNING: MFA_ENCRYPTION_KEY is not set; authenticator secrets are encrypted with a key derived from JWT_SECRET.");
const MFA_WINDOW_MS = 15 * 60 * 1000;
const MFA_MAX_FAILS = 5;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", MFA_KEY, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}
function decryptSecret(stored: string): string {
  const [v, iv, tag, enc] = String(stored).split(":");
  if (v !== "v1") throw new Error("Unknown secret format");
  const d = createDecipheriv("aes-256-gcm", MFA_KEY, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8");
}
function totpAt(secretB32: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, "0");
}
// Returns the time step the code matched (allowing one step either side for
// clock drift), or null. Steps at or before lastStep are refused so a code
// can't be replayed.
function verifyTotp(secretB32: string, code: any, lastStep: number | null): number | null {
  const c = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const now = Math.floor(Date.now() / 30000);
  for (const d of [-1, 0, 1]) {
    const step = now + d;
    if (lastStep !== null && lastStep !== undefined && step <= Number(lastStep)) continue;
    if (timingSafeEqual(Buffer.from(totpAt(secretB32, step)), Buffer.from(c))) return step;
  }
  return null;
}
function normaliseRecovery(code: any): string {
  return String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function hashRecovery(code: any): string {
  return createHash("sha256").update("dynamo-recovery:" + normaliseRecovery(code)).digest("hex");
}
function newRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const codes: string[] = [];
  for (let i = 0; i < 10; i++) {
    const bytes = randomBytes(10);
    let c = "";
    for (let j = 0; j < 10; j++) c += alphabet[bytes[j] % alphabet.length];
    codes.push(`${c.slice(0, 5)}-${c.slice(5)}`);
  }
  return { codes, hashes: codes.map(hashRecovery) };
}
// ---- Sign in with Microsoft (Entra ID, MES tenant only) — 30 Nov 2026 ----
// Authorization code flow with PKCE. Microsoft checks the password and MFA
// (Conditional Access policy "Dynamo – require MFA"); Dynamo checks the ID
// token and that the person is an active Dynamo manager/admin, matched by
// their Microsoft account ID (or by email the first time, which then links it).
const MS_TENANT_ID = Bun.env.MS_TENANT_ID || "";
const MS_CLIENT_ID = Bun.env.MS_CLIENT_ID || "";
const MS_CLIENT_SECRET = Bun.env.MS_CLIENT_SECRET || "";
const MS_AUTHORITY = (Bun.env.MS_AUTHORITY_BASE || "https://login.microsoftonline.com").replace(/\/$/, "");
const MS_ENABLED = !!(MS_TENANT_ID && MS_CLIENT_ID && MS_CLIENT_SECRET);
const msExchangeCodes = new Map<string, { userId: number; exp: number }>();
let msJwks: { keys: any[]; at: number } | null = null;
function b64url(buf: Buffer) { return buf.toString("base64url"); }
async function msKeys(force = false) {
  if (!force && msJwks && Date.now() - msJwks.at < 6 * 3600 * 1000) return msJwks.keys;
  const r = await fetch(`${MS_AUTHORITY}/${MS_TENANT_ID}/discovery/v2.0/keys`);
  if (!r.ok) throw new Error(`Could not load Microsoft signing keys (${r.status})`);
  msJwks = { keys: (await r.json()).keys || [], at: Date.now() };
  return msJwks.keys;
}
async function verifyMsIdToken(idToken: string, nonce: string) {
  const [h, p, sig] = String(idToken).split(".");
  if (!h || !p || !sig) throw new Error("Malformed ID token");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  if (header.alg !== "RS256") throw new Error("Unexpected token algorithm");
  let jwk = (await msKeys()).find((k: any) => k.kid === header.kid);
  if (!jwk) jwk = (await msKeys(true)).find((k: any) => k.kid === header.kid);
  if (!jwk) throw new Error("Unknown signing key");
  const key = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: "jwk" });
  if (!cryptoVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, Buffer.from(sig, "base64url"))) throw new Error("Bad token signature");
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== `${MS_AUTHORITY}/${MS_TENANT_ID}/v2.0`) throw new Error("Token is from the wrong organisation");
  if (claims.tid && claims.tid !== MS_TENANT_ID) throw new Error("Token is from the wrong organisation");
  if (claims.aud !== MS_CLIENT_ID) throw new Error("Token is for a different app");
  if (!claims.exp || claims.exp < now - 60) throw new Error("Token has expired");
  if (claims.nbf && claims.nbf > now + 300) throw new Error("Token not yet valid");
  if (claims.nonce !== nonce) throw new Error("Sign-in check failed (nonce)");
  // If Microsoft tells us how the person signed in, insist on MFA.
  if (Array.isArray(claims.amr) && !claims.amr.includes("mfa")) throw new Error("Microsoft did not confirm two-factor sign-in (MFA)");
  if (!claims.oid) throw new Error("Token has no account ID");
  return claims;
}
function msRedirectUri(req: Request) { return `${publicOrigin(req)}/api/auth/microsoft/callback`; }
function readCookie(req: Request, name: string) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
const MS_COOKIE = "dynamo_ms";
function msCookieFlags(req: Request) { return publicOrigin(req).startsWith("https") ? "; HttpOnly; Secure; SameSite=Lax" : "; HttpOnly; SameSite=Lax"; }
function msFail(req: Request, reason: string, who?: { id?: number; name?: string; email?: string }) {
  writeAudit({ actorId: who?.id ?? null, actorName: who?.name ?? (who?.email ? `(attempted: ${who.email})` : null), action: "SIGN_IN_FAILED", section: "account", method: "GET", path: "/api/auth/microsoft/callback", status: 403, ip: req.headers.get("x-real-ip") || "", details: `Microsoft: ${reason}` });
  return new Response(null, { status: 302, headers: { Location: `/login?mserror=${encodeURIComponent(reason)}`, "Set-Cookie": `${MS_COOKIE}=; Path=/api/auth/microsoft; Max-Age=0${msCookieFlags(req)}` } });
}
async function handleMicrosoftAuth(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/auth/microsoft") && path !== "/api/auth/config") return null;
  if (path === "/api/auth/config" && method === "GET") return json({ microsoft: MS_ENABLED });
  if (!MS_ENABLED) return json({ error: "Sign in with Microsoft isn't set up." }, 404);
  if (path === "/api/auth/microsoft/start" && method === "GET") {
    const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const cookie = jwt.sign({ purpose: "ms-login", state, nonce, verifier }, JWT_SECRET, { expiresIn: "10m" });
    const q = new URLSearchParams({
      client_id: MS_CLIENT_ID, response_type: "code", redirect_uri: msRedirectUri(req), response_mode: "query",
      scope: "openid profile email", state, nonce, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account",
    });
    return new Response(null, { status: 302, headers: { Location: `${MS_AUTHORITY}/${MS_TENANT_ID}/oauth2/v2.0/authorize?${q}`, "Set-Cookie": `${MS_COOKIE}=${cookie}; Path=/api/auth/microsoft; Max-Age=600${msCookieFlags(req)}`, "Cache-Control": "no-store" } });
  }
  if (path === "/api/auth/microsoft/callback" && method === "GET") {
    let saved: any = null;
    try { saved = jwt.verify(readCookie(req, MS_COOKIE) || "", JWT_SECRET); } catch {}
    if (!saved || saved.purpose !== "ms-login") return msFail(req, "Your sign-in timed out. Please try again.");
    if (url.searchParams.get("error")) return msFail(req, `Microsoft said: ${String(url.searchParams.get("error_description") || url.searchParams.get("error")).slice(0, 160)}`);
    if (url.searchParams.get("state") !== saved.state) return msFail(req, "Sign-in check failed. Please try again.");
    const code = url.searchParams.get("code");
    if (!code) return msFail(req, "No sign-in code from Microsoft.");
    let claims: any;
    try {
      const tr = await fetch(`${MS_AUTHORITY}/${MS_TENANT_ID}/oauth2/v2.0/token`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: MS_CLIENT_ID, client_secret: MS_CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: msRedirectUri(req), code_verifier: saved.verifier, scope: "openid profile email" }),
      });
      const tj: any = await tr.json().catch(() => ({}));
      if (!tr.ok || !tj.id_token) throw new Error(tj.error_description ? String(tj.error_description).split("\r\n")[0].slice(0, 160) : `token request failed (${tr.status})`);
      claims = await verifyMsIdToken(tj.id_token, saved.nonce);
    } catch (err: any) {
      return msFail(req, `Couldn't confirm your Microsoft sign-in: ${err?.message || err}`);
    }
    const email = String(claims.email || claims.preferred_username || "").trim().toLowerCase();
    let [user] = await sql`SELECT * FROM users WHERE ms_oid = ${claims.oid}`;
    if (!user && email) {
      [user] = await sql`SELECT * FROM users WHERE lower(email) = ${email} AND removed_at IS NULL AND anonymised_at IS NULL`;
      if (user && user.ms_oid && user.ms_oid !== claims.oid) return msFail(req, "This Dynamo account is linked to a different Microsoft account. Ask an admin.", { id: user.id, name: user.name });
      if (user) {
        await sql`UPDATE users SET ms_oid = ${claims.oid} WHERE id = ${user.id}`;
        await logGdpr({ sub: user.id, name: user.name }, "MICROSOFT_LINKED", `Staff account #${user.id} linked to its Microsoft account on first Microsoft sign-in`);
      }
    }
    if (!user) return msFail(req, "You don't have a Dynamo account. Ask an admin to add you on the Staff page.", { email });
    if (!user.active || user.removed_at || user.anonymised_at) return msFail(req, "Your Dynamo account is not active. Ask an admin.", { id: user.id, name: user.name });
    if (!isMgrOrAdmin(user)) return msFail(req, "Dynamo is restricted to managers and admins.", { id: user.id, name: user.name });
    const one = b64url(randomBytes(32));
    msExchangeCodes.set(one, { userId: user.id, exp: Date.now() + 60_000 });
    for (const [k, v] of msExchangeCodes) if (v.exp < Date.now()) msExchangeCodes.delete(k);
    return new Response(null, { status: 302, headers: { Location: `/login?ms=${one}`, "Set-Cookie": `${MS_COOKIE}=; Path=/api/auth/microsoft; Max-Age=0${msCookieFlags(req)}`, "Cache-Control": "no-store" } });
  }
  if (path === "/api/auth/microsoft/exchange" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const entry = msExchangeCodes.get(String(body.code || ""));
    msExchangeCodes.delete(String(body.code || ""));
    if (!entry || entry.exp < Date.now()) return json({ error: "Your Microsoft sign-in timed out. Please try again." }, 400);
    const [user] = await sql`SELECT * FROM users WHERE id = ${entry.userId}`;
    if (!user || !user.active || user.removed_at) return json({ error: "Your Dynamo account is not active." }, 403);
    return sessionResponse(user, {}, "microsoft");
  }
  return json({ error: "Not found" }, 404);
}

function signMfaToken(user: any, stage: "verify" | "setup") {
  return jwt.sign({ sub: user.id, purpose: "mfa", stage }, JWT_SECRET, { expiresIn: "10m" });
}
// Identifies the person part-way through signing in (password checked).
async function readMfaToken(token: any, stage: "verify" | "setup"): Promise<any> {
  let payload: any;
  try {
    payload = jwt.verify(String(token || ""), JWT_SECRET);
  } catch {
    return null;
  }
  if (payload.purpose !== "mfa" || payload.stage !== stage) return null;
  const [user] = await sql`SELECT * FROM users WHERE id = ${payload.sub}`;
  if (!user || !user.active || !isMgrOrAdmin(user)) return null;
  if (user.tokens_valid_after && payload.iat * 1000 < new Date(user.tokens_valid_after).getTime() - 1000) return null;
  return user;
}
function sessionResponse(user: any, extra: Record<string, any> = {}, via?: string) {
  return json({ token: signToken(user, via), user: { id: user.id, name: user.name, email: user.email, role: user.role, datixAccess: !!user.datix_access, hrAccess: !!user.hr_access, menuAccess: user.role === "ADMIN" ? [...MENU_SECTIONS] : cleanMenuAccess(user.menu_access) }, ...extra });
}
function mfaLocked(userId: number) {
  return recentAttempts(`mfa:${userId}`, MFA_WINDOW_MS).length >= MFA_MAX_FAILS;
}
const MFA_LOCKED_MSG = "Too many wrong codes. Please wait 15 minutes and try again.";
const MFA_EXPIRED_MSG = "Your sign-in has timed out. Please sign in again.";

async function handleMfaRequest(req: Request, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/auth/mfa/") && !path.startsWith("/api/me/mfa")) return null;

  // Second step of sign-in: code from the app, or a recovery code.
  if (path === "/api/auth/mfa/verify" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const user = await readMfaToken(body.mfaToken, "verify");
    if (!user || !user.totp_secret) return json({ error: MFA_EXPIRED_MSG, restart: true }, 400);
    if (mfaLocked(user.id)) return json({ error: MFA_LOCKED_MSG }, 429);
    if (body.recoveryCode) {
      const hashes: string[] = Array.isArray(user.mfa_recovery_hashes) ? user.mfa_recovery_hashes : [];
      const h = hashRecovery(body.recoveryCode);
      if (normaliseRecovery(body.recoveryCode).length === 10 && hashes.includes(h)) {
        const left = hashes.filter((x) => x !== h);
        await sql`UPDATE users SET mfa_recovery_hashes = ${JSON.stringify(left)}::text::jsonb WHERE id = ${user.id}`;
        attemptBuckets.delete(`mfa:${user.id}`);
        await logGdpr({ sub: user.id, name: user.name }, "MFA_RECOVERY_CODE_USED", `Signed in with a recovery code (${left.length} left)`);
        return sessionResponse(user, { recoveryCodesLeft: left.length });
      }
    } else {
      const step = verifyTotp(decryptSecret(user.totp_secret), body.code, user.totp_last_step);
      if (step !== null) {
        await sql`UPDATE users SET totp_last_step = ${step} WHERE id = ${user.id}`;
        attemptBuckets.delete(`mfa:${user.id}`);
        const left = Array.isArray(user.mfa_recovery_hashes) ? user.mfa_recovery_hashes.length : 0;
        return sessionResponse(user, { recoveryCodesLeft: left });
      }
    }
    recordAttempt(`mfa:${user.id}`);
    return json({ error: body.recoveryCode ? "That recovery code isn't valid or has already been used." : "That code isn't right. Check the time on your phone and try the newest code." }, 400);
  }

  // Setting up an authenticator: during sign-in (setup token), or from
  // Settings when two-factor isn't required yet and isn't set up.
  async function setupUser(body: any): Promise<any> {
    if (body.mfaToken) return await readMfaToken(body.mfaToken, "setup");
    const auth = await getAuth(req);
    if (!auth) return null;
    const [u] = await sql`SELECT * FROM users WHERE id = ${auth.sub}`;
    return u || null;
  }

  if (path === "/api/auth/mfa/setup" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const user = await setupUser(body);
    if (!user) return json({ error: MFA_EXPIRED_MSG, restart: true }, 400);
    if (user.totp_enabled_at) return json({ error: "Two-factor sign-in is already set up. Ask an admin to reset it to move to a new phone." }, 400);
    const secret = base32Encode(randomBytes(20));
    await sql`UPDATE users SET totp_pending_secret = ${encryptSecret(secret)} WHERE id = ${user.id}`;
    const otpauthUrl = `otpauth://totp/${encodeURIComponent(MFA_ISSUER)}:${encodeURIComponent(user.email)}?secret=${secret}&issuer=${encodeURIComponent(MFA_ISSUER)}&algorithm=SHA1&digits=6&period=30`;
    const qrSvg = await QRCode.toString(otpauthUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    return json({ secret: secret.match(/.{1,4}/g)!.join(" "), otpauthUrl, qrSvg });
  }

  if (path === "/api/auth/mfa/enable" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const user = await setupUser(body);
    if (!user) return json({ error: MFA_EXPIRED_MSG, restart: true }, 400);
    if (user.totp_enabled_at) return json({ error: "Two-factor sign-in is already set up." }, 400);
    if (!user.totp_pending_secret) return json({ error: "Start the set-up again.", restart: true }, 400);
    if (mfaLocked(user.id)) return json({ error: MFA_LOCKED_MSG }, 429);
    const secret = decryptSecret(user.totp_pending_secret);
    const step = verifyTotp(secret, body.code, null);
    if (step === null) {
      recordAttempt(`mfa:${user.id}`);
      return json({ error: "That code isn't right. Check the time on your phone and try the newest code." }, 400);
    }
    attemptBuckets.delete(`mfa:${user.id}`);
    const { codes, hashes } = newRecoveryCodes();
    await sql`
      UPDATE users SET totp_secret = ${encryptSecret(secret)}, totp_pending_secret = NULL, totp_enabled_at = now(),
        totp_last_step = ${step}, mfa_recovery_hashes = ${JSON.stringify(hashes)}::text::jsonb
      WHERE id = ${user.id}
    `;
    await logGdpr({ sub: user.id, name: user.name }, "MFA_ENABLED", `Two-factor sign-in set up for staff account #${user.id}`);
    if (body.mfaToken) return sessionResponse(user, { recoveryCodes: codes });
    return json({ recoveryCodes: codes });
  }

  // Status and new recovery codes (signed in).
  if (path === "/api/me/mfa" && method === "GET") {
    const auth = await getAuth(req);
    if (!auth) return json({ error: "Unauthorized" }, 401);
    const [u] = await sql`SELECT totp_enabled_at, mfa_recovery_hashes FROM users WHERE id = ${auth.sub}`;
    return json({
      required: MFA_REQUIRED,
      enabled: !!u?.totp_enabled_at,
      enabledAt: u?.totp_enabled_at ?? null,
      recoveryCodesLeft: Array.isArray(u?.mfa_recovery_hashes) ? u.mfa_recovery_hashes.length : 0,
    });
  }

  if (path === "/api/me/mfa/recovery-codes" && method === "POST") {
    const auth = await getAuth(req);
    if (!auth) return json({ error: "Unauthorized" }, 401);
    const body = await req.json().catch(() => ({}));
    const [u] = await sql`SELECT * FROM users WHERE id = ${auth.sub}`;
    if (!u?.totp_secret) return json({ error: "Two-factor sign-in isn't set up." }, 400);
    if (mfaLocked(u.id)) return json({ error: MFA_LOCKED_MSG }, 429);
    const step = verifyTotp(decryptSecret(u.totp_secret), body.code, u.totp_last_step);
    if (step === null) {
      recordAttempt(`mfa:${u.id}`);
      return json({ error: "That code isn't right. Enter the current code from your authenticator app." }, 400);
    }
    attemptBuckets.delete(`mfa:${u.id}`);
    const { codes, hashes } = newRecoveryCodes();
    await sql`UPDATE users SET mfa_recovery_hashes = ${JSON.stringify(hashes)}::text::jsonb, totp_last_step = ${step} WHERE id = ${u.id}`;
    await logGdpr(auth, "MFA_RECOVERY_CODES_RENEWED", `New recovery codes issued for staff account #${u.id}`);
    return json({ recoveryCodes: codes });
  }

  return json({ error: "Not found" }, 404);
}

// ---- Login / public-form throttling (in-memory; resets on restart) ----
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_EMAIL = 5;
const LOGIN_MAX_PER_IP = 20;
const PUBLIC_REPORT_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_REPORT_MAX_PER_IP = 20;
const attemptBuckets = new Map<string, number[]>();

function recentAttempts(key: string, windowMs: number): number[] {
  const now = Date.now();
  const list = (attemptBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length) attemptBuckets.set(key, list);
  else attemptBuckets.delete(key);
  return list;
}
function recordAttempt(key: string) {
  const list = attemptBuckets.get(key) || [];
  list.push(Date.now());
  attemptBuckets.set(key, list);
}
// The caller can put anything in X-Forwarded-For, so its first entry must
// not be trusted (it let the per-IP login limit be bypassed). Railway's
// edge sets X-Real-IP to the connecting client's address; failing that,
// use the last X-Forwarded-For entry, which is the one the proxy appended.
function clientIp(req: Request, server: any): string {
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  try {
    return server?.requestIP(req)?.address || "unknown";
  } catch {
    return "unknown";
  }
}

function escapeHtml(s: any): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=(self)",
};

function withSecurityHeaders(res: Response, isApi: boolean): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!res.headers.has(k)) res.headers.set(k, v);
  }
  // Personal data must not be cached by browsers or intermediaries.
  if (isApi && !res.headers.has("Cache-Control")) res.headers.set("Cache-Control", "no-store");
  return res;
}

function isMgrOrAdmin(auth: any) {
  return !!auth && (auth.role === "ADMIN" || auth.role === "MANAGER");
}

async function getDaysToRespond(): Promise<number> {
  const [row] = await sql`SELECT days_to_respond FROM app_settings WHERE id = 1`;
  return row ? row.days_to_respond : 5;
}

// Every open incident must have a responsible manager allocated within this
// many hours of being reported (independent of the response SLA above). An
// admin can adjust the window on the Settings page; default is 24 hours.
async function getHoursToAllocate(): Promise<number> {
  const [row] = await sql`SELECT hours_to_allocate FROM app_settings WHERE id = 1`;
  return row ? row.hours_to_allocate : 24;
}

function hoursUntilDeadline(occurredAt: string, daysToRespond: number): number {
  const deadline = new Date(occurredAt).getTime() + daysToRespond * 86400000;
  return (deadline - Date.now()) / 3600000;
}

function incidentResponseStatus(occurredAt: string, status: string, daysToRespond: number): string | null {
  if (status === "CLOSED") return null;
  const hoursLeft = hoursUntilDeadline(occurredAt, daysToRespond);
  if (hoursLeft < 0) return "RED";
  if (hoursLeft <= 24) return "AMBER";
  return "GREEN";
}

// Flags incidents that still have no responsible manager allocated. Measured
// from createdAt (when the report landed), not occurredAt, since allocation
// is an administrative step that starts the moment the report is received.
// Once a responsible manager is set this returns null — only the response
// SLA above applies from then on.
function allocationStatus(createdAt: string, responsibleManagerId: number | null, status: string, hoursToAllocate: number): string | null {
  if (status === "CLOSED") return null;
  if (responsibleManagerId) return null;
  const hoursSinceCreated = (Date.now() - new Date(createdAt).getTime()) / 3600000;
  const hoursLeft = hoursToAllocate - hoursSinceCreated;
  if (hoursLeft < 0) return "RED";
  if (hoursLeft <= Math.min(4, hoursToAllocate)) return "AMBER";
  return "GREEN";
}

// How many hours a RED (breached) incident sits without being escalated to
// an admin before we send an escalation email.
const ESCALATION_BREACH_HOURS = 24;

// =====================================================================
// Regulatory compliance: duty of candour (CQC Regulation 20), RIDDOR and
// CQC statutory notifications. Each has a deadline that Dynamo tracks,
// alerts on, and checks before an incident can be closed.
// =====================================================================

// Regulation 20 harm scale. MODERATE and above (including prolonged
// psychological harm and death) can make an incident a notifiable safety
// incident, so a candour decision is required.
const HARM_LEVELS = ["NONE", "LOW", "MODERATE", "SEVERE", "PROLONGED_PSYCHOLOGICAL", "DEATH"];
const HARM_LABELS: Record<string, string> = {
  NONE: "No harm",
  LOW: "Low harm",
  MODERATE: "Moderate harm",
  SEVERE: "Severe harm",
  PROLONGED_PSYCHOLOGICAL: "Prolonged psychological harm",
  DEATH: "Death",
};
const CANDOUR_HARM = new Set(["MODERATE", "SEVERE", "PROLONGED_PSYCHOLOGICAL", "DEATH"]);

// RIDDOR report types and their deadlines in days from the date of the
// incident: 10 days, except over-7-day incapacitation (15 days).
const RIDDOR_TYPES: Record<string, { label: string; days: number }> = {
  DEATH: { label: "Work-related death", days: 10 },
  SPECIFIED_INJURY: { label: "Specified injury to a worker", days: 10 },
  OVER_7_DAY: { label: "Over-7-day incapacitation of a worker", days: 15 },
  NON_WORKER_HOSPITAL: { label: "Non-worker taken to hospital for treatment", days: 10 },
  DANGEROUS_OCCURRENCE: { label: "Dangerous occurrence", days: 10 },
};

// CQC statutory notifications must be sent "without delay"; Dynamo turns
// amber after 12 hours and red after 24 hours from when it was flagged.
const CQC_TYPES: Record<string, string> = {
  DEATH: "Death of a person using the service",
  SERIOUS_INJURY: "Serious injury",
  ABUSE: "Abuse or allegation of abuse",
  POLICE: "Incident reported to or investigated by the police",
  SERVICE_DISRUPTION: "Event that stops or may stop the service running safely",
  OTHER: "Other notification",
};
const CQC_TARGET_HOURS = 24;

// Internal target (days from the candour decision) for telling the person
// and sending the written follow-up. Regulation 20 says "as soon as
// reasonably practicable"; admins can tighten this on the Settings page.
let candourTargetDays = 10;
async function loadCandourTarget() {
  try {
    const [row] = await sql`SELECT candour_target_days FROM app_settings WHERE id = 1`;
    if (row?.candour_target_days) candourTargetDays = row.candour_target_days;
  } catch {}
}

function dateOnlyMs(v: any): number | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? null : d.getTime();
}

// RED (overdue), AMBER (due within amberHours), GREEN, or DONE.
function deadlineState(dueMs: number, done: boolean, amberHours: number): string {
  if (done) return "DONE";
  const hoursLeft = (dueMs - Date.now()) / 3600000;
  if (hoursLeft < 0) return "RED";
  if (hoursLeft <= amberHours) return "AMBER";
  return "GREEN";
}

function computeCompliance(row: any) {
  const harmTriggers = CANDOUR_HARM.has(row.harm_level);

  // ---- Duty of candour ----
  let candour: any = null;
  if (row.doc_notifiable === "NO") {
    candour = { state: "NOT_NOTIFIABLE" };
  } else if (row.doc_notifiable === "YES") {
    const missing: string[] = [];
    if (!row.doc_verbal_at) missing.push("person told in person");
    if (!row.doc_apology) missing.push("apology given");
    if (!row.doc_written_at) missing.push("written follow-up sent");
    const decidedMs = dateOnlyMs(row.doc_decided_at) ?? dateOnlyMs(row.created_at) ?? Date.now();
    const dueMs = decidedMs + candourTargetDays * 86400000;
    if (missing.length === 0) {
      candour = { state: row.doc_findings_shared_at ? "DONE" : "AWAITING_FINDINGS", dueAt: new Date(dueMs).toISOString(), missing: [] };
    } else {
      candour = { state: deadlineState(dueMs, false, 48), dueAt: new Date(dueMs).toISOString(), missing };
    }
  } else if (harmTriggers) {
    candour = { state: "DECISION_NEEDED" };
  }

  // ---- RIDDOR ----
  let riddor: any = null;
  if (row.riddor_reportable) {
    const type = RIDDOR_TYPES[row.riddor_type];
    const days = type ? type.days : 10; // unknown type: assume the shorter deadline
    const occurredMs = dateOnlyMs(row.occurred_at) ?? Date.now();
    const dueMs = occurredMs + days * 86400000;
    riddor = {
      state: deadlineState(dueMs, !!row.riddor_submitted_at, 72),
      dueAt: new Date(dueMs).toISOString(),
      days,
      typeMissing: !type,
    };
  }

  // ---- CQC notification ----
  let cqc: any = null;
  if (row.cqc_notifiable) {
    const flaggedMs = dateOnlyMs(row.cqc_flagged_at) ?? dateOnlyMs(row.created_at) ?? Date.now();
    const dueMs = flaggedMs + CQC_TARGET_HOURS * 3600000;
    cqc = {
      state: deadlineState(dueMs, !!row.cqc_submitted_at, 12),
      dueAt: new Date(dueMs).toISOString(),
      flaggedAt: new Date(flaggedMs).toISOString(),
    };
  }

  // ---- What must be done before the incident can be closed ----
  const closureBlockers: string[] = [];
  if (!row.harm_level) closureBlockers.push("Record the harm level (choose “No harm” if nobody was harmed).");
  if (harmTriggers && !row.doc_notifiable) {
    closureBlockers.push("Duty of candour: decide whether this is a notifiable safety incident.");
  }
  if (row.doc_notifiable === "YES") {
    if (!row.doc_verbal_at) closureBlockers.push("Duty of candour: record the date the person was told in person.");
    if (!row.doc_apology) closureBlockers.push("Duty of candour: confirm an apology was given.");
    if (!row.doc_written_at) closureBlockers.push("Duty of candour: record the date the written follow-up was sent.");
    if (!row.doc_findings_shared_at) closureBlockers.push("Duty of candour: record the date the findings were shared.");
  }
  if (row.riddor_reportable) {
    if (!RIDDOR_TYPES[row.riddor_type]) closureBlockers.push("RIDDOR: choose the report type.");
    if (!row.riddor_submitted_at) closureBlockers.push("RIDDOR: record the date the report was submitted to HSE.");
    if (!String(row.riddor_hse_ref || "").trim()) closureBlockers.push("RIDDOR: record the HSE reference number.");
  }
  if (row.cqc_notifiable) {
    if (!CQC_TYPES[row.cqc_type]) closureBlockers.push("CQC: choose the notification type.");
    if (!row.cqc_submitted_at) closureBlockers.push("CQC: record the date the notification was sent.");
  }
  // Sign-off is mandatory before closing.
  const blank = (v: any) => !String(v ?? "").trim();
  if (blank(row.signature_name)) closureBlockers.push("Sign-off: enter the signature (typed name).");
  if (blank(row.investigator_name)) closureBlockers.push("Investigator: choose the investigator at the top of the form.");
  if (blank(row.designation)) closureBlockers.push("Sign-off: enter the designation.");
  if (!row.sign_off_date) closureBlockers.push("Sign-off: enter the sign-off date.");

  return { candour, riddor, cqc, closureBlockers };
}

const COMPLIANCE_KIND_LABEL: Record<string, string> = {
  CANDOUR: "Duty of candour",
  RIDDOR: "RIDDOR report",
  CQC: "CQC notification",
};

// Emails managers/admins about duty of candour, RIDDOR and CQC deadlines
// that are due soon, overdue, or (for candour) waiting for a decision.
// Each alert is recorded so it is sent once per incident and stage, and
// only recorded when the email could actually be sent.
let complianceSweepRunning = false;
async function runComplianceSweep(): Promise<{ newAlerts: number; emailed: boolean }> {
  if (complianceSweepRunning) return { newAlerts: 0, emailed: false };
  complianceSweepRunning = true;
  try {
    const rows = (await sql`
      SELECT * FROM incidents
      WHERE status <> 'CLOSED' AND anonymised_at IS NULL
        AND (riddor_reportable OR cqc_notifiable OR doc_notifiable = 'YES'
             OR harm_level IN ('MODERATE', 'SEVERE', 'PROLONGED_PSYCHOLOGICAL', 'DEATH'))
    `) as any[];
    const pending: { incidentId: number; ref: string; kind: string; stage: string; text: string }[] = [];
    for (const row of rows) {
      const c = computeCompliance(row);
      const fmt = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
      const add = (kind: string, stage: string, text: string) => pending.push({ incidentId: row.id, ref: row.ref, kind, stage, text });
      if (c.candour?.state === "DECISION_NEEDED") {
        add("CANDOUR", "DECISION", `${HARM_LABELS[row.harm_level] || row.harm_level} recorded — decide whether this is a notifiable safety incident`);
      } else if (c.candour?.state === "RED" || c.candour?.state === "AMBER") {
        add("CANDOUR", c.candour.state === "RED" ? "OVERDUE" : "DUE_SOON",
          `${c.candour.state === "RED" ? "Overdue" : "Due"} ${fmt(c.candour.dueAt)} — still to do: ${c.candour.missing.join(", ")}`);
      }
      if (c.riddor && (c.riddor.state === "RED" || c.riddor.state === "AMBER")) {
        add("RIDDOR", c.riddor.state === "RED" ? "OVERDUE" : "DUE_SOON",
          `${c.riddor.state === "RED" ? "Overdue — was due" : "Due"} ${fmt(c.riddor.dueAt)} (${c.riddor.days}-day deadline)`);
      }
      if (c.cqc && (c.cqc.state === "RED" || c.cqc.state === "AMBER")) {
        add("CQC", c.cqc.state === "RED" ? "OVERDUE" : "DUE_SOON",
          `${c.cqc.state === "RED" ? "Not sent within 24 hours of being flagged" : "Must be sent without delay"} (flagged ${fmt(c.cqc.flaggedAt)})`);
      }
    }
    if (pending.length === 0) return { newAlerts: 0, emailed: false };

    // Drop alerts already sent.
    const sent = (await sql`
      SELECT incident_id, kind, stage FROM incident_deadline_alerts
      WHERE incident_id IN ${sql([...new Set(pending.map((p) => p.incidentId))])}
    `) as any[];
    const sentKeys = new Set(sent.map((s) => `${s.incident_id}|${s.kind}|${s.stage}`));
    const fresh = pending.filter((p) => !sentKeys.has(`${p.incidentId}|${p.kind}|${p.stage}`));
    if (fresh.length === 0) return { newAlerts: 0, emailed: false };

    const emails = await getMgrAndAdminEmails();
    const overdue = fresh.some((f) => f.stage === "OVERDUE");
    const subject = `${overdue ? "OVERDUE: " : ""}Regulatory deadlines need action — ${fresh.length} item${fresh.length === 1 ? "" : "s"}`;
    const text =
      `The following duty of candour, RIDDOR or CQC items need action:\n\n` +
      fresh.map((f) => `- ${f.ref} — ${COMPLIANCE_KIND_LABEL[f.kind]}: ${f.text}`).join("\n") +
      `\n\nOpen each incident in Dynamo to record what has been done.`;
    const html =
      `<p>The following duty of candour, RIDDOR or CQC items need action:</p><ul>` +
      fresh.map((f) => `<li><strong>${escapeHtml(f.ref)}</strong> — ${escapeHtml(COMPLIANCE_KIND_LABEL[f.kind])}: ${escapeHtml(f.text)}</li>`).join("") +
      `</ul><p>Open each incident in Dynamo to record what has been done.</p>`;
    const ok = await sendAlertEmail(emails, subject, text, html);
    if (ok) {
      for (const f of fresh) {
        await sql`
          INSERT INTO incident_deadline_alerts (incident_id, kind, stage) VALUES (${f.incidentId}, ${f.kind}, ${f.stage})
          ON CONFLICT (incident_id, kind, stage) DO NOTHING
        `;
      }
    }
    return { newAlerts: fresh.length, emailed: ok };
  } finally {
    complianceSweepRunning = false;
  }
}

function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

const INCIDENT_CATEGORIES = [
  "CLINICAL",
  "MEDICATION",
  "VEHICLE_DAMAGE",
  "SAFEGUARDING",
  "COMPLAINT",
  "NEAR_MISS",
  "VIOLENCE",
  "INFECTION_CONTROL",
  "GENERAL",
  "OTHER",
];
// "Other" asks the reporter to type the category (incidents.category_other,
// up to 100 characters). Added 29 Dec 2026 with "General" (Darren).
function cleanCategoryOther(category: string | null, v: any): string | null {
  if (category !== "OTHER") return null;
  return cleanText(v, 100);
}
function incidentCategoryLabel(row: any): string {
  if (!row?.category) return "";
  const other = row.category_other ?? row.categoryOther;
  if (row.category === "OTHER" && other) return `Other: ${other}`;
  return CATEGORY_LABEL_MAP[row.category] || row.category;
}

const INCIDENT_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const INCIDENT_STATUSES = ["OPEN", "INVESTIGATING", "CLOSED"];

const CATEGORY_LABEL_MAP: Record<string, string> = {
  CLINICAL: "Clinical",
  MEDICATION: "Medication",
  VEHICLE_DAMAGE: "Vehicle Damage",
  SAFEGUARDING: "Safeguarding",
  COMPLAINT: "Complaint",
  NEAR_MISS: "Near Miss",
  VIOLENCE: "Violence",
  INFECTION_CONTROL: "Infection Control",
  GENERAL: "General",
  OTHER: "Other",
};

// New incident references (since 31 Dec 2026): INC-0042 style, one running number that never
// resets. Earlier references ("31/12/2026 - 0001") are kept as they are. The number carries on
// from the highest INC number so far, or from the total number of incidents, whichever is larger,
// so the first one after the change matches the count (41 incidents -> INC-0042).
async function nextIncidentRef() {
  const [{ maxinc, total }] = await sql`
    SELECT
      COALESCE(MAX(CAST(SUBSTRING(ref FROM 5) AS INT)) FILTER (WHERE ref ~ '^INC-[0-9]+$'), 0) AS maxinc,
      COUNT(*)::int AS total
    FROM incidents
  `;
  const n = Math.max(Number(maxinc) || 0, Number(total) || 0) + 1;
  return `INC-${String(n).padStart(4, "0")}`;
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializeIncident(row: any, daysToRespond: number, hoursToAllocate: number) {
  return {
    id: row.id,
    ref: row.ref,
    reportedBy: row.reported_by,
    reporterName: row.reporter_name,
    occurredAt: row.occurred_at,
    location: row.location,
    severity: row.severity,
    likelihood: row.likelihood,
    impact: row.impact,
    category: row.category,
    categoryOther: row.category_other ?? null,
    categoryLabel: incidentCategoryLabel(row),
    description: row.description,
    peopleInvolved: row.people_involved,
    status: row.status,
    adminNotes: row.admin_notes,
    createdAt: row.created_at,
    responseStatus: incidentResponseStatus(row.occurred_at, row.status, daysToRespond),
    allocationStatus: allocationStatus(row.created_at, row.responsible_manager_id, row.status, hoursToAllocate),
    cadRef: row.cad_ref,
    callSign: row.call_sign,
    crewNames: row.crew_names,
    notifiedBy: row.notified_by,
    dateSentToManager: row.date_sent_to_manager,
    infoRequestBy: row.info_request_by,
    completedResponseDate: row.completed_response_date,
    outcome: row.outcome,
    recommendations: row.recommendations,
    lessonsLearnt: row.lessons_learnt,
    signatureName: row.signature_name,
    investigatorName: row.investigator_name,
    designation: row.designation,
    signOffDate: row.sign_off_date,
    responsibleManagerId: row.responsible_manager_id,
    responsibleManagerName: row.responsible_manager_name,
    onCallManagerInformed: row.on_call_manager_informed,
    onCallManagerName: row.on_call_manager_name,
    onCallManagerCalledAt: row.on_call_manager_called_at,
    vehicleReg: row.vehicle_reg,
    reporterEmail: row.is_anonymous ? null : row.reporter_email,
    isAnonymous: row.is_anonymous,
    escalatedAt: row.escalated_at,
    riddorReportable: row.riddor_reportable,
    cqcNotifiable: row.cqc_notifiable,
    relatedIncidentId: row.related_incident_id,
    relatedIncidentRef: row.related_incident_ref,
    mergedIntoId: row.merged_into_id || null,
    mergedIntoRef: row.merged_into_ref || null,
    mergedAt: row.merged_at || null,
    mergedRefs: row.merged_refs || [],
    displayRef: [row.ref, ...(row.merged_refs || [])].join(" + "),
    harmReported: row.harm_reported,
    harmLevel: row.harm_level,
    docNotifiable: row.doc_notifiable,
    docDecidedBy: row.doc_decided_by,
    docDecidedAt: row.doc_decided_at,
    docVerbalAt: toDateStr(row.doc_verbal_at),
    docApology: !!row.doc_apology,
    docWrittenAt: toDateStr(row.doc_written_at),
    docFindingsSharedAt: toDateStr(row.doc_findings_shared_at),
    docNotes: row.doc_notes,
    riddorType: row.riddor_type,
    riddorSubmittedAt: toDateStr(row.riddor_submitted_at),
    riddorHseRef: row.riddor_hse_ref,
    cqcType: row.cqc_type,
    cqcFlaggedAt: row.cqc_flagged_at,
    cqcSubmittedAt: toDateStr(row.cqc_submitted_at),
    cqcRef: row.cqc_ref,
    compliance: computeCompliance(row),
  };
}

async function logIncidentAudit(incidentId: number, auth: any, action: string, details?: string | null) {
  await sql`
    INSERT INTO incident_audit_log (incident_id, action, actor_id, actor_name, details)
    VALUES (${incidentId}, ${action}, ${auth?.sub || null}, ${auth?.name || null}, ${details || null})
  `;
}

const LIST_HIDDEN_FIELDS = [
  "description", "peopleInvolved", "crewNames", "reporterEmail", "adminNotes", "outcome",
  "recommendations", "lessonsLearnt", "docNotes", "onCallManagerName", "signatureName",
];
function listSafeIncident(inc: any) {
  const out = { ...inc };
  for (const k of LIST_HIDDEN_FIELDS) delete out[k];
  return out;
}

// ---- Opening an incident: reason required, logged in the audit trail ----
// Staff must give a reason to open an incident (POST /api/incidents/:id/open).
// The assigned investigator (investigator name matches their own name) and
// the responsible manager can open it without one. The incident window's own refreshes (GET) are only
// allowed for someone who opened it within OPEN_SESSION_HOURS.
const OPEN_SESSION_HOURS = 12;

function samePerson(a: any, b: any) {
  const n = (v: any) => String(v ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return !!n(a) && n(a) === n(b);
}

function isAssignedInvestigator(row: any, auth: any) {
  return samePerson(row.investigator_name, auth?.name);
}

// ---- Who can change an incident (Darren, 21 Dec 2026) ----
// Only the investigating (responsible) manager can edit an incident: the
// investigation form, photos/statements, corrective actions and policy links.
// While no manager is allocated, any manager with the section can allocate
// one (nothing else). Admins can reallocate at any time but can't edit.
// The responsible manager can hand it over from their own form.
function incidentRights(row: any, auth: any) {
  const live = row && row.status !== "CLOSED" && !row.merged_into_id;
  const isResp = !!row?.responsible_manager_id && row.responsible_manager_id === auth?.sub;
  return {
    canEdit: !!live && isResp,
    canAllocate: !!live && isMgrOrAdmin(auth) && (!row.responsible_manager_id || isResp || auth?.role === "ADMIN"),
  };
}
async function incidentEditRefusal(row: any, auth: any) {
  if (row.status === "CLOSED") return "This incident is closed and is now read-only.";
  if (row.merged_into_id) return "This report was merged into another incident and is read-only.";
  if (!row.responsible_manager_id) return "No investigator has been chosen yet. Choose one first; only they can then edit this incident.";
  const [m] = await sql`SELECT name FROM users WHERE id = ${row.responsible_manager_id}`;
  return `Only the investigator${m?.name ? ` (${m.name})` : ""} can edit this incident.`;
}
// Every note and field change goes into the incident's audit trail, with the
// full text of notes, so nothing written on the form is ever lost.
const INCIDENT_NOTE_FIELDS: [string, string][] = [
  ["admin_notes", "Admin notes"], ["outcome", "Outcome"], ["recommendations", "Recommendations"],
  ["lessons_learnt", "Lessons learnt / action plan"], ["doc_notes", "Duty of candour notes"],
];
const INCIDENT_PLAIN_FIELDS: [string, string][] = [
  ["likelihood", "Likelihood"], ["impact", "Impact"], ["cad_ref", "CAD Ref"], ["call_sign", "Call sign"],
  ["crew_names", "Crew names and grade"], ["notified_by", "Notified by"],
  ["date_sent_to_manager", "Date sent to manager"], ["info_request_by", "Information requested by"],
  ["completed_response_date", "Completed response date"], ["signature_name", "Signature"],
  ["investigator_name", "Investigator name"], ["designation", "Designation"], ["sign_off_date", "Sign-off date"],
  ["on_call_manager_informed", "On-call manager informed"], ["on_call_manager_name", "On-call manager name"],
  ["on_call_manager_called_at", "On-call manager called at"], ["related_incident_ref", "Related incident"],
];
function auditVal(v: any) {
  if (v === null || v === undefined || v === "") return "blank";
  if (v instanceof Date) return v.toISOString().slice(0, 16).replace("T", " ");
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}
async function logIncidentFieldChanges(id: number, auth: any, before: any, after: any) {
  const changed: string[] = [];
  for (const [col, label] of INCIDENT_NOTE_FIELDS) {
    const a = before[col] || "", b = after[col] || "";
    if (a === b) continue;
    changed.push(label);
    await logIncidentAudit(id, auth, b ? "NOTE_WRITTEN" : "NOTE_CLEARED",
      b ? `${label} written by ${auth.name}:\n${String(b).slice(0, 8000)}` : `${label} cleared by ${auth.name} (was: ${String(a).slice(0, 4000)})`);
  }
  for (const [col, label] of INCIDENT_PLAIN_FIELDS) {
    const a = auditVal(before[col]), b = auditVal(after[col]);
    if (a === b) continue;
    changed.push(label);
    await logIncidentAudit(id, auth, "FIELD_CHANGED", `${label}: ${a.slice(0, 500)} → ${b.slice(0, 500)} (by ${auth.name})`);
  }
  return changed;
}

async function openedRecently(incidentId: number, auth: any) {
  const [recent] = await sql`
    SELECT id FROM incident_audit_log
    WHERE incident_id = ${incidentId} AND action = 'VIEWED' AND actor_id = ${auth.sub}
      AND created_at > now() - make_interval(hours => ${OPEN_SESSION_HOURS})
    LIMIT 1
  `;
  return !!recent;
}

async function logBulkIncidentAudit(incidentIds: number[], auth: any, action: string, details: string) {
  const ids = [...new Set(incidentIds.filter((n) => Number.isInteger(n)))];
  if (!ids.length) return;
  await sql`
    INSERT INTO incident_audit_log (incident_id, action, actor_id, actor_name, details)
    SELECT id, ${action}, ${auth?.sub || null}, ${auth?.name || null}, ${details}
    FROM incidents WHERE id IN ${sql(ids)}
  `;
}

function serializeIncidentAuditEntry(row: any) {
  return {
    id: row.id,
    action: row.action,
    actorId: row.actor_id,
    actorName: row.actor_name,
    details: row.details,
    createdAt: row.created_at,
  };
}

function serializeCorrectiveAction(row: any) {
  return {
    id: row.id,
    incidentId: row.incident_id,
    incidentRef: row.incident_ref,
    description: row.description,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    dueDate: row.due_date,
    status: row.status,
    overdue: row.status !== 'DONE' && row.due_date && new Date(row.due_date) < new Date(new Date().toDateString()),
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function serializeSafetyAlert(row: any) {
  return {
    id: row.id,
    incidentId: row.incident_id,
    incidentRef: row.incident_ref,
    title: row.title,
    body: row.body,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    active: row.active,
    ackCount: row.ack_count !== undefined ? Number(row.ack_count) : undefined,
    staffCount: row.staff_count !== undefined ? Number(row.staff_count) : undefined,
    acknowledged: row.acknowledged !== undefined ? !!row.acknowledged : undefined,
  };
}

function serializeIncidentAttachment(row: any) {
  return {
    id: row.id,
    kind: row.kind,
    fileName: row.file_name,
    contentType: row.content_type,
    fileSize: row.file_size,
    uploadedBy: row.uploaded_by,
    uploadedByName: row.uploaded_by_name,
    createdAt: row.created_at,
  };
}

function fmtDocDate(value: any) {
  if (!value) return "";
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB");
}

function fmtDocDateTime(value: any) {
  const d = value ? new Date(value) : new Date();
  if (isNaN(d.getTime())) return "";
  const datePart = d.toLocaleDateString("en-GB");
  const timePart = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${datePart} ${timePart}`;
}

function docLabelRow(label: string, value: string) {
  return new TableRow({
    children: [
      new TableCell({
        width: { size: 35, type: WidthType.PERCENTAGE },
        children: [new Paragraph({ children: [new TextRun({ text: label, bold: true })] })],
      }),
      new TableCell({
        width: { size: 65, type: WidthType.PERCENTAGE },
        children: [new Paragraph(value || "")],
      }),
    ],
  });
}

function docFreeTextSection(heading: string, body: string) {
  return [
    new Paragraph({ text: heading, heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              children: (body ? body.split("\n") : [""]).map((line) => new Paragraph(line)),
            }),
          ],
        }),
      ],
    }),
  ];
}

function docAuditTrailSection(entries: any[]) {
  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      new TableCell({ width: { size: 22, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: "Timestamp", bold: true })] })] }),
      new TableCell({ width: { size: 20, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: "Action", bold: true })] })] }),
      new TableCell({ width: { size: 20, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: "By", bold: true })] })] }),
      new TableCell({ width: { size: 38, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: "Details", bold: true })] })] }),
    ],
  });
  const rows = (entries || []).map(
    (e: any) =>
      new TableRow({
        children: [
          new TableCell({ children: [new Paragraph(fmtDocDateTime(e.createdAt))] }),
          new TableCell({ children: [new Paragraph(e.action || "")] }),
          new TableCell({ children: [new Paragraph(e.actorName || "")] }),
          new TableCell({ children: [new Paragraph(e.details || "")] }),
        ],
      })
  );
  return [
    new Paragraph({ text: "Audit trail", heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: rows.length ? [headerRow, ...rows] : [headerRow],
    }),
  ];
}

// Maps a stored content-type to the image kind the "docx" library can embed.
// Anything else (e.g. heic, webp) is skipped from the embedded gallery but
// still listed in the attachments list below it.
function docxImageType(contentType: string | null | undefined): "jpg" | "png" | "gif" | "bmp" | null {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return "png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("gif")) return "gif";
  if (ct.includes("bmp")) return "bmp";
  return null;
}

type EmbeddablePhoto = {
  fileName: string;
  type: "jpg" | "png" | "gif" | "bmp";
  bytes: Uint8Array;
  width: number;
  height: number;
};

function docPhotosSection(photos: EmbeddablePhoto[], skippedCount: number) {
  if (photos.length === 0 && skippedCount === 0) return [];
  const MAX_WIDTH = 460;
  const blocks: Paragraph[] = [
    new Paragraph({ text: "Photographs", heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }),
  ];
  for (const photo of photos) {
    let { width, height } = photo;
    if (!width || !height) {
      width = MAX_WIDTH;
      height = Math.round(MAX_WIDTH * 0.75);
    } else if (width > MAX_WIDTH) {
      height = Math.round((height / width) * MAX_WIDTH);
      width = MAX_WIDTH;
    }
    blocks.push(
      new Paragraph({
        children: [
          new ImageRun({
            type: photo.type,
            data: photo.bytes,
            transformation: { width, height },
          } as any),
        ],
        spacing: { after: 60 },
      })
    );
    blocks.push(
      new Paragraph({
        children: [new TextRun({ text: photo.fileName, italics: true, size: 16 })],
        spacing: { after: 220 },
      })
    );
  }
  if (skippedCount > 0) {
    blocks.push(
      new Paragraph({
        children: [
          new TextRun({
            text: `${skippedCount} attached file${skippedCount === 1 ? "" : "s"} could not be previewed in this document and ${skippedCount === 1 ? "is" : "are"} available in Dynamo.`,
            italics: true,
            size: 16,
          }),
        ],
      })
    );
  }
  return blocks;
}

// "Yes" / "No" for the notifiable-safety-incident question. With no harm or
// low harm recorded the duty of candour can't apply, so the answer is "No"
// even though no decision was needed; "Not decided" only when the harm level
// is moderate or worse (or not recorded) and nobody has decided yet.
function candourAnswer(incident: any): string {
  if (incident.docNotifiable === "YES") return "Yes";
  if (incident.docNotifiable === "NO") return "No";
  if (incident.harmLevel && !CANDOUR_HARM.has(incident.harmLevel)) return "No";
  return "Not decided";
}

// Duty of candour, RIDDOR and CQC record for the exported report — the
// evidence an inspector asks for. Shared by the PDF and Word exports.
function regulatoryPairs(incident: any): [string, string][] {
  const yesNo = (v: any) => (v ? "Yes" : "No");
  const rows: [string, string][] = [
    ["Harm level:", HARM_LABELS[incident.harmLevel] || "Not recorded"],
    ["Reporter said someone was hurt / safeguarding:",
      incident.harmReported === true ? "Yes" : incident.harmReported === false ? "No" : "Not asked"],
    ["Notifiable safety incident (duty of candour):", candourAnswer(incident)],
  ];
  if (incident.docNotifiable) {
    rows.push(["Decision recorded by:",
      `${incident.docDecidedBy || ""}${incident.docDecidedAt ? " on " + fmtDocDate(incident.docDecidedAt) : ""}`]);
  }
  if (incident.docNotifiable === "YES") {
    rows.push(
      ["Person told in person:", fmtDocDate(incident.docVerbalAt)],
      ["Apology given:", yesNo(incident.docApology)],
      ["Written follow-up sent:", fmtDocDate(incident.docWrittenAt)],
      ["Findings shared:", fmtDocDate(incident.docFindingsSharedAt)],
    );
  }
  if (incident.docNotes) rows.push(["Candour notes:", incident.docNotes]);
  rows.push(["RIDDOR reportable:", yesNo(incident.riddorReportable)]);
  if (incident.riddorReportable) {
    rows.push(
      ["RIDDOR type:", RIDDOR_TYPES[incident.riddorType]?.label || "Not recorded"],
      ["RIDDOR deadline:", incident.compliance?.riddor?.dueAt ? fmtDocDate(incident.compliance.riddor.dueAt) : ""],
      ["Submitted to HSE:", fmtDocDate(incident.riddorSubmittedAt)],
      ["HSE reference:", incident.riddorHseRef || ""],
    );
  }
  rows.push(["CQC notifiable:", yesNo(incident.cqcNotifiable)]);
  if (incident.cqcNotifiable) {
    rows.push(
      ["CQC notification type:", CQC_TYPES[incident.cqcType] || "Not recorded"],
      ["Flagged:", incident.cqcFlaggedAt ? fmtDocDateTime(incident.cqcFlaggedAt) : ""],
      ["Notification sent:", fmtDocDate(incident.cqcSubmittedAt)],
      ["CQC reference:", incident.cqcRef || ""],
    );
  }
  return rows;
}

function docRegulatorySection(incident: any) {
  return [
    new Paragraph({ text: "Regulatory reporting", heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: regulatoryPairs(incident).map(([l, v]) => docLabelRow(l, v)),
    }),
  ];
}

// Converts an uploaded image to an upright JPEG for the PDF. Uses sharp for
// any format it can read (JPEG, PNG, WebP, GIF, TIFF, AVIF…), applying the
// phone's EXIF rotation and capping the size at 1600px. If sharp can't read
// it, a plain JPEG/PNG is still used as-is; anything else returns null.
// sharp is native code, so it's loaded lazily: if it ever fails to load,
// Dynamo still starts and the PDF falls back to plain JPEG/PNG photos.
let sharpLoader: Promise<any> | null = null;
function loadSharp(): Promise<any> {
  if (!sharpLoader) {
    sharpLoader = import("sharp").then((m) => m.default).catch((err) => {
      console.log(`sharp unavailable, PDF photos limited to JPEG/PNG: ${err}`);
      return null;
    });
  }
  return sharpLoader;
}

async function toEmbeddableJpeg(bytes: Uint8Array): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  try {
    const sharp = await loadSharp();
    if (!sharp) throw new Error("sharp unavailable");
    const { data, info } = await sharp(Buffer.from(bytes))
      .rotate()
      .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    return { bytes: new Uint8Array(data), width: info.width, height: info.height };
  } catch (err) {
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (!isJpeg && !isPng) return null;
    try {
      const d = imageSize(bytes);
      return { bytes, width: d.width || 0, height: d.height || 0 };
    } catch {
      return { bytes, width: 0, height: 0 };
    }
  }
}

// ---- PDF export of a single incident (the investigation form) ----
// DejaVu Sans covers characters the built-in PDF fonts can't (e.g. the
// "→" in audit entries); falls back to Helvetica if the font isn't found.
function pdfFontPaths(): { regular: string; bold: string; italic: string } | null {
  try {
    const pkg = Bun.resolveSync("dejavu-fonts-ttf/package.json", import.meta.dir);
    const dir = pkg.replace(/package\.json$/, "ttf/");
    return { regular: dir + "DejaVuSans.ttf", bold: dir + "DejaVuSans-Bold.ttf", italic: dir + "DejaVuSans-Oblique.ttf" };
  } catch (err) {
    console.log(`PDF fonts not found, using Helvetica: ${err}`);
    return null;
  }
}

async function buildIncidentPdf(incident: any, photos: EmbeddablePhoto[] = [], skippedPhotoCount = 0): Promise<Uint8Array> {
  const generatedAt = fmtDocDateTime(new Date());
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 50, bottom: 60, left: 50, right: 50 },
    bufferPages: true,
    info: { Title: `Incident Report ${incident.ref || ""}`, Author: PRIVACY.controller, Subject: "Investigation response form" },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));

  const fonts = pdfFontPaths();
  if (fonts) {
    doc.registerFont("R", fonts.regular);
    doc.registerFont("B", fonts.bold);
    doc.registerFont("I", fonts.italic);
  } else {
    doc.registerFont("R", "Helvetica");
    doc.registerFont("B", "Helvetica-Bold");
    doc.registerFont("I", "Helvetica-Oblique");
  }

  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const LINE = "#9a9a9a";
  const FILL = "#f2f2f2";
  const ensure = (h: number) => { if (doc.y + h > bottom()) doc.addPage(); };

  const heading = (text: string) => {
    ensure(40);
    doc.moveDown(0.8);
    doc.font("B").fontSize(13).fillColor("#000").text(text, left, doc.y, { width });
    doc.moveDown(0.3);
  };

  // Two-column label/value table with borders; rows split across pages.
  const table = (rows: [string, string][]) => {
    const labelW = width * 0.38;
    const valueW = width - labelW;
    const pad = 5;
    for (const [label, value] of rows) {
      doc.fontSize(10);
      const lh = doc.font("B").heightOfString(label, { width: labelW - pad * 2 });
      const vh = doc.font("R").heightOfString(value || " ", { width: valueW - pad * 2 });
      const h = Math.max(lh, vh) + pad * 2;
      ensure(Math.min(h, 200));
      const y = doc.y;
      doc.rect(left, y, labelW, h).fillAndStroke(FILL, LINE);
      doc.rect(left + labelW, y, valueW, h).stroke(LINE);
      doc.fillColor("#000").font("B").text(label, left + pad, y + pad, { width: labelW - pad * 2 });
      doc.font("R").text(value || "", left + labelW + pad, y + pad, { width: valueW - pad * 2 });
      doc.x = left;
      doc.y = y + h;
    }
  };

  // Boxed free-text section; long text flows onto further pages.
  const textBox = (title: string, body: string) => {
    heading(title);
    const pad = 6;
    const text = body && body.trim() ? body : " ";
    doc.font("R").fontSize(10);
    const paragraphs = text.split("\n");
    let first = true;
    for (const para of paragraphs) {
      const h = doc.heightOfString(para || " ", { width: width - pad * 2 }) + (first ? pad : 0);
      if (doc.y + Math.min(h, 60) > bottom()) doc.addPage();
      const y = doc.y;
      doc.text(para || " ", left + pad, y + (first ? pad : 0), { width: width - pad * 2 });
      const endY = doc.y;
      doc.moveTo(left, y).lineTo(left, endY).moveTo(left + width, y).lineTo(left + width, endY).stroke(LINE);
      if (first) doc.moveTo(left, y).lineTo(left + width, y).stroke(LINE);
      first = false;
    }
    doc.y += pad;
    doc.moveTo(left, doc.y - pad).lineTo(left, doc.y).moveTo(left + width, doc.y - pad).lineTo(left + width, doc.y).stroke(LINE);
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).stroke(LINE);
    doc.x = left;
  };

  // ---- Title ----
  doc.font("B").fontSize(20).fillColor("#000").text("Incident Report", left, doc.y, { width });
  doc.font("B").fontSize(12).text("Investigation response form", { width });
  doc.moveDown(0.3);
  doc.font("I").fontSize(9).fillColor("#444").text(`Form generated: ${generatedAt}`, { width });
  doc.fillColor("#000");
  doc.moveDown(0.8);

  table([
    ["Date of incident:", fmtDocDate(incident.occurredAt)],
    ["Incident Ref:", incident.ref || ""],
    ["Investigator:", incident.responsibleManagerName || "Not chosen yet"],
    ["Vehicle registration:", incident.vehicleReg || ""],
    ["Reporter email:", incident.reporterEmail || ""],
    ["CAD Ref:", incident.cadRef || ""],
    ["Call sign:", incident.callSign || ""],
    ["Crew names and grade:", incident.crewNames || ""],
    ["Reported by:", incident.reporterName || incident.notifiedBy || ""],
    ["On-call manager informed:", incident.onCallManagerInformed
      ? `Yes${incident.onCallManagerName ? " — " + incident.onCallManagerName : ""}${incident.onCallManagerCalledAt ? " at " + incident.onCallManagerCalledAt : ""}`
      : "No"],
    ["Date sent to manager:", fmtDocDate(incident.dateSentToManager)],
    ["Further information request by:", fmtDocDate(incident.infoRequestBy)],
    ["Completed response date:", fmtDocDate(incident.completedResponseDate)],
  ]);

  // ---- Action required box ----
  doc.moveDown(0.8);
  {
    const pad = 8;
    const t1 = "Please note the Completed Response Date above and ensure completed documentation is forwarded to the investigator (sender of this form) by this date. Completed responses submitted ahead of this date would be appreciated.";
    const t2 = "Any request for further information or documentation must be made within three calendar days of receipt of this document.";
    doc.fontSize(10);
    const h = doc.font("B").heightOfString("Action required", { width: width - pad * 2 })
      + doc.font("R").heightOfString(t1, { width: width - pad * 2 })
      + doc.heightOfString(t2, { width: width - pad * 2 }) + pad * 2 + 8;
    ensure(h);
    const y = doc.y;
    doc.rect(left, y, width, h).stroke(LINE);
    doc.font("B").text("Action required", left + pad, y + pad, { width: width - pad * 2 });
    doc.font("R").text(t1, { width: width - pad * 2 });
    doc.moveDown(0.3);
    doc.text(t2, { width: width - pad * 2 });
    doc.x = left;
    doc.y = y + h;
  }

  textBox("Incident description", incident.description || "");
  textBox("Outcome of investigation", incident.outcome || "");
  textBox("Recommendations / conclusions", incident.recommendations || "");
  textBox("Lessons learnt / action plan", incident.lessonsLearnt || "");

  heading("Sign-off");
  table([
    ["Signature:", incident.signatureName || ""],
    ["Investigator name:", incident.investigatorName || ""],
    ["Designation:", incident.designation || ""],
    ["Date:", fmtDocDate(incident.signOffDate)],
  ]);

  heading("Regulatory reporting");
  table(regulatoryPairs(incident));

  // ---- Photographs (PDF can embed JPEG and PNG) ----
  const embeddable = photos.filter((p) => p.type === "jpg" || p.type === "png");
  const skipped = skippedPhotoCount + (photos.length - embeddable.length);
  if (embeddable.length || skipped) {
    heading("Photographs");
    for (const photo of embeddable) {
      const maxW = Math.min(width, 420);
      const maxH = 420;
      let w = photo.width || maxW;
      let h = photo.height || Math.round(maxW * 0.75);
      const scale = Math.min(1, maxW / w, maxH / h);
      w = w * scale; h = h * scale;
      ensure(h + 24);
      try {
        doc.image(Buffer.from(photo.bytes), left, doc.y, { width: w, height: h });
        doc.y += h + 3;
      } catch (err) {
        console.log(`PDF: could not embed ${photo.fileName}: ${err}`);
      }
      doc.font("I").fontSize(8).fillColor("#444").text(photo.fileName, left, doc.y, { width });
      doc.fillColor("#000");
      doc.moveDown(0.8);
    }
    if (skipped) {
      doc.font("I").fontSize(9).fillColor("#444")
        .text(`${skipped} attached file${skipped === 1 ? "" : "s"} could not be shown in this document and ${skipped === 1 ? "is" : "are"} available in Dynamo.`, left, doc.y, { width });
      doc.fillColor("#000");
    }
  }

  // ---- Audit trail ----
  heading("Audit trail");
  {
    const cols = [0.22, 0.2, 0.18, 0.4].map((f) => f * width);
    const pad = 4;
    const row = (cells: string[], bold: boolean) => {
      doc.fontSize(8.5).font(bold ? "B" : "R");
      const h = Math.max(...cells.map((c, i) => doc.heightOfString(c || " ", { width: cols[i] - pad * 2 }))) + pad * 2;
      if (doc.y + h > bottom()) {
        doc.addPage();
        if (!bold) row(["Timestamp", "Action", "By", "Details"], true);
        doc.fontSize(8.5).font(bold ? "B" : "R");
      }
      const y = doc.y;
      let x = left;
      cells.forEach((c, i) => {
        if (bold) doc.rect(x, y, cols[i], h).fillAndStroke(FILL, LINE);
        else doc.rect(x, y, cols[i], h).stroke(LINE);
        doc.fillColor("#000").text(c || "", x + pad, y + pad, { width: cols[i] - pad * 2 });
        x += cols[i];
      });
      doc.x = left;
      doc.y = y + h;
    };
    row(["Timestamp", "Action", "By", "Details"], true);
    for (const e of incident.auditTrail || []) {
      row([fmtDocDateTime(e.createdAt), String(e.action || "").replace(/_/g, " "), e.actorName || "", e.details || ""], false);
    }
  }

  // ---- Footer on every page ----
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - 40;
    const oldBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font("R").fontSize(8).fillColor("#555");
    doc.text(`QA4 · August 2025 v2 · ${incident.ref || ""} · Generated: ${generatedAt}`, left, y, { width: width - 80, lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + width - 80, y, { width: 80, align: "right", lineBreak: false });
    doc.page.margins.bottom = oldBottom;
  }

  doc.end();
  await done;
  return new Uint8Array(Buffer.concat(chunks));
}

async function buildIncidentDocx(incident: any, photos: EmbeddablePhoto[] = [], skippedPhotoCount = 0) {
  const generatedAt = fmtDocDateTime(new Date());
  const doc = new Document({
    sections: [
      {
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                children: [new TextRun("QA4\tAugust 2025 v2\tGenerated: " + generatedAt)],
              }),
            ],
          }),
        },
        children: [
          new Paragraph({ text: "Incident Report", heading: HeadingLevel.HEADING_1 }),
          new Paragraph({ text: "Investigation response form", heading: HeadingLevel.HEADING_3, spacing: { after: 200 } }),
          new Paragraph({
            children: [new TextRun({ text: `Form generated: ${generatedAt}`, italics: true, size: 18 })],
            spacing: { after: 200 },
          }),

          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              docLabelRow("Date of incident:", fmtDocDate(incident.occurredAt)),
              docLabelRow("Incident Ref:", incident.ref || ""),
              docLabelRow("Investigator:", incident.responsibleManagerName || "Not chosen yet"),
              docLabelRow("Vehicle registration:", incident.vehicleReg || ""),
              docLabelRow("Reporter email:", incident.reporterEmail || ""),
              docLabelRow("CAD Ref:", incident.cadRef || ""),
              docLabelRow("Call sign:", incident.callSign || ""),
              docLabelRow("Crew names and grade:", incident.crewNames || ""),
              docLabelRow("Reported by:", incident.reporterName || incident.notifiedBy || ""),
              docLabelRow(
                "On-call manager informed:",
                incident.onCallManagerInformed
                  ? `Yes${incident.onCallManagerName ? " — " + incident.onCallManagerName : ""}${incident.onCallManagerCalledAt ? " at " + incident.onCallManagerCalledAt : ""}`
                  : "No"
              ),
              docLabelRow("Date sent to manager:", fmtDocDate(incident.dateSentToManager)),
              docLabelRow("Further information request by:", fmtDocDate(incident.infoRequestBy)),
              docLabelRow("Completed response date:", fmtDocDate(incident.completedResponseDate)),
            ],
          }),

          new Paragraph({ spacing: { before: 200 } }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              new TableRow({
                children: [
                  new TableCell({
                    children: [
                      new Paragraph({ children: [new TextRun({ text: "Action required", bold: true })] }),
                      new Paragraph(
                        "Please note the Completed Response Date above and ensure completed documentation is forwarded to the investigator (sender of this form) by this date. Completed responses submitted ahead of this date would be appreciated."
                      ),
                      new Paragraph(
                        "Any request for further information or documentation must be made within three calendar days of receipt of this document."
                      ),
                    ],
                  }),
                ],
              }),
            ],
          }),

          ...docFreeTextSection("Incident description", incident.description || ""),
          ...docFreeTextSection("Outcome of investigation", incident.outcome || ""),
          ...docFreeTextSection("Recommendations / conclusions", incident.recommendations || ""),
          ...docFreeTextSection("Lessons learnt / action plan", incident.lessonsLearnt || ""),

          new Paragraph({ text: "Sign-off", heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              docLabelRow("Signature:", incident.signatureName || ""),
              docLabelRow("Investigator name:", incident.investigatorName || ""),
              docLabelRow("Designation:", incident.designation || ""),
              docLabelRow("Date:", fmtDocDate(incident.signOffDate)),
            ],
          }),

          ...docRegulatorySection(incident),

          ...docPhotosSection(photos, skippedPhotoCount),

          ...docAuditTrailSection(incident.auditTrail || []),
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}

function countTableSection(heading: string, counts: { label: string; count: number }[]) {
  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      new TableCell({ width: { size: 70, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: heading, bold: true })] })] }),
      new TableCell({ width: { size: 30, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: "Count", bold: true })] })] }),
    ],
  });
  const rows = counts.map(
    (c) =>
      new TableRow({
        children: [
          new TableCell({ children: [new Paragraph(c.label)] }),
          new TableCell({ children: [new Paragraph(String(c.count))] }),
        ],
      })
  );
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: rows.length ? [headerRow, ...rows] : [headerRow],
  });
}

function countBy(incidents: any[], key: string): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const i of incidents) {
    const label = i[key] || "Not specified";
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}

async function buildIncidentSummaryDocx(incidents: any[], range: { from?: string; to?: string }) {
  const generatedAt = fmtDocDateTime(new Date());
  const rangeLabel =
    range.from || range.to
      ? `${range.from ? fmtDocDate(range.from) : "the start"} to ${range.to ? fmtDocDate(range.to) : "now"}`
      : "all recorded incidents";
  const overdue = incidents.filter((i: any) => i.responseStatus === "RED");
  const riddor = incidents.filter((i: any) => i.riddorReportable);
  const cqc = incidents.filter((i: any) => i.cqcNotifiable);

  const overdueRows = overdue.map(
    (i: any) =>
      new TableRow({
        children: [
          new TableCell({ children: [new Paragraph(i.ref || "")] }),
          new TableCell({ children: [new Paragraph(i.categoryLabel || CATEGORY_LABEL_MAP[i.category] || i.category || "")] }),
          new TableCell({ children: [new Paragraph(i.severity || "")] }),
          new TableCell({ children: [new Paragraph(i.responsibleManagerName || "Unassigned")] }),
        ],
      })
  );
  const overdueHeader = new TableRow({
    tableHeader: true,
    children: [
      new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Ref", bold: true })] })] }),
      new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Category", bold: true })] })] }),
      new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Severity", bold: true })] })] }),
      new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Investigator", bold: true })] })] }),
    ],
  });

  const doc = new Document({
    sections: [
      {
        footers: {
          default: new Footer({
            children: [new Paragraph({ children: [new TextRun("Dynamo incident summary\tGenerated: " + generatedAt)] })],
          }),
        },
        children: [
          new Paragraph({ text: "Incident Reporting — Summary Report", heading: HeadingLevel.HEADING_1 }),
          new Paragraph({
            children: [new TextRun({ text: `Covering ${rangeLabel}. Generated: ${generatedAt}. Total incidents: ${incidents.length}.`, italics: true, size: 18 })],
            spacing: { after: 200 },
          }),

          new Paragraph({ text: "By category", heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } }),
          countTableSection("Category", countBy(incidents.map((i: any) => ({ category: i.categoryLabel || CATEGORY_LABEL_MAP[i.category] || i.category })), "category")),

          new Paragraph({ text: "By severity", heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } }),
          countTableSection("Severity", countBy(incidents, "severity")),

          new Paragraph({ text: "By status", heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } }),
          countTableSection("Status", countBy(incidents, "status")),

          new Paragraph({ text: "By vehicle", heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } }),
          countTableSection("Vehicle", countBy(incidents, "vehicleReg")),

          new Paragraph({ text: "By location", heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } }),
          countTableSection("Location", countBy(incidents, "location")),

          new Paragraph({
            text: `Overdue response (${overdue.length})`,
            heading: HeadingLevel.HEADING_2,
            spacing: { before: 240, after: 100 },
          }),
          new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: overdueRows.length ? [overdueHeader, ...overdueRows] : [overdueHeader] }),

          new Paragraph({
            text: `Regulatory flags — RIDDOR reportable: ${riddor.length}, CQC notifiable: ${cqc.length}`,
            heading: HeadingLevel.HEADING_2,
            spacing: { before: 240, after: 100 },
          }),
          new Paragraph(
            riddor.length || cqc.length
              ? [...riddor.map((i: any) => i.ref + " (RIDDOR)"), ...cqc.map((i: any) => i.ref + " (CQC)")].join(", ")
              : "None flagged for this period."
          ),
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}

function sanitizeFileName(name: string) {
  return String(name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100);
}

// Password rule (Art. 32): at least 12 characters, not a well-known
// password, and not built from the person's email name. Returns the
// problem to show the user, or null if the password is acceptable.
const COMMON_PASSWORDS = new Set([
  "password", "password1", "password12", "password123", "password1234", "password123!", "changeme", "changeme123",
  "changeme123!", "qwerty", "qwerty123", "qwertyuiop", "letmein", "welcome", "welcome1", "welcome123", "admin",
  "admin123", "iloveyou", "123456789012", "111111111111", "abc123456789", "dynamo", "dynamo123", "ambulance",
]);
function passwordProblem(pw: any, email?: any): string | null {
  const p = String(pw ?? "");
  if (p.length < 12) return "Password must be at least 12 characters.";
  if (p.length > 200) return "Password is too long (200 characters max).";
  const lower = p.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(p)) return "That password is too common. Choose something harder to guess.";
  const local = String(email ?? "").split("@")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
  if (local.length >= 4 && lower.replace(/[^a-z0-9]/g, "").includes(local)) return "Password must not contain your email name.";
  return null;
}

function genTempPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// ---- Invite and password reset links (30 Nov 2026) ----
const INVITE_LINK_HOURS = 72;
const RESET_LINK_HOURS = 24;
function hashLinkToken(t: string) {
  return createHash("sha256").update("dynamo-link-v1:" + t).digest("hex");
}
// Makes a new one-time link and cancels any earlier unused link for that person.
async function createAccountLink(userId: number, purpose: "INVITE" | "RESET", auth: any, origin: string) {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = Buffer.from(bytes).toString("base64url");
  const hours = purpose === "INVITE" ? INVITE_LINK_HOURS : RESET_LINK_HOURS;
  await sql`UPDATE account_links SET used_at = now() WHERE user_id = ${userId} AND used_at IS NULL`;
  const [row] = await sql`
    INSERT INTO account_links (user_id, purpose, token_hash, created_by, expires_at)
    VALUES (${userId}, ${purpose}, ${hashLinkToken(token)}, ${auth?.sub || null}, now() + ${hours + " hours"}::interval)
    RETURNING expires_at
  `;
  await logGdpr(auth, purpose === "INVITE" ? "INVITE_LINK_CREATED" : "RESET_LINK_CREATED",
    `${purpose === "INVITE" ? "Invite" : "Password reset"} link created for staff account #${userId} (valid ${hours} hours)`);
  return { url: `${origin}/set-password?token=${token}`, expiresAt: row.expires_at, purpose };
}
async function findAccountLink(token: string) {
  if (!token || token.length < 20) return null;
  const [row] = await sql`
    SELECT l.id, l.user_id, l.purpose, l.expires_at, l.used_at, u.name, u.email, u.active, u.removed_at
    FROM account_links l JOIN users u ON u.id = l.user_id WHERE l.token_hash = ${hashLinkToken(token)}
  `;
  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now() || !row.active || row.removed_at) return null;
  return row;
}

// ---- Audit log (30 Nov 2026) ----
const AUDIT_RETENTION_YEARS = 6;
// /api/incidents/changes is a background "anything new?" check (counts only, no
// personal data), polled by open incident lists, so it would flood the log.
const AUDIT_SKIP = new Set(["/api/health", "/api/auth/me", "/api/incidents/changes"]);
function auditSection(path: string, method: string, url: URL): string {
  const secs = sectionsForRequest(path, method, url);
  if (secs) return secs[0];
  if (path.startsWith("/api/public/incidents")) return "safety";
  if (path.startsWith("/api/public/vdi")) return "fleet";
  if (path.startsWith("/api/public/drug-bags")) return "medication";
  if (path.startsWith("/api/public/gases") || path.startsWith("/api/public/ipc")) return "ipc";
  if (path.startsWith("/api/gdpr")) return "admin";
  if (path.startsWith("/api/audit") || path.startsWith("/api/backups") || path.startsWith("/api/system") || path.startsWith("/api/email")) return "admin";
  if (path === "/api/staff") return "resources";
  if (path.startsWith("/api/auth") || path.startsWith("/api/me") || path.startsWith("/api/account-link")) return "account";
  if (path.startsWith("/api/settings") || path.startsWith("/api/digest")) return "account";
  return "other";
}
function auditAction(path: string, method: string, status: number): string {
  if (status === 403) return "REFUSED";
  if (/\/(export|download)(\b|\/|-)|export-summary|\/api\/gdpr\/export|\/api\/audit\/export/.test(path)) return "EXPORT";
  if (path.endsWith("/open")) return "OPEN";
  if (method === "GET") return "VIEW";
  if (method === "DELETE") return "DELETE";
  if (method === "POST") return "CREATE";
  return "UPDATE";
}
function auditRecord(path: string): { type: string | null; id: string | null } {
  const parts = path.replace(/^\/api\//, "").split("/").filter(Boolean);
  const type = parts[0] === "public" ? `public/${parts[1] || ""}` : parts[0] || null;
  const idPart = parts.find((p) => /^\d+$/.test(p)) || null;
  return { type, id: idPart };
}
// Never throws and never delays the response.
function writeAudit(e: { actorId?: number | null; actorName?: string | null; actorRole?: string | null; action: string; section?: string | null; method?: string; path?: string; recordType?: string | null; recordId?: string | null; status?: number; ip?: string; details?: string | null }) {
  sql`
    INSERT INTO audit_log (actor_id, actor_name, actor_role, action, section, method, path, record_type, record_id, status, ip, details)
    VALUES (${e.actorId ?? null}, ${e.actorName ?? null}, ${e.actorRole ?? null}, ${e.action}, ${e.section ?? null}, ${e.method ?? null},
      ${e.path ?? null}, ${e.recordType ?? null}, ${e.recordId ?? null}, ${e.status ?? null}, ${e.ip ?? null}, ${e.details ?? null})
  `.catch((err: any) => console.log(`audit write failed: ${err}`));
}
// Called for every request after the response is ready.
async function auditRequest(req: Request, reqCopy: Request | null, res: Response, ip: string) {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  if (!path.startsWith("/api/") || AUDIT_SKIP.has(path)) return;
  const status = res.status;
  // Sign-in steps: record success or failure with the account involved.
  if (path === "/api/auth/microsoft/start" || path === "/api/auth/microsoft/callback" || path === "/api/auth/config") return; // callback failures are logged by msFail
  if (path === "/api/auth/login" || path === "/api/auth/mfa/verify" || path === "/api/auth/mfa/enable" || path === "/api/auth/microsoft/exchange") {
    let body: any = {};
    try { body = reqCopy ? await reqCopy.json() : {}; } catch {}
    let out: any = {};
    try { out = await res.clone().json(); } catch {}
    let who: any = null;
    if (body.mfaToken) { try { const p: any = jwt.verify(body.mfaToken, JWT_SECRET); who = { id: p.sub }; } catch {} }
    if (out?.user) who = out.user;
    if (!who?.name && who?.id) { const [u] = await sql`SELECT id, name, role FROM users WHERE id = ${who.id}`; if (u) who = u; }
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : null;
    // A wrong password for a real account is recorded against that account,
    // so failed sign-ins can be monitored per person.
    if (!who?.id && email) { const [u] = await sql`SELECT id, name, role FROM users WHERE lower(email) = ${email}`; if (u) who = u; }
    const ok = status === 200 && !!out?.token;
    const stepOk = status === 200 && (out?.mfaRequired || out?.mfaSetupRequired);
    if (stepOk) return; // password right, waiting for the code: logged at the next step
    writeAudit({
      actorId: who?.id ?? null, actorName: who?.name ?? (email ? `(attempted: ${email})` : null), actorRole: who?.role ?? null,
      action: ok ? "SIGN_IN" : "SIGN_IN_FAILED", section: "account", method, path, status, ip,
      details: ok ? (path === "/api/auth/microsoft/exchange" ? "Sign in with Microsoft (MFA by Microsoft)" : path === "/api/auth/login" ? "Password only (two-factor not required)" : "Password and two-factor code") : (out?.error || null),
    });
    return;
  }
  let actor: any = null;
  const h = req.headers.get("authorization");
  if (h?.startsWith("Bearer ")) { try { const p: any = jwt.verify(h.slice(7), JWT_SECRET); if (!p.purpose) actor = p; } catch {} }
  const isPublic = path.startsWith("/api/public/") || path.startsWith("/api/account-link");
  if (!actor && !isPublic) return; // signed-out noise (expired sessions etc.)
  if (isPublic && method === "GET") return; // form set-up lookups
  const rec = auditRecord(path);
  writeAudit({
    actorId: actor?.sub ?? null,
    actorName: actor?.name ?? (path.startsWith("/api/account-link") ? "Link holder (set-password page)" : "Public QR form"),
    actorRole: actor?.role ?? null,
    action: auditAction(path, method, status), section: auditSection(path, method, url), method,
    path: path + (url.search && url.search.length < 300 ? url.search.replace(/token=[^&]+/, "token=…") : ""),
    recordType: rec.type, recordId: rec.id, status, ip,
  });
}
async function purgeOldAudit() {
  const n = await sql.begin(async (tx: any) => {
    await tx.unsafe(`SET LOCAL dynamo.audit_purge = 'on'`);
    const r = await tx.unsafe(`DELETE FROM audit_log WHERE at < now() - interval '${AUDIT_RETENTION_YEARS} years'`);
    return (r as any).count ?? 0;
  });
  if (n) await logGdpr(null, "AUDIT_LOG_RETENTION", `${n} audit log entries older than ${AUDIT_RETENTION_YEARS} years deleted`);
  return n;
}
function auditFilters(url: URL, auth: any) {
  const q = url.searchParams;
  const actorId = q.get("actorId") ? Number(q.get("actorId")) : null;
  const section = q.get("section") || null;
  const action = q.get("action") || null;
  const recordType = q.get("recordType") || null;
  const recordId = q.get("recordId") || null;
  const from = q.get("from") || null;
  const to = q.get("to") || null;
  const text = q.get("q") ? `%${String(q.get("q")).replace(/[%_\\]/g, "\\$&")}%` : null;
  return sql`
    (${actorId}::int IS NULL OR actor_id = ${actorId})
    AND (${section}::text IS NULL OR section = ${section})
    AND (${action}::text IS NULL OR action = ${action})
    AND (${recordType}::text IS NULL OR record_type = ${recordType})
    AND (${recordId}::text IS NULL OR record_id = ${recordId})
    AND (${from}::date IS NULL OR at >= ${from}::date)
    AND (${to}::date IS NULL OR at < ${to}::date + 1)
    AND (${text}::text IS NULL OR actor_name ILIKE ${text} OR path ILIKE ${text} OR details ILIKE ${text})
    AND (${!!auth.datixAccess} OR section IS DISTINCT FROM 'datix')
  `;
}

function serializeStaff(row: any) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    active: row.active,
    grade: row.grade ?? null,
    mfaEnabled: row.totp_enabled_at !== undefined ? !!row.totp_enabled_at : undefined,
    msLinked: row.ms_oid !== undefined ? !!row.ms_oid : undefined,
    datixAccess: row.datix_access !== undefined ? !!row.datix_access : undefined,
    datixRole: row.datix_role ?? null,
    hrAccess: row.hr_access !== undefined ? !!row.hr_access : undefined,
    menuAccess: row.menu_access !== undefined ? cleanMenuAccess(row.menu_access) : undefined,
  };
}

// =====================================================================
// Privacy notice (Arts. 13/14) and the admin data-protection page.
// Organisation details come from environment variables so they can be
// corrected without a code change.
// =====================================================================

const PRIVACY = {
  controller: Bun.env.PRIVACY_CONTROLLER || "Medical Emergency Solutions Limited",
  contactEmail: Bun.env.PRIVACY_CONTACT_EMAIL || "",
  contactAddress: Bun.env.PRIVACY_CONTACT_ADDRESS || "",
  dpoName: Bun.env.PRIVACY_DPO_NAME || "",
  hostingLocation: Bun.env.PRIVACY_HOSTING_LOCATION || "the European Union (Amsterdam, the Netherlands)",
  lastUpdated: Bun.env.PRIVACY_LAST_UPDATED || "6 October 2026",
};

const PAGE_STYLE = `
  :root { --bg:#f7f7f5; --fg:#1d1d1b; --muted:#5f5f5a; --card:#fff; --line:#e2e1dc; --accent:#b4231c; --ok:#1f6f3a; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161615; --fg:#ecebe6; --muted:#a3a29b; --card:#1f1f1d; --line:#33332f; --accent:#ff6b5e; --ok:#6fcf8b; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width: 760px; margin: 0 auto; padding: 32px 16px 64px; }
  h1 { font-size: 1.7rem; margin: 0 0 4px; } h2 { font-size: 1.15rem; margin: 28px 0 8px; }
  p, li { color: var(--fg); } .muted { color: var(--muted); font-size: .9rem; }
  a { color: var(--accent); }
  table { border-collapse: collapse; width: 100%; font-size: .92rem; }
  th, td { text-align: left; border-bottom: 1px solid var(--line); padding: 8px 6px; vertical-align: top; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin: 14px 0; }
  input, select, button { font: inherit; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--card); color: var(--fg); }
  input, select { width: 100%; margin: 4px 0 10px; }
  button { cursor: pointer; background: var(--fg); color: var(--bg); border: 0; }
  button.danger { background: var(--accent); color: #fff; }
  button.ghost { background: transparent; color: var(--fg); border: 1px solid var(--line); }
  label { font-size: .9rem; color: var(--muted); }
  pre { white-space: pre-wrap; font-size: .85rem; background: var(--bg); padding: 10px; border-radius: 7px; overflow-x: auto; }
  .tabs { display:flex; gap:6px; flex-wrap: wrap; margin: 16px 0; }
  .tabs button { background: transparent; color: var(--fg); border: 1px solid var(--line); }
  .tabs button.on { background: var(--fg); color: var(--bg); }
  .row { display:flex; gap:10px; flex-wrap: wrap; } .row > * { flex: 1 1 200px; }
  .warn { border-left: 4px solid var(--accent); padding-left: 12px; }
`;

function privacyContactHtml() {
  const bits: string[] = [];
  if (PRIVACY.dpoName) bits.push(`Data protection lead: ${escapeHtml(PRIVACY.dpoName)}`);
  if (PRIVACY.contactEmail) bits.push(`Email: <a href="mailto:${escapeHtml(PRIVACY.contactEmail)}">${escapeHtml(PRIVACY.contactEmail)}</a>`);
  if (PRIVACY.contactAddress) bits.push(`Post: ${escapeHtml(PRIVACY.contactAddress)}`);
  if (!bits.length) bits.push("Please contact your manager or the company office and ask for the data protection lead.");
  return bits.join("<br/>");
}

function monthsLabel(m: number | null, fallback: string) {
  if (!m) return fallback;
  if (m % 12 === 0) return `${m / 12} year${m === 12 ? "" : "s"}`;
  return `${m} months`;
}

async function renderPrivacyPage() {
  const r = await getRetentionSettings();
  const c = escapeHtml(PRIVACY.controller);
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Privacy notice</title><style>${PAGE_STYLE}</style></head><body><main>
<h1>Privacy notice — Dynamo incident reporting</h1>
<p class="muted">Last updated ${escapeHtml(PRIVACY.lastUpdated)}</p>

<p>${c} ("we") uses Dynamo to record and investigate incidents, near misses, complaints and safety concerns connected with our services. This notice explains what personal information Dynamo holds, why, and your rights. We are the controller of this information under the UK General Data Protection Regulation (UK GDPR) and the Data Protection Act 2018.</p>

<h2>Who to contact</h2>
<p>${privacyContactHtml()}</p>

<h2>What we collect</h2>
<ul>
<li><strong>If you submit an incident report:</strong> your name, optionally your email address (so we can send you a reference), the vehicle registration, call sign, crew names, CAD reference, the date, time and place of the incident, your description, and any photos you attach. Near-miss reports can be made anonymously.</li>
<li><strong>People mentioned in a report</strong> (for example patients, members of the public or colleagues): names and details that the reporter or investigating manager records. Reports about clinical care, safeguarding, medication or injuries may include <strong>information about a person's health</strong>, which is special category data.</li>
<li><strong>If you complete a vehicle daily check:</strong> your name, the vehicle, its mileage, the check results and any defects you describe.</li>
<li><strong>Risk register (managers):</strong> the name or role of each risk's owner, any notes, and which manager added or changed each risk and when. Risks are kept as governance records and archived, not deleted.</li>
<li><strong>Staff invoices (crew, admins only):</strong> invoices Dynamo prepares from the rota for shifts and events you have worked: your name and grade, the dates, times, hours, pay rates and amounts, any extra lines (for example mileage), and when each invoice was approved and paid. We do not store bank details in Dynamo.</li>
<li><strong>If you report an equipment defect:</strong> your name, the equipment, its serial or asset number if you give it, where it is (vehicle, call sign or station), the fault you describe and any photos you attach. Please photograph the equipment only, not people or patients.</li>
<li><strong>If you report a vehicle defect on shift:</strong> your name, the vehicle, call sign, mileage, where the vehicle is, the defect you describe and any photos you attach. Please photograph the fault only, not people or patients.</li>
<li><strong>If you log a vehicle out of service:</strong> the names of the crew, the vehicle and call sign, where it is, the reason, and the times it went out of service and came back.</li>
<li><strong>If you're on the rota (crew list):</strong> your name, grade, phone number, email address if given, base, which rotas you work on, and the frontline shifts and event places you're booked on. If a manager books you on the Frontline and Events Rota on the same day, the reason and comment they give are recorded with your booking. Crew don't sign in to Dynamo; managers keep this list to plan the rota.</li>
<li><strong>If you are mentioned in a document we receive from an NHS trust's Datix system</strong> (for example an incident report, feedback or a request for information about an incident involving our crews): whatever the trust has included, which may include names and information about a person's health. We store these documents so we can respond and investigate, and only four named senior staff can open them. We also keep the name and work email of our contact at each trust, if they give them to us.</li>
<li><strong>If you make or witness a controlled drug register entry, or are named in one:</strong> your name, your role, the drug, quantity, date and time, and the patient record reference. We keep this because the Misuse of Drugs Regulations 2001 require a controlled drugs register.</li>
<li><strong>If you sign a medical gas cylinder out or in</strong> (oxygen, Entonox): your name, the cylinder number, the vehicle and call sign, when it was signed out and in, how full it was, and any notes.</li>
<li><strong>If you carry out an infection prevention and control (IPC) audit</strong> (in Dynamo or with the IPC audit QR code): your name, the station, vehicle or bag audited, the date, the answers and score, and any notes. Audits don't record the names of staff who are observed.</li>
<li><strong>If a drug bag is signed out to you or returned by you:</strong> your name, the bag number, the seal colour, whether it was for an event (and which event) or frontline work, the vehicle and call sign, when it was signed out and returned, and whether any items were used.</li>
<li><strong>If company equipment is issued to you:</strong> your name, the item, when it was issued and returned, and its condition on return.</li>
<li><strong>Managers and administrators who use Dynamo:</strong> name, work email, phone number, role, sign-in credentials (stored only as a secure hash), and a record of actions taken on each incident.</li>
<li><strong>If you apply for a job with us:</strong> your name, email address, phone number, town, whether you have the right to work in the UK, driving licence categories, any professional registration, what you tell us about your experience, your CV if you upload one, interview arrangements, notes from our recruitment team, and the results of pre-employment checks (references, right to work, ID, qualifications, driving licence, professional registration and, if offered a role that needs one, a DBS check). We don't ask about health or criminal records on the application form.</li>
<li><strong>If you work for us (staff with a Dynamo account, and crew on the crew list):</strong> your compliance records: DBS check, professional registration, driving licence, right to work and ID (with expiry dates, reference numbers and copies where provided) and mandatory training with completion and expiry dates. DBS details and CVs can only be seen by up to four named people with HR access.</li>
<li><strong>If you own, upload, approve or review a company policy in the Policy Centre:</strong> your name (taken from your staff account), what you did and when, and any notes you add (for example the reason a version was rejected).</li>
</ul>

<h2>Why we use it, and our lawful basis</h2>
<ul>
<li>To record, investigate and learn from incidents and keep patients, staff and the public safe — <em>legal obligation</em> (including health and safety law, RIDDOR reporting and Care Quality Commission requirements) and <em>legitimate interests</em> in running a safe service.</li>
<li>Health information is processed for the provision and management of health care and for public health (UK GDPR Article 9(2)(h) and (i), with the conditions in Schedule 1 of the Data Protection Act 2018), and where needed to establish or defend legal claims (Article 9(2)(f)).</li>
<li>Job applications are processed to decide whether to offer you a job (steps before entering a contract, Article 6(1)(b)) and to meet our legal duties as an employer, such as checking the right to work (Article 6(1)(c)). DBS checks are carried out only for roles that require one, under the employment and safeguarding conditions in Schedule 1 of the Data Protection Act 2018 (UK GDPR Article 10).</li>
<li>Staff compliance and training records are kept to meet our legal and regulatory duties (for example CQC, health and safety, and driving) (Article 6(1)(c)) and our employment contract with you (Article 6(1)(b)).</li>
<li>Staff account information is processed to provide secure access to the system — <em>contract</em> (employment) and <em>legitimate interests</em>.</li>
</ul>

<h2>Who we share it with</h2>
<p>Reports are seen only by authorised managers and administrators. Where the law requires it we may share information with regulators such as the Health and Safety Executive or the Care Quality Commission, with commissioners, insurers or legal advisers, or with the police or safeguarding authorities. We do not sell personal information or use it for marketing.</p>
<p>We use service providers who process data on our behalf under contract: Railway (application hosting and database), an S3-compatible storage provider (photos and documents) and Microsoft 365 (email delivery, through our own company mailbox). Our hosting provider stores this data in ${escapeHtml(PRIVACY.hostingLocation)}. Where data is held outside the UK we rely on safeguards approved under UK law for international transfers.</p>

<h2>How long we keep it</h2>
<ul>
<li>Incident records: ${monthsLabel(r.incidentMonths, "for as long as required by our records retention schedule")} from the date of the incident, after which names, contact details, descriptions and photos are permanently removed. Anonymised statistics may be kept.</li>
<li>Case notes: ${monthsLabel(r.caseNoteMonths, "in line with our records retention schedule")} after the last entry.</li>
<li>Staff accounts: until ${monthsLabel(r.inactiveStaffMonths, "a reasonable period")} after the account is closed, then anonymised.</li>
<li>Crew list: until ${monthsLabel(r.inactiveStaffMonths, "a reasonable period")} after you're removed from the crew list, then your details are removed (the rota history is kept without your name).</li>
<li>Vehicle daily checks: ${monthsLabel(r.vdiMonths, "in line with our records retention schedule")} after the check, unless a defect from it is still open.</li>
<li>Vehicle and equipment defects and out of service records: the record of the fault or the out of service time is kept as vehicle history, but the names of the crew are removed ${monthsLabel(r.vdiMonths, "in line with our records retention schedule")} after it (once a defect is resolved).</li>
<li>Controlled drugs register entries: at least 2 years from the last entry in that register section, as the Misuse of Drugs Regulations 2001 require. Register entries can't be changed or anonymised, because the register must stay complete; this is a legal obligation (UK GDPR Article 6(1)(c)).</li>
<li>Drug bag, medical gas and medication stock records: ${monthsLabel(r.medMonths, "in line with our records retention schedule (at least 2 years)")} after the bag or cylinder is returned or the stock movement is made, after which names and notes are removed. Bag numbers, dates and quantities are kept for medicines accountability.</li>
<li>Infection prevention and control audits: kept as infection control records in line with our records retention schedule. If you ask us to, your name is removed from the audits you carried out.</li>
<li>Documents received from NHS trusts' Datix systems: ${monthsLabel(r.datixMonths, "in line with our records retention schedule (at least 3 years)")} after they are uploaded, then deleted.</li>
<li>Equipment issue records: for as long as the item is held by the company, so that we can account for it; you can ask for your name to be removed once the item is returned.</li>
<li>Job applications: if you aren't offered a job, or withdraw, your application, CV and any checks are deleted ${monthsLabel(r.applicantMonths, "after a reasonable period (usually 6 months)")} after the decision. If you're hired, they're kept with your staff records.</li>
<li>Staff and crew compliance records (DBS, registration, licence, right to work, ID and training): kept while you work for us, and deleted when your staff account or crew-list entry is anonymised under the leavers period.</li>
<li>Staff invoices: kept for 6 years after the end of the tax year they relate to, because we must keep financial records for HMRC. They are not anonymised when a crew member leaves.</li>
<li>Policy Centre records (policies, their versions and who approved them): kept as part of our governance records while the policy is in use and afterwards as an archived record. Names come from staff accounts and are anonymised when the account is.</li>
</ul>

<h2>Keeping it secure</h2>
<p>Dynamo is only available to named managers and administrators, over encrypted connections, with role-based access, two-factor sign-in, sign-in throttling and an audit trail of who viewed, changed or exported each record.</p>
<p><strong>Sign in with Microsoft.</strong> Staff can sign in with their Medical Event Solutions Microsoft 365 account. Microsoft (our existing Microsoft 365 provider) checks the password and two-factor sign-in and tells Dynamo who you are; Dynamo stores your Microsoft account ID to recognise you next time. Microsoft does not receive any Dynamo records.</p>
<p><strong>Emails from Dynamo.</strong> Dynamo sends account invites, password reset links, incident and deadline alerts, the weekly summary and incident report receipts from our own Microsoft 365 mailbox. Emails contain your name, an incident reference and category where relevant, but never the incident description or patient details. A record of each email (who it went to, the subject and whether it was sent, but not the message itself) is kept in the audit log.</p>
<p><strong>Audit log.</strong> To keep information secure and to show who has accessed what, Dynamo records every sign-in (and failed sign-in attempt), and every time a staff member views, changes, opens, downloads or exports a record: who did it, when, what record, the result and the network address it came from. Crew submissions through the QR forms are recorded without a name. Only administrators can see the audit log. Entries can't be changed, and are deleted automatically after 6 years. We rely on our legitimate interest in keeping records secure and being able to investigate misuse (UK GDPR Article 6(1)(f)), and entries are not anonymised on request, because an audit log that could be edited would not be reliable; you can still ask for a copy of entries about you.</p>

<h2>Your rights</h2>
<p>You can ask for a copy of the personal information we hold about you, ask us to correct it, ask us to delete it or restrict how we use it, and object to how we use it. Some rights are limited where we must keep records by law (for example, we may anonymise rather than delete an incident record). We will respond within one month. To make a request, use the contact details above.</p>
<p>If you are unhappy with how we have handled your information you can complain to the Information Commissioner's Office: <a href="https://ico.org.uk/make-a-complaint/">ico.org.uk/make-a-complaint</a>, telephone 0303 123 1113.</p>
<hr/>
<p class="muted">${escapeHtml(copyrightText())} Dynamo and its content, layout and design belong to ${c} and may not be copied or reused without permission.</p>
</main></body></html>`;
}

// Small "Privacy" link injected into every page of the main app (including
// the public /report form) without needing to rebuild the bundled frontend.
// On phones it sits at the end of the page instead of floating, so it never
// covers form buttons.
// Copyright line shown with the privacy link (Darren, 8 Dec 2026).
function copyrightText() {
  return `© ${new Date().getFullYear()} ${PRIVACY.controller}. All rights reserved.`;
}
function privacyLinkSnippet() {
  return `<style>#dyn-privacy-link{position:fixed;right:10px;bottom:8px;z-index:2147483000;font:12px system-ui,sans-serif;color:#555;background:rgba(255,255,255,.85);padding:3px 8px;border-radius:6px}#dyn-privacy-link a{color:inherit;text-decoration:underline}@media (max-width:700px){#root{height:auto;min-height:100%}#dyn-privacy-link{position:static;display:block;width:max-content;max-width:94vw;text-align:center;margin:12px auto 20px;background:none}}</style><div id="dyn-privacy-link"><span>${escapeHtml(copyrightText())}</span> · <a href="/privacy" target="_blank" rel="noopener">Privacy notice</a></div>`;
}

function injectPrivacyLink(html: string) {
  const i = html.lastIndexOf("</body>");
  const snip = privacyLinkSnippet();
  return i === -1 ? html + snip : html.slice(0, i) + snip + html.slice(i);
}

const GDPR_ADMIN_PAGE = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>Data protection tools</title><style>${PAGE_STYLE}</style></head><body><main>
<h1 style="display:flex;align-items:center;justify-content:space-between;gap:12px">Data protection tools <span id="helpWrap" style="position:relative;display:inline-flex;font-size:14px;font-weight:400;line-height:1.5"><button type="button" id="helpBtn" aria-expanded="false" aria-label="Help for this page: Data protection" style="width:34px;height:34px;border-radius:50%;border:1px solid #d1d5db;background:#fff;color:#0b1f3a;font-size:17px;font-weight:700;cursor:pointer;padding:0">?</button><div id="helpPop" role="dialog" aria-label="Help: Data protection" hidden style="position:absolute;top:42px;right:0;width:min(480px,90vw);max-height:70vh;overflow-y:auto;background:#fff;color:#1d1d1b;border:1px solid #e2e1dc;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.18);padding:12px 16px;z-index:50;text-align:left"></div></span></h1>
<p class="muted">Admins only. Every action here is recorded in the data protection log. <a href="/privacy" target="_blank">View privacy notice</a> · <a href="/">Back to Dynamo</a></p>

<div id="login" class="card">
  <p>Sign in with your Dynamo admin account.</p>
  <label>Email</label><input id="em" type="email" autocomplete="username"/>
  <label>Password</label><input id="pw" type="password" autocomplete="current-password"/>
  <div id="codeBox" hidden>
    <label>6-digit code from your authenticator app (or a recovery code)</label><input id="code" autocomplete="one-time-code"/>
  </div>
  <button id="loginBtn">Sign in</button> <span id="loginMsg" class="muted"></span>
</div>

<div id="app" hidden>
  <div class="tabs">
    <button data-tab="person" class="on">Person request</button>
    <button data-tab="retention">Retention</button>
    <button data-tab="backups">Backups</button>
    <button data-tab="log">Log</button>
    <button id="logout" class="ghost">Sign out</button>
  </div>

  <section data-panel="person">
    <div class="card">
      <p>Find everything Dynamo holds about one person (including vehicle checks, defect reports and out of service records they're named in, and equipment issued to them, matched by name), for a subject access request (copy of data) or an erasure request (anonymise).</p>
      <label>Staff account (if they have one)</label><select id="userId"><option value="">— not a staff member —</option></select>
      <div class="row">
        <div><label>Email address (e.g. a public reporter)</label><input id="email" type="email"/></div>
        <div><label>Name as written in reports</label><input id="name"/></div>
      </div>
      <button id="searchBtn">Search</button> <button id="exportBtn" class="ghost">Download export (JSON)</button>
    </div>
    <div id="results"></div>
    <div class="card warn" id="anonCard" hidden>
      <h2 style="margin-top:0">Anonymise this person</h2>
      <p>Replaces their name in crew / reporter / people-involved / investigator fields, removes their email from reports, and (for staff) strips name, email, phone and password from their account. Incident records themselves are kept. Descriptions and notes are <strong>not</strong> edited automatically; any that mention them are listed afterwards for manual review. <strong>This cannot be undone.</strong></p>
      <label><input type="checkbox" id="inclAudit" style="width:auto"/> Also anonymise their name in the incident audit trail (normally kept for accountability)</label>
      <label>Type ANONYMISE to confirm</label><input id="anonConfirm"/>
      <button id="anonBtn" class="danger">Anonymise</button>
      <div id="anonResult"></div>
    </div>
  </section>

  <section data-panel="retention" hidden>
    <div class="card">
      <p>Once set, a retention run happens automatically about once a day. Closed incidents older than the period have names, contact details, descriptions, notes and photos permanently removed (category, severity, dates, flags and lessons learnt are kept). Leave a box empty to switch that rule off.</p>
      <div class="row">
        <div><label>Closed incidents (months, min 36)</label><input id="rInc" type="number" min="36"/></div>
        <div><label>Case notes (months, min 12)</label><input id="rCase" type="number" min="12"/></div>
        <div><label>Leaver accounts (months after deactivation)</label><input id="rStaff" type="number" min="1"/></div>
        <div><label>Vehicle checks (months, min 12)</label><input id="rVdi" type="number" min="12"/></div>
        <div><label>Medication records — names removed (months, min 24)</label><input id="rMed" type="number" min="24"/></div>
        <div><label>Datix documents — deleted (months after upload, min 36)</label><input id="rDatix" type="number" min="36"/></div>
        <div><label>Unsuccessful job applicants — deleted (months, 6 is usual)</label><input id="rApplicant" type="number" min="1"/></div>
      </div>
      <button id="rSave">Save</button> <button id="rPreview" class="ghost">Preview what would be removed</button>
      <p class="muted" id="rLast"></p>
      <div id="rOut"></div>
      <div id="rRunBox" hidden class="warn">
        <label>Type RUN to apply now</label><input id="rConfirm"/>
        <button id="rRun" class="danger">Run retention now</button>
      </div>
    </div>
  </section>

  <section data-panel="backups" hidden>
    <div class="card">
      <p>Dynamo can save a copy of the whole database into the EU file store (Amsterdam), and test that a copy can be restored. The restore test loads the copy into a temporary area, checks every table, then deletes the temporary area. <strong>Live data is never touched.</strong> Photos and Datix files are not in these copies (they stay in the file store).</p>
      <button id="bTake">Take backup now</button> <button id="bTest" class="ghost">Test restore of latest backup</button> <button id="bList" class="ghost">Refresh list</button>
      <div id="bOut"></div>
      <div id="bListOut"></div>
    </div>
  </section>

  <section data-panel="log" hidden><div class="card" id="logOut"></div></section>
</div>
</main>
<script>
(function () {
  var wrap = document.getElementById("helpWrap"), btn = document.getElementById("helpBtn"), pop = document.getElementById("helpPop"), loaded = false, t;
  function fill() {
    if (loaded) return; loaded = true; pop.textContent = "Loading help…";
    fetch("/guide").then(function (r) { return r.text(); }).then(function (txt) {
      var doc = new DOMParser().parseFromString(txt, "text/html"), h = doc.getElementById("sec-data-protection-admins");
      if (!h) { pop.textContent = "Help not found."; return; }
      var lvl = +h.tagName.slice(1), box = doc.createElement("div"); box.appendChild(h.cloneNode(true));
      for (var x = h.nextElementSibling; x; x = x.nextElementSibling) { var m = /^H([1-6])$/.exec(x.tagName); if (m && +m[1] <= lvl) break; if (x.tagName !== "SCRIPT" && !(x.classList && x.classList.contains("top"))) box.appendChild(x.cloneNode(true)); }
      box.querySelectorAll("script,style,iframe,form").forEach(function (e) { e.remove(); });
      box.querySelectorAll("a").forEach(function (a) { var s = doc.createElement("span"); s.innerHTML = a.innerHTML; a.replaceWith(s); });
      box.querySelectorAll("*").forEach(function (e) { Array.prototype.slice.call(e.attributes).forEach(function (at) { if (/^on/i.test(at.name) || at.name === "id") e.removeAttribute(at.name); }); });
      var h2 = box.firstElementChild; if (h2) { h2.style.fontSize = "16px"; h2.style.margin = "2px 0 8px"; h2.style.border = "0"; h2.style.padding = "0"; }
      pop.innerHTML = '<div style="font-size:11px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:#5f5f5a">Help · Data protection</div>' + box.innerHTML + '<div style="border-top:1px solid #e2e1dc;margin-top:8px;padding-top:6px;font-size:12px"><a href="/guide#sec-data-protection-admins" target="dynamo-guide" rel="noopener">Full user guide</a></div>';
    }).catch(function () { loaded = false; pop.textContent = "The help couldn't be loaded."; });
  }
  function show() { clearTimeout(t); t = setTimeout(function () { fill(); pop.hidden = false; btn.setAttribute("aria-expanded", "true"); }, 120); }
  function hide() { clearTimeout(t); t = setTimeout(function () { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); }, 300); }
  wrap.addEventListener("mouseenter", show); wrap.addEventListener("mouseleave", hide); btn.addEventListener("focus", show);
  btn.addEventListener("click", function () { clearTimeout(t); fill(); pop.hidden = !pop.hidden; btn.setAttribute("aria-expanded", String(!pop.hidden)); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); } });
  document.addEventListener("mousedown", function (e) { if (!wrap.contains(e.target)) { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); } });
})();

let token = null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...(opts.headers || {}) } });
  if (res.status === 401) { signOut(); throw new Error("Session expired — sign in again"); }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("json") && !res.headers.get("content-disposition") ? await res.json() : res;
  if (!res.ok) throw new Error((data && data.error) || res.statusText);
  return data;
}
function signOut() { token = null; $("app").hidden = true; $("login").hidden = false; }
async function loadBackups() {
  try {
    const rows = await api("/api/gdpr/storage/backups");
    $("bListOut").innerHTML = "<h2>Backups in the EU file store (" + rows.length + ")</h2>" + (rows.length ? "<ul>" + rows.map((r) => "<li>" + esc(new Date(r.takenAt).toLocaleString("en-GB")) + " — " + esc((r.size / 1024).toFixed(0)) + " KB <span class=muted>(" + esc(r.key) + ")</span></li>").join("") + "</ul>" : '<p class="muted">None yet.</p>');
  } catch (e) { $("bListOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
}
$("bList").onclick = loadBackups;
$("bTake").onclick = async () => {
  $("bOut").innerHTML = '<p class="muted">Taking backup…</p>';
  try { const r = await api("/api/gdpr/storage/snapshot", { method: "POST" }); $("bOut").innerHTML = "<p>✅ Backup saved: " + esc(r.key) + "</p>"; loadBackups(); }
  catch (e) { $("bOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
$("bTest").onclick = async () => {
  $("bOut").innerHTML = '<p class="muted">Testing restore… this can take a minute.</p>';
  try {
    const r = await api("/api/gdpr/storage/restore-test", { method: "POST", body: "{}" });
    const rows = r.tables.map((t) => "<tr><td>" + esc(t.table) + "</td><td>" + t.inBackup + "</td><td>" + t.restored + "</td><td>" + (t.ok ? "✅" : "❌") + "</td></tr>").join("");
    $("bOut").innerHTML = "<p>" + (r.ok ? "✅ <strong>Restore test passed.</strong>" : "❌ <strong>Restore test found problems.</strong>") + " Backup: " + esc(r.key) + "</p>" +
      "<table><tr><th>Table</th><th>Rows in backup</th><th>Rows restored</th><th></th></tr>" + rows + "</table>" +
      (r.errors && r.errors.length ? '<p class="warn">' + r.errors.map(esc).join("<br>") + "</p>" : "");
  } catch (e) { $("bOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
$("logout").onclick = signOut;
let mfaToken = null;
$("loginBtn").onclick = async () => {
  $("loginMsg").textContent = "";
  let res, data;
  if (mfaToken) {
    // Second step: a 6-digit app code, or a recovery code (XXXXX-XXXXX).
    const c = $("code").value.trim();
    const body = /^[0-9 ]{6,7}$/.test(c) ? { mfaToken, code: c.replace(/ /g, "") } : { mfaToken, recoveryCode: c };
    res = await fetch("/api/auth/mfa/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    data = await res.json();
    if (!res.ok) {
      if (data.restart) { mfaToken = null; $("codeBox").hidden = true; $("pw").value = ""; }
      return ($("loginMsg").textContent = data.error || "Sign-in failed");
    }
  } else {
    res = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: $("em").value, password: $("pw").value }) });
    data = await res.json();
    if (!res.ok) return ($("loginMsg").textContent = data.error || "Sign-in failed");
    if (data.mfaSetupRequired) return ($("loginMsg").textContent = "Set up two-factor sign-in in the main Dynamo app first, then come back.");
    if (data.mfaRequired) {
      mfaToken = data.mfaToken; $("codeBox").hidden = false; $("code").value = ""; $("code").focus();
      return ($("loginMsg").textContent = "Enter your code.");
    }
  }
  mfaToken = null; $("codeBox").hidden = true; $("code").value = "";
  if (data.user.role !== "ADMIN") return ($("loginMsg").textContent = "These tools are for admins only.");
  token = data.token; $("pw").value = "";
  $("login").hidden = true; $("app").hidden = false;
  loadStaff(); loadRetention();
};
document.querySelectorAll("[data-tab]").forEach((b) => b.onclick = () => {
  document.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll("[data-panel]").forEach((p) => p.hidden = p.dataset.panel !== b.dataset.tab);
  if (b.dataset.tab === "log") loadLog();
  if (b.dataset.tab === "backups") loadBackups();
});
async function loadStaff() {
  const staff = await api("/api/gdpr/staff");
  $("userId").innerHTML = '<option value="">— not a staff member —</option>' + staff.map((s) =>
    '<option value="' + s.id + '">' + esc(s.name) + " (" + esc(s.email) + ")" + (s.anonymised_at ? " — anonymised" : s.active ? "" : " — inactive") + "</option>").join("");
}
function query() {
  const p = new URLSearchParams();
  if ($("userId").value) p.set("userId", $("userId").value);
  if ($("email").value.trim()) p.set("email", $("email").value.trim());
  if ($("name").value.trim()) p.set("name", $("name").value.trim());
  return p;
}
$("searchBtn").onclick = async () => {
  try {
    const r = await api("/api/gdpr/search?" + query());
    const s = r.subject;
    $("results").innerHTML = '<div class="card"><p><strong>Searching for:</strong> ' +
      [s.user ? "staff account #" + s.user.id + " " + esc(s.user.name) : null, s.email ? esc(s.email) : null, s.name ? "name “" + esc(s.name) + "”" : null].filter(Boolean).join(" · ") +
      "</p><p>" + r.incidents.length + " incident(s) found.</p>" +
      (r.incidents.length ? "<table><tr><th>Ref</th><th>Date</th><th>Status</th><th>Why it matched</th></tr>" +
        r.incidents.map((i) => "<tr><td>" + esc(i.ref) + "</td><td>" + esc(new Date(i.occurredAt).toLocaleDateString("en-GB")) + "</td><td>" + esc(i.status) + "</td><td>" + esc(i.matches.join("; ")) + "</td></tr>").join("") + "</table>" : "") +
      '<p class="muted">Name matches are by text, so check for other people with similar names before acting.</p></div>';
    $("anonCard").hidden = false; $("anonResult").innerHTML = "";
  } catch (e) { $("results").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
$("exportBtn").onclick = async () => {
  try {
    const res = await api("/api/gdpr/export?" + query());
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "subject-access-export-" + new Date().toISOString().slice(0, 10) + ".json"; a.click();
    // Tell the admin if Datix documents were left out (no Datix access).
    try {
      const data = JSON.parse(await blob.text());
      const old = document.getElementById("datixWithheld"); if (old) old.remove();
      if (data.datixDocumentsWithheld) {
        const p = document.createElement("div");
        p.id = "datixWithheld"; p.className = "card warn";
        p.textContent = "Export downloaded, but Datix documents were left out: " + data.datixDocumentsNote;
        $("results").prepend(p);
      }
    } catch (_) {}
  } catch (e) { alert(e.message); }
};
$("anonBtn").onclick = async () => {
  try {
    const q = query();
    const r = await api("/api/gdpr/anonymise", { method: "POST", body: JSON.stringify({
      userId: q.get("userId") || undefined, email: q.get("email") || undefined, name: q.get("name") || undefined,
      includeAuditTrail: $("inclAudit").checked, confirm: $("anonConfirm").value.trim() }) });
    $("anonConfirm").value = "";
    $("anonResult").innerHTML = "<pre>" + esc(JSON.stringify(r, null, 2)) + "</pre>";
    loadStaff();
  } catch (e) { $("anonResult").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
async function loadRetention() {
  const r = await api("/api/gdpr/retention");
  $("rInc").value = r.incidentMonths ?? ""; $("rCase").value = r.caseNoteMonths ?? ""; $("rStaff").value = r.inactiveStaffMonths ?? ""; $("rVdi").value = r.vdiMonths ?? ""; $("rMed").value = r.medMonths ?? ""; $("rDatix").value = r.datixMonths ?? ""; $("rApplicant").value = r.applicantMonths ?? "";
  $("rLast").textContent = r.lastRunAt ? "Last run: " + new Date(r.lastRunAt).toLocaleString("en-GB") : "Not run yet.";
}
$("rSave").onclick = async () => {
  try {
    await api("/api/gdpr/retention", { method: "PUT", body: JSON.stringify({ incidentMonths: $("rInc").value, caseNoteMonths: $("rCase").value, inactiveStaffMonths: $("rStaff").value, vdiMonths: $("rVdi").value, medMonths: $("rMed").value, datixMonths: $("rDatix").value, applicantMonths: $("rApplicant").value }) });
    await loadRetention(); $("rOut").innerHTML = '<p>Saved.</p>';
  } catch (e) { $("rOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
$("rPreview").onclick = async () => {
  try {
    const p = await api("/api/gdpr/retention/preview");
    const list = (t, rows, f) => "<h2>" + t + " (" + rows.length + ")</h2>" + (rows.length ? "<ul>" + rows.slice(0, 200).map((r) => "<li>" + f(r) + "</li>").join("") + "</ul>" : '<p class="muted">None.</p>');
    $("rOut").innerHTML =
      list("Incidents", p.incidents, (r) => esc(r.ref) + " — " + esc(new Date(r.occurredAt).toLocaleDateString("en-GB"))) +
      list("Case notes", p.caseNotes, (r) => esc(r.title)) +
      list("Leaver accounts", p.staff, (r) => esc(r.name)) +
      list("Vehicle checks", p.vdiChecks, (r) => esc(r.vehicleReg) + " — " + esc(new Date(r.createdAt).toLocaleDateString("en-GB"))) +
      list("Drug bag sign-outs (names removed)", p.drugBagMovements, (r) => esc(r.bagNumber) + " — " + esc(new Date(r.signedOutAt).toLocaleDateString("en-GB"))) +
      "<p>Drug bag history entries: " + p.drugBagEventCount + " · Stock movements: " + p.medMovementCount + " · Medical gas sign-outs: " + (p.gasMovementCount || 0) + " (names removed)</p>" +
      "<p>Shift defects, equipment defects and out of service records: " + (p.fleetNameCount || 0) + " (crew names removed)</p>" +
      "<p>Removed crew members: " + (p.crewLeaverCount || 0) + " (details removed; rota history kept)</p>" +
      list("Datix documents (deleted)", p.datixDocuments, (r) => esc(r.fileName) + " — " + esc(new Date(r.uploadedAt).toLocaleDateString("en-GB"))) +
      list("Job applicants (deleted)", p.applicants || [], (r) => esc(r.name) + " — " + esc(r.stage));
    $("rRunBox").hidden = !(p.incidents.length || p.caseNotes.length || p.staff.length || p.vdiChecks.length ||
      p.drugBagMovements.length || p.drugBagEventCount || p.medMovementCount || p.gasMovementCount || p.fleetNameCount || p.crewLeaverCount || p.datixDocuments.length || (p.applicants || []).length);
  } catch (e) { $("rOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
$("rRun").onclick = async () => {
  try {
    const r = await api("/api/gdpr/retention/run", { method: "POST", body: JSON.stringify({ confirm: $("rConfirm").value.trim() }) });
    $("rConfirm").value = ""; $("rRunBox").hidden = true;
    $("rOut").innerHTML = "<pre>" + esc(JSON.stringify(r, null, 2)) + "</pre>"; loadRetention();
  } catch (e) { $("rOut").innerHTML = '<p class="warn">' + esc(e.message) + "</p>"; }
};
async function loadLog() {
  const rows = await api("/api/gdpr/log");
  $("logOut").innerHTML = rows.length ? "<table><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr>" +
    rows.map((r) => "<tr><td>" + esc(new Date(r.created_at).toLocaleString("en-GB")) + "</td><td>" + esc(r.actor_name) + "</td><td>" + esc(r.action) + "</td><td>" + esc(r.details) + "</td></tr>").join("") + "</table>"
    : '<p class="muted">No data protection actions yet.</p>';
}
</script></body></html>`;

// =====================================================================
// GDPR: data subject rights (Art. 15 access, Art. 17 erasure) and
// storage limitation (Art. 5(1)(e) retention). Admin-only.
// =====================================================================

function isAdmin(auth: any) {
  return !!auth && auth.role === "ADMIN";
}

async function logGdpr(auth: any, action: string, details: string) {
  await sql`
    INSERT INTO gdpr_log (action, actor_id, actor_name, details)
    VALUES (${action}, ${auth?.sub || null}, ${auth?.name || "System (scheduled)"}, ${details})
  `;
}

const ANON_REPORTER = "[anonymised]";
const RETENTION_REDACTED = "[Removed under data retention policy]";

// Identify a data subject either by staff account (userId), by email (for
// public reporters who aren't staff), and/or by a name string (to find them
// in the free-text name fields like crew_names / people_involved).
async function resolveSubject(params: { userId?: any; email?: any; name?: any }) {
  let user: any = null;
  if (params.userId) {
    [user] = await sql`
      SELECT id, name, email, phone, role, active, created_at, deactivated_at, anonymised_at
      FROM users WHERE id = ${Number(params.userId)}
    `;
  }
  const email = String(params.email || user?.email || "").trim().toLowerCase() || null;
  const name = String(params.name || user?.name || "").trim() || null;
  if (!user && email) {
    [user] = await sql`
      SELECT id, name, email, phone, role, active, created_at, deactivated_at, anonymised_at
      FROM users WHERE lower(email) = ${email}
    `;
  }
  return { user: user || null, email, name: name && name.length >= 3 ? name : null };
}

async function findSubjectIncidents(subject: { user: any; email: string | null; name: string | null }) {
  const userId = subject.user?.id ?? -1;
  // NULL never matches (comparisons with NULL are not true) — the previous
  // "\u0000" sentinel was rejected by Postgres and broke name-only searches.
  const email = subject.email ?? null;
  const like = subject.name ? `%${subject.name.replace(/[%_\\]/g, "\\$&")}%` : null;
  return await sql`
    SELECT i.*,
      (i.reported_by = ${userId}) AS m_reported_by,
      (i.responsible_manager_id = ${userId}) AS m_responsible_manager,
      (lower(i.reporter_email) = ${email}) AS m_reporter_email,
      (i.notified_by ILIKE ${like}) AS m_notified_by,
      (i.crew_names ILIKE ${like}) AS m_crew_names,
      (i.people_involved ILIKE ${like}) AS m_people_involved,
      (i.investigator_name ILIKE ${like} OR i.signature_name ILIKE ${like} OR i.on_call_manager_name ILIKE ${like}) AS m_named_role,
      (i.description ILIKE ${like} OR i.admin_notes ILIKE ${like} OR i.outcome ILIKE ${like}
        OR i.recommendations ILIKE ${like} OR i.lessons_learnt ILIKE ${like} OR i.doc_notes ILIKE ${like}) AS m_free_text
    FROM incidents i
    WHERE i.reported_by = ${userId}
       OR i.responsible_manager_id = ${userId}
       OR lower(i.reporter_email) = ${email}
       OR i.notified_by ILIKE ${like}
       OR i.crew_names ILIKE ${like}
       OR i.people_involved ILIKE ${like}
       OR i.investigator_name ILIKE ${like}
       OR i.signature_name ILIKE ${like}
       OR i.on_call_manager_name ILIKE ${like}
       OR i.description ILIKE ${like}
       OR i.admin_notes ILIKE ${like}
       OR i.outcome ILIKE ${like}
       OR i.recommendations ILIKE ${like}
       OR i.lessons_learnt ILIKE ${like}
       OR i.doc_notes ILIKE ${like}
       OR i.doc_decided_by ILIKE ${like}
    ORDER BY i.occurred_at ASC
  `;
}

function matchReasons(r: any): string[] {
  const out: string[] = [];
  if (r.m_reported_by) out.push("reported by this staff account");
  if (r.m_responsible_manager) out.push("investigator");
  if (r.m_reporter_email) out.push("reporter email");
  if (r.m_notified_by) out.push("named as person reporting");
  if (r.m_crew_names) out.push("named in crew");
  if (r.m_people_involved) out.push("named in people involved");
  if (r.m_named_role) out.push("named as investigator / signatory / on-call manager");
  if (r.m_free_text) out.push("name appears in free text (review manually)");
  return out;
}

async function buildSubjectExport(subject: { user: any; email: string | null; name: string | null }, auth: any = null) {
  const userId = subject.user?.id ?? -1;
  const like = subject.name ? `%${subject.name.replace(/[%_\\]/g, "\\$&")}%` : null;
  const daysToRespond = await getDaysToRespond();
  const hoursToAllocate = await getHoursToAllocate();
  const incidentRows = await findSubjectIncidents(subject);
  const incidents = (incidentRows as any[]).map((r) => ({
    whyIncluded: matchReasons(r),
    ...serializeIncident(r, daysToRespond, hoursToAllocate),
  }));
  const incidentIds = (incidentRows as any[]).map((r) => r.id);

  const attachments = incidentIds.length
    ? await sql`
        SELECT id, incident_id, kind, file_name, content_type, file_size, uploaded_by, created_at
        FROM incident_attachments WHERE incident_id IN ${sql(incidentIds)} OR uploaded_by = ${userId}
      `
    : await sql`
        SELECT id, incident_id, kind, file_name, content_type, file_size, uploaded_by, created_at
        FROM incident_attachments WHERE uploaded_by = ${userId}
      `;
  const correctiveActions = await sql`
    SELECT ca.*, i.ref AS incident_ref FROM corrective_actions ca
    JOIN incidents i ON i.id = ca.incident_id
    WHERE ca.owner_id = ${userId} OR ca.created_by = ${userId} OR ca.description ILIKE ${like}
  `;
  const auditEntries = await sql`
    SELECT l.*, i.ref AS incident_ref FROM incident_audit_log l
    JOIN incidents i ON i.id = l.incident_id
    WHERE l.actor_id = ${userId} OR l.details ILIKE ${like}
      OR (${subject.email}::text IS NOT NULL AND l.details ILIKE ${"%" + (subject.email || "") + "%"})
    ORDER BY l.created_at ASC
  `;
  const safetyAlertAcks = await sql`
    SELECT a.alert_id, s.title, a.acknowledged_at FROM safety_alert_acks a
    JOIN safety_alerts s ON s.id = a.alert_id WHERE a.user_id = ${userId}
  `;
  const safetyAlertsCreated = await sql`SELECT id, title, body, created_at FROM safety_alerts WHERE created_by = ${userId}`;
  const caseNotes = await sql`
    SELECT n.id, n.title, n.body, n.created_at, n.author_id FROM case_notes n
    WHERE n.author_id = ${userId} OR n.title ILIKE ${like} OR n.body ILIKE ${like}
       OR EXISTS (SELECT 1 FROM case_note_entries e WHERE e.case_note_id = n.id AND (e.author_id = ${userId} OR e.body ILIKE ${like}))
  `;
  const vehicleChecks = subject.name
    ? await sql`
        SELECT c.id, v.reg AS vehicle_reg, c.checked_by, c.mileage, c.defect_count, c.notes, c.created_at
        FROM vdi_checks c JOIN vehicles v ON v.id = c.vehicle_id
        WHERE c.checked_by ILIKE ${like} ORDER BY c.created_at ASC
      `
    : [];
  const vehicleDefectsReported = subject.name
    ? await sql`
        SELECT d.id, v.reg AS vehicle_reg, d.item, d.description, d.status, d.reported_by, d.reported_at
        FROM vehicle_defects d JOIN vehicles v ON v.id = d.vehicle_id
        WHERE d.reported_by ILIKE ${like} ORDER BY d.reported_at ASC
      `
    : [];
  // Risk register: risks this person owns (by name), and changes they made.
  const riskRecords = await sql`
    SELECT r.id, r.ref, r.description, r.owner, r.status, r.created_at, r.updated_at,
      (r.created_by = ${userId}) AS created_by_them, (r.updated_by = ${userId}) AS last_changed_by_them
    FROM risk_register r
    WHERE r.created_by = ${userId} OR r.updated_by = ${userId} OR r.owner ILIKE ${like} OR r.notes ILIKE ${like}
    ORDER BY r.id`;
  // Staff invoices (crew): by the name or email on the crew list.
  const staffInvoices = await sql`
    SELECT i.number, i.crew_name, i.crew_grade, i.period_from, i.period_to, i.status, i.total, i.created_at, i.approved_at, i.paid_on, i.paid_reference, i.notes,
      (SELECT json_agg(json_build_object('date', l.work_date, 'description', l.description, 'hours', l.hours, 'rate', l.rate, 'amount', l.amount) ORDER BY l.sort, l.id)
         FROM staff_invoice_lines l WHERE l.invoice_id = i.id) AS lines
    FROM staff_invoices i LEFT JOIN crew_members c ON c.id = i.crew_id
    WHERE i.crew_name ILIKE ${like} OR (${subject.email}::text IS NOT NULL AND lower(c.email) = lower(${subject.email ?? ""}))
    ORDER BY i.id`;
  const riskHistory = await sql`
    SELECT e.risk_id, r.ref, e.action, e.details, e.actor_name, e.at FROM risk_register_events e JOIN risk_register r ON r.id = e.risk_id
    WHERE e.actor_id = ${userId} OR e.details ILIKE ${like}
    ORDER BY e.at`;
  const equipmentDefectsReported = subject.name
    ? await sql`
        SELECT d.id, d.equipment_type, d.serial, d.description, d.vehicle_reg, d.call_sign, d.location, d.status, d.reported_by, d.reported_at, d.manager_notes
        FROM equipment_defects d WHERE d.reported_by ILIKE ${like} ORDER BY d.reported_at ASC
      `
    : [];
  const vehicleOutOfService = subject.name
    ? await sql`
        SELECT o.id, v.reg AS vehicle_reg, o.call_sign, o.crew_names, o.reason, o.details, o.location, o.started_at, o.ended_at, o.ended_by_name
        FROM vehicle_oos o JOIN vehicles v ON v.id = o.vehicle_id
        WHERE o.crew_names ILIKE ${like} OR o.ended_by_name ILIKE ${like} ORDER BY o.started_at ASC
      `
    : [];
  // Rota: crew-list entries matching the name or email, and every rota place
  // held by them (or by the staff account).
  const crewRecords = (subject.name || subject.email)
    ? await sql`
        SELECT id, name, grade, phone, email, rotas, base, notes, active, removed_at, created_at FROM crew_members
        WHERE anonymised_at IS NULL AND ((${subject.name}::text IS NOT NULL AND name ILIKE ${like ?? ""})
          OR (${subject.email}::text IS NOT NULL AND lower(email) = ${subject.email ?? ""}))
      `
    : [];
  const crewIds = (crewRecords as any[]).map((c) => c.id).concat([-1]);
  // IPC: audits carried out by them, and medical gas cylinders signed out / in by them.
  const ipcAudits = await sql`
    SELECT ref, type_name, station, vehicle_reg, subject, audit_date, score, notes, auditor_name FROM ipc_audits
    WHERE auditor_id = ${subject.user?.id ?? -1} OR (${subject.name}::text IS NOT NULL AND (auditor_name ILIKE ${like ?? ""} OR notes ILIKE ${like ?? ""}))
    ORDER BY audit_date
  `;
  const ipcActionsOwned = await sql`
    SELECT a.ref AS audit_ref, x.description, x.due_date, x.status FROM ipc_actions x JOIN ipc_audits a ON a.id = x.audit_id
    WHERE x.owner_id = ${subject.user?.id ?? -1} ORDER BY x.created_at
  `;
  const medicalGasMovements = subject.name
    ? await sql`
        SELECT c.serial, c.gas_type, m.action, m.person_name, m.vehicle_reg, m.call_sign, m.level, m.notes, m.at FROM gas_movements m
        JOIN gas_cylinders c ON c.id = m.cylinder_id WHERE m.person_name ILIKE ${like} OR m.recorded_by_name ILIKE ${like} ORDER BY m.at
      `
    : [];
  const subjUserId = subject.user?.id ?? -1;
  const rotaShifts = await sql`
    SELECT s.ref, s.shift_date, s.start_at, s.end_at, s.shift_type, s.status, s.area, COALESCE(s.call_sign, v.call_sign, v.reg) AS call_sign
    FROM rota_shift_crew c JOIN rota_shifts s ON s.id = c.shift_id LEFT JOIN vehicles v ON v.id = s.vehicle_id
    WHERE c.crew_id IN ${sql(crewIds)} OR c.user_id = ${subjUserId} ORDER BY s.start_at
  `;
  const rotaVehicleOverrides = await sql`
    SELECT s.ref, s.shift_date, s.vehicle_override_reason AS reason, s.vehicle_override_comment AS comment, s.vehicle_override_at AS at
    FROM rota_shifts s WHERE s.vehicle_override_by = ${subjUserId} ORDER BY s.vehicle_override_at
  `;
  const rotaSameDayOverrides = await sql`
    SELECT o.reason, o.comment, o.other_ref, o.at, s.ref AS shift_ref, e.ref AS event_ref,
      CASE WHEN o.by_user = ${subjUserId} THEN 'made by this person' ELSE 'about this person' END AS relation
    FROM rota_same_day_overrides o LEFT JOIN rota_shifts s ON s.id = o.shift_id
      LEFT JOIN rota_event_resources r ON r.id = o.resource_id LEFT JOIN rota_events e ON e.id = r.event_id
    WHERE o.crew_id IN ${sql(crewIds)} OR o.user_id = ${subjUserId} OR o.by_user = ${subjUserId} ORDER BY o.at
  `;
  const rotaEventPlaces = await sql`
    SELECT e.ref, e.name AS event, e.venue, e.event_date, r.label, r.start_at, r.end_at, e.status
    FROM rota_event_places p JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
    WHERE p.crew_id IN ${sql(crewIds)} OR p.user_id = ${subjUserId} ORDER BY r.start_at
  `;
  // Datix documents: only the details typed into Dynamo can be searched; the
  // files themselves must be checked by hand.
  const datixDocuments = like || subject.user
    ? await sql`
        SELECT d.id, d.file_name, d.datix_ref, d.trust, d.notes, d.uploaded_at, i.ref AS incident_ref
        FROM datix_documents d LEFT JOIN incidents i ON i.id = d.incident_id
        WHERE d.uploaded_by = ${userId} OR d.file_name ILIKE ${like} OR d.notes ILIKE ${like} OR d.datix_ref ILIKE ${like}
          OR d.incident_id IN ${sql((incidentRows as any[]).map((r) => r.id).concat([-1]))}
        ORDER BY d.uploaded_at ASC
      `
    : [];
  const controlledDrugEntries = await sql`
    SELECT e.id, d.name AS drug, d.strength, d.form, d.location, e.type, e.quantity, e.occurred_at, e.administered_by, e.issued_to,
      e.witness_name, e.authorised_witness_name, e.reason, e.notes
    FROM cd_entries e JOIN cd_drugs d ON d.id = e.drug_id
    WHERE e.recorded_by = ${userId} OR e.witness_user_id = ${userId}
      OR e.administered_by ILIKE ${like} OR e.issued_to ILIKE ${like} OR e.witness_name ILIKE ${like}
      OR e.authorised_witness_name ILIKE ${like} OR e.reason ILIKE ${like} OR e.notes ILIKE ${like}
    ORDER BY e.occurred_at
  `;
  const meetingMentions = subject.name
    ? await sql`
        SELECT id, type, meeting_date, chair, attendees, apologies, notes FROM meetings
        WHERE chair ILIKE ${like} OR attendees ILIKE ${like} OR apologies ILIKE ${like} OR notes::text ILIKE ${like}
        ORDER BY meeting_date
      `
    : [];
  const meetingActions = await sql`
    SELECT a.id, a.meeting_id, a.description, a.due_date, a.status, a.completed_at FROM meeting_actions a
    WHERE a.owner_id = ${userId} OR a.created_by = ${userId} OR a.description ILIKE ${like}
  `;
  const drugBagMovements = subject.name
    ? await sql`
        SELECT m.id, b.bag_number, m.signed_out_at, m.signed_out_to, m.second_crew, m.call_sign, m.seal_out,
          m.seal_colour_out, m.deployment, m.event_name,
          m.returned_at, m.returned_by, m.seal_in, m.seal_colour_in, m.seal_intact, m.drugs_used, m.out_notes, m.return_notes
        FROM drug_bag_movements m JOIN drug_bags b ON b.id = m.bag_id
        WHERE m.signed_out_to ILIKE ${like} OR m.second_crew ILIKE ${like} OR m.returned_by ILIKE ${like}
        ORDER BY m.signed_out_at ASC
      `
    : [];
  const equipmentIssued = subject.name
    ? await sql`
        SELECT i.id, a.asset_tag, a.name AS asset_name, i.issued_to_name, i.issued_at, i.due_back, i.issue_notes,
          i.returned_at, i.return_condition, i.return_notes
        FROM asset_issues i JOIN assets a ON a.id = i.asset_id
        WHERE i.issued_to_name ILIKE ${like} ORDER BY i.issued_at ASC
      `
    : [];
  const auditLogEntries = subject.user?.id
    ? await sql`SELECT at, action, section, record_type, record_id, status, ip, details FROM audit_log WHERE actor_id = ${userId} AND (${!!auth?.datixAccess} OR section IS DISTINCT FROM 'datix') ORDER BY at DESC LIMIT 20000`
    : [];
  // Emails Dynamo sent to this person (address, subject, result; never the body).
  const subjEmail = subject.user?.email || subject.email || null;
  const emailsSent = subjEmail
    ? await sql`SELECT at, action, record_type, details FROM audit_log WHERE action IN ('EMAIL_SENT','EMAIL_FAILED') AND details ILIKE ${"%" + String(subjEmail).replace(/[%_\\]/g, "\\$&") + "%"} ORDER BY at DESC LIMIT 5000`
    : [];
  const policyRecords = subject.user?.id
    ? {
        policiesOwnedOrCreated: await sql`SELECT id, title, reference, category, owner_id, created_by, created_at FROM policies WHERE owner_id = ${userId} OR created_by = ${userId} OR archived_by = ${userId}`,
        policyVersions: await sql`SELECT v.id, p.title, v.version_label, v.file_name, v.status, v.uploaded_by, v.uploaded_at, v.decided_by, v.decided_at, v.decision_note FROM policy_versions v JOIN policies p ON p.id = v.policy_id WHERE v.uploaded_by = ${userId} OR v.decided_by = ${userId}`,
        policyHistory: await sql`SELECT e.at, p.title, e.action, e.details FROM policy_events e JOIN policies p ON p.id = e.policy_id WHERE e.actor_id = ${userId} ORDER BY e.at`,
        incidentPolicyLinks: await sql`SELECT ip.linked_at, i.ref, p.title FROM incident_policies ip JOIN incidents i ON i.id = ip.incident_id JOIN policies p ON p.id = ip.policy_id WHERE ip.linked_by = ${userId}`,
      }
    : null;
  // Recruitment: applications matched by email or name; compliance records for a staff account.
  // DBS details and CVs are only included for admins with HR access.
  const hrOk = !!auth?.hrAccess;
  const candRows = (subjEmail || subject.name)
    ? ((await sql`SELECT c.*, v.title AS vacancy_title FROM candidates c LEFT JOIN vacancies v ON v.id = c.vacancy_id
        WHERE (${subjEmail}::text IS NOT NULL AND lower(c.email) = lower(${subjEmail})) OR (${like}::text IS NOT NULL AND c.full_name ILIKE ${like})`) as any[])
    : [];
  const jobApplications = [];
  for (const c of candRows) {
    const checks = (await sql`SELECT kind, status, check_date, expiry_date, reference, notes, file_name FROM candidate_checks WHERE candidate_id = ${c.id}`) as any[];
    const history = await sql`SELECT at, action, details FROM candidate_events WHERE candidate_id = ${c.id} ORDER BY at`;
    const { cv_key, cv_type, ...rest } = c;
    jobApplications.push({ ...rest, cv_name: hrOk ? c.cv_name : (c.cv_key ? "(CV held — only admins with HR access can see it)" : null),
      checks: checks.map((k) => k.kind === "DBS" && !hrOk ? { kind: k.kind, status: k.status, note: "DBS details only shown to admins with HR access" } : k), history,
      cvFileNote: c.cv_key ? "The CV file itself must be downloaded from the Recruitment Centre and checked before sending." : null });
  }
  const complianceRecords = subject.user?.id
    ? ((await sql`SELECT t.name AS type, t.restricted, r.reference, r.issued_date, r.expiry_date, r.notes, r.file_name, r.recorded_at, r.verified_at FROM compliance_records r JOIN compliance_types t ON t.id = r.type_id WHERE r.user_id = ${userId}`) as any[])
        .map((r) => r.restricted && !hrOk ? { type: r.type, issued_date: r.issued_date, expiry_date: r.expiry_date, note: "Details only shown to admins with HR access" } : r)
    : [];
  // Compliance records held against matching crew-list entries.
  const crewComplianceIds = (crewRecords as any[]).map((c) => c.id);
  const crewComplianceRecords = crewComplianceIds.length
    ? ((await sql`SELECT t.name AS type, t.restricted, r.reference, r.issued_date, r.expiry_date, r.notes, r.file_name, r.recorded_at, r.verified_at FROM compliance_records r JOIN compliance_types t ON t.id = r.type_id WHERE r.crew_id IN ${sql(crewComplianceIds)}`) as any[])
        .map((r) => r.restricted && !hrOk ? { type: r.type, issued_date: r.issued_date, expiry_date: r.expiry_date, note: "Details only shown to admins with HR access" } : r)
    : [];
  const caseNoteIds = (caseNotes as any[]).map((n) => n.id);
  const caseNoteEntries = caseNoteIds.length
    ? await sql`SELECT id, case_note_id, body, author_id, created_at FROM case_note_entries WHERE case_note_id IN ${sql(caseNoteIds)}`
    : [];

  return {
    generatedAt: new Date().toISOString(),
    controller: PRIVACY.controller,
    searchedFor: { staffAccountId: subject.user?.id ?? null, email: subject.email, name: subject.name },
    reviewWarning:
      "BEFORE SENDING: this export is a search result, not a final disclosure. It may include information about " +
      "other people (patients, colleagues, members of the public) and matches on similar names. Check every item, " +
      "remove anything that is not about the requester, and redact third-party details as required by UK GDPR / " +
      "DPA 2018 before releasing it. Respond within one month of the request.",
    staffAccount: subject.user,
    incidents,
    attachments,
    correctiveActions,
    incidentAuditEntries: auditEntries,
    // What this staff member did in Dynamo (audit log, kept 6 years for security and accountability).
    auditLogEntries,
    emailsSent,
    // Policy Centre: policies this person owns, created, uploaded or approved (names come from the staff account).
    policyRecords,
    jobApplications,
    complianceRecords,
    crewComplianceRecords,
    safetyAlertsAcknowledged: safetyAlertAcks,
    safetyAlertsCreated,
    caseNotes,
    caseNoteEntries,
    vehicleChecks,
    vehicleDefectsReported,
    equipmentDefectsReported,
    riskRecords,
    riskHistory,
    staffInvoices,
    vehicleOutOfService,
    crewRecords,
    rotaShifts,
    rotaVehicleOverrides,
    rotaSameDayOverrides,
    rotaEventPlaces,
    ipcAudits,
    ipcActionsOwned,
    medicalGasMovements,
    equipmentIssued,
    drugBagMovements,
    meetingMentions,
    controlledDrugEntries,
    meetingActions,
    // Datix documents are only shown to admins with Datix access; others get
    // the number of matches and who to ask.
    ...(auth?.datixAccess
      ? {
          datixDocuments,
          datixDocumentsNote: "Datix files are matched on their details in Dynamo only. Open each listed file and check it for the requester's data before disclosure.",
        }
      : {
          datixDocuments: [],
          datixDocumentsWithheld: (datixDocuments as any[]).length,
          datixDocumentsNote: (datixDocuments as any[]).length
            ? `${(datixDocuments as any[]).length} Datix document(s) may relate to this person, but only staff with Datix access can see them. ` +
              `Ask one of them (${await datixAuthorisedNames()}) to run this export, or to review those documents, before you respond.`
            : "No Datix documents matched.",
        }),
  };
}

async function datixAuthorisedNames(): Promise<string> {
  const rows = await sql`SELECT name FROM users WHERE datix_access = TRUE AND active = TRUE ORDER BY name`;
  return (rows as any[]).map((r) => r.name).join(", ") || "nobody is authorised yet";
}

// Replace occurrences of a name inside a text column, case-insensitively.
function nameRegex(name: string) {
  return escapeRegex(name);
}

async function anonymiseSubject(
  auth: any,
  subject: { user: any; email: string | null; name: string | null },
  opts: { includeAuditTrail: boolean }
) {
  const summary: Record<string, number> = {};
  const userId = subject.user?.id ?? null;
  const label = userId ? `Former staff member #${userId}` : ANON_REPORTER;
  const rx = subject.name ? nameRegex(subject.name) : null;

  // 1. Public reporter by email: drop the email and the reporter name on
  //    reports they submitted.
  if (subject.email) {
    const rows = await sql`
      UPDATE incidents SET reporter_email = NULL,
        notified_by = CASE WHEN notified_by IS NULL THEN NULL ELSE ${label} END
      WHERE lower(reporter_email) = ${subject.email}
      RETURNING id
    `;
    summary.reportsUnlinkedFromEmail = rows.length;
    for (const r of rows as any[]) {
      await logIncidentAudit(r.id, auth, "ANONYMISED", `Reporter details anonymised following a data protection request`);
    }
    const auditRows = await sql`
      UPDATE incident_audit_log SET details = replace(details, ${subject.email}, ${ANON_REPORTER})
      WHERE details ILIKE ${"%" + subject.email + "%"} RETURNING id
    `;
    summary.auditEntriesEmailRemoved = auditRows.length;
  }

  // Crew list: matching crew members keep their rota history, but their
  // details are removed.
  {
    const crewRows = await sql`
      UPDATE crew_members SET name = 'Removed crew member #' || id, phone = NULL, email = NULL, notes = NULL,
        active = FALSE, removed_at = COALESCE(removed_at, now()), anonymised_at = now(), updated_at = now()
      WHERE anonymised_at IS NULL AND ((${rx}::text IS NOT NULL AND name ~* ${rx ?? ""})
        OR (${subject.email}::text IS NOT NULL AND lower(email) = ${subject.email ?? ""}))
      RETURNING id
    `;
    summary.crewMembersAnonymised = crewRows.length;
    // Staff invoices are financial records (6 years for HMRC): kept, not anonymised.
    if (crewRows.length) {
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM staff_invoices WHERE crew_id IN ${sql((crewRows as any[]).map((c) => c.id))}`;
      summary.staffInvoicesKeptForHmrc = n;
    }
    summary.crewComplianceRecordsDeleted = await deleteCrewCompliance((crewRows as any[]).map((c) => c.id));
    const ovIds = (crewRows as any[]).map((c) => c.id).concat([-1]);
    await sql`UPDATE rota_same_day_overrides SET comment = NULL WHERE crew_id IN ${sql(ovIds)}`;
  }

  // IPC audits (auditor's name) and medical gas sign-outs (person's name).
  if (rx) {
    const a = await sql`
      UPDATE ipc_audits SET auditor_name = regexp_replace(auditor_name, ${rx}, ${label}, 'gi'),
        notes = regexp_replace(notes, ${rx}, ${label}, 'gi'), updated_by_name = regexp_replace(updated_by_name, ${rx}, ${label}, 'gi')
      WHERE auditor_name ~* ${rx} OR notes ~* ${rx} OR updated_by_name ~* ${rx} RETURNING id
    `;
    const g = await sql`
      UPDATE gas_movements SET person_name = regexp_replace(person_name, ${rx}, ${label}, 'gi'),
        recorded_by_name = regexp_replace(recorded_by_name, ${rx}, ${label}, 'gi'), notes = regexp_replace(notes, ${rx}, ${label}, 'gi')
      WHERE person_name ~* ${rx} OR recorded_by_name ~* ${rx} OR notes ~* ${rx} RETURNING id
    `;
    summary.ipcAuditsAnonymised = a.length;
    summary.medicalGasEntriesAnonymised = g.length;
  }

  // 2. Name in structured name fields on incidents.
  if (rx) {
    const rows = await sql`
      UPDATE incidents SET
        notified_by = regexp_replace(notified_by, ${rx}, ${label}, 'gi'),
        crew_names = regexp_replace(crew_names, ${rx}, ${label}, 'gi'),
        people_involved = regexp_replace(people_involved, ${rx}, ${label}, 'gi'),
        investigator_name = regexp_replace(investigator_name, ${rx}, ${label}, 'gi'),
        signature_name = regexp_replace(signature_name, ${rx}, ${label}, 'gi'),
        on_call_manager_name = regexp_replace(on_call_manager_name, ${rx}, ${label}, 'gi'),
        doc_decided_by = regexp_replace(doc_decided_by, ${rx}, ${label}, 'gi')
      WHERE notified_by ~* ${rx} OR crew_names ~* ${rx} OR people_involved ~* ${rx}
         OR investigator_name ~* ${rx} OR signature_name ~* ${rx} OR on_call_manager_name ~* ${rx}
         OR doc_decided_by ~* ${rx}
      RETURNING id
    `;
    summary.incidentsNameFieldsAnonymised = rows.length;
    const vc = await sql`
      UPDATE vdi_checks SET checked_by = regexp_replace(checked_by, ${rx}, ${label}, 'gi')
      WHERE checked_by ~* ${rx} RETURNING id
    `;
    summary.vehicleChecksAnonymised = vc.length;
    const vd = await sql`
      UPDATE vehicle_defects SET reported_by = regexp_replace(reported_by, ${rx}, ${label}, 'gi')
      WHERE reported_by ~* ${rx} RETURNING id
    `;
    summary.vehicleDefectsAnonymised = vd.length;
    const ed = await sql`
      UPDATE equipment_defects SET reported_by = regexp_replace(reported_by, ${rx}, ${label}, 'gi')
      WHERE reported_by ~* ${rx} RETURNING id
    `;
    summary.equipmentDefectsAnonymised = ed.length;
    const rr = await sql`
      UPDATE risk_register SET owner = regexp_replace(owner, ${rx}, ${label}, 'gi'), notes = regexp_replace(notes, ${rx}, ${label}, 'gi')
      WHERE owner ~* ${rx} OR notes ~* ${rx} RETURNING id
    `;
    const re = await sql`
      UPDATE risk_register_events SET actor_name = regexp_replace(actor_name, ${rx}, ${label}, 'gi'), details = regexp_replace(details, ${rx}, ${label}, 'gi')
      WHERE actor_name ~* ${rx} OR details ~* ${rx} RETURNING id
    `;
    summary.riskRegisterAnonymised = rr.length + re.length;
    const vo = await sql`
      UPDATE vehicle_oos SET crew_names = regexp_replace(crew_names, ${rx}, ${label}, 'gi'),
        ended_by_name = regexp_replace(ended_by_name, ${rx}, ${label}, 'gi')
      WHERE crew_names ~* ${rx} OR ended_by_name ~* ${rx} RETURNING id
    `;
    summary.outOfServiceAnonymised = vo.length;
    const ai = await sql`
      UPDATE asset_issues SET issued_to_name = regexp_replace(issued_to_name, ${rx}, ${label}, 'gi')
      WHERE issued_to_name ~* ${rx} RETURNING id
    `;
    summary.equipmentIssuesAnonymised = ai.length;
    const db = await sql`
      UPDATE drug_bag_movements SET
        signed_out_to = regexp_replace(signed_out_to, ${rx}, ${label}, 'gi'),
        second_crew = regexp_replace(second_crew, ${rx}, ${label}, 'gi'),
        returned_by = regexp_replace(returned_by, ${rx}, ${label}, 'gi')
      WHERE signed_out_to ~* ${rx} OR second_crew ~* ${rx} OR returned_by ~* ${rx} RETURNING id
    `;
    summary.drugBagMovementsAnonymised = db.length;
    const de = await sql`
      UPDATE drug_bag_events SET details = regexp_replace(details, ${rx}, ${label}, 'gi')
      WHERE details ~* ${rx} RETURNING id
    `;
    summary.drugBagEventsAnonymised = de.length;
    const pe = await sql`
      UPDATE policy_events SET details = regexp_replace(details, ${rx}, ${label}, 'gi')
      WHERE details ~* ${rx} RETURNING id
    `;
    summary.policyHistoryAnonymised = pe.length;
    const ce = await sql`
      UPDATE compliance_events SET details = regexp_replace(details, ${rx}, ${label}, 'gi')
      WHERE details ~* ${rx} RETURNING id
    `;
    summary.complianceHistoryAnonymised = ce.length;
    for (const r of rows as any[]) {
      await logIncidentAudit(r.id, auth, "ANONYMISED", `Named individual anonymised following a data protection request`);
    }
    if (opts.includeAuditTrail) {
      const a = await sql`
        UPDATE incident_audit_log SET
          details = regexp_replace(details, ${rx}, ${label}, 'gi'),
          actor_name = regexp_replace(actor_name, ${rx}, ${label}, 'gi')
        WHERE details ~* ${rx} OR actor_name ~* ${rx} RETURNING id
      `;
      summary.auditEntriesNameAnonymised = a.length;
    }
  }

  // 3. Staff account itself: strip identity and credentials, keep the row so
  //    foreign keys (who did what) still resolve to a placeholder.
  // Job applications from this person (matched by email) are deleted outright,
  // with their CV and check files: an applicant's erasure request is a deletion.
  if (subject.email) {
    const apps = (await sql`SELECT id FROM candidates WHERE lower(email) = lower(${subject.email})`) as any[];
    for (const a of apps) await deleteCandidate(a.id);
    summary.jobApplicationsDeleted = apps.length;
  }
  // A staff member's compliance records (DBS, licence, training...) and files are deleted.
  if (userId) {
    const recs = (await sql`SELECT id, file_key FROM compliance_records WHERE user_id = ${userId}`) as any[];
    for (const r of recs) if (r.file_key) await storageDelete(r.file_key).catch(() => {});
    await sql`DELETE FROM compliance_records WHERE user_id = ${userId}`;
    await sql`DELETE FROM compliance_exemptions WHERE user_id = ${userId}`;
    summary.complianceRecordsDeleted = recs.length;
  }
  if (userId) {
    const randomHash = await bcrypt.hash(crypto.randomUUID() + crypto.randomUUID(), 10);
    await sql`
      UPDATE users SET name = ${label}, email = ${`anonymised-${userId}@invalid.local`}, phone = NULL,
        password_hash = ${randomHash}, active = FALSE, anonymised_at = now(), tokens_valid_after = now(),
        totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, mfa_recovery_hashes = NULL,
        datix_access = FALSE, datix_role = NULL, hr_access = FALSE,
        deactivated_at = COALESCE(deactivated_at, now())
      WHERE id = ${userId}
    `;
    if (opts.includeAuditTrail) {
      await sql`UPDATE incident_audit_log SET actor_name = ${label} WHERE actor_id = ${userId}`;
    }
    summary.staffAccountAnonymised = 1;
  }

  // Free text (descriptions, notes) is clinical/investigation record content
  // and is not edited automatically: list it for manual review instead.
  const freeTextRefs = rx
    ? ((await sql`
        SELECT ref FROM incidents
        WHERE description ~* ${rx} OR admin_notes ~* ${rx} OR outcome ~* ${rx}
           OR recommendations ~* ${rx} OR lessons_learnt ~* ${rx} OR doc_notes ~* ${rx}
      `) as any[]).map((r) => r.ref)
    : [];
  const caseNoteHits = rx
    ? ((await sql`
        SELECT DISTINCT n.id, n.title FROM case_notes n
        LEFT JOIN case_note_entries e ON e.case_note_id = n.id
        WHERE n.title ~* ${rx} OR n.body ~* ${rx} OR e.body ~* ${rx}
      `) as any[]).map((r) => `#${r.id} ${r.title}`)
    : [];

  await logGdpr(
    auth,
    "ANONYMISE",
    `Anonymised ${userId ? `staff account #${userId}` : "a non-staff data subject"}` +
      ` (${Object.entries(summary).map(([k, v]) => `${k}: ${v}`).join(", ") || "no records changed"}).` +
      ` Audit trail names ${opts.includeAuditTrail ? "anonymised" : "retained"}.` +
      (freeTextRefs.length ? ` Free-text mentions left for manual review in ${freeTextRefs.length} incident(s).` : "")
  );
  // Datix files can't be edited in Dynamo; list them for manual review.
  const datixHits = rx
    ? ((await sql`
        SELECT id, file_name FROM datix_documents
        WHERE file_name ~* ${rx} OR notes ~* ${rx} OR datix_ref ~* ${rx}
      `) as any[]).map((r) => `#${r.id} ${r.file_name}`)
    : [];
  // Only admins with Datix access see which Datix documents mention the person.
  const datixReview = auth?.datixAccess
    ? { datixDocumentsWithMentions: datixHits }
    : datixHits.length
      ? { datixDocumentsWithMentions: [], datixDocumentsWithheld: datixHits.length,
          datixNote: `${datixHits.length} Datix document(s) may mention this person. Ask someone with Datix access (${await datixAuthorisedNames()}) to review them.` }
      : { datixDocumentsWithMentions: [] };
  return { summary, manualReview: { incidentsWithFreeTextMentions: freeTextRefs, caseNotesWithMentions: caseNoteHits, ...datixReview } };
}

// ---- Retention ----
async function getRetentionSettings() {
  const [row] = await sql`
    SELECT retention_incident_months, retention_case_note_months, retention_inactive_staff_months, retention_last_run_at,
      retention_vdi_months, retention_med_months, retention_datix_months, retention_applicant_months
    FROM app_settings WHERE id = 1
  `;
  return {
    incidentMonths: row?.retention_incident_months ?? null,
    caseNoteMonths: row?.retention_case_note_months ?? null,
    inactiveStaffMonths: row?.retention_inactive_staff_months ?? null,
    vdiMonths: row?.retention_vdi_months ?? null,
    medMonths: row?.retention_med_months ?? null,
    datixMonths: row?.retention_datix_months ?? null,
    applicantMonths: row?.retention_applicant_months ?? null,
    lastRunAt: row?.retention_last_run_at ?? null,
  };
}

// What a retention run would touch. Incidents are only ever eligible once
// CLOSED; the clock runs from the date the incident occurred.
async function retentionCandidates() {
  const s = await getRetentionSettings();
  const incidents = s.incidentMonths
    ? await sql`
        SELECT id, ref, occurred_at, status FROM incidents
        WHERE status = 'CLOSED' AND anonymised_at IS NULL
          AND occurred_at < now() - make_interval(months => ${s.incidentMonths})
        ORDER BY occurred_at ASC
      `
    : [];
  const caseNotes = s.caseNoteMonths
    ? await sql`
        SELECT n.id, n.title, GREATEST(n.created_at, COALESCE(MAX(e.created_at), n.created_at)) AS last_activity
        FROM case_notes n LEFT JOIN case_note_entries e ON e.case_note_id = n.id
        GROUP BY n.id
        HAVING GREATEST(n.created_at, COALESCE(MAX(e.created_at), n.created_at)) < now() - make_interval(months => ${s.caseNoteMonths})
      `
    : [];
  const staff = s.inactiveStaffMonths
    ? await sql`
        SELECT id, name, deactivated_at FROM users
        WHERE active = FALSE AND anonymised_at IS NULL AND deactivated_at IS NOT NULL
          AND deactivated_at < now() - make_interval(months => ${s.inactiveStaffMonths})
      `
    : [];
  // Vehicle checks with no open defect attached.
  const vdiChecks = s.vdiMonths
    ? await sql`
        SELECT c.id, c.created_at, v.reg AS vehicle_reg FROM vdi_checks c JOIN vehicles v ON v.id = c.vehicle_id
        WHERE c.created_at < now() - make_interval(months => ${s.vdiMonths})
          AND NOT EXISTS (SELECT 1 FROM vehicle_defects d WHERE d.vdi_check_id = c.id AND d.status = 'OPEN')
        ORDER BY c.created_at ASC
      `
    : [];
  // Medication records: returned drug bag sign-outs, bag history entries
  // and stock movements older than the period that still carry names.
  const drugBagMovements = s.medMonths
    ? await sql`
        SELECT m.id, m.signed_out_at, b.bag_number FROM drug_bag_movements m JOIN drug_bags b ON b.id = m.bag_id
        WHERE m.returned_at IS NOT NULL AND m.anonymised_at IS NULL
          AND m.returned_at < now() - make_interval(months => ${s.medMonths})
        ORDER BY m.signed_out_at ASC
      `
    : [];
  const [{ count: drugBagEventCount }] = s.medMonths
    ? await sql`
        SELECT COUNT(*)::int AS count FROM drug_bag_events
        WHERE created_at < now() - make_interval(months => ${s.medMonths})
          AND (actor_id IS NOT NULL OR actor_name IS NOT NULL OR details IS NOT NULL)
      `
    : [{ count: 0 }];
  const [{ count: medMovementCount }] = s.medMonths
    ? await sql`
        SELECT COUNT(*)::int AS count FROM med_movements
        WHERE created_at < now() - make_interval(months => ${s.medMonths})
          AND (actor_id IS NOT NULL OR actor_name IS NOT NULL)
      `
    : [{ count: 0 }];
  // Datix documents older than the period are deleted (file and record).
  const datixDocs = s.datixMonths
    ? await sql`
        SELECT id, file_key, file_name, uploaded_at FROM datix_documents
        WHERE uploaded_at < now() - make_interval(months => ${s.datixMonths})
        ORDER BY uploaded_at ASC
      `
    : [];
  // Job applicants who weren't hired: unsuccessful/withdrawn (from the decision
  // date), or still undecided on a vacancy closed/filled that long ago. Deleted.
  const applicants = s.applicantMonths
    ? await sql`
        SELECT c.id, c.full_name, c.stage, COALESCE(c.decided_at, v.updated_at, c.created_at) AS since FROM candidates c
        LEFT JOIN vacancies v ON v.id = c.vacancy_id
        WHERE c.stage <> 'HIRED' AND (
          (c.stage IN ('REJECTED','WITHDRAWN') AND c.decided_at < now() - make_interval(months => ${s.applicantMonths}))
          OR (c.stage NOT IN ('REJECTED','WITHDRAWN') AND v.status IN ('CLOSED','FILLED') AND v.updated_at < now() - make_interval(months => ${s.applicantMonths}))
          OR (c.stage NOT IN ('REJECTED','WITHDRAWN') AND c.vacancy_id IS NULL AND c.updated_at < now() - make_interval(months => ${s.applicantMonths} + 6))
        ) ORDER BY since
      `
    : [];
  // Shift defects (once resolved) and out of service records still carrying crew names.
  const [{ count: fleetNameCount }] = s.vdiMonths
    ? await sql`
        SELECT ((SELECT COUNT(*) FROM vehicle_oos
                 WHERE COALESCE(ended_at, started_at) < now() - make_interval(months => ${s.vdiMonths})
                   AND ended_at IS NOT NULL AND (crew_names IS NOT NULL OR ended_by_name IS NOT NULL))
              + (SELECT COUNT(*) FROM vehicle_defects
                 WHERE vdi_check_id IS NULL AND status = 'RESOLVED' AND reported_by IS NOT NULL
                   AND reported_at < now() - make_interval(months => ${s.vdiMonths}))
              + (SELECT COUNT(*) FROM equipment_defects
                 WHERE status = 'RESOLVED' AND reported_by IS NOT NULL
                   AND reported_at < now() - make_interval(months => ${s.vdiMonths})))::int AS count
      `
    : [{ count: 0 }];
  // Crew members removed from the crew list longer ago than the leavers period.
  const crewLeavers = s.inactiveStaffMonths
    ? await sql`
        SELECT id, removed_at AS since FROM crew_members
        WHERE anonymised_at IS NULL AND removed_at IS NOT NULL AND removed_at < now() - make_interval(months => ${s.inactiveStaffMonths})
      `
    : [];
  // Medical gas sign-outs / sign-ins: names removed after the medication records period.
  const [{ count: gasMovementCount }] = s.medMonths
    ? await sql`
        SELECT COUNT(*)::int AS count FROM gas_movements
        WHERE at < now() - make_interval(months => ${s.medMonths}) AND anonymised_at IS NULL
          AND (person_name IS NOT NULL OR recorded_by_name IS NOT NULL OR notes IS NOT NULL)
      `
    : [{ count: 0 }];
  return { settings: s, incidents, caseNotes, staff, vdiChecks, drugBagMovements, drugBagEventCount, medMovementCount, gasMovementCount, datixDocs, applicants, fleetNameCount, crewLeavers };
}

async function runRetention(auth: any) {
  const { settings, incidents, caseNotes, staff, vdiChecks, drugBagMovements, datixDocs, applicants, crewLeavers } = await retentionCandidates();
  let filesDeleted = 0;
  let fileErrors = 0;
  // Files are deleted from storage for incidents being anonymised now, and
  // retried for any earlier run where a storage delete failed.
  const ids = (incidents as any[]).map((i) => i.id);
  const files = await sql`
    SELECT ia.id, ia.incident_id, ia.file_key FROM incident_attachments ia
    JOIN incidents i ON i.id = ia.incident_id
    WHERE i.anonymised_at IS NOT NULL ${ids.length ? sql`OR ia.incident_id IN ${sql(ids)}` : sql``}
  `;
  for (const f of files as any[]) {
    {
      const inc = { id: f.incident_id };
      try {
        await storageDelete(f.file_key);
        await sql`DELETE FROM incident_attachments WHERE id = ${f.id}`;
        filesDeleted++;
      } catch (err) {
        fileErrors++;
        console.log(`Retention: failed to delete file for incident ${inc.id}: ${err}`);
      }
    }
  }
  for (const inc of incidents as any[]) {
    // Keep the bare record (ref, dates, category, severity, RIDDOR/CQC flags,
    // status, recommendations and lessons learnt) for statistics and
    // organisational learning; remove everything that identifies or
    // describes individuals.
    await sql`
      UPDATE incidents SET
        description = ${RETENTION_REDACTED},
        people_involved = NULL, crew_names = NULL, notified_by = NULL, reporter_email = NULL,
        location = NULL, admin_notes = NULL, outcome = NULL,
        investigator_name = NULL, signature_name = NULL, designation = NULL,
        on_call_manager_name = NULL, cad_ref = NULL, doc_notes = NULL, doc_decided_by = NULL,
        reported_by = NULL, responsible_manager_id = NULL,
        anonymised_at = now()
      WHERE id = ${inc.id}
    `;
    await sql`UPDATE incident_audit_log SET details = NULL, actor_name = NULL, actor_id = NULL WHERE incident_id = ${inc.id}`;
    await sql`UPDATE corrective_actions SET description = ${RETENTION_REDACTED}, owner_id = NULL, created_by = NULL WHERE incident_id = ${inc.id}`;
    await logIncidentAudit(inc.id, null, "RETENTION_ANONYMISED", "Personal data removed under the data retention policy");
  }
  for (const n of caseNotes as any[]) {
    await sql`DELETE FROM case_notes WHERE id = ${n.id}`;
  }
  for (const u of staff as any[]) {
    await anonymiseSubject(auth, { user: u, email: null, name: null }, { includeAuditTrail: false });
  }
  for (const c of vdiChecks as any[]) {
    // Resolved defects from the check are kept (vehicle history) but lose the reporter's name.
    await sql`UPDATE vehicle_defects SET reported_by = NULL WHERE vdi_check_id = ${c.id}`;
    await sql`DELETE FROM vdi_checks WHERE id = ${c.id}`;
  }
  let drugBagEventsAnonymised = 0;
  let medMovementsAnonymised = 0;
  let gasMovementsAnonymised = 0;
  if (settings.medMonths) {
    // Keep the record (bag, dates, seal colours, whether drugs were used,
    // quantities and balances) for medicines accountability; remove who.
    const ids = (drugBagMovements as any[]).map((m) => m.id);
    if (ids.length) {
      await sql`
        UPDATE drug_bag_movements SET signed_out_to = ${ANON_REPORTER}, second_crew = NULL, returned_by = NULL,
          out_notes = NULL, return_notes = NULL, event_name = NULL, issued_by = NULL, received_by = NULL,
          anonymised_at = now()
        WHERE id IN ${sql(ids)}
      `;
    }
    const ev = await sql`
      UPDATE drug_bag_events SET actor_id = NULL, actor_name = NULL, details = NULL
      WHERE created_at < now() - make_interval(months => ${settings.medMonths})
        AND (actor_id IS NOT NULL OR actor_name IS NOT NULL OR details IS NOT NULL)
      RETURNING id
    `;
    drugBagEventsAnonymised = ev.length;
    const mm = await sql`
      UPDATE med_movements SET actor_id = NULL, actor_name = NULL
      WHERE created_at < now() - make_interval(months => ${settings.medMonths})
        AND (actor_id IS NOT NULL OR actor_name IS NOT NULL)
      RETURNING id
    `;
    medMovementsAnonymised = mm.length;
    const gm = await sql`
      UPDATE gas_movements SET person_name = NULL, recorded_by_name = NULL, recorded_by = NULL, notes = NULL, anonymised_at = now()
      WHERE at < now() - make_interval(months => ${settings.medMonths}) AND anonymised_at IS NULL
        AND (person_name IS NOT NULL OR recorded_by_name IS NOT NULL OR notes IS NOT NULL)
      RETURNING id
    `;
    gasMovementsAnonymised = gm.length;
  }
  let datixDeleted = 0;
  let datixErrors = 0;
  for (const d of datixDocs as any[]) {
    try {
      await storageDelete(d.file_key);
      await sql`DELETE FROM datix_documents WHERE id = ${d.id}`;
      await logDatix(null, auth, "RETENTION_DELETED", `Document #${d.id} deleted under the data retention policy`);
      datixDeleted++;
    } catch (err) {
      datixErrors++;
      console.log(`Retention: failed to delete Datix document ${d.id}: ${err}`);
    }
  }
  let fleetNamesRemoved = 0;
  if (settings.vdiMonths) {
    const a = await sql`
      UPDATE vehicle_oos SET crew_names = NULL, ended_by_name = NULL
      WHERE ended_at IS NOT NULL AND ended_at < now() - make_interval(months => ${settings.vdiMonths})
        AND (crew_names IS NOT NULL OR ended_by_name IS NOT NULL) RETURNING id
    `;
    const b = await sql`
      UPDATE vehicle_defects SET reported_by = NULL
      WHERE vdi_check_id IS NULL AND status = 'RESOLVED' AND reported_by IS NOT NULL
        AND reported_at < now() - make_interval(months => ${settings.vdiMonths}) RETURNING id
    `;
    const c = await sql`
      UPDATE equipment_defects SET reported_by = NULL
      WHERE status = 'RESOLVED' AND reported_by IS NOT NULL
        AND reported_at < now() - make_interval(months => ${settings.vdiMonths}) RETURNING id
    `;
    fleetNamesRemoved = a.length + b.length + c.length;
  }
  let crewAnonymised = 0;
  for (const c of crewLeavers as any[]) {
    await sql`
      UPDATE crew_members SET name = 'Removed crew member #' || id, phone = NULL, email = NULL, notes = NULL,
        anonymised_at = now(), updated_at = now() WHERE id = ${c.id} AND anonymised_at IS NULL
    `;
    await deleteCrewCompliance([c.id]);
    await sql`UPDATE rota_same_day_overrides SET comment = NULL WHERE crew_id = ${c.id}`;
    crewAnonymised++;
  }
  let applicantsDeleted = 0;
  for (const a of applicants as any[]) {
    try { await deleteCandidate(a.id); applicantsDeleted++; } catch (err) { console.log(`Retention: failed to delete applicant ${a.id}: ${err}`); }
  }
  await sql`UPDATE app_settings SET retention_last_run_at = now() WHERE id = 1`;
  const result = {
    applicantsDeleted,
    incidentsAnonymised: incidents.length,
    attachmentsDeleted: filesDeleted,
    attachmentDeleteErrors: fileErrors,
    caseNotesDeleted: caseNotes.length,
    leaverAccountsAnonymised: staff.length,
    removedCrewAnonymised: crewAnonymised,
    vehicleChecksDeleted: vdiChecks.length,
    defectAndOutOfServiceNamesRemoved: fleetNamesRemoved,
    drugBagSignOutsAnonymised: drugBagMovements.length,
    drugBagHistoryAnonymised: drugBagEventsAnonymised,
    stockMovementsAnonymised: medMovementsAnonymised,
    medicalGasEntriesAnonymised: gasMovementsAnonymised,
    datixDocumentsDeleted: datixDeleted,
    datixDeleteErrors: datixErrors,
  };
  await logGdpr(
    auth,
    "RETENTION_RUN",
    `Retention run (months — incidents ${settings.incidentMonths ?? "off"}, case notes ${settings.caseNoteMonths ?? "off"}, ` +
      `leavers ${settings.inactiveStaffMonths ?? "off"}, vehicle checks ${settings.vdiMonths ?? "off"}, ` +
      `medication ${settings.medMonths ?? "off"}, Datix ${settings.datixMonths ?? "off"}, applicants ${settings.applicantMonths ?? "off"}): ` +
      Object.entries(result).map(([k, v]) => `${k} ${v}`).join(", ")
  );
  return result;
}

// Opportunistic daily run (there is no job runner in this deployment): when
// an admin/manager loads the incidents list and the last run was over 24h
// ago, run retention in the background. Does nothing until an admin has
// set at least one retention period.
let retentionRunning = false;
async function maybeRunRetention() {
  if (retentionRunning) return;
  const s = await getRetentionSettings();
  if (!s.incidentMonths && !s.caseNoteMonths && !s.inactiveStaffMonths && !s.vdiMonths && !s.medMonths && !s.datixMonths && !s.applicantMonths) return;
  if (s.lastRunAt && Date.now() - new Date(s.lastRunAt).getTime() < 24 * 3600 * 1000) return;
  retentionRunning = true;
  try {
    await runRetention(null);
  } finally {
    retentionRunning = false;
  }
}

async function handleGdprRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/gdpr/")) return null;

  // Scheduled retention trigger (e.g. a Railway cron hitting this endpoint
  // with the same x-digest-key secret as the weekly digest).
  if (path === "/api/gdpr/retention/run" && method === "POST" && DIGEST_SECRET && req.headers.get("x-digest-key") === DIGEST_SECRET) {
    return json(await runRetention(null));
  }

  const auth = await getAuth(req);
  const keyOk = !!DIGEST_SECRET && req.headers.get("x-digest-key") === DIGEST_SECRET;
  if ((isAdmin(auth) || keyOk) && method === "POST" && path === "/api/gdpr/storage/migrate") {
    const r = await migrateBucket();
    await logGdpr(auth, "STORAGE_MIGRATION", `File copy to EU bucket: ${JSON.stringify({ ...r, failures: undefined })}`);
    return json(r);
  }
  if (isAdmin(auth) && method === "GET" && path === "/api/gdpr/storage/backups") {
    return json(await listBackups());
  }
  if (isAdmin(auth) && method === "POST" && path === "/api/gdpr/storage/restore-test") {
    const body = await req.json().catch(() => ({}));
    const r = await runRestoreTest(body?.key ? String(body.key) : null, auth);
    return json(r);
  }
  if ((isAdmin(auth) || keyOk) && method === "POST" && path === "/api/gdpr/storage/snapshot") {
    const r = await runBackup("manual", auth);
    if (!r.ok) return json({ error: r.error }, 500);
    return json(r);
  }
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isAdmin(auth)) return json({ error: "Data protection tools are restricted to admins." }, 403);

  if (path === "/api/gdpr/search" && method === "GET") {
    const subject = await resolveSubject({
      userId: url.searchParams.get("userId"),
      email: url.searchParams.get("email"),
      name: url.searchParams.get("name"),
    });
    if (!subject.user && !subject.email && !subject.name) {
      return json({ error: "Enter a staff member, an email address, or a name (3+ characters)." }, 400);
    }
    const rows = await findSubjectIncidents(subject);
    return json({
      subject,
      incidents: (rows as any[]).map((r) => ({ id: r.id, ref: r.ref, occurredAt: r.occurred_at, status: r.status, matches: matchReasons(r) })),
    });
  }

  if (path === "/api/gdpr/export" && method === "GET") {
    const subject = await resolveSubject({
      userId: url.searchParams.get("userId"),
      email: url.searchParams.get("email"),
      name: url.searchParams.get("name"),
    });
    if (!subject.user && !subject.email && !subject.name) {
      return json({ error: "Enter a staff member, an email address, or a name (3+ characters)." }, 400);
    }
    const data = await buildSubjectExport(subject, auth);
    // No details of the requester go in the incident trail (the full record
    // is in the data protection log); just that the incident was disclosed.
    await logBulkIncidentAudit(
      data.incidents.map((i: any) => i.id),
      auth,
      "SUBJECT_ACCESS_EXPORT",
      `Included in a subject access export generated by ${auth.name} (see data protection log)`
    );
    await logGdpr(
      auth,
      "SUBJECT_ACCESS_EXPORT",
      `Subject access export generated for ${subject.user ? `staff account #${subject.user.id}` : "a non-staff data subject"} ` +
        `(${data.incidents.length} incident(s) matched` +
        ((data as any).datixDocumentsWithheld ? `; ${(data as any).datixDocumentsWithheld} Datix document(s) withheld — exporter has no Datix access` : "") + `)`
    );
    return new Response(JSON.stringify(data, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="subject-access-export-${new Date().toISOString().slice(0, 10)}.json"`,
      },
    });
  }

  if (path === "/api/gdpr/anonymise" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (body.confirm !== "ANONYMISE") return json({ error: 'Type ANONYMISE to confirm. This cannot be undone.' }, 400);
    const subject = await resolveSubject({ userId: body.userId, email: body.email, name: body.name });
    if (!subject.user && !subject.email && !subject.name) {
      return json({ error: "Enter a staff member, an email address, or a name (3+ characters)." }, 400);
    }
    if (subject.user && subject.user.id === auth.sub) return json({ error: "You cannot anonymise your own account." }, 400);
    const result = await anonymiseSubject(auth, subject, { includeAuditTrail: body.includeAuditTrail === true });
    return json(result);
  }

  if (path === "/api/gdpr/retention" && method === "GET") {
    return json(await getRetentionSettings());
  }

  if (path === "/api/gdpr/retention" && method === "PUT") {
    const body = await req.json().catch(() => ({}));
    const clean = (v: any, min: number) => {
      if (v === null || v === undefined || v === "" || Number(v) === 0) return null;
      const n = Math.round(Number(v));
      if (!Number.isFinite(n) || n < min || n > 600) throw new Error(`Retention periods must be between ${min} and 600 months`);
      return n;
    };
    let incident, caseNote, staff, vdi, med, datix, applicant;
    try {
      // Floors stop an accidental "1" from wiping recent records:
      // incidents at least 3 years (RIDDOR records must be kept 3 years).
      incident = clean(body.incidentMonths, 36);
      caseNote = clean(body.caseNoteMonths, 12);
      staff = clean(body.inactiveStaffMonths, 1);
      vdi = clean(body.vdiMonths, 12);
      // Controlled drug records must be kept at least 2 years.
      med = clean(body.medMonths, 24);
      // Datix documents are incident records: same 3-year floor as incidents.
      datix = clean(body.datixMonths, 36);
      // Unsuccessful job applicants: at least 1 month (6 is usual).
      applicant = clean(body.applicantMonths, 1);
    } catch (err: any) {
      return json({ error: err.message }, 400);
    }
    await sql`
      UPDATE app_settings SET retention_incident_months = ${incident}, retention_case_note_months = ${caseNote},
        retention_inactive_staff_months = ${staff}, retention_vdi_months = ${vdi}, retention_med_months = ${med},
        retention_datix_months = ${datix}, retention_applicant_months = ${applicant}, updated_at = now()
      WHERE id = 1
    `;
    await logGdpr(auth, "RETENTION_SETTINGS", `Retention set: incidents ${incident ?? "off"}, case notes ${caseNote ?? "off"}, leavers ${staff ?? "off"}, vehicle checks ${vdi ?? "off"}, medication ${med ?? "off"}, Datix ${datix ?? "off"}, unsuccessful applicants ${applicant ?? "off"} (months)`);
    return json(await getRetentionSettings());
  }

  if (path === "/api/gdpr/retention/preview" && method === "GET") {
    const c = await retentionCandidates();
    return json({
      settings: c.settings,
      incidents: (c.incidents as any[]).map((r) => ({ id: r.id, ref: r.ref, occurredAt: r.occurred_at })),
      caseNotes: (c.caseNotes as any[]).map((r) => ({ id: r.id, title: r.title, lastActivity: r.last_activity })),
      staff: (c.staff as any[]).map((r) => ({ id: r.id, name: r.name, deactivatedAt: r.deactivated_at })),
      vdiChecks: (c.vdiChecks as any[]).map((r) => ({ id: r.id, vehicleReg: r.vehicle_reg, createdAt: r.created_at })),
      drugBagMovements: (c.drugBagMovements as any[]).map((r) => ({ id: r.id, bagNumber: r.bag_number, signedOutAt: r.signed_out_at })),
      drugBagEventCount: c.drugBagEventCount,
      medMovementCount: c.medMovementCount,
      gasMovementCount: c.gasMovementCount,
      fleetNameCount: c.fleetNameCount,
      crewLeaverCount: (c.crewLeavers || []).length,
      datixDocuments: (c.datixDocs as any[]).map((r) => ({ id: r.id, fileName: r.file_name, uploadedAt: r.uploaded_at })),
      applicants: (c.applicants as any[]).map((r) => ({ id: r.id, name: r.full_name, stage: r.stage, since: r.since })),
    });
  }

  if (path === "/api/gdpr/retention/run" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (body.confirm !== "RUN") return json({ error: "Type RUN to confirm. This cannot be undone." }, 400);
    return json(await runRetention(auth));
  }

  if (path === "/api/gdpr/log" && method === "GET") {
    const rows = await sql`SELECT * FROM gdpr_log ORDER BY created_at DESC LIMIT 200`;
    return json(rows);
  }

  if (path === "/api/gdpr/staff" && method === "GET") {
    const rows = await sql`SELECT id, name, email, role, active, anonymised_at FROM users ORDER BY name`;
    return json(rows);
  }

  return json({ error: "Not found" }, 404);
}

// =====================================================================
// Fleet management: vehicles (with MOT / service / insurance / tax due
// dates), crew vehicle daily inspections (VDI) submitted from a public
// no-login form, and defects raised from failed check items.
// =====================================================================

const VEHICLE_STATUSES = ["AVAILABLE", "OFF_ROAD", "MAINTENANCE"];
const DEFECT_STATUSES = ["OPEN", "RESOLVED"];

// Single source of truth for the VDI checklist; the public form fetches it.
const VDI_CHECKLIST: { section: string; items: string[] }[] = [
  {
    section: "Exterior",
    items: [
      "Tyres, wheels and wheel nuts",
      "Lights and indicators",
      "Blue lights and sirens",
      "Windscreen, wipers and washers",
      "Mirrors",
      "Bodywork, doors and locks",
    ],
  },
  {
    section: "Mechanical",
    items: [
      "Engine oil, coolant and screenwash levels",
      "Brakes",
      "Fuel level adequate for shift",
      "No dashboard warning lights",
    ],
  },
  {
    section: "Cab and saloon",
    items: [
      "Seatbelts",
      "Stretcher, ramp / tail-lift",
      "Oxygen cylinders and regulators",
      "Defibrillator (AED) checked and charged",
      "Medical kit and drug bags sealed",
      "Fire extinguisher",
      "Cleanliness and infection control",
      "Vehicle documents and fuel card present",
    ],
  },
];
const VDI_ITEMS = VDI_CHECKLIST.flatMap((s) => s.items);

const PUBLIC_VDI_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_VDI_MAX_PER_IP = 30;

function cleanDate(v: any): string | null {
  const s = String(v ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function cleanText(v: any, max: number): string | null {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
}
function toDateStr(d: any): string | null {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}
// "OVERDUE" | "DUE_SOON" (within 30 days) | "OK" | null (no date set)
function dueStatus(d: any): string | null {
  const s = toDateStr(d);
  if (!s) return null;
  const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const due = new Date(s).getTime();
  if (due < today) return "OVERDUE";
  if (due - today <= 30 * 86400000) return "DUE_SOON";
  return "OK";
}

function serializeVehicle(row: any) {
  return {
    id: row.id,
    reg: row.reg,
    callSign: row.call_sign,
    vehicleType: row.vehicle_type,
    makeModel: row.make_model,
    status: row.status,
    motDue: toDateStr(row.mot_due),
    serviceDue: toDateStr(row.service_due),
    insuranceDue: toDateStr(row.insurance_due),
    taxDue: toDateStr(row.tax_due),
    motStatus: dueStatus(row.mot_due),
    serviceStatus: dueStatus(row.service_due),
    insuranceStatus: dueStatus(row.insurance_due),
    taxStatus: dueStatus(row.tax_due),
    notes: row.notes,
    active: row.active,
    lastCheckAt: row.last_check_at ?? null,
    lastCheckDefects: row.last_check_defects ?? null,
    // Latest mileage: whichever is newer, the manager's entry or the last daily check.
    ...latestMileage(row),
    openDefects: row.open_defects !== undefined ? Number(row.open_defects) : 0,
  };
}

function latestMileage(row: any) {
  const checkAt = row.last_mileage_at ? new Date(row.last_mileage_at).getTime() : null;
  const manualAt = row.mileage_at ? new Date(row.mileage_at).getTime() : null;
  if (row.mileage != null && manualAt !== null && (checkAt === null || row.last_mileage == null || manualAt >= checkAt)) {
    return { lastMileage: row.mileage, lastMileageAt: row.mileage_at, lastMileageSource: "MANAGER", lastMileageBy: row.mileage_by ?? null };
  }
  return { lastMileage: row.last_mileage ?? null, lastMileageAt: row.last_mileage_at ?? null, lastMileageSource: row.last_mileage != null ? "CHECK" : null, lastMileageBy: null };
}

function serializeVdiCheck(row: any) {
  return {
    id: row.id,
    vehicleId: row.vehicle_id,
    vehicleReg: row.vehicle_reg,
    callSign: row.call_sign,
    checkedBy: row.checked_by,
    mileage: row.mileage,
    results: row.results,
    defectCount: row.defect_count,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

function serializeDefect(row: any) {
  return {
    id: row.id,
    vehicleId: row.vehicle_id,
    vehicleReg: row.vehicle_reg,
    callSign: row.call_sign,
    vdiCheckId: row.vdi_check_id,
    item: row.item,
    description: row.description,
    status: row.status,
    reportedBy: row.reported_by,
    reportedAt: row.reported_at,
    resolvedAt: row.resolved_at,
    resolvedByName: row.resolved_by_name,
    resolutionNotes: row.resolution_notes,
    source: row.source || (row.vdi_check_id ? "VDI" : "MANAGER"),
    unsafe: !!row.unsafe,
    reportedCallSign: row.reported_call_sign ?? null,
    mileage: row.mileage ?? null,
    location: row.location ?? null,
    photoCount: Array.isArray(row.photos) ? row.photos.length : 0,
  };
}

// ---- Shift defect and Out of Service (OOS) QR forms (2 Dec 2026) ----
const DEFECT_CATEGORIES = [
  "Tyres or wheels", "Lights or indicators", "Blue lights or sirens", "Brakes", "Engine or warning lights",
  "Windscreen, wipers or mirrors", "Bodywork, doors or locks", "Stretcher, ramp or tail-lift", "Oxygen or suction",
  "Defibrillator or monitor", "Heating, air con or electrics", "Radio, phone or sat nav", "Fuel or fuel card", "Other",
];
const OOS_REASONS = [
  "Vehicle defect or breakdown", "Road traffic collision", "Restocking or drug bags", "Cleaning or decontamination",
  "Equipment failure", "Crew welfare or rest break", "Crew injury or illness", "Staffing", "Fuel", "Other",
];
const DEFECT_MAX_PHOTOS = 4;
const OOS_MAX_HOURS = 72;

function serializeOos(row: any) {
  const start = new Date(row.started_at).getTime();
  const end = row.ended_at ? new Date(row.ended_at).getTime() : null;
  return {
    id: row.id,
    vehicleId: row.vehicle_id,
    vehicleReg: row.vehicle_reg,
    vehicleCallSign: row.vehicle_call_sign,
    callSign: row.call_sign,
    crewNames: row.crew_names,
    reason: row.reason,
    details: row.details,
    location: row.location,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedByName: row.ended_by_name,
    defectId: row.defect_id,
    source: row.source,
    managerNotes: row.manager_notes,
    updatedByName: row.updated_by_name ?? null,
    minutes: Math.max(0, Math.round(((end ?? Date.now()) - start) / 60000)),
    open: !row.ended_at,
  };
}

async function getOos(id: number) {
  const [row] = await sql`
    SELECT o.*, v.reg AS vehicle_reg, v.call_sign AS vehicle_call_sign, u.name AS updated_by_name
    FROM vehicle_oos o JOIN vehicles v ON v.id = o.vehicle_id LEFT JOIN users u ON u.id = o.updated_by
    WHERE o.id = ${id}
  `;
  return row ? serializeOos(row) : null;
}

// Recognises common photo formats from the file's first bytes.
function sniffImageType(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && /^(heic|heix|hevc|mif1|msf1)/.test(ascii(8, 12))) return "image/heic";
  return null;
}
// Accepts an ISO date-time from the browser (the crew's local time converted).
function cleanDateTime(v: any): Date | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}
function fmtUk(d: any): string {
  return new Date(d).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function fmtMinutes(m: number): string {
  const h = Math.floor(m / 60), mm = m % 60;
  return h ? `${h}h ${String(mm).padStart(2, "0")}m` : `${mm}m`;
}
// Checks a crew-entered OOS period. Returns an error message or null.
function oosTimesError(start: Date | null, end: Date | null): string | null {
  if (!start) return "Please enter the time you went out of service.";
  const now = Date.now();
  if (start.getTime() > now + 10 * 60000) return "The out of service time can't be in the future.";
  if (start.getTime() < now - 14 * 86400000) return "That start time is more than 14 days ago. Please ask a manager to add it in Dynamo.";
  if (end) {
    if (end.getTime() > now + 10 * 60000) return "The back in service time can't be in the future.";
    if (end.getTime() <= start.getTime()) return "The back in service time must be after the out of service time.";
    if (end.getTime() - start.getTime() > OOS_MAX_HOURS * 3600000) return `That's more than ${OOS_MAX_HOURS} hours. Please check the dates, or ask a manager to record it.`;
  }
  return null;
}

async function notifyShiftDefect(v: any, d: { category: string; description: string; unsafe: boolean; callSign: string | null; location: string | null; photos: number }) {
  const emails = await getMgrAndAdminEmails();
  const label = (d.callSign || v.call_sign) ? `${v.reg} (${d.callSign || v.call_sign})` : v.reg;
  const urgent = d.unsafe ? "URGENT: " : "";
  const lines = [
    `${d.category}: ${d.description}`,
    d.unsafe ? "The crew say the vehicle is NOT safe to continue." : "The crew say the vehicle is safe to continue for now.",
    d.location ? `Location: ${d.location}` : "",
    d.photos ? `${d.photos} photo${d.photos === 1 ? "" : "s"} attached in Dynamo.` : "",
  ].filter(Boolean);
  await sendAlertEmail(
    emails,
    `${urgent}Vehicle defect reported on shift — ${label}`,
    `A crew has reported a defect on ${label}:\n\n${lines.join("\n")}\n\nPlease review it under Fleet Management → Defects in Dynamo.`,
    `<p>A crew has reported a defect on <strong>${escapeHtml(label)}</strong>:</p>` +
      `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` +
      `<p>Please review it under Fleet Management → Defects in Dynamo.</p>`
  );
}

async function notifyOos(o: any, kind: "START" | "END") {
  const emails = await getMgrAndAdminEmails();
  const cs = o.callSign || o.vehicleCallSign;
  const label = cs ? `${cs} (${o.vehicleReg})` : o.vehicleReg;
  // Crew names are deliberately left out of the email.
  const lines = kind === "START"
    ? [`Reason: ${o.reason}`, o.details ? `Details: ${o.details}` : "", `Out of service from ${fmtUk(o.startedAt)}`, o.endedAt ? `Back in service ${fmtUk(o.endedAt)} (${fmtMinutes(o.minutes)})` : "Still out of service.", o.location ? `Location: ${o.location}` : ""]
    : [`Back in service ${fmtUk(o.endedAt)}`, `Out of service for ${fmtMinutes(o.minutes)} (${o.reason})`];
  const subject = kind === "START"
    ? (o.endedAt ? `Out of service logged — ${label}` : `Out of service — ${label}`)
    : `Back in service — ${label}`;
  await sendAlertEmail(
    emails, subject,
    `${subject}\n\n${lines.filter(Boolean).join("\n")}\n\nSee Fleet Management → Out of service in Dynamo.`,
    `<p><strong>${escapeHtml(subject)}</strong></p><ul>${lines.filter(Boolean).map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` +
      `<p>See Fleet Management → Out of service in Dynamo.</p>`
  );
}

async function listVehicles(includeArchived: boolean) {
  return await sql`
    SELECT v.*,
      (SELECT MAX(c.created_at) FROM vdi_checks c WHERE c.vehicle_id = v.id) AS last_check_at,
      (SELECT c.defect_count FROM vdi_checks c WHERE c.vehicle_id = v.id ORDER BY c.created_at DESC LIMIT 1) AS last_check_defects,
      (SELECT COUNT(*) FROM vehicle_defects d WHERE d.vehicle_id = v.id AND d.status = 'OPEN') AS open_defects,
      lm.mileage AS last_mileage, lm.created_at AS last_mileage_at
    FROM vehicles v
    LEFT JOIN LATERAL (
      SELECT c.mileage, c.created_at FROM vdi_checks c
      WHERE c.vehicle_id = v.id AND c.mileage IS NOT NULL
      ORDER BY c.created_at DESC LIMIT 1
    ) lm ON TRUE
    WHERE ${includeArchived} OR v.active = TRUE
    ORDER BY v.active DESC, v.call_sign NULLS LAST, v.reg
  `;
}

function normaliseReg(v: any): string | null {
  const s = String(v ?? "").toUpperCase().replace(/\s+/g, " ").trim().slice(0, 20);
  return s || null;
}
async function regTaken(reg: string, exceptId: number | null) {
  const key = reg.replace(/\s/g, "");
  const [row] = await sql`
    SELECT id FROM vehicles WHERE replace(upper(reg), ' ', '') = ${key} AND (${exceptId}::int IS NULL OR id <> ${exceptId})
  `;
  return !!row;
}

function vehicleFields(body: any) {
  return {
    reg: normaliseReg(body.reg),
    callSign: cleanText(body.callSign, 40),
    vehicleType: cleanText(body.vehicleType, 60),
    makeModel: cleanText(body.makeModel, 80),
    status: VEHICLE_STATUSES.includes(body.status) ? body.status : "AVAILABLE",
    motDue: cleanDate(body.motDue),
    serviceDue: cleanDate(body.serviceDue),
    insuranceDue: cleanDate(body.insuranceDue),
    taxDue: cleanDate(body.taxDue),
    notes: cleanText(body.notes, 2000),
  };
}

async function notifyVdiDefects(reg: string, callSign: string | null, items: string[]) {
  const emails = await getMgrAndAdminEmails();
  const label = callSign ? `${reg} (${callSign})` : reg;
  // Names of the checking crew are deliberately not included in the email.
  const list = items.map((i) => `- ${i}`).join("\n");
  await sendAlertEmail(
    emails,
    `Vehicle defect reported — ${label}`,
    `A vehicle daily inspection has reported ${items.length} defect${items.length === 1 ? "" : "s"} on ${label}:\n\n${list}\n\nPlease review it under Fleet Management in Dynamo.`,
    `<p>A vehicle daily inspection has reported ${items.length} defect${items.length === 1 ? "" : "s"} on <strong>${escapeHtml(label)}</strong>:</p>` +
      `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>` +
      `<p>Please review it under Fleet Management in Dynamo.</p>`
  );
}

// =====================================================================
// Company assets: equipment register with issue / return tracking.
// Managers and admins only. Items can be issued to a named person
// (crew are not Dynamo users, so this is a free-text name) and/or a
// vehicle; each issue is kept as history once returned.
// =====================================================================

const ASSET_CATEGORIES = ["MEDICAL", "COMMS", "IT", "UNIFORM_PPE", "OTHER"];
const ASSET_STATUSES = ["AVAILABLE", "ISSUED", "IN_REPAIR", "LOST", "RETIRED"];
const RETURN_CONDITIONS = ["GOOD", "DAMAGED", "LOST"];

function serializeAsset(row: any) {
  return {
    id: row.id,
    assetTag: row.asset_tag,
    name: row.name,
    category: row.category,
    makeModel: row.make_model,
    serialNumber: row.serial_number,
    location: row.location,
    status: row.status,
    purchaseDate: toDateStr(row.purchase_date),
    purchaseCost: row.purchase_cost !== null && row.purchase_cost !== undefined ? Number(row.purchase_cost) : null,
    serviceDue: toDateStr(row.service_due),
    calibrationDue: toDateStr(row.calibration_due),
    patDue: toDateStr(row.pat_due),
    serviceStatus: dueStatus(row.service_due),
    calibrationStatus: dueStatus(row.calibration_due),
    patStatus: dueStatus(row.pat_due),
    notes: row.notes,
    active: row.active,
    createdAt: row.created_at,
    currentIssue: row.issue_id
      ? {
          id: row.issue_id,
          issuedToName: row.issue_to_name,
          vehicleId: row.issue_vehicle_id,
          vehicleReg: row.issue_vehicle_reg,
          issuedAt: row.issue_at,
          dueBack: toDateStr(row.issue_due_back),
          overdue: !!row.issue_due_back && dueStatus(row.issue_due_back) === "OVERDUE",
        }
      : null,
  };
}

function serializeAssetIssue(row: any) {
  return {
    id: row.id,
    assetId: row.asset_id,
    assetTag: row.asset_tag,
    assetName: row.asset_name,
    category: row.category,
    issuedToName: row.issued_to_name,
    vehicleId: row.vehicle_id,
    vehicleReg: row.vehicle_reg,
    issuedAt: row.issued_at,
    issuedByName: row.issued_by_name,
    dueBack: toDateStr(row.due_back),
    overdue: !row.returned_at && !!row.due_back && dueStatus(row.due_back) === "OVERDUE",
    issueNotes: row.issue_notes,
    returnedAt: row.returned_at,
    returnedByName: row.returned_by_name,
    returnCondition: row.return_condition,
    returnNotes: row.return_notes,
  };
}

async function listAssets(includeArchived: boolean) {
  return await sql`
    SELECT a.*, i.id AS issue_id, i.issued_to_name AS issue_to_name, i.vehicle_id AS issue_vehicle_id,
      v.reg AS issue_vehicle_reg, i.issued_at AS issue_at, i.due_back AS issue_due_back
    FROM assets a
    LEFT JOIN asset_issues i ON i.asset_id = a.id AND i.returned_at IS NULL
    LEFT JOIN vehicles v ON v.id = i.vehicle_id
    WHERE ${includeArchived} OR a.active = TRUE
    ORDER BY a.active DESC, a.category, a.name, a.asset_tag
  `;
}

async function getAsset(id: number) {
  const [row] = await sql`
    SELECT a.*, i.id AS issue_id, i.issued_to_name AS issue_to_name, i.vehicle_id AS issue_vehicle_id,
      v.reg AS issue_vehicle_reg, i.issued_at AS issue_at, i.due_back AS issue_due_back
    FROM assets a
    LEFT JOIN asset_issues i ON i.asset_id = a.id AND i.returned_at IS NULL
    LEFT JOIN vehicles v ON v.id = i.vehicle_id
    WHERE a.id = ${id}
  `;
  return row || null;
}

async function listAssetIssues(opts: { assetId?: number | null; openOnly?: boolean; limit?: number }) {
  const assetId = opts.assetId ?? null;
  const openOnly = !!opts.openOnly;
  return await sql`
    SELECT i.*, a.asset_tag, a.name AS asset_name, a.category, v.reg AS vehicle_reg,
      ub.name AS issued_by_name, ur.name AS returned_by_name
    FROM asset_issues i
    JOIN assets a ON a.id = i.asset_id
    LEFT JOIN vehicles v ON v.id = i.vehicle_id
    LEFT JOIN users ub ON ub.id = i.issued_by
    LEFT JOIN users ur ON ur.id = i.returned_by
    WHERE (${assetId}::int IS NULL OR i.asset_id = ${assetId})
      AND (${openOnly} = FALSE OR i.returned_at IS NULL)
    ORDER BY (i.returned_at IS NULL) DESC, COALESCE(i.returned_at, i.issued_at) DESC
    LIMIT ${opts.limit ?? 300}
  `;
}

function assetFields(body: any) {
  const cost = body.purchaseCost === "" || body.purchaseCost === null || body.purchaseCost === undefined ? null : Number(body.purchaseCost);
  return {
    assetTag: cleanText(body.assetTag, 40)?.toUpperCase() ?? null,
    name: cleanText(body.name, 120),
    category: ASSET_CATEGORIES.includes(body.category) ? body.category : "OTHER",
    makeModel: cleanText(body.makeModel, 120),
    serialNumber: cleanText(body.serialNumber, 80),
    location: cleanText(body.location, 120),
    purchaseDate: cleanDate(body.purchaseDate),
    purchaseCost: cost !== null && Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 100) / 100 : null,
    serviceDue: cleanDate(body.serviceDue),
    calibrationDue: cleanDate(body.calibrationDue),
    patDue: cleanDate(body.patDue),
    notes: cleanText(body.notes, 2000),
  };
}

async function assetTagTaken(tag: string, exceptId: number | null) {
  const [row] = await sql`
    SELECT id FROM assets WHERE upper(asset_tag) = ${tag.toUpperCase()} AND (${exceptId}::int IS NULL OR id <> ${exceptId})
  `;
  return !!row;
}

async function nextAssetTag(): Promise<string> {
  const [{ max }] = await sql`
    SELECT COALESCE(MAX(CAST(substring(asset_tag FROM '^A-([0-9]+)$') AS INT)), 0) AS max FROM assets
  `;
  return `A-${String(Number(max || 0) + 1).padStart(4, "0")}`;
}

// =====================================================================
// Datix: a drag-and-drop store for documents received from NHS trusts'
// Datix systems (reports, feedback, investigation requests). Managers and
// admins only. Files go to the EU bucket; every upload, download, change
// and deletion is recorded in datix_events.
// =====================================================================
const DATIX_MAX_BYTES = 25 * 1024 * 1024;
const HR_MAX_AUTHORISED = 4;
// Opening, editing and deleting Datix documents is limited to authorised
// staff (company policy: the two directors, Darren Teale and the Clinical
// Team Manager): at most this many accounts at a time.
const DATIX_MAX_AUTHORISED = 4;
const DATIX_ROLES = ["Director", "Clinical Team Manager", "Registered Manager", "Other"];
const DATIX_NOT_AUTHORISED = "You're not authorised to open Datix documents. Only the authorised staff listed on this page can open them.";
const DATIX_EXTENSIONS = [
  "pdf", "doc", "docx", "rtf", "odt", "txt", "csv", "xls", "xlsx", "ods", "msg", "eml", "htm", "html",
  "jpg", "jpeg", "png", "gif", "webp", "heic", "tif", "tiff", "zip",
];

function serializeDatixDocument(row: any, canOpen = true) {
  return {
    id: row.id,
    fileName: row.file_name,
    contentType: row.content_type,
    fileSize: row.file_size,
    datixRef: row.datix_ref,
    trustId: row.trust_id ?? null,
    trust: row.trust_name ?? row.trust ?? null,
    // Notes can mention patients, so only authorised staff see them.
    notes: canOpen ? row.notes : null,
    hasNotes: !!row.notes,
    incidentId: row.incident_id,
    incidentRef: row.incident_ref ?? null,
    uploadedBy: row.uploaded_by,
    uploadedByName: row.uploaded_by_name ?? null,
    uploadedAt: row.uploaded_at,
    updatedAt: row.updated_at,
  };
}

async function logDatix(documentId: number | null, auth: any, action: string, details?: string | null) {
  await sql`
    INSERT INTO datix_events (document_id, action, details, actor_id, actor_name)
    VALUES (${documentId}, ${action}, ${details || null}, ${auth?.sub || null}, ${auth?.name || null})
  `;
}

// Accepts an incident reference ("INC-0042", or an older one like "26/11/2026 - 0002") or id; returns the id or null.
async function resolveIncidentRef(v: any): Promise<number | null | "invalid"> {
  let s = String(v ?? "").trim();
  if (!s) return null;
  if (/^inc-\d+$/i.test(s)) s = s.toUpperCase();
  const [row] = /^\d+$/.test(s)
    ? await sql`SELECT id FROM incidents WHERE id = ${Number(s)}`
    : await sql`SELECT id FROM incidents WHERE ref = ${s}`;
  return row ? row.id : "invalid";
}

function serializeTrust(r: any) {
  return {
    id: r.id,
    name: r.name,
    shortName: r.short_name,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    notes: r.notes,
    active: r.active,
    documentCount: r.document_count !== undefined ? Number(r.document_count) : undefined,
    lastReceived: r.last_received ?? null,
  };
}

function trustFields(body: any) {
  const email = cleanText(body.contactEmail, 160);
  return {
    name: cleanText(body.name, 160),
    shortName: cleanText(body.shortName, 40),
    contactName: cleanText(body.contactName, 120),
    contactEmail: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
    notes: cleanText(body.notes, 1000),
  };
}

// Accepts a trust id; returns { id, name }, null (none chosen) or "invalid".
async function resolveTrust(v: any): Promise<{ id: number; name: string } | null | "invalid"> {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return "invalid";
  const [row] = await sql`SELECT id, name FROM datix_trusts WHERE id = ${Number(s)} AND active = TRUE`;
  return row ? { id: row.id, name: row.name } : "invalid";
}

async function getDatixDocument(id: number) {
  const [row] = await sql`
    SELECT d.*, i.ref AS incident_ref, u.name AS uploaded_by_name, t.name AS trust_name FROM datix_documents d
    LEFT JOIN incidents i ON i.id = d.incident_id
    LEFT JOIN users u ON u.id = d.uploaded_by
    LEFT JOIN datix_trusts t ON t.id = d.trust_id
    WHERE d.id = ${id}
  `;
  return row || null;
}

// =====================================================================
// Policy Centre: policies with versioned documents, admin approval before a
// version is published, review dates, and links to incidents.
// Managers with the Policy Centre section (and all admins) can see and
// upload; only admins approve, reject and archive, and never their own upload.
// =====================================================================
const POLICY_MAX_BYTES = 25 * 1024 * 1024;
const POLICY_EXTENSIONS = ["pdf", "doc", "docx", "odt", "rtf"];
const POLICY_STATUS_LABEL: Record<string, string> = {
  PENDING: "Awaiting approval", APPROVED: "Current", SUPERSEDED: "Superseded", REJECTED: "Rejected", WITHDRAWN: "Withdrawn",
};

async function logPolicy(policyId: number, versionId: number | null, auth: any, action: string, details: string) {
  await sql`INSERT INTO policy_events (policy_id, version_id, action, actor_id, details) VALUES (${policyId}, ${versionId}, ${action}, ${auth?.sub ?? null}, ${details})`;
}

async function policyRows(where: { id?: number; archived?: boolean } = {}) {
  const id = where.id ?? null;
  const archived = !!where.archived;
  return (await sql`
    SELECT p.*, o.name AS owner_name, cb.name AS created_by_name,
      v.id AS v_id, v.version_label AS v_label, v.file_name AS v_file_name, v.decided_at AS v_approved_at, ap.name AS v_approved_by_name,
      (SELECT COUNT(*) FROM policy_versions pv WHERE pv.policy_id = p.id AND pv.status = 'PENDING')::int AS pending_count,
      (SELECT COUNT(*) FROM incident_policies ip WHERE ip.policy_id = p.id)::int AS incident_count
    FROM policies p
    LEFT JOIN users o ON o.id = p.owner_id
    LEFT JOIN users cb ON cb.id = p.created_by
    LEFT JOIN policy_versions v ON v.id = p.current_version_id
    LEFT JOIN users ap ON ap.id = v.decided_by
    WHERE (${id}::int IS NULL OR p.id = ${id}) AND (${id}::int IS NOT NULL OR ${archived} OR p.archived_at IS NULL)
    ORDER BY lower(COALESCE(p.category, '')), lower(p.title)
  `) as any[];
}

function serializePolicy(r: any) {
  const review = r.current_version_id ? dueStatus(r.next_review_date) : null;
  return {
    id: r.id, title: r.title, reference: r.reference, category: r.category, description: r.description,
    ownerId: r.owner_id, ownerName: r.owner_name || null, reviewMonths: r.review_months,
    nextReviewDate: toDateStr(r.next_review_date), reviewStatus: review, // OVERDUE | DUE_SOON | null
    currentVersion: r.v_id ? { id: r.v_id, label: r.v_label, fileName: r.v_file_name, approvedAt: r.v_approved_at, approvedByName: r.v_approved_by_name } : null,
    pendingCount: r.pending_count, incidentCount: r.incident_count,
    createdByName: r.created_by_name, createdAt: r.created_at, updatedAt: r.updated_at,
    archived: !!r.archived_at, archivedAt: r.archived_at,
  };
}

async function policySummary() {
  const rows = (await policyRows()).map(serializePolicy);
  const pending = await sql`
    SELECT v.id, v.policy_id, p.title, v.version_label, v.uploaded_at, u.name AS uploaded_by_name
    FROM policy_versions v JOIN policies p ON p.id = v.policy_id LEFT JOIN users u ON u.id = v.uploaded_by
    WHERE v.status = 'PENDING' AND p.archived_at IS NULL ORDER BY v.uploaded_at
  `;
  return {
    total: rows.length,
    published: rows.filter((p) => p.currentVersion).length,
    overdue: rows.filter((p) => p.reviewStatus === "OVERDUE").map((p) => ({ id: p.id, title: p.title, nextReviewDate: p.nextReviewDate })),
    dueSoon: rows.filter((p) => p.reviewStatus === "DUE_SOON").map((p) => ({ id: p.id, title: p.title, nextReviewDate: p.nextReviewDate })),
    pending: (pending as any[]).map((v) => ({ versionId: v.id, policyId: v.policy_id, title: v.title, label: v.version_label, uploadedAt: v.uploaded_at, uploadedByName: v.uploaded_by_name })),
  };
}

function addMonths(dateStr: string, months: number) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

async function readPolicyFile(form: FormData) {
  const file = form.get("file");
  if (!file || typeof file === "string" || file.size === 0) return { error: "Choose the policy document to upload." };
  if (file.size > POLICY_MAX_BYTES) return { error: `"${file.name}" is too large (25 MB max).` };
  const ext = (String(file.name).match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  if (!POLICY_EXTENSIONS.includes(ext)) return { error: `"${file.name}" isn't a supported type. Use PDF or Word (.pdf, .doc, .docx, .odt, .rtf).` };
  const fileName = String(file.name).slice(0, 180);
  const key = `policies/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${sanitizeFileName(fileName)}`;
  await s3.file(key).write(await file.arrayBuffer(), { type: file.type || "application/octet-stream" });
  return { key, fileName, type: file.type || null, size: file.size };
}

async function cleanOwnerId(v: any): Promise<number | null | "invalid"> {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n)) return "invalid";
  const [u] = await sql`SELECT id FROM users WHERE id = ${n} AND removed_at IS NULL AND anonymised_at IS NULL`;
  return u ? n : "invalid";
}
function cleanReviewMonths(v: any) {
  const n = Math.round(Number(v ?? 12));
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : null;
}
function canUseSafety(auth: any) {
  return auth.role === "ADMIN" || (Array.isArray(auth.menuAccess) && auth.menuAccess.includes("safety"));
}

async function handlePolicyRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/policies") && !path.startsWith("/api/policy-versions")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/policies" && method === "GET") {
    return json((await policyRows({ archived: url.searchParams.get("archived") === "1" })).map(serializePolicy));
  }
  if (path === "/api/policies/summary" && method === "GET") return json(await policySummary());

  // Incident links (incident pages also need the Safety & Compliance section).
  if (path === "/api/policies/incident-links") {
    if (!canUseSafety(auth)) return json({ error: "You don't have access to Incident Reporting." }, 403);
    if (method === "GET") {
      const incidentId = Number(url.searchParams.get("incidentId"));
      if (!Number.isInteger(incidentId)) return json({ error: "Missing incident" }, 400);
      const rows = await sql`
        SELECT ip.id, ip.policy_id, ip.linked_at, p.title, p.reference, p.archived_at, v.id AS v_id, v.version_label, u.name AS linked_by_name
        FROM incident_policies ip JOIN policies p ON p.id = ip.policy_id
        LEFT JOIN policy_versions v ON v.id = p.current_version_id LEFT JOIN users u ON u.id = ip.linked_by
        WHERE ip.incident_id = ${incidentId} ORDER BY lower(p.title)
      `;
      return json((rows as any[]).map((r) => ({ id: r.id, policyId: r.policy_id, title: r.title, reference: r.reference, archived: !!r.archived_at, currentVersionId: r.v_id, versionLabel: r.version_label, linkedAt: r.linked_at, linkedByName: r.linked_by_name })));
    }
    const body = method === "POST" || method === "DELETE" ? await req.json().catch(() => ({})) : {};
    const incidentId = Number(body.incidentId), policyId = Number(body.policyId);
    if (!Number.isInteger(incidentId) || !Number.isInteger(policyId)) return json({ error: "Choose a policy." }, 400);
    const [inc] = await sql`SELECT id, ref, status, merged_into_id, responsible_manager_id FROM incidents WHERE id = ${incidentId}`;
    if (!inc) return json({ error: "Incident not found" }, 404);
    if (inc.status === "CLOSED") return json({ error: "This incident is closed, so its links can't be changed." }, 400);
    if (!incidentRights(inc, auth).canEdit) return json({ error: await incidentEditRefusal(inc, auth), editLocked: true }, 403);
    const [pol] = await sql`SELECT id, title, archived_at FROM policies WHERE id = ${policyId}`;
    if (!pol) return json({ error: "Policy not found" }, 404);
    if (method === "POST") {
      if (pol.archived_at) return json({ error: "That policy is archived." }, 400);
      await sql`INSERT INTO incident_policies (incident_id, policy_id, linked_by) VALUES (${incidentId}, ${policyId}, ${auth.sub}) ON CONFLICT (incident_id, policy_id) DO NOTHING`;
      await logPolicy(policyId, null, auth, "LINKED", `Linked to incident ${inc.ref} by ${auth.name}`);
      await logIncidentAudit(incidentId, auth, "POLICY_LINKED", `Policy "${pol.title}" linked by ${auth.name}`);
      return json({ ok: true }, 201);
    }
    if (method === "DELETE") {
      await sql`DELETE FROM incident_policies WHERE incident_id = ${incidentId} AND policy_id = ${policyId}`;
      await logPolicy(policyId, null, auth, "UNLINKED", `Unlinked from incident ${inc.ref} by ${auth.name}`);
      await logIncidentAudit(incidentId, auth, "POLICY_UNLINKED", `Policy "${pol.title}" unlinked by ${auth.name}`);
      return json({ ok: true });
    }
  }

  // New policy with its first document (goes to approval).
  if (path === "/api/policies" && method === "POST") {
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "Send the policy as a form upload." }, 400);
    const title = cleanText(form.get("title"), 200);
    if (!title) return json({ error: "Enter the policy title." }, 400);
    const owner = await cleanOwnerId(form.get("ownerId"));
    if (owner === "invalid") return json({ error: "Choose the policy owner from the staff list." }, 400);
    const reviewMonths = cleanReviewMonths(form.get("reviewMonths"));
    if (!reviewMonths) return json({ error: "Review every must be between 1 and 60 months." }, 400);
    const [dup] = await sql`SELECT id FROM policies WHERE lower(title) = lower(${title}) AND archived_at IS NULL`;
    if (dup) return json({ error: "A policy with that title already exists. Upload a new version of it instead." }, 400);
    const f = await readPolicyFile(form);
    if ("error" in f) return json({ error: f.error }, 400);
    const label = cleanText(form.get("versionLabel"), 30) || "1.0";
    const out = await sql.begin(async (tx: any) => {
      const [p] = await tx`
        INSERT INTO policies (title, reference, category, description, owner_id, review_months, created_by)
        VALUES (${title}, ${cleanText(form.get("reference"), 40)}, ${cleanText(form.get("category"), 80)}, ${cleanText(form.get("description"), 2000)},
          ${owner}, ${reviewMonths}, ${auth.sub}) RETURNING id
      `;
      const [v] = await tx`
        INSERT INTO policy_versions (policy_id, version_label, file_key, file_name, content_type, file_size, change_summary, uploaded_by)
        VALUES (${p.id}, ${label}, ${f.key}, ${f.fileName}, ${f.type}, ${f.size}, ${cleanText(form.get("changeSummary"), 2000)}, ${auth.sub}) RETURNING id
      `;
      return { pid: p.id, vid: v.id };
    });
    await logPolicy(out.pid, out.vid, auth, "CREATED", `Policy created and version ${label} (${f.fileName}) sent for approval by ${auth.name}`);
    return json(serializePolicy((await policyRows({ id: out.pid }))[0]), 201);
  }

  const vm = path.match(/^\/api\/policy-versions\/(\d+)\/(download|approve|reject|withdraw)$/);
  if (vm) {
    const vid = Number(vm[1]), act = vm[2];
    const [v] = await sql`SELECT v.*, p.title, p.review_months, p.archived_at, p.current_version_id FROM policy_versions v JOIN policies p ON p.id = v.policy_id WHERE v.id = ${vid}`;
    if (!v) return json({ error: "Version not found" }, 404);
    if (act === "download" && method === "GET") {
      const urlOut = await storagePresign(v.file_key);
      return json({ url: urlOut, fileName: v.file_name });
    }
    if (method !== "POST") return json({ error: "Not found" }, 404);
    const body = await req.json().catch(() => ({}));
    if (v.status !== "PENDING") return json({ error: "This version isn't awaiting approval." }, 400);
    if (act === "withdraw") {
      if (v.uploaded_by !== auth.sub && !isAdmin(auth)) return json({ error: "Only the person who uploaded it, or an admin, can withdraw it." }, 403);
      await sql`UPDATE policy_versions SET status = 'WITHDRAWN', decided_by = ${auth.sub}, decided_at = now() WHERE id = ${vid}`;
      await logPolicy(v.policy_id, vid, auth, "WITHDRAWN", `Version ${v.version_label || ""} withdrawn by ${auth.name}`);
      return json({ ok: true });
    }
    if (!isAdmin(auth)) return json({ error: "Only an admin can approve or reject a policy." }, 403);
    if (v.uploaded_by === auth.sub) return json({ error: "You uploaded this version, so another admin needs to approve or reject it." }, 403);
    if (v.archived_at) return json({ error: "This policy is archived. Restore it first." }, 400);
    const note = cleanText(body.note, 1000);
    if (act === "reject") {
      if (!note) return json({ error: "Say why it's being rejected, so the uploader knows what to change." }, 400);
      await sql`UPDATE policy_versions SET status = 'REJECTED', decided_by = ${auth.sub}, decided_at = now(), decision_note = ${note} WHERE id = ${vid}`;
      await logPolicy(v.policy_id, vid, auth, "REJECTED", `Version ${v.version_label || ""} rejected by ${auth.name}: ${note}`);
      return json({ ok: true });
    }
    // approve
    const today = new Date().toISOString().slice(0, 10);
    const nextReview = cleanDate(body.nextReviewDate) || addMonths(today, v.review_months || 12);
    if (nextReview <= today) return json({ error: "The next review date must be in the future." }, 400);
    await sql.begin(async (tx: any) => {
      await tx`UPDATE policy_versions SET status = 'SUPERSEDED' WHERE policy_id = ${v.policy_id} AND status = 'APPROVED'`;
      await tx`UPDATE policy_versions SET status = 'APPROVED', decided_by = ${auth.sub}, decided_at = now(), decision_note = ${note} WHERE id = ${vid}`;
      await tx`UPDATE policies SET current_version_id = ${vid}, next_review_date = ${nextReview}, updated_at = now() WHERE id = ${v.policy_id}`;
    });
    await logPolicy(v.policy_id, vid, auth, "APPROVED", `Version ${v.version_label || ""} approved and published by ${auth.name}; next review ${nextReview.split("-").reverse().join("/")}`);
    return json(serializePolicy((await policyRows({ id: v.policy_id }))[0]));
  }

  const pm = path.match(/^\/api\/policies\/(\d+)(\/(versions|archive|restore|reviewed))?$/);
  if (!pm) return json({ error: "Not found" }, 404);
  const id = Number(pm[1]);
  const action = pm[3] || null;
  const [row] = await policyRows({ id });
  if (!row) return json({ error: "Policy not found" }, 404);

  if (!action && method === "GET") {
    const versions = await sql`
      SELECT v.*, u.name AS uploaded_by_name, d.name AS decided_by_name FROM policy_versions v
      LEFT JOIN users u ON u.id = v.uploaded_by LEFT JOIN users d ON d.id = v.decided_by
      WHERE v.policy_id = ${id} ORDER BY v.uploaded_at DESC, v.id DESC
    `;
    const events = await sql`SELECT e.*, u.name AS actor_name FROM policy_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.policy_id = ${id} ORDER BY e.at DESC, e.id DESC LIMIT 500`;
    const incidents = canUseSafety(auth)
      ? await sql`SELECT i.id, i.ref, i.status, ip.linked_at FROM incident_policies ip JOIN incidents i ON i.id = ip.incident_id WHERE ip.policy_id = ${id} ORDER BY ip.linked_at DESC`
      : [];
    return json({
      ...serializePolicy(row),
      versions: (versions as any[]).map((v) => ({
        id: v.id, label: v.version_label, fileName: v.file_name, fileSize: v.file_size, changeSummary: v.change_summary,
        status: v.status, statusLabel: POLICY_STATUS_LABEL[v.status] || v.status,
        uploadedById: v.uploaded_by, uploadedByName: v.uploaded_by_name, uploadedAt: v.uploaded_at,
        decidedByName: v.decided_by_name, decidedAt: v.decided_at, decisionNote: v.decision_note,
      })),
      history: (events as any[]).map((e) => ({ at: e.at, action: e.action, actorName: e.actor_name, details: e.details })),
      incidents: (incidents as any[]).map((i) => ({ id: i.id, ref: i.ref, status: i.status, linkedAt: i.linked_at })),
    });
  }

  if (!action && method === "PUT") {
    if (row.archived_at) return json({ error: "This policy is archived. Restore it first." }, 400);
    const body = await req.json().catch(() => ({}));
    const title = cleanText(body.title, 200) || row.title;
    const owner = await cleanOwnerId(body.ownerId);
    if (owner === "invalid") return json({ error: "Choose the policy owner from the staff list." }, 400);
    const reviewMonths = cleanReviewMonths(body.reviewMonths ?? row.review_months);
    if (!reviewMonths) return json({ error: "Review every must be between 1 and 60 months." }, 400);
    let nextReview = row.next_review_date ? toDateStr(row.next_review_date) : null;
    if (body.nextReviewDate !== undefined) {
      if (!isAdmin(auth)) return json({ error: "Only an admin can change the review date." }, 403);
      nextReview = cleanDate(body.nextReviewDate);
      if (!nextReview) return json({ error: "Enter a valid review date." }, 400);
    }
    const [dup] = await sql`SELECT id FROM policies WHERE lower(title) = lower(${title}) AND archived_at IS NULL AND id <> ${id}`;
    if (dup) return json({ error: "Another policy already has that title." }, 400);
    await sql`
      UPDATE policies SET title = ${title},
        reference = ${body.reference === undefined ? row.reference : cleanText(body.reference, 40)},
        category = ${body.category === undefined ? row.category : cleanText(body.category, 80)},
        description = ${body.description === undefined ? row.description : cleanText(body.description, 2000)},
        owner_id = ${body.ownerId === undefined ? row.owner_id : owner}, review_months = ${reviewMonths},
        next_review_date = ${nextReview}, updated_at = now() WHERE id = ${id}
    `;
    await logPolicy(id, null, auth, "EDITED", `Details edited by ${auth.name}${body.nextReviewDate !== undefined ? `; next review set to ${String(nextReview).split("-").reverse().join("/")}` : ""}`);
    return json(serializePolicy((await policyRows({ id }))[0]));
  }

  // Reviewed with no changes needed: admin confirms, next review moves on.
  if (action === "reviewed" && method === "POST") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can sign off a review." }, 403);
    if (!row.current_version_id) return json({ error: "This policy has no approved version yet." }, 400);
    const body = await req.json().catch(() => ({}));
    const today = new Date().toISOString().slice(0, 10);
    const nextReview = cleanDate(body.nextReviewDate) || addMonths(today, row.review_months || 12);
    if (nextReview <= today) return json({ error: "The next review date must be in the future." }, 400);
    await sql`UPDATE policies SET next_review_date = ${nextReview}, updated_at = now() WHERE id = ${id}`;
    await logPolicy(id, row.current_version_id, auth, "REVIEWED", `Reviewed with no changes by ${auth.name}${cleanText(body.note, 500) ? ": " + cleanText(body.note, 500) : ""}; next review ${nextReview.split("-").reverse().join("/")}`);
    return json(serializePolicy((await policyRows({ id }))[0]));
  }

  if (action === "versions" && method === "POST") {
    if (row.archived_at) return json({ error: "This policy is archived. Restore it first." }, 400);
    if (row.pending_count > 0) return json({ error: "A version of this policy is already awaiting approval. Approve, reject or withdraw it first." }, 400);
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "Send the document as a form upload." }, 400);
    const f = await readPolicyFile(form);
    if ("error" in f) return json({ error: f.error }, 400);
    const label = cleanText(form.get("versionLabel"), 30);
    if (!label) return json({ error: "Enter the version number (for example 2.0)." }, 400);
    const [v] = await sql`
      INSERT INTO policy_versions (policy_id, version_label, file_key, file_name, content_type, file_size, change_summary, uploaded_by)
      VALUES (${id}, ${label}, ${f.key}, ${f.fileName}, ${f.type}, ${f.size}, ${cleanText(form.get("changeSummary"), 2000)}, ${auth.sub}) RETURNING id
    `;
    await logPolicy(id, v.id, auth, "VERSION_UPLOADED", `Version ${label} (${f.fileName}) sent for approval by ${auth.name}`);
    return json(serializePolicy((await policyRows({ id }))[0]), 201);
  }

  if ((action === "archive" || action === "restore") && method === "POST") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can archive or restore a policy." }, 403);
    if (action === "archive") {
      await sql`UPDATE policies SET archived_at = now(), archived_by = ${auth.sub}, updated_at = now() WHERE id = ${id}`;
      await sql`UPDATE policy_versions SET status = 'WITHDRAWN', decided_by = ${auth.sub}, decided_at = now(), decision_note = 'Policy archived' WHERE policy_id = ${id} AND status = 'PENDING'`;
    } else {
      const [dup] = await sql`SELECT id FROM policies WHERE lower(title) = lower(${row.title}) AND archived_at IS NULL AND id <> ${id}`;
      if (dup) return json({ error: "Another current policy has the same title. Rename one first." }, 400);
      await sql`UPDATE policies SET archived_at = NULL, archived_by = NULL, updated_at = now() WHERE id = ${id}`;
    }
    await logPolicy(id, null, auth, action === "archive" ? "ARCHIVED" : "RESTORED", `${action === "archive" ? "Archived" : "Restored"} by ${auth.name}`);
    return json(serializePolicy((await policyRows({ id }))[0]));
  }

  return json({ error: "Not found" }, 404);
}

// =====================================================================
// Compliance Centre: documents (DBS, registration, licence, right to work,
// ID) and mandatory training per person, with expiry dates and reminders.
// People = active Dynamo accounts (crew will be added later).
// Restricted types (DBS): status and dates are visible to the section;
// reference numbers, notes and files only to staff with HR access.
// =====================================================================
const HR_NOT_AUTHORISED = "Only staff with HR access can see DBS details and CVs. Ask an admin with HR access.";
const UPLOAD_EXTENSIONS = ["pdf", "doc", "docx", "odt", "rtf", "jpg", "jpeg", "png", "heic"];
const UPLOAD_MAX_BYTES = 15 * 1024 * 1024;

async function storeUpload(form: FormData, field: string, prefix: string) {
  const file = form.get(field);
  if (!file || typeof file === "string" || file.size === 0) return null;
  if (file.size > UPLOAD_MAX_BYTES) return { error: `"${file.name}" is too large (15 MB max).` };
  const ext = (String(file.name).match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  if (!UPLOAD_EXTENSIONS.includes(ext)) return { error: `"${file.name}" isn't a supported type. Use PDF, Word or a photo (JPG/PNG).` };
  const fileName = String(file.name).slice(0, 180);
  const key = `${prefix}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${sanitizeFileName(fileName)}`;
  await s3.file(key).write(await file.arrayBuffer(), { type: file.type || "application/octet-stream" });
  return { key, fileName, type: file.type || null, size: file.size };
}
function addMonthsDate(dateStr: string, months: number) {
  const d = new Date(dateStr + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
async function logCompliance(auth: any, userId: number | null, typeId: number | null, recordId: number | null, action: string, details: string, crewId: number | null = null) {
  await sql`INSERT INTO compliance_events (user_id, crew_id, type_id, record_id, action, actor_id, details) VALUES (${userId}, ${crewId}, ${typeId}, ${recordId}, ${action}, ${auth?.sub ?? null}, ${details})`;
}
// A person in the Compliance Centre is a Dynamo account ("u12") or a crew
// member from the crew list ("c5"). A bare number means an account.
function compliancePersonKey(r: any): string { return r.crew_id ? `c${r.crew_id}` : `u${r.user_id}`; }
async function findCompliancePerson(key: string) {
  const m = String(key).match(/^(u|c)?(\d+)$/);
  if (!m) return null;
  const id = Number(m[2]);
  if (m[1] === "c") {
    const [c] = await sql`SELECT id, name, grade FROM crew_members WHERE id = ${id} AND removed_at IS NULL AND anonymised_at IS NULL`;
    return c ? { key: `c${c.id}`, kind: "CREW", userId: null as number | null, crewId: c.id as number | null, name: c.name, role: null, grade: c.grade } : null;
  }
  const [u] = await sql`SELECT id, name, role FROM users WHERE id = ${id} AND removed_at IS NULL AND anonymised_at IS NULL`;
  return u ? { key: `u${u.id}`, kind: "STAFF", userId: u.id as number | null, crewId: null as number | null, name: u.name, role: u.role, grade: null } : null;
}
// Delete a crew member's compliance records (and files) and exemptions, used
// when their crew-list entry is anonymised.
async function deleteCrewCompliance(crewIds: number[]): Promise<number> {
  if (!crewIds.length) return 0;
  const recs = (await sql`SELECT id, file_key FROM compliance_records WHERE crew_id IN ${sql(crewIds)}`) as any[];
  for (const r of recs) if (r.file_key) await storageDelete(r.file_key).catch(() => {});
  await sql`DELETE FROM compliance_records WHERE crew_id IN ${sql(crewIds)}`;
  await sql`DELETE FROM compliance_exemptions WHERE crew_id IN ${sql(crewIds)}`;
  return recs.length;
}
async function complianceTypes(includeInactive = false) {
  return (await sql`SELECT * FROM compliance_types WHERE ${includeInactive} OR active ORDER BY sort, lower(name)`) as any[];
}
function serializeComplianceType(t: any) {
  return { id: t.id, code: t.code, name: t.name, kind: t.kind, validityMonths: t.validity_months, needsExpiry: t.needs_expiry, restricted: t.restricted, required: t.required, active: t.active, sort: t.sort };
}
function complianceStatus(type: any, rec: any, exempt: boolean): string {
  if (exempt) return "NA";
  if (!rec) return type.required ? "MISSING" : "NONE";
  if (type.needs_expiry && rec.expiry_date) {
    const st = dueStatus(rec.expiry_date);
    if (st === "OVERDUE") return "EXPIRED";
    if (st === "DUE_SOON") return "DUE_SOON";
  }
  return "OK";
}
// Latest record per person and type.
async function complianceGrid() {
  const types = await complianceTypes();
  const staff = (await sql`SELECT id, name, role FROM users WHERE active AND removed_at IS NULL AND anonymised_at IS NULL`) as any[];
  const crew = (await sql`SELECT id, name, grade FROM crew_members WHERE active AND removed_at IS NULL AND anonymised_at IS NULL`) as any[];
  const people = [
    ...staff.map((u) => ({ id: `u${u.id}`, kind: "STAFF", name: u.name, role: u.role, grade: null })),
    ...crew.map((c) => ({ id: `c${c.id}`, kind: "CREW", name: c.name, role: null, grade: c.grade })),
  ].sort((a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()));
  const recs = (await sql`
    SELECT DISTINCT ON (user_id, crew_id, type_id) * FROM compliance_records
    ORDER BY user_id, crew_id, type_id, COALESCE(issued_date, recorded_at::date) DESC, id DESC
  `) as any[];
  const ex = (await sql`SELECT user_id, crew_id, type_id FROM compliance_exemptions`) as any[];
  const exSet = new Set(ex.map((e) => `${compliancePersonKey(e)}:${e.type_id}`));
  const recMap = new Map(recs.map((r) => [`${compliancePersonKey(r)}:${r.type_id}`, r]));
  const cells: Record<string, Record<string, any>> = {};
  const counts = { expired: 0, dueSoon: 0, missing: 0 };
  const attention: any[] = [];
  for (const p of people) {
    cells[p.id] = {};
    for (const t of types) {
      const r = recMap.get(`${p.id}:${t.id}`);
      const st = complianceStatus(t, r, exSet.has(`${p.id}:${t.id}`));
      cells[p.id][t.id] = { status: st, expiryDate: toDateStr(r?.expiry_date), recordId: r?.id ?? null };
      if (st === "EXPIRED") counts.expired++;
      if (st === "DUE_SOON") counts.dueSoon++;
      if (st === "MISSING") counts.missing++;
      if (st === "EXPIRED" || st === "DUE_SOON") attention.push({ personId: p.id, name: p.name, type: t.name, status: st, expiryDate: toDateStr(r?.expiry_date) });
    }
  }
  attention.sort((a, b) => String(a.expiryDate).localeCompare(String(b.expiryDate)));
  return { types, people, cells, counts, attention };
}
async function complianceSummary() {
  const g = await complianceGrid();
  return { people: g.people.length, ...g.counts, attention: g.attention.slice(0, 50) };
}
function serializeComplianceRecord(r: any, type: any, canSeeRestricted: boolean) {
  const hide = type?.restricted && !canSeeRestricted;
  return {
    id: r.id, typeId: r.type_id, issuedDate: toDateStr(r.issued_date), expiryDate: toDateStr(r.expiry_date),
    reference: hide ? null : r.reference, notes: hide ? null : r.notes,
    hasFile: !!r.file_key, fileName: hide ? null : r.file_name, restrictedHidden: !!hide,
    source: r.source, recordedByName: r.recorded_by_name || null, recordedAt: r.recorded_at,
    verifiedByName: r.verified_by_name || null, verifiedAt: r.verified_at,
  };
}

async function handleComplianceRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/compliance")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
  const hr = !!auth.hrAccess;

  if (path === "/api/compliance/matrix" && method === "GET") {
    const g = await complianceGrid();
    return json({ types: g.types.map(serializeComplianceType), people: g.people, cells: g.cells, counts: g.counts, attention: g.attention, youHaveHrAccess: hr });
  }
  if (path === "/api/compliance/summary" && method === "GET") return json(await complianceSummary());

  if (path === "/api/compliance/types" && method === "GET") return json((await complianceTypes(true)).map(serializeComplianceType));
  if (path === "/api/compliance/types" && method === "POST") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change the list of documents and training." }, 403);
    const b = await req.json().catch(() => ({}));
    const name = cleanText(b.name, 120);
    if (!name) return json({ error: "Enter a name." }, 400);
    const validity = b.validityMonths === "" || b.validityMonths == null ? null : Math.round(Number(b.validityMonths));
    if (validity !== null && (!Number.isFinite(validity) || validity < 1 || validity > 120)) return json({ error: "Valid for must be 1–120 months, or blank." }, 400);
    const [dup] = await sql`SELECT id FROM compliance_types WHERE lower(name) = lower(${name})`;
    if (dup) return json({ error: "That's already on the list." }, 400);
    const [t] = await sql`
      INSERT INTO compliance_types (name, kind, validity_months, needs_expiry, required, sort)
      VALUES (${name}, ${b.kind === "DOCUMENT" ? "DOCUMENT" : "TRAINING"}, ${validity}, ${b.needsExpiry !== false}, ${b.required !== false}, ${b.kind === "DOCUMENT" ? 60 : 200}) RETURNING *
    `;
    await logCompliance(auth, null, t.id, null, "TYPE_ADDED", `${name} added to the compliance list by ${auth.name}`);
    return json(serializeComplianceType(t), 201);
  }
  const tm = path.match(/^\/api\/compliance\/types\/(\d+)$/);
  if (tm && method === "PUT") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change the list of documents and training." }, 403);
    const [t] = await sql`SELECT * FROM compliance_types WHERE id = ${Number(tm[1])}`;
    if (!t) return json({ error: "Not found" }, 404);
    const b = await req.json().catch(() => ({}));
    const name = cleanText(b.name, 120) || t.name;
    const validity = b.validityMonths === undefined ? t.validity_months : (b.validityMonths === "" || b.validityMonths == null ? null : Math.round(Number(b.validityMonths)));
    if (validity !== null && (!Number.isFinite(validity) || validity < 1 || validity > 120)) return json({ error: "Valid for must be 1–120 months, or blank." }, 400);
    const [u] = await sql`
      UPDATE compliance_types SET name = ${name}, validity_months = ${validity},
        needs_expiry = ${b.needsExpiry === undefined ? t.needs_expiry : !!b.needsExpiry},
        required = ${b.required === undefined ? t.required : !!b.required}, active = ${b.active === undefined ? t.active : !!b.active}
      WHERE id = ${t.id} RETURNING *
    `;
    await logCompliance(auth, null, t.id, null, "TYPE_EDITED", `${name} edited by ${auth.name}`);
    return json(serializeComplianceType(u));
  }

  const pm = path.match(/^\/api\/compliance\/people\/((?:u|c)?\d+)(\/(records|exemptions))?$/);
  if (pm) {
    const person = await findCompliancePerson(pm[1]);
    if (!person) return json({ error: "Person not found" }, 404);
    const uid = person.userId, cid = person.crewId;
    const ownerSql = cid ? sql`crew_id = ${cid}` : sql`user_id = ${uid}`;
    const types = await complianceTypes(true);
    const typeById = new Map(types.map((t) => [t.id, t]));
    if (!pm[3] && method === "GET") {
      const recs = (await sql`
        SELECT r.*, a.name AS recorded_by_name, v.name AS verified_by_name FROM compliance_records r
        LEFT JOIN users a ON a.id = r.recorded_by LEFT JOIN users v ON v.id = r.verified_by
        WHERE ${cid ? sql`r.crew_id = ${cid}` : sql`r.user_id = ${uid}`} ORDER BY COALESCE(r.issued_date, r.recorded_at::date) DESC, r.id DESC
      `) as any[];
      const ex = (await sql`SELECT e.*, u.name AS set_by_name FROM compliance_exemptions e LEFT JOIN users u ON u.id = e.set_by WHERE ${cid ? sql`e.crew_id = ${cid}` : sql`e.user_id = ${uid}`}`) as any[];
      const events = (await sql`SELECT e.*, u.name AS actor_name FROM compliance_events e LEFT JOIN users u ON u.id = e.actor_id WHERE ${cid ? sql`e.crew_id = ${cid}` : sql`e.user_id = ${uid} AND e.crew_id IS NULL`} ORDER BY e.at DESC LIMIT 300`) as any[];
      const items = types.filter((t) => t.active).map((t) => {
        const mine = recs.filter((r) => r.type_id === t.id);
        const exm = ex.find((e) => e.type_id === t.id);
        return {
          type: serializeComplianceType(t), status: complianceStatus(t, mine[0], !!exm),
          exemption: exm ? { reason: exm.reason, setByName: exm.set_by_name, setAt: exm.set_at } : null,
          records: mine.map((r) => serializeComplianceRecord(r, t, hr)),
        };
      });
      return json({ person: { id: person.key, kind: person.kind, userId: uid, name: person.name, role: person.role, grade: person.grade }, items, youHaveHrAccess: hr,
        history: events.map((e) => ({ at: e.at, actorName: e.actor_name, details: (typeById.get(e.type_id)?.restricted && !hr) ? String(e.details || "").replace(/ref(erence)? [^;,.]+/gi, "") : e.details })) });
    }
    if (pm[3] === "records" && method === "POST") {
      const form = await req.formData().catch(() => null);
      if (!form) return json({ error: "Send the record as a form." }, 400);
      const t = typeById.get(Number(form.get("typeId")));
      if (!t || !t.active) return json({ error: "Choose what you're recording." }, 400);
      if (t.restricted && !hr) return json({ error: HR_NOT_AUTHORISED }, 403);
      const issued = cleanDate(form.get("issuedDate"));
      let expiry = cleanDate(form.get("expiryDate"));
      if (!expiry && issued && t.validity_months) expiry = addMonthsDate(issued, t.validity_months);
      if (t.needs_expiry && !expiry) return json({ error: "Enter the expiry date (or the date completed, so Dynamo can work it out)." }, 400);
      if (issued && issued > new Date().toISOString().slice(0, 10)) return json({ error: "The issue / completion date can't be in the future." }, 400);
      const f = await storeUpload(form, "file", "compliance");
      if (f && "error" in f) return json({ error: f.error }, 400);
      const [r] = await sql`
        INSERT INTO compliance_records (user_id, crew_id, type_id, reference, issued_date, expiry_date, notes, file_key, file_name, content_type, file_size, recorded_by)
        VALUES (${uid}, ${cid}, ${t.id}, ${cleanText(form.get("reference"), 80)}, ${issued}, ${expiry}, ${cleanText(form.get("notes"), 1000)},
          ${f?.key ?? null}, ${f?.fileName ?? null}, ${f?.type ?? null}, ${f?.size ?? null}, ${auth.sub}) RETURNING id
      `;
      await logCompliance(auth, uid, t.id, r.id, "RECORDED", `${t.name} recorded for ${person.name} by ${auth.name}${expiry ? `; expires ${expiry.split("-").reverse().join("/")}` : ""}`, cid);
      return json({ ok: true, id: r.id }, 201);
    }
    if (pm[3] === "exemptions" && (method === "POST" || method === "DELETE")) {
      const b = await req.json().catch(() => ({}));
      const t = typeById.get(Number(b.typeId));
      if (!t) return json({ error: "Not found" }, 404);
      if (method === "POST") {
        const reason = cleanText(b.reason, 300);
        if (!reason) return json({ error: "Say why this doesn't apply (for example: doesn't drive for work)." }, 400);
        await sql.begin(async (tx: any) => {
          await tx`DELETE FROM compliance_exemptions WHERE ${cid ? tx`crew_id = ${cid}` : tx`user_id = ${uid}`} AND type_id = ${t.id}`;
          await tx`INSERT INTO compliance_exemptions (user_id, crew_id, type_id, reason, set_by) VALUES (${uid}, ${cid}, ${t.id}, ${reason}, ${auth.sub})`;
        });
        await logCompliance(auth, uid, t.id, null, "NOT_APPLICABLE", `${t.name} marked not applicable for ${person.name} by ${auth.name}: ${reason}`, cid);
      } else {
        await sql`DELETE FROM compliance_exemptions WHERE ${ownerSql} AND type_id = ${t.id}`;
        await logCompliance(auth, uid, t.id, null, "APPLICABLE", `${t.name} marked as needed again for ${person.name} by ${auth.name}`, cid);
      }
      return json({ ok: true });
    }
  }

  const rm = path.match(/^\/api\/compliance\/records\/(\d+)(\/(download|verify))?$/);
  if (rm) {
    const [r] = await sql`SELECT r.*, t.name AS type_name, t.restricted, COALESCE(u.name, cm.name) AS person_name FROM compliance_records r JOIN compliance_types t ON t.id = r.type_id
      LEFT JOIN users u ON u.id = r.user_id LEFT JOIN crew_members cm ON cm.id = r.crew_id WHERE r.id = ${Number(rm[1])}`;
    if (!r) return json({ error: "Record not found" }, 404);
    if (rm[3] === "download" && method === "GET") {
      if (r.restricted && !hr) return json({ error: HR_NOT_AUTHORISED }, 403);
      if (!r.file_key) return json({ error: "No file attached." }, 404);
      return json({ url: await storagePresign(r.file_key), fileName: r.file_name });
    }
    if (rm[3] === "verify" && method === "POST") {
      if (r.user_id && r.user_id === auth.sub) return json({ error: "Someone else needs to verify your own records." }, 403);
      if (r.restricted && !hr) return json({ error: HR_NOT_AUTHORISED }, 403);
      await sql`UPDATE compliance_records SET verified_by = ${auth.sub}, verified_at = now() WHERE id = ${r.id}`;
      await logCompliance(auth, r.user_id, r.type_id, r.id, "VERIFIED", `${r.type_name} for ${r.person_name} verified (original seen) by ${auth.name}`, r.crew_id);
      return json({ ok: true });
    }
    if (!rm[3] && method === "DELETE") {
      if (!isAdmin(auth)) return json({ error: "Only an admin can delete a record entered by mistake." }, 403);
      if (r.restricted && !hr) return json({ error: HR_NOT_AUTHORISED }, 403);
      if (r.file_key) await storageDelete(r.file_key).catch(() => {});
      await sql`DELETE FROM compliance_records WHERE id = ${r.id}`;
      await logCompliance(auth, r.user_id, r.type_id, null, "DELETED", `${r.type_name} record for ${r.person_name} deleted (entered by mistake) by ${auth.name}`, r.crew_id);
      return json({ ok: true });
    }
  }
  return json({ error: "Not found" }, 404);
}

// =====================================================================
// Recruitment Centre: vacancies, applicants (stages), CVs (HR access only),
// notes, pre-employment checks, and moving a hire's checks into Compliance
// (only for people with a Dynamo account for now).
// =====================================================================
const CANDIDATE_STAGES = ["APPLIED", "SHORTLISTED", "INTERVIEW", "OFFER", "HIRED", "REJECTED", "WITHDRAWN"];
const CANDIDATE_STAGE_LABEL: Record<string, string> = { APPLIED: "Applied", SHORTLISTED: "Shortlisted", INTERVIEW: "Interview", OFFER: "Offer", HIRED: "Hired", REJECTED: "Unsuccessful", WITHDRAWN: "Withdrawn" };
const CHECK_KINDS: { kind: string; label: string; restricted?: boolean; compliance?: string }[] = [
  { kind: "REFERENCE_1", label: "First reference" },
  { kind: "REFERENCE_2", label: "Second reference" },
  { kind: "RIGHT_TO_WORK", label: "Right to work", compliance: "RTW" },
  { kind: "ID", label: "Photo ID", compliance: "ID" },
  { kind: "DBS", label: "DBS check (enhanced)", restricted: true, compliance: "DBS" },
  { kind: "DRIVING_LICENCE", label: "Driving licence", compliance: "LICENCE" },
  { kind: "REGISTRATION", label: "Professional registration", compliance: "REGISTRATION" },
  { kind: "QUALIFICATIONS", label: "Qualifications / certificates" },
];
const CHECK_STATUS = ["TO_DO", "REQUESTED", "DONE", "CONCERN", "NA"];
// Delete an applicant completely (record, checks, history and files).
async function deleteCandidate(id: number) {
  const [c] = await sql`SELECT cv_key FROM candidates WHERE id = ${id}`;
  const files = (await sql`SELECT file_key FROM candidate_checks WHERE candidate_id = ${id} AND file_key IS NOT NULL`) as any[];
  for (const k of [c?.cv_key, ...files.map((f) => f.file_key)].filter(Boolean)) await storageDelete(k);
  await sql`DELETE FROM candidates WHERE id = ${id}`;
}
async function logCandidate(candidateId: number, auth: any, action: string, details: string) {
  await sql`INSERT INTO candidate_events (candidate_id, action, actor_id, details) VALUES (${candidateId}, ${action}, ${auth?.sub ?? null}, ${details})`;
}
function serializeVacancy(v: any) {
  return { id: v.id, title: v.title, location: v.location, employmentType: v.employment_type, salary: v.salary, description: v.description,
    closingDate: toDateStr(v.closing_date), status: v.status, public: v.public, createdAt: v.created_at, updatedAt: v.updated_at,
    applicants: v.applicants ?? undefined, activeApplicants: v.active_applicants ?? undefined };
}
function serializeCandidate(c: any, hr: boolean) {
  return { id: c.id, vacancyId: c.vacancy_id, vacancyTitle: c.vacancy_title || null, fullName: c.full_name, email: c.email, phone: c.phone, town: c.town,
    rightToWork: c.right_to_work, drivingLicence: c.driving_licence, registration: c.registration, experience: c.experience,
    source: c.source, stage: c.stage, stageLabel: CANDIDATE_STAGE_LABEL[c.stage] || c.stage, interviewAt: c.interview_at,
    hasCv: !!c.cv_key, cvName: hr ? c.cv_name : null, consentAt: c.consent_at, linkedUserId: c.linked_user_id, linkedUserName: c.linked_user_name || null,
    createdAt: c.created_at, updatedAt: c.updated_at, decidedAt: c.decided_at,
    checksDone: c.checks_done ?? undefined, checksTotal: CHECK_KINDS.length };
}
async function candidateChecks(candidateId: number, hr: boolean) {
  const rows = (await sql`SELECT k.*, u.name AS updated_by_name FROM candidate_checks k LEFT JOIN users u ON u.id = k.updated_by WHERE candidate_id = ${candidateId}`) as any[];
  return CHECK_KINDS.map((k) => {
    const r = rows.find((x) => x.kind === k.kind);
    const hide = k.restricted && !hr;
    return { kind: k.kind, label: k.label, restricted: !!k.restricted, status: r?.status || "TO_DO", checkDate: toDateStr(r?.check_date), expiryDate: toDateStr(r?.expiry_date),
      reference: hide ? null : r?.reference ?? null, notes: hide ? null : r?.notes ?? null, hasFile: !!r?.file_key, fileName: hide ? null : r?.file_name ?? null,
      restrictedHidden: !!hide, updatedByName: r?.updated_by_name || null, updatedAt: r?.updated_at || null };
  });
}
async function recruitmentSummary() {
  const [r] = await sql`
    SELECT (SELECT COUNT(*) FROM vacancies WHERE status = 'OPEN')::int AS open_vacancies,
      (SELECT COUNT(*) FROM candidates WHERE stage = 'APPLIED')::int AS new_applicants,
      (SELECT COUNT(*) FROM candidates WHERE stage IN ('SHORTLISTED','INTERVIEW','OFFER'))::int AS in_progress,
      (SELECT COUNT(*) FROM candidates WHERE stage = 'INTERVIEW' AND interview_at >= now() AND interview_at < now() + interval '7 days')::int AS interviews_this_week
  `;
  return { openVacancies: r.open_vacancies, newApplicants: r.new_applicants, inProgress: r.in_progress, interviewsThisWeek: r.interviews_this_week };
}

// ---------------------------------------------------------------------------
// Rota (2 Dec 2026): crew list (no sign-in), frontline rota (shifts with 2
// crew places on a call sign), events rota (events with any number of
// vehicles / teams, each with its own times and crew places).
// People on the rota are either crew members (crew_members) or Dynamo users
// (managers/admins). A person can't be in two overlapping places.
// ---------------------------------------------------------------------------
const ROTA_GRADES = ["PARA", "NQP1", "NQP2", "TECH", "ECA", "OTHER"]; // AAP and FAR removed 5 Dec 2026
const ROTA_SHIFT_TYPES = ["CORE", "SHORT", "AD_HOC"]; // Core, Short and Ad-hoc only (5 Dec 2026)
const ROTA_STATUSES = ["DRAFT", "CONFIRMED", "COMPLETED", "CANCELLED"];
const CREW_ROTAS = ["FRONTLINE", "EVENTS", "BOTH"];

function cleanGrade(v: any): string | null {
  const g = String(v ?? "").trim().toUpperCase();
  return ROTA_GRADES.includes(g) ? g : null;
}
// A list of grades for one crew place, stored as "PARA,NQP1" (or null for any grade).
function cleanGradeList(v: any): string | null {
  const list = Array.isArray(v) ? v : String(v ?? "").split(",");
  const out = ROTA_GRADES.filter((g) => list.map((x: any) => String(x ?? "").trim().toUpperCase()).includes(g));
  return out.length ? out.join(",") : null;
}
// Locked-vehicle override (5 Dec 2026).
const VEHICLE_OVERRIDE_REASONS: Record<string, string> = {
  VEHICLE_SWAP: "Vehicle swap / breakdown", BACK_TO_BACK: "Back-to-back shifts", ROTA_CORRECTION: "Rota correction", OTHER: "Other",
};
function cleanVehicleOverride(v: any): { reason: string; comment: string } | null {
  if (!v || typeof v !== "object") return null;
  const reason = String(v.reason || "");
  const comment = String(v.comment ?? "").trim().slice(0, 500);
  if (!VEHICLE_OVERRIDE_REASONS[reason] || comment.length < 3) return null;
  return { reason, comment };
}
// Is this vehicle already on another (not cancelled) frontline shift or event that overlaps these times?
async function rotaVehicleClash(vehicleId: number | null, start: Date, end: Date, ex: { excludeShiftId?: number | null; excludeResourceId?: number | null } = {}) {
  if (!vehicleId) return null;
  // Off road / in maintenance in Fleet Management, or out of service at these times (5 Dec 2026).
  const [v] = await sql`SELECT status FROM vehicles WHERE id = ${vehicleId}`;
  if (v && (v.status === "OFF_ROAD" || v.status === "MAINTENANCE")) {
    return { ref: null, kind: v.status, label: v.status === "OFF_ROAD" ? "off road in Fleet Management" : "in maintenance in Fleet Management", startAt: null, endAt: null };
  }
  const [o] = await sql`
    SELECT reason, started_at, ended_at FROM vehicle_oos
    WHERE vehicle_id = ${vehicleId} AND started_at < ${end} AND COALESCE(ended_at, 'infinity'::timestamptz) > ${start}
    ORDER BY started_at LIMIT 1
  `;
  if (o) return { ref: null, kind: "OOS", label: `out of service (${o.reason})${o.ended_at ? "" : ", not back in service yet"}`, startAt: o.started_at, endAt: o.ended_at };
  const [s] = await sql`
    SELECT ref, start_at, end_at FROM rota_shifts
    WHERE vehicle_id = ${vehicleId} AND status <> 'CANCELLED' AND start_at < ${end} AND end_at > ${start}
      AND id <> ${ex.excludeShiftId ?? -1} ORDER BY start_at LIMIT 1
  `;
  if (s) return { ref: s.ref as string, label: s.ref as string, startAt: s.start_at, endAt: s.end_at };
  const [r] = await sql`
    SELECT e.ref, e.name, r.start_at, r.end_at FROM rota_event_resources r JOIN rota_events e ON e.id = r.event_id
    WHERE r.vehicle_id = ${vehicleId} AND e.status <> 'CANCELLED' AND r.start_at < ${end} AND r.end_at > ${start}
      AND r.id <> ${ex.excludeResourceId ?? -1} ORDER BY r.start_at LIMIT 1
  `;
  if (r) return { ref: r.ref as string, label: `${r.ref} ${r.name}`, startAt: r.start_at, endAt: r.end_at };
  // Same day rule (Darren, 17 Dec 2026): a vehicle on an event can't also do a Frontline shift that day.
  // "That day" = the day the shift starts and the day the event starts (UK time); a night shift that ends
  // before an event starts the next morning is fine (that case is only caught if the times overlap, above).
  const [d] = await sql`
    SELECT e.ref, e.name, r.start_at, r.end_at FROM rota_event_resources r JOIN rota_events e ON e.id = r.event_id
    WHERE r.vehicle_id = ${vehicleId} AND e.status <> 'CANCELLED' AND r.id <> ${ex.excludeResourceId ?? -1}
      AND (r.start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date
    ORDER BY r.start_at LIMIT 1
  `;
  if (d) return { ref: d.ref as string, label: `${d.ref} ${d.name} (Events Rota, same day)`, startAt: d.start_at, endAt: d.end_at };
  return null;
}
// Events side of the same day rule: the Frontline shift (not cancelled) this vehicle has on the day the event starts.
async function frontlineSameDay(vehicleId: number, start: Date) {
  const [s] = await sql`
    SELECT ref, start_at, end_at FROM rota_shifts
    WHERE vehicle_id = ${vehicleId} AND status <> 'CANCELLED'
      AND (start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date
    ORDER BY start_at LIMIT 1
  `;
  return s || null;
}
function ukTime(d: any) {
  return new Date(d).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
}
function ukDay(d: any) {
  return new Date(d).toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short" });
}
function vehicleLockedReply(clash: any) {
  const why = clash.kind ? `it's ${clash.label}` : `it's already on ${clash.label} (${ukDay(clash.startAt)} ${ukTime(clash.startAt)}–${ukTime(clash.endAt)})`;
  return json({
    error: `That vehicle is locked: ${why}. To use it anyway, choose a reason and add a comment.`,
    vehicleLocked: true, clash: { ref: clash.ref, kind: clash.kind || "SHIFT", label: clash.label, startAt: clash.startAt, endAt: clash.endAt },
  }, 409);
}
function placeGrades(b: any, i: number): string | null {
  return Array.isArray(b.placeGrades) ? cleanGradeList(b.placeGrades[i]) : null;
}
// Person keys used by the screens: "c:<crew id>" or "u:<user id>".
function parsePersonKey(v: any): { crewId: number | null; userId: number | null } {
  const m = String(v ?? "").match(/^([cu]):(\d+)$/);
  if (!m) return { crewId: null, userId: null };
  return m[1] === "c" ? { crewId: Number(m[2]), userId: null } : { crewId: null, userId: Number(m[2]) };
}
function personKey(crewId: any, userId: any): string | null {
  return crewId ? `c:${crewId}` : userId ? `u:${userId}` : null;
}

function serializeCrew(r: any) {
  return {
    id: r.id, name: r.name, grade: r.grade, phone: r.phone, email: r.email, rotas: r.rotas, base: r.base, notes: r.notes,
    active: r.active, removedAt: r.removed_at, createdAt: r.created_at, shiftsThisWeek: r.shifts_this_week ?? 0,
    fourOnFourOff: !!r.four_on_four_off,
  };
}

// Everyone who can be put on the rota (for pickers): active crew + active managers/admins.
// Compliance Centre check for the rotas (5 Dec 2026, Darren): a crew member with any
// required document or training missing, or anything expired, can't be newly added to
// a shift or event place. Items marked Not applicable don't count; "due soon" is allowed.
// No override. Returns crew id -> list like ["DBS check (enhanced) missing", "Basic life support expired"].
// 10 Dec 2026: the check can be put on hold (app_settings.rota_compliance_check, admins).
// When it's off, nobody has gaps, so crew can be booked whatever their record says.
async function rotaComplianceOn(): Promise<boolean> {
  const [st] = await sql`SELECT rota_compliance_check FROM app_settings WHERE id = 1`;
  return st?.rota_compliance_check === true;
}
async function crewComplianceGaps(crewIds: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (!(await rotaComplianceOn())) return out;
  const ids = [...new Set(crewIds.filter((x) => Number.isFinite(x)))];
  if (!ids.length) return out;
  const types = await complianceTypes();
  const recs = (await sql`
    SELECT DISTINCT ON (crew_id, type_id) crew_id, type_id, expiry_date FROM compliance_records
    WHERE crew_id IN ${sql(ids)} ORDER BY crew_id, type_id, COALESCE(issued_date, recorded_at::date) DESC, id DESC
  `) as any[];
  const ex = (await sql`SELECT crew_id, type_id FROM compliance_exemptions WHERE crew_id IN ${sql(ids)}`) as any[];
  const recMap = new Map(recs.map((r) => [`${r.crew_id}:${r.type_id}`, r]));
  const exSet = new Set(ex.map((e) => `${e.crew_id}:${e.type_id}`));
  for (const id of ids) {
    const gaps: string[] = [];
    for (const t of types) {
      const st = complianceStatus(t, recMap.get(`${id}:${t.id}`), exSet.has(`${id}:${t.id}`));
      if (st === "MISSING") gaps.push(`${t.name} missing`);
      else if (st === "EXPIRED") gaps.push(`${t.name} expired`);
    }
    if (gaps.length) out.set(id, gaps);
  }
  return out;
}
function gapSummary(g: string[]): string {
  return g.length > 3 ? `${g.slice(0, 3).join(", ")} and ${g.length - 3} more` : g.join(", ");
}
// Only people newly added are checked (someone already booked in that place stays).
async function checkCrewCompliance(keys: (string | null)[], existing: (string | null)[] = []): Promise<string | null> {
  const before = new Set(existing.filter(Boolean));
  const added = keys.filter((k) => k && k.startsWith("c:") && !before.has(k)) as string[];
  if (!added.length) return null;
  const gaps = await crewComplianceGaps(added.map((k) => Number(k.slice(2))));
  for (const k of added) {
    const g = gaps.get(Number(k.slice(2)));
    if (g) {
      const [c] = await sql`SELECT name FROM crew_members WHERE id = ${Number(k.slice(2))}`;
      return `${c?.name || "This crew member"} can't be added: their Compliance Centre record isn't complete (${gapSummary(g)}). Update the Compliance Centre first.`;
    }
  }
  return null;
}

async function rotaPeople() {
  const crew = await sql`SELECT id, name, grade, rotas FROM crew_members WHERE active = TRUE AND removed_at IS NULL ORDER BY name`;
  const users = await sql`SELECT id, name, grade, role FROM users WHERE active = TRUE AND anonymised_at IS NULL ORDER BY name`;
  const gaps = await crewComplianceGaps((crew as any[]).map((c) => c.id));
  return [
    ...(crew as any[]).map((c) => ({ key: `c:${c.id}`, name: c.name, grade: c.grade, kind: "CREW", rotas: c.rotas, complianceGaps: gaps.get(c.id) || [] })),
    ...(users as any[]).map((u) => ({ key: `u:${u.id}`, name: u.name, grade: u.grade, kind: u.role, rotas: "BOTH" })),
  ];
}

// Every booked place overlapping [start, end) for the given people (or all).
// Cancelled shifts / events don't count.
async function rotaBusy(start: Date, end: Date, opts: { excludeShiftId?: number | null; excludeResourceId?: number | null } = {}) {
  const exShift = opts.excludeShiftId ?? null;
  const exRes = opts.excludeResourceId ?? null;
  const a = await sql`
    SELECT c.crew_id, c.user_id, s.id AS shift_id, s.start_at, s.end_at, COALESCE(s.call_sign, v.call_sign, v.reg) AS label, s.ref
    FROM rota_shift_crew c JOIN rota_shifts s ON s.id = c.shift_id LEFT JOIN vehicles v ON v.id = s.vehicle_id
    WHERE s.status <> 'CANCELLED' AND (c.crew_id IS NOT NULL OR c.user_id IS NOT NULL)
      AND s.start_at < ${end} AND s.end_at > ${start} AND (${exShift}::int IS NULL OR s.id <> ${exShift})
  `;
  const b = await sql`
    SELECT p.crew_id, p.user_id, r.id AS resource_id, r.start_at, r.end_at, e.name AS label, e.ref
    FROM rota_event_places p JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
    WHERE e.status <> 'CANCELLED' AND (p.crew_id IS NOT NULL OR p.user_id IS NOT NULL)
      AND r.start_at < ${end} AND r.end_at > ${start} AND (${exRes}::int IS NULL OR r.id <> ${exRes})
  `;
  const busy = new Map<string, string>();
  const fmt = (d: any) => new Date(d).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
  for (const r of [...(a as any[]), ...(b as any[])]) {
    const k = personKey(r.crew_id, r.user_id)!;
    if (!busy.has(k)) busy.set(k, `${r.label || r.ref} ${fmt(r.start_at)}–${fmt(r.end_at)}`);
  }
  return busy;
}

async function personNames(keys: string[]) {
  const names = new Map<string, string>();
  const crewIds = keys.filter((k) => k.startsWith("c:")).map((k) => Number(k.slice(2)));
  const userIds = keys.filter((k) => k.startsWith("u:")).map((k) => Number(k.slice(2)));
  if (crewIds.length) for (const r of (await sql`SELECT id, name FROM crew_members WHERE id IN ${sql(crewIds)}`) as any[]) names.set(`c:${r.id}`, r.name);
  if (userIds.length) for (const r of (await sql`SELECT id, name FROM users WHERE id IN ${sql(userIds)}`) as any[]) names.set(`u:${r.id}`, r.name);
  return names;
}

// Checks the chosen people exist, aren't chosen twice and aren't booked elsewhere.
// ======================= GOLDEN RULES (rota staff allocation) =======================
// Darren, 10 Dec 2026: golden rules must never be broken. They are checked on the server
// for every way someone can be put on the rota (new shift incl. repeat copies, shift edit,
// Copy last week, event places). No override for anyone, and the Compliance Centre on/off
// switch doesn't affect them. Add any new golden rule to checkGoldenRules below and to
// the guide's Rota section and SEED.md §5a.
//
// Golden rule 1 — maximum hours: nobody may be booked for more than the set number of hours
// in any run of N days in a row (both set by an admin in Settings; Frontline and Events
// hours count together; cancelled shifts/events don't count). Not enforced until set.
// Golden rule 2 — 4 on / 4 off: crew ticked "Works 4 on / 4 off" can't be booked on a
// Core or Short Frontline shift on more than N days in a row (N set by an admin in Settings,
// default 4; day and night shifts both count, by the date the shift starts). Any shift on a
// rest day is overtime and allowed (Darren, 12 Dec 2026): Ad-hoc shifts and Events never
// count towards the run. The maximum hours rule still caps the total.
const GOLDEN_RUN_TYPES = ["CORE", "SHORT"];
async function goldenMaxDaysOn(): Promise<number> {
  const [st] = await sql`SELECT golden_max_days_on FROM app_settings WHERE id = 1`;
  return Math.max(1, Math.min(14, Number(st?.golden_max_days_on) || 4));
}
async function checkDaysOnRule(people: (string | null)[], dates: string[], excludeShiftId: number | null): Promise<string | null> {
  const crewIds = [...new Set((people.filter((k) => k && k.startsWith("c:")) as string[]).map((k) => Number(k.slice(2))))];
  if (!crewIds.length || !dates.length) return null;
  const flagged = (await sql`SELECT id, name FROM crew_members WHERE id IN ${sql(crewIds)} AND four_on_four_off = TRUE`) as any[];
  if (!flagged.length) return null;
  const maxOn = await goldenMaxDaysOn();
  const dayMs = 86400000;
  const toN = (d: string) => Math.floor(new Date(`${d}T12:00:00Z`).getTime() / dayMs);
  const fresh = [...new Set(dates)].map(toN);
  const lo = new Date((Math.min(...fresh) - maxOn - 1) * dayMs).toISOString().slice(0, 10);
  const hi = new Date((Math.max(...fresh) + maxOn + 1) * dayMs).toISOString().slice(0, 10);
  for (const c of flagged) {
    const rows = (await sql`
      SELECT DISTINCT to_char(s.shift_date, 'YYYY-MM-DD') AS d FROM rota_shift_crew x JOIN rota_shifts s ON s.id = x.shift_id
      WHERE x.crew_id = ${c.id} AND s.status <> 'CANCELLED' AND s.shift_type IN ${sql(GOLDEN_RUN_TYPES)}
        AND s.shift_date BETWEEN ${lo}::date AND ${hi}::date AND (${excludeShiftId}::int IS NULL OR s.id <> ${excludeShiftId})
    `) as any[];
    const on = new Set<number>([...rows.map((r) => toN(r.d)), ...fresh]);
    for (const d of fresh) {
      let a = d, b = d;
      while (on.has(a - 1)) a--;
      while (on.has(b + 1)) b++;
      const run = b - a + 1;
      if (run > maxOn) {
        const f = (n: number) => new Date(n * dayMs).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
        return `Golden rule: ${c.name} works 4 on / 4 off and can't be on a Core or Short shift more than ${maxOn} days in a row — this would make ${run} days in a row (${f(a)} to ${f(b)}). To work a rest day, book it as an Ad-hoc (overtime) shift.`;
      }
    }
  }
  return null;
}
async function goldenMaxHours(): Promise<{ hours: number | null; days: number }> {
  const [st] = await sql`SELECT golden_max_hours, golden_max_hours_days FROM app_settings WHERE id = 1`;
  const hours = st?.golden_max_hours == null ? null : Number(st.golden_max_hours);
  return { hours: hours && hours > 0 ? hours : null, days: Math.max(1, Math.min(31, Number(st?.golden_max_hours_days) || 7)) };
}
type Span = { start: number; end: number };
// Most hours worked in any window of windowMs that overlaps one of the new spans.
function peakWindowHours(all: Span[], fresh: Span[], windowMs: number): { hours: number; from: number } {
  let best = { hours: 0, from: 0 };
  const starts = new Set<number>();
  for (const a of all) { starts.add(a.start); starts.add(a.end - windowMs); }
  for (const w0 of starts) {
    const w1 = w0 + windowMs;
    if (!fresh.some((f) => f.start < w1 && f.end > w0)) continue;
    let ms = 0;
    for (const a of all) ms += Math.max(0, Math.min(a.end, w1) - Math.max(a.start, w0));
    const h = ms / 3600000;
    if (h > best.hours + 1e-9) best = { hours: h, from: w0 };
  }
  return best;
}
async function personSpans(key: string, from: Date, to: Date, ex: { excludeShiftId?: number | null; excludeResourceId?: number | null }): Promise<Span[]> {
  const crewId = key.startsWith("c:") ? Number(key.slice(2)) : null;
  const userId = key.startsWith("u:") ? Number(key.slice(2)) : null;
  const exShift = ex.excludeShiftId ?? null, exRes = ex.excludeResourceId ?? null;
  const a = await sql`
    SELECT s.start_at, s.end_at FROM rota_shift_crew c JOIN rota_shifts s ON s.id = c.shift_id
    WHERE s.status <> 'CANCELLED' AND ((${crewId}::int IS NOT NULL AND c.crew_id = ${crewId}) OR (${userId}::int IS NOT NULL AND c.user_id = ${userId}))
      AND s.start_at < ${to} AND s.end_at > ${from} AND (${exShift}::int IS NULL OR s.id <> ${exShift})
  `;
  const b = await sql`
    SELECT r.start_at, r.end_at FROM rota_event_places p JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
    WHERE e.status <> 'CANCELLED' AND ((${crewId}::int IS NOT NULL AND p.crew_id = ${crewId}) OR (${userId}::int IS NOT NULL AND p.user_id = ${userId}))
      AND r.start_at < ${to} AND r.end_at > ${from} AND (${exRes}::int IS NULL OR r.id <> ${exRes})
  `;
  return [...(a as any[]), ...(b as any[])].map((r) => ({ start: new Date(r.start_at).getTime(), end: new Date(r.end_at).getTime() }));
}
const fmtHours = (h: number) => (Math.round(h * 10) / 10).toString().replace(/\.0$/, "");
// people: who to check; spans: the new times they'd work (all repeat copies together).
async function checkGoldenRules(people: (string | null)[], spans: { start: Date; end: Date }[], ex: { excludeShiftId?: number | null; excludeResourceId?: number | null } = {}): Promise<string | null> {
  const keys = [...new Set(people.filter(Boolean) as string[])];
  if (!keys.length || !spans.length) return null;
  const rule = await goldenMaxHours();
  if (rule.hours == null) return null;
  const windowMs = rule.days * 86400000;
  const fresh: Span[] = spans.map((x) => ({ start: x.start.getTime(), end: x.end.getTime() }));
  const from = new Date(Math.min(...fresh.map((f) => f.start)) - windowMs);
  const to = new Date(Math.max(...fresh.map((f) => f.end)) + windowMs);
  const names = await personNames(keys);
  for (const k of keys) {
    const peak = peakWindowHours([...(await personSpans(k, from, to, ex)), ...fresh], fresh, windowMs);
    if (peak.hours > rule.hours + 1e-9) {
      const d0 = new Date(Math.max(peak.from, 0)).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short" });
      return `Golden rule: ${names.get(k) || "This person"} can't be booked — that would be ${fmtHours(peak.hours)} hours in ${rule.days} day${rule.days === 1 ? "" : "s"} (from ${d0}), and the most allowed is ${fmtHours(rule.hours)} hours in any ${rule.days} day${rule.days === 1 ? "" : "s"} in a row.`;
    }
  }
  return null;
}
// ===================================================================================

// Only crew can be allocated on the rotas (5 Dec 2026, Darren). Managers/admins already booked in a place
// can stay there (so old shifts still save), but can't be newly added.
function checkCrewOnly(keys: (string | null)[], existing: (string | null)[] = []): string | null {
  const before = new Set(existing.filter(Boolean));
  for (const k of keys) if (k && k.startsWith("u:") && !before.has(k)) return "Only crew can be put on the rota. Managers and admins can't be allocated to shifts.";
  return null;
}
async function checkRotaPeople(keys: (string | null)[], start: Date, end: Date, exclude: { excludeShiftId?: number | null; excludeResourceId?: number | null }, status: string) {
  const chosen = keys.filter(Boolean) as string[];
  if (new Set(chosen).size !== chosen.length) return "The same person is in two places on this shift.";
  if (!chosen.length) return null;
  const names = await personNames(chosen);
  for (const k of chosen) if (!names.has(k)) return "One of the people chosen no longer exists. Please refresh the page.";
  if (status === "CANCELLED") return null;
  const busy = await rotaBusy(start, end, exclude);
  for (const k of chosen) {
    if (busy.has(k)) return `${names.get(k)} is already working at that time (${busy.get(k)}).`;
  }
  return null;
}

// ---- Same day rule for staff (Darren, 17 Dec 2026) ----
// Someone on a Frontline shift can't also be on an event that starts the same day (UK date), and the other way round.
// A manager can still do it with a reason and comment, which is recorded (rota_same_day_overrides).
// Overlapping times are already refused outright by checkRotaPeople; a night shift only blocks the next
// morning if the event starts before the shift finishes (i.e. they overlap).
const STAFF_SAME_DAY_REASONS: Record<string, string> = {
  SHORT_STAFFED: "Short of staff", CREW_AGREED: "Agreed with the crew member", ROTA_CORRECTION: "Rota correction", OTHER: "Other",
};
function cleanSameDayOverride(v: any): { reason: string; comment: string } | null {
  if (!v || typeof v !== "object") return null;
  const reason = String(v.reason || "");
  const comment = String(v.comment ?? "").trim().slice(0, 500);
  if (!STAFF_SAME_DAY_REASONS[reason] || comment.length < 3) return null;
  return { reason, comment };
}
// side "SHIFT": the person is being put on a Frontline shift -> look for events that day. "EVENT": the other way.
async function staffSameDay(keys: (string | null)[], start: Date, side: "SHIFT" | "EVENT"): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ks = [...new Set(keys.filter(Boolean) as string[])];
  if (!ks.length) return out;
  const crewIds = ks.map((k) => parsePersonKey(k).crewId).filter(Boolean) as number[];
  const userIds = ks.map((k) => parsePersonKey(k).userId).filter(Boolean) as number[];
  const rows = side === "SHIFT"
    ? await sql`
        SELECT p.crew_id, p.user_id, e.ref, e.name AS what, r.start_at, r.end_at FROM rota_event_places p
        JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
        WHERE e.status <> 'CANCELLED' AND (p.crew_id = ANY(${crewIds.concat([-1])}) OR p.user_id = ANY(${userIds.concat([-1])}))
          AND (r.start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date`
    : await sql`
        SELECT c.crew_id, c.user_id, s.ref, 'Frontline shift' AS what, s.start_at, s.end_at FROM rota_shift_crew c
        JOIN rota_shifts s ON s.id = c.shift_id
        WHERE s.status <> 'CANCELLED' AND (c.crew_id = ANY(${crewIds.concat([-1])}) OR c.user_id = ANY(${userIds.concat([-1])}))
          AND (s.start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date`;
  for (const r of rows as any[]) {
    const k = personKey(r.crew_id, r.user_id);
    if (k && !out.has(k)) out.set(k, `${r.ref} ${r.what} (${ukDay(r.start_at)} ${ukTime(r.start_at)}–${ukTime(r.end_at)})`);
  }
  return out;
}
// Checks people for one or more start times. Returns a 409 reply when someone clashes and no valid override was
// given; otherwise the list of overrides to record (empty if nobody clashes).
async function sameDayGate(people: (string | null)[], starts: { start: Date; tag: number }[], side: "SHIFT" | "EVENT", given: any) {
  const hits: { key: string; tag: number; on: string }[] = [];
  for (const st of starts) {
    const m = await staffSameDay(people, st.start, side);
    for (const [key, on] of m) hits.push({ key, tag: st.tag, on });
  }
  if (!hits.length) return { reply: null as Response | null, hits };
  const ov = cleanSameDayOverride(given);
  if (ov) return { reply: null as Response | null, hits, ov };
  const names = await personNames([...new Set(hits.map((h) => h.key))]);
  const list = hits.map((h) => ({ person: names.get(h.key) || "Someone", on: h.on, date: ukDay(starts.find((s) => s.tag === h.tag)!.start) }));
  const first = list[0];
  const other = side === "SHIFT" ? "Events Rota" : "Frontline Rota";
  return {
    reply: json({
      error: `${first.person} is on the ${other} that day (${first.on})${list.length > 1 ? ` and ${list.length - 1} more` : ""}. To book them anyway, choose a reason and add a comment.`,
      staffSameDay: true, conflicts: list,
    }, 409) as Response, hits,
  };
}
async function recordSameDay(hits: { key: string; tag: number; on: string }[], ov: { reason: string; comment: string }, target: (tag: number) => { shiftId?: number | null; resourceId?: number | null }, by: number) {
  for (const h of hits) {
    const p = parsePersonKey(h.key); const t = target(h.tag);
    await sql`
      INSERT INTO rota_same_day_overrides (shift_id, resource_id, crew_id, user_id, other_ref, reason, comment, by_user)
      VALUES (${t.shiftId ?? null}, ${t.resourceId ?? null}, ${p.crewId}, ${p.userId}, ${h.on.slice(0, 200)}, ${ov.reason}, ${ov.comment}, ${by})
    `;
  }
}

function rotaTimes(b: any): { start: Date | null; end: Date | null; error?: string } {
  const start = cleanDateTime(b.startAt);
  let end = cleanDateTime(b.endAt);
  if (!start || !end) return { start: null, end: null, error: "Please enter the start and finish times." };
  if (end.getTime() <= start.getTime()) end = new Date(end.getTime() + 86400000); // finishes next day
  if (end.getTime() - start.getTime() > 24 * 3600000) return { start, end, error: "A shift can't be longer than 24 hours." };
  return { start, end };
}

async function nextRotaRef(prefix: "FL" | "EV") {
  const table = prefix === "FL" ? "rota_shifts" : "rota_events";
  const [r] = await sql.unsafe(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM ${table}`);
  return `${prefix}-${String(r.n).padStart(4, "0")}`;
}

async function loadShifts(where: { from?: string | null; to?: string | null; id?: number | null }) {
  const rows = await sql`
    SELECT s.*, v.reg AS vehicle_reg, v.call_sign AS vehicle_call_sign, v.vehicle_type, v.status AS vehicle_status, ou.name AS vehicle_override_by_name
    FROM rota_shifts s LEFT JOIN vehicles v ON v.id = s.vehicle_id LEFT JOIN users ou ON ou.id = s.vehicle_override_by
    WHERE (${where.id ?? null}::int IS NULL OR s.id = ${where.id ?? null})
      AND (${where.from ?? null}::date IS NULL OR s.shift_date >= ${where.from ?? null}::date)
      AND (${where.to ?? null}::date IS NULL OR s.shift_date <= ${where.to ?? null}::date)
    ORDER BY s.start_at, s.id
  `;
  const ids = (rows as any[]).map((r) => r.id);
  const crew = ids.length ? await sql`
    SELECT c.*, cm.name AS crew_name, cm.grade AS crew_grade, u.name AS user_name, u.grade AS user_grade
    FROM rota_shift_crew c LEFT JOIN crew_members cm ON cm.id = c.crew_id LEFT JOIN users u ON u.id = c.user_id
    WHERE c.shift_id IN ${sql(ids)} ORDER BY c.position
  ` : [];
  const sdRows = ids.length ? await sql`
    SELECT o.shift_id, o.reason, o.comment, o.other_ref, o.at, COALESCE(cm.name, pu.name) AS person, bu.name AS by_name
    FROM rota_same_day_overrides o LEFT JOIN crew_members cm ON cm.id = o.crew_id LEFT JOIN users pu ON pu.id = o.user_id
      LEFT JOIN users bu ON bu.id = o.by_user
    WHERE o.shift_id IN ${sql(ids)} ORDER BY o.at
  ` : [];
  const byShift = new Map<number, any[]>();
  for (const c of crew as any[]) {
    const list = byShift.get(c.shift_id) || [];
    list.push(c);
    byShift.set(c.shift_id, list);
  }
  return (rows as any[]).map((s) => {
    const places = [1, 2].map((pos) => {
      const c = (byShift.get(s.id) || []).find((x) => x.position === pos);
      const key = c ? personKey(c.crew_id, c.user_id) : null;
      const needed = String((pos === 1 ? s.place1_grades : s.place2_grades) || "").split(",").filter(Boolean);
      return { position: pos, person: key, name: c ? (c.crew_name || c.user_name || null) : null, grade: c ? (c.crew_grade || c.user_grade || null) : null, gradesNeeded: needed };
    });
    return {
      id: s.id, ref: s.ref, date: toDateStr(s.shift_date), startAt: s.start_at, endAt: s.end_at,
      vehicleId: s.vehicle_id, vehicleReg: s.vehicle_reg, callSign: s.call_sign || s.vehicle_call_sign || null,
      vehicleType: s.vehicle_type, vehicleStatus: s.vehicle_status || null, type: s.shift_type, status: s.status, area: s.area, notes: s.notes, crew: places,
      vehicleOverride: s.vehicle_override_reason ? {
        reason: s.vehicle_override_reason, reasonLabel: VEHICLE_OVERRIDE_REASONS[s.vehicle_override_reason] || s.vehicle_override_reason,
        comment: s.vehicle_override_comment, by: s.vehicle_override_by_name || null, at: s.vehicle_override_at,
      } : null,
      hours: Math.round(((new Date(s.end_at).getTime() - new Date(s.start_at).getTime()) / 3600000) * 100) / 100,
      sameDayOverrides: (sdRows as any[]).filter((o) => o.shift_id === s.id).map((o) => ({
        person: o.person, reasonLabel: STAFF_SAME_DAY_REASONS[o.reason] || o.reason, comment: o.comment, other: o.other_ref, by: o.by_name, at: o.at,
      })),
    };
  });
}

async function saveShiftCrew(shiftId: number, keys: (string | null)[]) {
  await sql`DELETE FROM rota_shift_crew WHERE shift_id = ${shiftId}`;
  for (const [i, k] of keys.entries()) {
    const p = parsePersonKey(k);
    if (p.crewId || p.userId) {
      await sql`INSERT INTO rota_shift_crew (shift_id, position, crew_id, user_id) VALUES (${shiftId}, ${i + 1}, ${p.crewId}, ${p.userId})`;
    }
  }
}

async function loadEvents(where: { from?: string | null; to?: string | null; id?: number | null }) {
  const evs = await sql`
    SELECT * FROM rota_events
    WHERE (${where.id ?? null}::int IS NULL OR id = ${where.id ?? null})
      AND (${where.from ?? null}::date IS NULL OR event_date >= ${where.from ?? null}::date)
      AND (${where.to ?? null}::date IS NULL OR event_date <= ${where.to ?? null}::date)
    ORDER BY event_date, id
  `;
  const ids = (evs as any[]).map((e) => e.id);
  const res = ids.length ? await sql`
    SELECT r.*, v.reg AS vehicle_reg, v.call_sign AS vehicle_call_sign FROM rota_event_resources r
    LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.event_id IN ${sql(ids)} ORDER BY r.sort, r.id
  ` : [];
  const rids = (res as any[]).map((r) => r.id);
  const places = rids.length ? await sql`
    SELECT p.*, cm.name AS crew_name, cm.grade AS crew_grade, u.name AS user_name, u.grade AS user_grade
    FROM rota_event_places p LEFT JOIN crew_members cm ON cm.id = p.crew_id LEFT JOIN users u ON u.id = p.user_id
    WHERE p.resource_id IN ${sql(rids)} ORDER BY p.position
  ` : [];
  return (evs as any[]).map((e) => {
    const resources = (res as any[]).filter((r) => r.event_id === e.id).map((r) => {
      const pl = (places as any[]).filter((p) => p.resource_id === r.id).map((p) => ({
        position: p.position, gradeNeeded: p.grade_needed, person: personKey(p.crew_id, p.user_id),
        name: p.crew_name || p.user_name || null, grade: p.crew_grade || p.user_grade || null,
      }));
      return {
        id: r.id, label: r.label, vehicleId: r.vehicle_id, vehicleReg: r.vehicle_reg, callSign: r.vehicle_call_sign,
        startAt: r.start_at, endAt: r.end_at, notes: r.notes, places: pl,
        unfilled: pl.filter((p) => !p.person).length,
      };
    });
    return {
      id: e.id, ref: e.ref, name: e.name, venue: e.venue, client: e.client, date: toDateStr(e.event_date),
      status: e.status, notes: e.notes, resources,
      places: resources.reduce((n, r) => n + r.places.length, 0),
      unfilled: resources.reduce((n, r) => n + r.unfilled, 0),
    };
  });
}

async function handleRotaRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/rota") && !path.startsWith("/api/crew")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  // ---- Crew list ----
  if (path === "/api/crew" && method === "GET") {
    const removed = url.searchParams.get("removed") === "1";
    const rows = await sql`
      SELECT cm.*, (
        SELECT COUNT(*) FROM rota_shift_crew c JOIN rota_shifts s ON s.id = c.shift_id
        WHERE c.crew_id = cm.id AND s.status <> 'CANCELLED' AND s.shift_date >= date_trunc('week', now())::date AND s.shift_date < date_trunc('week', now())::date + 7
      ) + (
        SELECT COUNT(*) FROM rota_event_places p JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
        WHERE p.crew_id = cm.id AND e.status <> 'CANCELLED' AND e.event_date >= date_trunc('week', now())::date AND e.event_date < date_trunc('week', now())::date + 7
      ) AS shifts_this_week
      FROM crew_members cm
      WHERE cm.anonymised_at IS NULL AND (${removed} AND cm.removed_at IS NOT NULL OR NOT ${removed} AND cm.removed_at IS NULL)
      ORDER BY cm.name
    `;
    return json((rows as any[]).map((r) => serializeCrew({ ...r, shifts_this_week: Number(r.shifts_this_week) })));
  }
  if (path === "/api/crew" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = cleanText(b.name, 120);
    if (!name) return json({ error: "Enter the crew member's name." }, 400);
    const [r] = await sql`
      INSERT INTO crew_members (name, grade, phone, email, rotas, base, notes, four_on_four_off)
      VALUES (${name}, ${cleanGrade(b.grade)}, ${cleanText(b.phone, 40)}, ${cleanText(b.email, 200)},
        ${CREW_ROTAS.includes(b.rotas) ? b.rotas : "BOTH"}, ${cleanText(b.base, 80)}, ${cleanText(b.notes, 1000)}, ${!!b.fourOnFourOff})
      RETURNING *
    `;
    return json(serializeCrew(r), 201);
  }
  // Import crew from a spreadsheet (.xlsx or .csv). ?preview=1 shows what would happen; nothing is saved.
  // The file itself isn't kept. Names already on the crew list (or repeated in the file) are skipped.
  if (path === "/api/crew/import" && method === "POST") {
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") return json({ error: "Choose the spreadsheet (.xlsx or .csv) to import." }, 400);
    if (file.size > 5 * 1024 * 1024) return json({ error: "That file is too large (5 MB maximum)." }, 400);
    const fname = String(file.name || "");
    if (!/\.(xlsx|csv)$/i.test(fname)) return json({ error: "Please choose an Excel .xlsx or a .csv file." }, 400);
    let plan: any;
    try { plan = await planCrewImport(new Uint8Array(await file.arrayBuffer()), /\.csv$/i.test(fname)); }
    catch (e: any) { return json({ error: e?.message?.startsWith("Couldn't") || e?.message?.includes("too large") ? e.message : "That file couldn't be read. Save it as .xlsx or .csv and try again." }, 400); }
    if (url.searchParams.get("preview") === "1") return json({ preview: true, ...plan });
    if (!plan.toAdd.length) return json({ error: "There's nobody new to add." }, 400);
    await sql.begin(async (tx: any) => {
      for (const c of plan.toAdd) {
        await tx`
          INSERT INTO crew_members (name, grade, phone, email, rotas, base, notes)
          VALUES (${c.name}, ${c.grade}, ${c.phone}, ${c.email}, ${c.rotas}, ${c.base}, ${c.notes})
        `;
      }
    });
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "CREW_IMPORT", section: "rota", recordType: "crew_members",
      details: `${plan.toAdd.length} crew members imported from a spreadsheet; ${plan.skipped.length} rows skipped` });
    return json({ imported: plan.toAdd.length, skipped: plan.skipped.length });
  }
  const crewMatch = path.match(/^\/api\/crew\/(\d+)(\/remove|\/restore)?$/);
  if (crewMatch) {
    const id = Number(crewMatch[1]);
    const [cur] = await sql`SELECT * FROM crew_members WHERE id = ${id} AND anonymised_at IS NULL`;
    if (!cur) return json({ error: "Not found" }, 404);
    if (method === "PUT" && !crewMatch[2]) {
      const b = await req.json().catch(() => ({}));
      const keep = (k: string, max: number, col: string) => (b[k] === undefined ? cur[col] : cleanText(b[k], max));
      const name = b.name === undefined ? cur.name : cleanText(b.name, 120);
      if (!name) return json({ error: "Enter the crew member's name." }, 400);
      const [r] = await sql`
        UPDATE crew_members SET name = ${name}, grade = ${b.grade === undefined ? cur.grade : cleanGrade(b.grade)},
          phone = ${keep("phone", 40, "phone")}, email = ${keep("email", 200, "email")},
          rotas = ${CREW_ROTAS.includes(b.rotas) ? b.rotas : cur.rotas}, base = ${keep("base", 80, "base")},
          notes = ${keep("notes", 1000, "notes")}, active = ${b.active === undefined ? cur.active : !!b.active},
          four_on_four_off = ${b.fourOnFourOff === undefined ? cur.four_on_four_off : !!b.fourOnFourOff}, updated_at = now()
        WHERE id = ${id} RETURNING *
      `;
      return json(serializeCrew(r));
    }
    if (method === "POST" && crewMatch[2] === "/remove") {
      // Future shifts lose this person (their place becomes unfilled); past ones are kept.
      await sql`
        DELETE FROM rota_shift_crew c USING rota_shifts s
        WHERE c.shift_id = s.id AND c.crew_id = ${id} AND s.start_at > now()
      `;
      await sql`
        UPDATE rota_event_places p SET crew_id = NULL FROM rota_event_resources r
        WHERE p.resource_id = r.id AND p.crew_id = ${id} AND r.start_at > now()
      `;
      const [r] = await sql`UPDATE crew_members SET removed_at = now(), active = FALSE, updated_at = now() WHERE id = ${id} RETURNING *`;
      return json(serializeCrew(r));
    }
    if (method === "POST" && crewMatch[2] === "/restore") {
      const [r] = await sql`UPDATE crew_members SET removed_at = NULL, active = TRUE, updated_at = now() WHERE id = ${id} RETURNING *`;
      return json(serializeCrew(r));
    }
  }

  // ---- Rota settings: compliance check on hold or on ----
  if (path === "/api/rota/settings" && method === "GET") {
    return json({ complianceCheck: await rotaComplianceOn() });
  }
  if (path === "/api/rota/settings" && method === "PUT") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change this." }, 403);
    const b = await req.json().catch(() => ({}));
    if (typeof b.complianceCheck !== "boolean") return json({ error: "complianceCheck must be true or false" }, 400);
    const before = await rotaComplianceOn();
    await sql`UPDATE app_settings SET rota_compliance_check = ${b.complianceCheck} WHERE id = 1`;
    if (before !== b.complianceCheck) {
      await logGdpr(auth, "ROTA_COMPLIANCE_CHECK", b.complianceCheck ? "Rota compliance check turned ON" : "Rota compliance check put ON HOLD");
    }
    return json({ complianceCheck: b.complianceCheck });
  }

  // ---- Golden rules (set in Settings by admins) ----
  if (path === "/api/rota/golden-rules" && method === "GET") {
    const g = await goldenMaxHours();
    return json({ maxHours: g.hours, maxHoursDays: g.days, maxDaysOn: await goldenMaxDaysOn() });
  }
  if (path === "/api/rota/golden-rules" && method === "PUT") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change the golden rules." }, 403);
    const b = await req.json().catch(() => ({}));
    const hours = b.maxHours === null || b.maxHours === "" ? null : Number(b.maxHours);
    const days = Math.round(Number(b.maxHoursDays));
    if (hours !== null && (!Number.isFinite(hours) || hours < 1 || hours > 744)) return json({ error: "Maximum hours must be between 1 and 744, or left blank." }, 400);
    if (!Number.isFinite(days) || days < 1 || days > 31) return json({ error: "The number of days must be between 1 and 31." }, 400);
    const daysOn = b.maxDaysOn === undefined ? await goldenMaxDaysOn() : Math.round(Number(b.maxDaysOn));
    if (!Number.isFinite(daysOn) || daysOn < 1 || daysOn > 14) return json({ error: "Days on in a row must be between 1 and 14." }, 400);
    const before = await goldenMaxHours();
    const beforeOn = await goldenMaxDaysOn();
    await sql`UPDATE app_settings SET golden_max_hours = ${hours === null ? null : Math.round(hours * 100) / 100}, golden_max_hours_days = ${days}, golden_max_days_on = ${daysOn} WHERE id = 1`;
    const after = await goldenMaxHours();
    if (before.hours !== after.hours || before.days !== after.days) {
      await logGdpr(auth, "GOLDEN_RULE_CHANGED", `Maximum hours: ${before.hours == null ? "not set" : `${before.hours}h in ${before.days} days`} → ${after.hours == null ? "not set" : `${after.hours}h in ${after.days} days`}`);
    }
    if (beforeOn !== daysOn) await logGdpr(auth, "GOLDEN_RULE_CHANGED", `4 on / 4 off: most Core/Short days in a row ${beforeOn} → ${daysOn}`);
    return json({ maxHours: after.hours, maxHoursDays: after.days, maxDaysOn: daysOn });
  }

  // ---- People and availability for pickers ----
  if (path === "/api/rota/people" && method === "GET") return json(await rotaPeople());
  if (path === "/api/rota/availability" && method === "GET") {
    const start = cleanDateTime(url.searchParams.get("startAt"));
    const end = cleanDateTime(url.searchParams.get("endAt"));
    if (!start || !end) return json({});
    const realEnd = end.getTime() <= start.getTime() ? new Date(end.getTime() + 86400000) : end;
    const busy = await rotaBusy(start, realEnd, {
      excludeShiftId: Number(url.searchParams.get("excludeShift")) || null,
      excludeResourceId: Number(url.searchParams.get("excludeResource")) || null,
    });
    return json(Object.fromEntries(busy));
  }

  // Which vehicles are locked (already on an overlapping shift or event) for these times.
  if (path === "/api/rota/vehicle-availability" && method === "GET") {
    const start = cleanDateTime(url.searchParams.get("startAt"));
    const end = cleanDateTime(url.searchParams.get("endAt"));
    if (!start || !end) return json({});
    const realEnd = end.getTime() <= start.getTime() ? new Date(end.getTime() + 86400000) : end;
    const exShift = Number(url.searchParams.get("excludeShift")) || -1;
    const exRes = Number(url.searchParams.get("excludeResource")) || -1;
    const rows = await sql`
      SELECT vehicle_id, ref AS label, ref, start_at, end_at FROM rota_shifts
      WHERE vehicle_id IS NOT NULL AND status <> 'CANCELLED' AND start_at < ${realEnd} AND end_at > ${start} AND id <> ${exShift}
      UNION ALL
      SELECT r.vehicle_id, e.ref || ' ' || e.name, e.ref, r.start_at, r.end_at FROM rota_event_resources r JOIN rota_events e ON e.id = r.event_id
      WHERE r.vehicle_id IS NOT NULL AND e.status <> 'CANCELLED' AND r.start_at < ${realEnd} AND r.end_at > ${start} AND r.id <> ${exRes}
    `;
    const out: Record<string, any> = {};
    // Off road / in maintenance / out of service come first: they apply whatever else is booked.
    const off = await sql`SELECT id, status FROM vehicles WHERE status IN ('OFF_ROAD', 'MAINTENANCE')`;
    for (const v of off as any[]) out[v.id] = { kind: v.status, label: v.status === "OFF_ROAD" ? "off road in Fleet Management" : "in maintenance in Fleet Management" };
    const oos = await sql`
      SELECT vehicle_id, reason, started_at, ended_at FROM vehicle_oos
      WHERE started_at < ${realEnd} AND COALESCE(ended_at, 'infinity'::timestamptz) > ${start}
    `;
    for (const o of oos as any[]) if (!out[o.vehicle_id]) out[o.vehicle_id] = { kind: "OOS", label: `out of service (${o.reason})${o.ended_at ? "" : ", not back in service yet"}`, startAt: o.started_at, endAt: o.ended_at };
    for (const r of rows as any[]) if (!out[r.vehicle_id]) out[r.vehicle_id] = { kind: "SHIFT", ref: r.ref, label: r.label, startAt: r.start_at, endAt: r.end_at };
    // Same day rule (17 Dec 2026): for an event, vehicles on a Frontline shift that day; for a shift, vehicles on an event that day.
    const forEvent = url.searchParams.get("for") === "event";
    const same = forEvent
      ? await sql`SELECT vehicle_id, ref, ref AS label, start_at, end_at FROM rota_shifts
          WHERE vehicle_id IS NOT NULL AND status <> 'CANCELLED'
            AND (start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date`
      : await sql`SELECT r.vehicle_id, e.ref, e.ref || ' ' || e.name AS label, r.start_at, r.end_at FROM rota_event_resources r JOIN rota_events e ON e.id = r.event_id
          WHERE r.vehicle_id IS NOT NULL AND e.status <> 'CANCELLED' AND r.id <> ${exRes}
            AND (r.start_at AT TIME ZONE 'Europe/London')::date = (${start}::timestamptz AT TIME ZONE 'Europe/London')::date`;
    for (const r of same as any[]) if (!out[r.vehicle_id]) out[r.vehicle_id] = { kind: "SAME_DAY", ref: r.ref, label: `${r.label} (${forEvent ? "Frontline" : "Events"} Rota, same day)`, startAt: r.start_at, endAt: r.end_at };
    return json(out);
  }

  // ---- Frontline shifts ----
  if (path === "/api/rota/shifts" && method === "GET") {
    return json(await loadShifts({ from: cleanDate(url.searchParams.get("from")), to: cleanDate(url.searchParams.get("to")) }));
  }
  if (path === "/api/rota/summary" && method === "GET") {
    const from = cleanDate(url.searchParams.get("from"));
    const to = cleanDate(url.searchParams.get("to"));
    const shifts = (await loadShifts({ from, to })).filter((s) => s.status !== "CANCELLED");
    const events = (await loadEvents({ from, to })).filter((e) => e.status !== "CANCELLED");
    const unfilledShift = shifts.reduce((n, s) => n + s.crew.filter((c) => !c.person).length, 0);
    const crewHours = shifts.reduce((n, s) => n + s.hours * s.crew.filter((c) => c.person).length, 0);
    return json({
      shifts: shifts.length, draft: shifts.filter((s) => s.status === "DRAFT").length,
      unfilledShiftPlaces: unfilledShift, crewHours: Math.round(crewHours),
      events: events.length, unfilledEventPlaces: events.reduce((n, e) => n + e.unfilled, 0),
    });
  }
  if (path === "/api/rota/shifts" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const t = rotaTimes(b);
    if (t.error) return json({ error: t.error }, 400);
    const date = cleanDate(b.date);
    if (!date) return json({ error: "Please choose the date." }, 400);
    const vehicleId = Number(b.vehicleId) || null;
    if (vehicleId) {
      const [v] = await sql`SELECT id FROM vehicles WHERE id = ${vehicleId}`;
      if (!v) return json({ error: "That vehicle no longer exists." }, 400);
    }
    const type = ROTA_SHIFT_TYPES.includes(b.type) ? b.type : "CORE";
    const status = ROTA_STATUSES.includes(b.status) ? b.status : "CONFIRMED";
    const crew: (string | null)[] = Array.isArray(b.crew) ? [b.crew[0] || null, b.crew[1] || null] : [null, null];
    // Repeat: "NONE", "DAILY", "WEEKDAYS", "WEEKLY" or "FOUR_ON_FOUR_OFF" (12 Dec 2026: 4 days on from the chosen
    // date, 4 days off, and so on), for a number of weeks (max 26).
    const repeat = ["DAILY", "WEEKDAYS", "WEEKLY", "FOUR_ON_FOUR_OFF"].includes(b.repeat) ? b.repeat : "NONE";
    const weeks = Math.min(26, Math.max(1, Number(b.repeatWeeks) || 1)); // up to 6 months (5 Dec 2026)
    const offsets: number[] = [0];
    if (repeat !== "NONE") {
      const base = new Date(`${date}T12:00:00Z`);
      for (let d = 1; d < weeks * 7; d++) {
        const day = new Date(base.getTime() + d * 86400000).getUTCDay();
        if (repeat === "DAILY" || (repeat === "WEEKDAYS" && day >= 1 && day <= 5) || (repeat === "WEEKLY" && d % 7 === 0)
          || (repeat === "FOUR_ON_FOUR_OFF" && d % 8 < 4)) offsets.push(d);
      }
    }
    // Check every copy for clashes first, so nothing is half-saved.
    for (const d of offsets) {
      const s = new Date(t.start!.getTime() + d * 86400000), e = new Date(t.end!.getTime() + d * 86400000);
      const err = checkCrewOnly(crew) || (d === 0 ? await checkCrewCompliance(crew) : null) || await checkRotaPeople(crew, s, e, {}, status);
      if (err) return json({ error: offsets.length > 1 ? `${err} (on ${new Date(s).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short" })})` : err }, 400);
    }
    // Golden rules: all copies count together.
    if (status !== "CANCELLED") {
      const gErr = await checkGoldenRules(crew, offsets.map((d) => ({ start: new Date(t.start!.getTime() + d * 86400000), end: new Date(t.end!.getTime() + d * 86400000) })))
        || (GOLDEN_RUN_TYPES.includes(type) ? await checkDaysOnRule(crew, offsets.map((d) => new Date(new Date(`${date}T12:00:00Z`).getTime() + d * 86400000).toISOString().slice(0, 10)), null) : null);
      if (gErr) return json({ error: gErr, goldenRule: true }, 400);
    }
    // Same day rule for staff (17 Dec 2026): anyone on an event that day needs a reason and comment.
    const sd = status === "CANCELLED" ? { reply: null, hits: [] as any[] } as any
      : await sameDayGate(crew, offsets.map((d) => ({ start: new Date(t.start!.getTime() + d * 86400000), tag: d })), "SHIFT", b.sameDayOverride);
    if (sd.reply) return sd.reply;
    // Locked vehicle: needs a reason and comment (applies to every copy when repeating).
    const override = cleanVehicleOverride(b.vehicleOverride);
    const lockedOn = new Set<number>();
    if (vehicleId && status !== "CANCELLED") {
      for (const d of offsets) {
        const s = new Date(t.start!.getTime() + d * 86400000), e = new Date(t.end!.getTime() + d * 86400000);
        const clash = await rotaVehicleClash(vehicleId, s, e);
        if (clash && !override) return vehicleLockedReply(clash);
        if (clash) lockedOn.add(d);
      }
    }
    const created: number[] = [];
    for (const d of offsets) {
      const s = new Date(t.start!.getTime() + d * 86400000), e = new Date(t.end!.getTime() + d * 86400000);
      const day = new Date(new Date(`${date}T12:00:00Z`).getTime() + d * 86400000).toISOString().slice(0, 10);
      const [row] = await sql`
        INSERT INTO rota_shifts (shift_date, start_at, end_at, vehicle_id, call_sign, shift_type, status, area, notes, place1_grades, place2_grades,
          vehicle_override_reason, vehicle_override_comment, vehicle_override_by, vehicle_override_at, created_by, updated_by)
        VALUES (${day}, ${s}, ${e}, ${vehicleId}, ${cleanText(b.callSign, 40)}, ${type}, ${status}, ${cleanText(b.area, 80)}, ${cleanText(b.notes, 1000)}, ${placeGrades(b, 0)}, ${placeGrades(b, 1)},
          ${lockedOn.has(d) ? override!.reason : null}, ${lockedOn.has(d) ? override!.comment : null}, ${lockedOn.has(d) ? auth.sub : null}, ${lockedOn.has(d) ? new Date() : null},
          ${auth.sub}, ${auth.sub})
        RETURNING id
      `;
      await sql`UPDATE rota_shifts SET ref = ${"FL-" + String(row.id).padStart(4, "0")} WHERE id = ${row.id}`;
      await saveShiftCrew(row.id, crew);
      created.push(row.id);
    }
    if (sd.ov) await recordSameDay(sd.hits, sd.ov, (tag) => ({ shiftId: created[offsets.indexOf(tag)] }), auth.sub);
    return json({ created: created.length, shift: (await loadShifts({ id: created[0] }))[0] }, 201);
  }
  // ---- Allocate a crew member to existing shifts on a 4 on / 4 off pattern (Darren, 14 Dec 2026) ----
  // Day 1 = the chosen date; on-days are offsets where d % 8 < 4. On each on-day, the shift on that
  // call sign starting at that time gets the person in an empty place. Days that can't be done are
  // skipped with a reason (no shift, both places filled, already working, compliance, golden rules).
  // preview: true checks everything and saves nothing.
  if (path === "/api/rota/shifts/allocate-pattern" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const key = typeof b.person === "string" && b.person.startsWith("c:") ? b.person : null;
    if (!key || !parsePersonKey(key).crewId) return json({ error: "Choose a crew member." }, 400);
    // Call sign is optional (Darren, 17 Dec): without one, any shift in the chosen area at that time.
    const vehicleId = Number(b.vehicleId) || null;
    const area = typeof b.area === "string" && b.area.trim() ? b.area.trim().slice(0, 60) : null;
    if (!vehicleId && !area) return json({ error: "Choose a call sign or an area." }, 400);
    const startTime = /^\d{2}:\d{2}$/.test(String(b.startTime || "")) ? String(b.startTime) : null;
    if (!startTime) return json({ error: "Choose the shift's start time." }, 400);
    const from = cleanDate(b.from);
    if (!from) return json({ error: "Choose the date of day 1." }, 400);
    const weeks = Math.max(1, Math.min(26, Math.round(Number(b.weeks) || 4)));
    const dayMs = 86400000;
    const base = new Date(`${from}T12:00:00Z`).getTime();
    const onDays: string[] = [];
    for (let d = 0; d < weeks * 7; d++) if (d % 8 < 4) onDays.push(new Date(base + d * dayMs).toISOString().slice(0, 10));
    const [cm] = await sql`SELECT name, grade, active FROM crew_members WHERE id = ${parsePersonKey(key).crewId}`;
    if (!cm || !cm.active) return json({ error: "That crew member isn't on the crew list." }, 400);
    const shifts = await loadShifts({ from, to: onDays[onDays.length - 1] });
    const results: any[] = [];
    const pending: { start: Date; end: Date; date: string; type: string }[] = [];
    const toSave: { id: number; crew: (string | null)[] }[] = [];
    for (const day of onDays) {
      const cands = (shifts as any[])
        .filter((x) => x.date === day && x.status !== "CANCELLED" && ukTime(x.startAt) === startTime
          && (!vehicleId || x.vehicleId === vehicleId)
          && (!area || String(x.area || "").toLowerCase() === area.toLowerCase())
          && !toSave.some((t) => t.id === x.id))
        .sort((a, b2) => String(a.callSign || "~").localeCompare(String(b2.callSign || "~")) || a.id - b2.id);
      const where = vehicleId ? "on this call sign" : `in ${area}`;
      if (!cands.length) { results.push({ date: day, shiftRef: null, shiftId: null, ok: false, reason: `No shift ${where} at this time` }); continue; }
      const onIt = cands.find((x) => x.crew.some((c: any) => c.person === key));
      if (onIt) { results.push({ date: day, shiftRef: onIt.ref, shiftId: onIt.id, callSign: onIt.callSign || null, ok: false, reason: "Already on this shift" }); continue; }
      // Prefer a shift with an empty place needing their grade, otherwise any empty place.
      const emptyFor = (x: any, gradeMatch: boolean) => x.crew.findIndex((c: any) => !c.person && (!gradeMatch || (c.gradesNeeded || []).includes(cm.grade)));
      const s = cands.find((x) => emptyFor(x, true) >= 0) || cands.find((x) => emptyFor(x, false) >= 0);
      if (!s) { results.push({ date: day, shiftRef: cands[0].ref, shiftId: cands[0].id, callSign: cands.length === 1 ? cands[0].callSign || null : null, ok: false, reason: cands.length === 1 ? "Both places already filled" : `All ${cands.length} shifts ${where} at this time are full` }); continue; }
      const label = { date: day, shiftRef: s.ref || null, shiftId: s.id, callSign: s.callSign || null };
      const crew: (string | null)[] = s.crew.map((c: any) => c.person || null);
      let pos = emptyFor(s, true);
      if (pos < 0) pos = emptyFor(s, false);
      const start = new Date(s.startAt), end = new Date(s.endAt);
      const err = await checkCrewCompliance([key], [])
        || await checkRotaPeople([key], start, end, { excludeShiftId: s.id }, s.status)
        || await checkGoldenRules([key], [...pending, { start, end }], { excludeShiftId: s.id })
        || (GOLDEN_RUN_TYPES.includes(s.type) ? await checkDaysOnRule([key], [...pending.filter((p) => GOLDEN_RUN_TYPES.includes(p.type)).map((p) => p.date), day], s.id) : null)
        || ((await staffSameDay([key], start, "SHIFT")).has(key) ? `On the Events Rota that day (${(await staffSameDay([key], start, "SHIFT")).get(key)})` : null);
      if (err) { results.push({ ...label, ok: false, reason: String(err) }); continue; }
      const next = [...crew]; next[pos] = key;
      toSave.push({ id: s.id, crew: next });
      pending.push({ start, end, date: day, type: s.type });
      results.push({ ...label, ok: true, place: pos + 1 });
    }
    if (!b.preview) {
      for (const t of toSave) {
        await saveShiftCrew(t.id, t.crew);
        await sql`UPDATE rota_shifts SET updated_at = now(), updated_by = ${auth.sub} WHERE id = ${t.id}`;
      }
    }
    return json({ preview: !!b.preview, person: cm.name, added: toSave.length, skipped: results.filter((r) => !r.ok).length, days: results });
  }

  if (path === "/api/rota/shifts/copy-week" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const from = cleanDate(b.fromWeek), to = cleanDate(b.toWeek);
    if (!from || !to) return json({ error: "Choose the weeks." }, 400);
    const dayMs = 86400000;
    const shiftDays = Math.round((new Date(`${to}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) / dayMs);
    if (shiftDays === 0) return json({ error: "Those are the same week." }, 400);
    const endFrom = new Date(new Date(`${from}T12:00:00Z`).getTime() + 6 * dayMs).toISOString().slice(0, 10);
    const src = (await loadShifts({ from, to: endFrom })).filter((s) => s.status !== "CANCELLED");
    let copied = 0, cleared = 0, vehiclesCleared = 0, complianceCleared = 0, goldenCleared = 0, sameDayCleared = 0;
    const srcCrewIds = src.flatMap((s) => s.crew.map((c: any) => c.person)).filter((k: any) => k && k.startsWith("c:")).map((k: string) => Number(k.slice(2)));
    const copyGaps = await crewComplianceGaps(srcCrewIds);
    for (const s of src) {
      const start = new Date(new Date(s.startAt).getTime() + shiftDays * dayMs);
      const end = new Date(new Date(s.endAt).getTime() + shiftDays * dayMs);
      const day = new Date(new Date(`${s.date}T12:00:00Z`).getTime() + shiftDays * dayMs).toISOString().slice(0, 10);
      // People already busy in the new week are left out (their place shows unfilled).
      const busy = await rotaBusy(start, end);
      // Managers/admins aren't copied (crew only); people busy in the new week are left out too.
      // Crew whose Compliance Centre record isn't complete aren't copied either.
      const notCompliant = (k: string) => k.startsWith("c:") && copyGaps.has(Number(k.slice(2)));
      complianceCleared += s.crew.filter((c) => c.person && !c.person.startsWith("u:") && notCompliant(c.person)).length;
      const crew0 = s.crew.map((c) => (c.person && !c.person.startsWith("u:") && !busy.has(c.person) && !notCompliant(c.person) ? c.person : null));
      // Golden rules: anyone who'd go over is left off the copy (their place shows unfilled).
      const crew: (string | null)[] = [];
      for (const k of crew0) crew.push(k && ((await checkGoldenRules([k], [{ start, end }])) || (GOLDEN_RUN_TYPES.includes(s.type) && (await checkDaysOnRule([k], [day], null)))) ? (goldenCleared++, null) : k);
      // Same day rule for staff: anyone on an event that day is left off the copy too (place shows unfilled).
      const evDay = await staffSameDay(crew, start, "SHIFT");
      for (let i = 0; i < crew.length; i++) if (crew[i] && evDay.has(crew[i]!)) { crew[i] = null; sameDayCleared++; }
      cleared += s.crew.filter((c, i) => c.person && !crew0[i] && !notCompliant(c.person)).length;
      // A vehicle that is locked in the new week is left off the copy (the manager picks one, or overrides).
      const vClash = s.vehicleId ? await rotaVehicleClash(s.vehicleId, start, end) : null;
      if (vClash) vehiclesCleared++;
      const [row] = await sql`
        INSERT INTO rota_shifts (shift_date, start_at, end_at, vehicle_id, call_sign, shift_type, status, area, notes, place1_grades, place2_grades, created_by, updated_by)
        SELECT ${day}, ${start}, ${end}, ${vClash ? null : s.vehicleId}, call_sign, shift_type, 'DRAFT', area, notes, place1_grades, place2_grades, ${auth.sub}, ${auth.sub}
        FROM rota_shifts WHERE id = ${s.id} RETURNING id
      `;
      await sql`UPDATE rota_shifts SET ref = ${"FL-" + String(row.id).padStart(4, "0")} WHERE id = ${row.id}`;
      await saveShiftCrew(row.id, crew);
      copied++;
    }
    return json({ copied, cleared, vehiclesCleared, complianceCleared, goldenCleared, sameDayCleared });
  }
  const shiftMatch = path.match(/^\/api\/rota\/shifts\/(\d+)$/);
  if (shiftMatch && method === "PUT") {
    const id = Number(shiftMatch[1]);
    const [cur] = await loadShifts({ id });
    if (!cur) return json({ error: "Not found" }, 404);
    const b = await req.json().catch(() => ({}));
    const t = rotaTimes({ startAt: b.startAt ?? cur.startAt, endAt: b.endAt ?? cur.endAt });
    if (t.error) return json({ error: t.error }, 400);
    const status = ROTA_STATUSES.includes(b.status) ? b.status : cur.status;
    const crew: (string | null)[] = Array.isArray(b.crew) ? [b.crew[0] || null, b.crew[1] || null] : cur.crew.map((c: any) => c.person);
    const err = checkCrewOnly(crew, cur.crew.map((c: any) => c.person)) || await checkCrewCompliance(crew, cur.crew.map((c: any) => c.person)) || await checkRotaPeople(crew, t.start!, t.end!, { excludeShiftId: id }, status);
    if (err) return json({ error: err }, 400);
    // Golden rules: newly added people always; everyone on the shift if the times change or it's un-cancelled.
    if (status !== "CANCELLED") {
      const timesChanged = t.start!.getTime() !== new Date(cur.startAt).getTime() || t.end!.getTime() !== new Date(cur.endAt).getTime() || cur.status === "CANCELLED";
      const before = new Set(cur.crew.map((c: any) => c.person).filter(Boolean));
      const who = timesChanged ? crew : crew.filter((k) => k && !before.has(k));
      const newType = ROTA_SHIFT_TYPES.includes(b.type) ? b.type : cur.type;
      const newDate = cleanDate(b.date) || cur.date;
      const runChanged = timesChanged || newDate !== cur.date || (GOLDEN_RUN_TYPES.includes(newType) && !GOLDEN_RUN_TYPES.includes(cur.type));
      const gErr = await checkGoldenRules(who, [{ start: t.start!, end: t.end! }], { excludeShiftId: id })
        || (GOLDEN_RUN_TYPES.includes(newType) ? await checkDaysOnRule(runChanged ? crew : who, [newDate], id) : null);
      if (gErr) return json({ error: gErr, goldenRule: true }, 400);
    }
    // Same day rule for staff: newly added people, or everyone if the date/times change or it's un-cancelled.
    let sd: any = { reply: null, hits: [] };
    if (status !== "CANCELLED") {
      const moved = t.start!.getTime() !== new Date(cur.startAt).getTime() || cur.status === "CANCELLED";
      const before = new Set(cur.crew.map((c: any) => c.person).filter(Boolean));
      sd = await sameDayGate(moved ? crew : crew.filter((k) => k && !before.has(k)), [{ start: t.start!, tag: 0 }], "SHIFT", b.sameDayOverride);
      if (sd.reply) return sd.reply;
    }
    const vehicleId = b.vehicleId === undefined ? cur.vehicleId : Number(b.vehicleId) || null;
    // Locked vehicle check. An override already on this shift for the same vehicle is kept unless a new one is given.
    let ov: { reason: string; comment: string; by: number | null; at: Date | null } | null = null;
    // Only checked when the vehicle, times or a cancelled status change, so editing crew or notes never asks again.
    const vehicleChanged = vehicleId !== cur.vehicleId || t.start!.getTime() !== new Date(cur.startAt).getTime()
      || t.end!.getTime() !== new Date(cur.endAt).getTime() || (cur.status === "CANCELLED" && status !== "CANCELLED");
    const keepOverride = async () => {
      const [o] = await sql`SELECT vehicle_override_reason, vehicle_override_comment, vehicle_override_by, vehicle_override_at FROM rota_shifts WHERE id = ${id}`;
      return o.vehicle_override_reason ? { reason: o.vehicle_override_reason, comment: o.vehicle_override_comment, by: o.vehicle_override_by, at: o.vehicle_override_at } : null;
    };
    if (vehicleId && status !== "CANCELLED" && !vehicleChanged) {
      const given = cleanVehicleOverride(b.vehicleOverride);
      ov = given && cur.vehicleOverride ? { ...given, by: auth.sub, at: new Date() } : await keepOverride();
    } else if (vehicleId && status !== "CANCELLED") {
      const clash = await rotaVehicleClash(vehicleId, t.start!, t.end!, { excludeShiftId: id });
      if (clash) {
        const given = cleanVehicleOverride(b.vehicleOverride);
        if (given) ov = { ...given, by: auth.sub, at: new Date() };
        else if (cur.vehicleOverride && cur.vehicleId === vehicleId) ov = await keepOverride();
        else return vehicleLockedReply(clash);
      }
    }
    await sql`
      UPDATE rota_shifts SET shift_date = ${cleanDate(b.date) || cur.date}, start_at = ${t.start}, end_at = ${t.end},
        vehicle_id = ${vehicleId}, call_sign = ${b.callSign === undefined ? null : cleanText(b.callSign, 40)},
        shift_type = ${ROTA_SHIFT_TYPES.includes(b.type) ? b.type : cur.type}, status = ${status},
        area = ${b.area === undefined ? cur.area : cleanText(b.area, 80)}, notes = ${b.notes === undefined ? cur.notes : cleanText(b.notes, 1000)},
        place1_grades = ${Array.isArray(b.placeGrades) ? placeGrades(b, 0) : (cur.crew[0].gradesNeeded.join(",") || null)},
        place2_grades = ${Array.isArray(b.placeGrades) ? placeGrades(b, 1) : (cur.crew[1].gradesNeeded.join(",") || null)},
        vehicle_override_reason = ${ov?.reason ?? null}, vehicle_override_comment = ${ov?.comment ?? null},
        vehicle_override_by = ${ov?.by ?? null}, vehicle_override_at = ${ov?.at ?? null},
        updated_by = ${auth.sub}, updated_at = now()
      WHERE id = ${id}
    `;
    await saveShiftCrew(id, crew);
    if (sd.ov) await recordSameDay(sd.hits, sd.ov, () => ({ shiftId: id }), auth.sub);
    return json((await loadShifts({ id }))[0]);
  }
  if (shiftMatch && method === "DELETE") {
    const [r] = await sql`DELETE FROM rota_shifts WHERE id = ${Number(shiftMatch[1])} RETURNING id`;
    return r ? json({ ok: true }) : json({ error: "Not found" }, 404);
  }

  // ---- Events ----
  if (path === "/api/rota/events" && method === "GET") {
    return json(await loadEvents({ from: cleanDate(url.searchParams.get("from")), to: cleanDate(url.searchParams.get("to")) }));
  }
  if (path === "/api/rota/events" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = cleanText(b.name, 150);
    const date = cleanDate(b.date);
    if (!name || !date) return json({ error: "Enter the event name and date." }, 400);
    const [e] = await sql`
      INSERT INTO rota_events (name, venue, client, event_date, status, notes, created_by)
      VALUES (${name}, ${cleanText(b.venue, 200)}, ${cleanText(b.client, 150)}, ${date},
        ${ROTA_STATUSES.includes(b.status) ? b.status : "CONFIRMED"}, ${cleanText(b.notes, 2000)}, ${auth.sub})
      RETURNING id
    `;
    await sql`UPDATE rota_events SET ref = ${"EV-" + String(e.id).padStart(4, "0")} WHERE id = ${e.id}`;
    return json((await loadEvents({ id: e.id }))[0], 201);
  }
  const evMatch = path.match(/^\/api\/rota\/events\/(\d+)(\/resources)?$/);
  if (evMatch) {
    const id = Number(evMatch[1]);
    const [cur] = await loadEvents({ id });
    if (!cur) return json({ error: "Not found" }, 404);
    if (!evMatch[2] && method === "PUT") {
      const b = await req.json().catch(() => ({}));
      const name = b.name === undefined ? cur.name : cleanText(b.name, 150);
      if (!name) return json({ error: "Enter the event name." }, 400);
      const status = ROTA_STATUSES.includes(b.status) ? b.status : cur.status;
      // Moving the event to another day moves its vehicles / teams with it.
      const newDate = cleanDate(b.date) || cur.date;
      const dayShift = Math.round((new Date(`${newDate}T12:00:00Z`).getTime() - new Date(`${cur.date}T12:00:00Z`).getTime()) / 86400000);
      if (dayShift && status !== "CANCELLED") {
        for (const r of cur.resources) {
          const s = new Date(new Date(r.startAt).getTime() + dayShift * 86400000), e = new Date(new Date(r.endAt).getTime() + dayShift * 86400000);
          const err = await checkRotaPeople(r.places.map((p: any) => p.person), s, e, { excludeResourceId: r.id }, status);
          if (err) return json({ error: `Can't move the event: ${err}` }, 400);
        }
      }
      if (status !== "CANCELLED" && cur.status === "CANCELLED") {
        for (const r of cur.resources) {
          const err = await checkRotaPeople(r.places.map((p: any) => p.person), new Date(r.startAt), new Date(r.endAt), { excludeResourceId: r.id }, status);
          if (err) return json({ error: `Can't reinstate the event: ${err}` }, 400);
        }
      }
      await sql`
        UPDATE rota_events SET name = ${name}, venue = ${b.venue === undefined ? cur.venue : cleanText(b.venue, 200)},
          client = ${b.client === undefined ? cur.client : cleanText(b.client, 150)}, event_date = ${newDate}, status = ${status},
          notes = ${b.notes === undefined ? cur.notes : cleanText(b.notes, 2000)}, updated_at = now()
        WHERE id = ${id}
      `;
      if (dayShift) {
        await sql`UPDATE rota_event_resources SET start_at = start_at + make_interval(days => ${dayShift}), end_at = end_at + make_interval(days => ${dayShift}) WHERE event_id = ${id}`;
      }
      return json((await loadEvents({ id }))[0]);
    }
    if (!evMatch[2] && method === "DELETE") {
      await sql`DELETE FROM rota_events WHERE id = ${id}`;
      return json({ ok: true });
    }
    if (evMatch[2] && method === "POST") {
      const b = await req.json().catch(() => ({}));
      return await saveResource(null, id, cur, b);
    }
  }
  const resMatch = path.match(/^\/api\/rota\/resources\/(\d+)$/);
  if (resMatch) {
    const rid = Number(resMatch[1]);
    const [r] = await sql`SELECT event_id FROM rota_event_resources WHERE id = ${rid}`;
    if (!r) return json({ error: "Not found" }, 404);
    if (method === "DELETE") {
      await sql`DELETE FROM rota_event_resources WHERE id = ${rid}`;
      return json((await loadEvents({ id: r.event_id }))[0]);
    }
    if (method === "PUT") {
      const [ev] = await loadEvents({ id: r.event_id });
      const b = await req.json().catch(() => ({}));
      return await saveResource(rid, r.event_id, ev, b);
    }
  }

  async function saveResource(rid: number | null, eventId: number, ev: any, b: any): Promise<Response> {
    const vehicleId = Number(b.vehicleId) || null;
    const label = cleanText(b.label, 80);
    if (!vehicleId && !label) return json({ error: "Choose a vehicle or give the team a name (e.g. Foot team 1)." }, 400);
    if (vehicleId) {
      const [v] = await sql`SELECT id FROM vehicles WHERE id = ${vehicleId}`;
      if (!v) return json({ error: "That vehicle no longer exists." }, 400);
    }
    const t = rotaTimes(b);
    if (t.error) return json({ error: t.error }, 400);
    const places = (Array.isArray(b.places) ? b.places : []).slice(0, 20).map((p: any) => ({
      gradeNeeded: cleanGrade(p.gradeNeeded), person: p.person || null,
    }));
    if (!places.length) return json({ error: "Add at least one crew place." }, 400);
    const existingPeople = rid ? ((await sql`SELECT crew_id, user_id FROM rota_event_places WHERE resource_id = ${rid}`) as any[]).map((p) => personKey(p.crew_id, p.user_id)) : [];
    let sdEv: any = { reply: null, hits: [] };
    const err = checkCrewOnly(places.map((p: any) => p.person), existingPeople) || await checkCrewCompliance(places.map((p: any) => p.person), existingPeople) || await checkRotaPeople(places.map((p: any) => p.person), t.start!, t.end!, { excludeResourceId: rid }, ev.status);
    if (err) return json({ error: err }, 400);
    // Golden rules: newly added people always; everyone if the times change.
    if (ev.status !== "CANCELLED") {
      let timesChanged = !rid;
      if (rid) {
        const [old] = await sql`SELECT start_at, end_at FROM rota_event_resources WHERE id = ${rid}`;
        timesChanged = !old || new Date(old.start_at).getTime() !== t.start!.getTime() || new Date(old.end_at).getTime() !== t.end!.getTime();
      }
      const before = new Set(existingPeople.filter(Boolean));
      const ppl = places.map((p: any) => p.person);
      const gErr = await checkGoldenRules(timesChanged ? ppl : ppl.filter((k: any) => k && !before.has(k)), [{ start: t.start!, end: t.end! }], { excludeResourceId: rid });
      if (gErr) return json({ error: gErr, goldenRule: true }, 400);
      // Same day rule for staff (17 Dec 2026): anyone on a Frontline shift that day needs a reason and comment.
      sdEv = await sameDayGate(timesChanged ? ppl : ppl.filter((k: any) => k && !before.has(k)), [{ start: t.start!, tag: 0 }], "EVENT", b.sameDayOverride);
      if (sdEv.reply) return sdEv.reply;
    }
    if (vehicleId && ev.status !== "CANCELLED") {
      const [clash] = await sql`
        SELECT e.name FROM rota_event_resources r JOIN rota_events e ON e.id = r.event_id
        WHERE r.vehicle_id = ${vehicleId} AND e.status <> 'CANCELLED' AND r.start_at < ${t.end} AND r.end_at > ${t.start}
          AND (${rid}::int IS NULL OR r.id <> ${rid})
        UNION ALL
        SELECT 'frontline shift ' || s.ref FROM rota_shifts s
        WHERE s.vehicle_id = ${vehicleId} AND s.status <> 'CANCELLED' AND s.start_at < ${t.end} AND s.end_at > ${t.start}
        LIMIT 1
      `;
      if (clash) return json({ error: `That vehicle is already booked then (${clash.name}).` }, 400);
      const fl = await frontlineSameDay(vehicleId, t.start!);
      if (fl) return json({ error: `That vehicle is on the Frontline Rota that day (${fl.ref}, ${ukDay(fl.start_at)} ${ukTime(fl.start_at)}–${ukTime(fl.end_at)}). A vehicle on a Frontline shift can't be used on an event the same day.`, sameDay: true }, 400);
    }
    let id = rid;
    if (id) {
      await sql`UPDATE rota_event_resources SET label = ${label}, vehicle_id = ${vehicleId}, start_at = ${t.start}, end_at = ${t.end}, notes = ${cleanText(b.notes, 1000)} WHERE id = ${id}`;
      await sql`DELETE FROM rota_event_places WHERE resource_id = ${id}`;
    } else {
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM rota_event_resources WHERE event_id = ${eventId}`;
      const [row] = await sql`
        INSERT INTO rota_event_resources (event_id, label, vehicle_id, start_at, end_at, notes, sort)
        VALUES (${eventId}, ${label}, ${vehicleId}, ${t.start}, ${t.end}, ${cleanText(b.notes, 1000)}, ${n}) RETURNING id
      `;
      id = row.id;
    }
    for (const [i, p] of places.entries()) {
      const k = parsePersonKey(p.person);
      await sql`INSERT INTO rota_event_places (resource_id, position, grade_needed, crew_id, user_id) VALUES (${id}, ${i + 1}, ${p.gradeNeeded}, ${k.crewId}, ${k.userId})`;
    }
    if (sdEv.ov) await recordSameDay(sdEv.hits, sdEv.ov, () => ({ resourceId: id }), auth.sub);
    return json((await loadEvents({ id: eventId }))[0], rid ? 200 : 201);
  }

  return null;
}

async function handleRecruitmentRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/recruitment")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
  const hr = !!auth.hrAccess;

  if (path === "/api/recruitment/summary" && method === "GET") return json(await recruitmentSummary());

  if (path === "/api/recruitment/vacancies" && method === "GET") {
    const rows = await sql`
      SELECT v.*, (SELECT COUNT(*) FROM candidates c WHERE c.vacancy_id = v.id)::int AS applicants,
        (SELECT COUNT(*) FROM candidates c WHERE c.vacancy_id = v.id AND c.stage NOT IN ('HIRED','REJECTED','WITHDRAWN'))::int AS active_applicants
      FROM vacancies v ORDER BY (v.status = 'OPEN') DESC, v.created_at DESC
    `;
    return json((rows as any[]).map(serializeVacancy));
  }
  if (path === "/api/recruitment/vacancies" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const title = cleanText(b.title, 150);
    if (!title) return json({ error: "Enter the job title." }, 400);
    const [v] = await sql`
      INSERT INTO vacancies (title, location, employment_type, salary, description, closing_date, public, created_by)
      VALUES (${title}, ${cleanText(b.location, 100)}, ${cleanText(b.employmentType, 60)}, ${cleanText(b.salary, 80)}, ${cleanText(b.description, 4000)},
        ${cleanDate(b.closingDate)}, ${b.public !== false}, ${auth.sub}) RETURNING *
    `;
    return json(serializeVacancy(v), 201);
  }
  const vm = path.match(/^\/api\/recruitment\/vacancies\/(\d+)$/);
  if (vm && method === "PUT") {
    const [v0] = await sql`SELECT * FROM vacancies WHERE id = ${Number(vm[1])}`;
    if (!v0) return json({ error: "Not found" }, 404);
    const b = await req.json().catch(() => ({}));
    const status = ["OPEN", "CLOSED", "FILLED"].includes(b.status) ? b.status : v0.status;
    const [v] = await sql`
      UPDATE vacancies SET title = ${cleanText(b.title, 150) || v0.title}, location = ${b.location === undefined ? v0.location : cleanText(b.location, 100)},
        employment_type = ${b.employmentType === undefined ? v0.employment_type : cleanText(b.employmentType, 60)},
        salary = ${b.salary === undefined ? v0.salary : cleanText(b.salary, 80)}, description = ${b.description === undefined ? v0.description : cleanText(b.description, 4000)},
        closing_date = ${b.closingDate === undefined ? v0.closing_date : cleanDate(b.closingDate)}, public = ${b.public === undefined ? v0.public : !!b.public},
        status = ${status}, updated_at = now() WHERE id = ${v0.id} RETURNING *
    `;
    return json(serializeVacancy(v));
  }

  if (path === "/api/recruitment/candidates" && method === "GET") {
    const vacancyId = url.searchParams.get("vacancyId");
    const rows = await sql`
      SELECT c.*, v.title AS vacancy_title, u.name AS linked_user_name,
        (SELECT COUNT(*) FROM candidate_checks k WHERE k.candidate_id = c.id AND k.status IN ('DONE','NA'))::int AS checks_done
      FROM candidates c LEFT JOIN vacancies v ON v.id = c.vacancy_id LEFT JOIN users u ON u.id = c.linked_user_id
      WHERE (${vacancyId}::int IS NULL OR c.vacancy_id = ${vacancyId}::int)
      ORDER BY c.created_at DESC LIMIT 2000
    `;
    return json((rows as any[]).map((c) => serializeCandidate(c, hr)));
  }
  if (path === "/api/recruitment/candidates" && method === "POST") {
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "Send the applicant as a form." }, 400);
    const name = cleanText(form.get("fullName"), 120);
    if (!name) return json({ error: "Enter the applicant's name." }, 400);
    const vacancyId = form.get("vacancyId") ? Number(form.get("vacancyId")) : null;
    if (vacancyId) { const [v] = await sql`SELECT id FROM vacancies WHERE id = ${vacancyId}`; if (!v) return json({ error: "Choose a vacancy from the list." }, 400); }
    const f = await storeUpload(form, "cv", "recruitment");
    if (f && "error" in f) return json({ error: f.error }, 400);
    if (f && !hr) { await storageDelete(f.key).catch(() => {}); return json({ error: "Only staff with HR access can upload CVs. Add the applicant without the CV, and ask someone with HR access to add it." }, 403); }
    const rtw = form.get("rightToWork");
    const [c] = await sql`
      INSERT INTO candidates (vacancy_id, full_name, email, phone, town, right_to_work, driving_licence, registration, experience, source, cv_key, cv_name, cv_type, cv_size, created_by)
      VALUES (${vacancyId}, ${name}, ${cleanText(form.get("email"), 160)}, ${cleanText(form.get("phone"), 40)}, ${cleanText(form.get("town"), 80)},
        ${rtw === "yes" ? true : rtw === "no" ? false : null}, ${cleanText(form.get("drivingLicence"), 60)}, ${cleanText(form.get("registration"), 100)},
        ${cleanText(form.get("experience"), 4000)}, 'MANUAL', ${f?.key ?? null}, ${f?.fileName ?? null}, ${f?.type ?? null}, ${f?.size ?? null}, ${auth.sub}) RETURNING id
    `;
    await logCandidate(c.id, auth, "ADDED", `Applicant added by ${auth.name}`);
    return json({ ok: true, id: c.id }, 201);
  }

  const cm = path.match(/^\/api\/recruitment\/candidates\/(\d+)(\/(stage|notes|cv|checks|handover))?(\/([A-Z_0-9]+)(\/download)?)?$/);
  if (!cm) return json({ error: "Not found" }, 404);
  const cid = Number(cm[1]);
  const action = cm[3] || null;
  const [c] = await sql`SELECT c.*, v.title AS vacancy_title, u.name AS linked_user_name FROM candidates c LEFT JOIN vacancies v ON v.id = c.vacancy_id LEFT JOIN users u ON u.id = c.linked_user_id WHERE c.id = ${cid}`;
  if (!c) return json({ error: "Applicant not found" }, 404);

  if (!action && method === "GET") {
    const events = await sql`SELECT e.*, u.name AS actor_name FROM candidate_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.candidate_id = ${cid} ORDER BY e.at DESC, e.id DESC LIMIT 500`;
    return json({ ...serializeCandidate(c, hr), checks: await candidateChecks(cid, hr), youHaveHrAccess: hr,
      history: (events as any[]).map((e) => ({ at: e.at, action: e.action, actorName: e.actor_name, details: e.details })) });
  }
  if (!action && method === "PUT") {
    const b = await req.json().catch(() => ({}));
    const rtw = b.rightToWork === undefined ? c.right_to_work : b.rightToWork === true ? true : b.rightToWork === false ? false : null;
    let vacancyId = b.vacancyId === undefined ? c.vacancy_id : (b.vacancyId ? Number(b.vacancyId) : null);
    await sql`
      UPDATE candidates SET full_name = ${cleanText(b.fullName, 120) || c.full_name}, email = ${b.email === undefined ? c.email : cleanText(b.email, 160)},
        phone = ${b.phone === undefined ? c.phone : cleanText(b.phone, 40)}, town = ${b.town === undefined ? c.town : cleanText(b.town, 80)}, right_to_work = ${rtw},
        driving_licence = ${b.drivingLicence === undefined ? c.driving_licence : cleanText(b.drivingLicence, 60)},
        registration = ${b.registration === undefined ? c.registration : cleanText(b.registration, 100)},
        experience = ${b.experience === undefined ? c.experience : cleanText(b.experience, 4000)}, vacancy_id = ${vacancyId}, updated_at = now()
      WHERE id = ${cid}
    `;
    await logCandidate(cid, auth, "EDITED", `Details edited by ${auth.name}`);
    return json({ ok: true });
  }
  if (action === "stage" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const stage = String(b.stage || "");
    if (!CANDIDATE_STAGES.includes(stage)) return json({ error: "Choose a stage." }, 400);
    let interviewAt = c.interview_at;
    if (stage === "INTERVIEW") {
      if (b.interviewAt) { const d = new Date(b.interviewAt); if (isNaN(d.getTime())) return json({ error: "Enter a valid interview date and time." }, 400); interviewAt = d; }
    }
    if (stage === "HIRED") {
      const checks = await candidateChecks(cid, true);
      const outstanding = checks.filter((k) => k.status !== "DONE" && k.status !== "NA");
      if (outstanding.length) return json({ error: `Finish the pre-employment checks first (mark each as Done or Not needed): ${outstanding.map((k) => k.label).join(", ")}.` }, 400);
    }
    const decided = ["HIRED", "REJECTED", "WITHDRAWN"].includes(stage);
    await sql`UPDATE candidates SET stage = ${stage}, interview_at = ${interviewAt}, decided_at = ${decided ? sql`now()` : null}, updated_at = now() WHERE id = ${cid}`;
    await logCandidate(cid, auth, "STAGE", `Moved to ${CANDIDATE_STAGE_LABEL[stage]}${stage === "INTERVIEW" && interviewAt ? ` (interview ${new Date(interviewAt).toLocaleString("en-GB", { timeZone: "Europe/London" })})` : ""} by ${auth.name}${cleanText(b.note, 500) ? `: ${cleanText(b.note, 500)}` : ""}`);
    return json({ ok: true });
  }
  if (action === "notes" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const note = cleanText(b.note, 2000);
    if (!note) return json({ error: "Write the note." }, 400);
    await logCandidate(cid, auth, "NOTE", `${auth.name}: ${note}`);
    return json({ ok: true }, 201);
  }
  if (action === "cv") {
    if (!hr) return json({ error: HR_NOT_AUTHORISED }, 403);
    if (method === "GET" && cm[6]) return json({ error: "Not found" }, 404);
    if (method === "GET") {
      if (!c.cv_key) return json({ error: "No CV uploaded." }, 404);
      return json({ url: await storagePresign(c.cv_key), fileName: c.cv_name });
    }
    if (method === "POST") {
      const form = await req.formData().catch(() => null);
      const f = form ? await storeUpload(form, "cv", "recruitment") : null;
      if (!f) return json({ error: "Choose the CV file." }, 400);
      if ("error" in f) return json({ error: f.error }, 400);
      if (c.cv_key) await storageDelete(c.cv_key).catch(() => {});
      await sql`UPDATE candidates SET cv_key = ${f.key}, cv_name = ${f.fileName}, cv_type = ${f.type}, cv_size = ${f.size}, updated_at = now() WHERE id = ${cid}`;
      await logCandidate(cid, auth, "CV", `CV uploaded by ${auth.name}`);
      return json({ ok: true });
    }
  }
  if (action === "checks" && cm[5]) {
    const k = CHECK_KINDS.find((x) => x.kind === cm[5]);
    if (!k) return json({ error: "Not found" }, 404);
    if (k.restricted && !hr) return json({ error: HR_NOT_AUTHORISED }, 403);
    if (cm[6] && method === "GET") {
      const [r] = await sql`SELECT file_key, file_name FROM candidate_checks WHERE candidate_id = ${cid} AND kind = ${k.kind}`;
      if (!r?.file_key) return json({ error: "No file attached." }, 404);
      return json({ url: await storagePresign(r.file_key), fileName: r.file_name });
    }
    if (method === "POST") {
      const form = await req.formData().catch(() => null);
      if (!form) return json({ error: "Send the check as a form." }, 400);
      const status = String(form.get("status") || "TO_DO");
      if (!CHECK_STATUS.includes(status)) return json({ error: "Choose a status." }, 400);
      const f = await storeUpload(form, "file", "recruitment");
      if (f && "error" in f) return json({ error: f.error }, 400);
      const [old] = await sql`SELECT file_key FROM candidate_checks WHERE candidate_id = ${cid} AND kind = ${k.kind}`;
      if (f && old?.file_key) await storageDelete(old.file_key).catch(() => {});
      await sql`
        INSERT INTO candidate_checks (candidate_id, kind, status, check_date, expiry_date, reference, notes, file_key, file_name, content_type, file_size, updated_by)
        VALUES (${cid}, ${k.kind}, ${status}, ${cleanDate(form.get("checkDate"))}, ${cleanDate(form.get("expiryDate"))}, ${cleanText(form.get("reference"), 80)},
          ${cleanText(form.get("notes"), 1000)}, ${f?.key ?? null}, ${f?.fileName ?? null}, ${f?.type ?? null}, ${f?.size ?? null}, ${auth.sub})
        ON CONFLICT (candidate_id, kind) DO UPDATE SET status = EXCLUDED.status, check_date = EXCLUDED.check_date, expiry_date = EXCLUDED.expiry_date,
          reference = EXCLUDED.reference, notes = EXCLUDED.notes,
          file_key = COALESCE(EXCLUDED.file_key, candidate_checks.file_key), file_name = COALESCE(EXCLUDED.file_name, candidate_checks.file_name),
          content_type = COALESCE(EXCLUDED.content_type, candidate_checks.content_type), file_size = COALESCE(EXCLUDED.file_size, candidate_checks.file_size),
          updated_by = EXCLUDED.updated_by, updated_at = now()
      `;
      const statusLabel: Record<string, string> = { TO_DO: "To do", REQUESTED: "Requested", DONE: "Done", CONCERN: "Concern", NA: "Not needed" };
      await logCandidate(cid, auth, "CHECK", `${k.label}: ${statusLabel[status]} (by ${auth.name})`);
      return json({ ok: true });
    }
  }
  if (action === "handover" && method === "POST") {
    if (!hr) return json({ error: "Moving checks into the Compliance Centre needs HR access (it includes DBS details)." }, 403);
    if (c.stage !== "HIRED") return json({ error: "Mark the applicant as Hired first." }, 400);
    const b = await req.json().catch(() => ({}));
    const uid = Number(b.userId);
    const [u] = await sql`SELECT id, name FROM users WHERE id = ${uid} AND active AND removed_at IS NULL AND anonymised_at IS NULL`;
    if (!u) return json({ error: "Choose their Dynamo staff account. (Crew without a Dynamo account will be added later; their checks stay here for now.)" }, 400);
    const checks = (await sql`SELECT * FROM candidate_checks WHERE candidate_id = ${cid} AND status = 'DONE'`) as any[];
    const types = await complianceTypes(true);
    let moved = 0;
    for (const k of CHECK_KINDS) {
      if (!k.compliance) continue;
      const r = checks.find((x) => x.kind === k.kind);
      const t = types.find((x) => x.code === k.compliance);
      if (!r || !t) continue;
      let fileKey: string | null = null;
      if (r.file_key) {
        // Copy the file so Compliance keeps it even after the applicant record is deleted under retention.
        fileKey = `compliance/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${sanitizeFileName(r.file_name || "file")}`;
        await s3.file(fileKey).write(await storageRead(r.file_key), { type: r.content_type || "application/octet-stream" });
      }
      let expiry = toDateStr(r.expiry_date);
      const issued = toDateStr(r.check_date);
      if (!expiry && issued && t.validity_months) expiry = addMonthsDate(issued, t.validity_months);
      const [rec] = await sql`
        INSERT INTO compliance_records (user_id, type_id, reference, issued_date, expiry_date, notes, file_key, file_name, content_type, file_size, source, recorded_by, verified_by, verified_at)
        VALUES (${u.id}, ${t.id}, ${r.reference}, ${issued}, ${expiry}, ${r.notes}, ${fileKey}, ${r.file_name}, ${r.content_type}, ${r.file_size}, 'RECRUITMENT', ${auth.sub}, ${r.updated_by}, ${r.updated_at})
        RETURNING id
      `;
      await logCompliance(auth, u.id, t.id, rec.id, "RECORDED", `${t.name} for ${u.name} brought across from recruitment by ${auth.name}`);
      moved++;
    }
    await sql`UPDATE candidates SET linked_user_id = ${u.id}, updated_at = now() WHERE id = ${cid}`;
    await logCandidate(cid, auth, "HANDOVER", `${moved} check(s) moved into the Compliance Centre for ${u.name} by ${auth.name}`);
    return json({ ok: true, moved });
  }
  return json({ error: "Not found" }, 404);
}

// Public job application form (no login). Open, public vacancies only.
const APPLY_WINDOW_MS = 60 * 60 * 1000;
const APPLY_MAX_PER_IP = 10;
async function handlePublicApplyRequest(req: Request, path: string, method: string, ip: string): Promise<Response | null> {
  if (path === "/api/public/vacancies" && method === "GET") {
    const rows = await sql`SELECT * FROM vacancies WHERE status = 'OPEN' AND public AND (closing_date IS NULL OR closing_date >= CURRENT_DATE) ORDER BY created_at DESC`;
    return json((rows as any[]).map((v) => ({ id: v.id, title: v.title, location: v.location, employmentType: v.employment_type, salary: v.salary, description: v.description, closingDate: toDateStr(v.closing_date) })));
  }
  if (path === "/api/public/apply" && method === "POST") {
    const key = `public-apply:${ip}`;
    if (recentAttempts(key, APPLY_WINDOW_MS).length >= APPLY_MAX_PER_IP) return json({ error: "Too many applications from this connection. Please try again later." }, 429);
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "Please fill in the form." }, 400);
    if (String(form.get("website") || "").trim()) return json({ ok: true }); // spam trap: humans never fill this hidden field
    recordAttempt(key);
    const name = cleanText(form.get("fullName"), 120);
    const email = cleanText(form.get("email"), 160);
    const phone = cleanText(form.get("phone"), 40);
    const experience = cleanText(form.get("experience"), 4000);
    if (!name || !email || !phone) return json({ error: "Please enter your name, email address and phone number." }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Please check your email address." }, 400);
    if (!experience) return json({ error: "Please tell us a little about your experience." }, 400);
    if (form.get("consent") !== "yes") return json({ error: "Please confirm you've read how we use your information." }, 400);
    const rtw = form.get("rightToWork");
    if (rtw !== "yes" && rtw !== "no") return json({ error: "Please say whether you have the right to work in the UK." }, 400);
    let vacancyId: number | null = form.get("vacancyId") ? Number(form.get("vacancyId")) : null;
    if (vacancyId) {
      const [v] = await sql`SELECT id FROM vacancies WHERE id = ${vacancyId} AND status = 'OPEN' AND public AND (closing_date IS NULL OR closing_date >= CURRENT_DATE)`;
      if (!v) return json({ error: "That job is no longer open. Please choose another or apply generally." }, 400);
    }
    const f = await storeUpload(form, "cv", "recruitment");
    if (f && "error" in f) return json({ error: f.error }, 400);
    const [c] = await sql`
      INSERT INTO candidates (vacancy_id, full_name, email, phone, town, right_to_work, driving_licence, registration, experience, source, cv_key, cv_name, cv_type, cv_size, consent_at)
      VALUES (${vacancyId}, ${name}, ${email}, ${phone}, ${cleanText(form.get("town"), 80)}, ${rtw === "yes"}, ${cleanText(form.get("drivingLicence"), 60)},
        ${cleanText(form.get("registration"), 100)}, ${experience}, 'ONLINE', ${f?.key ?? null}, ${f?.fileName ?? null}, ${f?.type ?? null}, ${f?.size ?? null}, now())
      RETURNING id
    `;
    await logCandidate(c.id, null, "APPLIED", "Applied online");
    if (mailProvider()) {
      sendMail({ to: [email], subject: "We've received your application — Medical Emergency Solutions",
        text: `Dear ${name},\n\nThank you for applying to Medical Emergency Solutions. We've received your application and will be in touch.\n\nYou can read how we use your information here: ${publicOrigin(req)}/privacy\n`,
        html: emailShell(`<h2>Thank you for your application</h2><p>Dear ${escapeHtml(name)},</p><p>Thank you for applying to Medical Emergency Solutions. We've received your application and will be in touch.</p><p><a href="${publicOrigin(req)}/privacy">How we use your information</a></p>`),
        kind: "Application received", actor: null }).catch(() => {});
    }
    return json({ ok: true }, 201);
  }
  if ((path === "/apply/qr.svg") && method === "GET") {
    const svg = await QRCode.toString(`${publicOrigin(req)}/apply`, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    return new Response(svg, { headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return null;
}

async function handleDatixRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/datix")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/datix" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    const like = q ? `%${q.replace(/[%_\\]/g, "\\$&")}%` : null;
    const trustParam = url.searchParams.get("trustId");
    const trustId = trustParam === "none" ? -1 : trustParam ? Number(trustParam) : null;
    const rows = await sql`
      SELECT d.*, i.ref AS incident_ref, u.name AS uploaded_by_name, t.name AS trust_name FROM datix_documents d
      LEFT JOIN incidents i ON i.id = d.incident_id
      LEFT JOIN users u ON u.id = d.uploaded_by
      LEFT JOIN datix_trusts t ON t.id = d.trust_id
      WHERE (${like}::text IS NULL OR d.file_name ILIKE ${like} OR d.datix_ref ILIKE ${like} OR t.name ILIKE ${like}
          OR t.short_name ILIKE ${like} OR (${auth.datixAccess} AND d.notes ILIKE ${like}) OR i.ref ILIKE ${like})
        AND (${trustId}::int IS NULL OR (${trustId}::int = -1 AND d.trust_id IS NULL) OR d.trust_id = ${trustId})
        AND (${url.searchParams.get("unlinked") === "1"} = FALSE OR d.incident_id IS NULL)
      ORDER BY d.uploaded_at DESC
      LIMIT 500
    `;
    return json((rows as any[]).map((r) => serializeDatixDocument(r, auth.datixAccess)));
  }

  // One file per request (the page sends each dropped file separately, so a
  // slow connection only has to carry one file at a time).
  if (path === "/api/datix" && method === "POST") {
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "Send the file as a form upload." }, 400);
    const file = form.get("file");
    if (!file || typeof file === "string" || file.size === 0) return json({ error: "Choose a file to upload." }, 400);
    if (file.size > DATIX_MAX_BYTES) return json({ error: `"${file.name}" is too large (25 MB max).` }, 400);
    const ext = (String(file.name).match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
    if (!DATIX_EXTENSIONS.includes(ext)) {
      return json({ error: `"${file.name}" isn't a supported file type. Use PDF, Word, Excel, email (.msg/.eml), text, image or zip.` }, 400);
    }
    const incident = await resolveIncidentRef(form.get("incidentRef"));
    if (incident === "invalid") return json({ error: "No incident has that reference. Check it, or leave it blank." }, 400);
    const datixRef = cleanText(form.get("datixRef"), 80);
    const trustRes = await resolveTrust(form.get("trustId"));
    if (trustRes === "invalid") return json({ error: "Choose an NHS trust from the list, or leave it blank." }, 400);
    const notes = cleanText(form.get("notes"), 2000);
    const fileName = String(file.name).slice(0, 180);
    const key = `datix/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${sanitizeFileName(fileName)}`;
    await s3.file(key).write(await file.arrayBuffer(), { type: file.type || "application/octet-stream" });
    const [row] = await sql`
      INSERT INTO datix_documents (file_key, file_name, content_type, file_size, datix_ref, trust_id, trust, notes, incident_id, uploaded_by)
      VALUES (${key}, ${fileName}, ${file.type || null}, ${file.size}, ${datixRef}, ${trustRes?.id ?? null}, ${trustRes?.name ?? null},
        ${notes}, ${incident}, ${auth.sub})
      RETURNING id
    `;
    await logDatix(row.id, auth, "UPLOADED", `${fileName} uploaded by ${auth.name}`);
    return json(serializeDatixDocument(await getDatixDocument(row.id), auth.datixAccess), 201);
  }

  // Who can open Datix documents (shown on the Datix pages).
  if (path === "/api/datix/authorised" && method === "GET") {
    const rows = await sql`
      SELECT id, name, datix_role FROM users WHERE datix_access = TRUE AND active = TRUE ORDER BY name
    `;
    return json({
      max: DATIX_MAX_AUTHORISED,
      youCanOpen: !!auth.datixAccess,
      staff: (rows as any[]).map((r) => ({ id: r.id, name: r.name, datixRole: r.datix_role })),
    });
  }

  // ---- NHS trusts ----
  if (path === "/api/datix/trusts" && method === "GET") {
    const all = url.searchParams.get("all") === "1";
    const rows = await sql`
      SELECT t.*, COUNT(d.id)::int AS document_count, MAX(d.uploaded_at) AS last_received
      FROM datix_trusts t LEFT JOIN datix_documents d ON d.trust_id = t.id
      WHERE ${all} OR t.active = TRUE
      GROUP BY t.id ORDER BY t.active DESC, lower(t.name)
    `;
    return json((rows as any[]).map(serializeTrust));
  }

  if (path === "/api/datix/trusts" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const f = trustFields(body);
    if (!f.name) return json({ error: "Enter the trust's name." }, 400);
    if (body.contactEmail && String(body.contactEmail).trim() && !f.contactEmail) return json({ error: "The contact email doesn't look right." }, 400);
    const [dupe] = await sql`SELECT id, active FROM datix_trusts WHERE lower(name) = lower(${f.name})`;
    if (dupe) return json({ error: dupe.active ? "That trust is already on the list." : "That trust is on the list but archived. Edit it to make it active again." }, 400);
    const [row] = await sql`
      INSERT INTO datix_trusts (name, short_name, contact_name, contact_email, notes)
      VALUES (${f.name}, ${f.shortName}, ${f.contactName}, ${f.contactEmail}, ${f.notes})
      RETURNING *
    `;
    await logDatix(null, auth, "TRUST_ADDED", `NHS trust "${f.name}" added by ${auth.name}`);
    return json(serializeTrust({ ...row, document_count: 0, last_received: null }), 201);
  }

  const trustMatch = path.match(/^\/api\/datix\/trusts\/(\d+)$/);
  if (trustMatch && method === "PUT") {
    const tid = Number(trustMatch[1]);
    const body = await req.json().catch(() => ({}));
    const f = trustFields(body);
    if (!f.name) return json({ error: "Enter the trust's name." }, 400);
    if (body.contactEmail && String(body.contactEmail).trim() && !f.contactEmail) return json({ error: "The contact email doesn't look right." }, 400);
    const [dupe] = await sql`SELECT id FROM datix_trusts WHERE lower(name) = lower(${f.name}) AND id <> ${tid}`;
    if (dupe) return json({ error: "Another trust already has that name." }, 400);
    const active = body.active === false ? false : true;
    const [row] = await sql`
      UPDATE datix_trusts SET name = ${f.name}, short_name = ${f.shortName}, contact_name = ${f.contactName},
        contact_email = ${f.contactEmail}, notes = ${f.notes}, active = ${active}, updated_at = now()
      WHERE id = ${tid} RETURNING *
    `;
    if (!row) return json({ error: "Trust not found" }, 404);
    // Keep the stored name on documents in step (used by older search and exports).
    await sql`UPDATE datix_documents SET trust = ${f.name} WHERE trust_id = ${tid}`;
    await logDatix(null, auth, "TRUST_EDITED", `NHS trust "${f.name}" ${active ? "updated" : "archived"} by ${auth.name}`);
    const [counts] = await sql`SELECT COUNT(*)::int AS document_count, MAX(uploaded_at) AS last_received FROM datix_documents WHERE trust_id = ${tid}`;
    return json(serializeTrust({ ...row, ...counts }));
  }

  // ---- Dashboard ----
  if (path === "/api/datix/dashboard" && method === "GET") {
    const [totals] = await sql`
      SELECT COUNT(*)::int AS documents,
        COUNT(*) FILTER (WHERE uploaded_at >= date_trunc('month', now()))::int AS this_month,
        COUNT(*) FILTER (WHERE uploaded_at >= now() - interval '30 days')::int AS last_30_days,
        COUNT(*) FILTER (WHERE incident_id IS NULL)::int AS unlinked,
        COUNT(*) FILTER (WHERE trust_id IS NULL)::int AS no_trust
      FROM datix_documents
    `;
    const trusts = ((await sql`
      SELECT t.*, COUNT(d.id)::int AS document_count, MAX(d.uploaded_at) AS last_received,
        COUNT(d.id) FILTER (WHERE d.uploaded_at >= now() - interval '30 days')::int AS last_30_days
      FROM datix_trusts t LEFT JOIN datix_documents d ON d.trust_id = t.id
      GROUP BY t.id ORDER BY t.active DESC, lower(t.name)
    `) as any[]).map((r) => ({ ...serializeTrust(r), last30Days: r.last_30_days }));
    const wkRows = await sql`
      SELECT date_trunc('week', uploaded_at)::date AS wk, COUNT(*)::int AS n FROM datix_documents
      WHERE uploaded_at >= now() - interval '12 weeks' GROUP BY 1
    `;
    const wkMap = new Map((wkRows as any[]).map((r) => [toDateStr(r.wk), Number(r.n)]));
    const monday = new Date();
    monday.setUTCHours(0, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const weekly: { weekStart: string; count: number }[] = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(monday.getTime() - i * 7 * 86400000).toISOString().slice(0, 10);
      weekly.push({ weekStart: d, count: wkMap.get(d) || 0 });
    }
    const listSql = (where: any) => sql`
      SELECT d.*, i.ref AS incident_ref, u.name AS uploaded_by_name, t.name AS trust_name FROM datix_documents d
      LEFT JOIN incidents i ON i.id = d.incident_id
      LEFT JOIN users u ON u.id = d.uploaded_by
      LEFT JOIN datix_trusts t ON t.id = d.trust_id
      ${where}
      ORDER BY d.uploaded_at DESC LIMIT 8
    `;
    const recent = ((await listSql(sql``)) as any[]).map((r) => serializeDatixDocument(r, auth.datixAccess));
    const unlinked = ((await listSql(sql`WHERE d.incident_id IS NULL`)) as any[]).map((r) => serializeDatixDocument(r, auth.datixAccess));
    return json({
      generatedAt: new Date().toISOString(),
      totals: {
        documents: totals.documents, thisMonth: totals.this_month, last30Days: totals.last_30_days,
        unlinked: totals.unlinked, noTrust: totals.no_trust, activeTrusts: trusts.filter((t) => t.active).length,
      },
      trusts,
      weekly,
      recent,
      unlinked,
    });
  }

  const m = path.match(/^\/api\/datix\/(\d+)(\/(download|history))?$/);
  if (!m) return json({ error: "Not found" }, 404);
  const id = Number(m[1]);
  const action = m[3] || null;
  const doc = await getDatixDocument(id);
  if (!doc) return json({ error: "Document not found" }, 404);

  if (action === "download" && method === "GET") {
    if (!auth.datixAccess) {
      await logDatix(id, auth, "OPEN_REFUSED", `${auth.name} tried to open ${doc.file_name} without Datix access`);
      return json({ error: DATIX_NOT_AUTHORISED }, 403);
    }
    const downloadUrl = await storagePresign(doc.file_key);
    await logDatix(id, auth, "OPENED", `${doc.file_name} opened by ${auth.name}`);
    return json({ url: downloadUrl, fileName: doc.file_name });
  }

  if (action === "history" && method === "GET") {
    const rows = await sql`SELECT * FROM datix_events WHERE document_id = ${id} ORDER BY created_at ASC`;
    return json((rows as any[]).map((r) => ({ id: r.id, action: r.action, details: r.details, actorName: r.actor_name, createdAt: r.created_at })));
  }

  if (!action && method === "PUT") {
    if (!auth.datixAccess) return json({ error: "Only staff with Datix access can change a Datix document." }, 403);
    const body = await req.json().catch(() => ({}));
    const incident = await resolveIncidentRef(body.incidentRef);
    if (incident === "invalid") return json({ error: "No incident has that reference. Check it, or leave it blank." }, 400);
    const fileName = cleanText(body.fileName, 180) || doc.file_name;
    // An archived trust already on the document can stay; new choices must be active.
    const trustRes = Number(body.trustId) === doc.trust_id && doc.trust_id
      ? { id: doc.trust_id, name: doc.trust_name }
      : await resolveTrust(body.trustId);
    if (trustRes === "invalid") return json({ error: "Choose an NHS trust from the list, or leave it blank." }, 400);
    await sql`
      UPDATE datix_documents SET file_name = ${fileName}, datix_ref = ${cleanText(body.datixRef, 80)},
        trust_id = ${trustRes?.id ?? null}, trust = ${trustRes?.name ?? null}, notes = ${cleanText(body.notes, 2000)},
        incident_id = ${incident}, updated_at = now()
      WHERE id = ${id}
    `;
    await logDatix(id, auth, "EDITED", `Details updated by ${auth.name}`);
    return json(serializeDatixDocument(await getDatixDocument(id), true));
  }

  if (!action && method === "DELETE") {
    if (!isAdmin(auth) || !auth.datixAccess) return json({ error: "Only an admin with Datix access can delete a Datix document." }, 403);
    try {
      await storageDelete(doc.file_key);
    } catch (err) {
      console.log(`Datix: failed to delete file for document ${id}: ${err}`);
      return json({ error: "The file couldn't be deleted from storage. Try again." }, 500);
    }
    await sql`DELETE FROM datix_documents WHERE id = ${id}`;
    await logDatix(null, auth, "DELETED", `Document #${id} deleted by ${auth.name}`);
    return new Response(null, { status: 204 });
  }

  return json({ error: "Not found" }, 404);
}

async function handleAssetsRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/assets")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/assets/summary" && method === "GET") {
    const assets = ((await listAssets(false)) as any[]).map(serializeAsset).filter((a) => a.status !== "RETIRED");
    const dueKeys = ["serviceStatus", "calibrationStatus", "patStatus"] as const;
    return json({
      total: assets.length,
      available: assets.filter((a) => a.status === "AVAILABLE").length,
      issued: assets.filter((a) => a.currentIssue).length,
      overdueReturns: assets.filter((a) => a.currentIssue?.overdue).length,
      inRepair: assets.filter((a) => a.status === "IN_REPAIR").length,
      lost: assets.filter((a) => a.status === "LOST").length,
      overdueChecks: assets.reduce((n, a) => n + dueKeys.filter((k) => a[k] === "OVERDUE").length, 0),
      dueSoonChecks: assets.reduce((n, a) => n + dueKeys.filter((k) => a[k] === "DUE_SOON").length, 0),
    });
  }

  if (path === "/api/assets" && method === "GET") {
    const rows = await listAssets(url.searchParams.get("archived") === "1");
    return json((rows as any[]).map(serializeAsset));
  }

  if (path === "/api/assets/issues" && method === "GET") {
    const openOnly = url.searchParams.get("open") === "1";
    return json((await listAssetIssues({ openOnly, limit: openOnly ? 1000 : 300 })).map(serializeAssetIssue));
  }

  if (path === "/api/assets/next-tag" && method === "GET") {
    return json({ assetTag: await nextAssetTag() });
  }

  if (path === "/api/assets" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const f = assetFields(body);
    if (!f.name) return json({ error: "Item name is required" }, 400);
    const tag = f.assetTag || (await nextAssetTag());
    if (await assetTagTaken(tag, null)) return json({ error: `Asset tag ${tag} is already used` }, 400);
    const status = ["AVAILABLE", "IN_REPAIR", "LOST", "RETIRED"].includes(body.status) ? body.status : "AVAILABLE";
    const [row] = await sql`
      INSERT INTO assets (asset_tag, name, category, make_model, serial_number, location, status, purchase_date, purchase_cost,
        service_due, calibration_due, pat_due, notes)
      VALUES (${tag}, ${f.name}, ${f.category}, ${f.makeModel}, ${f.serialNumber}, ${f.location}, ${status}, ${f.purchaseDate},
        ${f.purchaseCost}, ${f.serviceDue}, ${f.calibrationDue}, ${f.patDue}, ${f.notes})
      RETURNING id
    `;
    return json(serializeAsset(await getAsset(row.id)), 201);
  }

  const idMatch = path.match(/^\/api\/assets\/(\d+)(\/(issue|return|history))?$/);
  if (!idMatch) return json({ error: "Not found" }, 404);
  const id = Number(idMatch[1]);
  const action = idMatch[3] || null;
  const current = await getAsset(id);
  if (!current) return json({ error: "Asset not found" }, 404);

  if (!action && method === "PUT") {
    const body = await req.json().catch(() => ({}));
    const f = assetFields(body);
    if (!f.name) return json({ error: "Item name is required" }, 400);
    const tag = f.assetTag || current.asset_tag;
    if (await assetTagTaken(tag, id)) return json({ error: `Asset tag ${tag} is already used` }, 400);
    const active = body.active === false ? false : true;
    if (!active && current.issue_id) return json({ error: "Return this item before archiving it." }, 400);
    // ISSUED is controlled by issue/return; other statuses can be set by hand.
    let status = current.status;
    if (current.issue_id) status = "ISSUED";
    else if (["AVAILABLE", "IN_REPAIR", "LOST", "RETIRED"].includes(body.status)) status = body.status;
    await sql`
      UPDATE assets SET asset_tag = ${tag}, name = ${f.name}, category = ${f.category}, make_model = ${f.makeModel},
        serial_number = ${f.serialNumber}, location = ${f.location}, status = ${status}, purchase_date = ${f.purchaseDate},
        purchase_cost = ${f.purchaseCost}, service_due = ${f.serviceDue}, calibration_due = ${f.calibrationDue},
        pat_due = ${f.patDue}, notes = ${f.notes}, active = ${active}, updated_at = now()
      WHERE id = ${id}
    `;
    return json(serializeAsset(await getAsset(id)));
  }

  if (action === "history" && method === "GET") {
    return json((await listAssetIssues({ assetId: id })).map(serializeAssetIssue));
  }

  if (action === "issue" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (!current.active) return json({ error: "This item is archived." }, 400);
    if (current.issue_id) return json({ error: `Already issued to ${current.issue_to_name || current.issue_vehicle_reg}. Return it first.` }, 400);
    if (["LOST", "RETIRED"].includes(current.status)) return json({ error: "Lost or retired items cannot be issued." }, 400);
    if (current.status === "IN_REPAIR") return json({ error: "This item is in repair. Set it back to Available (Edit details) before issuing it." }, 400);
    const name = cleanText(body.issuedToName, 120);
    const vehicleId = body.vehicleId ? Number(body.vehicleId) : null;
    if (!name && !vehicleId) return json({ error: "Enter who it is issued to, or choose a vehicle." }, 400);
    if (vehicleId) {
      const [v] = await sql`SELECT id FROM vehicles WHERE id = ${vehicleId}`;
      if (!v) return json({ error: "Vehicle not found" }, 400);
    }
    await sql`
      INSERT INTO asset_issues (asset_id, issued_to_name, vehicle_id, issued_by, due_back, issue_notes)
      VALUES (${id}, ${name}, ${vehicleId}, ${auth.sub}, ${cleanDate(body.dueBack)}, ${cleanText(body.notes, 1000)})
    `;
    await sql`UPDATE assets SET status = 'ISSUED', updated_at = now() WHERE id = ${id}`;
    return json(serializeAsset(await getAsset(id)));
  }

  if (action === "return" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (!current.issue_id) return json({ error: "This item is not currently issued." }, 400);
    const condition = RETURN_CONDITIONS.includes(body.condition) ? body.condition : "GOOD";
    await sql`
      UPDATE asset_issues SET returned_at = now(), returned_by = ${auth.sub}, return_condition = ${condition},
        return_notes = ${cleanText(body.notes, 1000)}
      WHERE id = ${current.issue_id}
    `;
    const newStatus = condition === "DAMAGED" ? "IN_REPAIR" : condition === "LOST" ? "LOST" : "AVAILABLE";
    await sql`UPDATE assets SET status = ${newStatus}, updated_at = now() WHERE id = ${id}`;
    return json(serializeAsset(await getAsset(id)));
  }

  return json({ error: "Not found" }, 404);
}

// Public base URL for links printed on QR codes (Railway's proxy sets the
// forwarded headers; PUBLIC_URL can override, e.g. for a custom domain).
function publicOrigin(req: Request): string {
  if (Bun.env.PUBLIC_URL) return Bun.env.PUBLIC_URL.replace(/\/+$/, "");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || new URL(req.url).host;
  const proto = req.headers.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${proto.split(",")[0].trim()}://${host}`;
}

// One QR code for a public form, as an A4 poster or a sheet of 9 stickers.
// Used for the incident report, vehicle defect and Out of Service forms.
type SingleQrOpts = { title: string; head: string; sub: string; colour: string };
function renderReportQrPage(reportUrl: string, svg: string, o: SingleQrOpts = {
  title: "Incident report QR code", head: "REPORT AN INCIDENT", sub: "Incidents, near misses and safety concerns", colour: "#b4231c",
}) {
  const u = escapeHtml(reportUrl);
  const tag = (cls: string) => `<div class="${cls}"><div class="head">${escapeHtml(o.head)}</div>${svg}<div class="how">Scan with your phone camera · no login needed</div><div class="sub">${escapeHtml(o.sub)}</div><div class="url">${u}</div></div>`;
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>${escapeHtml(o.title)}</title><style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1d1d1b; background: #f4f4f2; }
  .bar { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; padding: 14px 16px; background: #fff; border-bottom: 1px solid #e2e1dc; position: sticky; top: 0; }
  .bar h1 { font-size: 18px; margin: 0 auto 0 0; }
  .bar label { font-size: 14px; color: #5f5f5a; display: flex; gap: 6px; align-items: center; }
  button { font: inherit; padding: 8px 14px; border-radius: 7px; border: 0; background: #b4231c; color: #fff; cursor: pointer; }
  .wrap { padding: 20px 16px; }
  .poster { background: #fff; border: 2px dashed #c9c8c2; border-radius: 14px; padding: 32px; text-align: center; max-width: 560px; margin: 0 auto; }
  .poster .head { background: ${o.colour}; color: #fff; font-weight: 800; border-radius: 8px; padding: 12px; font-size: 30px; letter-spacing: .03em; }
  .poster svg { width: 100%; max-width: 380px; height: auto; display: block; margin: 22px auto 14px; }
  .poster .how { font-size: 22px; font-weight: 700; }
  .poster .sub { font-size: 17px; color: #5f5f5a; margin-top: 6px; }
  .poster .url { font-size: 14px; color: #5f5f5a; margin-top: 14px; word-break: break-all; }
  .sheet { display: none; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  .tag { background: #fff; border: 2px dashed #c9c8c2; border-radius: 10px; padding: 12px; text-align: center; break-inside: avoid; page-break-inside: avoid; }
  .tag .head { background: ${o.colour}; color: #fff; font-weight: 700; border-radius: 6px; padding: 5px 8px; font-size: 13px; letter-spacing: .02em; }
  .tag svg { width: 100%; max-width: 170px; height: auto; display: block; margin: 8px auto 6px; }
  .tag .how { font-size: 12px; font-weight: 600; } .tag .sub { font-size: 11px; color: #5f5f5a; } .tag .url { display: none; }
  body.stickers .poster { display: none; } body.stickers .sheet { display: grid; }
  @media print {
    @page { size: A4; margin: 12mm; }
    body { background: #fff; } .bar { display: none; } .wrap { padding: 0; }
    .poster { border: 0; max-width: none; padding: 10mm 0 0; }
    .poster svg { max-width: 130mm; }
    .sheet { grid-template-columns: repeat(3, 1fr); gap: 6mm; } .tag { border-color: #999; } .tag svg { max-width: 48mm; }
  }
</style></head><body>
<div class="bar">
  <h1>${escapeHtml(o.title)}</h1>
  <label><input type="radio" name="layout" value="poster" checked/> A4 poster</label>
  <label><input type="radio" name="layout" value="stickers"/> Stickers (9 per page)</label>
  <button onclick="window.print()">Print</button>
</div>
<div class="wrap">
  ${tag("poster")}
  <div class="sheet">${Array.from({ length: 9 }, () => tag("tag")).join("")}</div>
</div>
<script>
document.querySelectorAll('input[name=layout]').forEach((r) => r.onchange = () => document.body.classList.toggle('stickers', r.value === 'stickers' && r.checked));
</script></body></html>`;
}

// One A4 sheet per vehicle with all four crew QR codes: that vehicle's daily
// check, vehicle defect, Out of Service and incident report.
const VEHICLE_SHEET_PAGE = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>Vehicle QR sheets</title><style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1d1d1b; background: #f4f4f2; }
  .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 14px 16px; background: #fff; border-bottom: 1px solid #e2e1dc; position: sticky; top: 0; z-index: 2; }
  .bar h1 { font-size: 18px; margin: 0 auto 0 0; }
  select, button { font: inherit; padding: 7px 10px; border-radius: 7px; }
  select { border: 1px solid #c9c8c2; background: #fff; }
  button { border: 0; background: #b4231c; color: #fff; padding: 8px 14px; cursor: pointer; }
  .msg { padding: 24px 16px; max-width: 640px; }
  .page { background: #fff; width: 210mm; min-height: 297mm; margin: 16px auto; padding: 12mm; box-shadow: 0 1px 4px rgba(0,0,0,.15); display: flex; flex-direction: column; }
  .top { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px solid #1d1d1b; padding-bottom: 4mm; margin-bottom: 6mm; }
  .reg { font-size: 34px; font-weight: 800; letter-spacing: .06em; }
  .cs { font-size: 16px; color: #5f5f5a; }
  .brand { font-weight: 800; letter-spacing: .12em; font-size: 14px; color: #5f5f5a; text-align: right; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6mm; flex: 1; }
  .code { border: 2px solid #ddd; border-radius: 10px; padding: 4mm; text-align: center; display: flex; flex-direction: column; break-inside: avoid; }
  .code .head { color: #fff; font-weight: 800; border-radius: 6px; padding: 2.5mm; font-size: 18px; letter-spacing: .03em; }
  .code svg { width: 100%; max-width: 68mm; height: auto; display: block; margin: 4mm auto 3mm; }
  .code .when { font-size: 14px; font-weight: 700; }
  .code .sub { font-size: 12px; color: #5f5f5a; margin-top: 1mm; }
  .foot { text-align: center; font-size: 12px; color: #5f5f5a; margin-top: 5mm; }
  @media print {
    @page { size: A4; margin: 0; }
    body { background: #fff; } .bar { display: none; }
    .page { margin: 0; box-shadow: none; width: 210mm; height: 297mm; min-height: 0; page-break-after: always; break-after: page; }
    .page:last-child { page-break-after: auto; break-after: auto; }
  }
</style></head><body>
<div class="bar">
  <h1>Vehicle QR sheets</h1>
  <label>Vehicle <select id="pick"><option value="all">All vehicles (one page each)</option></select></label>
  <button onclick="window.print()">Print</button>
</div>
<div id="out" class="msg">Loading…</div>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
(async () => {
  const out = document.getElementById("out");
  let token = null;
  try { token = localStorage.getItem("dynamo_token"); } catch {}
  if (!token) { out.innerHTML = 'Please <a href="/">sign in to Dynamo</a> as a manager, then open Fleet Management → Print vehicle sheets again.'; return; }
  const res = await fetch("/api/fleet/qr", { headers: { Authorization: "Bearer " + token } });
  if (res.status === 401 || res.status === 403) { out.innerHTML = 'Your session has expired or you are not a manager. <a href="/">Sign in to Dynamo</a> and try again.'; return; }
  if (!res.ok) { out.textContent = "Could not load vehicles (" + res.status + ")."; return; }
  const d = await res.json();
  if (!d.vehicles.length) { out.textContent = "No vehicles yet — add them in Fleet Management first."; return; }
  const pick = document.getElementById("pick");
  d.vehicles.forEach((v) => { const o = document.createElement("option"); o.value = v.id; o.textContent = v.reg + (v.callSign ? " — " + v.callSign : ""); pick.appendChild(o); });
  const want = new URLSearchParams(location.search).get("vehicle");
  if (want && d.vehicles.some((v) => String(v.id) === want)) pick.value = want;
  const code = (head, colour, svg, when, sub) =>
    '<div class="code" style="border-color:' + colour + '"><div class="head" style="background:' + colour + '">' + head + '</div>' + svg +
    '<div class="when">' + when + '</div><div class="sub">' + sub + '</div></div>';
  const sheet = (v) => '<div class="page">' +
    '<div class="top"><div><div class="reg">' + esc(v.reg) + '</div><div class="cs">' + esc([v.callSign, v.vehicleType].filter(Boolean).join(" · ")) + '</div></div>' +
    '<div class="brand">DYNAMO<br/>Medical Emergency Solutions</div></div>' +
    '<div class="grid">' +
      code("VEHICLE DAILY CHECK (VDI)", "#b4231c", v.svg, "Start of every shift", "This vehicle is already chosen") +
      code("VEHICLE DEFECT", "#c2410c", d.shared.defect.svg, "Fault found on shift", "Choose " + esc(v.reg) + " from the list") +
      code("OUT OF SERVICE (OOS)", "#1d4ed8", d.shared.oos.svg, "Can't be operational", "Scan again when back in service") +
      code("REPORT AN INCIDENT", "#1d1d1b", d.shared.report.svg, "Incidents and near misses", "Safety concerns too") +
    '</div><div class="foot">Scan with your phone camera · no login needed</div></div>';
  const render = () => {
    const list = pick.value === "all" ? d.vehicles : d.vehicles.filter((v) => String(v.id) === pick.value);
    out.className = ""; out.innerHTML = list.map(sheet).join("");
  };
  pick.onchange = render; render();
})().catch((e) => { document.getElementById("out").textContent = "Something went wrong: " + e.message; });
</script></body></html>`;

const FLEET_QR_PAGE = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>Vehicle check QR codes</title><style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1d1d1b; background: #f4f4f2; }
  .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 14px 16px; background: #fff; border-bottom: 1px solid #e2e1dc; position: sticky; top: 0; }
  .bar h1 { font-size: 18px; margin: 0 auto 0 0; }
  .bar label { font-size: 14px; color: #5f5f5a; display: flex; gap: 6px; align-items: center; }
  button { font: inherit; padding: 8px 14px; border-radius: 7px; border: 0; background: #b4231c; color: #fff; cursor: pointer; }
  .msg { padding: 24px 16px; max-width: 640px; }
  .sheet { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 14px; padding: 16px; }
  .tag { background: #fff; border: 2px dashed #c9c8c2; border-radius: 10px; padding: 14px; text-align: center; break-inside: avoid; page-break-inside: avoid; }
  .tag .head { background: #b4231c; color: #fff; font-weight: 700; border-radius: 6px; padding: 5px 8px; font-size: 14px; letter-spacing: .02em; }
  .tag svg { width: 100%; max-width: 200px; height: auto; display: block; margin: 10px auto 6px; }
  .tag .reg { font-size: 22px; font-weight: 800; letter-spacing: .06em; }
  .tag .sub { font-size: 13px; color: #5f5f5a; min-height: 1.2em; }
  .tag .how { font-size: 12px; color: #1d1d1b; margin-top: 6px; }
  .tag.general .head { background: #1d1d1b; }
  @media print {
    @page { size: A4; margin: 10mm; }
    body { background: #fff; }
    .bar { display: none; }
    .sheet { grid-template-columns: repeat(3, 1fr); gap: 6mm; padding: 0; }
    .tag { border-color: #999; }
    .hide-general .general { display: none; }
  }
</style></head><body>
<div class="bar">
  <h1>Vehicle check QR codes</h1>
  <label><input type="checkbox" id="incGeneral" checked/> Include general code (any vehicle)</label>
  <button onclick="window.print()">Print</button>
</div>
<div id="out" class="msg">Loading\u2026</div>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
document.getElementById("incGeneral").onchange = (e) => document.body.classList.toggle("hide-general", !e.target.checked);
(async () => {
  const out = document.getElementById("out");
  let token = null;
  try { token = localStorage.getItem("dynamo_token"); } catch {}
  if (!token) { out.innerHTML = 'Please <a href="/">sign in to Dynamo</a> as a manager, then open Fleet Management \u2192 Print QR codes again.'; return; }
  const res = await fetch("/api/fleet/qr", { headers: { Authorization: "Bearer " + token } });
  if (res.status === 401 || res.status === 403) { out.innerHTML = 'Your session has expired or you are not a manager. <a href="/">Sign in to Dynamo</a> and try again.'; return; }
  if (!res.ok) { out.textContent = "Could not load vehicles (" + res.status + ")."; return; }
  const d = await res.json();
  const tag = (head, big, sub, svg, extra) =>
    '<div class="tag' + extra + '"><div class="head">' + head + '</div>' + svg +
    '<div class="reg">' + esc(big) + '</div><div class="sub">' + esc(sub) + '</div>' +
    '<div class="how">Scan before every shift \u00b7 no login</div></div>';
  const tags = d.vehicles.map((v) => tag("VEHICLE DAILY CHECK", v.reg, [v.callSign, v.vehicleType].filter(Boolean).join(" \u00b7 "), v.svg, ""));
  tags.push(tag("VEHICLE DAILY CHECK", "Any vehicle", "Choose the vehicle on the form", d.generalSvg, " general"));
  out.className = "sheet";
  out.innerHTML = (d.vehicles.length ? "" : '<p style="grid-column:1/-1">No vehicles yet \u2014 add them in Fleet Management to get a code for each one.</p>') + tags.join("");
})().catch((e) => { document.getElementById("out").textContent = "Something went wrong: " + e.message; });
</script></body></html>`;

// =====================================================================
// Medication: drug bag register, sign-out to crew, sign-in on return,
// restocking, and a permanent history per bag. Managers and admins only.
// Crew are not Dynamo users, so crew names are free text.
// =====================================================================

const DRUG_BAG_STATUSES = ["AVAILABLE", "SIGNED_OUT", "RESTOCK", "OUT_OF_SERVICE"];
const DRUG_BAG_STATUS_LABEL: Record<string, string> = {
  AVAILABLE: "Available",
  SIGNED_OUT: "Signed out",
  RESTOCK: "Needs restock / check",
  OUT_OF_SERVICE: "Out of service",
};

const SEAL_COLOURS: Record<string, string> = { GREEN: "Green", YELLOW: "Yellow" };
const DEPLOYMENTS: Record<string, string> = { FRONTLINE: "Frontline", EVENTS: "Events" };
function cleanSealColour(v: any): string | null {
  const s = String(v ?? "").toUpperCase().trim();
  return SEAL_COLOURS[s] ? s : null;
}

function normaliseBagNumber(v: any): string | null {
  const s = String(v ?? "").toUpperCase().replace(/\s+/g, " ").trim().slice(0, 40);
  return s || null;
}

async function logBagEvent(bagId: number, auth: any, action: string, details: string) {
  await sql`
    INSERT INTO drug_bag_events (bag_id, action, details, actor_id, actor_name)
    VALUES (${bagId}, ${action}, ${details}, ${auth?.sub || null}, ${auth?.name || null})
  `;
}

function serializeDrugBag(row: any) {
  return {
    id: row.id,
    bagNumber: row.bag_number,
    bagType: row.bag_type,
    status: row.status,
    statusLabel: DRUG_BAG_STATUS_LABEL[row.status] || row.status,
    sealNumber: row.seal_number,
    sealColour: row.seal_colour,
    expiryDate: toDateStr(row.expiry_date),
    expiryStatus: dueStatus(row.expiry_date), // OVERDUE (expired) | DUE_SOON (30 days) | OK | null
    notes: row.notes,
    active: row.active,
    createdAt: row.created_at,
    current: row.mv_id
      ? {
          id: row.mv_id,
          signedOutAt: row.mv_out_at,
          signedOutTo: row.mv_to,
          secondCrew: row.mv_second,
          vehicleReg: row.mv_reg,
          callSign: row.mv_call_sign,
          sealOut: row.mv_seal_out,
          sealColourOut: row.mv_seal_colour_out,
          deployment: row.mv_deployment,
          eventName: row.mv_event_name,
          issuedByName: row.mv_issued_by_name,
        }
      : null,
  };
}

function serializeBagMovement(row: any) {
  return {
    id: row.id,
    bagId: row.bag_id,
    bagNumber: row.bag_number,
    signedOutAt: row.signed_out_at,
    signedOutTo: row.signed_out_to,
    secondCrew: row.second_crew,
    vehicleId: row.vehicle_id,
    vehicleReg: row.vehicle_reg,
    callSign: row.call_sign,
    sealOut: row.seal_out,
    sealColourOut: row.seal_colour_out,
    sealColourIn: row.seal_colour_in,
    deployment: row.deployment,
    eventName: row.event_name,
    outNotes: row.out_notes,
    issuedByName: row.issued_by_name,
    returnedAt: row.returned_at,
    returnedBy: row.returned_by,
    sealIn: row.seal_in,
    sealIntact: row.seal_intact,
    drugsUsed: row.drugs_used,
    returnNotes: row.return_notes,
    receivedByName: row.received_by_name,
  };
}

async function listDrugBags(includeArchived: boolean, id: number | null = null) {
  return await sql`
    SELECT b.*, m.id AS mv_id, m.signed_out_at AS mv_out_at, m.signed_out_to AS mv_to, m.second_crew AS mv_second,
      v.reg AS mv_reg, m.call_sign AS mv_call_sign, m.seal_out AS mv_seal_out, u.name AS mv_issued_by_name,
      m.seal_colour_out AS mv_seal_colour_out, m.deployment AS mv_deployment, m.event_name AS mv_event_name
    FROM drug_bags b
    LEFT JOIN drug_bag_movements m ON m.bag_id = b.id AND m.returned_at IS NULL
    LEFT JOIN vehicles v ON v.id = m.vehicle_id
    LEFT JOIN users u ON u.id = m.issued_by
    WHERE (${id}::int IS NULL OR b.id = ${id})
      AND (${includeArchived} OR b.active = TRUE OR ${id}::int IS NOT NULL)
    ORDER BY b.active DESC, b.bag_number
  `;
}

async function getDrugBag(id: number) {
  const [row] = await listDrugBags(true, id);
  return row || null;
}

async function listBagMovements(opts: { bagId?: number | null; limit?: number }) {
  const bagId = opts.bagId ?? null;
  return await sql`
    SELECT m.*, b.bag_number, v.reg AS vehicle_reg, ui.name AS issued_by_name, ur.name AS received_by_name
    FROM drug_bag_movements m
    JOIN drug_bags b ON b.id = m.bag_id
    LEFT JOIN vehicles v ON v.id = m.vehicle_id
    LEFT JOIN users ui ON ui.id = m.issued_by
    LEFT JOIN users ur ON ur.id = m.received_by
    WHERE (${bagId}::int IS NULL OR m.bag_id = ${bagId})
    ORDER BY m.signed_out_at DESC
    LIMIT ${opts.limit ?? 300}
  `;
}

async function bagNumberTaken(bagNumber: string, exceptId: number | null) {
  // "DB-001", "DB 001" and "db001" are the same bag.
  const key = bagNumber.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [row] = await sql`
    SELECT id FROM drug_bags WHERE regexp_replace(upper(bag_number), '[^A-Z0-9]', '', 'g') = ${key}
      AND (${exceptId}::int IS NULL OR id <> ${exceptId})
  `;
  return !!row;
}

// ---- Shared sign-out / sign-in rules (manager screens and the crew QR form) ----
// actor.via is "QR form" for crew submissions (no Dynamo login), else null.
type BagActor = { sub: number | null; name: string | null; via: string | null };

async function signOutDrugBag(bag: any, body: any, actor: BagActor): Promise<{ error?: string; status?: number }> {
  if (!bag.active) return { error: "This bag is archived." };
  if (bag.mv_id) return { error: `Bag ${bag.bag_number} is already signed out. It must be signed back in first.` };
  if (bag.status !== "AVAILABLE") {
    return { error: `Bag ${bag.bag_number} is “${DRUG_BAG_STATUS_LABEL[bag.status]}” and can't be signed out until it's restocked and marked available.` };
  }
  if (dueStatus(bag.expiry_date) === "OVERDUE") {
    return { error: `Bag ${bag.bag_number} contains expired items (earliest expiry ${fmtDocDate(bag.expiry_date)}). It must be restocked before it's signed out.` };
  }
  const to = cleanText(body.signedOutTo, 120);
  const colour = cleanSealColour(body.sealColour);
  const deployment = DEPLOYMENTS[String(body.deployment || "").toUpperCase()] ? String(body.deployment).toUpperCase() : null;
  const eventName = deployment === "EVENTS" ? cleanText(body.eventName, 160) : null;
  if (!to) return { error: actor.via ? "Enter your name." : "Enter who the bag is signed out to." };
  if (!colour) return { error: "Choose the seal colour on the bag (green or yellow)." };
  if (!deployment) return { error: "Choose Events or Frontline." };
  if (deployment === "EVENTS" && !eventName) return { error: "Enter the event you're attending." };
  const vehicleId = body.vehicleId ? Number(body.vehicleId) : null;
  let vehicleReg: string | null = null;
  if (vehicleId) {
    const [v] = await sql`SELECT reg FROM vehicles WHERE id = ${vehicleId}`;
    if (!v) return { error: "Vehicle not found" };
    vehicleReg = v.reg;
  }
  const second = cleanText(body.secondCrew, 120);
  const callSign = cleanText(body.callSign, 40);
  try {
    await sql`
      INSERT INTO drug_bag_movements (bag_id, signed_out_to, second_crew, vehicle_id, call_sign, seal_colour_out, deployment, event_name, out_notes, issued_by)
      VALUES (${bag.id}, ${to}, ${second}, ${vehicleId}, ${callSign}, ${colour}, ${deployment}, ${eventName}, ${cleanText(body.notes, 1000)}, ${actor.sub})
    `;
  } catch (err: any) {
    if (String(err?.message || "").includes("duplicate key")) return { error: "This bag has just been signed out by someone else.", status: 409 };
    throw err;
  }
  await sql`UPDATE drug_bags SET status = 'SIGNED_OUT', seal_colour = ${colour}, updated_at = now() WHERE id = ${bag.id}`;
  const colourNote = bag.seal_colour && bag.seal_colour !== colour ? ` (seal colour on record was ${SEAL_COLOURS[bag.seal_colour].toLowerCase()})` : "";
  await logBagEvent(bag.id, actor, "SIGNED_OUT",
    `Signed out to ${to}${second ? ` and ${second}` : ""} for ${deployment === "EVENTS" ? `event: ${eventName}` : "frontline"}` +
      `${vehicleReg ? `, vehicle ${vehicleReg}` : ""}${callSign ? `, call sign ${callSign}` : ""}, ${SEAL_COLOURS[colour].toLowerCase()} seal${colourNote}` +
      (actor.via ? ` (via ${actor.via})` : ` (recorded by ${actor.name})`));
  return {};
}

async function returnDrugBag(bag: any, body: any, actor: BagActor): Promise<{ error?: string; status?: number; sealMismatch?: boolean; needsRestock?: boolean }> {
  if (!bag.mv_id) return { error: "This bag isn't signed out." };
  const by = cleanText(body.returnedBy, 120);
  const colour = cleanSealColour(body.sealColour);
  if (!by) return { error: actor.via ? "Enter your name." : "Enter who returned the bag." };
  if (!colour) return { error: "Choose the seal colour on the bag now (green or yellow)." };
  if (typeof body.sealIntact !== "boolean") return { error: "Say whether the seal is intact." };
  if (typeof body.drugsUsed !== "boolean") return { error: "Say whether any drugs or items were used." };
  // A different seal colour from the one it went out with means the bag was
  // opened and resealed.
  const sealMatches = !bag.mv_seal_colour_out || bag.mv_seal_colour_out === colour;
  const intact = body.sealIntact && sealMatches;
  const needsRestock = !intact || body.drugsUsed;
  const notes = cleanText(body.notes, 1000);
  if (body.drugsUsed && !notes) return { error: "Record what was used (and the incident or patient record reference) in the notes." };
  await sql`
    UPDATE drug_bag_movements SET returned_at = now(), returned_by = ${by}, seal_colour_in = ${colour},
      seal_intact = ${intact}, drugs_used = ${body.drugsUsed}, return_notes = ${notes}, received_by = ${actor.sub}
    WHERE id = ${bag.mv_id}
  `;
  const newStatus = needsRestock ? "RESTOCK" : "AVAILABLE";
  await sql`UPDATE drug_bags SET status = ${newStatus}, seal_colour = ${colour}, updated_at = now() WHERE id = ${bag.id}`;
  const outColour = SEAL_COLOURS[bag.mv_seal_colour_out]?.toLowerCase();
  const parts = [`Signed back in by ${by}`, `${SEAL_COLOURS[colour].toLowerCase()} seal`];
  if (!sealMatches) parts.push(`SEAL COLOUR CHANGED — went out with a ${outColour} seal`);
  else if (!body.sealIntact) parts.push("seal broken");
  if (body.drugsUsed) parts.push("drugs/items used");
  parts.push(needsRestock ? "bag needs restock / check" : "bag available");
  await logBagEvent(bag.id, actor, "RETURNED", `${parts.join(", ")}` + (actor.via ? ` (via ${actor.via})` : ` (received by ${actor.name})`));
  // Tell managers when a bag comes back through the QR form needing attention.
  if (actor.via && (needsRestock || !sealMatches)) {
    const reasons = [!sealMatches ? `came back with a ${SEAL_COLOURS[colour].toLowerCase()} seal but went out with a ${outColour} seal` : null,
      sealMatches && !body.sealIntact ? "seal broken" : null, body.drugsUsed ? "drugs/items used" : null].filter(Boolean);
    getMgrAndAdminEmails().then((emails) => sendAlertEmail(
      emails,
      `${!sealMatches ? "SEAL CHANGED: " : ""}Drug bag ${bag.bag_number} needs restock / check`,
      `Drug bag ${bag.bag_number} was signed back in through the QR form by ${by}: ${reasons.join("; ")}.\n\nIt has been marked "Needs restock / check" and can't be signed out again until it's restocked. Open Drug Bag Sign In / Sign Out in Dynamo.`,
      `<p>Drug bag <strong>${escapeHtml(bag.bag_number)}</strong> was signed back in through the QR form by ${escapeHtml(by)}: ${escapeHtml(reasons.join("; "))}.</p>` +
        `<p>It has been marked “Needs restock / check” and can't be signed out again until it's restocked. Open Drug Bag Sign In / Sign Out in Dynamo.</p>`
    )).catch((err) => console.log(`Drug bag alert failed: ${err}`));
  }
  return { sealMismatch: !sealMatches, needsRestock };
}

// ===========================================================================
// Infection Prevention and Control (IPC) — 3 Dec 2026
// Station, vehicle and bag audits filled in by managers in Dynamo, scored as
// a percentage (Yes / (Yes + No); Not applicable left out) with green /
// amber / red, actions for anything not met, and the medical gases
// cylinder register with a no-login QR form to sign cylinders out and in.
// Section switch key: "ipc".
// ===========================================================================
const IPC_STATIONS = ["LUTON BASE", "STEVENAGE"];
const IPC_TARGETS = ["STATION", "VEHICLE", "OTHER"];
type IpcDefault = { key: string; name: string; target: string; days: number; station?: string; q: string[] };
const IPC_DEFAULT_TYPES: IpcDefault[] = [
  { key: "HAND_HYGIENE", name: "Hand hygiene audit", target: "STATION", days: 30, q: [
    "Bare below the elbows (no wrist watch, long sleeves or wrist jewellery)",
    "Nails short and clean, with no nail varnish, false or gel nails",
    "Cuts and grazes covered with a waterproof dressing",
    "Hand hygiene done before patient contact",
    "Hand hygiene done before a clean or aseptic procedure",
    "Hand hygiene done after a risk of body fluid exposure",
    "Hand hygiene done after patient contact",
    "Hand hygiene done after touching the patient's surroundings",
    "Correct hand washing technique (all hand surfaces, 40–60 seconds)",
    "Alcohol hand rub used correctly when hands aren't visibly dirty",
    "Gloves removed and hand hygiene done straight after the task",
    "Hand hygiene supplies available (soap, paper towels, alcohol rub)",
  ] },
  { key: "STATION", name: "Station audit", target: "STATION", days: 30, q: [
    "Entrance and corridors clean, tidy and free of clutter",
    "Floors clean and in good repair",
    "Walls, doors and handles clean and in good repair",
    "Clinical waste stored securely in locked bins, not overfilled",
    "Sharps bins assembled, labelled, dated and below the fill line",
    "Clinical and domestic waste separated correctly",
    "Hand wash basins clean, with soap, paper towels and a hand hygiene poster",
    "Alcohol hand rub available at entrances",
    "Clean linen stored off the floor; used linen bagged correctly",
    "Cleaning equipment colour-coded, clean and stored correctly",
    "COSHH data sheets available for cleaning products",
    "Body fluid spill kits available and in date",
    "IPC notice board up to date",
    "No food or drink in clinical storage areas",
  ] },
  { key: "MAKE_READY_KITCHEN", name: "Make ready kitchen", target: "STATION", days: 7, q: [
    "Work surfaces clean and undamaged",
    "Fridge clean, at 0–5°C, with the temperature recorded",
    "No out-of-date or unlabelled food in the fridge or cupboards",
    "Microwave, kettle and toaster clean",
    "Sink clean, with hand soap and paper towels",
    "Crockery and cutlery washed and stored clean",
    "Floor clean, including under units",
    "Bins lidded, foot-operated and emptied",
    "Cleaning cloths colour-coded and changed daily",
    "No clinical equipment or waste in the kitchen",
  ] },
  { key: "TOILET_MALE", name: "Toilets – male", target: "STATION", days: 7, q: [
    "Toilets and urinals clean, with no limescale or staining",
    "Hand wash basin clean, with liquid soap and paper towels",
    "Hand hygiene poster displayed",
    "Floor clean and dry",
    "Waste bins lidded and emptied",
    "Toilet roll stocked",
    "Showers clean with no mould (if fitted)",
    "Cleaning schedule displayed and signed",
    "Ventilation working, no odour",
    "Fixtures and fittings in good repair",
  ] },
  { key: "TOILET_FEMALE", name: "Toilets – female", target: "STATION", days: 7, q: [
    "Toilets clean, with no limescale or staining",
    "Hand wash basin clean, with liquid soap and paper towels",
    "Hand hygiene poster displayed",
    "Floor clean and dry",
    "Sanitary bins serviced and not overfull",
    "Toilet roll stocked",
    "Showers clean with no mould (if fitted)",
    "Cleaning schedule displayed and signed",
    "Ventilation working, no odour",
    "Fixtures and fittings in good repair",
  ] },
  { key: "GARAGE", name: "Garage clean", target: "STATION", days: 7, q: [
    "Floor swept and free of spills, oil and debris",
    "Vehicle wash area clean and draining",
    "Clinical waste bins locked and not overfull",
    "Mops and buckets colour-coded and stored dry",
    "Chemicals stored safely, with COSHH data sheets",
    "Hand wash facilities available and stocked",
    "No equipment or stock stored on the floor",
    "Spill kit available and in date",
    "Hoses and pressure washer stored safely",
    "Area well lit and free of trip hazards",
  ] },
  { key: "STATION_DEEP_CLEAN", name: "Monthly station deep clean", target: "STATION", days: 30, q: [
    "High-level dusting done (vents, lights, ledges)",
    "Walls and doors washed",
    "Floors deep cleaned, including corners and under furniture",
    "Kitchen deep cleaned (fridge emptied, oven, cupboards)",
    "Toilets and showers descaled and deep cleaned",
    "Storage shelving emptied and cleaned",
    "Sluice deep cleaned",
    "Soft furnishings cleaned or replaced",
    "Garage deep cleaned",
    "Deep clean recorded and signed off",
  ] },
  { key: "MAKE_READY_BAGS", name: "Make ready bag audit", target: "OTHER", days: 30, q: [
    "Bag outside clean, undamaged and free of stains",
    "Bag inside clean, free of dust, debris and body fluids",
    "Contents stored in clean, sealed pouches",
    "All single-use items in date, with packaging intact",
    "No opened single-use items put back in the bag",
    "Reusable items cleaned with approved wipes",
    "PPE stocked (gloves, aprons, masks, eye protection)",
    "Alcohol hand rub present and in date",
    "Tamper seal applied and number recorded",
    "Bag stored off the floor in a clean area",
  ] },
  { key: "IPC_SPOT_CHECK", name: "IPC spot check (crews on the road)", target: "VEHICLE", days: 30, q: [
    "Crew bare below the elbows",
    "Uniform clean and in good repair",
    "Crew can describe the 5 moments of hand hygiene",
    "Alcohol hand rub on the vehicle and in use",
    "PPE available and used correctly",
    "Vehicle saloon visibly clean",
    "Clinical waste bag and sharps bin used correctly, not overfull",
    "Linen changed between patients",
    "Equipment cleaned between patients",
    "Crew know the decontamination steps after an infectious patient",
    "Spill kit on board and in date",
  ] },
  { key: "STEVENAGE_CLEAN", name: "Station clean – Stevenage", target: "STATION", days: 7, station: "STEVENAGE", q: [
    "Crew room clean and tidy",
    "Kitchen clean",
    "Toilets clean and stocked",
    "Floors swept and mopped",
    "Bins emptied",
    "Surfaces and door handles wiped",
    "Clinical and stock rooms clean and tidy",
    "Garage and parking area clear",
    "Cleaning schedule signed",
  ] },
  { key: "DAILY_AMBULANCE_CLEAN", name: "Daily ambulance clean", target: "VEHICLE", days: 1, q: [
    "Saloon floor cleaned",
    "Stretcher and mattress cleaned and in good repair",
    "Work surfaces and grab rails wiped with approved wipes",
    "Cab wiped (steering wheel, controls, door handles)",
    "Equipment cleaned and put back in its place",
    "Clinical waste removed; sharps bin below the fill line",
    "Linen replaced",
    "Alcohol hand rub, wipes and PPE restocked",
    "No visible blood or body fluids",
    "Clean recorded on the vehicle cleaning log",
  ] },
  { key: "MAKE_READY_AMBULANCE", name: "Make ready ambulance audit", target: "VEHICLE", days: 30, q: [
    "Vehicle cleaned to the make ready standard",
    "Cupboards and lockers emptied and cleaned",
    "All consumables in date, with packaging intact",
    "Stock levels correct",
    "Stretcher, carry chair and mattress clean and undamaged",
    "Floor and walls free of damage that stops cleaning",
    "Suction unit clean, with a new liner and tubing",
    "Oxygen and Entonox cylinders secured and in date",
    "Sharps bin assembled, labelled and dated",
    "Clinical waste bin lined",
    "Hand rub, wipes, spill kit and PPE stocked",
    "Make ready label signed and dated",
  ] },
  { key: "SLUICE", name: "Sluice room", target: "STATION", days: 7, q: [
    "Sluice room clean and tidy",
    "Macerator / sluice hopper clean and working",
    "Hand wash basin with soap and paper towels",
    "Clean and dirty areas clearly separated",
    "Cleaning equipment colour-coded and stored dry",
    "Chlorine and other chemicals stored safely, with COSHH data sheets",
    "Clinical waste separated correctly; bins lidded",
    "Spill kits available and in date",
    "No clean stock stored in the sluice",
    "Door kept closed",
  ] },
];
const GAS_TYPES: Record<string, string> = { OXYGEN: "Oxygen", ENTONOX: "Entonox", OTHER: "Other" };
const GAS_LEVELS: Record<string, string> = { FULL: "Full", THREE_QUARTERS: "¾", HALF: "½", QUARTER: "¼", EMPTY: "Empty" };
const GAS_STATUSES: Record<string, string> = { IN_STORE: "In store", SIGNED_OUT: "Signed out", EMPTY: "Empty – to return", RETURNED: "Returned to supplier", OUT_OF_SERVICE: "Out of service" };

async function ensureIpcSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS ipc_audit_types (
      id SERIAL PRIMARY KEY,
      key TEXT UNIQUE,
      name TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT 'STATION',
      fixed_station TEXT,
      frequency_days INTEGER NOT NULL DEFAULT 30,
      questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      sort INTEGER NOT NULL DEFAULT 0,
      updated_by_name TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ipc_audits (
      id SERIAL PRIMARY KEY,
      ref TEXT UNIQUE NOT NULL,
      type_id INTEGER REFERENCES ipc_audit_types(id) ON DELETE SET NULL,
      type_name TEXT NOT NULL,
      station TEXT,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      vehicle_reg TEXT,
      subject TEXT,
      audit_date DATE NOT NULL,
      answers JSONB NOT NULL DEFAULT '[]'::jsonb,
      yes_count INTEGER NOT NULL DEFAULT 0,
      no_count INTEGER NOT NULL DEFAULT 0,
      na_count INTEGER NOT NULL DEFAULT 0,
      score NUMERIC(5,1),
      notes TEXT,
      auditor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      auditor_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by_name TEXT
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS ipc_audits_type_date ON ipc_audits (type_id, audit_date DESC)`;
  await sql`
    CREATE TABLE IF NOT EXISTS ipc_actions (
      id SERIAL PRIMARY KEY,
      audit_id INTEGER NOT NULL REFERENCES ipc_audits(id) ON DELETE CASCADE,
      question TEXT,
      description TEXT NOT NULL,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      due_date DATE,
      status TEXT NOT NULL DEFAULT 'OPEN',
      completed_at TIMESTAMPTZ,
      completed_note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS gas_cylinders (
      id SERIAL PRIMARY KEY,
      serial TEXT UNIQUE NOT NULL,
      gas_type TEXT NOT NULL DEFAULT 'OXYGEN',
      size TEXT,
      base TEXT,
      status TEXT NOT NULL DEFAULT 'IN_STORE',
      level TEXT,
      expiry_date DATE,
      notes TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS gas_movements (
      id SERIAL PRIMARY KEY,
      cylinder_id INTEGER NOT NULL REFERENCES gas_cylinders(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      person_name TEXT,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      vehicle_reg TEXT,
      call_sign TEXT,
      level TEXT,
      notes TEXT,
      via TEXT,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      recorded_by_name TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      anonymised_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS gas_movements_cyl ON gas_movements (cylinder_id, at DESC)`;
  // Audits can also be filled in by QR code without signing in (3 Dec 2026).
  await sql`ALTER TABLE ipc_audits ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'DYNAMO'`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS ipc_green INTEGER NOT NULL DEFAULT 95`;
  await sql`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS ipc_amber INTEGER NOT NULL DEFAULT 85`;
  // Starter audits with standard questions; admins can edit them afterwards
  // (existing ones are never overwritten).
  let i = 0;
  for (const t of IPC_DEFAULT_TYPES) {
    i++;
    const questions = t.q.map((text, n) => ({ id: `q${n + 1}`, text }));
    await sql`
      INSERT INTO ipc_audit_types (key, name, target, fixed_station, frequency_days, questions, sort)
      VALUES (${t.key}, ${t.name}, ${t.target}, ${t.station || null}, ${t.days}, ${questions}, ${i * 10})
      ON CONFLICT (key) DO NOTHING
    `;
  }
}

async function ipcThresholds() {
  const [r] = await sql`SELECT ipc_green, ipc_amber FROM app_settings WHERE id = 1`;
  return { green: r?.ipc_green ?? 95, amber: r?.ipc_amber ?? 85 };
}
function ipcRag(score: number | null, t: { green: number; amber: number }) {
  if (score === null || score === undefined || Number.isNaN(Number(score))) return null;
  const s = Number(score);
  return s >= t.green ? "GREEN" : s >= t.amber ? "AMBER" : "RED";
}
function serializeIpcType(r: any) {
  return {
    id: r.id, key: r.key, name: r.name, target: r.target, fixedStation: r.fixed_station, frequencyDays: r.frequency_days,
    questions: Array.isArray(r.questions) ? r.questions : [], active: r.active, sort: r.sort,
    updatedByName: r.updated_by_name, updatedAt: r.updated_at,
  };
}
function serializeIpcAudit(r: any, t: { green: number; amber: number }, full = true) {
  const score = r.score === null || r.score === undefined ? null : Number(r.score);
  const out: any = {
    id: r.id, ref: r.ref, typeId: r.type_id, typeName: r.type_name, target: r.target || null, station: r.station,
    vehicleId: r.vehicle_id, vehicleReg: r.vehicle_reg, callSign: r.call_sign || null, subject: r.subject,
    auditDate: toDateStr(r.audit_date), yes: r.yes_count, no: r.no_count, na: r.na_count, score, rag: ipcRag(score, t),
    auditorId: r.auditor_id, auditorName: r.auditor_name, source: r.source || "DYNAMO", createdAt: r.created_at, updatedAt: r.updated_at,
    updatedByName: r.updated_by_name, openActions: r.open_actions ?? undefined,
  };
  if (full) { out.answers = Array.isArray(r.answers) ? r.answers : []; out.notes = r.notes; }
  return out;
}
function serializeIpcAction(r: any) {
  return {
    id: r.id, auditId: r.audit_id, auditRef: r.audit_ref, auditType: r.type_name, station: r.station, vehicleReg: r.vehicle_reg,
    question: r.question, description: r.description, ownerId: r.owner_id, ownerName: r.owner_name,
    dueDate: toDateStr(r.due_date), status: r.status, completedAt: r.completed_at, completedNote: r.completed_note,
    createdAt: r.created_at,
    overdue: r.status === "OPEN" && r.due_date && toDateStr(r.due_date)! < new Date().toISOString().slice(0, 10),
  };
}
function serializeGasCylinder(r: any) {
  return {
    id: r.id, serial: r.serial, gasType: r.gas_type, gasLabel: GAS_TYPES[r.gas_type] || r.gas_type, size: r.size, base: r.base,
    status: r.status, statusLabel: GAS_STATUSES[r.status] || r.status, level: r.level, levelLabel: r.level ? GAS_LEVELS[r.level] || r.level : null,
    expiryDate: toDateStr(r.expiry_date), notes: r.notes, active: r.active,
    expiryStatus: r.expiry_date ? (toDateStr(r.expiry_date)! < new Date().toISOString().slice(0, 10) ? "OVERDUE"
      : (new Date(toDateStr(r.expiry_date)!).getTime() - Date.now()) < 30 * 86400000 ? "DUE_SOON" : "OK") : null,
    lastMovement: r.last_action ? {
      action: r.last_action, at: r.last_at, personName: r.last_person, vehicleReg: r.last_vehicle_reg, callSign: r.last_call_sign,
    } : null,
  };
}
async function listGasCylinders(includeArchived: boolean) {
  return sql`
    SELECT c.*, m.action AS last_action, m.at AS last_at, m.person_name AS last_person, m.vehicle_reg AS last_vehicle_reg, m.call_sign AS last_call_sign
    FROM gas_cylinders c
    LEFT JOIN LATERAL (SELECT * FROM gas_movements WHERE cylinder_id = c.id ORDER BY at DESC, id DESC LIMIT 1) m ON TRUE
    WHERE (${includeArchived} OR c.active = TRUE)
    ORDER BY c.active DESC, c.gas_type, c.serial
  `;
}
async function nextIpcRef() {
  const [{ max }] = await sql`SELECT COALESCE(MAX(CAST(SUBSTRING(ref FROM 5) AS INT)), 0) AS max FROM ipc_audits WHERE ref ~ '^IPC-[0-9]+$'`;
  return `IPC-${String((max || 0) + 1).padStart(4, "0")}`;
}

// Checks and scores the answers against the audit type's questions.
function scoreIpcAnswers(type: any, raw: any): { error?: string; answers?: any[]; yes?: number; no?: number; na?: number; score?: number | null } {
  const qs = Array.isArray(type.questions) ? type.questions : [];
  const given = new Map<string, any>();
  for (const a of Array.isArray(raw) ? raw : []) if (a && typeof a.qid === "string") given.set(a.qid, a);
  const answers: any[] = [];
  let yes = 0, no = 0, na = 0;
  for (const q of qs) {
    const a = given.get(q.id);
    const ans = a && ["YES", "NO", "NA"].includes(a.answer) ? a.answer : null;
    if (!ans) return { error: `Answer every question (missing: "${q.text}").` };
    if (ans === "YES") yes++; else if (ans === "NO") no++; else na++;
    answers.push({ qid: q.id, text: q.text, answer: ans, note: cleanText(a.note, 500) });
  }
  if (!qs.length) return { error: "This audit has no questions yet. An admin can add them under IPC Audits → Questions." };
  const score = yes + no ? Math.round((yes / (yes + no)) * 1000) / 10 : null;
  return { answers, yes, no, na, score };
}

function ipcDueStatus(lastDate: string | null, days: number) {
  if (!lastDate) return "NOT_DONE";
  const age = Math.floor((Date.now() - new Date(`${lastDate}T00:00:00Z`).getTime()) / 86400000);
  if (age > days) return "OVERDUE";
  if (age >= Math.max(1, Math.floor(days * 0.8))) return "DUE_SOON";
  return "OK";
}


// =====================================================================
// Equipment defects (8 Dec 2026). Crew report faulty equipment through a
// no-login QR form (/equipment-defect); managers with the Equipment section
// manage them on /equipment. Table name checked against the start-up DROP list.
// =====================================================================
const EQUIPMENT_TYPES = [
  "Defibrillator / monitor", "Suction unit", "Stretcher / trolley", "Carry chair", "Scoop / spinal board",
  "Vacuum mattress / splints", "Oxygen regulator / bag-valve-mask", "Entonox regulator", "Ventilator",
  "Observations kit (sats, BP, thermometer, glucometer)", "Response / kit bag", "Radio / phone / tablet",
  "Tail lift / ramp / winch", "Other",
];
const EQUIPMENT_STATIONS = ["Luton Base", "Stevenage"];
const EQUIPMENT_STATUSES = ["OPEN", "IN_REPAIR", "RESOLVED"];
async function ensureEquipmentSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS equipment_defects (
      id SERIAL PRIMARY KEY,
      equipment_type TEXT NOT NULL,
      serial TEXT,
      description TEXT NOT NULL,
      unsafe BOOLEAN NOT NULL DEFAULT FALSE,
      taken_out_of_use BOOLEAN NOT NULL DEFAULT FALSE,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      vehicle_reg TEXT,
      call_sign TEXT,
      location TEXT,
      reported_by TEXT,
      reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      source TEXT NOT NULL DEFAULT 'QR',
      photos JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'OPEN',
      manager_notes TEXT,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ,
      resolved_at TIMESTAMPTZ,
      resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS equipment_defects_status ON equipment_defects (status, reported_at DESC)`;
}
function serializeEquipmentDefect(r: any) {
  return {
    id: r.id, ref: `ED-${String(r.id).padStart(4, "0")}`, equipmentType: r.equipment_type, serial: r.serial, description: r.description,
    unsafe: !!r.unsafe, takenOutOfUse: !!r.taken_out_of_use, vehicleId: r.vehicle_id, vehicleReg: r.vehicle_reg, callSign: r.call_sign,
    location: r.location, reportedBy: r.reported_by, reportedAt: r.reported_at, source: r.source,
    photoCount: Array.isArray(r.photos) ? r.photos.length : 0, status: r.status, managerNotes: r.manager_notes,
    updatedByName: r.updated_by_name ?? null, updatedAt: r.updated_at, resolvedAt: r.resolved_at, resolvedByName: r.resolved_by_name ?? null,
  };
}
async function getEquipmentDefect(id: number) {
  const [r] = await sql`
    SELECT d.*, u.name AS updated_by_name, rb.name AS resolved_by_name FROM equipment_defects d
    LEFT JOIN users u ON u.id = d.updated_by LEFT JOIN users rb ON rb.id = d.resolved_by WHERE d.id = ${id}
  `;
  return r ? serializeEquipmentDefect(r) : null;
}
async function getEquipmentAlertEmails(): Promise<string[]> {
  const rows = await sql`SELECT email FROM users WHERE active = TRUE AND (role = 'ADMIN' OR (role = 'MANAGER' AND 'equipment' = ANY(menu_access)))`;
  return rows.map((r: any) => r.email).filter(Boolean);
}
// Urgent email only when the crew say it's not safe to use. No crew names in the email.
async function notifyEquipmentDefect(d: any) {
  if (!d.unsafe) return;
  const where = [d.callSign || d.vehicleReg ? `Vehicle: ${[d.callSign, d.vehicleReg].filter(Boolean).join(" / ")}` : "", d.location ? `Location: ${d.location}` : ""].filter(Boolean);
  const lines = [
    `${d.equipmentType}${d.serial ? ` (serial / asset ${d.serial})` : ""}: ${d.description}`,
    "The crew say it is NOT safe to use.",
    d.takenOutOfUse ? "They say it has been taken out of use." : "They have NOT said it has been taken out of use.",
    ...where,
    d.photoCount ? `${d.photoCount} photo${d.photoCount === 1 ? "" : "s"} attached in Dynamo.` : "",
  ].filter(Boolean);
  const subject = `URGENT: Equipment not safe to use — ${d.equipmentType} (${d.ref})`;
  await sendAlertEmail(
    await getEquipmentAlertEmails(), subject,
    `${subject}\n\n${lines.join("\n")}\n\nPlease review it under Equipment → Equipment Defects in Dynamo.`,
    `<p><strong>${escapeHtml(subject)}</strong></p><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul><p>Please review it under Equipment → Equipment Defects in Dynamo.</p>`
  );
}
async function equipmentSummary() {
  const [r] = await sql`
    SELECT COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open,
           COUNT(*) FILTER (WHERE status <> 'RESOLVED' AND unsafe)::int AS unsafe_open,
           COUNT(*) FILTER (WHERE status = 'IN_REPAIR')::int AS in_repair,
           COUNT(*) FILTER (WHERE status = 'RESOLVED' AND resolved_at > now() - interval '30 days')::int AS resolved30,
           COUNT(*) FILTER (WHERE reported_at > now() - interval '7 days')::int AS reported7
    FROM equipment_defects
  `;
  return { open: r.open, unsafeOpen: r.unsafe_open, inRepair: r.in_repair, resolved30: r.resolved30, reported7: r.reported7 };
}


// ---------------------------------------------------------------------------
// INVOICING (31 Dec 2026, Darren): invoices from staff (crew on the rota) for
// the Frontline shifts and Events they've worked. Admins only. Dynamo builds
// each invoice from the rota for one crew member and any date range, using
// hourly rates set per rota (Frontline / Events) with optional per-grade rates.
// A shift or event can only be on one live invoice per person. Lines keep a
// copy of the date, times, hours and rate, so later rota edits don't change an
// invoice. Statuses: DRAFT -> APPROVED -> PAID, or CANCELLED (lines released).
// No bank details are stored. Invoices are financial records (kept 6 years for
// HMRC), so they are not anonymised with the crew list.
// ---------------------------------------------------------------------------
const INVOICE_ROTAS = ["FRONTLINE", "EVENTS"];
// Rate bands from the MES Frontline Rate Card (31 Dec 2026). Frontline is paid by
// the day the shift starts and whether it is a day or a night; Events / transfer
// work has one flat rate. A shift counts as a NIGHT if it starts at 17:00 or later,
// or before 05:00 (then it belongs to the evening before), UK time.
const INVOICE_BANDS: Record<string, string[]> = {
  FRONTLINE: ["WEEKDAY_DAY", "WEEKEND_DAY", "WEEKNIGHT", "WEEKEND_NIGHT"],
  EVENTS: ["ALL"],
};
const INVOICE_BAND_LABEL: Record<string, string> = {
  WEEKDAY_DAY: "Weekday day", WEEKEND_DAY: "Weekend day", WEEKNIGHT: "Weeknight (Mon–Thu)", WEEKEND_NIGHT: "Weekend night (Fri–Sun)", ALL: "Events / transfer",
};
const NIGHT_FROM_HOUR = 17;
const NIGHT_UNTIL_HOUR = 5;
// MES Rate Card (MES_Ratecard_3.pdf), loaded when the rates table is first created.
const MES_RATE_CARD: [string, string, string, number][] = [
  ["FRONTLINE", "WEEKDAY_DAY", "PARA", 30], ["FRONTLINE", "WEEKDAY_DAY", "NQP2", 25], ["FRONTLINE", "WEEKDAY_DAY", "NQP1", 20], ["FRONTLINE", "WEEKDAY_DAY", "TECH", 20], ["FRONTLINE", "WEEKDAY_DAY", "ECA", 16],
  ["FRONTLINE", "WEEKEND_DAY", "PARA", 32], ["FRONTLINE", "WEEKEND_DAY", "NQP2", 27], ["FRONTLINE", "WEEKEND_DAY", "NQP1", 22], ["FRONTLINE", "WEEKEND_DAY", "TECH", 22], ["FRONTLINE", "WEEKEND_DAY", "ECA", 17],
  ["FRONTLINE", "WEEKNIGHT", "PARA", 36], ["FRONTLINE", "WEEKNIGHT", "NQP2", 29], ["FRONTLINE", "WEEKNIGHT", "NQP1", 25], ["FRONTLINE", "WEEKNIGHT", "TECH", 25], ["FRONTLINE", "WEEKNIGHT", "ECA", 18],
  ["FRONTLINE", "WEEKEND_NIGHT", "PARA", 38], ["FRONTLINE", "WEEKEND_NIGHT", "NQP2", 31], ["FRONTLINE", "WEEKEND_NIGHT", "NQP1", 28], ["FRONTLINE", "WEEKEND_NIGHT", "TECH", 28], ["FRONTLINE", "WEEKEND_NIGHT", "ECA", 20],
  ["EVENTS", "ALL", "PARA", 25], ["EVENTS", "ALL", "NQP2", 25], ["EVENTS", "ALL", "NQP1", 25], ["EVENTS", "ALL", "TECH", 18], ["EVENTS", "ALL", "ECA", 14],
];
function frontlineBand(startAt: any): string {
  const d = new Date(startAt);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", hour12: false }).formatToParts(d).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let dow = days.indexOf(parts.weekday);
  const night = hour >= NIGHT_FROM_HOUR || hour < NIGHT_UNTIL_HOUR;
  if (hour < NIGHT_UNTIL_HOUR) dow = (dow + 6) % 7; // early hours belong to the evening before
  if (night) return dow >= 1 && dow <= 4 ? "WEEKNIGHT" : "WEEKEND_NIGHT"; // Mon–Thu nights / Fri–Sun nights
  return dow >= 1 && dow <= 5 ? "WEEKDAY_DAY" : "WEEKEND_DAY";
}
const INVOICE_STATUSES = ["DRAFT", "APPROVED", "PAID", "CANCELLED"];

async function ensureInvoiceSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS invoice_rates (
      id SERIAL PRIMARY KEY,
      rota TEXT NOT NULL,
      band TEXT NOT NULL DEFAULT 'ALL',
      grade TEXT NOT NULL,
      hourly_rate NUMERIC(8,2) NOT NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS invoice_rates_rota_band_grade ON invoice_rates (rota, band, grade)`;
  const [{ n: rateCount }] = await sql`SELECT COUNT(*)::int AS n FROM invoice_rates`;
  if (!rateCount) {
    for (const [rota, band, grade, rate] of MES_RATE_CARD) await sql`INSERT INTO invoice_rates (rota, band, grade, hourly_rate) VALUES (${rota}, ${band}, ${grade}, ${rate})`;
    console.log("Invoicing: pay rates loaded from the MES Rate Card.");
  }
  await sql`
    CREATE TABLE IF NOT EXISTS staff_invoices (
      id SERIAL PRIMARY KEY,
      number TEXT UNIQUE NOT NULL,
      crew_id INTEGER REFERENCES crew_members(id) ON DELETE SET NULL,
      crew_name TEXT NOT NULL,
      crew_grade TEXT,
      period_from DATE NOT NULL,
      period_to DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      notes TEXT,
      total NUMERIC(10,2) NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TIMESTAMPTZ,
      paid_on DATE,
      paid_reference TEXT,
      paid_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancelled_at TIMESTAMPTZ,
      cancel_reason TEXT
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS staff_invoice_lines (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL REFERENCES staff_invoices(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'WORK',
      source_key TEXT,
      crew_id INTEGER,
      rota TEXT,
      work_date DATE,
      description TEXT NOT NULL,
      start_at TIMESTAMPTZ,
      end_at TIMESTAMPTZ,
      hours NUMERIC(6,2),
      rate NUMERIC(8,2),
      amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      voided BOOLEAN NOT NULL DEFAULT FALSE,
      sort INTEGER NOT NULL DEFAULT 0
    )
  `;
  // A shift or event can only be on one live invoice for each person.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS staff_invoice_lines_once ON staff_invoice_lines (crew_id, source_key) WHERE source_key IS NOT NULL AND NOT voided`;
  await sql`CREATE INDEX IF NOT EXISTS staff_invoice_lines_invoice ON staff_invoice_lines (invoice_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS staff_invoice_events (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL REFERENCES staff_invoices(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      details TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS staff_invoice_events_invoice ON staff_invoice_events (invoice_id, at)`;
}

function money(n: any): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}
function ukTime(d: any): string {
  return new Date(d).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}
function ukDate(d: any): string {
  return new Date(d).toLocaleDateString("en-GB", { timeZone: "Europe/London" });
}
function isoDateOnly(v: any): string | null {
  const s = String(v ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T00:00:00Z").getTime()) ? s : null;
}

async function loadInvoiceRates() {
  const rows = (await sql`SELECT rota, band, grade, hourly_rate FROM invoice_rates ORDER BY rota, band, grade`) as any[];
  return rows.map((r) => ({ rota: r.rota, band: r.band, grade: r.grade, rate: money(r.hourly_rate) }));
}
function pickRate(rates: { rota: string; band: string; grade: string; rate: number }[], rota: string, band: string, grade: string | null): number | null {
  if (!grade) return null;
  const r = rates.find((x) => x.rota === rota && x.band === band && x.grade === grade);
  return r ? r.rate : null;
}

// Every Frontline shift and Event place a crew member worked in a date range,
// with hours, rate and amount, and whether it is already on a live invoice.
async function invoiceableWork(crewId: number, from: string, to: string) {
  const [crew] = await sql`SELECT id, name, grade FROM crew_members WHERE id = ${crewId}`;
  if (!crew) return null;
  const rates = await loadInvoiceRates();
  const shifts = (await sql`
    SELECT s.id, s.shift_date, s.start_at, s.end_at, s.call_sign, s.shift_type, s.area, s.status
    FROM rota_shifts s JOIN rota_shift_crew c ON c.shift_id = s.id
    WHERE c.crew_id = ${crewId} AND s.status IN ('CONFIRMED', 'COMPLETED') AND s.shift_date BETWEEN ${from} AND ${to}
    ORDER BY s.start_at`) as any[];
  const events = (await sql`
    SELECT DISTINCT ON (r.id) r.id, e.event_date, r.start_at, r.end_at, e.name, e.venue, r.label, e.status
    FROM rota_event_places p JOIN rota_event_resources r ON r.id = p.resource_id JOIN rota_events e ON e.id = r.event_id
    WHERE p.crew_id = ${crewId} AND e.status IN ('CONFIRMED', 'COMPLETED') AND e.event_date BETWEEN ${from} AND ${to}
    ORDER BY r.id`) as any[];
  const taken = new Map<string, string>();
  for (const t of (await sql`
    SELECT l.source_key, i.number FROM staff_invoice_lines l JOIN staff_invoices i ON i.id = l.invoice_id
    WHERE l.crew_id = ${crewId} AND l.source_key IS NOT NULL AND NOT l.voided`) as any[]) taken.set(t.source_key, t.number);
  const now = Date.now();
  const items: any[] = [];
  const add = (rota: string, key: string, date: any, start: any, end: any, description: string) => {
    const hours = money((new Date(end).getTime() - new Date(start).getTime()) / 3600000);
    const band = rota === "FRONTLINE" ? frontlineBand(start) : "ALL";
    const rate = pickRate(rates, rota, band, crew.grade || null);
    items.push({
      sourceKey: key, rota, band, bandLabel: INVOICE_BAND_LABEL[band], workDate: toDateStr(date), startAt: start, endAt: end,
      description, hours, rate, amount: rate == null ? null : money(hours * rate),
      notWorkedYet: new Date(end).getTime() > now,
      onInvoice: taken.get(key) || null,
    });
  };
  for (const s of shifts) {
    const bits = ["Frontline", s.shift_type === "CORE" ? "Core" : s.shift_type === "SHORT" ? "Short" : s.shift_type === "AD_HOC" ? "Ad-hoc" : s.shift_type, s.call_sign, s.area].filter(Boolean);
    add("FRONTLINE", `F:${s.id}`, s.shift_date, s.start_at, s.end_at, `${bits.join(" · ")} ${ukTime(s.start_at)}–${ukTime(s.end_at)} (${INVOICE_BAND_LABEL[frontlineBand(s.start_at)]})`);
  }
  for (const e of events) {
    const bits = ["Event", e.name, e.label, e.venue].filter(Boolean);
    add("EVENTS", `E:${e.id}`, e.event_date, e.start_at, e.end_at, `${bits.join(" · ")} ${ukTime(e.start_at)}–${ukTime(e.end_at)}`);
  }
  items.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
  return { crew: { id: crew.id, name: crew.name, grade: crew.grade || null }, items };
}

async function logInvoiceEvent(invoiceId: number, auth: any, action: string, details: string) {
  await sql`INSERT INTO staff_invoice_events (invoice_id, action, details, actor_id, actor_name) VALUES (${invoiceId}, ${action}, ${details}, ${auth?.sub || null}, ${auth?.name || null})`;
}
async function recalcInvoiceTotal(invoiceId: number) {
  await sql`UPDATE staff_invoices SET total = COALESCE((SELECT SUM(amount) FROM staff_invoice_lines WHERE invoice_id = ${invoiceId} AND NOT voided), 0), updated_at = now() WHERE id = ${invoiceId}`;
}
function serializeInvoice(r: any) {
  return {
    id: r.id, number: r.number, crewId: r.crew_id, crewName: r.crew_name, crewGrade: r.crew_grade,
    periodFrom: toDateStr(r.period_from), periodTo: toDateStr(r.period_to), status: r.status, notes: r.notes,
    total: money(r.total), createdAt: r.created_at, createdByName: r.created_by_name || null, updatedAt: r.updated_at,
    approvedAt: r.approved_at, approvedByName: r.approved_by_name || null,
    paidOn: toDateStr(r.paid_on), paidReference: r.paid_reference, paidByName: r.paid_by_name || null,
    cancelledAt: r.cancelled_at, cancelReason: r.cancel_reason,
  };
}
function serializeInvoiceLine(l: any) {
  return {
    id: l.id, kind: l.kind, sourceKey: l.source_key, rota: l.rota, workDate: toDateStr(l.work_date), description: l.description,
    startAt: l.start_at, endAt: l.end_at, hours: l.hours == null ? null : Number(l.hours), rate: l.rate == null ? null : money(l.rate),
    amount: money(l.amount), voided: l.voided,
  };
}
async function loadInvoice(id: number) {
  const [r] = await sql`
    SELECT i.*, c.name AS created_by_name, a.name AS approved_by_name, p.name AS paid_by_name
    FROM staff_invoices i LEFT JOIN users c ON c.id = i.created_by LEFT JOIN users a ON a.id = i.approved_by LEFT JOIN users p ON p.id = i.paid_by
    WHERE i.id = ${id}`;
  if (!r) return null;
  // A cancelled invoice still shows the lines it had (they are released for other invoices).
  const lines = (await sql`SELECT * FROM staff_invoice_lines WHERE invoice_id = ${id} AND (NOT voided OR ${r.status} = 'CANCELLED') ORDER BY sort, work_date NULLS LAST, start_at NULLS LAST, id`) as any[];
  const history = (await sql`SELECT action, details, actor_name, at FROM staff_invoice_events WHERE invoice_id = ${id} ORDER BY at DESC, id DESC`) as any[];
  return { ...serializeInvoice(r), lines: lines.map(serializeInvoiceLine), history: history.map((h) => ({ action: h.action, details: h.details, actorName: h.actor_name, at: h.at })) };
}

async function buildStaffInvoicePdf(inv: any): Promise<Uint8Array> {
  const doc = new PDFDocument({ size: "A4", margins: { top: 50, bottom: 60, left: 50, right: 50 }, info: { Title: `Invoice ${inv.number}`, Author: PRIVACY.controller } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
  const fonts = pdfFontPaths();
  if (fonts) { doc.registerFont("R", fonts.regular); doc.registerFont("B", fonts.bold); }
  else { doc.registerFont("R", "Helvetica"); doc.registerFont("B", "Helvetica-Bold"); }
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const gbp = (n: any) => "£" + money(n).toFixed(2);
  doc.font("B").fontSize(20).text("INVOICE", left, 50);
  doc.font("R").fontSize(10).fillColor("#555").text(`${inv.number}${inv.status === "CANCELLED" ? "  ·  CANCELLED" : ""}`, left, 76);
  doc.fillColor("#000");
  const col2 = left + width / 2;
  let y = 105;
  doc.font("B").fontSize(10).text("From", left, y); doc.text("To", col2, y);
  doc.font("R").text(`${inv.crewName}${inv.crewGrade ? ` (${inv.crewGrade})` : ""}`, left, y + 14, { width: width / 2 - 10 });
  doc.text(PRIVACY.controller, col2, y + 14, { width: width / 2 });
  y += 48;
  doc.font("B").text("Period", left, y); doc.text("Status", col2, y);
  doc.font("R").text(`${fmtDocDate(inv.periodFrom)} to ${fmtDocDate(inv.periodTo)}`, left, y + 14);
  const statusText = inv.status === "PAID" ? `Paid ${inv.paidOn ? fmtDocDate(inv.paidOn) : ""}${inv.paidReference ? ` (ref ${inv.paidReference})` : ""}`
    : inv.status === "APPROVED" ? `Approved ${inv.approvedAt ? fmtDocDate(inv.approvedAt) : ""}` : inv.status === "CANCELLED" ? "Cancelled" : "Draft";
  doc.text(statusText, col2, y + 14);
  y += 46;
  const cols = [
    { t: "Date", w: 70 }, { t: "Details", w: width - 70 - 50 - 60 - 70 }, { t: "Hours", w: 50, r: true }, { t: "Rate", w: 60, r: true }, { t: "Amount", w: 70, r: true },
  ];
  const row = (vals: string[], bold = false, fill?: string) => {
    doc.font(bold ? "B" : "R").fontSize(9);
    const h = Math.max(...vals.map((v, i) => doc.heightOfString(v, { width: cols[i].w - 8 }))) + 8;
    if (y + h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); y = doc.page.margins.top; }
    if (fill) doc.rect(left, y, width, h).fill(fill).fillColor("#000");
    let x = left;
    vals.forEach((v, i) => { doc.text(v, x + 4, y + 4, { width: cols[i].w - 8, align: (cols[i] as any).r ? "right" : "left" }); x += cols[i].w; });
    y += h;
    doc.moveTo(left, y).lineTo(left + width, y).strokeColor("#ccc").lineWidth(0.5).stroke();
  };
  row(cols.map((c) => c.t), true, "#f2f2f2");
  for (const l of inv.lines) {
    row([l.workDate ? ukDate(l.workDate + "T12:00:00Z") : "", l.description, l.hours == null ? "" : Number(l.hours).toFixed(2), l.rate == null ? "" : gbp(l.rate), gbp(l.amount)]);
  }
  y += 6;
  doc.font("B").fontSize(11).text(`Total  ${gbp(inv.total)}`, left, y, { width, align: "right" });
  y += 24;
  if (inv.notes) { doc.font("R").fontSize(9).fillColor("#333").text(`Notes: ${inv.notes}`, left, y, { width }); }
  doc.font("R").fontSize(8).fillColor("#777").text(`Prepared in Dynamo from the rota · ${fmtDocDateTime(new Date())}`, left, doc.page.height - 45, { width, align: "center" });
  doc.end();
  await done;
  return new Uint8Array(Buffer.concat(chunks));
}

async function handleInvoiceRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/invoicing")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (auth.role !== "ADMIN") return json({ error: "Invoicing is for admins only." }, 403);

  if (path === "/api/invoicing/rates" && method === "GET") {
    return json(await loadInvoiceRates());
  }
  if (path === "/api/invoicing/rates" && method === "PUT") {
    const body = await req.json().catch(() => ({}));
    const list = Array.isArray(body.rates) ? body.rates : [];
    const clean: { rota: string; band: string; grade: string; rate: number }[] = [];
    for (const r of list) {
      const rota = String(r?.rota || "").toUpperCase();
      const band = String(r?.band || "").toUpperCase();
      const grade = String(r?.grade || "").toUpperCase();
      if (!INVOICE_ROTAS.includes(rota) || !(INVOICE_BANDS[rota] || []).includes(band)) return json({ error: "Each rate needs a rota and a day/night band." }, 400);
      if (!ROTA_GRADES.includes(grade)) return json({ error: `Unknown grade ${grade}.` }, 400);
      if (r?.rate === "" || r?.rate == null) continue;
      const rate = Number(r.rate);
      if (!isFinite(rate) || rate < 0 || rate > 1000) return json({ error: "Hourly rates must be between £0 and £1,000." }, 400);
      if (clean.some((c) => c.rota === rota && c.band === band && c.grade === grade)) return json({ error: "The same rate appears twice." }, 400);
      clean.push({ rota, band, grade, rate: money(rate) });
    }
    const before = await loadInvoiceRates();
    await sql.begin(async (tx: any) => {
      await tx`DELETE FROM invoice_rates`;
      for (const c of clean) await tx`INSERT INTO invoice_rates (rota, band, grade, hourly_rate, updated_by) VALUES (${c.rota}, ${c.band}, ${c.grade}, ${c.rate}, ${auth.sub})`;
    });
    const key = (r: any) => `${r.rota}/${r.band}/${r.grade}`;
    const b = new Map(before.map((r) => [key(r), r.rate])), a = new Map(clean.map((r) => [key(r), r.rate]));
    const diffs = [...new Set([...b.keys(), ...a.keys()])].filter((k) => b.get(k) !== a.get(k))
      .map((k) => `${k}: ${b.has(k) ? "£" + b.get(k)!.toFixed(2) : "none"} → ${a.has(k) ? "£" + a.get(k)!.toFixed(2) : "none"}`);
    if (diffs.length) writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "INVOICE_RATES_CHANGED", section: "invoicing", recordType: "invoice_rates", details: diffs.join("; ").slice(0, 4000) });
    return json(await loadInvoiceRates());
  }

  if (path === "/api/invoicing/preview" && method === "GET") {
    const crewId = Number(url.searchParams.get("crewId"));
    const from = isoDateOnly(url.searchParams.get("from"));
    const to = isoDateOnly(url.searchParams.get("to"));
    if (!crewId || !from || !to) return json({ error: "Choose a crew member and a date range." }, 400);
    if (from > to) return json({ error: "The start date is after the end date." }, 400);
    const work = await invoiceableWork(crewId, from, to);
    if (!work) return json({ error: "Crew member not found." }, 404);
    return json(work);
  }

  if (path === "/api/invoicing/invoices" && method === "GET") {
    const status = url.searchParams.get("status");
    const rows = await sql`
      SELECT i.*, c.name AS created_by_name FROM staff_invoices i LEFT JOIN users c ON c.id = i.created_by
      WHERE (${status}::text IS NULL OR i.status = ${status ?? ""})
      ORDER BY i.id DESC`;
    return json((rows as any[]).map(serializeInvoice));
  }

  if (path === "/api/invoicing/invoices" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const crewId = Number(body.crewId);
    const from = isoDateOnly(body.from);
    const to = isoDateOnly(body.to);
    if (!crewId || !from || !to) return json({ error: "Choose a crew member and a date range." }, 400);
    if (from > to) return json({ error: "The start date is after the end date." }, 400);
    const keys: string[] = Array.isArray(body.sourceKeys) ? body.sourceKeys.map(String) : [];
    const extras = (Array.isArray(body.extras) ? body.extras : [])
      .map((e: any) => ({ description: cleanText(e?.description, 200), amount: Number(e?.amount) }))
      .filter((e: any) => e.description || e.amount);
    for (const e of extras) {
      if (!e.description) return json({ error: "Each extra line needs a description." }, 400);
      if (!isFinite(e.amount) || Math.abs(e.amount) > 100000) return json({ error: "Each extra line needs an amount (use a minus for a deduction)." }, 400);
    }
    const work = await invoiceableWork(crewId, from, to);
    if (!work) return json({ error: "Crew member not found." }, 404);
    const chosen = work.items.filter((w) => keys.includes(w.sourceKey));
    if (chosen.length !== keys.length) return json({ error: "Some of the chosen shifts are no longer on the rota for this person and period. Refresh and try again." }, 409);
    for (const w of chosen) {
      if (w.onInvoice) return json({ error: `${w.description} on ${w.workDate} is already on invoice ${w.onInvoice}.` }, 409);
      if (w.notWorkedYet) return json({ error: `${w.description} on ${w.workDate} hasn't finished yet.` }, 400);
      if (w.rate == null) return json({ error: work.crew.grade ? `There's no ${w.bandLabel} rate for ${work.crew.grade}. Set it under Pay rates first.` : `${work.crew.name} has no grade on the crew list, so no rate can be chosen. Add their grade first.` }, 400);
    }
    if (!chosen.length && !extras.length) return json({ error: "Pick at least one shift or add a line." }, 400);
    let created: any;
    try {
      created = await sql.begin(async (tx: any) => {
        await tx`LOCK TABLE staff_invoices IN SHARE ROW EXCLUSIVE MODE`;
        const [m] = await tx`SELECT COALESCE(MAX(CAST(SUBSTRING(number FROM 5) AS INT)), 0) + 1 AS n FROM staff_invoices WHERE number ~ '^STF-[0-9]+$'`;
        const number = `STF-${String(m.n).padStart(4, "0")}`;
        const [inv] = await tx`
          INSERT INTO staff_invoices (number, crew_id, crew_name, crew_grade, period_from, period_to, notes, created_by)
          VALUES (${number}, ${crewId}, ${work.crew.name}, ${work.crew.grade}, ${from}, ${to}, ${cleanText(body.notes, 1000)}, ${auth.sub})
          RETURNING id, number`;
        let sort = 0;
        for (const w of chosen) {
          await tx`INSERT INTO staff_invoice_lines (invoice_id, kind, source_key, crew_id, rota, work_date, description, start_at, end_at, hours, rate, amount, sort)
            VALUES (${inv.id}, 'WORK', ${w.sourceKey}, ${crewId}, ${w.rota}, ${w.workDate}, ${w.description}, ${w.startAt}, ${w.endAt}, ${w.hours}, ${w.rate}, ${w.amount}, ${sort++})`;
        }
        for (const e of extras) {
          await tx`INSERT INTO staff_invoice_lines (invoice_id, kind, crew_id, description, amount, sort) VALUES (${inv.id}, 'EXTRA', ${crewId}, ${e.description}, ${money(e.amount)}, ${1000 + sort++})`;
        }
        return inv;
      });
    } catch (err: any) {
      if (String(err?.message || err).includes("staff_invoice_lines_once")) return json({ error: "One of those shifts was just put on another invoice. Refresh and try again." }, 409);
      throw err;
    }
    await recalcInvoiceTotal(created.id);
    const inv = await loadInvoice(created.id);
    await logInvoiceEvent(created.id, auth, "CREATED", `Draft created for ${work.crew.name}, ${from} to ${to}: ${chosen.length} shift${chosen.length === 1 ? "" : "s"}${extras.length ? ` and ${extras.length} extra line${extras.length === 1 ? "" : "s"}` : ""}, total £${inv!.total.toFixed(2)}`);
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "INVOICE_CREATED", section: "invoicing", recordType: "staff_invoice", recordId: String(created.id), details: created.number });
    return json(await loadInvoice(created.id), 201);
  }

  const m = path.match(/^\/api\/invoicing\/invoices\/(\d+)(?:\/(pdf|approve|unapprove|paid|cancel|lines))?(?:\/(\d+))?$/);
  if (!m) return json({ error: "Not found" }, 404);
  const id = Number(m[1]);
  const sub = m[2] || "";
  const inv = await loadInvoice(id);
  if (!inv) return json({ error: "Invoice not found." }, 404);

  if (!sub && method === "GET") return json(inv);

  if (sub === "pdf" && method === "GET") {
    const buf = await buildStaffInvoicePdf(inv);
    await logInvoiceEvent(id, auth, "PDF", "PDF downloaded");
    return new Response(buf, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${inv.number}.pdf"` } });
  }

  if (!sub && method === "PUT") {
    if (inv.status !== "DRAFT") return json({ error: "Only draft invoices can be changed. Move it back to draft first." }, 400);
    const body = await req.json().catch(() => ({}));
    const changes: string[] = [];
    if (body.notes !== undefined) {
      const notes = cleanText(body.notes, 1000);
      if ((notes || "") !== (inv.notes || "")) { await sql`UPDATE staff_invoices SET notes = ${notes} WHERE id = ${id}`; changes.push("Notes updated"); }
    }
    for (const ed of Array.isArray(body.lines) ? body.lines : []) {
      const line = inv.lines.find((l: any) => l.id === Number(ed?.id));
      if (!line) continue;
      if (ed.remove) {
        await sql`DELETE FROM staff_invoice_lines WHERE id = ${line.id}`;
        changes.push(`Removed: ${line.description}${line.workDate ? ` (${line.workDate})` : ""}, £${line.amount.toFixed(2)}`);
        continue;
      }
      if (line.kind === "WORK") {
        const hours = ed.hours !== undefined ? Number(ed.hours) : line.hours;
        const rate = ed.rate !== undefined ? Number(ed.rate) : line.rate;
        if (!isFinite(hours) || hours < 0 || hours > 48) return json({ error: "Hours must be between 0 and 48." }, 400);
        if (!isFinite(rate) || rate < 0 || rate > 1000) return json({ error: "Rates must be between £0 and £1,000." }, 400);
        if (money(hours) !== line.hours || money(rate) !== line.rate) {
          await sql`UPDATE staff_invoice_lines SET hours = ${money(hours)}, rate = ${money(rate)}, amount = ${money(hours * rate)} WHERE id = ${line.id}`;
          changes.push(`${line.description} (${line.workDate}): ${line.hours}h × £${line.rate?.toFixed(2)} → ${money(hours)}h × £${money(rate).toFixed(2)}`);
        }
      } else {
        const desc = ed.description !== undefined ? cleanText(ed.description, 200) : line.description;
        const amount = ed.amount !== undefined ? Number(ed.amount) : line.amount;
        if (!desc) return json({ error: "Each extra line needs a description." }, 400);
        if (!isFinite(amount) || Math.abs(amount) > 100000) return json({ error: "Each extra line needs an amount." }, 400);
        if (desc !== line.description || money(amount) !== line.amount) {
          await sql`UPDATE staff_invoice_lines SET description = ${desc}, amount = ${money(amount)} WHERE id = ${line.id}`;
          changes.push(`Extra line: ${line.description} £${line.amount.toFixed(2)} → ${desc} £${money(amount).toFixed(2)}`);
        }
      }
    }
    for (const e of Array.isArray(body.addExtras) ? body.addExtras : []) {
      const desc = cleanText(e?.description, 200);
      const amount = Number(e?.amount);
      if (!desc && !amount) continue;
      if (!desc || !isFinite(amount) || Math.abs(amount) > 100000) return json({ error: "Each extra line needs a description and an amount." }, 400);
      await sql`INSERT INTO staff_invoice_lines (invoice_id, kind, crew_id, description, amount, sort) VALUES (${id}, 'EXTRA', ${inv.crewId}, ${desc}, ${money(amount)}, 2000)`;
      changes.push(`Extra line added: ${desc} £${money(amount).toFixed(2)}`);
    }
    if (changes.length) {
      await recalcInvoiceTotal(id);
      const after = await loadInvoice(id);
      await logInvoiceEvent(id, auth, "EDITED", changes.join("; ") + ` (total £${after!.total.toFixed(2)})`);
    }
    return json(await loadInvoice(id));
  }

  if (sub === "approve" && method === "POST") {
    if (inv.status !== "DRAFT") return json({ error: "Only a draft invoice can be approved." }, 400);
    if (!inv.lines.length) return json({ error: "This invoice has no lines." }, 400);
    await sql`UPDATE staff_invoices SET status = 'APPROVED', approved_by = ${auth.sub}, approved_at = now(), updated_at = now() WHERE id = ${id}`;
    await logInvoiceEvent(id, auth, "APPROVED", `Approved, total £${inv.total.toFixed(2)}`);
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "INVOICE_APPROVED", section: "invoicing", recordType: "staff_invoice", recordId: String(id), details: inv.number });
    return json(await loadInvoice(id));
  }
  if (sub === "unapprove" && method === "POST") {
    if (inv.status !== "APPROVED") return json({ error: "Only an approved, unpaid invoice can go back to draft." }, 400);
    await sql`UPDATE staff_invoices SET status = 'DRAFT', approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = ${id}`;
    await logInvoiceEvent(id, auth, "BACK_TO_DRAFT", "Moved back to draft");
    return json(await loadInvoice(id));
  }
  if (sub === "paid" && method === "POST") {
    if (inv.status !== "APPROVED") return json({ error: "Approve the invoice before marking it paid." }, 400);
    const body = await req.json().catch(() => ({}));
    const paidOn = isoDateOnly(body.paidOn);
    if (!paidOn) return json({ error: "Enter the date it was paid." }, 400);
    const ref = cleanText(body.reference, 100);
    await sql`UPDATE staff_invoices SET status = 'PAID', paid_on = ${paidOn}, paid_reference = ${ref}, paid_by = ${auth.sub}, updated_at = now() WHERE id = ${id}`;
    await logInvoiceEvent(id, auth, "PAID", `Marked paid on ${paidOn}${ref ? ` (ref ${ref})` : ""}, £${inv.total.toFixed(2)}`);
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "INVOICE_PAID", section: "invoicing", recordType: "staff_invoice", recordId: String(id), details: inv.number });
    return json(await loadInvoice(id));
  }
  if (sub === "cancel" && method === "POST") {
    if (!["DRAFT", "APPROVED"].includes(inv.status)) return json({ error: "Paid invoices can't be cancelled." }, 400);
    const body = await req.json().catch(() => ({}));
    const reason = cleanText(body.reason, 500);
    if (!reason || reason.length < 5) return json({ error: "Give a reason for cancelling (at least 5 characters)." }, 400);
    await sql.begin(async (tx: any) => {
      await tx`UPDATE staff_invoice_lines SET voided = TRUE WHERE invoice_id = ${id}`;
      await tx`UPDATE staff_invoices SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = ${reason}, updated_at = now() WHERE id = ${id}`;
    });
    await logInvoiceEvent(id, auth, "CANCELLED", `Cancelled: ${reason}. Its shifts can go on a new invoice.`);
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "INVOICE_CANCELLED", section: "invoicing", recordType: "staff_invoice", recordId: String(id), details: `${inv.number}: ${reason}` });
    return json(await loadInvoice(id));
  }
  return json({ error: "Not found" }, 404);
}


// ---- Risk Register (21 Dec 2026, Darren) ----
// Under Incident Reporting (section "safety"). Columns match MES's existing
// register (MES_Risk_Register_2026.xlsx): score = likelihood × consequence,
// rating High ≥15, Medium ≥8, Low <8 (blank = "Score TBC"). Any manager with
// the section can add and edit; every change is kept in risk_register_events.
// Risks are archived, never deleted. Spreadsheet import with a preview; the
// file is read in memory and not kept.
const RISK_ACTIONS = ["Treat", "Tolerate", "Transfer", "Terminate"];
async function ensureRiskSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS risk_register (
      id SERIAL PRIMARY KEY,
      ref TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      date_raised DATE,
      category TEXT,
      source TEXT,
      likelihood INTEGER,
      consequence INTEGER,
      residual_likelihood INTEGER,
      residual_consequence INTEGER,
      owner TEXT,
      status TEXT,
      time_frame TEXT,
      prevention_controls TEXT,
      mitigation_controls TEXT,
      action TEXT,
      notes TEXT,
      review_date DATE,
      archived_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS risk_register_events (
      id SERIAL PRIMARY KEY,
      risk_id INTEGER NOT NULL REFERENCES risk_register(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      details TEXT,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS risk_register_events_risk ON risk_register_events (risk_id, at)`;
}
function riskRating(score: number | null) {
  if (score == null) return null;
  return score >= 15 ? "High" : score >= 8 ? "Medium" : "Low";
}
function riskScore(l: any, c: any) {
  return Number.isInteger(l) && Number.isInteger(c) ? l * c : null;
}
function serializeRisk(r: any) {
  const score = riskScore(r.likelihood, r.consequence);
  const residualScore = riskScore(r.residual_likelihood, r.residual_consequence);
  return {
    id: r.id, ref: r.ref, description: r.description, dateRaised: r.date_raised ? toDateStr(r.date_raised) : null,
    category: r.category, source: r.source,
    likelihood: r.likelihood, consequence: r.consequence, score, rating: riskRating(score),
    residualLikelihood: r.residual_likelihood, residualConsequence: r.residual_consequence,
    residualScore, residualRating: riskRating(residualScore),
    owner: r.owner, status: r.status, timeFrame: r.time_frame,
    preventionControls: r.prevention_controls, mitigationControls: r.mitigation_controls,
    action: r.action, notes: r.notes, reviewDate: r.review_date ? toDateStr(r.review_date) : null,
    archived: !!r.archived_at, archivedAt: r.archived_at,
    createdAt: r.created_at, createdByName: r.created_by_name ?? null,
    updatedAt: r.updated_at, updatedByName: r.updated_by_name ?? null,
  };
}
const RISK_FIELDS: [string, string, string][] = [
  // [body key, column, label]
  ["ref", "ref", "Risk ID"], ["description", "description", "Risk description"], ["dateRaised", "date_raised", "Date raised"],
  ["category", "category", "Category"], ["source", "source", "Source"],
  ["likelihood", "likelihood", "Likelihood"], ["consequence", "consequence", "Consequence"],
  ["residualLikelihood", "residual_likelihood", "Residual likelihood"], ["residualConsequence", "residual_consequence", "Residual consequence"],
  ["owner", "owner", "Owner"], ["status", "status", "Status"], ["timeFrame", "time_frame", "Time frame"],
  ["preventionControls", "prevention_controls", "Prevention controls"], ["mitigationControls", "mitigation_controls", "Mitigation controls"],
  ["action", "action", "Action"], ["notes", "notes", "Notes"], ["reviewDate", "review_date", "Review date"],
];
const RISK_SCORE_KEYS = ["likelihood", "consequence", "residualLikelihood", "residualConsequence"];
const RISK_DATE_KEYS = ["dateRaised", "reviewDate"];
const RISK_LONG_KEYS = ["description", "preventionControls", "mitigationControls", "notes"];
// Turns form/import values into column values; returns an error message or the row.
function cleanRiskInput(b: any): { error?: string; row?: Record<string, any> } {
  const row: Record<string, any> = {};
  for (const [key, col, label] of RISK_FIELDS) {
    const v = b[key];
    if (RISK_SCORE_KEYS.includes(key)) {
      if (v === null || v === undefined || v === "") { row[col] = null; continue; }
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 5) return { error: `${label} must be a whole number from 1 to 5.` };
      row[col] = n;
    } else if (RISK_DATE_KEYS.includes(key)) {
      row[col] = cleanDate(v);
      if (v && !row[col]) return { error: `${label} isn't a valid date.` };
    } else if (key === "action") {
      const t = cleanText(v, 40);
      row[col] = t ? (RISK_ACTIONS.find((a) => a.toLowerCase() === t.toLowerCase()) || t) : null;
    } else {
      row[col] = cleanText(v, RISK_LONG_KEYS.includes(key) ? 4000 : key === "ref" ? 30 : 200);
    }
  }
  if (!row.ref) return { error: "Enter a Risk ID." };
  if (!row.description) return { error: "Describe the risk." };
  return { row };
}
async function logRisk(riskId: number, auth: any, action: string, details: string) {
  await sql`INSERT INTO risk_register_events (risk_id, action, details, actor_id, actor_name) VALUES (${riskId}, ${action}, ${details}, ${auth?.sub || null}, ${auth?.name || null})`;
}
function riskDisplay(col: string, v: any) {
  if (v === null || v === undefined || v === "") return "blank";
  if (v instanceof Date) return toDateStr(v) || "blank";
  return String(v);
}
// Import: find the header row (Risk ID / Risk Description) and read each risk.
function riskDateFrom(v: any): string | null {
  if (v == null || v === "") return null;
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const t = String(v).trim();
  const m = t.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const iso = `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    return cleanDate(iso);
  }
  return cleanDate(t);
}
function planRiskImport(bytes: Uint8Array, isCsv: boolean, existing: Set<string>) {
  let rows: any[][] = [];
  if (isCsv) rows = parseCsv(new TextDecoder("utf-8").decode(bytes));
  else {
    const sheets = readXlsx(bytes);
    const pick = sheets.find((sh) => /risk\s*register/i.test(sh.name)) || sheets.find((sh) => sh.rows.slice(0, 15).some((r) => r.some((c) => /risk\s*id/i.test(String(c ?? ""))))) || sheets[0];
    rows = pick ? pick.rows : [];
  }
  const norm = (v: any) => String(v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const headerIdx = rows.slice(0, 15).findIndex((r) => r.some((c) => norm(c) === "riskid") && r.some((c) => /description/.test(norm(c))));
  if (headerIdx < 0) throw new Error("Couldn't find the header row. The sheet needs a 'Risk ID' and a 'Risk Description' column.");
  const head = rows[headerIdx].map(norm);
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const map: Record<string, number> = {
    ref: col("riskid", "id", "ref"), description: col("riskdescription", "description", "risk"),
    dateRaised: col("dateraised", "dateidentified", "date"), category: col("category"), source: col("source"),
    likelihood: col("likelihood", "likelihood15"), consequence: col("consequence", "consequence15", "impact", "impact15"),
    residualLikelihood: col("residuallikelihood"), residualConsequence: col("residualconsequence", "residualimpact"),
    owner: col("owner", "riskowner"), status: col("status"), timeFrame: col("timeframe"),
    preventionControls: col("preventioncontrols", "prevention"), mitigationControls: col("mitigationcontrols", "mitigation", "controls"),
    action: col("action", "response"), notes: col("notes", "comments"), reviewDate: col("reviewdate", "nextreview"),
  };
  const toAdd: any[] = []; const skipped: { row: number; ref: string | null; reason: string }[] = [];
  const seen = new Set<string>();
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const get = (k: string) => (map[k] >= 0 ? r[map[k]] : null);
    if (!r.some((c) => c != null && String(c).trim() !== "")) continue;
    const b: any = {};
    for (const k of Object.keys(map)) b[k] = get(k);
    b.ref = b.ref == null ? null : String(typeof b.ref === "number" ? Math.round(b.ref) : b.ref).trim();
    for (const k of RISK_DATE_KEYS) b[k] = riskDateFrom(b[k]);
    for (const k of RISK_SCORE_KEYS) { const n = Number(b[k]); b[k] = b[k] == null || b[k] === "" ? null : (Number.isInteger(n) && n >= 1 && n <= 5 ? n : "bad"); }
    if (!b.ref && !b.description) continue;
    if (!b.ref) { skipped.push({ row: i + 1, ref: null, reason: "No Risk ID" }); continue; }
    if (existing.has(b.ref.toLowerCase())) { skipped.push({ row: i + 1, ref: b.ref, reason: "Already in Dynamo" }); continue; }
    if (seen.has(b.ref.toLowerCase())) { skipped.push({ row: i + 1, ref: b.ref, reason: "Risk ID appears twice in the file" }); continue; }
    const bad = RISK_SCORE_KEYS.filter((k) => b[k] === "bad");
    if (bad.length) { skipped.push({ row: i + 1, ref: b.ref, reason: "A likelihood or consequence isn't 1–5" }); continue; }
    const c = cleanRiskInput(b);
    if (c.error) { skipped.push({ row: i + 1, ref: b.ref, reason: c.error }); continue; }
    seen.add(b.ref.toLowerCase());
    toAdd.push(serializeRisk({ ...c.row, id: null }));
  }
  const missing = Object.entries(map).filter(([, v]) => v < 0).map(([k]) => RISK_FIELDS.find((f) => f[0] === k)?.[2] || k);
  return { toAdd, skipped, missingColumns: missing };
}
async function riskRow(id: number) {
  const [r] = await sql`
    SELECT r.*, c.name AS created_by_name, u.name AS updated_by_name FROM risk_register r
    LEFT JOIN users c ON c.id = r.created_by LEFT JOIN users u ON u.id = r.updated_by WHERE r.id = ${id}`;
  return r;
}
async function handleRiskRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/risks")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/risks" && method === "GET") {
    const rows = await sql`
      SELECT r.*, c.name AS created_by_name, u.name AS updated_by_name FROM risk_register r
      LEFT JOIN users c ON c.id = r.created_by LEFT JOIN users u ON u.id = r.updated_by
      ORDER BY (r.archived_at IS NOT NULL), (CASE WHEN r.ref ~ '^[0-9]+$' THEN r.ref::numeric END) NULLS LAST, r.ref`;
    return json((rows as any[]).map(serializeRisk));
  }
  if (path === "/api/risks/next-ref" && method === "GET") {
    const [m] = await sql`SELECT COALESCE(MAX(ref::int), 0) + 1 AS n FROM risk_register WHERE ref ~ '^[0-9]{1,9}$'`;
    return json({ ref: String(m.n) });
  }
  if (path === "/api/risks" && method === "POST") {
    const c = cleanRiskInput(await req.json().catch(() => ({})));
    if (c.error) return json({ error: c.error }, 400);
    const r0 = c.row!;
    const [dup] = await sql`SELECT id FROM risk_register WHERE lower(ref) = lower(${r0.ref})`;
    if (dup) return json({ error: `Risk ID ${r0.ref} is already used.` }, 400);
    const [row] = await sql`
      INSERT INTO risk_register (ref, description, date_raised, category, source, likelihood, consequence, residual_likelihood, residual_consequence,
        owner, status, time_frame, prevention_controls, mitigation_controls, action, notes, review_date, created_by, updated_by)
      VALUES (${r0.ref}, ${r0.description}, ${r0.date_raised}, ${r0.category}, ${r0.source}, ${r0.likelihood}, ${r0.consequence}, ${r0.residual_likelihood}, ${r0.residual_consequence},
        ${r0.owner}, ${r0.status}, ${r0.time_frame}, ${r0.prevention_controls}, ${r0.mitigation_controls}, ${r0.action}, ${r0.notes}, ${r0.review_date}, ${auth.sub}, ${auth.sub})
      RETURNING id`;
    await logRisk(row.id, auth, "CREATED", `Risk ${r0.ref} added by ${auth.name}`);
    return json(serializeRisk(await riskRow(row.id)), 201);
  }
  if (path === "/api/risks/import" && method === "POST") {
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") return json({ error: "Choose the spreadsheet (.xlsx or .csv) to import." }, 400);
    if (file.size > 5 * 1024 * 1024) return json({ error: "That file is too large (5 MB maximum)." }, 400);
    const fname = String(file.name || "");
    if (!/\.(xlsx|csv)$/i.test(fname)) return json({ error: "Please choose an Excel .xlsx or a .csv file." }, 400);
    const existing = new Set(((await sql`SELECT lower(ref) AS r FROM risk_register`) as any[]).map((x) => x.r));
    let plan: any;
    try { plan = planRiskImport(new Uint8Array(await file.arrayBuffer()), /\.csv$/i.test(fname), existing); }
    catch (e: any) { return json({ error: e?.message?.startsWith("Couldn't") || e?.message?.includes("too large") ? e.message : "That file couldn't be read. Save it as .xlsx or .csv and try again." }, 400); }
    if (url.searchParams.get("preview") === "1") return json({ preview: true, ...plan });
    if (!plan.toAdd.length) return json({ error: "There are no new risks to add." }, 400);
    await sql.begin(async (tx: any) => {
      for (const r of plan.toAdd) {
        const [row] = await tx`
          INSERT INTO risk_register (ref, description, date_raised, category, source, likelihood, consequence, residual_likelihood, residual_consequence,
            owner, status, time_frame, prevention_controls, mitigation_controls, action, notes, review_date, created_by, updated_by)
          VALUES (${r.ref}, ${r.description}, ${r.dateRaised}, ${r.category}, ${r.source}, ${r.likelihood}, ${r.consequence}, ${r.residualLikelihood}, ${r.residualConsequence},
            ${r.owner}, ${r.status}, ${r.timeFrame}, ${r.preventionControls}, ${r.mitigationControls}, ${r.action}, ${r.notes}, ${r.reviewDate}, ${auth.sub}, ${auth.sub})
          RETURNING id`;
        await tx`INSERT INTO risk_register_events (risk_id, action, details, actor_id, actor_name) VALUES (${row.id}, 'IMPORTED', ${`Imported from ${fname.slice(0, 120)} by ${auth.name}`}, ${auth.sub}, ${auth.name})`;
      }
    });
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "RISK_IMPORT", section: "safety", recordType: "risk_register",
      details: `${plan.toAdd.length} risks imported from a spreadsheet; ${plan.skipped.length} rows skipped` });
    return json({ imported: plan.toAdd.length, skipped: plan.skipped.length });
  }
  const m = path.match(/^\/api\/risks\/(\d+)(\/history|\/archive|\/restore)?$/);
  if (!m) return null;
  const id = Number(m[1]);
  const cur = await riskRow(id);
  if (!cur) return json({ error: "Not found" }, 404);
  if (m[2] === "/history" && method === "GET") {
    const rows = await sql`SELECT * FROM risk_register_events WHERE risk_id = ${id} ORDER BY at DESC, id DESC`;
    return json((rows as any[]).map((e) => ({ id: e.id, action: e.action, details: e.details, actorName: e.actor_name, at: e.at })));
  }
  if (!m[2] && method === "GET") return json(serializeRisk(cur));
  if (m[2] === "/archive" && method === "POST") {
    if (cur.archived_at) return json(serializeRisk(cur));
    const b = await req.json().catch(() => ({}));
    const reason = cleanText(b.reason, 500);
    if (!reason || reason.length < 5) return json({ error: "Give a reason for archiving this risk (at least 5 characters)." }, 400);
    await sql`UPDATE risk_register SET archived_at = now(), updated_at = now(), updated_by = ${auth.sub} WHERE id = ${id}`;
    await logRisk(id, auth, "ARCHIVED", `Archived by ${auth.name}. Reason: ${reason}`);
    return json(serializeRisk(await riskRow(id)));
  }
  if (m[2] === "/restore" && method === "POST") {
    await sql`UPDATE risk_register SET archived_at = NULL, updated_at = now(), updated_by = ${auth.sub} WHERE id = ${id}`;
    await logRisk(id, auth, "RESTORED", `Restored by ${auth.name}`);
    return json(serializeRisk(await riskRow(id)));
  }
  if (!m[2] && method === "PUT") {
    if (cur.archived_at) return json({ error: "This risk is archived. Restore it first to change it." }, 400);
    const b = await req.json().catch(() => ({}));
    const merged: any = { ...serializeRisk(cur) };
    for (const [key] of RISK_FIELDS) if (Object.prototype.hasOwnProperty.call(b, key)) merged[key] = b[key];
    const c = cleanRiskInput(merged);
    if (c.error) return json({ error: c.error }, 400);
    const r0 = c.row!;
    if (r0.ref.toLowerCase() !== String(cur.ref).toLowerCase()) {
      const [dup] = await sql`SELECT id FROM risk_register WHERE lower(ref) = lower(${r0.ref}) AND id <> ${id}`;
      if (dup) return json({ error: `Risk ID ${r0.ref} is already used.` }, 400);
    }
    await sql`
      UPDATE risk_register SET ref = ${r0.ref}, description = ${r0.description}, date_raised = ${r0.date_raised}, category = ${r0.category},
        source = ${r0.source}, likelihood = ${r0.likelihood}, consequence = ${r0.consequence}, residual_likelihood = ${r0.residual_likelihood},
        residual_consequence = ${r0.residual_consequence}, owner = ${r0.owner}, status = ${r0.status}, time_frame = ${r0.time_frame},
        prevention_controls = ${r0.prevention_controls}, mitigation_controls = ${r0.mitigation_controls}, action = ${r0.action},
        notes = ${r0.notes}, review_date = ${r0.review_date}, updated_at = now(), updated_by = ${auth.sub}
      WHERE id = ${id}`;
    const after = await riskRow(id);
    const changes: string[] = [];
    for (const [, col, label] of RISK_FIELDS) {
      const a = riskDisplay(col, cur[col]), z = riskDisplay(col, after[col]);
      if (a === z) continue;
      changes.push(RISK_LONG_KEYS.includes(RISK_FIELDS.find((f) => f[1] === col)![0])
        ? `${label} changed to:\n${z.slice(0, 4000)}`
        : `${label}: ${a.slice(0, 300)} → ${z.slice(0, 300)}`);
    }
    const sb = riskScore(cur.likelihood, cur.consequence), sa = riskScore(after.likelihood, after.consequence);
    if (sb !== sa) changes.push(`Risk score: ${sb ?? "TBC"} (${riskRating(sb) || "TBC"}) → ${sa ?? "TBC"} (${riskRating(sa) || "TBC"})`);
    const rb = riskScore(cur.residual_likelihood, cur.residual_consequence), ra = riskScore(after.residual_likelihood, after.residual_consequence);
    if (rb !== ra) changes.push(`Residual score: ${rb ?? "TBC"} (${riskRating(rb) || "TBC"}) → ${ra ?? "TBC"} (${riskRating(ra) || "TBC"})`);
    if (changes.length) await logRisk(id, auth, "UPDATED", `Changed by ${auth.name}:\n• ${changes.join("\n• ")}`);
    return json(serializeRisk(after));
  }
  return null;
}

async function handleEquipmentRequest(req: Request, url: URL, path: string, method: string, ip: string): Promise<Response | null> {
  // ---- Public (no login): the crew form ----
  if (path === "/api/public/equipment/setup" && method === "GET") {
    const rows = await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`;
    return json({ types: EQUIPMENT_TYPES, stations: EQUIPMENT_STATIONS, vehicles: (rows as any[]).map((r) => ({ id: r.id, reg: r.reg, callSign: r.call_sign })) });
  }
  if (path === "/api/public/equipment/defect" && method === "POST") {
    const key = `public-equipment:${ip}`;
    if (recentAttempts(key, PUBLIC_VDI_WINDOW_MS).length >= PUBLIC_VDI_MAX_PER_IP) {
      return json({ error: "Too many forms submitted from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    let form: FormData;
    try { form = await req.formData(); } catch { return json({ error: "Could not read the form. Please try again." }, 400); }
    const field = (k: string) => { const v = form.get(k); return typeof v === "string" ? v : ""; };
    const reportedBy = cleanText(field("reportedBy"), 120);
    const equipmentType = EQUIPMENT_TYPES.includes(field("equipmentType")) ? field("equipmentType") : null;
    const description = cleanText(field("description"), 2000);
    const unsafeVal = field("unsafe");
    if (!reportedBy) return json({ error: "Please enter your name." }, 400);
    if (!equipmentType) return json({ error: "Please choose the type of equipment." }, 400);
    if (!description) return json({ error: "Please describe the fault." }, 400);
    if (unsafeVal !== "yes" && unsafeVal !== "no") return json({ error: "Please say whether the equipment is safe to use." }, 400);
    // Where it is: a vehicle, a station, or "other" with words.
    const where = field("where");
    let vehicle: any = null, location: string | null = null;
    if (where.startsWith("v:")) {
      [vehicle] = await sql`SELECT id, reg, call_sign FROM vehicles WHERE id = ${Number(where.slice(2)) || 0} AND active = TRUE`;
      if (!vehicle) return json({ error: "That vehicle isn't available — please choose another." }, 400);
    } else if (where.startsWith("s:") && EQUIPMENT_STATIONS.includes(where.slice(2))) {
      location = where.slice(2);
    } else if (where === "other") {
      location = cleanText(field("location"), 200);
      if (!location) return json({ error: "Please say where the equipment is." }, 400);
    } else return json({ error: "Please say where the equipment is." }, 400);
    const files = form.getAll("photos").filter((v): v is File => typeof v !== "string" && v.size > 0);
    if (files.length > DEFECT_MAX_PHOTOS) return json({ error: `Up to ${DEFECT_MAX_PHOTOS} photos are allowed.` }, 400);
    const photoBufs: { buf: Uint8Array; type: string; name: string }[] = [];
    for (const f of files) {
      if (f.size > 20 * 1024 * 1024) return json({ error: `"${f.name}" is too large (20MB max per photo).` }, 400);
      const buf = new Uint8Array(await f.arrayBuffer());
      const type = sniffImageType(buf);
      if (!type) return json({ error: `"${f.name}" isn't a photo. Please attach pictures only.` }, 400);
      photoBufs.push({ buf, type, name: f.name });
    }
    const unsafe = unsafeVal === "yes";
    const [row] = await sql`
      INSERT INTO equipment_defects (equipment_type, serial, description, unsafe, taken_out_of_use, vehicle_id, vehicle_reg, call_sign, location, reported_by, source)
      VALUES (${equipmentType}, ${cleanText(field("serial"), 80)}, ${description}, ${unsafe}, ${unsafe && field("takenOutOfUse") === "yes"},
        ${vehicle?.id ?? null}, ${vehicle?.reg ?? null}, ${cleanText(field("callSign"), 40) || vehicle?.call_sign || null}, ${location}, ${reportedBy}, 'QR')
      RETURNING id
    `;
    const photos: any[] = [];
    for (const [i, ph] of photoBufs.entries()) {
      const ext = ph.type === "image/png" ? "png" : ph.type === "image/webp" ? "webp" : ph.type === "image/gif" ? "gif" : ph.type === "image/heic" ? "heic" : "jpg";
      const fileKey = `equipment-defects/${row.id}/${Date.now()}-${i + 1}.${ext}`;
      await s3.file(fileKey).write(ph.buf, { type: ph.type });
      photos.push({ key: fileKey, name: sanitizeFileName(ph.name), type: ph.type, size: ph.buf.length });
    }
    if (photos.length) await sql`UPDATE equipment_defects SET photos = ${JSON.stringify(photos)}::text::jsonb WHERE id = ${row.id}`;
    const d = await getEquipmentDefect(row.id);
    notifyEquipmentDefect(d).catch((e) => console.log(`Equipment defect notify failed for ${row.id}: ${e}`));
    return json({ id: d!.id, ref: d!.ref, unsafe }, 201);
  }

  if (!path.startsWith("/api/equipment")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/equipment/summary" && method === "GET") return json(await equipmentSummary());
  if (path === "/api/equipment/types" && method === "GET") return json({ types: EQUIPMENT_TYPES, stations: EQUIPMENT_STATIONS });

  if (path === "/api/equipment/defects" && method === "GET") {
    const st = url.searchParams.get("status") || "ACTIVE";
    const rows = await sql`
      SELECT d.*, u.name AS updated_by_name, rb.name AS resolved_by_name FROM equipment_defects d
      LEFT JOIN users u ON u.id = d.updated_by LEFT JOIN users rb ON rb.id = d.resolved_by
      WHERE (${st} = 'ALL' OR (${st} = 'ACTIVE' AND d.status <> 'RESOLVED') OR d.status = ${st})
      ORDER BY (d.status <> 'RESOLVED' AND d.unsafe) DESC, d.reported_at DESC LIMIT 2000
    `;
    return json((rows as any[]).map(serializeEquipmentDefect));
  }
  // Manager adds one (for example phoned in by a crew).
  if (path === "/api/equipment/defects" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const equipmentType = EQUIPMENT_TYPES.includes(b.equipmentType) ? b.equipmentType : null;
    const description = cleanText(b.description, 2000);
    if (!equipmentType) return json({ error: "Choose the type of equipment." }, 400);
    if (!description) return json({ error: "Describe the fault." }, 400);
    let vehicle: any = null;
    if (b.vehicleId) {
      [vehicle] = await sql`SELECT id, reg, call_sign FROM vehicles WHERE id = ${Number(b.vehicleId) || 0}`;
      if (!vehicle) return json({ error: "Vehicle not found." }, 400);
    }
    const [row] = await sql`
      INSERT INTO equipment_defects (equipment_type, serial, description, unsafe, taken_out_of_use, vehicle_id, vehicle_reg, call_sign, location, reported_by, source, updated_by, updated_at)
      VALUES (${equipmentType}, ${cleanText(b.serial, 80)}, ${description}, ${!!b.unsafe}, ${!!b.unsafe && !!b.takenOutOfUse}, ${vehicle?.id ?? null}, ${vehicle?.reg ?? null},
        ${vehicle?.call_sign ?? null}, ${cleanText(b.location, 200)}, ${cleanText(b.reportedBy, 120) || auth.name}, 'MANAGER', ${auth.sub}, now())
      RETURNING id
    `;
    return json(await getEquipmentDefect(row.id), 201);
  }
  const pm = path.match(/^\/api\/equipment\/defects\/(\d+)\/photos\/(\d+)$/);
  if (pm && method === "GET") {
    const [d] = await sql`SELECT photos FROM equipment_defects WHERE id = ${Number(pm[1])}`;
    const ph = d && Array.isArray(d.photos) ? d.photos[Number(pm[2])] : null;
    if (!ph) return json({ error: "Photo not found" }, 404);
    return json({ url: await storagePresign(ph.key), fileName: ph.name });
  }
  const dm = path.match(/^\/api\/equipment\/defects\/(\d+)$/);
  if (dm && method === "PUT") {
    const id = Number(dm[1]);
    const b = await req.json().catch(() => ({}));
    const [cur] = await sql`SELECT * FROM equipment_defects WHERE id = ${id}`;
    if (!cur) return json({ error: "Not found" }, 404);
    const status = b.status === undefined ? cur.status : (EQUIPMENT_STATUSES.includes(b.status) ? b.status : null);
    if (!status) return json({ error: "Unknown status." }, 400);
    const notes = b.notes === undefined ? cur.manager_notes : cleanText(b.notes, 2000);
    if (status === "RESOLVED" && cur.status !== "RESOLVED" && !notes) return json({ error: "Say what was done (for example repaired, replaced or written off)." }, 400);
    const takenOut = b.takenOutOfUse === undefined ? cur.taken_out_of_use : !!b.takenOutOfUse;
    await sql`
      UPDATE equipment_defects SET status = ${status}, manager_notes = ${notes}, taken_out_of_use = ${takenOut},
        updated_by = ${auth.sub}, updated_at = now(),
        resolved_at = ${status === "RESOLVED" ? (cur.resolved_at ?? new Date()) : null},
        resolved_by = ${status === "RESOLVED" ? (cur.resolved_by ?? auth.sub) : null}
      WHERE id = ${id}
    `;
    return json(await getEquipmentDefect(id));
  }
  if (dm && method === "DELETE") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can delete an equipment defect." }, 403);
    const [cur] = await sql`SELECT photos FROM equipment_defects WHERE id = ${Number(dm[1])}`;
    if (!cur) return json({ error: "Not found" }, 404);
    for (const ph of (Array.isArray(cur.photos) ? cur.photos : [])) await storageDelete(ph.key).catch(() => {});
    await sql`DELETE FROM equipment_defects WHERE id = ${Number(dm[1])}`;
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

async function handleIpcRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/ipc")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
  const t = await ipcThresholds();
  const body = method === "POST" || method === "PUT" ? await req.json().catch(() => ({})) : {};

  // ---- Settings (RAG thresholds) ----
  if (path === "/api/ipc/settings" && method === "GET") return json(t);
  if (path === "/api/ipc/settings" && method === "PUT") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change the IPC score bands." }, 403);
    const green = Math.round(Number(body.green)), amber = Math.round(Number(body.amber));
    if (!(green >= 1 && green <= 100 && amber >= 0 && amber < green)) return json({ error: "Green must be 1–100 and amber lower than green." }, 400);
    await sql`UPDATE app_settings SET ipc_green = ${green}, ipc_amber = ${amber} WHERE id = 1`;
    return json({ green, amber });
  }

  // ---- Audit types and their questions ----
  if (path === "/api/ipc/types" && method === "GET") {
    const rows = await sql`SELECT * FROM ipc_audit_types ORDER BY sort, id`;
    return json(rows.map(serializeIpcType));
  }
  const typeMatch = path.match(/^\/api\/ipc\/types(?:\/(\d+))?$/);
  if (typeMatch && (method === "POST" || (method === "PUT" && typeMatch[1]))) {
    if (!isAdmin(auth)) return json({ error: "Only an admin can change the audit questions." }, 403);
    const name = cleanText(body.name, 120);
    if (!name) return json({ error: "Give the audit a name." }, 400);
    const target = IPC_TARGETS.includes(body.target) ? body.target : "STATION";
    const days = Math.round(Number(body.frequencyDays));
    if (!(days >= 1 && days <= 366)) return json({ error: "How often must be between 1 and 366 days." }, 400);
    const fixedStation = target === "STATION" && IPC_STATIONS.includes(body.fixedStation) ? body.fixedStation : null;
    const seen = new Set<string>();
    const questions: any[] = [];
    let n = 0;
    for (const q of Array.isArray(body.questions) ? body.questions : []) {
      const text = cleanText(q?.text, 300);
      if (!text) continue;
      let id = typeof q.id === "string" && /^q[\w-]{1,20}$/.test(q.id) && !seen.has(q.id) ? q.id : "";
      while (!id || seen.has(id)) id = `q${Date.now().toString(36)}${n++}`;
      seen.add(id);
      questions.push({ id, text });
    }
    if (!questions.length) return json({ error: "Add at least one question." }, 400);
    if (questions.length > 60) return json({ error: "Up to 60 questions per audit." }, 400);
    const active = body.active !== false;
    if (method === "POST") {
      const [{ s }] = await sql`SELECT COALESCE(MAX(sort), 0) + 10 AS s FROM ipc_audit_types`;
      const [row] = await sql`INSERT INTO ipc_audit_types (name, target, fixed_station, frequency_days, questions, active, sort, updated_by_name)
        VALUES (${name}, ${target}, ${fixedStation}, ${days}, ${questions}, ${active}, ${s}, ${auth.name}) RETURNING *`;
      return json(serializeIpcType(row), 201);
    }
    const [row] = await sql`UPDATE ipc_audit_types SET name = ${name}, target = ${target}, fixed_station = ${fixedStation}, frequency_days = ${days},
      questions = ${questions}, active = ${active}, updated_by_name = ${auth.name}, updated_at = now() WHERE id = ${Number(typeMatch[1])} RETURNING *`;
    if (!row) return json({ error: "Not found" }, 404);
    return json(serializeIpcType(row));
  }

  // ---- QR codes for the no-login audit form ----
  // One general code, plus one per audit and station (or per vehicle), so a
  // code stuck in an area opens the right audit already chosen.
  if (path === "/api/ipc/qr" && method === "GET") {
    const origin = publicOrigin(req);
    const qr = (text: string) => QRCode.toString(text, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    const types = (await sql`SELECT * FROM ipc_audit_types WHERE active = TRUE ORDER BY sort, id`) as any[];
    const vehicles = (await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`) as any[];
    // One generic code: the crew choose the audit on the form (8 Dec 2026).
    const generalUrl = `${origin}/ipc-audit`;
    const codes: any[] = [{ key: "general", typeId: null, title: "IPC AUDIT", name: "Any audit", where: "Choose the audit on the form", url: generalUrl, svg: await qr(generalUrl) }];
    const gasesUrl = `${origin}/gases`;
    return json({ types: types.map((t) => ({ id: t.id, name: t.name })), codes, gasesUrl, gasesSvg: await qr(gasesUrl) });
  }

  // ---- Dashboard ----
  if (path === "/api/ipc/summary" && method === "GET") {
    const types = (await sql`SELECT * FROM ipc_audit_types WHERE active = TRUE ORDER BY sort, id`) as any[];
    const vehicles = (await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`) as any[];
    const last = (await sql`
      SELECT DISTINCT ON (type_id, COALESCE(station, ''), COALESCE(vehicle_id, 0)) type_id, station, vehicle_id, audit_date, score, ref, id
      FROM ipc_audits WHERE type_id IS NOT NULL ORDER BY type_id, COALESCE(station, ''), COALESCE(vehicle_id, 0), audit_date DESC, id DESC
    `) as any[];
    const avg = (await sql`
      SELECT type_id, ROUND(AVG(score), 1) AS avg, COUNT(*)::int AS n FROM ipc_audits
      WHERE audit_date >= current_date - 90 AND score IS NOT NULL GROUP BY type_id
    `) as any[];
    const rows = types.map((ty) => {
      const targets: any[] = ty.target === "VEHICLE"
        ? vehicles.map((v) => ({ key: `v${v.id}`, label: v.call_sign ? `${v.call_sign} (${v.reg})` : v.reg, vehicleId: v.id }))
        : ty.target === "STATION"
          ? (ty.fixed_station ? [ty.fixed_station] : IPC_STATIONS).map((s) => ({ key: s, label: s, station: s }))
          : [{ key: "any", label: "All" }];
      const items = targets.map((tg) => {
        const l = ty.target === "OTHER"
          ? last.filter((x) => x.type_id === ty.id).sort((a, b) => String(toDateStr(b.audit_date)).localeCompare(String(toDateStr(a.audit_date))))[0]
          : last.find((x) => x.type_id === ty.id && (ty.target === "VEHICLE" ? x.vehicle_id === tg.vehicleId : x.station === tg.station));
        const lastDate = l ? toDateStr(l.audit_date) : null;
        const score = l && l.score !== null ? Number(l.score) : null;
        return { ...tg, lastDate, lastRef: l?.ref || null, lastId: l?.id || null, score, rag: ipcRag(score, t), due: ipcDueStatus(lastDate, ty.frequency_days) };
      });
      const a = avg.find((x) => x.type_id === ty.id);
      const avgScore = a ? Number(a.avg) : null;
      return { typeId: ty.id, name: ty.name, target: ty.target, frequencyDays: ty.frequency_days, avg90: avgScore, avgRag: ipcRag(avgScore, t), count90: a?.n || 0, items };
    });
    const [counts] = await sql`
      SELECT (SELECT COUNT(*)::int FROM ipc_audits WHERE audit_date >= date_trunc('month', current_date)) AS this_month,
             (SELECT ROUND(AVG(score), 1) FROM ipc_audits WHERE audit_date >= current_date - 30 AND score IS NOT NULL) AS avg30,
             (SELECT COUNT(*)::int FROM ipc_actions WHERE status = 'OPEN') AS open_actions,
             (SELECT COUNT(*)::int FROM ipc_actions WHERE status = 'OPEN' AND due_date < current_date) AS overdue_actions,
             (SELECT COUNT(*)::int FROM gas_cylinders WHERE active AND status = 'SIGNED_OUT') AS gas_out,
             (SELECT COUNT(*)::int FROM gas_cylinders WHERE active AND status = 'EMPTY') AS gas_empty,
             (SELECT COUNT(*)::int FROM gas_cylinders WHERE active AND expiry_date < current_date) AS gas_expired
    `;
    const avg30 = counts.avg30 === null ? null : Number(counts.avg30);
    let overdue = 0, notDone = 0;
    rows.forEach((r) => r.items.forEach((i: any) => { if (i.due === "OVERDUE") overdue++; if (i.due === "NOT_DONE") notDone++; }));
    const recent = (await sql`SELECT a.*, ty.target FROM ipc_audits a LEFT JOIN ipc_audit_types ty ON ty.id = a.type_id ORDER BY a.audit_date DESC, a.id DESC LIMIT 8`) as any[];
    return json({
      thresholds: t, auditsThisMonth: counts.this_month, avg30, avg30Rag: ipcRag(avg30, t),
      openActions: counts.open_actions, overdueActions: counts.overdue_actions, overdueAudits: overdue, notDoneAudits: notDone,
      gasOut: counts.gas_out, gasEmpty: counts.gas_empty, gasExpired: counts.gas_expired,
      types: rows, recent: recent.map((r) => serializeIpcAudit(r, t, false)),
    });
  }

  // ---- Audits ----
  if (path === "/api/ipc/audits" && method === "GET") {
    const typeId = url.searchParams.get("type") ? Number(url.searchParams.get("type")) : null;
    const station = url.searchParams.get("station") || null;
    const vehicleId = url.searchParams.get("vehicle") ? Number(url.searchParams.get("vehicle")) : null;
    const from = cleanDate(url.searchParams.get("from")), to = cleanDate(url.searchParams.get("to"));
    const rows = await sql`
      SELECT a.*, ty.target, (SELECT COUNT(*)::int FROM ipc_actions x WHERE x.audit_id = a.id AND x.status = 'OPEN') AS open_actions
      FROM ipc_audits a LEFT JOIN ipc_audit_types ty ON ty.id = a.type_id
      WHERE (${typeId}::int IS NULL OR a.type_id = ${typeId}) AND (${station}::text IS NULL OR a.station = ${station})
        AND (${vehicleId}::int IS NULL OR a.vehicle_id = ${vehicleId})
        AND (${from}::date IS NULL OR a.audit_date >= ${from}::date) AND (${to}::date IS NULL OR a.audit_date <= ${to}::date)
      ORDER BY a.audit_date DESC, a.id DESC LIMIT 2000
    `;
    return json(rows.map((r: any) => serializeIpcAudit(r, t, false)));
  }
  const auditMatch = path.match(/^\/api\/ipc\/audits(?:\/(\d+))?$/);
  if (auditMatch && (method === "POST" || (method === "PUT" && auditMatch[1]))) {
    const existing = auditMatch[1] ? (await sql`SELECT * FROM ipc_audits WHERE id = ${Number(auditMatch[1])}`)[0] : null;
    if (auditMatch[1] && !existing) return json({ error: "Not found" }, 404);
    const typeId = existing ? existing.type_id : Number(body.typeId);
    const [type] = typeId ? await sql`SELECT * FROM ipc_audit_types WHERE id = ${typeId}` : [];
    if (!type) return json({ error: "Choose which audit this is." }, 400);
    if (!existing && !type.active) return json({ error: "That audit has been switched off." }, 400);
    // When editing, score against the questions the audit was done with.
    const qType = existing ? { questions: (existing.answers || []).map((a: any) => ({ id: a.qid, text: a.text })) } : type;
    const sc = scoreIpcAnswers(qType, body.answers);
    if (sc.error) return json({ error: sc.error }, 400);
    const auditDate = cleanDate(body.auditDate);
    const today = new Date().toISOString().slice(0, 10);
    if (!auditDate) return json({ error: "Enter the date of the audit." }, 400);
    if (auditDate > today) return json({ error: "The audit date can't be in the future." }, 400);
    let station: string | null = null, vehicleId: number | null = null, vehicleReg: string | null = null;
    if (type.target === "STATION") {
      station = type.fixed_station || (IPC_STATIONS.includes(body.station) ? body.station : null);
      if (!station) return json({ error: "Choose the station." }, 400);
    } else if (type.target === "VEHICLE") {
      const [v] = body.vehicleId ? await sql`SELECT id, reg FROM vehicles WHERE id = ${Number(body.vehicleId)}` : [];
      if (!v) return json({ error: "Choose the vehicle." }, 400);
      vehicleId = v.id; vehicleReg = v.reg;
      station = IPC_STATIONS.includes(body.station) ? body.station : null;
    }
    const subject = cleanText(body.subject, 200);
    if (type.target === "OTHER" && !subject) return json({ error: "Say what was audited (for example the bag number)." }, 400);
    const notes = cleanText(body.notes, 4000);
    if (existing) {
      const [row] = await sql`UPDATE ipc_audits SET station = ${station}, vehicle_id = ${vehicleId}, vehicle_reg = ${vehicleReg}, subject = ${subject},
        audit_date = ${auditDate}, answers = ${sc.answers!}, yes_count = ${sc.yes!}, no_count = ${sc.no!}, na_count = ${sc.na!}, score = ${sc.score},
        notes = ${notes}, updated_at = now(), updated_by_name = ${auth.name} WHERE id = ${existing.id} RETURNING *`;
      return json(serializeIpcAudit({ ...row, target: type.target }, t));
    }
    const ref = await nextIpcRef();
    const [row] = await sql`INSERT INTO ipc_audits (ref, type_id, type_name, station, vehicle_id, vehicle_reg, subject, audit_date, answers,
        yes_count, no_count, na_count, score, notes, auditor_id, auditor_name)
      VALUES (${ref}, ${type.id}, ${type.name}, ${station}, ${vehicleId}, ${vehicleReg}, ${subject}, ${auditDate}, ${sc.answers!},
        ${sc.yes!}, ${sc.no!}, ${sc.na!}, ${sc.score}, ${notes}, ${auth.sub}, ${auth.name}) RETURNING *`;
    // Actions for questions not met, if the auditor set them up on the form.
    for (const a of Array.isArray(body.actions) ? body.actions.slice(0, 60) : []) {
      const description = cleanText(a?.description, 1000);
      if (!description) continue;
      const q = sc.answers!.find((x) => x.qid === a.qid);
      await sql`INSERT INTO ipc_actions (audit_id, question, description, owner_id, due_date, created_by)
        VALUES (${row.id}, ${q?.text || null}, ${description}, ${a.ownerId ? Number(a.ownerId) : null}, ${cleanDate(a.dueDate)}, ${auth.sub})`;
    }
    return json(serializeIpcAudit({ ...row, target: type.target }, t), 201);
  }
  if (auditMatch && auditMatch[1] && method === "GET") {
    const [row] = await sql`SELECT a.*, ty.target FROM ipc_audits a LEFT JOIN ipc_audit_types ty ON ty.id = a.type_id WHERE a.id = ${Number(auditMatch[1])}`;
    if (!row) return json({ error: "Not found" }, 404);
    const actions = await sql`SELECT x.*, u.name AS owner_name FROM ipc_actions x LEFT JOIN users u ON u.id = x.owner_id WHERE x.audit_id = ${row.id} ORDER BY x.id`;
    return json({ ...serializeIpcAudit(row, t), actions: actions.map(serializeIpcAction) });
  }
  if (auditMatch && auditMatch[1] && method === "DELETE") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can delete an audit." }, 403);
    const [row] = await sql`DELETE FROM ipc_audits WHERE id = ${Number(auditMatch[1])} RETURNING ref`;
    if (!row) return json({ error: "Not found" }, 404);
    return json({ ok: true, ref: row.ref });
  }

  // ---- Actions ----
  if (path === "/api/ipc/actions" && method === "GET") {
    const status = ["OPEN", "DONE"].includes(url.searchParams.get("status") || "") ? url.searchParams.get("status") : null;
    const rows = await sql`
      SELECT x.*, u.name AS owner_name, a.ref AS audit_ref, a.type_name, a.station, a.vehicle_reg FROM ipc_actions x
      JOIN ipc_audits a ON a.id = x.audit_id LEFT JOIN users u ON u.id = x.owner_id
      WHERE (${status}::text IS NULL OR x.status = ${status}) ORDER BY (x.status = 'OPEN') DESC, x.due_date NULLS LAST, x.id DESC LIMIT 2000
    `;
    return json(rows.map(serializeIpcAction));
  }
  const addActionMatch = path.match(/^\/api\/ipc\/audits\/(\d+)\/actions$/);
  if (addActionMatch && method === "POST") {
    const [a] = await sql`SELECT id, answers FROM ipc_audits WHERE id = ${Number(addActionMatch[1])}`;
    if (!a) return json({ error: "Not found" }, 404);
    const description = cleanText(body.description, 1000);
    if (!description) return json({ error: "Describe what needs doing." }, 400);
    const q = (a.answers || []).find((x: any) => x.qid === body.qid);
    const [row] = await sql`INSERT INTO ipc_actions (audit_id, question, description, owner_id, due_date, created_by)
      VALUES (${a.id}, ${q?.text || cleanText(body.question, 300)}, ${description}, ${body.ownerId ? Number(body.ownerId) : null}, ${cleanDate(body.dueDate)}, ${auth.sub}) RETURNING *`;
    return json(serializeIpcAction(row), 201);
  }
  const actionMatch = path.match(/^\/api\/ipc\/actions\/(\d+)$/);
  if (actionMatch && method === "PUT") {
    const [x] = await sql`SELECT * FROM ipc_actions WHERE id = ${Number(actionMatch[1])}`;
    if (!x) return json({ error: "Not found" }, 404);
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
    const status = has("status") ? (["OPEN", "DONE"].includes(body.status) ? body.status : x.status) : x.status;
    const description = has("description") ? cleanText(body.description, 1000) : x.description;
    if (!description) return json({ error: "Describe what needs doing." }, 400);
    const [row] = await sql`UPDATE ipc_actions SET description = ${description},
      owner_id = ${has("ownerId") ? (body.ownerId ? Number(body.ownerId) : null) : x.owner_id},
      due_date = ${has("dueDate") ? cleanDate(body.dueDate) : toDateStr(x.due_date)},
      status = ${status}, completed_at = ${status === "DONE" ? (x.completed_at || new Date()) : null},
      completed_note = ${has("completedNote") ? cleanText(body.completedNote, 1000) : x.completed_note}
      WHERE id = ${x.id} RETURNING *`;
    return json(serializeIpcAction(row));
  }

  // ---- Medical gases ----
  if (path === "/api/ipc/gases" && method === "GET") {
    return json(((await listGasCylinders(url.searchParams.get("archived") === "1")) as any[]).map(serializeGasCylinder));
  }
  const gasMatch = path.match(/^\/api\/ipc\/gases(?:\/(\d+))?$/);
  if (gasMatch && (method === "POST" || (method === "PUT" && gasMatch[1]))) {
    const serial = cleanText(body.serial, 60)?.toUpperCase().replace(/\s+/g, " ") || null;
    if (!serial) return json({ error: "Enter the cylinder serial or ID number." }, 400);
    const gasType = GAS_TYPES[body.gasType] ? body.gasType : "OXYGEN";
    const fields = { size: cleanText(body.size, 20), base: IPC_STATIONS.includes(body.base) ? body.base : null, expiry: cleanDate(body.expiryDate), notes: cleanText(body.notes, 1000) };
    const clash = await sql`SELECT id FROM gas_cylinders WHERE upper(serial) = ${serial} AND id <> ${gasMatch[1] ? Number(gasMatch[1]) : 0}`;
    if (clash.length) return json({ error: `Cylinder ${serial} is already on the register.` }, 400);
    if (method === "POST") {
      const [row] = await sql`INSERT INTO gas_cylinders (serial, gas_type, size, base, expiry_date, notes, level)
        VALUES (${serial}, ${gasType}, ${fields.size}, ${fields.base}, ${fields.expiry}, ${fields.notes}, 'FULL') RETURNING id`;
      await sql`INSERT INTO gas_movements (cylinder_id, action, level, via, recorded_by, recorded_by_name, notes)
        VALUES (${row.id}, 'ADDED', 'FULL', 'Dynamo', ${auth.sub}, ${auth.name}, 'Added to the register')`;
      return json(serializeGasCylinder((await sql`SELECT * FROM gas_cylinders WHERE id = ${row.id}`)[0]), 201);
    }
    const [cur] = await sql`SELECT * FROM gas_cylinders WHERE id = ${Number(gasMatch[1])}`;
    if (!cur) return json({ error: "Not found" }, 404);
    // Managers can mark a cylinder empty, returned, out of service or back in store.
    const status = GAS_STATUSES[body.status] && body.status !== "SIGNED_OUT" ? body.status : cur.status;
    const active = body.active === false ? false : body.active === true ? true : cur.active;
    const [row] = await sql`UPDATE gas_cylinders SET serial = ${serial}, gas_type = ${gasType}, size = ${fields.size}, base = ${fields.base},
      expiry_date = ${fields.expiry}, notes = ${fields.notes}, status = ${status}, active = ${active},
      level = ${status === "EMPTY" ? "EMPTY" : status === "IN_STORE" && cur.status !== "IN_STORE" && body.level && GAS_LEVELS[body.level] ? body.level : cur.level},
      updated_at = now() WHERE id = ${cur.id} RETURNING *`;
    if (status !== cur.status || active !== cur.active) {
      await sql`INSERT INTO gas_movements (cylinder_id, action, level, via, recorded_by, recorded_by_name, notes)
        VALUES (${cur.id}, ${active !== cur.active ? (active ? "RESTORED" : "ARCHIVED") : `STATUS_${status}`}, ${row.level}, 'Dynamo', ${auth.sub}, ${auth.name},
          ${active !== cur.active ? (active ? "Put back on the register" : "Taken off the register") : `Marked ${GAS_STATUSES[status].toLowerCase()}`})`;
    }
    return json(serializeGasCylinder(row));
  }
  if (path === "/api/ipc/gas-movements" && method === "GET") {
    const cyl = url.searchParams.get("cylinder") ? Number(url.searchParams.get("cylinder")) : null;
    const rows = await sql`
      SELECT m.*, c.serial, c.gas_type, c.size FROM gas_movements m JOIN gas_cylinders c ON c.id = m.cylinder_id
      WHERE (${cyl}::int IS NULL OR m.cylinder_id = ${cyl}) ORDER BY m.at DESC, m.id DESC LIMIT 2000
    `;
    return json(rows.map((m: any) => ({
      id: m.id, cylinderId: m.cylinder_id, serial: m.serial, gasLabel: GAS_TYPES[m.gas_type] || m.gas_type, size: m.size,
      action: m.action, personName: m.person_name, vehicleReg: m.vehicle_reg, callSign: m.call_sign,
      level: m.level, levelLabel: m.level ? GAS_LEVELS[m.level] || m.level : null, notes: m.notes, via: m.via,
      recordedByName: m.recorded_by_name, at: m.at,
    })));
  }
  return json({ error: "Not found" }, 404);
}


// ---- IPC audit QR form (no login): /ipc-audit ----
const PUBLIC_IPC_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_IPC_MAX_PER_IP = 30;
async function handlePublicIpcRequest(req: Request, path: string, method: string, ip: string): Promise<Response | null> {
  if (!path.startsWith("/api/public/ipc")) return null;
  if (path === "/api/public/ipc/setup" && method === "GET") {
    // Audit questions, stations and vehicle numbers only — no names or results.
    const types = (await sql`SELECT * FROM ipc_audit_types WHERE active = TRUE ORDER BY sort, id`) as any[];
    const vehicles = await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`;
    return json({
      stations: IPC_STATIONS,
      types: types.map((t) => ({ id: t.id, name: t.name, target: t.target, fixedStation: t.fixed_station, questions: Array.isArray(t.questions) ? t.questions : [] })),
      vehicles: (vehicles as any[]).map((v) => ({ id: v.id, reg: v.reg, callSign: v.call_sign })),
    });
  }
  if (path === "/api/public/ipc/audits" && method === "POST") {
    const key = `public-ipc:${ip}`;
    if (recentAttempts(key, PUBLIC_IPC_WINDOW_MS).length >= PUBLIC_IPC_MAX_PER_IP) {
      return json({ error: "Too many audits sent from this connection. Please try again later." }, 429);
    }
    const body = await req.json().catch(() => ({}));
    const name = cleanText(body.name, 120);
    if (!name) return json({ error: "Enter your name." }, 400);
    const [type] = body.typeId ? await sql`SELECT * FROM ipc_audit_types WHERE id = ${Number(body.typeId)} AND active = TRUE` : [];
    if (!type) return json({ error: "Choose which audit this is." }, 400);
    const sc = scoreIpcAnswers(type, body.answers);
    if (sc.error) return json({ error: sc.error }, 400);
    const today = new Date().toISOString().slice(0, 10);
    const auditDate = cleanDate(body.auditDate) || today;
    if (auditDate > today) return json({ error: "The audit date can't be in the future." }, 400);
    if (auditDate < new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10)) return json({ error: "The audit date must be within the last 14 days." }, 400);
    let station: string | null = null, vehicleId: number | null = null, vehicleReg: string | null = null;
    if (type.target === "STATION") {
      station = type.fixed_station || (IPC_STATIONS.includes(body.station) ? body.station : null);
      if (!station) return json({ error: "Choose the station." }, 400);
    } else if (type.target === "VEHICLE") {
      const [v] = body.vehicleId ? await sql`SELECT id, reg FROM vehicles WHERE id = ${Number(body.vehicleId)} AND active = TRUE` : [];
      if (!v) return json({ error: "Choose the vehicle." }, 400);
      vehicleId = v.id; vehicleReg = v.reg;
      station = IPC_STATIONS.includes(body.station) ? body.station : null;
    }
    const subject = cleanText(body.subject, 200);
    if (type.target === "OTHER" && !subject) return json({ error: "Say what was audited (for example the bag number)." }, 400);
    recordAttempt(key);
    const ref = await nextIpcRef();
    const [row] = await sql`INSERT INTO ipc_audits (ref, type_id, type_name, station, vehicle_id, vehicle_reg, subject, audit_date, answers,
        yes_count, no_count, na_count, score, notes, auditor_id, auditor_name, source)
      VALUES (${ref}, ${type.id}, ${type.name}, ${station}, ${vehicleId}, ${vehicleReg}, ${subject}, ${auditDate}, ${sc.answers!},
        ${sc.yes!}, ${sc.no!}, ${sc.na!}, ${sc.score}, ${cleanText(body.notes, 4000)}, NULL, ${name}, 'QR') RETURNING ref, score`;
    const t = await ipcThresholds();
    return json({ ok: true, ref: row.ref, score: row.score === null ? null : Number(row.score), rag: ipcRag(row.score === null ? null : Number(row.score), t), noCount: sc.no }, 201);
  }
  return json({ error: "Not found" }, 404);
}

// ---- Medical gases QR form (no login): /gases ----
const PUBLIC_GAS_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_GAS_MAX_PER_IP = 40;
async function handlePublicGasRequest(req: Request, path: string, method: string, ip: string): Promise<Response | null> {
  if (!path.startsWith("/api/public/gases")) return null;
  if (path === "/api/public/gases/setup" && method === "GET") {
    // Cylinder numbers and whether they're in or out — never who has one.
    const cyl = ((await listGasCylinders(false)) as any[]).map(serializeGasCylinder);
    const vehicles = await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`;
    return json({
      cylinders: cyl.map((c) => ({
        id: c.id, serial: c.serial, gasLabel: c.gasLabel, size: c.size, base: c.base,
        state: c.status === "SIGNED_OUT" ? "SIGNED_OUT" : c.status === "IN_STORE" && c.expiryStatus !== "OVERDUE" && c.level !== "EMPTY" ? "AVAILABLE" : "UNAVAILABLE",
        unavailableReason: c.status === "SIGNED_OUT" ? null : c.expiryStatus === "OVERDUE" ? "past its expiry date" : c.status !== "IN_STORE" ? c.statusLabel.toLowerCase() : c.level === "EMPTY" ? "empty" : null,
      })),
      vehicles: (vehicles as any[]).map((v) => ({ id: v.id, reg: v.reg, callSign: v.call_sign })),
      levels: GAS_LEVELS,
    });
  }
  if ((path === "/api/public/gases/sign-out" || path === "/api/public/gases/sign-in") && method === "POST") {
    const key = `public-gas:${ip}`;
    if (recentAttempts(key, PUBLIC_GAS_WINDOW_MS).length >= PUBLIC_GAS_MAX_PER_IP) {
      return json({ error: "Too many submissions from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    const body = await req.json().catch(() => ({}));
    const name = cleanText(body.name, 120);
    if (!name) return json({ error: "Enter your name." }, 400);
    const signOut = path.endsWith("/sign-out");
    try {
      const out = await sql.begin(async (tx: any) => {
        const [c] = body.cylinderId ? await tx`SELECT * FROM gas_cylinders WHERE id = ${Number(body.cylinderId)} AND active = TRUE FOR UPDATE` : [];
        if (!c) throw Object.assign(new Error("Choose the cylinder."), { status: 400 });
        const [v] = body.vehicleId ? await tx`SELECT id, reg, call_sign FROM vehicles WHERE id = ${Number(body.vehicleId)}` : [];
        if (signOut) {
          if (c.status === "SIGNED_OUT") throw Object.assign(new Error(`Cylinder ${c.serial} is already signed out. Sign it in first.`), { status: 409 });
          if (c.status !== "IN_STORE" || c.level === "EMPTY") throw Object.assign(new Error(`Cylinder ${c.serial} can't be signed out (${(GAS_STATUSES[c.status] || c.status).toLowerCase()}${c.level === "EMPTY" ? ", empty" : ""}).`), { status: 409 });
          if (c.expiry_date && toDateStr(c.expiry_date)! < new Date().toISOString().slice(0, 10)) throw Object.assign(new Error(`Cylinder ${c.serial} is past its expiry date. Don't use it; tell a manager.`), { status: 409 });
          if (!v) throw Object.assign(new Error("Choose the vehicle."), { status: 400 });
          await tx`UPDATE gas_cylinders SET status = 'SIGNED_OUT', updated_at = now() WHERE id = ${c.id}`;
          await tx`INSERT INTO gas_movements (cylinder_id, action, person_name, vehicle_id, vehicle_reg, call_sign, level, notes, via)
            VALUES (${c.id}, 'SIGNED_OUT', ${name}, ${v.id}, ${v.reg}, ${cleanText(body.callSign, 20) || v.call_sign}, ${c.level || "FULL"}, ${cleanText(body.notes, 500)}, 'QR form')`;
          return { serial: c.serial, action: "SIGNED_OUT" };
        }
        if (c.status !== "SIGNED_OUT") throw Object.assign(new Error(`Cylinder ${c.serial} isn't signed out.`), { status: 409 });
        const level = GAS_LEVELS[body.level] ? body.level : null;
        if (!level) throw Object.assign(new Error("Say how full the cylinder is."), { status: 400 });
        const status = level === "EMPTY" ? "EMPTY" : "IN_STORE";
        await tx`UPDATE gas_cylinders SET status = ${status}, level = ${level}, updated_at = now() WHERE id = ${c.id}`;
        await tx`INSERT INTO gas_movements (cylinder_id, action, person_name, vehicle_id, vehicle_reg, call_sign, level, notes, via)
          VALUES (${c.id}, 'SIGNED_IN', ${name}, ${v?.id || null}, ${v?.reg || null}, ${cleanText(body.callSign, 20) || v?.call_sign || null}, ${level}, ${cleanText(body.notes, 500)}, 'QR form')`;
        return { serial: c.serial, action: "SIGNED_IN", empty: level === "EMPTY" };
      });
      return json({ ok: true, ...out }, 201);
    } catch (err: any) {
      if (err?.status) return json({ error: err.message }, err.status);
      throw err;
    }
  }
  return json({ error: "Not found" }, 404);
}

// ---- Crew QR form (no login): /drug-bag ----
const PUBLIC_BAG_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_BAG_MAX_PER_IP = 40;

async function handlePublicDrugBagRequest(req: Request, path: string, method: string, ip: string): Promise<Response | null> {
  if (!path.startsWith("/api/public/drug-bags")) return null;

  if (path === "/api/public/drug-bags/setup" && method === "GET") {
    // Bag numbers and status only — never who has a bag.
    const bags = ((await listDrugBags(false)) as any[]).map(serializeDrugBag);
    const vehicles = await sql`SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg`;
    return json({
      bags: bags.map((b) => ({
        id: b.id,
        bagNumber: b.bagNumber,
        bagType: b.bagType,
        state: b.current ? "SIGNED_OUT" : b.status === "AVAILABLE" && b.expiryStatus !== "OVERDUE" ? "AVAILABLE" : "UNAVAILABLE",
        unavailableReason: b.current ? null
          : b.expiryStatus === "OVERDUE" ? "contains expired items"
          : b.status !== "AVAILABLE" ? (DRUG_BAG_STATUS_LABEL[b.status] || b.status).toLowerCase() : null,
      })),
      vehicles: (vehicles as any[]).map((v) => ({ id: v.id, reg: v.reg, callSign: v.call_sign })),
    });
  }

  if ((path === "/api/public/drug-bags/sign-out" || path === "/api/public/drug-bags/sign-in") && method === "POST") {
    const key = `public-bag:${ip}`;
    if (recentAttempts(key, PUBLIC_BAG_WINDOW_MS).length >= PUBLIC_BAG_MAX_PER_IP) {
      return json({ error: "Too many submissions from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    const body = await req.json().catch(() => ({}));
    const bag = body.bagId ? await getDrugBag(Number(body.bagId)) : null;
    if (!bag || !bag.active) return json({ error: "Choose the drug bag." }, 400);
    const actor: BagActor = { sub: null, name: null, via: "QR form" };
    if (path.endsWith("/sign-out")) {
      const r = await signOutDrugBag(bag, body, actor);
      if (r.error) return json({ error: r.error }, r.status || 400);
      return json({ ok: true, action: "SIGNED_OUT", bagNumber: bag.bag_number }, 201);
    }
    const r = await returnDrugBag(bag, body, actor);
    if (r.error) return json({ error: r.error }, r.status || 400);
    return json({ ok: true, action: "RETURNED", bagNumber: bag.bag_number, needsRestock: r.needsRestock, sealMismatch: r.sealMismatch }, 201);
  }

  return json({ error: "Not found" }, 404);
}

// Print page for drug bag QR codes: the vehicle check print page with
// drug-bag wording, reading from /api/medication/qr.
const DRUG_BAG_QR_PAGE = FLEET_QR_PAGE
  .replace("<title>Vehicle check QR codes</title>", "<title>Drug bag QR codes</title>")
  .replace("<h1>Vehicle check QR codes</h1>", "<h1>Drug bag sign in / sign out QR codes</h1>")
  .replace("Include general code (any vehicle)", "Include general code (any bag)")
  .replace("Fleet Management → Print QR codes", "Drug Bag Sign In / Sign Out → Print QR codes")
  .replace('fetch("/api/fleet/qr"', 'fetch("/api/medication/qr"')
  .replace("Could not load vehicles", "Could not load drug bags")
  .replace("Scan before every shift · no login", "Scan to sign out or sign in · no login")
  .replace('tag("VEHICLE DAILY CHECK", v.reg, [v.callSign, v.vehicleType].filter(Boolean).join(" · "), v.svg, "")', 'tag("DRUG BAG", v.reg, v.vehicleType || "", v.svg, "")')
  .replace('tag("VEHICLE DAILY CHECK", "Any vehicle", "Choose the vehicle on the form", d.generalSvg, " general")', 'tag("DRUG BAG SIGN OUT / IN", "Any bag", "Choose the bag on the form", d.generalSvg, " general")')
  .replace("No vehicles yet — add them in Fleet Management to get a code for each one.", "No drug bags yet — add them in Drug Bag Sign In / Sign Out to get a code for each one.");

async function handleMedicationRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/medication")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/medication/summary" && method === "GET") {
    const bags = ((await listDrugBags(false)) as any[]).map(serializeDrugBag);
    return json({
      total: bags.length,
      available: bags.filter((b) => b.status === "AVAILABLE" && b.expiryStatus !== "OVERDUE").length,
      signedOut: bags.filter((b) => b.status === "SIGNED_OUT").length,
      restock: bags.filter((b) => b.status === "RESTOCK").length,
      outOfService: bags.filter((b) => b.status === "OUT_OF_SERVICE").length,
      expired: bags.filter((b) => b.expiryStatus === "OVERDUE").length,
      expiringSoon: bags.filter((b) => b.expiryStatus === "DUE_SOON").length,
    });
  }

  if (path === "/api/medication/bags" && method === "GET") {
    return json(((await listDrugBags(url.searchParams.get("archived") === "1")) as any[]).map(serializeDrugBag));
  }

  if (path === "/api/medication/bags" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const bagNumber = normaliseBagNumber(body.bagNumber);
    if (!bagNumber) return json({ error: "Enter the drug bag number." }, 400);
    if (await bagNumberTaken(bagNumber, null)) return json({ error: `Drug bag ${bagNumber} already exists.` }, 400);
    const [row] = await sql`
      INSERT INTO drug_bags (bag_number, bag_type, seal_number, seal_colour, expiry_date, notes)
      VALUES (${bagNumber}, ${cleanText(body.bagType, 80)}, ${cleanText(body.sealNumber, 40)}, ${cleanSealColour(body.sealColour)}, ${cleanDate(body.expiryDate)}, ${cleanText(body.notes, 1000)})
      RETURNING id
    `;
    await logBagEvent(row.id, auth, "ADDED",
      `Drug bag ${bagNumber} added${cleanSealColour(body.sealColour) ? `, ${SEAL_COLOURS[cleanSealColour(body.sealColour)!].toLowerCase()} seal` : ""}${cleanDate(body.expiryDate) ? `, earliest expiry ${fmtDocDate(cleanDate(body.expiryDate))}` : ""} by ${auth.name}`);
    return json(serializeDrugBag(await getDrugBag(row.id)), 201);
  }

  if (path === "/api/medication/qr" && method === "GET") {
    const origin = publicOrigin(req);
    const qr = (text: string) => QRCode.toString(text, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    const generalUrl = `${origin}/drug-bag`;
    const bags = ((await listDrugBags(false)) as any[]).map(serializeDrugBag);
    // Same shape as the vehicle QR endpoint so the print page can be shared.
    return json({
      generalUrl,
      generalSvg: await qr(generalUrl),
      vehicles: await Promise.all(bags.map(async (b) => {
        const bUrl = `${origin}/drug-bag?bag=${encodeURIComponent(b.bagNumber.replace(/[^A-Za-z0-9]/g, ""))}`;
        return { id: b.id, reg: b.bagNumber, vehicleType: b.bagType, url: bUrl, svg: await qr(bUrl) };
      })),
    });
  }

  if (path === "/api/medication/movements" && method === "GET") {
    return json(((await listBagMovements({ limit: 500 })) as any[]).map(serializeBagMovement));
  }

  const m = path.match(/^\/api\/medication\/bags\/(\d+)(\/(sign-out|return|restock|history))?$/);
  if (!m) return json({ error: "Not found" }, 404);
  const id = Number(m[1]);
  const action = m[3] || null;
  const bag = await getDrugBag(id);
  if (!bag) return json({ error: "Drug bag not found" }, 404);

  if (!action && method === "PUT") {
    const body = await req.json().catch(() => ({}));
    const bagNumber = normaliseBagNumber(body.bagNumber) || bag.bag_number;
    if (await bagNumberTaken(bagNumber, id)) return json({ error: `Drug bag ${bagNumber} already exists.` }, 400);
    const active = body.active === false ? false : true;
    if (!active && bag.mv_id) return json({ error: "Sign this bag back in before archiving it." }, 400);
    // SIGNED_OUT is controlled by sign-out / sign-in; the rest can be set by hand.
    let status = bag.status;
    if (bag.mv_id) status = "SIGNED_OUT";
    else if (["AVAILABLE", "RESTOCK", "OUT_OF_SERVICE"].includes(body.status)) status = body.status;
    const next = {
      bag_type: cleanText(body.bagType, 80),
      seal_number: body.sealNumber === undefined ? bag.seal_number : cleanText(body.sealNumber, 40),
      seal_colour: body.sealColour === undefined ? bag.seal_colour : cleanSealColour(body.sealColour),
      expiry_date: cleanDate(body.expiryDate),
      notes: cleanText(body.notes, 1000),
    };
    await sql`
      UPDATE drug_bags SET bag_number = ${bagNumber}, bag_type = ${next.bag_type}, status = ${status},
        seal_number = ${next.seal_number}, seal_colour = ${next.seal_colour}, expiry_date = ${next.expiry_date}, notes = ${next.notes},
        active = ${active}, updated_at = now()
      WHERE id = ${id}
    `;
    const changes: string[] = [];
    if (bagNumber !== bag.bag_number) changes.push(`number ${bag.bag_number} → ${bagNumber}`);
    if ((bag.seal_number || null) !== next.seal_number) changes.push(`seal ${bag.seal_number || "none"} → ${next.seal_number || "none"}`);
    if ((bag.seal_colour || null) !== next.seal_colour) changes.push(`seal colour ${SEAL_COLOURS[bag.seal_colour] || "none"} → ${SEAL_COLOURS[next.seal_colour!] || "none"}`);
    if (toDateStr(bag.expiry_date) !== next.expiry_date) changes.push(`earliest expiry ${bag.expiry_date ? fmtDocDate(bag.expiry_date) : "none"} → ${next.expiry_date ? fmtDocDate(next.expiry_date) : "none"}`);
    if (bag.status !== status) changes.push(`status ${DRUG_BAG_STATUS_LABEL[bag.status]} → ${DRUG_BAG_STATUS_LABEL[status]}`);
    if ((bag.bag_type || null) !== next.bag_type) changes.push(`type → ${next.bag_type || "none"}`);
    if (bag.active !== active) changes.push(active ? "restored from archive" : "archived");
    if (changes.length) await logBagEvent(id, auth, "EDITED", `${changes.join("; ")} (by ${auth.name})`);
    return json(serializeDrugBag(await getDrugBag(id)));
  }

  if (action === "history" && method === "GET") {
    const movements = ((await listBagMovements({ bagId: id, limit: 500 })) as any[]).map(serializeBagMovement);
    const events = await sql`SELECT * FROM drug_bag_events WHERE bag_id = ${id} ORDER BY created_at DESC LIMIT 500`;
    return json({
      movements,
      events: (events as any[]).map((e) => ({ id: e.id, action: e.action, details: e.details, actorName: e.actor_name, createdAt: e.created_at })),
    });
  }

  if (action === "sign-out" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const r = await signOutDrugBag(bag, body, { sub: auth.sub, name: auth.name, via: null });
    if (r.error) return json({ error: r.error }, r.status || 400);
    return json(serializeDrugBag(await getDrugBag(id)));
  }

  if (action === "return" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const r = await returnDrugBag(bag, body, { sub: auth.sub, name: auth.name, via: null });
    if (r.error) return json({ error: r.error }, r.status || 400);
    return json({ ...serializeDrugBag(await getDrugBag(id)), sealMismatch: r.sealMismatch });
  }

  if (action === "restock" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    if (bag.mv_id) return json({ error: "Sign this bag back in before restocking it." }, 400);
    const colour = cleanSealColour(body.sealColour);
    const expiry = cleanDate(body.expiryDate);
    if (!colour) return json({ error: "Choose the seal colour (green or yellow)." }, 400);
    if (!expiry) return json({ error: "Enter the earliest expiry date of the items in the bag." }, 400);
    if (dueStatus(expiry) === "OVERDUE") return json({ error: "The earliest expiry date is in the past. Replace the expired items first." }, 400);
    await sql`
      UPDATE drug_bags SET status = 'AVAILABLE', seal_colour = ${colour}, seal_number = NULL, expiry_date = ${expiry}, updated_at = now()
      WHERE id = ${id}
    `;
    const notes = cleanText(body.notes, 1000);
    await logBagEvent(id, auth, "RESTOCKED",
      `Restocked and resealed: ${SEAL_COLOURS[colour].toLowerCase()} seal, earliest expiry ${fmtDocDate(expiry)}${notes ? ` — ${notes}` : ""} (by ${auth.name})`);
    return json(serializeDrugBag(await getDrugBag(id)));
  }

  return json({ error: "Not found" }, 404);
}

// =====================================================================
// Medication store: stock items with a minimum quantity, held in batches
// (each with its own expiry date and quantity). Stock is received, issued
// (earliest expiry first, never from expired batches), disposed of or
// recounted; every change is a movement with who, why and the new balance.
// Note: this is stock control, not a controlled drugs register.
// =====================================================================

const MED_MOVEMENT_LABEL: Record<string, string> = {
  RECEIVED: "Received",
  ISSUED: "Issued",
  DISPOSED: "Disposed",
  ADJUSTED: "Stock count adjustment",
  EXPIRY_CONFIRMED: "Expiry confirmed",
};

function cleanQty(v: any): number | null {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 1000000 ? n : null;
}

async function medItemRows(id: number | null, includeArchived: boolean) {
  return await sql`
    SELECT i.*,
      COALESCE((SELECT SUM(b.quantity) FROM med_batches b WHERE b.item_id = i.id), 0)::int AS total_qty,
      COALESCE((SELECT SUM(b.quantity) FROM med_batches b WHERE b.item_id = i.id AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)), 0)::int AS usable_qty,
      COALESCE((SELECT SUM(b.quantity) FROM med_batches b WHERE b.item_id = i.id AND b.expiry_date IS NULL), 0)::int AS unconfirmed_qty,
      (SELECT MIN(b.expiry_date) FROM med_batches b WHERE b.item_id = i.id AND b.quantity > 0) AS earliest_expiry,
      COALESCE((SELECT json_agg(json_build_object('id', b.id, 'batchNumber', b.batch_number, 'expiryDate', b.expiry_date,
        'quantity', b.quantity, 'receivedAt', b.received_at) ORDER BY b.expiry_date NULLS LAST, b.id)
        FROM med_batches b WHERE b.item_id = i.id AND b.quantity > 0), '[]'::json) AS batches
    FROM med_items i
    WHERE (${id}::int IS NULL OR i.id = ${id})
      AND (${includeArchived} OR i.active = TRUE OR ${id}::int IS NOT NULL)
    ORDER BY i.active DESC, lower(i.name), i.strength NULLS FIRST
  `;
}

function serializeMedItem(row: any) {
  const total = Number(row.total_qty || 0);
  const usable = Number(row.usable_qty || 0);
  const minQty = Number(row.min_qty || 0);
  const batches = (row.batches || []).map((b: any) => ({
    ...b,
    expiryDate: toDateStr(b.expiryDate),
    expiryStatus: dueStatus(b.expiryDate),
  }));
  return {
    id: row.id,
    name: row.name,
    strength: row.strength,
    form: row.form,
    unit: row.unit,
    minQty,
    location: row.location,
    notes: row.notes,
    active: row.active,
    totalQty: total,
    usableQty: usable, // excludes expired batches (includes stock whose expiry is still to confirm)
    expiredQty: total - usable,
    expiryToConfirmQty: Number(row.unconfirmed_qty || 0),
    earliestExpiry: toDateStr(row.earliest_expiry),
    expiryStatus: dueStatus(row.earliest_expiry),
    // Stock level is judged on in-date stock only.
    stockStatus: usable === 0 ? "OUT" : usable < minQty ? "LOW" : "OK",
    batches,
  };
}

async function getMedItem(id: number) {
  const [row] = await medItemRows(id, true);
  return row ? serializeMedItem(row) : null;
}

function serializeMedMovement(row: any) {
  return {
    id: row.id,
    itemId: row.item_id,
    itemName: row.item_name,
    itemStrength: row.item_strength,
    unit: row.unit,
    batchId: row.batch_id,
    batchNumber: row.batch_number,
    expiryDate: toDateStr(row.expiry_date),
    type: row.type,
    typeLabel: MED_MOVEMENT_LABEL[row.type] || row.type,
    quantity: row.quantity,
    balanceAfter: row.balance_after,
    reason: row.reason,
    reference: row.reference,
    actorName: row.actor_name,
    createdAt: row.created_at,
  };
}

async function listMedMovements(itemId: number | null, limit: number) {
  return await sql`
    SELECT m.*, i.name AS item_name, i.strength AS item_strength, i.unit, b.batch_number, b.expiry_date
    FROM med_movements m
    JOIN med_items i ON i.id = m.item_id
    LEFT JOIN med_batches b ON b.id = m.batch_id
    WHERE (${itemId}::int IS NULL OR m.item_id = ${itemId})
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ${limit}
  `;
}

async function medItemTotal(tx: any, itemId: number): Promise<number> {
  const [r] = await tx`SELECT COALESCE(SUM(quantity), 0)::int AS t FROM med_batches WHERE item_id = ${itemId}`;
  return Number(r.t);
}

// ---- Reading .xlsx files (Medication Store import) ----
// A minimal, dependency-light reader: an .xlsx file is a zip of XML parts.
// Only cell values are read (no formulas, styles or macros run).
function xmlDecode(s: string) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
}
function readXlsx(bytes: Uint8Array): { name: string; rows: any[][] }[] {
  let total = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      const want = f.name === "xl/workbook.xml" || f.name === "xl/_rels/workbook.xml.rels" || f.name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name);
      if (!want) return false;
      total += f.originalSize;
      if (total > 60 * 1024 * 1024) throw new Error("This spreadsheet is too large to import.");
      return true;
    },
  });
  const text = (n: string) => (files[n] ? strFromU8(files[n]) : "");
  const shared: string[] = [];
  for (const si of text("xl/sharedStrings.xml").match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push(xmlDecode((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<t[^>]*>|<\/t>/g, "")).join("")));
  }
  const rels: Record<string, string> = {};
  for (const r of text("xl/_rels/workbook.xml.rels").match(/<Relationship [^>]*>/g) || []) {
    const id = r.match(/Id="([^"]+)"/)?.[1]; const target = r.match(/Target="([^"]+)"/)?.[1];
    if (id && target) rels[id] = "xl/" + target.replace(/^\/?xl\//, "").replace(/^\//, "");
  }
  const out: { name: string; rows: any[][] }[] = [];
  for (const sh of text("xl/workbook.xml").match(/<sheet [^>]*>/g) || []) {
    const name = xmlDecode(sh.match(/name="([^"]*)"/)?.[1] || "");
    const rid = sh.match(/r:id="([^"]+)"/)?.[1] || "";
    const xml = text(rels[rid] || "");
    const rows: any[][] = [];
    for (const rowXml of xml.match(/<row[^>]*>[\s\S]*?<\/row>|<row[^>]*\/>/g) || []) {
      const rIdx = Number(rowXml.match(/<row[^>]* r="(\d+)"/)?.[1] || rows.length + 1) - 1;
      const row: any[] = [];
      for (const c of rowXml.match(/<c [^>]*\/>|<c [^>]*>[\s\S]*?<\/c>/g) || []) {
        const ref = c.match(/ r="([A-Z]+)\d+"/)?.[1] || "";
        let col = 0; for (const ch of ref) col = col * 26 + (ch.charCodeAt(0) - 64); col -= 1;
        const t = c.match(/ t="([^"]+)"/)?.[1];
        const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val: any = null;
        if (t === "s" && v != null) val = shared[Number(v)] ?? null;
        else if (t === "inlineStr") val = xmlDecode((c.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1]) || "");
        else if (t === "str" || t === "e") val = v != null ? xmlDecode(v) : null;
        else if (t === "b") val = v === "1";
        else if (v != null) val = Number(v);
        if (col >= 0 && col < 200) row[col] = val;
      }
      rows[rIdx] = row;
    }
    out.push({ name, rows: Array.from(rows, (r) => r || []) });
  }
  return out;
}
// ---- Crew import (5 Dec 2026) ----
function parseCsv(text: string): any[][] {
  const rows: any[][] = []; let row: any[] = []; let cell = ""; let q = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function crewGradeFrom(v: any): { grade: string | null; unknown: boolean } {
  const t = String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return { grade: null, unknown: false };
  if (/\bnqp ?2\b/.test(t)) return { grade: "NQP2", unknown: false };
  if (/\bnqp ?1?\b|newly qualified/.test(t)) return { grade: "NQP1", unknown: false };
  if (/\bpara(medic)?\b|\bhcpc\b/.test(t)) return { grade: "PARA", unknown: false };
  if (/\btech(nician)?\b|\bemt\b|\baap\b|associate ambulance/.test(t)) return { grade: "TECH", unknown: false };
  if (/\beca\b|emergency care|care assistant|\baca\b/.test(t)) return { grade: "ECA", unknown: false };
  if (/^other$/.test(t)) return { grade: "OTHER", unknown: false };
  return { grade: "OTHER", unknown: true };
}
function crewPhoneFrom(v: any): string | null {
  if (v == null || v === "") return null;
  let s = typeof v === "number" ? String(Math.round(v)) : String(v).trim();
  if (/^7\d{9}$/.test(s)) s = "0" + s; // Excel drops the leading 0 of mobile numbers
  if (/^447\d{9}$/.test(s)) s = "0" + s.slice(2);
  return s.slice(0, 40) || null;
}
async function planCrewImport(bytes: Uint8Array, isCsv: boolean) {
  let rows: any[][];
  if (isCsv) rows = parseCsv(new TextDecoder("utf-8").decode(bytes));
  else { const sheets = readXlsx(bytes); rows = (sheets.find((s) => s.rows.some((r) => r.some((c) => c != null && c !== ""))) || { rows: [] }).rows; }
  const norm = (v: any) => String(v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  // Header row: the first row (within the first 10) with a name column.
  const isName = (h: string) => ["name", "fullname", "staffname", "employeename", "crewname", "employee", "staffmember"].includes(h);
  let hIdx = -1;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const hs = (rows[i] || []).map(norm);
    if (hs.some(isName) || (hs.some((h) => ["firstname", "forename", "givenname"].includes(h)) && hs.some((h) => ["surname", "lastname", "familyname"].includes(h)))) { hIdx = i; break; }
  }
  if (hIdx < 0) throw new Error("Couldn't find a 'Name' column (or 'First name' and 'Surname' columns) in the first rows of the sheet.");
  const heads = (rows[hIdx] || []).map(norm);
  const col = (names: string[]) => heads.findIndex((h) => names.includes(h));
  const c = {
    name: heads.findIndex(isName),
    first: col(["firstname", "forename", "givenname"]), last: col(["surname", "lastname", "familyname"]),
    grade: col(["grade", "role", "qualification", "clinicalgrade", "jobtitle", "position", "skilllevel", "level"]),
    phone: col(["phone", "mobile", "telephone", "tel", "contactnumber", "mobilenumber", "phonenumber", "mobileno"]),
    email: col(["email", "emailaddress", "mail"]),
    rotas: col(["rota", "rotas", "workson", "type", "rotatype"]),
    base: col(["base", "station", "location", "homebase"]),
    notes: col(["notes", "note", "comments", "comment"]),
  };
  const existing = await sql`SELECT lower(name) AS n, lower(coalesce(email, '')) AS e FROM crew_members WHERE anonymised_at IS NULL`;
  const haveNames = new Set((existing as any[]).map((r) => r.n));
  const haveEmails = new Set((existing as any[]).map((r) => r.e).filter(Boolean));
  const seen = new Set<string>();
  const toAdd: any[] = []; const skipped: any[] = []; const unknownGrades = new Set<string>();
  const cell = (r: any[], i: number) => (i >= 0 && r[i] != null ? String(r[i]).trim() : "");
  const dataRows = rows.slice(hIdx + 1);
  if (dataRows.length > 1000) throw new Error("Couldn't import: the sheet has more than 1,000 rows. Split it into smaller files.");
  dataRows.forEach((r, i) => {
    r = r || [];
    const rowNo = hIdx + 2 + i;
    let name = c.name >= 0 ? cell(r, c.name) : [cell(r, c.first), cell(r, c.last)].filter(Boolean).join(" ");
    name = name.replace(/\s+/g, " ").slice(0, 120);
    if (!name) { if (r.some((x) => x != null && String(x).trim() !== "")) skipped.push({ row: rowNo, name: "", reason: "No name" }); return; }
    const key = name.toLowerCase();
    const email = cell(r, c.email).slice(0, 200) || null;
    if (haveNames.has(key) || (email && haveEmails.has(email.toLowerCase()))) { skipped.push({ row: rowNo, name, reason: "Already on the crew list" }); return; }
    if (seen.has(key)) { skipped.push({ row: rowNo, name, reason: "Appears twice in the file" }); return; }
    seen.add(key);
    const gText = cell(r, c.grade);
    const g = crewGradeFrom(gText);
    if (g.unknown) unknownGrades.add(gText.slice(0, 40));
    const rt = cell(r, c.rotas).toLowerCase();
    const rotas = /front/.test(rt) && /event/.test(rt) || /both/.test(rt) ? "BOTH" : /front/.test(rt) ? "FRONTLINE" : /event/.test(rt) ? "EVENTS" : "BOTH";
    toAdd.push({ row: rowNo, name, grade: g.grade, gradeText: gText || null, phone: crewPhoneFrom(c.phone >= 0 ? r[c.phone] : null), email, rotas,
      base: cell(r, c.base).slice(0, 80) || null, notes: cell(r, c.notes).slice(0, 1000) || null });
  });
  const found = Object.entries(c).filter(([, v]) => v >= 0).map(([k]) => k);
  return { toAdd, skipped, unknownGrades: [...unknownGrades], columnsFound: found };
}
function xlsxDate(v: any): string | null {
  if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  if (typeof v === "string") {
    const m = v.trim().match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
    if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1]))); if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10); }
  }
  return null;
}
const xNum = (v: any) => { const n = Number(String(v ?? "").trim()); return Number.isFinite(n) ? n : 0; };
const xNorm = (s: any) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Controlled drugs are left out (they belong in the Controlled Medication register).
const CD_NAME_PATTERN = /control(led)? drug|\bmorphine\b|oramorph|diamorphine|\bdiazepam\b|midazolam|ketamine|fentanyl|oxycodone|\bpethidine\b/i;

// Turns a stock workbook (a summary sheet with DRUG / Reorder Level / Current
// Stock columns, plus optional one-sheet-per-drug movement logs) into a plan.
// Nothing is written here. Staff names in the logs are never read.
async function planMedImport(bytes: Uint8Array) {
  const sheets = readXlsx(bytes);
  let dash: any = null, hdrRow = -1, cols: Record<string, number> = {};
  for (const sh of sheets) {
    for (let r = 0; r < Math.min(sh.rows.length, 15); r++) {
      const row = Array.from(sh.rows[r] || [], (c) => xNorm(c));
      const iDrug = row.findIndex((c) => c === "drug" || c === "drug name" || c === "medicine");
      const iStock = row.findIndex((c) => c.startsWith("current stock"));
      if (iDrug >= 0 && iStock >= 0) {
        dash = sh; hdrRow = r;
        cols = { drug: iDrug, stock: iStock, reorder: row.findIndex((c) => c.startsWith("reorder")), box: row.findIndex((c) => c.includes("each box") || c.startsWith("pack size")),
          tmin: row.findIndex((c) => c.startsWith("min temp")), tmax: row.findIndex((c) => c.startsWith("max temp")) };
        break;
      }
    }
    if (dash) break;
  }
  if (!dash) throw new Error("Couldn't find the stock list. The first sheet needs columns headed DRUG and Current Stock.");
  // Batch numbers / expiries seen on each drug's own sheet (hints for the shelf check).
  const hintSheets = sheets.filter((s) => s !== dash).map((s) => {
    const title = String((s.rows[0] || [])[1] ?? s.name).trim();
    const hdr = Array.from(s.rows[1] || [], (c) => xNorm(c));
    const iB = hdr.indexOf("batch"), iE = hdr.findIndex((c) => c.startsWith("exp"));
    const seen = new Map<string, string | null>();
    if (iB >= 0) for (const row of s.rows.slice(2)) {
      const b = row?.[iB] == null ? "" : String(row[iB]).trim();
      if (!b || /transfer|damaged|^-+$/i.test(b)) continue;
      const e = iE >= 0 ? xlsxDate(row[iE]) : null;
      const key = b.replace(/^0+/, "") || b;
      if (!seen.has(key) || (e && !seen.get(key))) seen.set(key, e);
    }
    return { title, first: xNorm(title).split(" ")[0], stock: xNum((s.rows[0] || [])[0]), seen };
  });
  const existing = new Set(((await sql`SELECT lower(name) AS n FROM med_items WHERE active`) as any[]).map((r) => r.n));
  const items: any[] = [], skipped: any[] = [];
  const seenNames = new Set<string>();
  for (const row of dash.rows.slice(hdrRow + 1)) {
    const name = String(row?.[cols.drug] ?? "").replace(/\s+/g, " ").trim();
    if (!name || /^total/i.test(name)) continue;
    const stock = Math.max(0, Math.round(xNum(row[cols.stock])));
    const reorder = cols.reorder >= 0 ? Math.max(0, Math.round(xNum(row[cols.reorder]))) : 0;
    if (CD_NAME_PATTERN.test(name)) { skipped.push({ name, reason: "Controlled drug (use the Controlled Medication register)" }); continue; }
    const cleanName = name.slice(0, 120);
    if (existing.has(cleanName.toLowerCase()) || seenNames.has(cleanName.toLowerCase())) { skipped.push({ name, reason: "Already in the store" }); continue; }
    seenNames.add(cleanName.toLowerCase());
    const notes: string[] = [];
    const box = cols.box >= 0 ? Math.round(xNum(row[cols.box])) : 0;
    if (box > 1) notes.push(`Supplied in packs of ${box}.`);
    const tmin = cols.tmin >= 0 ? row[cols.tmin] : null, tmax = cols.tmax >= 0 ? row[cols.tmax] : null;
    if (tmin != null && tmax != null && tmin !== "" && tmax !== "") notes.push(`Store between ${tmin}°C and ${tmax}°C.`);
    const first = xNorm(name).split(" ")[0];
    const match = hintSheets.filter((h) => h.first === first && h.stock === stock);
    const hint = match.length === 1 ? [...match[0].seen.entries()].map(([b, e]) => `${b}${e ? ` (exp ${e.split("-").reverse().join("/")})` : ""}`) : [];
    if (hint.length) notes.push(`Batches seen in the spreadsheet: ${hint.slice(0, 8).join(", ")}.`);
    items.push({ name: cleanName, minQty: reorder, stock, notes: notes.join(" ") || null });
  }
  return { sheetName: dash.name, items, skipped, totalUnits: items.reduce((n, i) => n + i.stock, 0) };
}

async function medStoreSummary() {
  const items = ((await medItemRows(null, false)) as any[]).map(serializeMedItem);
  const batches = items.flatMap((i) => i.batches);
  return {
    items: items.length,
    lowStock: items.filter((i) => i.stockStatus === "LOW").length,
    outOfStock: items.filter((i) => i.stockStatus === "OUT").length,
    expiredBatches: batches.filter((b) => b.expiryStatus === "OVERDUE").length,
    expiringSoonBatches: batches.filter((b) => b.expiryStatus === "DUE_SOON").length,
    expiryToConfirmBatches: batches.filter((b) => !b.expiryDate).length,
  };
}

// =====================================================================
// Managers' meetings: daily huddle and weekly meeting. Each meeting has a
// fixed agenda with notes, a snapshot of live Dynamo figures, attendees,
// and actions that carry forward until done. Finalising locks the minutes.
// =====================================================================

const MEETING_TYPES: Record<string, { label: string; agenda: { key: string; title: string; hint: string }[] }> = {
  DAILY: {
    label: "Daily meeting",
    agenda: [
      { key: "staffing", title: "Staffing & shift cover", hint: "Sickness, gaps in today's rota, cover arranged" },
      { key: "fleet", title: "Vehicles & equipment", hint: "Vehicles off road, defects, equipment issues" },
      { key: "incidents", title: "Incidents (last 24 hours)", hint: "New incidents, anything urgent or high severity" },
      { key: "medication", title: "Drug bags & medication", hint: "Bags out, restocks, low stock, expiries" },
      { key: "safety", title: "Safety alerts & anything else", hint: "Alerts to brief, other issues for today" },
    ],
  },
  WEEKLY: {
    label: "Weekly meeting",
    agenda: [
      { key: "actions", title: "Review of last week's actions", hint: "Progress on open actions (listed below)" },
      { key: "incidents", title: "Incidents & investigations", hint: "New this week, open and overdue investigations, themes" },
      { key: "regulatory", title: "Regulatory reporting (RIDDOR / CQC / duty of candour)", hint: "Notifications due or overdue" },
      { key: "capa", title: "Corrective actions", hint: "Overdue and completed corrective actions" },
      { key: "fleet", title: "Fleet", hint: "Vehicles off road, defects, MOT / service / insurance due" },
      { key: "medication", title: "Medication & drug bags", hint: "Stock below minimum, expiries, waste, bag issues" },
      { key: "staffing", title: "Staffing & training", hint: "Rota, recruitment, training and supervision" },
      { key: "aob", title: "Any other business", hint: "" },
    ],
  },
};

// Live figures for the meeting, grouped by agenda item. Daily looks back 24
// hours, weekly 7 days.
async function buildMeetingSnapshot(type: string) {
  const hours = type === "DAILY" ? 24 : 24 * 7;
  const since = Date.now() - hours * 3600000;
  const daysToRespond = await getDaysToRespond();
  const hoursToAllocate = await getHoursToAllocate();
  const incRows = await sql`
    SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, NULL AS related_incident_ref
    FROM incidents i LEFT JOIN users u ON u.id = i.reported_by LEFT JOIN users m ON m.id = i.responsible_manager_id
    WHERE i.anonymised_at IS NULL
  `;
  const incidents = (incRows as any[]).map((r) => serializeIncident(r, daysToRespond, hoursToAllocate));
  const open = incidents.filter((i) => i.status !== "CLOSED");
  const brief = (i: any) => ({ ref: i.ref, category: CATEGORY_LABEL_MAP[i.category] || i.category || "Not set", severity: i.severity, status: i.status });
  const newOnes = incidents.filter((i) => new Date(i.createdAt).getTime() >= since);
  const candour = open.filter((i) => ["DECISION_NEEDED", "RED", "AMBER", "GREEN", "AWAITING_FINDINGS"].includes(i.compliance.candour?.state));
  const riddor = open.filter((i) => i.compliance.riddor && i.compliance.riddor.state !== "DONE");
  const cqc = open.filter((i) => i.compliance.cqc && i.compliance.cqc.state !== "DONE");

  const overdueActions = await sql`
    SELECT ca.description, ca.due_date, i.ref, o.name AS owner FROM corrective_actions ca
    JOIN incidents i ON i.id = ca.incident_id LEFT JOIN users o ON o.id = ca.owner_id
    WHERE ca.status <> 'DONE' AND ca.due_date IS NOT NULL AND ca.due_date < CURRENT_DATE ORDER BY ca.due_date LIMIT 20
  `;
  const [{ n: actionsDone }] = await sql`
    SELECT COUNT(*)::int AS n FROM corrective_actions WHERE status = 'DONE' AND completed_at >= to_timestamp(${since / 1000})
  `;

  const vehicles = ((await listVehicles(false)) as any[]).map(serializeVehicle);
  const today = new Date().toISOString().slice(0, 10);
  const offRoad = vehicles.filter((v) => v.status !== "AVAILABLE").map((v) => ({ reg: v.reg, callSign: v.callSign, status: v.status }));
  const notChecked = vehicles.filter((v) => v.status === "AVAILABLE" && (!v.lastCheckAt || toDateStr(v.lastCheckAt)! < today)).map((v) => v.callSign ? `${v.callSign} (${v.reg})` : v.reg);
  const dueKeys = [["motStatus", "MOT"], ["serviceStatus", "Service"], ["insuranceStatus", "Insurance"], ["taxStatus", "Tax"]] as const;
  const fleetDue = vehicles.flatMap((v) => dueKeys.filter(([k]) => v[k] === "OVERDUE" || v[k] === "DUE_SOON")
    .map(([k, l]) => `${v.reg}: ${l} ${v[k] === "OVERDUE" ? "overdue" : "due within 30 days"}`));
  const openDefects = vehicles.reduce((n, v) => n + v.openDefects, 0);
  const oosRows = await sql`
    SELECT o.*, v.reg AS vehicle_reg, v.call_sign AS vehicle_call_sign FROM vehicle_oos o JOIN vehicles v ON v.id = o.vehicle_id
    WHERE o.ended_at IS NULL OR o.ended_at >= to_timestamp(${since / 1000}) ORDER BY o.started_at
  `;
  const oos = (oosRows as any[]).map(serializeOos).map((o) => ({
    vehicle: (o.callSign || o.vehicleCallSign) ? `${o.callSign || o.vehicleCallSign} (${o.vehicleReg})` : o.vehicleReg,
    reason: o.reason, open: o.open, minutes: o.minutes, startedAt: o.startedAt,
  }));
  const [{ n: unsafeDefects }] = await sql`SELECT COUNT(*)::int AS n FROM vehicle_defects WHERE status = 'OPEN' AND unsafe = TRUE`;

  const bags = ((await listDrugBags(false)) as any[]).map(serializeDrugBag);
  const bagsOut = bags.filter((b) => b.current).map((b) => ({
    bagNumber: b.bagNumber, to: b.current.signedOutTo,
    for: b.current.deployment === "EVENTS" ? `Event: ${b.current.eventName || ""}` : b.current.deployment === "FRONTLINE" ? "Frontline" : null,
    hours: Math.floor((Date.now() - new Date(b.current.signedOutAt).getTime()) / 3600000),
  }));
  const bagsRestock = bags.filter((b) => !b.current && b.status === "RESTOCK").map((b) => b.bagNumber);
  const bagsExpired = bags.filter((b) => b.expiryStatus === "OVERDUE").map((b) => b.bagNumber);
  const items = ((await medItemRows(null, false)) as any[]).map(serializeMedItem);
  const lowStock = items.filter((i) => i.stockStatus !== "OK").map((i) => ({ item: [i.name, i.strength].filter(Boolean).join(" "), qty: i.usableQty, min: i.minQty, unit: i.unit }));
  const store = await medStoreSummary();
  const [{ n: activeAlerts }] = await sql`SELECT COUNT(*)::int AS n FROM safety_alerts WHERE active = TRUE`;

  return {
    takenAt: new Date().toISOString(),
    periodHours: hours,
    incidents: {
      newCount: newOnes.length,
      newList: newOnes.slice(0, 15).map(brief),
      open: open.length,
      highOpen: open.filter((i) => i.severity === "HIGH" || i.severity === "CRITICAL").map(brief),
      overdueResponse: open.filter((i) => i.responseStatus === "RED").map(brief),
      unallocated: open.filter((i) => i.allocationStatus === "RED").map(brief),
    },
    regulatory: {
      candour: candour.map((i) => ({ ref: i.ref, state: i.compliance.candour.state })),
      riddor: riddor.map((i) => ({ ref: i.ref, state: i.compliance.riddor.state, dueAt: i.compliance.riddor.dueAt })),
      cqc: cqc.map((i) => ({ ref: i.ref, state: i.compliance.cqc.state })),
    },
    capa: {
      overdue: (overdueActions as any[]).map((a) => ({ ref: a.ref, description: a.description, owner: a.owner, dueDate: toDateStr(a.due_date) })),
      completed: Number(actionsDone),
    },
    fleet: { vehicles: vehicles.length, offRoad, openDefects, notChecked, due: fleetDue, oos, unsafeDefects },
    medication: {
      bagsOut, bagsRestock, bagsExpired, lowStock,
      expiredBatches: store.expiredBatches, expiringSoonBatches: store.expiringSoonBatches,
    },
    safety: { activeAlerts: Number(activeAlerts) },
  };
}

function serializeMeeting(row: any) {
  const def = MEETING_TYPES[row.type];
  return {
    id: row.id,
    type: row.type,
    typeLabel: def?.label || row.type,
    meetingDate: toDateStr(row.meeting_date),
    chair: row.chair,
    attendees: row.attendees,
    apologies: row.apologies,
    notes: row.notes || {},
    agenda: def?.agenda || [],
    snapshot: row.snapshot,
    status: row.status,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedByName: row.updated_by_name,
    finalisedByName: row.finalised_by_name,
    finalisedAt: row.finalised_at,
    openActions: row.open_actions !== undefined ? Number(row.open_actions) : undefined,
    totalActions: row.total_actions !== undefined ? Number(row.total_actions) : undefined,
  };
}

function serializeMeetingAction(row: any) {
  return {
    id: row.id,
    meetingId: row.meeting_id,
    meetingDate: toDateStr(row.meeting_date),
    meetingType: row.meeting_type,
    description: row.description,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    dueDate: toDateStr(row.due_date),
    status: row.status,
    overdue: row.status !== "DONE" && !!row.due_date && dueStatus(row.due_date) === "OVERDUE",
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    completedByName: row.completed_by_name,
    completionNote: row.completion_note,
  };
}

async function getMeeting(id: number) {
  const [row] = await sql`
    SELECT mt.*, cu.name AS created_by_name, uu.name AS updated_by_name, fu.name AS finalised_by_name
    FROM meetings mt
    LEFT JOIN users cu ON cu.id = mt.created_by
    LEFT JOIN users uu ON uu.id = mt.updated_by
    LEFT JOIN users fu ON fu.id = mt.finalised_by
    WHERE mt.id = ${id}
  `;
  return row || null;
}

async function meetingActionRows(where: { meetingId?: number; openOnly?: boolean; type?: string }) {
  const meetingId = where.meetingId ?? null;
  const openOnly = !!where.openOnly;
  const type = where.type ?? null;
  return await sql`
    SELECT a.*, mt.meeting_date, mt.type AS meeting_type, o.name AS owner_name, c.name AS created_by_name, d.name AS completed_by_name
    FROM meeting_actions a
    JOIN meetings mt ON mt.id = a.meeting_id
    LEFT JOIN users o ON o.id = a.owner_id
    LEFT JOIN users c ON c.id = a.created_by
    LEFT JOIN users d ON d.id = a.completed_by
    WHERE (${meetingId}::int IS NULL OR a.meeting_id = ${meetingId})
      AND (${openOnly} = FALSE OR a.status <> 'DONE')
      AND (${type}::text IS NULL OR mt.type = ${type})
    ORDER BY (a.status = 'DONE'), a.due_date NULLS LAST, a.created_at
  `;
}

// =====================================================================
// Controlled drugs register (Misuse of Drugs Regulations 2001, reg. 19-20).
// One section per drug / form / strength at each location, entries in
// chronological order with a running balance. Entries are never edited
// or deleted: mistakes are put right with a CORRECTION entry that refers
// to the original. Every entry has a witness (a second Dynamo user who
// confirms with their password, or a named witness). Destruction needs an
// authorised witness. A stock check that doesn't match the register raises
// a high-severity incident instead of changing the balance.
// =====================================================================

const CD_ENTRY_TYPES: Record<string, { label: string; sign: 1 | -1 | 0 }> = {
  OPENING: { label: "Opening balance", sign: 1 },
  RECEIVED: { label: "Received", sign: 1 },
  ADMINISTERED: { label: "Administered to patient", sign: -1 },
  ISSUED: { label: "Issued", sign: -1 },
  RETURNED: { label: "Returned to stock", sign: 1 },
  DESTROYED: { label: "Destroyed", sign: -1 },
  STOCK_CHECK: { label: "Stock check", sign: 0 },
  CORRECTION: { label: "Correction", sign: 0 },
};
const CD_SCHEDULES = ["2", "3", "4", "5"];
const CD_STOCK_CHECK_DAYS = 7;

function serializeCdDrug(row: any) {
  const last = row.last_check_at ? new Date(row.last_check_at) : null;
  const checkOverdue = !last || Date.now() - last.getTime() > CD_STOCK_CHECK_DAYS * 86400000;
  return {
    id: row.id,
    name: row.name,
    form: row.form,
    strength: row.strength,
    schedule: row.schedule,
    unit: row.unit,
    location: row.location,
    minQty: Number(row.min_qty || 0),
    active: row.active,
    balance: Number(row.balance || 0),
    entryCount: Number(row.entry_count || 0),
    lastCheckAt: row.last_check_at,
    lastCheckOk: row.last_check_ok,
    checkOverdue,
    openDiscrepancies: Number(row.open_discrepancies || 0),
    belowMin: Number(row.balance || 0) < Number(row.min_qty || 0),
    createdAt: row.created_at,
  };
}

async function cdDrugRows(id: number | null, includeArchived: boolean) {
  return await sql`
    SELECT d.*,
      (SELECT COUNT(*) FROM cd_entries e WHERE e.drug_id = d.id) AS entry_count,
      (SELECT MAX(e.occurred_at) FROM cd_entries e WHERE e.drug_id = d.id AND e.type = 'STOCK_CHECK') AS last_check_at,
      (SELECT NOT e.discrepancy FROM cd_entries e WHERE e.drug_id = d.id AND e.type = 'STOCK_CHECK' ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) AS last_check_ok,
      (SELECT COUNT(*) FROM cd_entries e WHERE e.drug_id = d.id AND e.discrepancy AND NOT EXISTS
        (SELECT 1 FROM cd_entries c WHERE c.drug_id = d.id AND c.type = 'STOCK_CHECK' AND NOT c.discrepancy AND c.id > e.id)) AS open_discrepancies
    FROM cd_drugs d
    WHERE (${id}::int IS NULL OR d.id = ${id}) AND (${includeArchived} OR d.active OR ${id}::int IS NOT NULL)
    ORDER BY d.active DESC, lower(d.location) NULLS FIRST, lower(d.name), d.strength
  `;
}

function serializeCdEntry(row: any) {
  return {
    id: row.id,
    drugId: row.drug_id,
    type: row.type,
    typeLabel: CD_ENTRY_TYPES[row.type]?.label || row.type,
    quantity: row.quantity,
    balanceAfter: row.balance_after,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    lateReason: row.late_reason,
    supplier: row.supplier,
    supplierAddress: row.supplier_address,
    reference: row.reference,
    batch: row.batch,
    expiryDate: toDateStr(row.expiry_date),
    patientRef: row.patient_ref,
    administeredBy: row.administered_by,
    issuedTo: row.issued_to,
    reason: row.reason,
    notes: row.notes,
    countedQty: row.counted_qty,
    expectedQty: row.expected_qty,
    discrepancy: row.discrepancy,
    incidentId: row.incident_id,
    incidentRef: row.incident_ref,
    correctsEntryId: row.corrects_entry_id,
    recordedByName: row.recorded_by_name,
    witnessName: row.witness_name,
    witnessRole: row.witness_role,
    witnessVerified: row.witness_verified,
    authorisedWitnessName: row.authorised_witness_name,
    authorisedWitnessRole: row.authorised_witness_role,
    authorisation: row.authorisation,
  };
}

async function cdEntryRows(drugId: number) {
  return await sql`
    SELECT e.*, u.name AS recorded_by_name, i.ref AS incident_ref
    FROM cd_entries e LEFT JOIN users u ON u.id = e.recorded_by LEFT JOIN incidents i ON i.id = e.incident_id
    WHERE e.drug_id = ${drugId}
    ORDER BY e.occurred_at ASC, e.id ASC
  `;
}

// Witness: a second Dynamo user confirming with their password, or a named
// witness who isn't a Dynamo user.
async function resolveCdWitness(w: any, auth: any): Promise<{ error?: string; userId?: number | null; name?: string; role?: string | null; verified?: boolean }> {
  if (!w || typeof w !== "object") return { error: "A witness is required for every controlled drug entry." };
  if (w.mode === "USER") {
    const userId = Number(w.userId);
    if (!userId) return { error: "Choose the witness." };
    if (userId === auth.sub) return { error: "The witness must be a different person from the one making the entry." };
    const [u] = await sql`SELECT id, name, password_hash, active FROM users WHERE id = ${userId}`;
    if (!u || !u.active) return { error: "That witness account isn't active." };
    const key = `cd-witness:${userId}`;
    if (recentAttempts(key, LOGIN_WINDOW_MS).length >= LOGIN_MAX_PER_EMAIL) return { error: "Too many wrong witness passwords. Try again in 15 minutes." };
    const ok = await bcrypt.compare(String(w.password || ""), u.password_hash);
    if (!ok) { recordAttempt(key); return { error: "The witness password isn't right." }; }
    attemptBuckets.delete(key);
    return { userId: u.id, name: u.name, role: cleanText(w.role, 80), verified: true };
  }
  if (w.mode === "OTHER") {
    const name = cleanText(w.name, 120);
    const role = cleanText(w.role, 80);
    if (!name || !role) return { error: "Enter the witness's name and role." };
    if (samePerson(name, auth.name)) return { error: "The witness must be a different person from the one making the entry." };
    return { userId: null, name, role, verified: false };
  }
  return { error: "Choose how the entry is witnessed." };
}

async function handleControlledDrugsRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/cd")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/cd/drugs" && method === "GET") {
    return json(((await cdDrugRows(null, url.searchParams.get("archived") === "1")) as any[]).map(serializeCdDrug));
  }

  if (path === "/api/cd/drugs" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const name = cleanText(body.name, 120);
    const form = cleanText(body.form, 60);
    const strength = cleanText(body.strength, 60);
    const location = cleanText(body.location, 80);
    if (!name || !form || !strength) return json({ error: "Enter the drug name, form and strength — each gets its own register section." }, 400);
    if (!location) return json({ error: "Enter the location (premises) this register section is kept at." }, 400);
    const schedule = CD_SCHEDULES.includes(String(body.schedule)) ? String(body.schedule) : null;
    if (!schedule) return json({ error: "Choose the schedule." }, 400);
    const minQty = cleanQty(body.minQty ?? 0);
    const opening = cleanQty(body.openingBalance ?? 0);
    if (minQty === null || opening === null) return json({ error: "Quantities must be 0 or more." }, 400);
    const [dup] = await sql`
      SELECT id FROM cd_drugs WHERE active AND lower(name) = lower(${name}) AND lower(form) = lower(${form})
        AND lower(strength) = lower(${strength}) AND lower(location) = lower(${location})
    `;
    if (dup) return json({ error: "A register section for this drug, form and strength already exists at that location." }, 400);
    const witness = await resolveCdWitness(body.witness, auth);
    if (witness.error) return json({ error: witness.error }, 400);
    const id = await sql.begin(async (tx: any) => {
      const [d] = await tx`
        INSERT INTO cd_drugs (name, form, strength, schedule, unit, location, min_qty, balance)
        VALUES (${name}, ${form}, ${strength}, ${schedule}, ${cleanText(body.unit, 30) || "units"}, ${location}, ${minQty}, ${opening})
        RETURNING id
      `;
      await tx`
        INSERT INTO cd_entries (drug_id, type, quantity, balance_after, occurred_at, reason, recorded_by,
          witness_user_id, witness_name, witness_role, witness_verified)
        VALUES (${d.id}, 'OPENING', ${opening}, ${opening}, now(), ${cleanText(body.openingNote, 300) || "Register section opened"}, ${auth.sub},
          ${witness.userId}, ${witness.name}, ${witness.role}, ${witness.verified})
      `;
      return d.id;
    });
    const [row] = await cdDrugRows(id, true);
    return json(serializeCdDrug(row), 201);
  }

  if (path === "/api/cd/summary" && method === "GET") {
    const drugs = ((await cdDrugRows(null, false)) as any[]).map(serializeCdDrug);
    return json({
      sections: drugs.length,
      checkOverdue: drugs.filter((d) => d.checkOverdue).length,
      openDiscrepancies: drugs.reduce((n, d) => n + d.openDiscrepancies, 0),
      belowMin: drugs.filter((d) => d.belowMin).length,
      stockCheckDays: CD_STOCK_CHECK_DAYS,
    });
  }

  const m = path.match(/^\/api\/cd\/drugs\/(\d+)(\/entries)?$/);
  if (!m) return json({ error: "Not found" }, 404);
  const id = Number(m[1]);
  const [drugRow] = await cdDrugRows(id, true);
  if (!drugRow) return json({ error: "Register section not found" }, 404);

  if (!m[2] && method === "PUT") {
    // Details only; the balance changes only through entries.
    const body = await req.json().catch(() => ({}));
    const minQty = body.minQty === undefined ? drugRow.min_qty : cleanQty(body.minQty);
    if (minQty === null) return json({ error: "Minimum must be 0 or more." }, 400);
    const active = body.active === false ? false : true;
    if (!active && Number(drugRow.balance) > 0) return json({ error: "The balance must be 0 before a register section is closed." }, 400);
    await sql`UPDATE cd_drugs SET min_qty = ${minQty}, unit = ${cleanText(body.unit, 30) || drugRow.unit}, active = ${active}, updated_at = now() WHERE id = ${id}`;
    const [row] = await cdDrugRows(id, true);
    return json(serializeCdDrug(row));
  }

  if (m[2] && method === "GET") {
    return json({ drug: serializeCdDrug(drugRow), entries: ((await cdEntryRows(id)) as any[]).map(serializeCdEntry) });
  }

  if (m[2] && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const type = String(body.type || "").toUpperCase();
    const def = CD_ENTRY_TYPES[type];
    if (!def || type === "OPENING") return json({ error: "Choose the type of entry." }, 400);
    if (!drugRow.active) return json({ error: "This register section is closed." }, 400);

    // When it happened: not in the future; more than a day back needs a reason.
    const occurred = body.occurredAt ? new Date(body.occurredAt) : new Date();
    if (isNaN(occurred.getTime())) return json({ error: "Enter a valid date and time." }, 400);
    if (occurred.getTime() > Date.now() + 5 * 60000) return json({ error: "The date and time can't be in the future." }, 400);
    const lateReason = cleanText(body.lateReason, 300);
    if (Date.now() - occurred.getTime() > 36 * 3600000 && !lateReason) {
      return json({ error: "Entries should be made on the day or the next day. Give a reason for this late entry.", lateReasonRequired: true }, 400);
    }

    const qty = type === "STOCK_CHECK" ? 0 : type === "CORRECTION" ? Math.round(Number(body.quantity)) : cleanQty(body.quantity);
    if (type !== "STOCK_CHECK" && type !== "CORRECTION" && !qty) return json({ error: "Enter the quantity." }, 400);
    if (type === "CORRECTION" && (!Number.isFinite(qty as number) || qty === 0)) return json({ error: "Enter the correction as a positive or negative quantity." }, 400);

    const f: any = {
      supplier: cleanText(body.supplier, 160), supplierAddress: cleanText(body.supplierAddress, 300),
      reference: cleanText(body.reference, 120), batch: cleanText(body.batch, 60), expiry: cleanDate(body.expiryDate),
      patientRef: cleanText(body.patientRef, 120), administeredBy: cleanText(body.administeredBy, 120),
      issuedTo: cleanText(body.issuedTo, 160), reason: cleanText(body.reason, 500), notes: cleanText(body.notes, 1000),
      awName: cleanText(body.authorisedWitnessName, 120), awRole: cleanText(body.authorisedWitnessRole, 120),
      authorisation: cleanText(body.authorisation, 160),
    };
    if (type === "RECEIVED" && (!f.supplier || !f.reference)) return json({ error: "Enter who supplied it and the requisition / invoice reference." }, 400);
    if (type === "ADMINISTERED" && (!f.patientRef || !f.administeredBy)) return json({ error: "Enter the incident or patient record reference, and who administered it." }, 400);
    if (type === "ISSUED" && !f.issuedTo) return json({ error: "Enter who or where it was issued to." }, 400);
    if (type === "RETURNED" && !f.reason) return json({ error: "Enter who returned it and why." }, 400);
    if (type === "DESTROYED" && (!f.reason || !f.awName || !f.awRole || !f.authorisation)) {
      return json({ error: "Destruction must be witnessed by an authorised witness: enter the reason, and the authorised witness's name, role and authorisation." }, 400);
    }
    if (type === "CORRECTION" && !f.reason) return json({ error: "Give the reason for the correction." }, 400);
    let correctsId: number | null = null;
    if (type === "CORRECTION") {
      correctsId = Number(body.correctsEntryId) || null;
      if (!correctsId) return json({ error: "Choose the entry being corrected." }, 400);
      const [orig] = await sql`SELECT id FROM cd_entries WHERE id = ${correctsId} AND drug_id = ${id}`;
      if (!orig) return json({ error: "That entry isn't in this register section." }, 400);
    }
    let counted: number | null = null;
    if (type === "STOCK_CHECK") {
      counted = cleanQty(body.countedQty);
      if (counted === null) return json({ error: "Enter the quantity counted." }, 400);
    }

    const witness = await resolveCdWitness(body.witness, auth);
    if (witness.error) return json({ error: witness.error }, 400);

    let result: any;
    try {
      result = await sql.begin(async (tx: any) => {
        const [d] = await tx`SELECT balance FROM cd_drugs WHERE id = ${id} FOR UPDATE`;
        const before = Number(d.balance);
        const change = type === "STOCK_CHECK" ? 0 : type === "CORRECTION" ? (qty as number) : def.sign * (qty as number);
        const after = before + change;
        if (after < 0) throw new Error(`That would take the balance below zero (balance is ${before}).`);
        const discrepancy = type === "STOCK_CHECK" ? counted !== before : false;
        if (discrepancy && !f.reason) throw new Error(`The count (${counted}) doesn't match the register balance (${before}). Explain what's been found — an incident will be raised.`);
        const [e] = await tx`
          INSERT INTO cd_entries (drug_id, type, quantity, balance_after, occurred_at, late_reason, supplier, supplier_address,
            reference, batch, expiry_date, patient_ref, administered_by, issued_to, reason, notes, counted_qty, expected_qty,
            discrepancy, corrects_entry_id, recorded_by, witness_user_id, witness_name, witness_role, witness_verified,
            authorised_witness_name, authorised_witness_role, authorisation)
          VALUES (${id}, ${type}, ${change}, ${after}, ${occurred.toISOString()}, ${lateReason}, ${f.supplier}, ${f.supplierAddress},
            ${f.reference}, ${f.batch}, ${f.expiry}, ${f.patientRef}, ${f.administeredBy}, ${f.issuedTo}, ${f.reason}, ${f.notes},
            ${counted}, ${type === "STOCK_CHECK" ? before : null}, ${discrepancy}, ${correctsId}, ${auth.sub},
            ${witness.userId}, ${witness.name}, ${witness.role}, ${witness.verified}, ${f.awName}, ${f.awRole}, ${f.authorisation})
          RETURNING id
        `;
        if (change !== 0) await tx`UPDATE cd_drugs SET balance = ${after}, updated_at = now() WHERE id = ${id}`;
        return { entryId: e.id, discrepancy, before };
      });
    } catch (err: any) {
      return json({ error: err.message || "Failed to save the entry" }, 400);
    }

    // Stock discrepancy: raise a high-severity medication incident.
    if (result.discrepancy) {
      const label = `${drugRow.name} ${drugRow.strength} ${drugRow.form}`;
      const ref = await nextIncidentRef();
      const description =
        `Controlled drug stock discrepancy found at a stock check (${drugRow.location}).\n` +
        `Drug: ${label} (Schedule ${drugRow.schedule}).\n` +
        `Register balance: ${result.before} ${drugRow.unit}. Counted: ${counted} ${drugRow.unit}.\n` +
        `Checked by ${auth.name}, witnessed by ${witness.name}.\nFindings: ${f.reason}`;
      const [inc] = await sql`
        INSERT INTO incidents (ref, reported_by, occurred_at, location, severity, category, description, status, responsible_manager_id)
        VALUES (${ref}, ${auth.sub}, ${occurred.toISOString()}, ${drugRow.location}, 'HIGH', 'MEDICATION', ${description}, 'OPEN', NULL)
        RETURNING id
      `;
      await sql`UPDATE cd_entries SET incident_id = ${inc.id} WHERE id = ${result.entryId}`;
      await logIncidentAudit(inc.id, auth, "CREATED", `Incident ${ref} raised automatically from a controlled drug stock check discrepancy (${label})`);
      notifyHighSeverityIncident(ref, "MEDICATION", drugRow.location, "").catch((err) => console.log(`CD discrepancy notify failed: ${err}`));
    }
    return json({ drug: serializeCdDrug((await cdDrugRows(id, true))[0]), entries: ((await cdEntryRows(id)) as any[]).map(serializeCdEntry), discrepancy: result.discrepancy }, 201);
  }

  return json({ error: "Not found" }, 404);
}

async function handleMeetingsRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/meetings")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/meetings" && method === "GET") {
    const type = MEETING_TYPES[String(url.searchParams.get("type") || "").toUpperCase()] ? String(url.searchParams.get("type")).toUpperCase() : null;
    const rows = await sql`
      SELECT mt.*, cu.name AS created_by_name, fu.name AS finalised_by_name, NULL AS updated_by_name,
        (SELECT COUNT(*) FROM meeting_actions a WHERE a.meeting_id = mt.id AND a.status <> 'DONE') AS open_actions,
        (SELECT COUNT(*) FROM meeting_actions a WHERE a.meeting_id = mt.id) AS total_actions
      FROM meetings mt LEFT JOIN users cu ON cu.id = mt.created_by LEFT JOIN users fu ON fu.id = mt.finalised_by
      WHERE (${type}::text IS NULL OR mt.type = ${type})
      ORDER BY mt.meeting_date DESC, mt.id DESC LIMIT 200
    `;
    const openActions = type ? ((await meetingActionRows({ openOnly: true, type })) as any[]).map(serializeMeetingAction) : [];
    return json({ meetings: (rows as any[]).map((r) => { const m = serializeMeeting(r); delete (m as any).snapshot; return m; }), openActions });
  }

  if (path === "/api/meetings" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const type = String(body.type || "").toUpperCase();
    if (!MEETING_TYPES[type]) return json({ error: "Choose daily or weekly." }, 400);
    const date = cleanDate(body.meetingDate) || new Date().toISOString().slice(0, 10);
    const [existing] = await sql`SELECT id FROM meetings WHERE type = ${type} AND meeting_date = ${date}`;
    if (existing) return json({ error: `There's already a ${MEETING_TYPES[type].label.toLowerCase()} for ${fmtDocDate(date)}.`, existingId: existing.id }, 409);
    const snapshot = await buildMeetingSnapshot(type);
    const [row] = await sql`
      INSERT INTO meetings (type, meeting_date, chair, attendees, notes, snapshot, created_by, updated_by)
      VALUES (${type}, ${date}, ${cleanText(body.chair, 120) || auth.name}, ${cleanText(body.attendees, 1000) || auth.name},
        ${JSON.stringify({})}::text::jsonb, ${JSON.stringify(snapshot)}::text::jsonb, ${auth.sub}, ${auth.sub})
      RETURNING id
    `;
    return json(serializeMeeting(await getMeeting(row.id)), 201);
  }

  // Actions (by id)
  const am = path.match(/^\/api\/meetings\/actions\/(\d+)$/);
  if (am) {
    const id = Number(am[1]);
    const [a] = await sql`SELECT a.*, mt.status AS meeting_status FROM meeting_actions a JOIN meetings mt ON mt.id = a.meeting_id WHERE a.id = ${id}`;
    if (!a) return json({ error: "Action not found" }, 404);
    if (method === "PUT") {
      const body = await req.json().catch(() => ({}));
      const status = ["OPEN", "DONE"].includes(body.status) ? body.status : a.status;
      // Description / owner / due date can only change while the meeting is a draft;
      // completing an action is allowed any time (it's how actions carry forward).
      const editable = a.meeting_status !== "FINAL";
      const description = editable && body.description !== undefined ? cleanText(body.description, 1000) || a.description : a.description;
      const ownerId = editable && body.ownerId !== undefined ? (body.ownerId ? Number(body.ownerId) : null) : a.owner_id;
      const dueDate = editable && body.dueDate !== undefined ? cleanDate(body.dueDate) : toDateStr(a.due_date);
      const done = status === "DONE";
      await sql`
        UPDATE meeting_actions SET description = ${description}, owner_id = ${ownerId}, due_date = ${dueDate}, status = ${status},
          completed_at = ${done ? (a.completed_at ? new Date(a.completed_at).toISOString() : new Date().toISOString()) : null},
          completed_by = ${done ? (a.completed_by || auth.sub) : null},
          completion_note = ${done ? (cleanText(body.completionNote, 500) ?? a.completion_note) : null}
        WHERE id = ${id}
      `;
      const [row] = await meetingActionRows({ meetingId: a.meeting_id }).then((rows: any) => (rows as any[]).filter((r) => r.id === id));
      return json(serializeMeetingAction(row));
    }
    if (method === "DELETE") {
      if (a.meeting_status === "FINAL") return json({ error: "Minutes are finalised — actions can't be deleted." }, 400);
      await sql`DELETE FROM meeting_actions WHERE id = ${id}`;
      return new Response(null, { status: 204 });
    }
    return json({ error: "Not found" }, 404);
  }

  const mm = path.match(/^\/api\/meetings\/(\d+)(\/(actions|refresh|finalise))?$/);
  if (!mm) return json({ error: "Not found" }, 404);
  const id = Number(mm[1]);
  const sub = mm[3] || null;
  const meeting = await getMeeting(id);
  if (!meeting) return json({ error: "Meeting not found" }, 404);
  const isFinal = meeting.status === "FINAL";

  if (!sub && method === "GET") {
    const actions = ((await meetingActionRows({ meetingId: id })) as any[]).map(serializeMeetingAction);
    // Open actions raised at earlier meetings of the same type (carried forward).
    const carried = ((await sql`
      SELECT a.*, mt.meeting_date, mt.type AS meeting_type, o.name AS owner_name, c.name AS created_by_name, NULL AS completed_by_name
      FROM meeting_actions a JOIN meetings mt ON mt.id = a.meeting_id
      LEFT JOIN users o ON o.id = a.owner_id LEFT JOIN users c ON c.id = a.created_by
      WHERE mt.type = ${meeting.type} AND mt.id <> ${id}
        AND (mt.meeting_date < ${toDateStr(meeting.meeting_date)} OR (mt.meeting_date = ${toDateStr(meeting.meeting_date)} AND mt.id < ${id}))
        AND (a.status <> 'DONE' OR a.completed_at >= ${new Date(meeting.created_at).toISOString()})
      ORDER BY a.due_date NULLS LAST, a.created_at
    `) as any[]).map(serializeMeetingAction);
    return json({ ...serializeMeeting(meeting), actions, carriedActions: carried });
  }

  if (!sub && method === "PUT") {
    if (isFinal) return json({ error: "These minutes are finalised and can't be changed." }, 400);
    const body = await req.json().catch(() => ({}));
    const def = MEETING_TYPES[meeting.type];
    const notes: Record<string, string> = { ...(meeting.notes || {}) };
    if (body.notes && typeof body.notes === "object") {
      for (const sec of def.agenda) {
        if (body.notes[sec.key] !== undefined) notes[sec.key] = String(body.notes[sec.key] ?? "").slice(0, 8000);
      }
    }
    await sql`
      UPDATE meetings SET
        chair = ${body.chair !== undefined ? cleanText(body.chair, 120) : meeting.chair},
        attendees = ${body.attendees !== undefined ? cleanText(body.attendees, 1000) : meeting.attendees},
        apologies = ${body.apologies !== undefined ? cleanText(body.apologies, 1000) : meeting.apologies},
        notes = ${JSON.stringify(notes)}::text::jsonb,
        updated_by = ${auth.sub}, updated_at = now()
      WHERE id = ${id}
    `;
    return json(serializeMeeting(await getMeeting(id)));
  }

  if (sub === "refresh" && method === "POST") {
    if (isFinal) return json({ error: "These minutes are finalised — figures are kept as they were." }, 400);
    const snapshot = await buildMeetingSnapshot(meeting.type);
    await sql`UPDATE meetings SET snapshot = ${JSON.stringify(snapshot)}::text::jsonb, updated_by = ${auth.sub}, updated_at = now() WHERE id = ${id}`;
    return json(serializeMeeting(await getMeeting(id)));
  }

  if (sub === "actions" && method === "POST") {
    if (isFinal) return json({ error: "These minutes are finalised — add the action to a new meeting." }, 400);
    const body = await req.json().catch(() => ({}));
    const description = cleanText(body.description, 1000);
    if (!description) return json({ error: "Describe the action." }, 400);
    const [row] = await sql`
      INSERT INTO meeting_actions (meeting_id, description, owner_id, due_date, created_by)
      VALUES (${id}, ${description}, ${body.ownerId ? Number(body.ownerId) : null}, ${cleanDate(body.dueDate)}, ${auth.sub})
      RETURNING id
    `;
    const [full] = ((await meetingActionRows({ meetingId: id })) as any[]).filter((r) => r.id === row.id);
    return json(serializeMeetingAction(full), 201);
  }

  if (sub === "finalise" && method === "POST") {
    if (isFinal) return json({ error: "Already finalised." }, 400);
    const body = await req.json().catch(() => ({}));
    if (!cleanText(meeting.chair, 120)) return json({ error: "Enter who chaired the meeting before finalising." }, 400);
    if (!cleanText(meeting.attendees, 1000)) return json({ error: "Enter who attended before finalising." }, 400);
    if (body.confirm !== true) return json({ error: "Confirm the minutes are agreed." }, 400);
    await sql`UPDATE meetings SET status = 'FINAL', finalised_by = ${auth.sub}, finalised_at = now() WHERE id = ${id}`;
    return json(serializeMeeting(await getMeeting(id)));
  }

  if (!sub && method === "DELETE") {
    if (isFinal) return json({ error: "Finalised minutes can't be deleted." }, 400);
    await sql`DELETE FROM meetings WHERE id = ${id}`;
    return new Response(null, { status: 204 });
  }

  return json({ error: "Not found" }, 404);
}

async function handleMedStoreRequest(req: Request, url: URL, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/med-store")) return null;
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
  const actor = { id: auth.sub, name: auth.name };

  if (path === "/api/med-store/summary" && method === "GET") return json(await medStoreSummary());

  // Import a stock list from a spreadsheet (admins only). preview=1 returns the
  // plan without saving; otherwise it is saved in one go (all or nothing).
  if (path === "/api/med-store/import" && method === "POST") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can import a stock list." }, 403);
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") return json({ error: "Choose the spreadsheet (.xlsx) to import." }, 400);
    if (file.size > 10 * 1024 * 1024) return json({ error: "That file is too large (10 MB maximum)." }, 400);
    if (!/\.xlsx$/i.test(file.name || "")) return json({ error: "Please choose an Excel .xlsx file." }, 400);
    let plan: any;
    try { plan = await planMedImport(new Uint8Array(await file.arrayBuffer())); }
    catch (e: any) { console.error("med import read failed:", e?.message || e); return json({ error: e?.message?.startsWith("Couldn't") || e?.message?.includes("too large") ? e.message : "That file couldn't be read as an Excel spreadsheet." }, 400); }
    if (url.searchParams.get("preview") === "1") return json({ preview: true, fileName: file.name, ...plan });
    if (!plan.items.length) return json({ error: "There's nothing new to import." }, 400);
    const reason = `Opening stock imported from ${String(file.name).slice(0, 80)} (expiry to confirm)`;
    await sql.begin(async (tx: any) => {
      for (const it of plan.items) {
        const [row] = await tx`
          INSERT INTO med_items (name, unit, min_qty, notes) VALUES (${it.name}, 'units', ${it.minQty}, ${it.notes}) RETURNING id
        `;
        if (it.stock > 0) {
          const [b] = await tx`INSERT INTO med_batches (item_id, batch_number, expiry_date, quantity) VALUES (${row.id}, NULL, NULL, ${it.stock}) RETURNING id`;
          await tx`
            INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, actor_id, actor_name)
            VALUES (${row.id}, ${b.id}, 'RECEIVED', ${it.stock}, ${it.stock}, ${reason}, ${actor.id}, ${actor.name})
          `;
        }
      }
    });
    writeAudit({ actorId: auth.sub, actorName: auth.name, actorRole: auth.role, action: "MED_STORE_IMPORT", section: "medication", recordType: "med_items",
      details: `Imported ${plan.items.length} medicine(s), ${plan.totalUnits} units of opening stock (expiry to confirm) from ${file.name}; skipped ${plan.skipped.length}` });
    return json({ ok: true, imported: plan.items.length, totalUnits: plan.totalUnits, skipped: plan.skipped });
  }

  // Confirm the expiry of stock whose expiry is still to confirm. The stock
  // can be split across several real batches; the quantities must add up to
  // what the batch holds (use a stock count first if the shelf differs).
  const cm = path.match(/^\/api\/med-store\/batches\/(\d+)\/confirm-expiry$/);
  if (cm && method === "POST") {
    const batchId = Number(cm[1]);
    const body = await req.json().catch(() => ({}));
    const lines = (Array.isArray(body.lines) ? body.lines : []).map((l: any) => ({
      batchNumber: cleanText(l?.batchNumber, 60), expiry: cleanDate(l?.expiryDate), qty: cleanQty(l?.quantity),
    })).filter((l: any) => l.qty);
    if (!lines.length) return json({ error: "Enter at least one batch with its expiry date and quantity." }, 400);
    if (lines.some((l: any) => !l.expiry)) return json({ error: "Every line needs an expiry date." }, 400);
    try {
      const itemId = await sql.begin(async (tx: any) => {
        const [batch] = await tx`SELECT * FROM med_batches WHERE id = ${batchId} FOR UPDATE`;
        if (!batch) throw new Error("Batch not found");
        if (batch.expiry_date || batch.quantity === 0) throw new Error("This stock has already been confirmed.");
        const sum = lines.reduce((n: number, l: any) => n + l.qty, 0);
        if (sum !== batch.quantity) throw new Error(`The quantities add up to ${sum}, but this stock holds ${batch.quantity}. If the shelf count is different, do a stock count first.`);
        const bal = await medItemTotal(tx, batch.item_id);
        for (const l of lines) {
          const [existing] = await tx`
            SELECT id FROM med_batches WHERE item_id = ${batch.item_id} AND expiry_date = ${l.expiry}
              AND COALESCE(batch_number, '') = COALESCE(${l.batchNumber}, '') FOR UPDATE
          `;
          let toId: number;
          if (existing) { await tx`UPDATE med_batches SET quantity = quantity + ${l.qty} WHERE id = ${existing.id}`; toId = existing.id; }
          else { const [nb] = await tx`INSERT INTO med_batches (item_id, batch_number, expiry_date, quantity, received_at) VALUES (${batch.item_id}, ${l.batchNumber}, ${l.expiry}, ${l.qty}, ${batch.received_at}) RETURNING id`; toId = nb.id; }
          await tx`
            INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, actor_id, actor_name)
            VALUES (${batch.item_id}, ${toId}, 'EXPIRY_CONFIRMED', 0, ${bal},
              ${`${l.qty} confirmed as batch ${l.batchNumber || "(no number)"}, expiry ${l.expiry.split("-").reverse().join("/")}`}, ${actor.id}, ${actor.name})
          `;
        }
        await tx`UPDATE med_batches SET quantity = 0 WHERE id = ${batchId}`;
        return batch.item_id;
      });
      return json(await getMedItem(itemId));
    } catch (e: any) {
      return json({ error: e?.message || "Could not confirm the expiry." }, 400);
    }
  }

  // Everything the Medication Dashboard shows, in one request.
  if (path === "/api/med-store/dashboard" && method === "GET") {
    const OUT_TOO_LONG_HOURS = 24;
    const items = ((await medItemRows(null, false)) as any[]).map(serializeMedItem);
    const bags = ((await listDrugBags(false)) as any[]).map(serializeDrugBag);
    const label = (i: any) => [i.name, i.strength].filter(Boolean).join(" ");

    const allBatches = items.flatMap((i) => i.batches.map((b: any) => ({ ...b, itemId: i.id, item: label(i), unit: i.unit })));
    const reorder = items
      .filter((i) => i.stockStatus !== "OK")
      .map((i) => ({ id: i.id, item: label(i), form: i.form, unit: i.unit, usableQty: i.usableQty, minQty: i.minQty, shortfall: Math.max(i.minQty - i.usableQty, 0), status: i.stockStatus }))
      .sort((a, b) => (a.status === b.status ? b.shortfall - a.shortfall : a.status === "OUT" ? -1 : 1));
    const expired = allBatches.filter((b) => b.expiryStatus === "OVERDUE").sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
    const expiringSoon = allBatches.filter((b) => b.expiryStatus === "DUE_SOON").sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

    const now = Date.now();
    const bagsOutLong = bags
      .filter((b) => b.current && now - new Date(b.current.signedOutAt).getTime() > OUT_TOO_LONG_HOURS * 3600000)
      .map((b) => ({ id: b.id, bagNumber: b.bagNumber, to: b.current.signedOutTo, vehicleReg: b.current.vehicleReg, callSign: b.current.callSign,
        signedOutAt: b.current.signedOutAt, deployment: b.current.deployment, eventName: b.current.eventName }));
    const bagsRestock = bags.filter((b) => !b.current && b.status === "RESTOCK").map((b) => ({ id: b.id, bagNumber: b.bagNumber }));
    const bagsExpiry = bags
      .filter((b) => b.expiryStatus === "OVERDUE" || b.expiryStatus === "DUE_SOON")
      .map((b) => ({ id: b.id, bagNumber: b.bagNumber, expiryDate: b.expiryDate, expiryStatus: b.expiryStatus, signedOut: !!b.current }));

    // Weekly series for the last 12 weeks (Monday-start), zero-filled.
    const weekly = async (rows: any[]) => {
      const map = new Map(rows.map((r: any) => [toDateStr(r.wk), Number(r.n)]));
      const out: { weekStart: string; count: number }[] = [];
      const monday = new Date();
      monday.setUTCHours(0, 0, 0, 0);
      monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
      for (let i = 11; i >= 0; i--) {
        const d = new Date(monday.getTime() - i * 7 * 86400000).toISOString().slice(0, 10);
        out.push({ weekStart: d, count: map.get(d) || 0 });
      }
      return out;
    };
    const issuedWeekly = await weekly(await sql`
      SELECT date_trunc('week', created_at)::date AS wk, SUM(-quantity)::int AS n FROM med_movements
      WHERE type = 'ISSUED' AND created_at >= now() - interval '12 weeks' GROUP BY 1
    `);
    const signOutsWeekly = await weekly(await sql`
      SELECT date_trunc('week', signed_out_at)::date AS wk, COUNT(*)::int AS n FROM drug_bag_movements
      WHERE signed_out_at >= now() - interval '12 weeks' GROUP BY 1
    `);
    const topIssued = await sql`
      SELECT i.name, i.strength, i.unit, SUM(-m.quantity)::int AS n FROM med_movements m JOIN med_items i ON i.id = m.item_id
      WHERE m.type = 'ISSUED' AND m.created_at >= now() - interval '30 days'
      GROUP BY i.id, i.name, i.strength, i.unit ORDER BY n DESC LIMIT 8
    `;
    const issuedByReason = await sql`
      SELECT COALESCE(reason, 'Not given') AS reason, SUM(-quantity)::int AS n FROM med_movements
      WHERE type = 'ISSUED' AND created_at >= now() - interval '30 days' GROUP BY 1 ORDER BY n DESC
    `;
    const wasteByReason = await sql`
      SELECT COALESCE(reason, 'Not given') AS reason, SUM(-quantity)::int AS n, COUNT(*)::int AS times FROM med_movements
      WHERE type = 'DISPOSED' AND created_at >= now() - interval '90 days' GROUP BY 1 ORDER BY n DESC
    `;
    const wasteByItem = await sql`
      SELECT i.name, i.strength, i.unit, SUM(-m.quantity)::int AS n FROM med_movements m JOIN med_items i ON i.id = m.item_id
      WHERE m.type = 'DISPOSED' AND m.created_at >= now() - interval '90 days'
      GROUP BY i.id, i.name, i.strength, i.unit ORDER BY n DESC LIMIT 6
    `;
    // Expiry outlook: in-stock batches by expiry month, next 6 months (plus already expired).
    const months: { key: string; label: string; batches: number; qty: number }[] = [];
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    for (let i = 0; i < 6; i++) {
      const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
      months.push({ key: d.toISOString().slice(0, 7), label: d.toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }), batches: 0, qty: 0 });
    }
    for (const b of allBatches) {
      if (b.expiryStatus === "OVERDUE") continue;
      const m = months.find((x) => x.key === String(b.expiryDate).slice(0, 7));
      if (m) { m.batches++; m.qty += b.quantity; }
    }

    return json({
      generatedAt: new Date().toISOString(),
      outTooLongHours: OUT_TOO_LONG_HOURS,
      store: await medStoreSummary(),
      bags: {
        total: bags.length,
        available: bags.filter((b) => b.status === "AVAILABLE" && b.expiryStatus !== "OVERDUE").length,
        signedOut: bags.filter((b) => b.current).length,
        restock: bagsRestock.length,
        outTooLong: bagsOutLong.length,
        expiryIssues: bagsExpiry.length,
      },
      reorder,
      expired,
      expiringSoon,
      bagsOutLong,
      bagsRestock,
      bagsExpiry,
      issuedWeekly,
      signOutsWeekly,
      topIssued: (topIssued as any[]).map((r) => ({ label: [r.name, r.strength].filter(Boolean).join(" "), unit: r.unit, count: r.n })),
      issuedByReason: (issuedByReason as any[]).map((r) => ({ label: r.reason, count: r.n })),
      wasteByReason: (wasteByReason as any[]).map((r) => ({ label: r.reason, count: r.n, times: r.times })),
      wasteByItem: (wasteByItem as any[]).map((r) => ({ label: [r.name, r.strength].filter(Boolean).join(" "), unit: r.unit, count: r.n })),
      expiryOutlook: { expiredBatches: expired.length, expiredQty: expired.reduce((n, b) => n + b.quantity, 0), months },
    });
  }

  if (path === "/api/med-store/items" && method === "GET") {
    return json(((await medItemRows(null, url.searchParams.get("archived") === "1")) as any[]).map(serializeMedItem));
  }

  if (path === "/api/med-store/movements" && method === "GET") {
    return json(((await listMedMovements(null, 500)) as any[]).map(serializeMedMovement));
  }

  if (path === "/api/med-store/items" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const name = cleanText(body.name, 120);
    if (!name) return json({ error: "Enter the medicine name." }, 400);
    const minQty = cleanQty(body.minQty ?? 0);
    if (minQty === null) return json({ error: "Minimum quantity must be 0 or more." }, 400);
    const strength = cleanText(body.strength, 60);
    const [dup] = await sql`
      SELECT id FROM med_items WHERE lower(name) = lower(${name}) AND COALESCE(lower(strength), '') = COALESCE(lower(${strength}), '') AND active
    `;
    if (dup) return json({ error: `${name}${strength ? " " + strength : ""} is already in the store.` }, 400);
    const initialQty = body.initialQty === "" || body.initialQty == null ? 0 : cleanQty(body.initialQty);
    const initialExpiry = cleanDate(body.initialExpiry);
    if (initialQty === null) return json({ error: "Opening quantity must be 0 or more." }, 400);
    if (initialQty > 0 && !initialExpiry) return json({ error: "Enter the expiry date for the opening stock." }, 400);
    const id = await sql.begin(async (tx: any) => {
      const [row] = await tx`
        INSERT INTO med_items (name, strength, form, unit, min_qty, location, notes)
        VALUES (${name}, ${strength}, ${cleanText(body.form, 60)}, ${cleanText(body.unit, 30) || "units"}, ${minQty},
          ${cleanText(body.location, 80)}, ${cleanText(body.notes, 1000)})
        RETURNING id
      `;
      if (initialQty > 0) {
        const [b] = await tx`
          INSERT INTO med_batches (item_id, batch_number, expiry_date, quantity)
          VALUES (${row.id}, ${cleanText(body.initialBatch, 60)}, ${initialExpiry}, ${initialQty}) RETURNING id
        `;
        await tx`
          INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, actor_id, actor_name)
          VALUES (${row.id}, ${b.id}, 'RECEIVED', ${initialQty}, ${initialQty}, 'Opening stock', ${actor.id}, ${actor.name})
        `;
      }
      return row.id;
    });
    return json(await getMedItem(id), 201);
  }

  const bm = path.match(/^\/api\/med-store\/batches\/(\d+)\/(dispose|count)$/);
  if (bm && method === "POST") {
    const batchId = Number(bm[1]);
    const op = bm[2];
    const body = await req.json().catch(() => ({}));
    const reason = cleanText(body.reason, 200);
    try {
      const itemId = await sql.begin(async (tx: any) => {
        const [batch] = await tx`SELECT * FROM med_batches WHERE id = ${batchId} FOR UPDATE`;
        if (!batch) throw new Error("Batch not found");
        if (op === "dispose") {
          const qty = cleanQty(body.quantity);
          if (!qty) throw new Error("Enter how many to dispose of.");
          if (qty > batch.quantity) throw new Error(`Only ${batch.quantity} left in this batch.`);
          if (!reason) throw new Error("Choose a reason for disposal.");
          await tx`UPDATE med_batches SET quantity = quantity - ${qty} WHERE id = ${batchId}`;
          const bal = await medItemTotal(tx, batch.item_id);
          await tx`
            INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, reference, actor_id, actor_name)
            VALUES (${batch.item_id}, ${batchId}, 'DISPOSED', ${-qty}, ${bal}, ${reason}, ${cleanText(body.reference, 120)}, ${actor.id}, ${actor.name})
          `;
        } else {
          const counted = cleanQty(body.countedQty);
          if (counted === null) throw new Error("Enter the quantity counted.");
          const diff = counted - batch.quantity;
          if (diff === 0) throw new Error("The count matches the system — nothing to adjust.");
          if (!reason) throw new Error("Give a reason for the difference.");
          await tx`UPDATE med_batches SET quantity = ${counted} WHERE id = ${batchId}`;
          const bal = await medItemTotal(tx, batch.item_id);
          await tx`
            INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, actor_id, actor_name)
            VALUES (${batch.item_id}, ${batchId}, 'ADJUSTED', ${diff}, ${bal}, ${`Stock count: system ${batch.quantity}, counted ${counted}. ${reason}`}, ${actor.id}, ${actor.name})
          `;
        }
        return batch.item_id;
      });
      return json(await getMedItem(itemId));
    } catch (err: any) {
      return json({ error: err.message || "Failed" }, 400);
    }
  }

  const im = path.match(/^\/api\/med-store\/items\/(\d+)(\/(receive|issue|movements))?$/);
  if (!im) return json({ error: "Not found" }, 404);
  const id = Number(im[1]);
  const action = im[3] || null;
  const item = await getMedItem(id);
  if (!item) return json({ error: "Medicine not found" }, 404);

  if (!action && method === "PUT") {
    const body = await req.json().catch(() => ({}));
    const name = cleanText(body.name, 120) || item.name;
    const minQty = body.minQty === undefined ? item.minQty : cleanQty(body.minQty);
    if (minQty === null) return json({ error: "Minimum quantity must be 0 or more." }, 400);
    const active = body.active === false ? false : true;
    await sql`
      UPDATE med_items SET name = ${name}, strength = ${cleanText(body.strength, 60)}, form = ${cleanText(body.form, 60)},
        unit = ${cleanText(body.unit, 30) || "units"}, min_qty = ${minQty}, location = ${cleanText(body.location, 80)},
        notes = ${cleanText(body.notes, 1000)}, active = ${active}, updated_at = now()
      WHERE id = ${id}
    `;
    return json(await getMedItem(id));
  }

  if (action === "movements" && method === "GET") {
    return json(((await listMedMovements(id, 500)) as any[]).map(serializeMedMovement));
  }

  if (action === "receive" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const qty = cleanQty(body.quantity);
    const expiry = cleanDate(body.expiryDate);
    if (!qty) return json({ error: "Enter the quantity received." }, 400);
    if (!expiry) return json({ error: "Enter the expiry date." }, 400);
    if (dueStatus(expiry) === "OVERDUE") return json({ error: "That expiry date is in the past — don't accept expired stock." }, 400);
    const batchNumber = cleanText(body.batchNumber, 60);
    await sql.begin(async (tx: any) => {
      // Same batch number and expiry tops up the existing batch.
      const [existing] = await tx`
        SELECT id FROM med_batches WHERE item_id = ${id} AND expiry_date = ${expiry}
          AND COALESCE(batch_number, '') = COALESCE(${batchNumber}, '') FOR UPDATE
      `;
      let batchId: number;
      if (existing) {
        await tx`UPDATE med_batches SET quantity = quantity + ${qty} WHERE id = ${existing.id}`;
        batchId = existing.id;
      } else {
        const [b] = await tx`
          INSERT INTO med_batches (item_id, batch_number, expiry_date, quantity) VALUES (${id}, ${batchNumber}, ${expiry}, ${qty}) RETURNING id
        `;
        batchId = b.id;
      }
      const bal = await medItemTotal(tx, id);
      await tx`
        INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, reference, actor_id, actor_name)
        VALUES (${id}, ${batchId}, 'RECEIVED', ${qty}, ${bal}, ${cleanText(body.reason, 200) || "Stock received"},
          ${cleanText(body.reference, 120)}, ${actor.id}, ${actor.name})
      `;
    });
    return json(await getMedItem(id));
  }

  if (action === "issue" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const qty = cleanQty(body.quantity);
    const reason = cleanText(body.reason, 200);
    if (!qty) return json({ error: "Enter the quantity to issue." }, 400);
    if (!reason) return json({ error: "Choose what the stock is for." }, 400);
    const reference = cleanText(body.reference, 120);
    try {
      await sql.begin(async (tx: any) => {
        // Earliest expiry first, never from expired batches.
        const batches = await tx`
          SELECT * FROM med_batches WHERE item_id = ${id} AND quantity > 0 AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)
          ORDER BY expiry_date ASC NULLS LAST, id ASC FOR UPDATE
        `;
        const available = (batches as any[]).reduce((n, b) => n + b.quantity, 0);
        if (qty > available) throw new Error(`Only ${available} ${item.unit} in date and in stock.`);
        let left = qty;
        for (const b of batches as any[]) {
          if (left <= 0) break;
          const take = Math.min(left, b.quantity);
          await tx`UPDATE med_batches SET quantity = quantity - ${take} WHERE id = ${b.id}`;
          left -= take;
          const bal = await medItemTotal(tx, id);
          await tx`
            INSERT INTO med_movements (item_id, batch_id, type, quantity, balance_after, reason, reference, actor_id, actor_name)
            VALUES (${id}, ${b.id}, 'ISSUED', ${-take}, ${bal}, ${reason}, ${reference}, ${actor.id}, ${actor.name})
          `;
        }
      });
    } catch (err: any) {
      return json({ error: err.message || "Failed to issue stock" }, 400);
    }
    return json(await getMedItem(id));
  }

  return json({ error: "Not found" }, 404);
}

async function handleFleetRequest(req: Request, url: URL, path: string, method: string, ip: string): Promise<Response | null> {
  // ---- Public (no login): the crew VDI form ----
  if (path === "/api/public/vdi/setup" && method === "GET") {
    const rows = await sql`
      SELECT id, reg, call_sign FROM vehicles WHERE active = TRUE ORDER BY call_sign NULLS LAST, reg
    `;
    const open = await sql`SELECT id, vehicle_id, reason, started_at, call_sign FROM vehicle_oos WHERE ended_at IS NULL`;
    const openBy = new Map((open as any[]).map((o) => [o.vehicle_id, { id: o.id, reason: o.reason, startedAt: o.started_at, callSign: o.call_sign }]));
    return json({
      vehicles: (rows as any[]).map((r) => ({ id: r.id, reg: r.reg, callSign: r.call_sign, openOos: openBy.get(r.id) || null })),
      checklist: VDI_CHECKLIST,
      defectCategories: DEFECT_CATEGORIES,
      oosReasons: OOS_REASONS,
    });
  }

  // ---- Public (no login): defect found on shift ----
  if (path === "/api/public/vdi/defect" && method === "POST") {
    const key = `public-vdi:${ip}`;
    if (recentAttempts(key, PUBLIC_VDI_WINDOW_MS).length >= PUBLIC_VDI_MAX_PER_IP) {
      return json({ error: "Too many forms submitted from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    let form: FormData;
    try { form = await req.formData(); } catch { return json({ error: "Could not read the form. Please try again." }, 400); }
    const field = (k: string) => { const v = form.get(k); return typeof v === "string" ? v : ""; };
    const vehicleId = Number(field("vehicleId"));
    const reportedBy = cleanText(field("reportedBy"), 120);
    const category = DEFECT_CATEGORIES.includes(field("category")) ? field("category") : null;
    const description = cleanText(field("description"), 2000);
    const unsafeVal = field("unsafe");
    if (!Number.isInteger(vehicleId) || !reportedBy) return json({ error: "Please choose the vehicle and enter your name." }, 400);
    if (!category) return json({ error: "Please choose what the defect is with." }, 400);
    if (!description) return json({ error: "Please describe the defect." }, 400);
    if (unsafeVal !== "yes" && unsafeVal !== "no") return json({ error: "Please say whether the vehicle is safe to continue." }, 400);
    const [vehicle] = await sql`SELECT id, reg, call_sign FROM vehicles WHERE id = ${vehicleId} AND active = TRUE`;
    if (!vehicle) return json({ error: "That vehicle isn't available — please choose another." }, 400);
    const mileageRaw = field("mileage").trim();
    const mileage = mileageRaw === "" ? null : Math.round(Number(mileageRaw));
    if (mileage !== null && (!Number.isFinite(mileage) || mileage < 0 || mileage > 2000000)) {
      return json({ error: "Mileage doesn't look right — please check it." }, 400);
    }
    const files = form.getAll("photos").filter((v): v is File => typeof v !== "string" && v.size > 0);
    if (files.length > DEFECT_MAX_PHOTOS) return json({ error: `Up to ${DEFECT_MAX_PHOTOS} photos are allowed.` }, 400);
    const photoBufs: { buf: Uint8Array; type: string; name: string }[] = [];
    for (const f of files) {
      if (f.size > 20 * 1024 * 1024) return json({ error: `"${f.name}" is too large (20MB max per photo).` }, 400);
      const buf = new Uint8Array(await f.arrayBuffer());
      const type = sniffImageType(buf);
      if (!type) return json({ error: `"${f.name}" isn't a photo. Please attach pictures only.` }, 400);
      photoBufs.push({ buf, type, name: f.name });
    }
    const unsafe = unsafeVal === "yes";
    const callSign = cleanText(field("callSign"), 40);
    const location = cleanText(field("location"), 200);
    const [row] = await sql`
      INSERT INTO vehicle_defects (vehicle_id, item, description, reported_by, source, unsafe, reported_call_sign, mileage, location)
      VALUES (${vehicleId}, ${category}, ${description}, ${reportedBy}, 'SHIFT', ${unsafe}, ${callSign}, ${mileage}, ${location})
      RETURNING id, reported_at
    `;
    const photos: any[] = [];
    for (const [i, p] of photoBufs.entries()) {
      const ext = p.type === "image/png" ? "png" : p.type === "image/webp" ? "webp" : p.type === "image/gif" ? "gif" : p.type === "image/heic" ? "heic" : "jpg";
      const fileKey = `fleet-defects/${row.id}/${Date.now()}-${i + 1}.${ext}`;
      await s3.file(fileKey).write(p.buf, { type: p.type });
      photos.push({ key: fileKey, name: sanitizeFileName(p.name), type: p.type, size: p.buf.length });
    }
    if (photos.length) await sql`UPDATE vehicle_defects SET photos = ${JSON.stringify(photos)}::text::jsonb WHERE id = ${row.id}`;
    notifyShiftDefect(vehicle, { category, description, unsafe, callSign, location, photos: photos.length }).catch((err) =>
      console.log(`Shift defect notify failed for vehicle ${vehicleId}: ${err}`)
    );
    return json({ id: row.id, vehicleReg: vehicle.reg, unsafe, reportedAt: row.reported_at }, 201);
  }

  // ---- Public (no login): Out of Service (OOS) periods ----
  if (path === "/api/public/vdi/oos" && method === "POST") {
    const key = `public-vdi:${ip}`;
    if (recentAttempts(key, PUBLIC_VDI_WINDOW_MS).length >= PUBLIC_VDI_MAX_PER_IP) {
      return json({ error: "Too many forms submitted from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    const body = await req.json().catch(() => ({}));
    const vehicleId = Number(body.vehicleId);
    const [vehicle] = Number.isInteger(vehicleId) ? await sql`SELECT id, reg, call_sign FROM vehicles WHERE id = ${vehicleId} AND active = TRUE` : [];
    if (!vehicle) return json({ error: "Please choose the vehicle." }, 400);
    const [openRow] = await sql`SELECT id, started_at FROM vehicle_oos WHERE vehicle_id = ${vehicleId} AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`;

    if (body.action === "end") {
      if (!openRow || Number(body.oosId) !== openRow.id) return json({ error: "This vehicle isn't showing as out of service any more. Please refresh the page." }, 400);
      const endedBy = cleanText(body.endedBy, 120);
      if (!endedBy) return json({ error: "Please enter your name." }, 400);
      const end = cleanDateTime(body.endedAt);
      if (!end) return json({ error: "Please enter the time you went back in service." }, 400);
      const err = oosTimesError(new Date(openRow.started_at), end);
      if (err) return json({ error: err }, 400);
      const extra = cleanText(body.details, 1000);
      const [cur] = await sql`SELECT details FROM vehicle_oos WHERE id = ${openRow.id}`;
      const details = extra ? [cur.details, `Back in service: ${extra}`].filter(Boolean).join("\n").slice(0, 3000) : cur.details;
      await sql`
        UPDATE vehicle_oos SET ended_at = ${end}, ended_by_name = ${endedBy}, details = ${details}, updated_at = now()
        WHERE id = ${openRow.id}
      `;
      const o = await getOos(openRow.id);
      notifyOos(o, "END").catch((e) => console.log(`OOS notify failed: ${e}`));
      return json(o);
    }

    const crew1 = cleanText(body.crew1, 120);
    const crew2 = cleanText(body.crew2, 120);
    if (!crew1) return json({ error: "Please enter your name." }, 400);
    const reason = OOS_REASONS.includes(body.reason) ? body.reason : null;
    if (!reason) return json({ error: "Please choose the reason." }, 400);
    const details = cleanText(body.details, 2000);
    if (reason === "Other" && !details) return json({ error: "Please say what the reason is." }, 400);
    const start = cleanDateTime(body.startedAt);
    const end = cleanDateTime(body.endedAt);
    const err = oosTimesError(start, end);
    if (err) return json({ error: err }, 400);
    if (openRow && !end) {
      return json({ error: `This vehicle is already out of service since ${fmtUk(openRow.started_at)}. Use "Back in service" to close that first.` }, 400);
    }
    let defectId: number | null = Number(body.defectId) || null;
    if (defectId) {
      const [d] = await sql`SELECT id FROM vehicle_defects WHERE id = ${defectId} AND vehicle_id = ${vehicleId}`;
      if (!d) defectId = null;
    }
    const crewNames = [crew1, crew2].filter(Boolean).join(", ");
    const [row] = await sql`
      INSERT INTO vehicle_oos (vehicle_id, call_sign, crew_names, reason, details, location, started_at, ended_at, ended_by_name, defect_id, source)
      VALUES (${vehicleId}, ${cleanText(body.callSign, 40)}, ${crewNames}, ${reason}, ${details}, ${cleanText(body.location, 200)},
        ${start}, ${end}, ${end ? crew1 : null}, ${defectId}, 'QR')
      RETURNING id
    `;
    const o = await getOos(row.id);
    notifyOos(o, "START").catch((e) => console.log(`OOS notify failed: ${e}`));
    return json(o, 201);
  }

  if (path === "/api/public/vdi" && method === "POST") {
    const key = `public-vdi:${ip}`;
    if (recentAttempts(key, PUBLIC_VDI_WINDOW_MS).length >= PUBLIC_VDI_MAX_PER_IP) {
      return json({ error: "Too many checks submitted from this connection. Please try again later." }, 429);
    }
    recordAttempt(key);
    const body = await req.json().catch(() => ({}));
    const vehicleId = Number(body.vehicleId);
    const checkedBy = cleanText(body.checkedBy, 120);
    if (!Number.isInteger(vehicleId) || !checkedBy) {
      return json({ error: "Please choose the vehicle and enter your name." }, 400);
    }
    const [vehicle] = await sql`SELECT id, reg, call_sign FROM vehicles WHERE id = ${vehicleId} AND active = TRUE`;
    if (!vehicle) return json({ error: "That vehicle isn't available — please choose another." }, 400);
    const mileageNum = body.mileage === "" || body.mileage === undefined || body.mileage === null ? null : Math.round(Number(body.mileage));
    if (mileageNum !== null && (!Number.isFinite(mileageNum) || mileageNum < 0 || mileageNum > 2000000)) {
      return json({ error: "Mileage doesn't look right — please check it." }, 400);
    }
    const submitted: any[] = Array.isArray(body.results) ? body.results : [];
    const byItem = new Map<string, any>();
    for (const r of submitted) if (r && typeof r.item === "string") byItem.set(r.item, r);
    const results = VDI_ITEMS.map((item) => {
      const r = byItem.get(item);
      const ok = r ? r.ok === true : null;
      return { item, ok, note: ok === false ? cleanText(r?.note, 500) : null };
    });
    const unanswered = results.filter((r) => r.ok === null).length;
    if (unanswered) return json({ error: `Please answer every item (${unanswered} left).` }, 400);
    const failed = results.filter((r) => r.ok === false);
    for (const f of failed) {
      if (!f.note) return json({ error: `Please describe the problem with "${f.item}".` }, 400);
    }
    const notes = cleanText(body.notes, 2000);
    const [check] = await sql`
      INSERT INTO vdi_checks (vehicle_id, checked_by, mileage, results, defect_count, notes)
      VALUES (${vehicleId}, ${checkedBy}, ${mileageNum}, ${JSON.stringify(results)}::text::jsonb, ${failed.length}, ${notes})
      RETURNING id, created_at
    `;
    for (const f of failed) {
      await sql`
        INSERT INTO vehicle_defects (vehicle_id, vdi_check_id, item, description, reported_by)
        VALUES (${vehicleId}, ${check.id}, ${f.item}, ${f.note}, ${checkedBy})
      `;
    }
    if (failed.length) {
      notifyVdiDefects(vehicle.reg, vehicle.call_sign, failed.map((f) => `${f.item}: ${f.note}`)).catch((err) =>
        console.log(`VDI defect notify failed for vehicle ${vehicleId}: ${err}`)
      );
    }
    return json({ id: check.id, defectCount: failed.length, vehicleReg: vehicle.reg, createdAt: check.created_at }, 201);
  }

  if (!path.startsWith("/api/fleet/")) return null;

  // ---- Managers / admins only ----
  const auth = await getAuth(req);
  if (!auth) return json({ error: "Unauthorized" }, 401);
  if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);

  if (path === "/api/fleet/qr" && method === "GET") {
    const origin = publicOrigin(req);
    const qr = (text: string) => QRCode.toString(text, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    const form = "vdi";
    const generalUrl = `${origin}/${form}`;
    const vehicles = ((await listVehicles(false)) as any[]).map(serializeVehicle);
    const shared = await Promise.all(["defect", "oos", "report"].map(async (f) => {
      const u = `${origin}/${f}`;
      return [f, { url: u, svg: await qr(u) }];
    }));
    return json({
      generalUrl,
      generalSvg: await qr(generalUrl),
      shared: Object.fromEntries(shared),
      vehicles: await Promise.all(
        vehicles.map(async (v) => {
          const vUrl = `${origin}/${form}?reg=${encodeURIComponent(v.reg.replace(/\s+/g, ""))}`;
          return { id: v.id, reg: v.reg, callSign: v.callSign, vehicleType: v.vehicleType, url: vUrl, svg: await qr(vUrl) };
        })
      ),
    });
  }

  if (path === "/api/fleet/summary" && method === "GET") {
    const vehicles = ((await listVehicles(false)) as any[]).map(serializeVehicle);
    const today = new Date().toISOString().slice(0, 10);
    const dueKeys = ["motStatus", "serviceStatus", "insuranceStatus", "taxStatus"] as const;
    const [{ count: checksToday }] = await sql`
      SELECT COUNT(*) AS count FROM vdi_checks WHERE created_at >= ${today}::date
    `;
    const [oos] = await sql`
      SELECT COUNT(*) FILTER (WHERE ended_at IS NULL)::int AS open,
        COALESCE(SUM(EXTRACT(EPOCH FROM (LEAST(COALESCE(ended_at, now()), now()) - GREATEST(started_at, now() - interval '30 days'))) / 60)
          FILTER (WHERE COALESCE(ended_at, now()) > now() - interval '30 days'), 0)::int AS minutes30
      FROM vehicle_oos
    `;
    const [{ n: unsafeOpen }] = await sql`SELECT COUNT(*)::int AS n FROM vehicle_defects WHERE status = 'OPEN' AND unsafe = TRUE`;
    return json({
      oosOpen: oos.open,
      oosMinutes30: oos.minutes30,
      unsafeDefects: unsafeOpen,
      vehicles: vehicles.length,
      available: vehicles.filter((v) => v.status === "AVAILABLE").length,
      offRoad: vehicles.filter((v) => v.status !== "AVAILABLE").length,
      overdueItems: vehicles.reduce((n, v) => n + dueKeys.filter((k) => v[k] === "OVERDUE").length, 0),
      dueSoonItems: vehicles.reduce((n, v) => n + dueKeys.filter((k) => v[k] === "DUE_SOON").length, 0),
      openDefects: vehicles.reduce((n, v) => n + v.openDefects, 0),
      checksToday: Number(checksToday),
      notCheckedToday: vehicles.filter((v) => v.status === "AVAILABLE" && (!v.lastCheckAt || toDateStr(v.lastCheckAt)! < today)).length,
    });
  }

  if (path === "/api/fleet/vehicles" && method === "GET") {
    const rows = await listVehicles(url.searchParams.get("archived") === "1");
    return json((rows as any[]).map(serializeVehicle));
  }

  // Mileage typed on Add / Edit vehicle. undefined = not changed.
  const parseVehicleMileage = (v: any): { ok: boolean; value?: number | null } => {
    if (v === undefined) return { ok: true };
    if (v === null || String(v).trim() === "") return { ok: true, value: null };
    const n = Math.round(Number(String(v).replace(/[,\s]/g, "")));
    if (!Number.isFinite(n) || n < 0 || n > 2000000) return { ok: false };
    return { ok: true, value: n };
  };

  if (path === "/api/fleet/vehicles" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const f = vehicleFields(body);
    if (!f.reg) return json({ error: "Registration is required" }, 400);
    const mil = parseVehicleMileage(body.mileage);
    if (!mil.ok) return json({ error: "Mileage doesn't look right — please check it." }, 400);
    if (await regTaken(f.reg, null)) return json({ error: "A vehicle with that registration already exists" }, 400);
    try {
      const [row] = await sql`
        INSERT INTO vehicles (reg, call_sign, vehicle_type, make_model, status, mot_due, service_due, insurance_due, tax_due, notes,
          mileage, mileage_at, mileage_by)
        VALUES (${f.reg}, ${f.callSign}, ${f.vehicleType}, ${f.makeModel}, ${f.status}, ${f.motDue}, ${f.serviceDue}, ${f.insuranceDue}, ${f.taxDue}, ${f.notes},
          ${mil.value ?? null}, ${mil.value != null ? new Date() : null}, ${mil.value != null ? auth.name : null})
        RETURNING *
      `;
      return json(serializeVehicle(row), 201);
    } catch (err: any) {
      if (String(err?.message || "").includes("duplicate key")) return json({ error: "A vehicle with that registration already exists" }, 400);
      throw err;
    }
  }

  const vehicleIdMatch = path.match(/^\/api\/fleet\/vehicles\/(\d+)$/);
  if (vehicleIdMatch && method === "PUT") {
    const id = Number(vehicleIdMatch[1]);
    const body = await req.json().catch(() => ({}));
    const f = vehicleFields(body);
    if (!f.reg) return json({ error: "Registration is required" }, 400);
    const active = body.active === false ? false : true;
    if (await regTaken(f.reg, id)) return json({ error: "A vehicle with that registration already exists" }, 400);
    const mil = parseVehicleMileage(body.mileage);
    if (!mil.ok) return json({ error: "Mileage doesn't look right — please check it." }, 400);
    if (mil.value != null) {
      await sql`UPDATE vehicles SET mileage = ${mil.value}, mileage_at = now(), mileage_by = ${auth.name} WHERE id = ${id}`;
    }
    try {
      const [row] = await sql`
        UPDATE vehicles SET reg = ${f.reg}, call_sign = ${f.callSign}, vehicle_type = ${f.vehicleType},
          make_model = ${f.makeModel}, status = ${f.status}, mot_due = ${f.motDue}, service_due = ${f.serviceDue},
          insurance_due = ${f.insuranceDue}, tax_due = ${f.taxDue}, notes = ${f.notes}, active = ${active}, updated_at = now()
        WHERE id = ${id} RETURNING *
      `;
      if (!row) return json({ error: "Not found" }, 404);
      return json(serializeVehicle(row));
    } catch (err: any) {
      if (String(err?.message || "").includes("duplicate key")) return json({ error: "A vehicle with that registration already exists" }, 400);
      throw err;
    }
  }

  if (path === "/api/fleet/checks" && method === "GET") {
    const vehicleId = url.searchParams.get("vehicleId");
    const vid = vehicleId ? Number(vehicleId) : null;
    const rows = await sql`
      SELECT c.*, v.reg AS vehicle_reg, v.call_sign FROM vdi_checks c
      JOIN vehicles v ON v.id = c.vehicle_id
      WHERE (${vid}::int IS NULL OR c.vehicle_id = ${vid})
      ORDER BY c.created_at DESC LIMIT 200
    `;
    return json((rows as any[]).map(serializeVdiCheck));
  }

  if (path === "/api/fleet/defects" && method === "GET") {
    const status = url.searchParams.get("status");
    const st = DEFECT_STATUSES.includes(status || "") ? status : null;
    const rows = await sql`
      SELECT d.*, v.reg AS vehicle_reg, v.call_sign, u.name AS resolved_by_name FROM vehicle_defects d
      JOIN vehicles v ON v.id = d.vehicle_id
      LEFT JOIN users u ON u.id = d.resolved_by
      WHERE (${st}::text IS NULL OR d.status = ${st})
      ORDER BY (d.status = 'OPEN') DESC, d.reported_at DESC LIMIT 300
    `;
    return json((rows as any[]).map(serializeDefect));
  }

  if (path === "/api/fleet/defects" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const vehicleId = Number(body.vehicleId);
    const item = cleanText(body.item, 120);
    const description = cleanText(body.description, 2000);
    if (!Number.isInteger(vehicleId) || !item) return json({ error: "Vehicle and defect are required" }, 400);
    const [v] = await sql`SELECT id FROM vehicles WHERE id = ${vehicleId}`;
    if (!v) return json({ error: "Vehicle not found" }, 404);
    const [row] = await sql`
      INSERT INTO vehicle_defects (vehicle_id, item, description, reported_by, source)
      VALUES (${vehicleId}, ${item}, ${description}, ${auth.name}, 'MANAGER') RETURNING id
    `;
    const [full] = await sql`
      SELECT d.*, v.reg AS vehicle_reg, v.call_sign, NULL AS resolved_by_name FROM vehicle_defects d
      JOIN vehicles v ON v.id = d.vehicle_id WHERE d.id = ${row.id}
    `;
    return json(serializeDefect(full), 201);
  }

  const photoMatch = path.match(/^\/api\/fleet\/defects\/(\d+)\/photos\/(\d+)$/);
  if (photoMatch && method === "GET") {
    const [d] = await sql`SELECT photos FROM vehicle_defects WHERE id = ${Number(photoMatch[1])}`;
    const p = d && Array.isArray(d.photos) ? d.photos[Number(photoMatch[2])] : null;
    if (!p) return json({ error: "Photo not found" }, 404);
    return json({ url: await storagePresign(p.key), fileName: p.name });
  }

  // ---- Out of service periods ----
  if (path === "/api/fleet/oos" && method === "GET") {
    const from = cleanDate(url.searchParams.get("from"));
    const to = cleanDate(url.searchParams.get("to"));
    const vid = Number(url.searchParams.get("vehicleId")) || null;
    const rows = await sql`
      SELECT o.*, v.reg AS vehicle_reg, v.call_sign AS vehicle_call_sign, u.name AS updated_by_name
      FROM vehicle_oos o JOIN vehicles v ON v.id = o.vehicle_id LEFT JOIN users u ON u.id = o.updated_by
      WHERE (${vid}::int IS NULL OR o.vehicle_id = ${vid})
        AND (${from}::date IS NULL OR COALESCE(o.ended_at, now()) >= ${from}::date)
        AND (${to}::date IS NULL OR o.started_at < ${to}::date + 1)
      ORDER BY (o.ended_at IS NULL) DESC, o.started_at DESC LIMIT 1000
    `;
    return json((rows as any[]).map(serializeOos));
  }

  if (path === "/api/fleet/oos" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const vehicleId = Number(body.vehicleId);
    const [v] = Number.isInteger(vehicleId) ? await sql`SELECT id FROM vehicles WHERE id = ${vehicleId}` : [];
    if (!v) return json({ error: "Please choose the vehicle." }, 400);
    const reason = OOS_REASONS.includes(body.reason) ? body.reason : null;
    if (!reason) return json({ error: "Please choose the reason." }, 400);
    const start = cleanDateTime(body.startedAt);
    const end = cleanDateTime(body.endedAt);
    if (!start) return json({ error: "Please enter the start time." }, 400);
    if (end && end.getTime() <= start.getTime()) return json({ error: "The finish time must be after the start time." }, 400);
    if (!end) {
      const [o] = await sql`SELECT id FROM vehicle_oos WHERE vehicle_id = ${vehicleId} AND ended_at IS NULL`;
      if (o) return json({ error: "This vehicle already has an open out of service period. Finish that one first." }, 400);
    }
    const [row] = await sql`
      INSERT INTO vehicle_oos (vehicle_id, call_sign, crew_names, reason, details, location, started_at, ended_at, source, manager_notes, updated_by)
      VALUES (${vehicleId}, ${cleanText(body.callSign, 40)}, ${cleanText(body.crewNames, 250)}, ${reason}, ${cleanText(body.details, 2000)},
        ${cleanText(body.location, 200)}, ${start}, ${end}, 'MANAGER', ${cleanText(body.managerNotes, 2000)}, ${auth.sub})
      RETURNING id
    `;
    return json(await getOos(row.id), 201);
  }

  const oosMatch = path.match(/^\/api\/fleet\/oos\/(\d+)$/);
  if (oosMatch && method === "PUT") {
    const id = Number(oosMatch[1]);
    const cur = await getOos(id);
    if (!cur) return json({ error: "Not found" }, 404);
    const body = await req.json().catch(() => ({}));
    const reason = body.reason === undefined ? cur.reason : OOS_REASONS.includes(body.reason) ? body.reason : null;
    if (!reason) return json({ error: "Please choose the reason." }, 400);
    const start = body.startedAt === undefined ? new Date(cur.startedAt) : cleanDateTime(body.startedAt);
    const end = body.endedAt === undefined ? (cur.endedAt ? new Date(cur.endedAt) : null) : cleanDateTime(body.endedAt);
    if (!start) return json({ error: "Please enter the start time." }, 400);
    if (end && end.getTime() <= start.getTime()) return json({ error: "The finish time must be after the start time." }, 400);
    if (!end && cur.endedAt) {
      const [o] = await sql`SELECT id FROM vehicle_oos WHERE vehicle_id = ${cur.vehicleId} AND ended_at IS NULL AND id <> ${id}`;
      if (o) return json({ error: "This vehicle already has another open out of service period." }, 400);
    }
    const keep = (k: string, max: number, curVal: any) => (body[k] === undefined ? curVal : cleanText(body[k], max));
    await sql`
      UPDATE vehicle_oos SET reason = ${reason}, started_at = ${start}, ended_at = ${end},
        ended_by_name = ${end ? (cur.endedByName || auth.name) : null},
        call_sign = ${keep("callSign", 40, cur.callSign)}, crew_names = ${keep("crewNames", 250, cur.crewNames)},
        details = ${keep("details", 2000, cur.details)}, location = ${keep("location", 200, cur.location)},
        manager_notes = ${keep("managerNotes", 2000, cur.managerNotes)},
        updated_by = ${auth.sub}, updated_at = now()
      WHERE id = ${id}
    `;
    return json(await getOos(id));
  }
  if (oosMatch && method === "DELETE") {
    if (!isAdmin(auth)) return json({ error: "Only an admin can delete an out of service record." }, 403);
    const [row] = await sql`DELETE FROM vehicle_oos WHERE id = ${Number(oosMatch[1])} RETURNING id`;
    if (!row) return json({ error: "Not found" }, 404);
    return json({ ok: true });
  }

  const defectIdMatch = path.match(/^\/api\/fleet\/defects\/(\d+)$/);
  if (defectIdMatch && method === "PUT") {
    const id = Number(defectIdMatch[1]);
    const body = await req.json().catch(() => ({}));
    const status = DEFECT_STATUSES.includes(body.status) ? body.status : null;
    if (!status) return json({ error: "Invalid status" }, 400);
    const notes = cleanText(body.resolutionNotes, 2000);
    const [row] = status === "RESOLVED"
      ? await sql`
          UPDATE vehicle_defects SET status = 'RESOLVED', resolved_at = now(), resolved_by = ${auth.sub}, resolution_notes = ${notes}
          WHERE id = ${id} RETURNING id
        `
      : await sql`
          UPDATE vehicle_defects SET status = 'OPEN', resolved_at = NULL, resolved_by = NULL, resolution_notes = NULL
          WHERE id = ${id} RETURNING id
        `;
    if (!row) return json({ error: "Not found" }, 404);
    const [full] = await sql`
      SELECT d.*, v.reg AS vehicle_reg, v.call_sign, u.name AS resolved_by_name FROM vehicle_defects d
      JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN users u ON u.id = d.resolved_by WHERE d.id = ${id}
    `;
    return json(serializeDefect(full));
  }

  return json({ error: "Not found" }, 404);
}

await ensureSchema();
await seed();
await loadCandourTarget();

// Background sweep every 15 minutes: overdue-response escalations,
// regulatory deadline alerts and the daily retention run. Previously these
// only ran when someone opened the incident list.
async function runScheduledSweep() {
  const out: any = { at: new Date().toISOString() };
  try { await escalateBreachedIncidents(); out.escalation = "ok"; } catch (err) { out.escalation = String(err); }
  try { out.compliance = await runComplianceSweep(); } catch (err) { out.compliance = String(err); }
  try { await maybeRunRetention(); out.retention = "ok"; } catch (err) { out.retention = String(err); }
  try { out.auditPurged = await purgeOldAudit(); } catch (err) { out.auditPurge = String(err); }
  try { out.digest = await maybeWeeklyDigest(); } catch (err) { out.digest = String(err); }
  try { out.backup = await maybeScheduledBackup(); } catch (err) { out.backup = String(err); console.log(`Scheduled backup error: ${err}`); }
  lastSweepAt = new Date();
  return out;
}
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
// First run a minute after start-up (so a due daily backup happens straight away).
setTimeout(() => { runScheduledSweep().catch((err) => console.log(`First sweep error: ${err}`)); }, 60 * 1000);
setInterval(() => {
  runScheduledSweep().then((r) => {
    if (typeof r.escalation === "string" && r.escalation !== "ok") console.log(`Sweep escalation error: ${r.escalation}`);
    if (typeof r.compliance === "string") console.log(`Sweep compliance error: ${r.compliance}`);
  });
}, SWEEP_INTERVAL_MS);

Bun.serve({
  port: Number(Bun.env.PORT) || 8080,
  // 120s: the public report form can include several photo uploads in one
  // request. Photos are now compressed client-side before upload (see
  // PublicReport.jsx), which fixed the common case, but a crew submitting
  // from a weak-signal scene can still be much slower than a desktop
  // connection, and live logs showed real submissions failing right around
  // the old 60s mark ("client has closed the request" / "connection
  // closed"). This is Bun's per-connection idle timeout, capped at 255s.
  idleTimeout: 120,
  async fetch(req, server) {
    const ip = clientIp(req, server);
    const isApi = new URL(req.url).pathname.startsWith("/api/");
    try {
      const p0 = new URL(req.url).pathname;
      const reqCopy = (p0 === "/api/auth/login" || p0 === "/api/auth/mfa/verify" || p0 === "/api/auth/mfa/enable" || p0 === "/api/auth/microsoft/exchange") ? req.clone() : null;
      const res = await handleRequest(req, ip);
      if (isApi) auditRequest(req, reqCopy, res, ip).catch((err) => console.log(`audit failed: ${err}`));
      return withSecurityHeaders(res, isApi);
    } catch (err) {
      console.log(`Unhandled error on ${req.method} ${new URL(req.url).pathname}: ${err}`);
      return withSecurityHeaders(json({ error: "Internal server error" }, 500), true);
    }
  },
});

// One-off storage maintenance, driven by environment variables so it can be
// run without calling the API: results go to the deploy logs.
async function bootMaintenance() {
  try {
    if (legacyS3) {
      const r = await migrateBucket();
      console.log(`STORAGE_MIGRATION ${JSON.stringify(r)}`);
      await logGdpr(null, "STORAGE_MIGRATION", `File copy to EU bucket: ${JSON.stringify({ ...r, failures: undefined })}`);
    }
  } catch (err) {
    console.log(`BOOT_MAINTENANCE_ERROR ${err}`);
  }
}
setTimeout(() => { bootMaintenance(); }, 2000);

async function handleRequest(req: Request, ip: string): Promise<Response> {
  {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === "/api/health") return json({ ok: true });

    // Managers can only use the sections an admin has switched on for them.
    const neededSections = sectionsForRequest(path, method, url);
    if (neededSections) {
      const gateAuth = await getAuth(req);
      if (gateAuth && gateAuth.role !== "ADMIN" && !neededSections.some((k) => gateAuth.menuAccess.includes(k))) {
        return json({ error: `You don't have access to ${neededSections.map((k) => MENU_SECTION_LABELS[k]).join(" or ")}. Ask an admin to switch it on for you.` }, 403);
      }
    }

    if (path === "/guide" && method === "GET") {
      if (!GUIDE_HTML) return new Response("User guide not found", { status: 404 });
      return new Response(GUIDE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (path === "/privacy" && method === "GET") {
      return new Response(await renderPrivacyPage(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    // Incident report QR code: printable poster / stickers, and the image used
    // in the app. Holds only the public report form's address, so no sign-in
    // is needed. Drawn by Dynamo itself (no outside QR service).
    if ((path === "/report/qr" || path === "/report/qr.svg") && method === "GET") {
      const reportUrl = `${publicOrigin(req)}/report`;
      const svg = await QRCode.toString(reportUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      if (path === "/report/qr.svg") {
        return new Response(svg, { headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response(renderReportQrPage(reportUrl, svg), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (path === "/medication/qr" && method === "GET") {
      return new Response(DRUG_BAG_QR_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    // Vehicle defect and Out of Service: one code for all vehicles (the crew
    // choose the registration on the form). Holds only the public form's
    // address, so no sign-in is needed.
    // Equipment defect: one code for everything (crews choose the equipment on the form).
    if (path === "/equipment/qr" && method === "GET") {
      const formUrl = `${publicOrigin(req)}/equipment-defect`;
      const svg = await QRCode.toString(formUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      return new Response(renderReportQrPage(formUrl, svg, { title: "Equipment defect QR code", head: "EQUIPMENT DEFECT", sub: "Faulty or damaged equipment? Report it here", colour: "#7c3aed" }), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if ((path === "/fleet/qr/defect" || path === "/fleet/qr/oos") && method === "GET") {
      const isDefect = path.endsWith("defect");
      const formUrl = `${publicOrigin(req)}/${isDefect ? "defect" : "oos"}`;
      const svg = await QRCode.toString(formUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      const opts = isDefect
        ? { title: "Vehicle defect QR code", head: "VEHICLE DEFECT", sub: "Fault on shift? Choose your vehicle on the form", colour: "#c2410c" }
        : { title: "Out of service QR code", head: "OUT OF SERVICE (OOS)", sub: "Log out of service and back in service", colour: "#1d4ed8" };
      return new Response(renderReportQrPage(formUrl, svg, opts), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    // Medical gases sign out / sign in: one code for all cylinders (the crew
    // choose the cylinder on the form). No sign-in needed to print it.
    // IPC audits: one generic code (since 8 Dec 2026); the crew choose the audit,
    // station or vehicle from drop-downs on the form. Older per-audit stickers
    // still work because the form still reads ?audit=&station=&vehicle=.
    if (path === "/ipc/qr" && method === "GET") {
      const formUrl = `${publicOrigin(req)}/ipc-audit`;
      const svg = await QRCode.toString(formUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      return new Response(renderReportQrPage(formUrl, svg, { title: "IPC audit QR code", head: "IPC AUDIT", sub: "Choose your audit on the form", colour: "#0f766e" }), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (path === "/ipc/gases/qr" && method === "GET") {
      const formUrl = `${publicOrigin(req)}/gases`;
      const svg = await QRCode.toString(formUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      return new Response(renderReportQrPage(formUrl, svg, { title: "Medical gases QR code", head: "MEDICAL GASES", sub: "Sign oxygen and Entonox cylinders out and in", colour: "#0f766e" }), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (path === "/fleet/qr/sheet" && method === "GET") {
      return new Response(VEHICLE_SHEET_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (path === "/fleet/qr" && method === "GET") {
      return new Response(FLEET_QR_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (path === "/gdpr" && method === "GET") {
      return new Response(GDPR_ADMIN_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const gdprResponse = await handleGdprRequest(req, url, path, method);
    if (gdprResponse) return gdprResponse;
    const cdResponse = await handleControlledDrugsRequest(req, url, path, method);
    if (cdResponse) return cdResponse;
    const meetingsResponse = await handleMeetingsRequest(req, url, path, method);
    if (meetingsResponse) return meetingsResponse;
    const publicBagResponse = await handlePublicDrugBagRequest(req, path, method, ip);
    if (publicBagResponse) return publicBagResponse;
    const publicApplyResponse = await handlePublicApplyRequest(req, path, method, ip);
    if (publicApplyResponse) return publicApplyResponse;
    const medStoreResponse = await handleMedStoreRequest(req, url, path, method);
    if (medStoreResponse) return medStoreResponse;
    const medicationResponse = await handleMedicationRequest(req, url, path, method);
    if (medicationResponse) return medicationResponse;
    const fleetResponse = await handleFleetRequest(req, url, path, method, ip);
    if (fleetResponse) return fleetResponse;
    const datixResponse = await handleDatixRequest(req, url, path, method);
    if (datixResponse) return datixResponse;
    const policyResponse = await handlePolicyRequest(req, url, path, method);
    if (policyResponse) return policyResponse;
    const complianceResponse = await handleComplianceRequest(req, url, path, method);
    if (complianceResponse) return complianceResponse;
    const recruitmentResponse = await handleRecruitmentRequest(req, url, path, method);
    if (recruitmentResponse) return recruitmentResponse;
    const rotaResponse = await handleRotaRequest(req, url, path, method);
    if (rotaResponse) return rotaResponse;
    const ipcResponse = await handleIpcRequest(req, url, path, method);
    if (ipcResponse) return ipcResponse;
    const publicGasResponse = await handlePublicGasRequest(req, path, method, ip);
    if (publicGasResponse) return publicGasResponse;
    const publicIpcResponse = await handlePublicIpcRequest(req, path, method, ip);
    if (publicIpcResponse) return publicIpcResponse;
    const equipmentResponse = await handleEquipmentRequest(req, url, path, method, ip);
    if (equipmentResponse) return equipmentResponse;
    const riskResponse = await handleRiskRequest(req, url, path, method);
    if (riskResponse) return riskResponse;
    const invoiceResponse = await handleInvoiceRequest(req, url, path, method);
    if (invoiceResponse) return invoiceResponse;
    // Company Assets has been removed from the app. Its API is switched off
    // (requests fall through to 404), but the assets / asset_issues tables
    // and their data are kept, and still covered by the GDPR tools.

    // Audit log: admins only. Datix entries only for admins with Datix access.
    if (path === "/api/audit" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isAdmin(auth)) return json({ error: "The audit log is for admins only." }, 403);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      const rows = await sql`SELECT * FROM audit_log WHERE ${auditFilters(url, auth)} ORDER BY at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`;
      const [{ total }] = await sql`SELECT COUNT(*)::int AS total FROM audit_log WHERE ${auditFilters(url, auth)}`;
      return json({ total, rows: (rows as any[]).map((r) => ({ id: Number(r.id), at: r.at, actorId: r.actor_id, actorName: r.actor_name, actorRole: r.actor_role, action: r.action, section: r.section, method: r.method, path: r.path, recordType: r.record_type, recordId: r.record_id, status: r.status, ip: r.ip, details: r.details })) });
    }
    if (path === "/api/audit/export" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isAdmin(auth)) return json({ error: "The audit log is for admins only." }, 403);
      const rows = await sql`SELECT * FROM audit_log WHERE ${auditFilters(url, auth)} ORDER BY at DESC, id DESC LIMIT 50000`;
      const cell = (v: any) => { const t = v === null || v === undefined ? "" : String(v instanceof Date ? v.toISOString() : v); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? '"' + (/^[=+\-@]/.test(t) ? "'" : "") + t.replace(/"/g, '""') + '"' : t; };
      const head = ["when (UTC)", "who", "role", "action", "section", "record type", "record id", "result", "ip", "request", "details"];
      const lines = [head.join(",")].concat((rows as any[]).map((r) => [r.at, r.actor_name, r.actor_role, r.action, r.section, r.record_type, r.record_id, r.status, r.ip, `${r.method} ${r.path}`, r.details].map(cell).join(",")));
      return new Response(lines.join("\r\n"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="dynamo-audit-log-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "no-store" } });
    }

    // Email settings. Any manager can see whether email is on (Staff page
    // buttons); only admins see details and change things.
    if (path.startsWith("/api/email")) {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      if (path === "/api/email/status" && method === "GET") {
        const provider = mailProvider();
        if (!isAdmin(auth)) return json({ enabled: !!provider });
        const [st] = await sql`SELECT digest_auto, digest_last_sent_at, new_incident_emails FROM app_settings WHERE id = 1`;
        const [last] = await sql`SELECT at, action, details FROM audit_log WHERE action IN ('EMAIL_SENT','EMAIL_FAILED') ORDER BY at DESC, id DESC LIMIT 1`;
        const recent = await sql`SELECT at, action, record_type, details FROM audit_log WHERE action IN ('EMAIL_SENT','EMAIL_FAILED') ORDER BY at DESC, id DESC LIMIT 20`;
        return json({
          enabled: !!provider, provider, from: mailFromAddress(),
          digestAuto: st?.digest_auto !== false, digestLastSentAt: st?.digest_last_sent_at || null,
          newIncidentEmails: st?.new_incident_emails !== false, newIncidentRecipients: (await getIncidentAlertEmails()).length,
          last: last ? { at: last.at, ok: last.action === "EMAIL_SENT", details: last.details } : null,
          recent: (recent as any[]).map((r) => ({ at: r.at, ok: r.action === "EMAIL_SENT", kind: r.record_type, details: r.details })),
        });
      }
      if (!isAdmin(auth)) return json({ error: "Email settings are for admins only." }, 403);
      if (path === "/api/email/settings" && method === "PUT") {
        const b = await req.json().catch(() => ({}));
        const out: any = { ok: true };
        if (typeof b?.digestAuto === "boolean") {
          await sql`UPDATE app_settings SET digest_auto = ${b.digestAuto} WHERE id = 1`;
          await logGdpr(auth, "EMAIL_SETTINGS_CHANGED", `Weekly summary email turned ${b.digestAuto ? "on" : "off"}`);
          out.digestAuto = b.digestAuto;
        }
        if (typeof b?.newIncidentEmails === "boolean") {
          await sql`UPDATE app_settings SET new_incident_emails = ${b.newIncidentEmails} WHERE id = 1`;
          await logGdpr(auth, "EMAIL_SETTINGS_CHANGED", `New incident emails turned ${b.newIncidentEmails ? "on" : "off"}`);
          out.newIncidentEmails = b.newIncidentEmails;
        }
        return json(out);
      }
      if (path === "/api/email/test" && method === "POST") {
        const r = await sendMail({
          to: [auth.email], kind: "Test", actor: auth, subject: "Dynamo test email",
          text: `Hi ${auth.name},

This is a test email from Dynamo. If you can read this, Dynamo can send emails.
`,
          html: emailShell(`<p>Hi ${escapeHtml(auth.name)},</p><p>This is a test email from Dynamo. If you can read this, Dynamo can send emails.</p>`),
        });
        return json({ ...r, to: auth.email });
      }
      if (path === "/api/email/digest-now" && method === "POST") {
        if (!mailProvider()) return json({ ok: false, error: "Email sending isn't set up yet." });
        const r = await runDigest();
        if (r.emailSent) await sql`UPDATE app_settings SET digest_last_sent_at = now() WHERE id = 1`;
        return json({ ok: r.emailSent, recipientCount: r.recipientCount, error: r.emailSent ? undefined : "The summary couldn't be sent. See the email log." });
      }
      return json({ error: "Not found" }, 404);
    }

    // Backups and system health (admins only).
    if (path.startsWith("/api/backups") || path.startsWith("/api/system")) {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isAdmin(auth)) return json({ error: "Backups and system health are for admins only." }, 403);
      if (path === "/api/system/health" && method === "GET") return json(await systemHealth());
      // Sign-in monitor: failed sign-ins per person for a period.
      if (path === "/api/system/signins" && method === "GET") {
        const cleared = await securityClearedAt();
        const period = url.searchParams.get("period") || "cleared";
        const days = period === "1" ? 1 : period === "30" ? 30 : period === "90" ? 90 : 7;
        let since = new Date(Date.now() - days * 86400000);
        if (period === "cleared") { const weekAgo = new Date(Date.now() - 7 * 86400000); since = cleared.at && cleared.at > weekAgo ? cleared.at : weekAgo; }
        return json({ since, clearedAt: cleared.at, clearedBy: cleared.by, people: await signinMonitor(since) });
      }
      if (path === "/api/system/security/clear" && method === "POST") {
        await sql`UPDATE app_settings SET security_cleared_at = now(), security_cleared_by = ${auth.name} WHERE id = 1`;
        await logGdpr(auth, "SECURITY_CLEARED", "Failed sign-ins cleared down on System Health (the audit log keeps every attempt)");
        return json({ ok: true });
      }
      // Compromised password: lock it (sign them out, old password stops working) and make a reset link.
      const lockMatch = path.match(/^\/api\/system\/signins\/(\d+)\/lock-password$/);
      if (lockMatch && method === "POST") {
        const uid = Number(lockMatch[1]);
        if (uid === auth.sub) return json({ error: "Use Settings → Change password to change your own password." }, 400);
        const [t] = await sql`SELECT id, name, email, active, removed_at FROM users WHERE id = ${uid}`;
        if (!t || t.removed_at) return json({ error: "Account not found" }, 404);
        if (!t.active) return json({ error: "This account is inactive." }, 400);
        const randomHash = await bcrypt.hash(crypto.randomUUID() + crypto.randomUUID(), 10);
        await sql`UPDATE users SET password_hash = ${randomHash}, tokens_valid_after = now() WHERE id = ${uid}`;
        const link = await createAccountLink(uid, "RESET", auth, publicOrigin(req));
        const body = await req.json().catch(() => ({}));
        const emailed = body?.send && mailProvider() ? await emailAccountLink(t, link, auth, publicOrigin(req)) : undefined;
        await logGdpr(auth, "PASSWORD_LOCKED", `Password locked for staff account #${uid} (possible compromise seen in the sign-in monitor); signed out and reset link made`);
        return json({ id: t.id, name: t.name, email: t.email, ...link, emailed });
      }
      if (path === "/api/backups" && method === "GET") {
        const jobs = await sql`SELECT * FROM backup_jobs ORDER BY started_at DESC LIMIT 200`;
        const status = await backupStatus();
        return json({ backups: await listBackups(), jobs: (jobs as any[]).map((j) => ({ id: j.id, kind: j.kind, trigger: j.trigger, actorName: j.actor_name, startedAt: j.started_at, finishedAt: j.finished_at, status: j.status, key: j.backup_key, size: j.size_bytes ? Number(j.size_bytes) : null, details: j.details })), light: status.light, reasons: status.reasons, settings: status.settings });
      }
      if (path === "/api/backups/run" && method === "POST") return json(await runBackup("manual", auth));
      if (path === "/api/backups/test" && method === "POST") { const b = await req.json().catch(() => ({})); return json(await runRestoreTest(b?.key || null, auth)); }
      if (path === "/api/backups/restore" && method === "POST") {
        const b = await req.json().catch(() => ({}));
        if (b?.confirm !== "RESTORE") return json({ error: 'Type RESTORE to confirm.' }, 400);
        try { return json(await restoreFromBackup(String(b.key || ""), auth)); } catch (e: any) { return json({ error: e?.message || String(e) }, 400); }
      }
      if (path === "/api/backups/settings" && method === "PUT") {
        const b = await req.json().catch(() => ({}));
        const keep = Math.max(7, Math.min(365, Number(b.keepDays) || 30));
        await sql`UPDATE app_settings SET backup_auto = ${b.auto !== false}, backup_keep_days = ${keep} WHERE id = 1`;
        await logGdpr(auth, "BACKUP_SETTINGS", `Automatic daily backups ${b.auto !== false ? "on" : "OFF"}; keep ${keep} days`);
        return json(await getBackupSettings());
      }
      if (path === "/api/backups/purge" && method === "POST") return json({ deleted: await purgeOldBackups(auth, "manual") });
      if (path === "/api/backups/download" && method === "GET") {
        const key = String(url.searchParams.get("key") || "");
        if (!/^backups\/[\w.-]+\.json$/.test(key)) return json({ error: "Not a backup file." }, 400);
        const f = s3.file(key);
        if (!(await f.exists())) return json({ error: "Not found" }, 404);
        await logGdpr(auth, "BACKUP_DOWNLOADED", `Backup ${key} downloaded by ${auth.name}`);
        return new Response(await f.arrayBuffer(), { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${key.split("/").pop()}"`, "Cache-Control": "no-store" } });
      }
      if (path === "/api/backups/upload" && method === "POST") {
        const id = await startJob("UPLOAD", "manual", auth);
        try {
          const text = await req.text();
          if (text.length > 200 * 1048576) throw new Error("File too large (200 MB max).");
          const data = JSON.parse(text);
          if (!data || !Array.isArray(data.users) || !Array.isArray(data.incidents)) throw new Error("This file doesn't look like a Dynamo backup.");
          const key = `backups/db-snapshot-${new Date().toISOString().replace(/[:.]/g, "-")}-uploaded.json`;
          await s3.file(key).write(text, { type: "application/json" });
          await finishJob(id, "OK", { key, size: text.length, details: "Uploaded backup file (can now be restore-tested or restored)" });
          await logGdpr(auth, "BACKUP_UPLOADED", `Backup file uploaded by ${auth.name} as ${key}`);
          return json({ ok: true, key });
        } catch (e: any) {
          await finishJob(id, "FAILED", { details: String(e?.message || e).slice(0, 300) });
          return json({ error: e?.message || String(e) }, 400);
        }
      }
      return json({ error: "Not found" }, 404);
    }

    const msResponse = await handleMicrosoftAuth(req, url, path, method);
    if (msResponse) return msResponse;

    // Public: check / use a one-time invite or reset link.
    if (path === "/api/account-link" && method === "GET") {
      const link = await findAccountLink(String(url.searchParams.get("token") || ""));
      if (!link) return json({ error: "This link has expired or has already been used. Ask an admin for a new one." }, 404);
      return json({ purpose: link.purpose, name: link.name, email: link.email, expiresAt: link.expires_at });
    }
    if (path === "/api/account-link" && method === "POST") {
      const ipKey = `link-ip:${ip}`;
      if (recentAttempts(ipKey, LOGIN_WINDOW_MS).length >= LOGIN_MAX_PER_IP) {
        return json({ error: "Too many attempts. Please wait 15 minutes and try again." }, 429);
      }
      const body = await req.json().catch(() => ({}));
      const link = await findAccountLink(String(body.token || ""));
      if (!link) { recordAttempt(ipKey); return json({ error: "This link has expired or has already been used. Ask an admin for a new one." }, 404); }
      const problem = passwordProblem(String(body.password || ""), link.email);
      if (problem) return json({ error: problem }, 400);
      const hash = await bcrypt.hash(String(body.password), 10);
      await sql`UPDATE users SET password_hash = ${hash}, tokens_valid_after = now() WHERE id = ${link.user_id}`;
      await sql`UPDATE account_links SET used_at = now() WHERE user_id = ${link.user_id} AND used_at IS NULL`;
      await sql`INSERT INTO gdpr_log (action, actor_id, actor_name, details) VALUES (${link.purpose === "INVITE" ? "INVITE_ACCEPTED" : "PASSWORD_RESET_BY_LINK"}, ${link.user_id}, ${link.name}, ${`Password set using a one-time ${link.purpose === "INVITE" ? "invite" : "reset"} link for staff account #${link.user_id}`})`;
      return json({ ok: true, email: link.email });
    }

    if (path === "/api/auth/login" && method === "POST") {
      const body = await req.json().catch(() => ({}));
      const emailKey = String(body.email || "").trim().toLowerCase();
      const ipKey = `login-ip:${ip}`;
      const userKey = `login-email:${emailKey}`;
      if (
        recentAttempts(userKey, LOGIN_WINDOW_MS).length >= LOGIN_MAX_PER_EMAIL ||
        recentAttempts(ipKey, LOGIN_WINDOW_MS).length >= LOGIN_MAX_PER_IP
      ) {
        return json({ error: "Too many failed sign-in attempts. Please wait 15 minutes and try again." }, 429);
      }
      const [user] = await sql`SELECT * FROM users WHERE lower(email) = ${emailKey} AND active = TRUE`;
      const ok = user ? await bcrypt.compare(String(body.password || ""), user.password_hash) : false;
      if (!user || !ok) {
        recordAttempt(userKey);
        recordAttempt(ipKey);
        console.log(`Failed login attempt from ${ip}`);
        return json({ error: "Invalid email or password" }, 401);
      }
      attemptBuckets.delete(userKey);
      // This site is restricted to managers and admins.
      if (!isMgrOrAdmin(user)) return json({ error: "Access to this site is restricted to managers." }, 403);
      // Password is right; now the second step.
      if (user.totp_enabled_at) return json({ mfaRequired: true, mfaToken: signMfaToken(user, "verify") });
      if (MFA_REQUIRED) return json({ mfaSetupRequired: true, mfaToken: signMfaToken(user, "setup") });
      return sessionResponse(user);
    }

    const mfaResponse = await handleMfaRequest(req, path, method);
    if (mfaResponse) return mfaResponse;

    if (path === "/api/auth/me" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const [user] = await sql`SELECT id, name, email, phone, role, datix_access, hr_access, menu_access FROM users WHERE id = ${auth.sub}`;
      if (!user) return json({ error: "Unauthorized" }, 401);
      const { datix_access, hr_access, menu_access, ...rest } = user;
      return json({ ...rest, datixAccess: !!datix_access, hrAccess: !!hr_access, menuAccess: user.role === "ADMIN" ? [...MENU_SECTIONS] : cleanMenuAccess(menu_access) });
    }

    if (path === "/api/me" && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const body = await req.json();
      if (body.newPassword) {
        const [current] = await sql`SELECT * FROM users WHERE id = ${auth.sub}`;
        if (!current) return json({ error: "Not found" }, 404);
        const ok = await bcrypt.compare(body.currentPassword || "", current.password_hash);
        if (!ok) return json({ error: "Current password is incorrect" }, 400);
        const problem = passwordProblem(body.newPassword, current.email);
        if (problem) return json({ error: problem }, 400);
        const hash = await bcrypt.hash(body.newPassword, 10);
        await sql`UPDATE users SET password_hash = ${hash} WHERE id = ${auth.sub}`;
      }
      try {
        const [row] = await sql`
          UPDATE users SET name = ${body.name}, email = ${body.email}, phone = ${body.phone || null}
          WHERE id = ${auth.sub} RETURNING id, name, email, phone, role
        `;
        if (!row) return json({ error: "Not found" }, 404);
        return json(row);
      } catch (err: any) {
        if (String(err?.message || "").includes("duplicate key")) {
          return json({ error: "That email is already in use" }, 400);
        }
        throw err;
      }
    }

    if (path === "/api/staff" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      // Current staff by default; ?removed=1 lists removed and anonymised accounts.
      if (url.searchParams.get("removed") === "1") {
        if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
        const rows = await sql`
          SELECT u.id, u.name, u.email, u.phone, u.role, u.active, u.removed_at, u.anonymised_at, u.deactivated_at, r.name AS removed_by_name
          FROM users u LEFT JOIN users r ON r.id = u.removed_by
          WHERE u.removed_at IS NOT NULL OR u.anonymised_at IS NOT NULL
          ORDER BY COALESCE(u.removed_at, u.anonymised_at) DESC
        `;
        return json((rows as any[]).map((r) => ({
          ...serializeStaff(r),
          removedAt: r.removed_at, removedByName: r.removed_by_name ?? null, anonymisedAt: r.anonymised_at,
        })));
      }
      const rows = await sql`
        SELECT id, name, email, phone, role, active, totp_enabled_at, ms_oid, datix_access, datix_role, hr_access, menu_access, grade FROM users
        WHERE removed_at IS NULL AND anonymised_at IS NULL ORDER BY name
      `;
      // Last successful sign-in from the audit log (managers/admins only), so the
      // Staff page can show who is stuck (29 Dec 2026).
      const last = new Map<number, any>();
      if (isMgrOrAdmin(auth) && rows.length) {
        const ids = (rows as any[]).map((r) => r.id);
        for (const r of (await sql`SELECT actor_id, MAX(at) AS at FROM audit_log WHERE action = 'SIGN_IN' AND actor_id = ANY(${ids}) GROUP BY actor_id`) as any[]) last.set(r.actor_id, r.at);
      }
      return json((rows as any[]).map((r) => ({ ...serializeStaff(r), lastSignInAt: isMgrOrAdmin(auth) ? (last.get(r.id) || null) : undefined })));
    }

    if (path === "/api/staff" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      // Only admins can add manager or admin accounts (Darren, 8 Dec 2026).
      if (!isAdmin(auth)) return json({ error: "Only an admin can add a manager or admin." }, 403);
      const body = await req.json();
      // No default password: use the one given (if strong enough) or
      // generate a one-off temporary password and show it once.
      // No password given: the account gets an unusable random password and an
      // invite link, so the person sets their own password.
      const inviting = !body.password;
      if (body.password) {
        const problem = passwordProblem(body.password, body.email);
        if (problem) return json({ error: problem }, 400);
      }
      const hash = await bcrypt.hash(body.password || genTempPassword() + genTempPassword() + genTempPassword(), 10);
      try {
        const [row] = await sql`
          INSERT INTO users (name, email, password_hash, phone, role, active)
          VALUES (${body.name}, ${body.email}, ${hash}, ${body.phone || null}, ${body.role === "ADMIN" ? "ADMIN" : "MANAGER"}, ${body.active !== undefined ? body.active : true})
          RETURNING id, name, email, phone, role, active
        `;
        if (row.role === "ADMIN") {
          await logGdpr(auth, "ADMIN_GRANTED", `Admin account created for staff account #${row.id}`);
        }
        // New managers start with no sections; only an admin can switch them on.
        const startAccess = row.role === "MANAGER" && isAdmin(auth) ? cleanMenuAccess(body.menuAccess) : [];
        if (startAccess.length) {
          await sql`UPDATE users SET menu_access = ${startAccess} WHERE id = ${row.id}`;
          await logGdpr(auth, "MENU_ACCESS_CHANGED", `Staff account #${row.id} given access to: ${startAccess.map((k) => MENU_SECTION_LABELS[k]).join(", ")}`);
        }
        if (body.grade !== undefined) await sql`UPDATE users SET grade = ${cleanGrade(body.grade)} WHERE id = ${row.id}`;
        const invite: any = inviting ? await createAccountLink(row.id, "INVITE", auth, publicOrigin(req)) : null;
        if (invite && body.sendInvite && mailProvider() && row.active) invite.emailed = await emailAccountLink(row, invite, auth, publicOrigin(req));
        return json({ ...row, menuAccess: startAccess, invite }, 201);
      } catch (err: any) {
        if (String(err?.message || "").includes("duplicate key")) {
          const [old] = await sql`SELECT removed_at FROM users WHERE lower(email) = lower(${body.email})`;
          if (old?.removed_at) return json({ error: "That email belongs to a removed staff member. Restore them from the Removed tab instead." }, 400);
          return json({ error: "That email is already in use" }, 400);
        }
        throw err;
      }
    }

    if (path === "/api/staff/reset-password" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const body = await req.json();
      const userIds: number[] = Array.isArray(body.userIds) ? body.userIds.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n)) : [];
      if (userIds.length === 0) return json({ error: "Select at least one staff member" }, 400);
      // A manager resetting an admin's password would get that admin's
      // access (including the data protection tools), so only admins may.
      if (!isAdmin(auth)) {
        const admins = await sql`SELECT id FROM users WHERE id IN ${sql(userIds)} AND role = 'ADMIN'`;
        if (admins.length) return json({ error: "Only an admin can reset an admin's password." }, 403);
      }
      if (userIds.includes(auth.sub)) return json({ error: "Use Settings → Change password to change your own password." }, 400);
      // Each person gets a one-time reset link (valid 24 hours). Their current
      // password keeps working until they use it, and nobody else ever sees
      // their new password.
      const results: { id: number; name: string; email: string; url: string; expiresAt: string; emailed?: any }[] = [];
      for (const id of userIds) {
        const [row] = await sql`SELECT id, name, email, active, removed_at FROM users WHERE id = ${id}`;
        if (!row || !row.active || row.removed_at) continue;
        const link = await createAccountLink(row.id, "RESET", auth, publicOrigin(req));
        const emailed = body.send && mailProvider() ? await emailAccountLink(row, link, auth, publicOrigin(req)) : undefined;
        results.push({ id: row.id, name: row.name, email: row.email, url: link.url, expiresAt: link.expiresAt, emailed });
      }
      return json({ results });
    }

    // One-time invite / reset link for one person (Staff page buttons).
    const linkMatch = path.match(/^\/api\/staff\/(\d+)\/link$/);
    if (linkMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(linkMatch[1]);
      if (id === auth.sub) return json({ error: "Use Settings → Change password to change your own password." }, 400);
      const [target] = await sql`SELECT id, name, email, role, active, removed_at, totp_enabled_at FROM users WHERE id = ${id}`;
      if (!target || target.removed_at) return json({ error: "Not found" }, 404);
      if (!target.active) return json({ error: "This account is inactive. Make it active first." }, 400);
      if (target.role === "ADMIN" && !isAdmin(auth)) return json({ error: "Only an admin can create a link for an admin." }, 403);
      const body = await req.json().catch(() => ({}));
      const purpose = body?.purpose === "INVITE" ? "INVITE" : "RESET";
      const link = await createAccountLink(id, purpose, auth, publicOrigin(req));
      const emailed = body?.send && mailProvider() ? await emailAccountLink(target, link, auth, publicOrigin(req)) : undefined;
      return json({ id: target.id, name: target.name, email: target.email, ...link, emailed });
    }

    // Email an invite to everyone who hasn't finished setting up their
    // account (no authenticator and never signed in with Microsoft). Admins only.
    if (path === "/api/staff/invite-all" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isAdmin(auth)) return json({ error: "Only an admin can send invites to everyone." }, 403);
      if (!mailProvider()) return json({ error: "Email sending isn't set up yet." }, 400);
      const rows = await sql`
        SELECT id, name, email FROM users
        WHERE active = TRUE AND removed_at IS NULL AND anonymised_at IS NULL
          AND totp_enabled_at IS NULL AND ms_oid IS NULL AND id <> ${auth.sub}
        ORDER BY name
      `;
      const results: any[] = [];
      for (const row of rows as any[]) {
        const link = await createAccountLink(row.id, "INVITE", auth, publicOrigin(req));
        const r = await emailAccountLink(row, link, auth, publicOrigin(req));
        results.push({ id: row.id, name: row.name, email: row.email, ok: r.ok, error: r.error });
      }
      return json({ results });
    }

    // Admin / manager resets someone's two-factor sign-in (lost phone). They
    // set it up again at their next sign-in. Same rules as password resets:
    // only an admin can reset an admin, and nobody can reset their own.
    const mfaResetMatch = path.match(/^\/api\/staff\/(\d+)\/mfa-reset$/);
    if (mfaResetMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(mfaResetMatch[1]);
      if (id === auth.sub) return json({ error: "You can't reset your own two-factor sign-in. Ask another admin, or use a recovery code." }, 400);
      const [target] = await sql`SELECT id, role FROM users WHERE id = ${id}`;
      if (!target) return json({ error: "Not found" }, 404);
      if (target.role === "ADMIN" && !isAdmin(auth)) return json({ error: "Only an admin can reset an admin's two-factor sign-in." }, 403);
      await sql`
        UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
          mfa_recovery_hashes = NULL, tokens_valid_after = now()
        WHERE id = ${id}
      `;
      await logGdpr(auth, "MFA_RESET", `Two-factor sign-in reset for staff account #${id}`);
      return json({ ok: true });
    }

    const staffIdMatch = path.match(/^\/api\/staff\/(\d+)$/);
    if (staffIdMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(staffIdMatch[1]);
      const [row] = await sql`SELECT id, name, email, phone, role, active FROM users WHERE id = ${id}`;
      if (!row) return json({ error: "Not found" }, 404);
      return json(serializeStaff(row));
    }

    if (staffIdMatch && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(staffIdMatch[1]);
      const body = await req.json();
      const [target] = await sql`SELECT id, email, role, active, removed_at FROM users WHERE id = ${id}`;
      if (!target) return json({ error: "Not found" }, 404);
      if (target.removed_at) return json({ error: "This person has been removed. Restore them from the Removed tab first." }, 400);
      const newRole = body.role === "ADMIN" ? "ADMIN" : "MANAGER";
      const newActive = body.active !== undefined ? body.active : true;
      if (!isAdmin(auth)) {
        // Managers can't edit admin accounts or grant admin, including to themselves.
        if (target.role === "ADMIN") return json({ error: "Only an admin can change an admin account." }, 403);
        if (newRole === "ADMIN") return json({ error: "Only an admin can give someone admin access." }, 403);
      }
      // Never leave the system without an active admin.
      if (target.role === "ADMIN" && target.active && (newRole !== "ADMIN" || newActive === false)) {
        const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM users WHERE role = 'ADMIN' AND active = TRUE AND id <> ${id}`;
        if (count === 0) return json({ error: "This is the only active admin. Make someone else an admin first." }, 400);
      }
      // Datix access: only an admin who has Datix access can change it, and
      // at most DATIX_MAX_AUTHORISED people may hold it.
      const [datixBefore] = await sql`SELECT datix_access, datix_role FROM users WHERE id = ${id}`;
      const wantDatix = body.datixAccess === undefined ? !!datixBefore.datix_access : body.datixAccess === true;
      const wantDatixRole = body.datixRole === undefined ? datixBefore.datix_role : DATIX_ROLES.includes(body.datixRole) ? body.datixRole : null;
      const datixChanged = wantDatix !== !!datixBefore.datix_access || (wantDatix && wantDatixRole !== datixBefore.datix_role);
      if (datixChanged) {
        if (!isAdmin(auth) || !auth.datixAccess) {
          return json({ error: "Only an admin who has Datix access can change who can open Datix documents." }, 403);
        }
        if (wantDatix && !datixBefore.datix_access) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE datix_access = TRUE AND active = TRUE AND id <> ${id}`;
          if (n >= DATIX_MAX_AUTHORISED) {
            return json({ error: `Only ${DATIX_MAX_AUTHORISED} people can have Datix access. Remove someone's access first.` }, 400);
          }
          if (newActive === false) return json({ error: "An inactive account can't have Datix access." }, 400);
        }
        if (!wantDatix && id === auth.sub) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE datix_access = TRUE AND active = TRUE AND role = 'ADMIN' AND id <> ${id}`;
          if (n === 0) return json({ error: "You're the only admin with Datix access. Give another admin access before removing your own." }, 400);
        }
      }
      // HR access (DBS details, applicants' CVs): same rules as Datix access.
      const [hrBefore] = await sql`SELECT hr_access FROM users WHERE id = ${id}`;
      const wantHr = body.hrAccess === undefined ? !!hrBefore.hr_access : body.hrAccess === true;
      const hrChanged = wantHr !== !!hrBefore.hr_access;
      if (hrChanged) {
        if (!isAdmin(auth) || !auth.hrAccess) return json({ error: "Only an admin who has HR access can change who can see DBS details and CVs." }, 403);
        if (wantHr) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE hr_access = TRUE AND active = TRUE AND id <> ${id}`;
          if (n >= HR_MAX_AUTHORISED) return json({ error: `Only ${HR_MAX_AUTHORISED} people can have HR access. Remove someone's access first.` }, 400);
          if (newActive === false) return json({ error: "An inactive account can't have HR access." }, 400);
        }
        if (!wantHr && id === auth.sub) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE hr_access = TRUE AND active = TRUE AND role = 'ADMIN' AND id <> ${id}`;
          if (n === 0) return json({ error: "You're the only admin with HR access. Give another admin access before removing your own." }, 400);
        }
      }
      if (body.password) {
        const problem = passwordProblem(body.password, target.email);
        if (problem) return json({ error: problem }, 400);
        const hash = await bcrypt.hash(body.password, 10);
        await sql`UPDATE users SET password_hash = ${hash}, tokens_valid_after = now() WHERE id = ${id}`;
      }
      if (body.active === false) {
        // Deactivated accounts lose access immediately; the retention clock
        // for leavers starts from the first deactivation.
        await sql`UPDATE users SET tokens_valid_after = now(), deactivated_at = COALESCE(deactivated_at, now()) WHERE id = ${id}`;
      } else if (body.active === true || body.active === undefined) {
        await sql`UPDATE users SET deactivated_at = NULL WHERE id = ${id}`;
      }
      const [row] = await sql`
        UPDATE users SET name = ${body.name}, phone = ${body.phone || null},
          role = ${newRole}, active = ${newActive}
        WHERE id = ${id} RETURNING id, name, email, phone, role, active
      `;
      if (!row) return json({ error: "Not found" }, 404);
      // Menu access: only an admin can change which sections a manager may use.
      if (body.menuAccess !== undefined && newRole === "MANAGER") {
        const [mb] = await sql`SELECT menu_access FROM users WHERE id = ${id}`;
        const before = cleanMenuAccess(mb?.menu_access);
        const after = cleanMenuAccess(body.menuAccess);
        if (before.join(",") !== after.join(",")) {
          if (!isAdmin(auth)) return json({ error: "Only an admin can change which sections a manager can use." }, 403);
          await sql`UPDATE users SET menu_access = ${after} WHERE id = ${id}`;
          await logGdpr(auth, "MENU_ACCESS_CHANGED", `Staff account #${id} sections changed from [${before.map((k) => MENU_SECTION_LABELS[k]).join(", ") || "none"}] to [${after.map((k) => MENU_SECTION_LABELS[k]).join(", ") || "none"}]`);
        }
      }
      if (datixChanged) {
        await sql`UPDATE users SET datix_access = ${wantDatix}, datix_role = ${wantDatix ? wantDatixRole : null} WHERE id = ${id}`;
        await logGdpr(auth, wantDatix ? "DATIX_ACCESS_GRANTED" : "DATIX_ACCESS_REMOVED",
          `Staff account #${id} ${wantDatix ? `given Datix access${wantDatixRole ? ` (${wantDatixRole})` : ""}` : "removed from Datix access"}`);
      }
      if (hrChanged) {
        await sql`UPDATE users SET hr_access = ${wantHr} WHERE id = ${id}`;
        await logGdpr(auth, wantHr ? "HR_ACCESS_GRANTED" : "HR_ACCESS_REMOVED", `Staff account #${id} ${wantHr ? "given" : "removed from"} HR access (DBS details and CVs)`);
      }
      if (newActive === false && (hrBefore.hr_access || (hrChanged && wantHr))) {
        await sql`UPDATE users SET hr_access = FALSE WHERE id = ${id}`;
        await logGdpr(auth, "HR_ACCESS_REMOVED", `Staff account #${id} removed from HR access (account deactivated)`);
      }
      // Deactivating an account removes its Datix access.
      if (newActive === false && (datixBefore.datix_access || (datixChanged && wantDatix))) {
        await sql`UPDATE users SET datix_access = FALSE, datix_role = NULL WHERE id = ${id}`;
        await logGdpr(auth, "DATIX_ACCESS_REMOVED", `Staff account #${id} removed from Datix access (account deactivated)`);
      }
      if (target.role !== newRole) {
        // A role change ends the person's current sessions so the new role applies at once.
        await sql`UPDATE users SET tokens_valid_after = now() WHERE id = ${id}`;
        await logGdpr(auth, newRole === "ADMIN" ? "ADMIN_GRANTED" : "ADMIN_REMOVED",
          `Staff account #${id} ${newRole === "ADMIN" ? "given" : "removed from"} admin access`);
      }
      // Grade shown on the rota (managers can be rostered too).
      if (body.grade !== undefined) await sql`UPDATE users SET grade = ${cleanGrade(body.grade)} WHERE id = ${id}`;
      const [fresh] = await sql`SELECT id, name, email, phone, role, active, totp_enabled_at, datix_access, datix_role, hr_access, grade FROM users WHERE id = ${id}`;
      return json(serializeStaff(fresh));
    }

    if (staffIdMatch && method === "DELETE") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(staffIdMatch[1]);
      if (id === auth.sub) return json({ error: "You can't remove your own account." }, 400);
      const [target] = await sql`SELECT id, role, active, datix_access, hr_access, removed_at FROM users WHERE id = ${id}`;
      if (!target) return new Response(null, { status: 204 });
      if (target.role === "ADMIN" && !isAdmin(auth)) return json({ error: "Only an admin can remove an admin account." }, 403);
      if (target.removed_at) return new Response(null, { status: 204 });
      if (target.datix_access) {
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE datix_access = TRUE AND active = TRUE AND role = 'ADMIN' AND id <> ${id}`;
        if (n === 0) return json({ error: "This is the only admin with Datix access. Give another admin Datix access first." }, 400);
      }
      if (target.hr_access) {
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE hr_access = TRUE AND active = TRUE AND role = 'ADMIN' AND id <> ${id}`;
        if (n === 0) return json({ error: "This is the only admin with HR access. Give another admin HR access first." }, 400);
      }
      // Keep the account (records still show who did what) but end access:
      // signed out, can't sign in, Datix access removed. The leaver retention
      // period on /gdpr anonymises it later.
      await sql`
        UPDATE users SET active = FALSE, removed_at = now(), removed_by = ${auth.sub}, tokens_valid_after = now(),
          deactivated_at = COALESCE(deactivated_at, now()), datix_access = FALSE, datix_role = NULL, hr_access = FALSE
        WHERE id = ${id}
      `;
      await logGdpr(auth, "STAFF_REMOVED", `Staff account #${id} removed${target.datix_access ? " (Datix access removed)" : ""}`);
      return new Response(null, { status: 204 });
    }

    // Restore a removed staff member (not possible once anonymised).
    const restoreMatch = path.match(/^\/api\/staff\/(\d+)\/restore$/);
    if (restoreMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(restoreMatch[1]);
      const [target] = await sql`SELECT id, role, removed_at, anonymised_at FROM users WHERE id = ${id}`;
      if (!target || !target.removed_at) return json({ error: "Not found" }, 404);
      if (target.anonymised_at) return json({ error: "This account has been anonymised and can't be restored. Add them as a new staff member." }, 400);
      if (target.role === "ADMIN" && !isAdmin(auth)) return json({ error: "Only an admin can restore an admin account." }, 403);
      await sql`UPDATE users SET active = TRUE, removed_at = NULL, removed_by = NULL, deactivated_at = NULL WHERE id = ${id}`;
      await logGdpr(auth, "STAFF_RESTORED", `Staff account #${id} restored`);
      return json({ ok: true });
    }

    // Cheap change marker for open incident lists: they poll this and only
    // reload the full list when it changes. Counts and ids only.
    if (path === "/api/incidents/changes" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const [r] = await sql`
        SELECT (SELECT COUNT(*) FROM incidents)::int AS n, (SELECT COALESCE(MAX(id), 0) FROM incidents)::int AS max_id,
          (SELECT COALESCE(MAX(id), 0) FROM incident_audit_log)::int AS max_log
      `;
      return json({ marker: `${r.n}-${r.max_id}-${r.max_log}` });
    }
    if (path === "/api/incidents" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (isMgrOrAdmin(auth)) {
        // Fire-and-forget: never blocks the list from loading.
        escalateBreachedIncidents().catch((err) => console.log(`Escalation sweep failed: ${err}`));
        runComplianceSweep().catch((err) => console.log(`Compliance sweep failed: ${err}`));
        maybeRunRetention().catch((err) => console.log(`Retention run failed: ${err}`));
      }
      const rows =
        isMgrOrAdmin(auth)
          ? await sql`
              SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
              LEFT JOIN users u ON u.id = i.reported_by
              LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
              ORDER BY i.created_at DESC
            `
          : await sql`
              SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
              LEFT JOIN users u ON u.id = i.reported_by
              LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
              WHERE i.reported_by = ${auth.sub}
              ORDER BY i.created_at DESC
            `;
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      // The list carries only what the list and dashboards show. Descriptions,
      // people involved, crew names, notes and write-ups are only returned when
      // someone opens the incident (with a reason, recorded in the audit trail).
      return json(rows.map((r: any) => listSafeIncident(serializeIncident(r, daysToRespond, hoursToAllocate))));
    }

    if (path === "/api/public/incidents" && method === "POST") {
      const reportKey = `public-report:${ip}`;
      if (recentAttempts(reportKey, PUBLIC_REPORT_WINDOW_MS).length >= PUBLIC_REPORT_MAX_PER_IP) {
        return json({ error: "Too many reports submitted from this connection. Please try again later." }, 429);
      }
      recordAttempt(reportKey);
      // No authentication required: this is the QR-code / public incident
      // report form. Anyone with the link can submit a report.
      // The form sends multipart/form-data when photos are attached (so it
      // can carry files alongside the fields), and plain JSON otherwise.
      const contentType = req.headers.get("content-type") || "";
      const isMultipart = contentType.includes("multipart/form-data");
      let body: any;
      let photoFiles: File[] = [];
      if (isMultipart) {
        const form = await req.formData();
        body = {};
        for (const [key, value] of form.entries()) {
          if (key === "photos") continue;
          if (typeof value === "string") body[key] = value;
        }
        if (typeof body.anonymous === "string") body.anonymous = body.anonymous === "true";
        if (typeof body.onCallManagerInformed === "string") {
          body.onCallManagerInformed = body.onCallManagerInformed === "true";
        }
        if (typeof body.harmReported === "string") {
          body.harmReported = body.harmReported === "true" ? true : body.harmReported === "false" ? false : null;
        }
        photoFiles = form.getAll("photos").filter((v): v is File => typeof v !== "string" && v.size > 0);
        const MAX_PHOTOS = 6;
        const MAX_PHOTO_SIZE = 20 * 1024 * 1024;
        if (photoFiles.length > MAX_PHOTOS) {
          return json({ error: `Too many photos — up to ${MAX_PHOTOS} are allowed` }, 400);
        }
        for (const f of photoFiles) {
          if (f.size > MAX_PHOTO_SIZE) {
            return json({ error: `"${f.name}" is too large (20MB max per photo)` }, 400);
          }
        }
      } else {
        body = await req.json();
      }
      if (!body.occurredAt || !body.description) {
        return json({ error: "Date of incident and description are required" }, 400);
      }
      if (!String(body.notifiedBy || "").trim() || !String(body.vehicleReg || "").trim() || !String(body.callSign || "").trim()) {
        return json({ error: "Name of person reporting, vehicle registration and call sign are required" }, 400);
      }
      const category = INCIDENT_CATEGORIES.includes(body.category) ? body.category : null;
      const categoryOther = cleanCategoryOther(category, body.categoryOther);
      if (category === "OTHER" && !categoryOther) return json({ error: "You chose Other: please type the type of incident." }, 400);
      const ref = await nextIncidentRef();
      // The public QR form has no severity picker — this endpoint has no
      // login, so a reporter-chosen severity can't be trusted. Severity is
      // set properly once an admin reviews the report (see IncidentDetailModal.jsx).
      const severity = "LOW";
      // Anonymous reporting is only offered for near-miss reports (see
      // PublicReport.jsx) — encourages reporting without fear of it being
      // tied to an individual. When set, we never store the reporter's
      // email even if one was somehow submitted.
      const isAnonymous = category === "NEAR_MISS" && body.anonymous === true;
      const reporterEmail = isAnonymous ? null : body.reporterEmail || null;
      const harmReported = body.harmReported === true ? true : body.harmReported === false ? false : null;
      const [row] = await sql`
        INSERT INTO incidents (
          ref, reported_by, occurred_at, location, severity, category, category_other, description, status,
          cad_ref, call_sign, crew_names, notified_by, vehicle_reg, reporter_email,
          on_call_manager_informed, on_call_manager_name, on_call_manager_called_at, is_anonymous, harm_reported
        )
        VALUES (
          ${ref}, NULL, ${body.occurredAt}, ${body.location || null}, ${severity}, ${category}, ${categoryOther}, ${body.description}, 'OPEN',
          ${body.cadRef || null}, ${body.callSign || null}, ${body.crewNames || null}, ${body.notifiedBy || null},
          ${body.vehicleReg || null}, ${reporterEmail},
          ${body.onCallManagerInformed === true}, ${body.onCallManagerName || null}, ${body.onCallManagerCalledAt || null}, ${isAnonymous},
          ${harmReported}
        )
        RETURNING id
      `;
      await logIncidentAudit(
        row.id,
        null,
        "CREATED",
        isAnonymous
          ? `Incident ${ref} submitted anonymously via public QR report form`
          : `Incident ${ref} submitted via public QR report form${reporterEmail ? ` by ${reporterEmail}` : ""}`
      );
      for (const file of photoFiles) {
        const key = `incidents/${row.id}/${Date.now()}-${sanitizeFileName(file.name)}`;
        const buf = await file.arrayBuffer();
        await s3.file(key).write(buf, { type: file.type || "application/octet-stream" });
        await sql`
          INSERT INTO incident_attachments (incident_id, kind, file_key, file_name, content_type, file_size, uploaded_by)
          VALUES (${row.id}, 'PHOTO', ${key}, ${file.name}, ${file.type || null}, ${file.size}, NULL)
        `;
      }
      if (photoFiles.length) {
        await logIncidentAudit(
          row.id,
          null,
          "ATTACHMENT_ADDED",
          `${photoFiles.length} photo${photoFiles.length === 1 ? "" : "s"} attached via public QR report form`
        );
      }
      if (reporterEmail) {
        // Don't block the response on the email provider; log any failure.
        sendIncidentAckEmail(reporterEmail, ref, body.occurredAt);
      }
      // Alert managers straight away about serious QR reports (severity
      // stays LOW until a manager reviews it, so it can't trigger the usual
      // high-severity alert).
      const urgentReasons: string[] = [];
      if (harmReported) urgentReasons.push("reporter said someone was hurt or it is a safeguarding concern");
      if (category === "SAFEGUARDING") urgentReasons.push("category is Safeguarding");
      if (category === "VIOLENCE") urgentReasons.push("category is Violence");
      if (urgentReasons.length) {
        await logIncidentAudit(row.id, null, "URGENT_FLAG", `Flagged for urgent review: ${urgentReasons.join("; ")}`);
        notifyUrgentPublicReport(ref, incidentCategoryLabel({ category, category_other: categoryOther }) || null, body.location || null, urgentReasons).catch((err) =>
          console.log(`Urgent report notify failed for ${ref}: ${err}`)
        );
      } else {
        notifyNewIncident({ ref, category: incidentCategoryLabel({ category, category_other: categoryOther }) || null, location: body.location || null, occurredAt: body.occurredAt, via: "QR form (crew)", origin: publicOrigin(req) })
          .catch((err) => console.log(`New incident notify failed for ${ref}: ${err}`));
      }
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      const [full] = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${row.id}
      `;
      return json(serializeIncident(full, daysToRespond, hoursToAllocate), 201);
    }

    if (path === "/api/incidents" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const body = await req.json();
      const category = INCIDENT_CATEGORIES.includes(body.category) ? body.category : null;
      const categoryOther = cleanCategoryOther(category, body.categoryOther);
      if (category === "OTHER" && !categoryOther) return json({ error: "You chose Other: please type the category." }, 400);
      const ref = await nextIncidentRef();
      const [row] = await sql`
        INSERT INTO incidents (
          ref, reported_by, occurred_at, location, severity, category, category_other, description, people_involved, status,
          cad_ref, call_sign, crew_names, notified_by, responsible_manager_id,
          on_call_manager_informed, on_call_manager_name, on_call_manager_called_at
        )
        VALUES (
          ${ref}, ${auth.sub}, ${body.occurredAt}, ${body.location || null}, ${body.severity || "LOW"}, ${category}, ${categoryOther}, ${body.description}, ${body.peopleInvolved || null}, 'OPEN',
          ${body.cadRef || null}, ${body.callSign || null}, ${body.crewNames || null}, ${body.notifiedBy || null}, ${body.responsibleManagerId || null},
          ${body.onCallManagerInformed === true}, ${body.onCallManagerName || null}, ${body.onCallManagerCalledAt || null}
        )
        RETURNING id
      `;
      await logIncidentAudit(row.id, auth, "CREATED", `Incident ${ref} reported by ${auth.name}`);
      if (body.responsibleManagerId) {
        const [mgr] = await sql`SELECT name FROM users WHERE id = ${body.responsibleManagerId}`;
        if (mgr) {
          await sql`UPDATE incidents SET investigator_name = ${mgr.name} WHERE id = ${row.id}`;
          await logIncidentAudit(row.id, auth, "INVESTIGATOR_SET", `Investigator set to ${mgr.name} when reported (by ${auth.name})`);
        }
      }
      if (body.severity === "HIGH" || body.severity === "CRITICAL") {
        // Fire-and-forget: never blocks the response.
        notifyHighSeverityIncident(ref, incidentCategoryLabel({ category, category_other: categoryOther }) || null, body.location || null, body.description || "").catch((err) =>
          console.log(`High-severity notify failed for ${ref}: ${err}`)
        );
      } else {
        notifyNewIncident({ ref, category: incidentCategoryLabel({ category, category_other: categoryOther }) || null, location: body.location || null, occurredAt: body.occurredAt, via: `In Dynamo by ${auth.name}`, origin: publicOrigin(req), exclude: auth.email })
          .catch((err) => console.log(`New incident notify failed for ${ref}: ${err}`));
      }
      const [full] = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${row.id}
      `;
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      return json(serializeIncident(full, daysToRespond, hoursToAllocate), 201);
    }

    const incidentIdMatch = path.match(/^\/api\/incidents\/(\d+)$/);
    const incidentOpenMatch = path.match(/^\/api\/incidents\/(\d+)\/open$/);
    if ((incidentIdMatch && method === "GET") || (incidentOpenMatch && method === "POST")) {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number((incidentIdMatch || incidentOpenMatch)![1]);
      const [row] = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${id}
      `;
      if (!row) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth) && row.reported_by !== auth.sub) return json({ error: "Forbidden" }, 403);
      if (incidentOpenMatch) {
        // Opening: a reason is required unless you're the assigned investigator.
        const body = await req.json().catch(() => ({}));
        const reason = cleanText(body.reason, 500);
        // The assigned investigator and the responsible manager don't need
        // to give a reason; everyone else does.
        const role = isAssignedInvestigator(row, auth)
          ? "assigned investigator"
          : row.responsible_manager_id && row.responsible_manager_id === auth.sub
            ? "investigator"
            : null;
        if (!role && (!reason || reason.length < 5)) {
          return json({ error: "Please give a reason for opening this incident (at least 5 characters).", reasonRequired: true }, 400);
        }
        await logIncidentAudit(
          id,
          auth,
          "VIEWED",
          `Incident opened by ${auth.name}${role ? ` (${role})` : ""}${reason ? ` — reason: ${reason}` : ""}`
        );
      } else if (!(await openedRecently(id, auth))) {
        // Refreshes are only for an incident you've opened (with a reason).
        return json({ error: "Open this incident from the incident list and give a reason for opening it.", reasonRequired: true }, 403);
      }
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      const attachments = await sql`
        SELECT ia.*, u.name AS uploaded_by_name FROM incident_attachments ia
        LEFT JOIN users u ON u.id = ia.uploaded_by
        WHERE ia.incident_id = ${id} ORDER BY ia.created_at DESC
      `;
      // Incidents merged into this one: their original reports are shown
      // with it (and the viewing is recorded on each of them too).
      const mergedRows = (await sql`
        SELECT i.id, i.ref, i.occurred_at, i.created_at, i.location, i.category, i.category_other, i.severity, i.description, i.people_involved,
               i.notified_by, i.call_sign, i.vehicle_reg, i.crew_names, i.cad_ref, i.is_anonymous, i.merged_at,
               mg.merged_by_name
        FROM incidents i
        LEFT JOIN LATERAL (SELECT merged_by_name FROM incident_merges WHERE source_id = i.id AND target_id = ${id} AND undone_at IS NULL ORDER BY id DESC LIMIT 1) mg ON TRUE
        WHERE i.merged_into_id = ${id} ORDER BY i.id
      `) as any[];
      if (incidentOpenMatch) {
        for (const m of mergedRows) await logIncidentAudit(m.id, auth, "VIEWED", `Viewed by ${auth.name} as part of merged incident ${row.ref}`);
      }
      return json({
        ...serializeIncident(row, daysToRespond, hoursToAllocate),
        ...incidentRights(row, auth),
        attachments: attachments.map(serializeIncidentAttachment),
        mergedIncidents: mergedRows.map((m) => ({
          id: m.id, ref: m.ref, occurredAt: m.occurred_at, createdAt: m.created_at, location: m.location, category: m.category, categoryOther: m.category_other, categoryLabel: incidentCategoryLabel(m),
          severity: m.severity, description: m.description, peopleInvolved: m.people_involved,
          notifiedBy: m.is_anonymous ? null : m.notified_by, callSign: m.call_sign, vehicleReg: m.vehicle_reg,
          crewNames: m.crew_names, cadRef: m.cad_ref, isAnonymous: !!m.is_anonymous, mergedAt: m.merged_at, mergedByName: m.merged_by_name,
        })),
      });
    }

    // ---- Allocating the investigating manager (21 Dec 2026) ----
    // POST /api/incidents/:id/allocate { responsibleManagerId }: any manager
    // while unallocated; the current investigating manager (hand over);
    // admins at any time. Only the allocated manager can then edit.
    const incidentAllocateMatch = path.match(/^\/api\/incidents\/(\d+)\/allocate$/);
    if (incidentAllocateMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(incidentAllocateMatch[1]);
      const [row] = await sql`SELECT i.*, m.name AS responsible_manager_name FROM incidents i LEFT JOIN users m ON m.id = i.responsible_manager_id WHERE i.id = ${id}`;
      if (!row) return json({ error: "Not found" }, 404);
      if (!incidentRights(row, auth).canAllocate) {
        return json({ error: row.status === "CLOSED" || row.merged_into_id ? await incidentEditRefusal(row, auth)
          : `${row.responsible_manager_name || "Another manager"} is the investigator. Only they or an admin can change that.` }, 403);
      }
      const body = await req.json().catch(() => ({}));
      const mgrId = Number(body.responsibleManagerId);
      if (!Number.isInteger(mgrId) || mgrId <= 0) return json({ error: "Choose the investigator." }, 400);
      const [mgr] = await sql`SELECT id, name FROM users WHERE id = ${mgrId} AND role IN ('ADMIN','MANAGER') AND removed_at IS NULL AND deactivated_at IS NULL AND anonymised_at IS NULL`;
      if (!mgr) return json({ error: "That person isn't an active manager or admin." }, 400);
      if (row.responsible_manager_id === mgr.id) return json({ ok: true });
      await sql`UPDATE incidents SET responsible_manager_id = ${mgr.id}, investigator_name = ${mgr.name} WHERE id = ${id}`;
      await logIncidentAudit(id, auth, "INVESTIGATOR_SET", row.responsible_manager_name
        ? `Investigator changed from ${row.responsible_manager_name} to ${mgr.name} (by ${auth.name})`
        : `Investigator set to ${mgr.name} (by ${auth.name})`);
      return json({ ok: true });
    }

    // ---- Merging a duplicate incident into the one kept (3 Dec 2026) ----
    // POST /api/incidents/:keepId/merge { sourceId }: managers with Safety &
    // Compliance. The duplicate's photos, statements, actions, safety alerts,
    // Datix documents, register links and policy links move to the kept
    // incident; the higher severity and any RIDDOR / CQC / harm flag carry
    // over; the duplicate is closed and points at the kept one. Everything
    // moved is recorded so an admin can undo it.
    const incidentMergeMatch = path.match(/^\/api\/incidents\/(\d+)\/merge$/);
    if (incidentMergeMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const targetId = Number(incidentMergeMatch[1]);
      const body = await req.json().catch(() => ({}));
      const sourceId = Number(body.sourceId);
      if (!Number.isInteger(sourceId) || sourceId <= 0) return json({ error: "Choose the incident to merge in." }, 400);
      if (sourceId === targetId) return json({ error: "An incident can't be merged into itself." }, 400);
      try {
        const result = await sql.begin(async (tx: any) => {
          const rows = await tx`SELECT * FROM incidents WHERE id IN (${targetId}, ${sourceId}) FOR UPDATE`;
          const target = rows.find((r: any) => r.id === targetId);
          const source = rows.find((r: any) => r.id === sourceId);
          if (!target || !source) throw Object.assign(new Error("Incident not found."), { status: 404 });
          if (target.merged_into_id) throw Object.assign(new Error(`This incident has already been merged into another one, so nothing can be merged into it.`), { status: 400 });
          if (target.status === "CLOSED") throw Object.assign(new Error("This incident is closed, so nothing can be merged into it. Merge it the other way round, or pick an open incident to keep."), { status: 400 });
          if (source.merged_into_id) throw Object.assign(new Error(`${source.ref} has already been merged into another incident.`), { status: 400 });
          const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM incidents WHERE merged_into_id = ${sourceId}`;
          if (n) throw Object.assign(new Error(`Other incidents have already been merged into ${source.ref}, so it can't be merged into another one. Merge this incident into ${source.ref} instead.`), { status: 400 });
          const ids = async (q: any) => ((await q) as any[]).map((r) => r.id);
          const moved: any = {
            attachments: await ids(tx`UPDATE incident_attachments SET incident_id = ${targetId} WHERE incident_id = ${sourceId} RETURNING id`),
            actions: await ids(tx`UPDATE corrective_actions SET incident_id = ${targetId} WHERE incident_id = ${sourceId} RETURNING id`),
            safetyAlerts: await ids(tx`UPDATE safety_alerts SET incident_id = ${targetId} WHERE incident_id = ${sourceId} RETURNING id`),
            datixDocuments: await ids(tx`UPDATE datix_documents SET incident_id = ${targetId} WHERE incident_id = ${sourceId} RETURNING id`),
            cdEntries: await ids(tx`UPDATE cd_entries SET incident_id = ${targetId} WHERE incident_id = ${sourceId} RETURNING id`),
            policyLinks: await ids(tx`UPDATE incident_policies SET incident_id = ${targetId} WHERE incident_id = ${sourceId}
              AND policy_id NOT IN (SELECT policy_id FROM incident_policies WHERE incident_id = ${targetId}) RETURNING id`),
          };
          const previous = {
            targetSeverity: target.severity, targetRiddor: !!target.riddor_reportable, targetCqc: !!target.cqc_notifiable,
            targetHarm: target.harm_reported, sourceStatus: source.status,
          };
          const rank = (v: string) => INCIDENT_SEVERITIES.indexOf(v);
          const severity = rank(source.severity) > rank(target.severity) ? source.severity : target.severity;
          const riddor = !!target.riddor_reportable || !!source.riddor_reportable;
          const cqc = !!target.cqc_notifiable || !!source.cqc_notifiable;
          const harm = target.harm_reported === true || source.harm_reported === true ? true : target.harm_reported;
          await tx`UPDATE incidents SET severity = ${severity}, riddor_reportable = ${riddor}, cqc_notifiable = ${cqc}, harm_reported = ${harm},
            riddor_type = COALESCE(riddor_type, ${source.riddor_type}), cqc_type = COALESCE(cqc_type, ${source.cqc_type}),
            cqc_flagged_at = CASE WHEN ${cqc} THEN COALESCE(cqc_flagged_at, ${source.cqc_flagged_at}, now()) ELSE cqc_flagged_at END
            WHERE id = ${targetId}`;
          await tx`UPDATE incidents SET status = 'CLOSED', merged_into_id = ${targetId}, merged_at = now() WHERE id = ${sourceId}`;
          await tx`INSERT INTO incident_merges (target_id, source_id, moved, previous, merged_by, merged_by_name)
            VALUES (${targetId}, ${sourceId}, ${moved}, ${previous}, ${auth.sub}, ${auth.name})`;
          const count = Object.values(moved).reduce((a: number, v: any) => a + v.length, 0);
          const carried = [severity !== target.severity ? `severity raised to ${severity}` : "", riddor && !target.riddor_reportable ? "RIDDOR flag" : "",
            cqc && !target.cqc_notifiable ? "CQC flag" : "", harm === true && target.harm_reported !== true ? "harm reported" : ""].filter(Boolean);
          await tx`INSERT INTO incident_audit_log (incident_id, action, actor_id, actor_name, details) VALUES
            (${targetId}, 'MERGED_IN', ${auth.sub}, ${auth.name}, ${`${source.ref} merged into this incident by ${auth.name}. ${count} linked item${count === 1 ? "" : "s"} moved across${carried.length ? `; carried over: ${carried.join(", ")}` : ""}.`}),
            (${sourceId}, 'MERGED', ${auth.sub}, ${auth.name}, ${`Merged into ${target.ref} by ${auth.name} and closed (was ${source.status}).`})`;
          return { targetRef: target.ref, sourceRef: source.ref, moved: count };
        });
        return json({ ok: true, ...result });
      } catch (err: any) {
        if (err?.status) return json({ error: err.message }, err.status);
        throw err;
      }
    }

    // POST /api/incidents/:sourceId/unmerge: admins only. Moves back what the
    // merge moved (items since re-linked elsewhere are left alone) and
    // reopens the incident with its old status.
    const incidentUnmergeMatch = path.match(/^\/api\/incidents\/(\d+)\/unmerge$/);
    if (incidentUnmergeMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isAdmin(auth)) return json({ error: "Only an admin can undo a merge." }, 403);
      const sourceId = Number(incidentUnmergeMatch[1]);
      try {
        const result = await sql.begin(async (tx: any) => {
          const [source] = await tx`SELECT * FROM incidents WHERE id = ${sourceId} FOR UPDATE`;
          if (!source) throw Object.assign(new Error("Incident not found."), { status: 404 });
          if (!source.merged_into_id) throw Object.assign(new Error("This incident hasn't been merged."), { status: 400 });
          const targetId = source.merged_into_id;
          const [target] = await tx`SELECT * FROM incidents WHERE id = ${targetId} FOR UPDATE`;
          const [mg] = await tx`SELECT * FROM incident_merges WHERE source_id = ${sourceId} AND target_id = ${targetId} AND undone_at IS NULL ORDER BY id DESC LIMIT 1`;
          const moved = mg?.moved || {};
          const prev = mg?.previous || {};
          const back = async (table: string, list: any) => {
            const ids = (Array.isArray(list) ? list : []).map(Number).filter(Number.isInteger);
            if (!ids.length) return 0;
            const r = await tx.unsafe(`UPDATE ${table} SET incident_id = $1 WHERE incident_id = $2 AND id = ANY($3::int[]) RETURNING id`, [sourceId, targetId, ids]);
            return r.length;
          };
          let count = 0;
          count += await back("incident_attachments", moved.attachments);
          count += await back("corrective_actions", moved.actions);
          count += await back("safety_alerts", moved.safetyAlerts);
          count += await back("datix_documents", moved.datixDocuments);
          count += await back("cd_entries", moved.cdEntries);
          count += await back("incident_policies", moved.policyLinks);
          const status = INCIDENT_STATUSES.includes(prev.sourceStatus) ? prev.sourceStatus : "OPEN";
          await tx`UPDATE incidents SET merged_into_id = NULL, merged_at = NULL, status = ${status} WHERE id = ${sourceId}`;
          if (mg) await tx`UPDATE incident_merges SET undone_at = now(), undone_by_name = ${auth.name} WHERE id = ${mg.id}`;
          await tx`INSERT INTO incident_audit_log (incident_id, action, actor_id, actor_name, details) VALUES
            (${sourceId}, 'UNMERGED', ${auth.sub}, ${auth.name}, ${`Merge into ${target?.ref || "incident"} undone by ${auth.name}; status back to ${status}. ${count} item${count === 1 ? "" : "s"} moved back.`}),
            (${targetId}, 'UNMERGED', ${auth.sub}, ${auth.name}, ${`${source.ref} separated from this incident by ${auth.name}. Severity and RIDDOR / CQC flags were left as they are: check them.`})`;
          return { sourceRef: source.ref, targetRef: target?.ref, movedBack: count, status };
        });
        return json({ ok: true, ...result });
      } catch (err: any) {
        if (err?.status) return json({ error: err.message }, err.status);
        throw err;
      }
    }

    if (incidentIdMatch && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(incidentIdMatch[1]);
      const body = await req.json();
      const [before] = await sql`
        SELECT i.*, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${id}
      `;
      if (!before) return json({ error: "Not found" }, 404);
      if (!incidentRights(before, auth).canEdit) {
        return json({ error: await incidentEditRefusal(before, auth), editLocked: true }, 403);
      }
      if (body.relatedIncidentId && Number(body.relatedIncidentId) === id) {
        return json({ error: "An incident cannot be related to itself" }, 400);
      }
      const severity = INCIDENT_SEVERITIES.includes(body.severity) ? body.severity : before.severity;

      // ---- Regulatory fields (duty of candour, RIDDOR, CQC) ----
      // Fields not sent by the client keep their current value, so older
      // clients can't wipe them.
      const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
      const pickDate = (k: string, current: any) => (has(k) ? cleanDate(body[k]) : toDateStr(current));
      const pickText = (k: string, current: any, max: number) => (has(k) ? cleanText(body[k], max) : current);
      const reg: any = {
        harm_level: has("harmLevel") ? (HARM_LEVELS.includes(body.harmLevel) ? body.harmLevel : null) : before.harm_level,
        doc_notifiable: has("docNotifiable") ? (["YES", "NO"].includes(body.docNotifiable) ? body.docNotifiable : null) : before.doc_notifiable,
        doc_verbal_at: pickDate("docVerbalAt", before.doc_verbal_at),
        doc_apology: has("docApology") ? body.docApology === true : !!before.doc_apology,
        doc_written_at: pickDate("docWrittenAt", before.doc_written_at),
        doc_findings_shared_at: pickDate("docFindingsSharedAt", before.doc_findings_shared_at),
        doc_notes: pickText("docNotes", before.doc_notes, 4000),
        riddor_reportable: has("riddorReportable") ? body.riddorReportable === true : !!before.riddor_reportable,
        riddor_type: has("riddorType") ? (RIDDOR_TYPES[body.riddorType] ? body.riddorType : null) : before.riddor_type,
        riddor_submitted_at: pickDate("riddorSubmittedAt", before.riddor_submitted_at),
        riddor_hse_ref: pickText("riddorHseRef", before.riddor_hse_ref, 80),
        cqc_notifiable: has("cqcNotifiable") ? body.cqcNotifiable === true : !!before.cqc_notifiable,
        cqc_type: has("cqcType") ? (CQC_TYPES[body.cqcType] ? body.cqcType : null) : before.cqc_type,
        cqc_submitted_at: pickDate("cqcSubmittedAt", before.cqc_submitted_at),
        cqc_ref: pickText("cqcRef", before.cqc_ref, 80),
      };
      const docDecisionChanged = (before.doc_notifiable || null) !== (reg.doc_notifiable || null);
      reg.doc_decided_by = docDecisionChanged ? (reg.doc_notifiable ? auth.name : null) : before.doc_decided_by;
      reg.doc_decided_at = docDecisionChanged ? (reg.doc_notifiable ? new Date().toISOString() : null) : before.doc_decided_at;
      reg.cqc_flagged_at = reg.cqc_notifiable ? before.cqc_flagged_at || new Date().toISOString() : null;
      // Clear the RIDDOR / CQC detail if the flag is removed.
      if (!reg.riddor_reportable) { reg.riddor_type = null; reg.riddor_submitted_at = null; reg.riddor_hse_ref = null; }
      if (!reg.cqc_notifiable) { reg.cqc_type = null; reg.cqc_submitted_at = null; reg.cqc_ref = null; }
      if (reg.doc_notifiable !== "YES") {
        reg.doc_verbal_at = null; reg.doc_apology = false; reg.doc_written_at = null; reg.doc_findings_shared_at = null;
      }

      // The investigator is one person, chosen from the staff list (Darren,
      // 21 Dec 2026). The sign-off "Investigator name" is filled in from it.
      let investigatorName: string | null = before.investigator_name || null;
      if (body.responsibleManagerId) {
        const [inv] = await sql`SELECT name FROM users WHERE id = ${Number(body.responsibleManagerId)} AND role IN ('ADMIN','MANAGER') AND removed_at IS NULL AND deactivated_at IS NULL`;
        if (!inv) return json({ error: "Choose an active manager or admin as the investigator." }, 400);
        investigatorName = inv.name;
      } else {
        return json({ error: "An incident must keep an investigator. Choose who takes it over instead of leaving it blank." }, 400);
      }

      // Closing an incident: every regulatory step must be recorded first.
      const newStatus = INCIDENT_STATUSES.includes(body.status) ? body.status : before.status;
      if (newStatus === "CLOSED") {
        const { closureBlockers } = computeCompliance({
          ...before,
          ...reg,
          signature_name: body.signatureName,
          investigator_name: investigatorName,
          designation: body.designation,
          sign_off_date: body.signOffDate,
        });
        if (closureBlockers.length) {
          return json({
            error: `This incident can't be closed yet:\n• ${closureBlockers.join("\n• ")}`,
            closureBlockers,
          }, 400);
        }
      }

      await sql`
        UPDATE incidents SET
          status = ${newStatus},
          severity = ${severity},
          likelihood = ${body.likelihood || null},
          impact = ${body.impact || null},
          admin_notes = ${body.adminNotes || null},
          cad_ref = ${body.cadRef || null},
          call_sign = ${body.callSign || null},
          crew_names = ${body.crewNames || null},
          notified_by = ${body.notifiedBy || null},
          date_sent_to_manager = ${body.dateSentToManager || null},
          info_request_by = ${body.infoRequestBy || null},
          completed_response_date = ${body.completedResponseDate || null},
          outcome = ${body.outcome || null},
          recommendations = ${body.recommendations || null},
          lessons_learnt = ${body.lessonsLearnt || null},
          signature_name = ${body.signatureName || null},
          investigator_name = ${investigatorName},
          designation = ${body.designation || null},
          sign_off_date = ${body.signOffDate || null},
          responsible_manager_id = ${body.responsibleManagerId || null},
          on_call_manager_informed = ${body.onCallManagerInformed === true},
          on_call_manager_name = ${body.onCallManagerName || null},
          on_call_manager_called_at = ${body.onCallManagerCalledAt || null},
          riddor_reportable = ${reg.riddor_reportable},
          cqc_notifiable = ${reg.cqc_notifiable},
          related_incident_id = ${body.relatedIncidentId || null},
          harm_level = ${reg.harm_level},
          doc_notifiable = ${reg.doc_notifiable},
          doc_decided_by = ${reg.doc_decided_by},
          doc_decided_at = ${reg.doc_decided_at instanceof Date ? reg.doc_decided_at.toISOString() : reg.doc_decided_at},
          doc_verbal_at = ${reg.doc_verbal_at},
          doc_apology = ${reg.doc_apology},
          doc_written_at = ${reg.doc_written_at},
          doc_findings_shared_at = ${reg.doc_findings_shared_at},
          doc_notes = ${reg.doc_notes},
          riddor_type = ${reg.riddor_type},
          riddor_submitted_at = ${reg.riddor_submitted_at},
          riddor_hse_ref = ${reg.riddor_hse_ref},
          cqc_type = ${reg.cqc_type},
          cqc_flagged_at = ${reg.cqc_flagged_at instanceof Date ? reg.cqc_flagged_at.toISOString() : reg.cqc_flagged_at},
          cqc_submitted_at = ${reg.cqc_submitted_at},
          cqc_ref = ${reg.cqc_ref}
        WHERE id = ${id}
      `;
      const [full] = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${id}
      `;
      if (!full) return json({ error: "Not found" }, 404);
      if (before.status !== full.status) {
        await logIncidentAudit(id, auth, "STATUS_CHANGED", `${before.status} → ${full.status} (by ${auth.name})`);
      }
      if (before.severity !== full.severity) {
        await logIncidentAudit(id, auth, "SEVERITY_CHANGED", `${before.severity} → ${full.severity} (by ${auth.name})`);
        // Raised to HIGH/CRITICAL after review (e.g. a QR report, which always
        // starts as LOW): alert managers the same way as a new high-severity report.
        const high = (v: string) => v === "HIGH" || v === "CRITICAL";
        if (high(full.severity) && !high(before.severity)) {
          notifyHighSeverityIncident(full.ref, incidentCategoryLabel(full) || null, full.location || null, "").catch((err) =>
            console.log(`High-severity notify failed for ${full.ref}: ${err}`)
          );
        }
      }
      // Regulatory audit entries: one per change so the trail shows exactly
      // when each candour / RIDDOR / CQC step was recorded and by whom.
      const fmtD = (v: any) => (v ? fmtDocDate(v) : "cleared");
      const regAudit: [string, boolean, string][] = [
        ["HARM_LEVEL_SET", (before.harm_level || null) !== (full.harm_level || null),
          `Harm level: ${HARM_LABELS[before.harm_level] || "not set"} → ${HARM_LABELS[full.harm_level] || "not set"}`],
        ["CANDOUR_DECISION", docDecisionChanged,
          full.doc_notifiable === "YES" ? "Recorded as a notifiable safety incident (duty of candour applies)"
            : full.doc_notifiable === "NO" ? "Recorded as not a notifiable safety incident" : "Duty of candour decision cleared"],
        ["CANDOUR_STEP", toDateStr(before.doc_verbal_at) !== toDateStr(full.doc_verbal_at), `Person told in person: ${fmtD(full.doc_verbal_at)}`],
        ["CANDOUR_STEP", !!before.doc_apology !== !!full.doc_apology, full.doc_apology ? "Apology recorded as given" : "Apology record cleared"],
        ["CANDOUR_STEP", toDateStr(before.doc_written_at) !== toDateStr(full.doc_written_at), `Written follow-up sent: ${fmtD(full.doc_written_at)}`],
        ["CANDOUR_STEP", toDateStr(before.doc_findings_shared_at) !== toDateStr(full.doc_findings_shared_at), `Findings shared: ${fmtD(full.doc_findings_shared_at)}`],
        ["RIDDOR_FLAG", !!before.riddor_reportable !== !!full.riddor_reportable,
          full.riddor_reportable ? "Marked RIDDOR reportable" : "RIDDOR reportable flag removed"],
        ["RIDDOR_FLAG", (before.riddor_type || null) !== (full.riddor_type || null) && !!full.riddor_type,
          `RIDDOR type: ${RIDDOR_TYPES[full.riddor_type]?.label || full.riddor_type}`],
        ["RIDDOR_SUBMITTED", toDateStr(before.riddor_submitted_at) !== toDateStr(full.riddor_submitted_at) || (before.riddor_hse_ref || null) !== (full.riddor_hse_ref || null),
          `RIDDOR submitted: ${fmtD(full.riddor_submitted_at)}${full.riddor_hse_ref ? `, HSE ref ${full.riddor_hse_ref}` : ""}`],
        ["CQC_FLAG", !!before.cqc_notifiable !== !!full.cqc_notifiable,
          full.cqc_notifiable ? "Marked CQC notifiable" : "CQC notifiable flag removed"],
        ["CQC_FLAG", (before.cqc_type || null) !== (full.cqc_type || null) && !!full.cqc_type,
          `CQC notification type: ${CQC_TYPES[full.cqc_type] || full.cqc_type}`],
        ["CQC_SUBMITTED", toDateStr(before.cqc_submitted_at) !== toDateStr(full.cqc_submitted_at) || (before.cqc_ref || null) !== (full.cqc_ref || null),
          `CQC notification sent: ${fmtD(full.cqc_submitted_at)}${full.cqc_ref ? `, ref ${full.cqc_ref}` : ""}`],
      ];
      for (const [action, changed, details] of regAudit) {
        if (changed) await logIncidentAudit(id, auth, action, `${details} (by ${auth.name})`);
      }
      if ((before.responsible_manager_id || null) !== (full.responsible_manager_id || null)) {
        await logIncidentAudit(
          id,
          auth,
          "INVESTIGATOR_SET",
          full.responsible_manager_name
            ? `Investigator changed to ${full.responsible_manager_name} (by ${auth.name})`
            : `Investigator cleared (by ${auth.name})`
        );
      }
      const changedFields = await logIncidentFieldChanges(id, auth, before, full);
      await logIncidentAudit(id, auth, "UPDATED", changedFields.length
        ? `Investigation form saved by ${auth.name} (changed: ${changedFields.join(", ")})`
        : `Investigation form saved by ${auth.name} (no field changes)`);
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      return json({ ...serializeIncident(full, daysToRespond, hoursToAllocate), ...incidentRights(full, auth) });
    }

    if (path === "/api/incidents/export-summary" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const from = url.searchParams.get("from") || undefined;
      const to = url.searchParams.get("to") || undefined;
      const rows = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE (${from}::date IS NULL OR i.occurred_at >= ${from}::date)
          AND (${to}::date IS NULL OR i.occurred_at < (${to}::date + INTERVAL '1 day'))
        ORDER BY i.occurred_at DESC
      `;
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      const incidents = rows.map((r: any) => serializeIncident(r, daysToRespond, hoursToAllocate));
      const buf = await buildIncidentSummaryDocx(incidents, { from, to });
      const rangeText = from || to
        ? `${from ? fmtDocDate(from) : "the start"} to ${to ? fmtDocDate(to) : "now"}`
        : "all dates";
      await logBulkIncidentAudit(
        incidents.map((i: any) => i.id),
        auth,
        "SUMMARY_EXPORTED",
        `Included in the incident summary report (${rangeText}) exported by ${auth.name}`
      );
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "Content-Disposition": `attachment; filename="Incident-Summary-${new Date().toISOString().slice(0, 10)}.docx"`,
        },
      });
    }

    const incidentExportMatch = path.match(/^\/api\/incidents\/(\d+)\/export$/);
    if (incidentExportMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentExportMatch[1]);
      const [row] = await sql`
        SELECT i.*, u.name AS reporter_name, m.name AS responsible_manager_name, rel.ref AS related_incident_ref, (SELECT x.ref FROM incidents x WHERE x.id = i.merged_into_id) AS merged_into_ref, (SELECT array_agg(x.ref ORDER BY x.id) FROM incidents x WHERE x.merged_into_id = i.id) AS merged_refs FROM incidents i
        LEFT JOIN users u ON u.id = i.reported_by
        LEFT JOIN users m ON m.id = i.responsible_manager_id
        LEFT JOIN incidents rel ON rel.id = i.related_incident_id
        WHERE i.id = ${id}
      `;
      if (!row) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth) && row.reported_by !== auth.sub) return json({ error: "Forbidden" }, 403);
      const daysToRespond = await getDaysToRespond();
      const hoursToAllocate = await getHoursToAllocate();
      const incident = serializeIncident(row, daysToRespond, hoursToAllocate);
      const auditRows = await sql`
        SELECT * FROM incident_audit_log WHERE incident_id = ${id} ORDER BY created_at ASC
      `;
      incident.auditTrail = auditRows.map(serializeIncidentAuditEntry);

      // Put every image attached to the incident (photos, and images uploaded
      // as statements) into the PDF. Each is converted to an upright JPEG
      // (any common format, phone rotation applied, max 1600px) so it embeds
      // reliably; anything that can't be read is listed as "available in
      // Dynamo" instead.
      const attachmentRows = await sql`
        SELECT * FROM incident_attachments WHERE incident_id = ${id} ORDER BY created_at ASC
      `;
      const photos: EmbeddablePhoto[] = [];
      let skippedPhotoCount = 0;
      const skipReasons: string[] = [];
      for (const a of attachmentRows as any[]) {
        const looksLikeImage = a.kind === "PHOTO" || String(a.content_type || "").startsWith("image/")
          || /\.(jpe?g|png|gif|bmp|webp|tiff?|heic|heif|avif)$/i.test(a.file_name || "");
        if (!looksLikeImage) continue; // documents (e.g. PDF statements) aren't images
        try {
          const bytes = new Uint8Array(await storageRead(a.file_key));
          const img = await toEmbeddableJpeg(bytes);
          if (img) {
            photos.push({ fileName: a.file_name, type: "jpg", bytes: img.bytes, width: img.width, height: img.height });
          } else {
            skippedPhotoCount++;
            skipReasons.push(`${a.file_name} (unsupported image format)`);
          }
        } catch (err) {
          skippedPhotoCount++;
          skipReasons.push(`${a.file_name} (could not load: ${err})`);
        }
      }
      console.log(
        `PDF export ${incident.ref}: ${photos.length} image(s) embedded` +
          (skipReasons.length ? `, ${skipReasons.length} not shown: ${skipReasons.join("; ")}` : "")
      );

      await logIncidentAudit(id, auth, "EXPORTED", `PDF exported by ${auth.name}`);
      const buf = await buildIncidentPdf(incident, photos, skippedPhotoCount);
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${String(incident.ref).replace(/[\\/]/g, "-").replace(/\s+/g, "")}.pdf"`,
        },
      });
    }

    const incidentAuditMatch = path.match(/^\/api\/incidents\/(\d+)\/audit$/);
    if (incidentAuditMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentAuditMatch[1]);
      const [row] = await sql`SELECT reported_by FROM incidents WHERE id = ${id}`;
      if (!row) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth) && row.reported_by !== auth.sub) return json({ error: "Forbidden" }, 403);
      const auditRows = await sql`
        SELECT * FROM incident_audit_log WHERE incident_id = ${id} ORDER BY created_at ASC
      `;
      return json(auditRows.map(serializeIncidentAuditEntry));
    }

    const incidentAttachmentsMatch = path.match(/^\/api\/incidents\/(\d+)\/attachments$/);
    if (incidentAttachmentsMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentAttachmentsMatch[1]);
      const [incident] = await sql`SELECT * FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      if (!incidentRights(incident, auth).canEdit) return json({ error: await incidentEditRefusal(incident, auth), editLocked: true }, 403);
      const form = await req.formData();
      const kind = form.get("kind") === "STATEMENT" ? "STATEMENT" : "PHOTO";
      const file = form.get("file");
      if (!file || typeof file === "string") return json({ error: "File is required" }, 400);
      if (file.size > 20 * 1024 * 1024) return json({ error: "File is too large (20MB max)" }, 400);
      const key = `incidents/${id}/${Date.now()}-${sanitizeFileName(file.name)}`;
      const buf = await file.arrayBuffer();
      await s3.file(key).write(buf, { type: file.type || "application/octet-stream" });
      const [row] = await sql`
        INSERT INTO incident_attachments (incident_id, kind, file_key, file_name, content_type, file_size, uploaded_by)
        VALUES (${id}, ${kind}, ${key}, ${file.name}, ${file.type || null}, ${file.size}, ${auth.sub})
        RETURNING id
      `;
      await logIncidentAudit(id, auth, "ATTACHMENT_ADDED", `${kind === "STATEMENT" ? "Statement" : "Photo"} "${file.name}" added by ${auth.name}`);
      const [full] = await sql`
        SELECT ia.*, u.name AS uploaded_by_name FROM incident_attachments ia
        LEFT JOIN users u ON u.id = ia.uploaded_by WHERE ia.id = ${row.id}
      `;
      return json(serializeIncidentAttachment(full), 201);
    }

    const incidentAttachmentDownloadMatch = path.match(/^\/api\/incidents\/(\d+)\/attachments\/(\d+)\/download$/);
    if (incidentAttachmentDownloadMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentAttachmentDownloadMatch[1]);
      const attachmentId = Number(incidentAttachmentDownloadMatch[2]);
      const [incident] = await sql`SELECT * FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth) && incident.reported_by !== auth.sub) return json({ error: "Forbidden" }, 403);
      const [attachment] = await sql`SELECT * FROM incident_attachments WHERE id = ${attachmentId} AND incident_id = ${id}`;
      if (!attachment) return json({ error: "Not found" }, 404);
      const downloadUrl = await storagePresign(attachment.file_key);
      await logIncidentAudit(id, auth, "ATTACHMENT_OPENED", `"${attachment.file_name}" opened by ${auth.name}`);
      return json({ url: downloadUrl, fileName: attachment.file_name });
    }

    const incidentAttachmentRenameMatch = path.match(/^\/api\/incidents\/(\d+)\/attachments\/(\d+)$/);
    if (incidentAttachmentRenameMatch && method === "PATCH") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentAttachmentRenameMatch[1]);
      const attachmentId = Number(incidentAttachmentRenameMatch[2]);
      const [incident] = await sql`SELECT * FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      if (!incidentRights(incident, auth).canEdit) return json({ error: await incidentEditRefusal(incident, auth), editLocked: true }, 403);
      const [attachment] = await sql`SELECT * FROM incident_attachments WHERE id = ${attachmentId} AND incident_id = ${id}`;
      if (!attachment) return json({ error: "Not found" }, 404);
      const body = await req.json().catch(() => ({}));
      const requestedName = String(body?.fileName || "").trim();
      if (!requestedName) return json({ error: "File name is required" }, 400);
      if (requestedName.length > 180) return json({ error: "File name is too long" }, 400);
      // Preserve the original extension if the new name doesn't supply one,
      // so the file still opens correctly after renaming.
      const originalExt = (attachment.file_name.match(/\.[^.]+$/) || [""])[0];
      const hasExt = /\.[^./\\]+$/.test(requestedName);
      const finalName = (hasExt ? requestedName : requestedName + originalExt).slice(0, 180);
      const [updated] = await sql`
        UPDATE incident_attachments SET file_name = ${finalName} WHERE id = ${attachmentId} AND incident_id = ${id}
        RETURNING id
      `;
      if (!updated) return json({ error: "Not found" }, 404);
      if (finalName !== attachment.file_name) {
        await logIncidentAudit(id, auth, "ATTACHMENT_RENAMED", `"${attachment.file_name}" renamed to "${finalName}" by ${auth.name}`);
      }
      const [full] = await sql`
        SELECT ia.*, u.name AS uploaded_by_name FROM incident_attachments ia
        LEFT JOIN users u ON u.id = ia.uploaded_by WHERE ia.id = ${attachmentId}
      `;
      return json(serializeIncidentAttachment(full));
    }

    // ---- Deleting a photo or statement (Darren, 21 Dec 2026) ----
    // DELETE /api/incidents/:id/attachments/:aid { reason }: the investigator
    // only, incident not closed. The file is removed from storage for good;
    // the audit trail keeps who, when, the file name and the reason.
    if (incidentAttachmentRenameMatch && method === "DELETE") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(incidentAttachmentRenameMatch[1]);
      const attachmentId = Number(incidentAttachmentRenameMatch[2]);
      const [incident] = await sql`SELECT * FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!incidentRights(incident, auth).canEdit) return json({ error: await incidentEditRefusal(incident, auth), editLocked: true }, 403);
      const [attachment] = await sql`SELECT * FROM incident_attachments WHERE id = ${attachmentId} AND incident_id = ${id}`;
      if (!attachment) return json({ error: "Not found" }, 404);
      const body = await req.json().catch(() => ({}));
      const reason = cleanText(body?.reason, 500);
      if (!reason || reason.length < 5) return json({ error: "Give a reason for deleting this file (at least 5 characters)." }, 400);
      await sql`DELETE FROM incident_attachments WHERE id = ${attachmentId} AND incident_id = ${id}`;
      if (attachment.file_key) await storageDelete(attachment.file_key).catch((e) => console.log(`Attachment file delete failed (${attachmentId}): ${e}`));
      const what = attachment.kind === "STATEMENT" ? "Statement" : "Photo";
      await logIncidentAudit(id, auth, "ATTACHMENT_DELETED", `${what} "${attachment.file_name}" deleted by ${auth.name}. Reason: ${reason}`);
      return json({ ok: true });
    }

    // ---- Corrective actions (CAPA) ----
    const incidentActionsMatch = path.match(/^\/api\/incidents\/(\d+)\/actions$/);
    if (incidentActionsMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(incidentActionsMatch[1]);
      const [incident] = await sql`SELECT reported_by FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!isMgrOrAdmin(auth) && incident.reported_by !== auth.sub) return json({ error: "Forbidden" }, 403);
      const rows = await sql`
        SELECT ca.*, i.ref AS incident_ref, o.name AS owner_name, c.name AS created_by_name
        FROM corrective_actions ca
        JOIN incidents i ON i.id = ca.incident_id
        LEFT JOIN users o ON o.id = ca.owner_id
        LEFT JOIN users c ON c.id = ca.created_by
        WHERE ca.incident_id = ${id} ORDER BY ca.created_at DESC
      `;
      return json(rows.map(serializeCorrectiveAction));
    }

    if (incidentActionsMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(incidentActionsMatch[1]);
      const [incident] = await sql`SELECT * FROM incidents WHERE id = ${id}`;
      if (!incident) return json({ error: "Not found" }, 404);
      if (!incidentRights(incident, auth).canEdit) return json({ error: await incidentEditRefusal(incident, auth), editLocked: true }, 403);
      const body = await req.json();
      if (!body.description) return json({ error: "Description is required" }, 400);
      const [row] = await sql`
        INSERT INTO corrective_actions (incident_id, description, owner_id, due_date, created_by)
        VALUES (${id}, ${body.description}, ${body.ownerId || null}, ${body.dueDate || null}, ${auth.sub})
        RETURNING id
      `;
      await logIncidentAudit(id, auth, "ACTION_ADDED", `Corrective action added by ${auth.name}: ${body.description}`);
      const [full] = await sql`
        SELECT ca.*, i.ref AS incident_ref, o.name AS owner_name, c.name AS created_by_name
        FROM corrective_actions ca
        JOIN incidents i ON i.id = ca.incident_id
        LEFT JOIN users o ON o.id = ca.owner_id
        LEFT JOIN users c ON c.id = ca.created_by
        WHERE ca.id = ${row.id}
      `;
      return json(serializeCorrectiveAction(full), 201);
    }

    if (path === "/api/actions" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const overdueOnly = url.searchParams.get("overdue") === "1";
      const rows = overdueOnly
        ? await sql`
            SELECT ca.*, i.ref AS incident_ref, o.name AS owner_name, c.name AS created_by_name
            FROM corrective_actions ca
            JOIN incidents i ON i.id = ca.incident_id
            LEFT JOIN users o ON o.id = ca.owner_id
            LEFT JOIN users c ON c.id = ca.created_by
            WHERE ca.status <> 'DONE' AND ca.due_date IS NOT NULL AND ca.due_date < CURRENT_DATE
            ORDER BY ca.due_date ASC
          `
        : await sql`
            SELECT ca.*, i.ref AS incident_ref, o.name AS owner_name, c.name AS created_by_name
            FROM corrective_actions ca
            JOIN incidents i ON i.id = ca.incident_id
            LEFT JOIN users o ON o.id = ca.owner_id
            LEFT JOIN users c ON c.id = ca.created_by
            WHERE ca.status <> 'DONE'
            ORDER BY ca.due_date ASC NULLS LAST, ca.created_at DESC
          `;
      return json(rows.map(serializeCorrectiveAction));
    }

    const actionIdMatch = path.match(/^\/api\/actions\/(\d+)$/);
    if (actionIdMatch && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(actionIdMatch[1]);
      const [before] = await sql`SELECT * FROM corrective_actions WHERE id = ${id}`;
      if (!before) return json({ error: "Not found" }, 404);
      const body = await req.json();
      const status = ["OPEN", "IN_PROGRESS", "DONE"].includes(body.status) ? body.status : before.status;
      // Dates/timestamps come back from postgres as JS Date objects; re-interpolating
      // a Date directly into a template produces its locale toString() (e.g.
      // "Mon Sep 28 2026 00:00:00 GMT+0000 (...)") rather than an ISO value, which
      // postgres then rejects as invalid input. Normalize before reusing.
      const toDateStr = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
      const toTimestamp = (d: any) => (d instanceof Date ? d.toISOString() : d);
      const existingDueDate = toDateStr(before.due_date);
      const existingCompletedAt = toTimestamp(before.completed_at);
      await sql`
        UPDATE corrective_actions SET
          description = ${body.description ?? before.description},
          owner_id = ${body.ownerId !== undefined ? body.ownerId || null : before.owner_id},
          due_date = ${body.dueDate !== undefined ? body.dueDate || null : existingDueDate},
          status = ${status},
          completed_at = ${status === "DONE" ? (existingCompletedAt || sql`now()`) : null}
        WHERE id = ${id}
      `;
      if (before.status !== status) {
        await logIncidentAudit(before.incident_id, auth, "ACTION_STATUS_CHANGED", `${before.status} → ${status} (by ${auth.name})`);
      }
      const [full] = await sql`
        SELECT ca.*, i.ref AS incident_ref, o.name AS owner_name, c.name AS created_by_name
        FROM corrective_actions ca
        JOIN incidents i ON i.id = ca.incident_id
        LEFT JOIN users o ON o.id = ca.owner_id
        LEFT JOIN users c ON c.id = ca.created_by
        WHERE ca.id = ${id}
      `;
      return json(serializeCorrectiveAction(full));
    }

    if (actionIdMatch && method === "DELETE") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(actionIdMatch[1]);
      await sql`DELETE FROM corrective_actions WHERE id = ${id}`;
      return new Response(null, { status: 204 });
    }

    // ---- Safety alerts / staff acknowledgement ----
    if (path === "/api/safety-alerts" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const rows = isMgrOrAdmin(auth)
        ? await sql`
            SELECT sa.*, i.ref AS incident_ref, c.name AS created_by_name,
              (SELECT COUNT(*) FROM safety_alert_acks WHERE alert_id = sa.id) AS ack_count,
              (SELECT COUNT(*) FROM users WHERE active = TRUE) AS staff_count,
              EXISTS(SELECT 1 FROM safety_alert_acks WHERE alert_id = sa.id AND user_id = ${auth.sub}) AS acknowledged
            FROM safety_alerts sa
            LEFT JOIN incidents i ON i.id = sa.incident_id
            LEFT JOIN users c ON c.id = sa.created_by
            WHERE sa.active = TRUE
            ORDER BY sa.created_at DESC
          `
        : await sql`
            SELECT sa.*, i.ref AS incident_ref, c.name AS created_by_name,
              EXISTS(SELECT 1 FROM safety_alert_acks WHERE alert_id = sa.id AND user_id = ${auth.sub}) AS acknowledged
            FROM safety_alerts sa
            LEFT JOIN incidents i ON i.id = sa.incident_id
            LEFT JOIN users c ON c.id = sa.created_by
            WHERE sa.active = TRUE
            ORDER BY sa.created_at DESC
          `;
      return json(rows.map(serializeSafetyAlert));
    }

    if (path === "/api/safety-alerts" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const body = await req.json();
      if (!body.title || !body.body) return json({ error: "Title and body are required" }, 400);
      const [row] = await sql`
        INSERT INTO safety_alerts (incident_id, title, body, created_by)
        VALUES (${body.incidentId || null}, ${body.title}, ${body.body}, ${auth.sub})
        RETURNING id
      `;
      if (body.incidentId) {
        await logIncidentAudit(body.incidentId, auth, "SAFETY_ALERT_CREATED", `Safety alert "${body.title}" raised by ${auth.name}`);
      }
      const [full] = await sql`
        SELECT sa.*, i.ref AS incident_ref, c.name AS created_by_name
        FROM safety_alerts sa
        LEFT JOIN incidents i ON i.id = sa.incident_id
        LEFT JOIN users c ON c.id = sa.created_by
        WHERE sa.id = ${row.id}
      `;
      return json(serializeSafetyAlert(full), 201);
    }

    const safetyAlertAckMatch = path.match(/^\/api\/safety-alerts\/(\d+)\/ack$/);
    if (safetyAlertAckMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const id = Number(safetyAlertAckMatch[1]);
      const [alert] = await sql`SELECT id FROM safety_alerts WHERE id = ${id}`;
      if (!alert) return json({ error: "Not found" }, 404);
      await sql`
        INSERT INTO safety_alert_acks (alert_id, user_id) VALUES (${id}, ${auth.sub})
        ON CONFLICT (alert_id, user_id) DO NOTHING
      `;
      return json({ acknowledged: true });
    }

    const safetyAlertAcksMatch = path.match(/^\/api\/safety-alerts\/(\d+)\/acks$/);
    if (safetyAlertAcksMatch && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(safetyAlertAcksMatch[1]);
      const rows = await sql`
        SELECT u.id, u.name, u.email, a.acknowledged_at
        FROM users u
        LEFT JOIN safety_alert_acks a ON a.user_id = u.id AND a.alert_id = ${id}
        WHERE u.active = TRUE
        ORDER BY (a.acknowledged_at IS NULL) ASC, u.name ASC
      `;
      return json(
        rows.map((r: any) => ({ id: r.id, name: r.name, email: r.email, acknowledgedAt: r.acknowledged_at }))
      );
    }

    const safetyAlertIdMatch = path.match(/^\/api\/safety-alerts\/(\d+)$/);
    if (safetyAlertIdMatch && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const id = Number(safetyAlertIdMatch[1]);
      const body = await req.json();
      const [row] = await sql`
        UPDATE safety_alerts SET active = ${body.active !== undefined ? body.active : true} WHERE id = ${id} RETURNING id
      `;
      if (!row) return json({ error: "Not found" }, 404);
      return json({ id: row.id, active: body.active !== undefined ? body.active : true });
    }

    // ---- Scheduled sweep (escalations, regulatory deadlines, retention) ----
    // Runs every 15 minutes inside the app; this endpoint lets an external
    // scheduler (e.g. a Railway cron) trigger it too, using DIGEST_SECRET.
    if (path === "/api/cron/sweep" && method === "POST") {
      const auth = await getAuth(req);
      const key = req.headers.get("x-digest-key");
      const allowed = isMgrOrAdmin(auth) || (DIGEST_SECRET && key === DIGEST_SECRET);
      if (!allowed) return json({ error: "Unauthorized" }, 401);
      return json(await runScheduledSweep());
    }

    // ---- Weekly digest ----
    if (path === "/api/digest/run" && method === "POST") {
      const auth = await getAuth(req);
      const digestKey = req.headers.get("x-digest-key");
      const allowed = isMgrOrAdmin(auth) || (DIGEST_SECRET && digestKey === DIGEST_SECRET);
      if (!allowed) return json({ error: "Unauthorized" }, 401);
      const result = await runDigest();
      return json(result);
    }

    if (path === "/api/settings" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      await loadCandourTarget();
      return json({ daysToRespond: await getDaysToRespond(), hoursToAllocate: await getHoursToAllocate(), candourTargetDays });
    }

    if (path === "/api/settings" && method === "PUT") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const body = await req.json();
      const days = Math.max(1, Math.min(5, Math.round(Number(body.daysToRespond) || 5)));
      const hours = Math.max(1, Math.min(72, Math.round(Number(body.hoursToAllocate) || 24)));
      const candour = body.candourTargetDays === undefined
        ? candourTargetDays
        : Math.max(1, Math.min(30, Math.round(Number(body.candourTargetDays) || 10)));
      await sql`
        INSERT INTO app_settings (id, days_to_respond, hours_to_allocate, candour_target_days) VALUES (1, ${days}, ${hours}, ${candour})
        ON CONFLICT (id) DO UPDATE SET days_to_respond = ${days}, hours_to_allocate = ${hours}, candour_target_days = ${candour}, updated_at = now()
      `;
      candourTargetDays = candour;
      return json({ daysToRespond: days, hoursToAllocate: hours, candourTargetDays: candour });
    }

    if (path === "/api/case-notes" && method === "GET") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const notes = await sql`
        SELECT n.id, n.title, n.body, n.created_at, u.name AS author_name
        FROM case_notes n
        LEFT JOIN users u ON u.id = n.author_id
        ORDER BY n.created_at DESC
      `;
      const entryRows = await sql`
        SELECT e.id, e.case_note_id, e.body, e.created_at, u.name AS author_name
        FROM case_note_entries e
        LEFT JOIN users u ON u.id = e.author_id
        ORDER BY e.created_at ASC
      `;
      const entriesByNote: Record<number, any[]> = {};
      for (const e of entryRows as any[]) {
        (entriesByNote[e.case_note_id] ||= []).push({
          id: `e${e.id}`,
          body: e.body,
          authorName: e.author_name || "Unknown",
          createdAt: e.created_at,
        });
      }
      return json(
        notes.map((r: any) => ({
          id: r.id,
          title: r.title,
          body: r.body,
          createdAt: r.created_at,
          authorName: r.author_name || "Unknown",
          entries: [
            { id: `n${r.id}`, body: r.body, authorName: r.author_name || "Unknown", createdAt: r.created_at },
            ...(entriesByNote[r.id] || []),
          ],
        }))
      );
    }

    if (path === "/api/case-notes" && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const body = await req.json();
      if (!body.title || !body.body) {
        return json({ error: "Title and note body are required" }, 400);
      }
      const [row] = await sql`
        INSERT INTO case_notes (title, body, author_id)
        VALUES (${body.title}, ${body.body}, ${auth.sub})
        RETURNING id, title, body, created_at
      `;
      return json(
        { id: row.id, title: row.title, body: row.body, createdAt: row.created_at, authorName: auth.name },
        201
      );
    }

    const caseNoteEntryMatch = path.match(/^\/api\/case-notes\/(\d+)\/entries$/);
    if (caseNoteEntryMatch && method === "POST") {
      const auth = await getAuth(req);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      if (!isMgrOrAdmin(auth)) return json({ error: "Forbidden" }, 403);
      const noteId = Number(caseNoteEntryMatch[1]);
      const body = await req.json();
      if (!body.body) {
        return json({ error: "Note text is required" }, 400);
      }
      const [note] = await sql`SELECT id FROM case_notes WHERE id = ${noteId}`;
      if (!note) return json({ error: "Case note not found" }, 404);
      const [row] = await sql`
        INSERT INTO case_note_entries (case_note_id, body, author_id)
        VALUES (${noteId}, ${body.body}, ${auth.sub})
        RETURNING id, body, created_at
      `;
      return json(
        { id: `e${row.id}`, body: row.body, authorName: auth.name, createdAt: row.created_at },
        201
      );
    }

    if (path.startsWith("/api/")) return json({ error: "Not found" }, 404);

    if (method === "GET") {
      return new Response(injectPrivacyLink(INDEX_HTML_RAW), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    return json({ error: "Not found" }, 404);
  }
}

