/**
 * Apply supabase/migrations/*.sql through a direct Postgres connection.
 *
 * Why this exists: PostgREST (service_role key) cannot execute DDL, and the
 * Supabase CLI needs either `supabase login` or a database connection string.
 * This script only needs a connection string (or the database password) in
 * .env, so migrations can be applied without installing/linking the CLI.
 *
 *   node scripts/db-migrate.mjs --list       # show migrations + applied state
 *   node scripts/db-migrate.mjs --dry-run    # print what would run
 *   node scripts/db-migrate.mjs              # apply pending migrations
 *   node scripts/db-migrate.mjs --file 009_arari.sql
 *
 * Connection settings, first match wins (never printed):
 *   SUPABASE_DB_URL            full postgresql:// connection string
 *   DATABASE_URL / POSTGRES_URL
 *   SUPABASE_DB_PASSWORD       database password (host derived from project ref)
 *
 * Applied versions are recorded in supabase_migrations.schema_migrations, the
 * same table the Supabase CLI uses, so `supabase db push` stays consistent.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvFile } from "./db-admin.mjs";

loadEnvFile(".");

const MIGRATIONS_DIR = resolve("supabase/migrations");
const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const flagValue = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : null;
};

const PROJECT_REF_FALLBACK = "skmicrenvtejngqbyoqs";

function projectRef() {
  const raw = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.co/i.exec(raw.trim());
  return m ? m[1] : PROJECT_REF_FALLBACK;
}

function connectionString() {
  for (const key of ["SUPABASE_DB_URL", "DATABASE_URL", "POSTGRES_URL"]) {
    const v = process.env[key];
    if (v && v.trim()) return { url: v.trim(), source: key };
  }
  const pw = process.env.SUPABASE_DB_PASSWORD;
  if (pw && pw.trim()) {
    return {
      url: `postgresql://postgres:${encodeURIComponent(pw.trim())}@db.${projectRef()}.supabase.co:5432/postgres`,
      source: "SUPABASE_DB_PASSWORD",
    };
  }
  return null;
}

function listMigrations() {
  if (!existsSync(MIGRATIONS_DIR)) throw new Error(`migrations dir not found: ${MIGRATIONS_DIR}`);
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((file) => {
      const version = file.split("_")[0];
      return { file, version, path: resolve(MIGRATIONS_DIR, file) };
    });
}

async function main() {
  const migrations = listMigrations();
  const only = flagValue("--file");
  const selected = only ? migrations.filter((m) => m.file === only || m.version === only.split("_")[0]) : migrations;
  if (only && selected.length === 0) throw new Error(`no migration matched --file ${only}`);

  const conn = connectionString();
  if (!conn) {
    console.error("缺少数据库连接信息：请在 .env 里加一行 SUPABASE_DB_URL=postgresql://...");
    console.error("（Supabase Dashboard → Project Settings → Database → Connection string，使用 Session/Transaction pooler 均可）");
    console.error("也可以只填 SUPABASE_DB_PASSWORD=<数据库密码>，脚本会按 db.<ref>.supabase.co:5432 直连。");
    console.error("");
    console.error("当前迁移文件：");
    for (const m of migrations) console.error(`  - ${m.file}`);
    process.exitCode = 2;
    return;
  }

  const { default: pg } = await import("pg");
  const client = new pg.Client({
    connectionString: conn.url,
    ssl: { rejectUnauthorized: false },
    application_name: "macroeco-db-migrate",
    statement_timeout: 300000,
  });

  await client.connect();
  const who = await client.query("select current_database() as db, current_user as usr, version() as v");
  console.log(`connected: db=${who.rows[0].db} user=${who.rows[0].usr}`);
  console.log(`credentials from: ${conn.source}`);

  await client.query("create schema if not exists supabase_migrations");
  await client.query(`create table if not exists supabase_migrations.schema_migrations (
    version text primary key,
    name text,
    statements text[],
    created_at timestamptz not null default now()
  )`);

  const applied = new Set(
    (await client.query("select version from supabase_migrations.schema_migrations")).rows.map((r) => r.version),
  );

  if (hasFlag("--list")) {
    for (const m of migrations) console.log(`${applied.has(m.version) ? "applied " : "pending "} ${m.file}`);
    await client.end();
    return;
  }

  const pending = selected.filter((m) => !applied.has(m.version));
  if (pending.length === 0) {
    console.log("nothing to apply — all selected migrations are already recorded");
    await client.end();
    return;
  }

  for (const m of pending) {
    const sql = readFileSync(m.path, "utf8");
    if (hasFlag("--dry-run")) {
      console.log(`--- would apply ${m.file} (${sql.length} bytes) ---`);
      continue;
    }
    process.stdout.write(`applying ${m.file} ... `);
    try {
      await client.query("begin");
      await client.query(sql);
      await client.query(
        "insert into supabase_migrations.schema_migrations (version, name, statements) values ($1,$2,$3) on conflict (version) do nothing",
        [m.version, m.file, [sql]],
      );
      await client.query("commit");
      console.log("ok");
    } catch (err) {
      await client.query("rollback").catch(() => {});
      console.log("failed");
      throw err;
    }
  }

  await client.end();
  console.log("done");
}

main().catch((err) => {
  console.error(`\n${err.code ? `[${err.code}] ` : ""}${err.message}`);
  process.exitCode = 1;
});
