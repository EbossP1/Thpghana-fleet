// MySQL / MariaDB support for the fleet API.
// The routes in server.js are written in Postgres SQL; translate() rewrites the few
// Postgres-only bits so the same queries run on MySQL and return the same JSON.
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const TABLES = [
  'audit_log', 'departments', 'driver_categories', 'drivers', 'fuel_cards', 'fuel_transactions',
  'fuel_types', 'insurance_records', 'maintenance_records', 'maintenance_types', 'projects',
  'reminder_settings', 'reminders', 'roadworthy_records', 'service_types', 'trips', 'users',
  'vehicle_groups', 'vehicle_types', 'vehicles', 'vendors',
];

// Settings come from MYSQL_* (or Hostinger-style DB_*) variables, or a mysql:// URL.
function mysqlConfigFromEnv(env) {
  const url = env.MYSQL_URL || (/^mysql:/i.test(env.DATABASE_URL || '') ? env.DATABASE_URL : null);
  if (url) {
    const u = new URL(url);
    return {
      host: u.hostname, port: parseInt(u.port || '3306', 10),
      user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    };
  }
  const database = env.MYSQL_DATABASE || env.DB_DATABASE || env.DB_NAME;
  if (!database) return null;
  return {
    host: env.MYSQL_HOST || env.DB_HOST || 'localhost',
    port: parseInt(env.MYSQL_PORT || env.DB_PORT || '3306', 10),
    user: env.MYSQL_USER || env.DB_USERNAME || env.DB_USER,
    password: env.MYSQL_PASSWORD || env.DB_PASSWORD || '',
    database,
  };
}

// ── Value formatting (match what psycopg/FastAPI produced) ───────────────────
function pyDatetime(s, sep) {
  // MySQL DATETIME(6) text 'YYYY-MM-DD HH:MM:SS.ffffff' -> Python isoformat()/str()
  if (s === null) return null;
  let [d, t] = s.split(' ');
  if (t && t.includes('.')) {
    const [hms, frac] = t.split('.');
    t = /^0+$/.test(frac) ? hms : hms + '.' + frac.padEnd(6, '0');
  }
  return t === undefined ? d : d + sep + t;
}

function makeTypeCast(raw) {
  return (field, next) => {
    switch (field.type) {
      case 'TINY':
        if (field.length === 1) { const v = field.string(); return v === null ? null : v === '1'; }
        return next();
      case 'DATETIME': case 'TIMESTAMP':
        return pyDatetime(field.string(), raw ? ' ' : 'T');
      case 'DATE':
        return field.string();
      case 'TIME':
        return field.string();
      case 'NEWDECIMAL': case 'DECIMAL': {
        const v = field.string();
        if (v === null) return null;
        return raw ? v : parseFloat(v);
      }
      case 'LONGLONG': { const v = field.string(); return v === null ? null : Number(v); }
      case 'JSON': { const v = field.string(); return v === null ? null : JSON.parse(v); }
      default: return next();
    }
  };
}

// ── Postgres SQL -> MySQL SQL ────────────────────────────────────────────────
// Split on commas that are not inside brackets
function splitTop(s) {
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out;
}
// Postgres sorts NULLs last going up and first going down; MySQL does the opposite.
function fixOrderBy(sql) {
  const re = /\bORDER BY\b/gi; let m; let out = ''; let last = 0;
  while ((m = re.exec(sql))) {
    const start = m.index + m[0].length;
    let depth = 0, end = sql.length;
    for (let i = start; i < sql.length; i++) {
      const ch = sql[i];
      if (ch === '(') depth++;
      else if (ch === ')') { if (depth === 0) { end = i; break; } depth--; }
      else if (depth === 0 && /^\s+LIMIT\b/i.test(sql.slice(i, i + 7)) ) { end = i; break; }
    }
    const items = splitTop(sql.slice(start, end)).map(it => {
      let t = it.trim(), nulls = null, desc = false;
      const n = t.match(/\s+NULLS\s+(FIRST|LAST)$/i);
      if (n) { nulls = n[1].toUpperCase(); t = t.slice(0, n.index).trim(); }
      const d = t.match(/\s+(ASC|DESC)$/i);
      if (d) { desc = d[1].toUpperCase() === 'DESC'; t = t.slice(0, d.index).trim(); }
      if (!n && /^\w+$/.test(t) && new RegExp('\\bAS\\s+' + t + '\\b', 'i').test(sql)) return it.trim(); // SELECT alias (sums are never NULL)
      if (!nulls) nulls = desc ? 'FIRST' : 'LAST';
      return `(${t}) IS NULL${nulls === 'FIRST' ? ' DESC' : ''}, ${t}${desc ? ' DESC' : ''}`;
    });
    out += sql.slice(last, start) + ' ' + items.join(', ') + (end < sql.length ? ' ' : '');
    last = end; re.lastIndex = end;
  }
  return out + sql.slice(last);
}

function translate(sql) {
  let s = sql;
  let returningId = false;
  s = s.replace(/\s+RETURNING\s+id\s*$/i, () => { returningId = true; return ''; });
  s = s.replace(/\s+ON CONFLICT DO NOTHING/gi, '');
  s = s.replace(/%s/g, '?');
  // Postgres here uses C collation (case-sensitive), so MySQL tables use utf8mb4_bin; ILIKE = compare lower-case
  s = s.replace(/([\w.]+)\s+ILIKE\s+\?/gi, 'LOWER($1) LIKE LOWER(?)');
  s = s.replace(/\bNOW\(\)/g, 'NOW(6)');
  s = s.replace(/INTERVAL\s+'(\d+)\s+months?'/gi, 'INTERVAL $1 MONTH');
  s = s.replace(/TO_CHAR\(DATE_TRUNC\('month',\s*([\w.]+)\),\s*'Mon YY'\)/gi, "DATE_FORMAT($1,'%b %y')");
  s = s.replace(/DATE_TRUNC\('month',\s*([\w.]+(?:\(\d*\))?)\)/gi, "DATE_FORMAT($1,'%Y-%m-01')");
  s = s.replace(/([\w.]+)::date\b/gi, 'DATE($1)');
  s = s.replace(/\(([\w.]+)\s*-\s*CURRENT_DATE\)/gi, 'DATEDIFF($1, CURRENT_DATE)');
  s = fixOrderBy(s);
  return { sql: s, returningId };
}

// Postgres jsonb stores object keys shortest-first, then by bytes. Keep that order on read.
function jsonbOrder(v) {
  if (Array.isArray(v)) return v.map(jsonbOrder);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => {
      const la = Buffer.byteLength(a), lb = Buffer.byteLength(b);
      return la !== lb ? la - lb : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    const o = {}; for (const k of keys) o[k] = jsonbOrder(v[k]); return o;
  }
  return v;
}

// Normalise ISO-style datetimes ('2026-12-03T10:00', '...Z') that Postgres accepted
function fixParam(p) {
  if (typeof p === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(p)) return p.replace('T', ' ');
  return p;
}

const SESSION_SQL = "SET SESSION sql_mode='PIPES_AS_CONCAT,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', time_zone='+00:00'";

function createMysqlDb(cfg) {
  const base = {
    ...cfg, charset: 'utf8mb4', waitForConnections: true,
    connectionLimit: parseInt(process.env.MYSQL_POOL_MAX || '5', 10),
    dateStrings: true, supportBigNumbers: true, bigNumberStrings: false, multipleStatements: false,
  };
  const pool = mysql.createPool({ ...base, typeCast: makeTypeCast(false) });
  const rawPool = mysql.createPool({ ...base, connectionLimit: 2, typeCast: makeTypeCast(true) });
  for (const p of [pool, rawPool]) p.pool.on('connection', c => c.query(SESSION_SQL));

  async function run(conn, sql, params = []) {
    const t = translate(sql);
    const [res] = await conn.query(t.sql, params.map(fixParam));
    if (t.returningId) return [{ id: res.insertId }];
    return Array.isArray(res) ? res : [];
  }
  const db = {
    dialect: 'mysql',
    pool,
    async query(sql, params) { return run(pool, sql, params); },
    async queryOne(sql, params) { return (await run(pool, sql, params))[0] || null; },
    async execute(sql, params) { return (await run(pool, sql, params))[0] || null; },
    async auditRow(sql, params) { return (await run(rawPool, sql, params))[0] || null; },
    async transaction(fn) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const result = await fn({ execute: (sql, params) => run(conn, sql, params) });
        await conn.commit();
        return result;
      } catch (e) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw e;
      } finally { conn.release(); }
    },
    async ping() { await pool.query('SELECT 1'); },
    jsonbOrder,
  };
  return db;
}

// ── Schema + one-time copy from Postgres ─────────────────────────────────────
async function ensureSchema(db) {
  const ddl = fs.readFileSync(path.join(__dirname, 'schema-mysql.sql'), 'utf8')
    .split(/;\s*\n/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
  for (const stmt of ddl) await db.pool.query(stmt);
}

async function tableCounts(q, quote) {
  const out = {};
  for (const t of TABLES) {
    const r = await q(`SELECT COUNT(*) AS c FROM ${quote(t)}`);
    out[t] = Number(r[0].c);
  }
  return out;
}

// Copies every row of every fleet table from Postgres into an EMPTY MySQL database.
// Refuses to run if MySQL already has users, so it can never overwrite live data.
async function migrateFromPostgres(db, pgPool, log = console.log) {
  await ensureSchema(db);
  const [[{ c }]] = await db.pool.query('SELECT COUNT(*) AS c FROM users');
  if (Number(c) > 0) { log('[MIGRATE] MySQL already has data; skipping copy.'); return { skipped: true }; }

  // Raw text from Postgres so nothing is rounded or shifted
  const RAW = { getTypeParser: () => v => v };
  const conn = await db.pool.getConnection();
  const report = {}, nextIds = {};
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS=0');
    await conn.beginTransaction();
    for (const t of TABLES) {
      const cols = (await pgPool.query(
        "SELECT column_name, data_type, is_generated FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position", [t])).rows;
      if (!cols.length) { report[t] = 'missing in Postgres'; continue; }
      const [myColsRows] = await conn.query(
        'SELECT column_name AS c, extra AS e FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t]);
      const myCols = new Map(myColsRows.map(r => [r.c, r.e]));
      const use = cols.filter(c => c.is_generated !== 'ALWAYS' && myCols.has(c.column_name) && !/GENERATED/i.test(myCols.get(c.column_name) || ''));
      const extra = cols.filter(c => !myCols.has(c.column_name)).map(c => c.column_name);
      if (extra.length) throw new Error(`Table ${t} has columns MySQL does not: ${extra.join(', ')}`);
      const names = use.map(c => c.column_name);
      const rows = (await pgPool.query({ text: `SELECT ${names.map(n => `"${n}"`).join(',')} FROM "${t}" ORDER BY id`, types: RAW })).rows;
      const conv = use.map(c => {
        if (c.data_type === 'boolean') return v => (v === null ? null : v === 't' ? 1 : 0);
        if (c.data_type.startsWith('timestamp')) return v => (v === null ? null : v.replace(/([+-]\d{2}(:\d{2})?)$/, ''));
        return v => v;
      });
      // Insert in batches of up to 200 rows / ~2 MB (photos are stored as text)
      const insertSql = `INSERT INTO \`${t}\` (${names.map(n => `\`${n}\``).join(',')}) VALUES ?`;
      let chunk = [], bytes = 0;
      for (const r of rows) {
        const vals = names.map((n, j) => conv[j](r[n]));
        chunk.push(vals); bytes += vals.reduce((a, v) => a + (v ? String(v).length : 4), 0);
        if (chunk.length >= 200 || bytes > 2e6) { await conn.query(insertSql, [chunk]); chunk = []; bytes = 0; }
      }
      if (chunk.length) await conn.query(insertSql, [chunk]);
      const maxId = (await pgPool.query(`SELECT COALESCE(MAX(id),0) AS m FROM "${t}"`)).rows[0].m;
      nextIds[t] = parseInt(maxId, 10) + 1;
      report[t] = rows.length;
    }
    await conn.commit();
    // ALTER TABLE ends a transaction in MySQL, so it runs only after all rows are safely in
    for (const t of Object.keys(nextIds)) await conn.query(`ALTER TABLE \`${t}\` AUTO_INCREMENT = ${nextIds[t]}`);
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    try { await conn.query('SET FOREIGN_KEY_CHECKS=1'); } catch (_) { /* ignore */ }
    conn.release();
  }
  log('[MIGRATE] copied rows: ' + JSON.stringify(report));
  return { copied: report };
}

async function compareCounts(db, pgPool) {
  const my = await tableCounts(async s => (await db.pool.query(s))[0], t => '`' + t + '`');
  const pg = await tableCounts(async s => (await pgPool.query(s)).rows, t => '"' + t + '"');
  const tables = TABLES.map(t => ({ table: t, supabase: pg[t], mysql: my[t], match: pg[t] === my[t] }));
  return { all_match: tables.every(r => r.match), tables };
}

module.exports = { mysqlConfigFromEnv, createMysqlDb, ensureSchema, migrateFromPostgres, compareCounts, translate, TABLES };
