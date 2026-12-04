// THP Ghana Fleet API — Node.js port of backend/main.py (FastAPI).
// Same routes, same SQL, same JSON output, same database (Supabase Postgres).
// Runs on Hostinger Node.js web apps: `npm start`, listens on $PORT.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Pool, types } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://fleetuser:fleetpass@localhost:5432/fleetdb';
const JWT_SECRET = process.env.JWT_SECRET || 'thp-ghana-fleet-secret';
const PORT = parseInt(process.env.PORT || '8000', 10);
const FRONTEND_INDEX = path.join(__dirname, '..', 'frontend', 'index.html');

// ── Make Postgres values serialise exactly like FastAPI/psycopg did ──────────
// numeric -> number (FastAPI turns Decimal into a JSON number)
types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));
// bigint (COUNT(*) etc.) -> number
types.setTypeParser(20, v => (v === null ? null : parseInt(v, 10)));
// date -> 'YYYY-MM-DD' (same as Python date.isoformat())
types.setTypeParser(1082, v => v);
// timestamp without tz -> 'YYYY-MM-DDTHH:MM:SS[.ffffff]' (Python datetime.isoformat())
types.setTypeParser(1114, v => (v === null ? null : v.replace(' ', 'T')));
// timestamptz -> 'YYYY-MM-DDTHH:MM:SS[.ffffff]+HH:MM'
types.setTypeParser(1184, v => {
  if (v === null) return null;
  let s = v.replace(' ', 'T');
  const m = s.match(/([+-]\d{2})(:?(\d{2}))?(:?(\d{2}))?$/);
  if (m) {
    const off = m[1] + ':' + (m[3] || '00') + (m[5] ? ':' + m[5] : '');
    s = s.slice(0, s.length - m[0].length) + off;
  }
  return s;
});

// ── Database ─────────────────────────────────────────────────────────────────
function buildPoolConfig(url) {
  let u;
  try { u = new URL(url); } catch (e) { return { connectionString: url }; }
  const sslmode = u.searchParams.get('sslmode');
  u.searchParams.delete('sslmode');
  const local = ['localhost', '127.0.0.1', '::1', ''].includes(u.hostname);
  let ssl = false;
  if (sslmode === 'disable') ssl = false;
  else if (sslmode || !local || process.env.PGSSL === 'require') ssl = { rejectUnauthorized: false };
  if (process.env.PGSSL === 'disable') ssl = false;
  return { connectionString: u.toString(), ssl, max: parseInt(process.env.PG_POOL_MAX || '5', 10), idleTimeoutMillis: 30000 };
}
const pool = new Pool(buildPoolConfig(DATABASE_URL));
pool.on('error', e => console.error('[PG POOL ERROR]', e.message));

// Convert psycopg-style %s placeholders to $1, $2, ...
function pg(sql) { let i = 0; return sql.replace(/%s/g, () => '$' + (++i)); }

// ── Optional MySQL (Hostinger) database ──────────────────────────────────────
// If MYSQL_* / DB_* variables are set, the app uses MySQL; otherwise Postgres as before.
const mysqlDb = require('./db-mysql');
const MYSQL_CFG = mysqlDb.mysqlConfigFromEnv(process.env);
const my = MYSQL_CFG ? mysqlDb.createMysqlDb(MYSQL_CFG) : null;
const DIALECT = my ? 'mysql' : 'postgres';
// On first start with MySQL: create the tables, and if MySQL is empty copy everything from Supabase.
let migrationError = null;
const dbReady = !my ? Promise.resolve() : (async () => {
  if (/^postgres/i.test(DATABASE_URL) && process.env.MIGRATE_FROM_POSTGRES !== 'off') {
    await mysqlDb.migrateFromPostgres(my, pool);
  } else {
    await mysqlDb.ensureSchema(my);
  }
})().catch(e => { migrationError = e.message; console.error('[MYSQL SETUP FAILED]', e.stack || e); throw e; });
console.log(`[DB] using ${DIALECT}`);

async function query(sql, params = []) { if (my) return my.query(sql, params); return (await pool.query(pg(sql), params)).rows; }
async function queryOne(sql, params = []) { if (my) return my.queryOne(sql, params); const r = await pool.query(pg(sql), params); return r.rows[0] || null; }
async function execute(sql, params = []) { if (my) return my.execute(sql, params); const r = await pool.query(pg(sql), params); return r.rows && r.rows[0] ? r.rows[0] : null; }

// All-or-nothing multi-step writes
async function transaction(fn) {
  if (my) return my.transaction(fn);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = { execute: async (sql, params = []) => (await client.query(pg(sql), params)).rows };
    const result = await fn(cur);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

let features = null; // set further down, once all routes exist

function normDateTo(d) {
  if (!d) return d;
  const s = String(d).trim();
  if (s.length === 10 && s.split('-').length - 1 === 2) return s + ' 23:59:59';
  return s;
}

// Python json.dumps(..., default=str)
function pyJson(obj) { return JSON.stringify(obj); }

// Read a row the way psycopg returned it, then serialise like json.dumps(default=str):
// numeric -> '1500.00' (str(Decimal)), timestamp -> '2026-12-03 09:04:00.452066' (str(datetime)).
const RAW_TYPES = {
  getTypeParser(oid) {
    switch (oid) {
      case 16: return v => v === 't';
      case 20: case 21: case 23: return v => parseInt(v, 10);
      case 700: case 701: return v => parseFloat(v);
      case 114: case 3802: return v => JSON.parse(v);
      case 1114: return v => v.replace(/\.(\d+)$/, (m, f) => '.' + f.padEnd(6, '0'));
      default: return v => v;
    }
  },
};
async function auditRow(sql, params) {
  if (my) return my.auditRow(sql, params);
  const r = await pool.query({ text: pg(sql), values: params, types: RAW_TYPES });
  return r.rows[0] || null;
}

async function auditLog(tableName, recordId, action, oldValues = null, newValues = null, userId = null) {
  try {
    await execute(
      'INSERT INTO audit_log (table_name, record_id, action, old_values, new_values, user_id, created_at) VALUES (%s,%s,%s,%s,%s,%s,NOW())',
      [tableName, recordId, action,
        oldValues ? pyJson(oldValues) : null,
        newValues ? pyJson(newValues) : null,
        userId]);
  } catch (e) {
    console.error(`[AUDIT FAIL] ${tableName}/${recordId}/${action}: ${e.message}`);
  }
}

// ── Errors (FastAPI shape: {"detail": ...}) ──────────────────────────────────
class HTTPError extends Error { constructor(status, detail) { super(String(detail)); this.status = status; this.detail = detail; } }

// ── Request body validation (mirrors the pydantic models) ────────────────────
// field spec: [type, required, default]; types: str,int,float,bool
const S = 'str', I = 'int', F = 'float', B = 'bool';
function opt(t, d = null) { return [t, false, d]; }
function req(t) { return [t, true, undefined]; }

function coerce(type, v, loc) {
  if (v === null) return null;
  const bad = msg => { throw new HTTPError(422, [{ type: 'validation_error', loc: ['body', loc], msg, input: v }]); };
  switch (type) {
    case S:
      if (typeof v === 'string') return v;
      return bad('Input should be a valid string');
    case I:
      if (typeof v === 'number' && Number.isInteger(v)) return v;
      if (typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === v) return v;
      if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
      if (typeof v === 'boolean') return v ? 1 : 0;
      return bad('Input should be a valid integer');
    case F:
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
      if (typeof v === 'boolean') return v ? 1 : 0;
      return bad('Input should be a valid number');
    case B:
      if (typeof v === 'boolean') return v;
      if (v === 0 || v === 1) return !!v;
      if (typeof v === 'string') {
        const s = v.toLowerCase();
        if (['true', '1', 'yes', 'on', 't', 'y'].includes(s)) return true;
        if (['false', '0', 'no', 'off', 'f', 'n'].includes(s)) return false;
      }
      return bad('Input should be a valid boolean');
  }
  return v;
}

function validate(schema, body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HTTPError(422, [{ type: 'model_attributes_type', loc: ['body'], msg: 'Input should be a valid dictionary or object to extract fields from', input: body }]);
  }
  const out = {};
  const errors = [];
  for (const [k, [t, required, def]] of Object.entries(schema)) {
    if (!(k in body) || body[k] === undefined) {
      if (required) errors.push({ type: 'missing', loc: ['body', k], msg: 'Field required', input: body });
      else out[k] = def;
      continue;
    }
    try { out[k] = coerce(t, body[k], k); } catch (e) { if (e instanceof HTTPError) errors.push(...e.detail); else throw e; }
  }
  if (errors.length) throw new HTTPError(422, errors);
  return out;
}

const Models = {
  Login: { username: req(S), password: req(S) },
  Vehicle: {
    unit_number: req(S), registration: opt(S), vin: opt(S), make: opt(S),
    model: opt(S), year: opt(I), color: opt(S),
    engine_number: opt(S), vehicle_type_id: opt(I),
    fuel_type_id: opt(I), department_id: opt(I), group_id: opt(I),
    tank_capacity: opt(F), current_odometer: opt(I, 0),
    purchase_date: opt(S), purchase_cost: opt(F), purchase_vendor_id: opt(I),
    insurance_policy: opt(S), insurance_vendor_id: opt(I),
    insurance_expiry: opt(S), insurance_cost: opt(F),
    roadworthy_number: opt(S), roadworthy_expiry: opt(S), roadworthy_cost: opt(F),
    notes: opt(S), photo_url: opt(S),
  },
  Driver: {
    employee_number: opt(S), first_name: req(S), last_name: req(S),
    job_title: opt(S), email: opt(S), phone: opt(S),
    department_id: opt(I), licence_number: opt(S),
    licence_expiry: opt(S), licence_state: opt(S),
    health_ref: opt(S), health_expiry: opt(S),
    hire_date: opt(S), hourly_wage: opt(F, 0), category_id: opt(I), service_type: opt(S), notes: opt(S), photo_url: opt(S),
  },
  FuelCard: {
    card_number: req(S), card_type: opt(S, 'GO CARD'),
    vehicle_id: opt(I), driver_id: opt(I),
    current_balance: opt(F, 0), notes: opt(S),
  },
  FuelTx: {
    transaction_date: req(S), transaction_type: opt(S, 'purchase'),
    vehicle_id: opt(I), driver_id: opt(I),
    fuel_card_id: opt(I), transfer_to_card_id: opt(I),
    fuel_type_id: opt(I), vendor_id: opt(I),
    project_id: opt(I), location: opt(S),
    trip_purpose: opt(S), odometer_start: opt(I), odometer_end: opt(I),
    litres: opt(F), cost_per_litre: opt(F), total_cost: opt(F),
    invoice_number: opt(S), reference: opt(S), is_full_tank: opt(B, true),
  },
  Trip: {
    vehicle_id: req(I), driver_id: opt(I), project_id: opt(I),
    trip_date: req(S), departure_time: opt(S), return_time: opt(S),
    origin: opt(S), destination: opt(S), purpose: req(S),
    odometer_start: opt(I), odometer_end: opt(I),
    passengers: opt(I, 0), notes: opt(S),
  },
  Maintenance: {
    vehicle_id: req(I), maintenance_type_id: opt(I), vendor_id: opt(I),
    project_id: opt(I), service_date: req(S), odometer: opt(I),
    description: req(S), technician: opt(S), labour_cost: opt(F, 0),
    parts_cost: opt(F, 0), total_cost: opt(F, 0),
    invoice_number: opt(S), next_due_date: opt(S),
    next_due_odometer: opt(I), notes: opt(S),
  },
  Insurance: {
    vehicle_id: req(I), vendor_id: opt(I), project_id: opt(I),
    policy_number: opt(S), start_date: req(S), expiry_date: req(S),
    cost: opt(F), notes: opt(S),
  },
  Roadworthy: {
    vehicle_id: req(I), vendor_id: opt(I), project_id: opt(I),
    certificate_number: opt(S), issue_date: req(S), expiry_date: req(S),
    cost: opt(F), notes: opt(S),
  },
  Vendor: {
    name: req(S), contact_person: opt(S), phone: opt(S),
    email: opt(S), address: opt(S), category: opt(S), notes: opt(S),
  },
  Project: {
    code: req(S), name: req(S), description: opt(S),
    start_date: opt(S), end_date: opt(S),
  },
  User: {
    username: req(S), email: req(S), password: req(S), first_name: opt(S),
    last_name: opt(S), role: opt(S, 'viewer'),
  },
  ReminderUpdate: { status: req(S) },
  PasswordChange: { password: req(S) },
  BalanceAdjust: { amount: req(F) },
  SettingUpdate: { value: req(S) },
  Lookup: { name: req(S) },
  CardTopup: { amount: req(F), reference: opt(S), topup_date: opt(S) },
  CardThreshold: { balance_threshold: req(F) },
};

// ── Query-string parsing (mirrors FastAPI Optional[int]/[str] params) ────────
function qInt(req, name, def = null) {
  const v = req.query[name];
  if (v === undefined) return def;
  const s = Array.isArray(v) ? v[v.length - 1] : v;
  if (s === '') return def;
  if (!/^\s*[+-]?\d+\s*$/.test(s)) throw new HTTPError(422, [{ type: 'int_parsing', loc: ['query', name], msg: 'Input should be a valid integer, unable to parse string as an integer', input: s }]);
  return parseInt(s, 10);
}
function qStr(req, name) {
  const v = req.query[name];
  if (v === undefined) return null;
  return Array.isArray(v) ? v[v.length - 1] : v;
}
function pInt(req, name) {
  const s = req.params[name];
  if (!/^\s*[+-]?\d+\s*$/.test(s)) throw new HTTPError(422, [{ type: 'int_parsing', loc: ['path', name], msg: 'Input should be a valid integer, unable to parse string as an integer', input: s }]);
  return parseInt(s, 10);
}

// ── Auth ─────────────────────────────────────────────────────────────────────
function createToken(uid, role) {
  const exp = Math.floor(Date.now() / 1000) + 24 * 3600;
  return jwt.sign({ sub: String(uid), role, exp }, JWT_SECRET, { algorithm: 'HS256', noTimestamp: true });
}

function getCurrentUser(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^\s*Bearer\s+(.+)$/i);
  if (!h || !m || !m[1].trim()) throw new HTTPError(401, 'Not authenticated');
  try {
    const p = jwt.verify(m[1].trim(), JWT_SECRET, { algorithms: ['HS256'] });
    const id = parseInt(p.sub, 10);
    if (Number.isNaN(id)) throw new Error('bad sub');
    return { id, role: p.role };
  } catch (e) {
    throw new HTTPError(401, 'Invalid token');
  }
}
function requireAdmin(req) {
  const user = getCurrentUser(req);
  if (user.role !== 'admin') throw new HTTPError(403, 'Admin required');
  return user;
}

// ── Date helpers (Render ran in UTC; keep the same "today") ──────────────────
function todayUTC() { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()); }
function daysUntil(dateStr) {
  // dateStr is 'YYYY-MM-DD' from a DATE column; anything else behaves like Python's 999 fallback
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return 999;
  const [y, mo, d] = dateStr.split('-').map(Number);
  return Math.round((Date.UTC(y, mo - 1, d) - todayUTC()) / 86400000);
}
function nowIsoLocal() {
  // Python datetime.now().isoformat() on a UTC server, e.g. 2026-12-03T09:10:11.123456
  const n = new Date();
  const p = (x, l = 2) => String(x).padStart(l, '0');
  return `${n.getUTCFullYear()}-${p(n.getUTCMonth() + 1)}-${p(n.getUTCDate())}T${p(n.getUTCHours())}:${p(n.getUTCMinutes())}:${p(n.getUTCSeconds())}.${p(n.getUTCMilliseconds(), 3)}000`;
}
// Python's round(x, 2): exact binary value, ties to even
function round2(x) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0; const s = Math.abs(x).toFixed(100);
  const [ip, fp] = s.split('.');
  const keep = fp.slice(0, 2), rest = fp.slice(2);
  let up;
  if (/^0*$/.test(rest)) up = false;
  else if (rest[0] > '5') up = true;
  else if (rest[0] < '5') up = false;
  else if (/[1-9]/.test(rest.slice(1))) up = true;
  else up = (parseInt(keep[1], 10) % 2) === 1;
  let n = BigInt(ip + keep) + (up ? 1n : 0n);
  const v = Number(n) / 100;
  return neg ? -v : v;
}
function num(x) { return parseFloat(x || 0) || 0; }

// ── App ──────────────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use('/api', (req, res, next) => {
  dbReady.then(() => next(), () => res.status(503).json({ detail: 'Database is not ready: ' + migrationError }));
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Route helper: wraps async handlers, auth and status codes
function route(method, p, opts, handler) {
  if (typeof opts === 'function') { handler = opts; opts = {}; }
  const mws = opts.upload ? [upload.single('file')] : [];
  app[method](p, ...mws, async (req, res, next) => {
    try {
      let user = null;
      if (opts.auth === 'admin') user = requireAdmin(req);
      else if (opts.auth !== false) user = getCurrentUser(req);
      const body = opts.model ? validate(Models[opts.model], req.body) : undefined;
      const result = await handler({ req, user, body });
      res.status(opts.status || 200).json(result === undefined ? null : result);
    } catch (e) { next(e); }
  });
}

// ── Frontend ─────────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(FRONTEND_INDEX));

// ── Auth routes ──────────────────────────────────────────────────────────────
route('post', '/api/auth/login', { auth: false, model: 'Login' }, async ({ body }) => {
  const user = await queryOne('SELECT * FROM users WHERE username=%s AND is_active=true', [body.username]);
  if (!user || !user.password_hash || !(await bcrypt.compare(body.password, user.password_hash))) {
    throw new HTTPError(401, 'Invalid credentials');
  }
  await execute('UPDATE users SET last_login=NOW() WHERE id=%s', [user.id]);
  return { token: createToken(user.id, user.role), user: { id: user.id, username: user.username, role: user.role, first_name: user.first_name, last_name: user.last_name } };
});

route('get', '/api/auth/me', async ({ user }) =>
  queryOne('SELECT id,username,email,first_name,last_name,role FROM users WHERE id=%s', [user.id]));

// ── Dashboard ────────────────────────────────────────────────────────────────
route('get', '/api/dashboard', async () => {
  await refreshAllReminders();
  const c = async sql => (await queryOne(sql)).c;
  const stats = {
    vehicles_total: await c('SELECT COUNT(*) as c FROM vehicles WHERE is_active=true'),
    drivers_total: await c('SELECT COUNT(*) as c FROM drivers WHERE is_active=true'),
    fuel_cards_total: await c('SELECT COUNT(*) as c FROM fuel_cards WHERE is_active=true'),
    projects_active: await c('SELECT COUNT(*) as c FROM projects WHERE is_active=true'),
    reminders_active: await c("SELECT COUNT(*) as c FROM reminders WHERE status='active'"),
    reminders_critical: await c("SELECT COUNT(*) as c FROM reminders WHERE status='active' AND priority='critical'"),
    fuel_spend_month: num(await c("SELECT COALESCE(SUM(total_cost),0) as c FROM fuel_transactions WHERE transaction_type='purchase' AND DATE_TRUNC('month',transaction_date)=DATE_TRUNC('month',NOW())")),
    maintenance_spend_month: num(await c("SELECT COALESCE(SUM(total_cost),0) as c FROM maintenance_records WHERE DATE_TRUNC('month',service_date)=DATE_TRUNC('month',NOW())")),
    trips_month: await c("SELECT COUNT(*) as c FROM trips WHERE DATE_TRUNC('month',trip_date)=DATE_TRUNC('month',NOW())"),
  };
  const reminders = await query(`
        SELECT r.*,v.unit_number,v.registration,d.first_name||' '||d.last_name AS driver_name
        FROM reminders r LEFT JOIN vehicles v ON v.id=r.vehicle_id LEFT JOIN drivers d ON d.id=r.driver_id
        WHERE r.status='active' ORDER BY CASE r.priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, r.due_date ASC NULLS LAST LIMIT 10
    `);
  const recent_fuel = await query(`
        SELECT ft.*,v.unit_number,v.registration,d.first_name||' '||d.last_name AS driver_name,
               fc.card_number,vn.name AS vendor_name,p.name AS project_name
        FROM fuel_transactions ft JOIN vehicles v ON v.id=ft.vehicle_id
        LEFT JOIN drivers d ON d.id=ft.driver_id LEFT JOIN fuel_cards fc ON fc.id=ft.fuel_card_id
        LEFT JOIN vendors vn ON vn.id=ft.vendor_id LEFT JOIN projects p ON p.id=ft.project_id
        WHERE ft.transaction_type='purchase'
        ORDER BY ft.transaction_date DESC LIMIT 8
    `);
  const fuel_by_month = await query(`
        SELECT TO_CHAR(DATE_TRUNC('month',transaction_date),'Mon YY') AS month,
               SUM(total_cost) AS total_cost, SUM(litres) AS total_litres
        FROM fuel_transactions WHERE transaction_type='purchase' AND transaction_date>=NOW()-INTERVAL '12 months'
        GROUP BY DATE_TRUNC('month',transaction_date) ORDER BY DATE_TRUNC('month',transaction_date)
    `);
  const cost_by_vehicle = await query(`
        SELECT v.unit_number, v.registration,
               COALESCE(SUM(ft.total_cost),0) AS fuel_cost,
               COALESCE((SELECT SUM(mr.total_cost) FROM maintenance_records mr WHERE mr.vehicle_id=v.id AND mr.service_date>=NOW()-INTERVAL '3 months'),0) AS maint_cost
        FROM vehicles v LEFT JOIN fuel_transactions ft ON ft.vehicle_id=v.id AND ft.transaction_type='purchase' AND ft.transaction_date>=NOW()-INTERVAL '3 months'
        WHERE v.is_active=true GROUP BY v.id,v.unit_number,v.registration ORDER BY fuel_cost DESC LIMIT 8
    `);
  const maint_by_month = await query(`
                SELECT TO_CHAR(DATE_TRUNC('month',service_date),'Mon YY') AS month,
                       SUM(total_cost) AS total_cost, COUNT(*) AS service_count
                FROM maintenance_records WHERE service_date>=NOW()-INTERVAL '12 months'
                GROUP BY DATE_TRUNC('month',service_date) ORDER BY DATE_TRUNC('month',service_date)
            `);
  return { stats, reminders, recent_fuel, fuel_by_month, cost_by_vehicle, maint_by_month };
});

// ── Vehicles ─────────────────────────────────────────────────────────────────
route('get', '/api/vehicles', async ({ req }) => {
  const search = qStr(req, 'search');
  let sql = `SELECT v.*,d.name AS department_name,ft.name AS fuel_type_name,vt.name AS vehicle_type_name,
           vg.name AS group_name,vn.name AS purchase_vendor_name
           FROM vehicles v LEFT JOIN departments d ON d.id=v.department_id
           LEFT JOIN fuel_types ft ON ft.id=v.fuel_type_id LEFT JOIN vehicle_types vt ON vt.id=v.vehicle_type_id
           LEFT JOIN vehicle_groups vg ON vg.id=v.group_id LEFT JOIN vendors vn ON vn.id=v.purchase_vendor_id
           WHERE v.is_active=true`;
  const params = [];
  if (search) { sql += ' AND (v.unit_number ILIKE %s OR v.registration ILIKE %s OR v.make ILIKE %s OR v.model ILIKE %s)'; for (let i = 0; i < 4; i++) params.push(`%${search}%`); }
  return query(sql + ' ORDER BY v.unit_number', params);
});

route('get', '/api/vehicles/:vid', async ({ req }) => {
  const vid = pInt(req, 'vid');
  const v = await queryOne(`SELECT v.*,d.name AS department_name,ft.name AS fuel_type_name,vt.name AS vehicle_type_name
           FROM vehicles v LEFT JOIN departments d ON d.id=v.department_id
           LEFT JOIN fuel_types ft ON ft.id=v.fuel_type_id LEFT JOIN vehicle_types vt ON vt.id=v.vehicle_type_id
           WHERE v.id=%s`, [vid]);
  if (!v) throw new HTTPError(404, 'Vehicle not found');
  const costs = await queryOne(`
        SELECT COALESCE(SUM(CASE WHEN ft.transaction_type='purchase' THEN ft.total_cost ELSE 0 END),0) AS total_fuel,
               COALESCE((SELECT SUM(mr.total_cost) FROM maintenance_records mr WHERE mr.vehicle_id=%s),0) AS total_maintenance,
               COALESCE((SELECT SUM(ir.cost) FROM insurance_records ir WHERE ir.vehicle_id=%s),0) AS total_insurance,
               COALESCE((SELECT SUM(rr.cost) FROM roadworthy_records rr WHERE rr.vehicle_id=%s),0) AS total_roadworthy
        FROM fuel_transactions ft WHERE ft.vehicle_id=%s
    `, [vid, vid, vid, vid]);
  v.costs = costs;
  return v;
});

route('post', '/api/vehicles', { model: 'Vehicle', status: 201 }, async ({ body: d, user }) => {
  const row = await execute(`INSERT INTO vehicles (unit_number,registration,vin,make,model,year,color,engine_number,
        vehicle_type_id,fuel_type_id,department_id,group_id,tank_capacity,current_odometer,
        purchase_date,purchase_cost,purchase_vendor_id,insurance_policy,insurance_vendor_id,
        insurance_expiry,insurance_cost,roadworthy_number,roadworthy_expiry,roadworthy_cost,notes,photo_url)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.unit_number, d.registration, d.vin, d.make, d.model, d.year, d.color, d.engine_number,
    d.vehicle_type_id, d.fuel_type_id, d.department_id, d.group_id, d.tank_capacity, d.current_odometer,
    d.purchase_date, d.purchase_cost, d.purchase_vendor_id, d.insurance_policy, d.insurance_vendor_id,
    d.insurance_expiry, d.insurance_cost, d.roadworthy_number, d.roadworthy_expiry, d.roadworthy_cost, d.notes, d.photo_url]);
  await refreshVehicleReminders(row.id);
  await auditLog('vehicles', row.id, 'CREATE', null, d, user.id);
  return { id: row.id, message: 'Vehicle created' };
});

route('put', '/api/vehicles/:vid', { model: 'Vehicle' }, async ({ req, body: d, user }) => {
  const vid = pInt(req, 'vid');
  const old = await auditRow('SELECT * FROM vehicles WHERE id=%s', [vid]);
  await execute(`UPDATE vehicles SET unit_number=%s,registration=%s,vin=%s,make=%s,model=%s,year=%s,color=%s,
        engine_number=%s,vehicle_type_id=%s,fuel_type_id=%s,department_id=%s,group_id=%s,tank_capacity=%s,
        insurance_policy=%s,insurance_vendor_id=%s,insurance_expiry=%s,insurance_cost=%s,
        roadworthy_number=%s,roadworthy_expiry=%s,roadworthy_cost=%s,notes=%s,photo_url=%s,updated_at=NOW() WHERE id=%s`,
  [d.unit_number, d.registration, d.vin, d.make, d.model, d.year, d.color, d.engine_number,
    d.vehicle_type_id, d.fuel_type_id, d.department_id, d.group_id, d.tank_capacity,
    d.insurance_policy, d.insurance_vendor_id, d.insurance_expiry, d.insurance_cost,
    d.roadworthy_number, d.roadworthy_expiry, d.roadworthy_cost, d.notes, d.photo_url, vid]);
  await refreshVehicleReminders(vid);
  await auditLog('vehicles', vid, 'UPDATE', old, d, user.id);
  return { message: 'Updated' };
});

route('delete', '/api/vehicles/:vid', async ({ req, user }) => {
  const vid = pInt(req, 'vid');
  const old = await auditRow('SELECT * FROM vehicles WHERE id=%s', [vid]);
  await execute('UPDATE vehicles SET is_active=false WHERE id=%s', [vid]);
  await auditLog('vehicles', vid, 'DEACTIVATE', old, null, user.id);
  return { message: 'Deactivated' };
});

function priorityFor(days) { return days < 0 ? 'critical' : days <= 30 ? 'high' : 'medium'; }
function expiryText(days) { return days < 0 ? 'EXPIRED' : `expiring in ${days} days`; }

async function refreshVehicleReminders(vid) {
  const v = await queryOne('SELECT * FROM vehicles WHERE id=%s', [vid]);
  if (!v) return;
  await execute("DELETE FROM reminders WHERE vehicle_id=%s AND reminder_type IN ('insurance','roadworthy')", [vid]);
  const label = `${v.unit_number}` + (v.registration ? ` - ${v.registration}` : '');
  if (v.insurance_expiry) {
    const exp = v.insurance_expiry; const days = daysUntil(exp);
    if (days <= 60) {
      await execute("INSERT INTO reminders (vehicle_id,reminder_type,title,due_date,priority) VALUES (%s,'insurance',%s,%s,%s)",
        [vid, `Insurance ${expiryText(days)} — ${label}`, exp, priorityFor(days)]);
    }
  }
  if (v.roadworthy_expiry) {
    const exp = v.roadworthy_expiry; const days = daysUntil(exp);
    if (days <= 60) {
      await execute("INSERT INTO reminders (vehicle_id,reminder_type,title,due_date,priority) VALUES (%s,'roadworthy',%s,%s,%s)",
        [vid, `Roadworthy ${expiryText(days)} — ${label}`, exp, priorityFor(days)]);
    }
  }
  if (features) {
    try { await features.refreshServiceKmReminder(v); } catch (e) { console.error(`[SERVICE KM REMINDER] ${e.message}`); }
  }
}

// ── Drivers ──────────────────────────────────────────────────────────────────
route('get', '/api/drivers', async ({ req }) => {
  const search = qStr(req, 'search');
  let sql = `SELECT d.*,dep.name AS department_name FROM drivers d
           LEFT JOIN departments dep ON dep.id=d.department_id WHERE d.is_active=true`;
  const params = [];
  if (search) { sql += ' AND (d.first_name ILIKE %s OR d.last_name ILIKE %s OR d.employee_number ILIKE %s)'; for (let i = 0; i < 3; i++) params.push(`%${search}%`); }
  return query(sql + ' ORDER BY d.last_name,d.first_name', params);
});

route('post', '/api/drivers', { model: 'Driver', status: 201 }, async ({ body: d }) => {
  const row = await execute(`INSERT INTO drivers (employee_number,first_name,last_name,job_title,email,phone,
        department_id,licence_number,licence_expiry,licence_state,health_ref,health_expiry,hire_date,hourly_wage,category_id,service_type,notes,photo_url)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.employee_number, d.first_name, d.last_name, d.job_title, d.email, d.phone,
    d.department_id, d.licence_number, d.licence_expiry, d.licence_state,
    d.health_ref, d.health_expiry, d.hire_date, d.hourly_wage, d.category_id, d.service_type, d.notes, d.photo_url]);
  await refreshDriverReminders(row.id);
  return { id: row.id, message: 'Driver created' };
});

route('put', '/api/drivers/:did', { model: 'Driver' }, async ({ req, body: d }) => {
  const did = pInt(req, 'did');
  await execute(`UPDATE drivers SET employee_number=%s,first_name=%s,last_name=%s,job_title=%s,email=%s,phone=%s,
        department_id=%s,licence_number=%s,licence_expiry=%s,licence_state=%s,health_ref=%s,health_expiry=%s,
        hire_date=%s,hourly_wage=%s,category_id=%s,service_type=%s,notes=%s,photo_url=%s,updated_at=NOW() WHERE id=%s`,
  [d.employee_number, d.first_name, d.last_name, d.job_title, d.email, d.phone,
    d.department_id, d.licence_number, d.licence_expiry, d.licence_state,
    d.health_ref, d.health_expiry, d.hire_date, d.hourly_wage, d.category_id, d.service_type, d.notes, d.photo_url, did]);
  await refreshDriverReminders(did);
  return { message: 'Updated' };
});

async function refreshDriverReminders(did) {
  const d = await queryOne('SELECT * FROM drivers WHERE id=%s', [did]);
  if (!d) return;
  await execute("DELETE FROM reminders WHERE driver_id=%s AND reminder_type IN ('licence','health')", [did]);
  const name = `${d.first_name} ${d.last_name}`;
  if (d.licence_expiry) {
    const exp = d.licence_expiry; const days = daysUntil(exp);
    if (days <= 60) {
      await execute("INSERT INTO reminders (driver_id,reminder_type,title,due_date,priority) VALUES (%s,'licence',%s,%s,%s)",
        [did, `Driver licence ${expiryText(days)} — ${name}`, exp, priorityFor(days)]);
    }
  }
  if (d.health_expiry) {
    const exp = d.health_expiry; const days = daysUntil(exp);
    if (days <= 60) {
      await execute("INSERT INTO reminders (driver_id,reminder_type,title,due_date,priority) VALUES (%s,'health',%s,%s,%s)",
        [did, `Health certificate ${expiryText(days)} — ${name}`, exp, priorityFor(days)]);
    }
  }
}

// ── Fuel cards ───────────────────────────────────────────────────────────────
route('get', '/api/fuel-cards', async () =>
  query(`SELECT fc.*,v.unit_number,v.registration,d.first_name||' '||d.last_name AS driver_name
        FROM fuel_cards fc LEFT JOIN vehicles v ON v.id=fc.vehicle_id
        LEFT JOIN drivers d ON d.id=fc.driver_id WHERE fc.is_active=true ORDER BY fc.card_number`));

route('post', '/api/fuel-cards', { model: 'FuelCard', status: 201 }, async ({ body: d }) => {
  const row = await execute('INSERT INTO fuel_cards (card_number,card_type,vehicle_id,driver_id,current_balance,initial_balance,notes) VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id',
    [d.card_number, d.card_type, d.vehicle_id, d.driver_id, d.current_balance, d.current_balance, d.notes]);
  return { id: row.id, message: 'Card created' };
});

route('put', '/api/fuel-cards/:cid', { model: 'FuelCard' }, async ({ req, body: d }) => {
  const cid = pInt(req, 'cid');
  await execute('UPDATE fuel_cards SET card_number=%s,vehicle_id=%s,driver_id=%s,notes=%s,updated_at=NOW() WHERE id=%s',
    [d.card_number, d.vehicle_id, d.driver_id, d.notes, cid]);
  return { message: 'Updated' };
});

route('put', '/api/fuel-cards/:cid/adjust-balance', { model: 'BalanceAdjust' }, async ({ req, body: d, user }) => {
  const cid = pInt(req, 'cid');
  const oldCard = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [cid]);
  await execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [d.amount, cid]);
  const card = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [cid]);
  if (card) await checkCardBalance(card);
  const newBal = card ? num(card.current_balance) : 0;
  await auditLog('fuel_cards', cid, 'BALANCE_ADJUST',
    oldCard ? { current_balance: num(oldCard.current_balance) } : null,
    { adjustment: d.amount, new_balance: newBal }, user.id);
  return { message: 'Balance adjusted', new_balance: newBal };
});

route('delete', '/api/fuel-cards/:cid', async ({ req, user }) => {
  const cid = pInt(req, 'cid');
  const old = await auditRow('SELECT * FROM fuel_cards WHERE id=%s', [cid]);
  await execute('UPDATE fuel_cards SET is_active=false WHERE id=%s', [cid]);
  await auditLog('fuel_cards', cid, 'DEACTIVATE', old, null, user.id);
  return { message: 'Deactivated' };
});

route('post', '/api/fuel-cards/:cid/recalculate', async ({ req }) => {
  const cid = pInt(req, 'cid');
  const card = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [cid]);
  if (!card) throw new HTTPError(404, 'Card not found');
  const initial = num(card.initial_balance);
  const txns = await query('SELECT transaction_type, total_cost FROM fuel_transactions WHERE fuel_card_id=%s', [cid]);
  let net = 0;
  for (const t of txns) {
    const amt = num(t.total_cost);
    if (t.transaction_type === 'topup') net += amt;
    else if (t.transaction_type === 'purchase') net -= amt;
    else if (t.transaction_type === 'transfer') net -= amt;
  }
  const tin = await query("SELECT total_cost FROM fuel_transactions WHERE transfer_to_card_id=%s AND transaction_type='transfer'", [cid]);
  for (const t of tin) net += num(t.total_cost);
  const newBalance = initial + net;
  await execute('UPDATE fuel_cards SET current_balance=%s, updated_at=NOW() WHERE id=%s', [newBalance, cid]);
  return { message: 'Balance recalculated', initial_balance: initial, net_transactions: net, new_balance: newBalance };
});

// ── Fuel transactions ────────────────────────────────────────────────────────
route('get', '/api/fuel-transactions', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to');
  const project_id = qInt(req, 'project_id'), tx_type = qStr(req, 'tx_type'), fuel_card_id = qInt(req, 'fuel_card_id');
  const limit = qInt(req, 'limit', 100);
  let sql = `SELECT ft.*,v.unit_number,v.registration,
           d.first_name||' '||d.last_name AS driver_name,
           fc.card_number,tc.card_number AS transfer_to_card_number,
           vn.name AS vendor_name,p.name AS project_name,ft2.name AS fuel_type_name
           FROM fuel_transactions ft LEFT JOIN vehicles v ON v.id=ft.vehicle_id
           LEFT JOIN drivers d ON d.id=ft.driver_id LEFT JOIN fuel_cards fc ON fc.id=ft.fuel_card_id
           LEFT JOIN fuel_cards tc ON tc.id=ft.transfer_to_card_id
           LEFT JOIN vendors vn ON vn.id=ft.vendor_id LEFT JOIN projects p ON p.id=ft.project_id
           LEFT JOIN fuel_types ft2 ON ft2.id=ft.fuel_type_id WHERE 1=1`;
  const params = [];
  if (vehicle_id) { sql += ' AND ft.vehicle_id=%s'; params.push(vehicle_id); }
  if (fuel_card_id) { sql += ' AND (ft.fuel_card_id=%s OR ft.transfer_to_card_id=%s)'; params.push(fuel_card_id, fuel_card_id); }
  if (date_from) { sql += ' AND ft.transaction_date>=%s'; params.push(date_from); }
  if (date_to) { sql += ' AND ft.transaction_date<=%s'; params.push(normDateTo(date_to)); }
  if (project_id) { sql += ' AND ft.project_id=%s'; params.push(project_id); }
  if (tx_type) { sql += ' AND ft.transaction_type=%s'; params.push(tx_type); }
  sql += ' ORDER BY ft.transaction_date DESC LIMIT %s'; params.push(limit);
  return query(sql, params);
});

route('post', '/api/fuel-transactions', { model: 'FuelTx', status: 201 }, async ({ body: d, user }) => {
  const newId = await transaction(async cur => {
    const rows = await cur.execute(`INSERT INTO fuel_transactions (transaction_date,transaction_type,vehicle_id,driver_id,
            fuel_card_id,transfer_to_card_id,fuel_type_id,vendor_id,project_id,location,trip_purpose,
            odometer_start,odometer_end,litres,cost_per_litre,total_cost,invoice_number,reference,is_full_tank,created_by)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
    [d.transaction_date, d.transaction_type, d.vehicle_id, d.driver_id,
      d.fuel_card_id, d.transfer_to_card_id, d.fuel_type_id, d.vendor_id,
      d.project_id, d.location, d.trip_purpose, d.odometer_start, d.odometer_end,
      d.litres, d.cost_per_litre, d.total_cost, d.invoice_number, d.reference,
      d.is_full_tank, `user_${user.id}`]);
    const id = rows[0].id;
    if (d.odometer_end && d.vehicle_id) {
      await cur.execute('UPDATE vehicles SET current_odometer=%s,updated_at=NOW() WHERE id=%s AND current_odometer<%s',
        [d.odometer_end, d.vehicle_id, d.odometer_end]);
    }
    if (d.transaction_type === 'purchase' && d.fuel_card_id && d.total_cost) {
      await cur.execute('UPDATE fuel_cards SET current_balance = current_balance - %s, updated_at=NOW() WHERE id=%s', [d.total_cost, d.fuel_card_id]);
    } else if (d.transaction_type === 'topup' && d.fuel_card_id && d.total_cost) {
      await cur.execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [d.total_cost, d.fuel_card_id]);
    } else if (d.transaction_type === 'transfer' && d.fuel_card_id && d.transfer_to_card_id && d.total_cost) {
      await cur.execute('UPDATE fuel_cards SET current_balance = current_balance - %s, updated_at=NOW() WHERE id=%s', [d.total_cost, d.fuel_card_id]);
      await cur.execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [d.total_cost, d.transfer_to_card_id]);
    }
    return id;
  });
  if (d.transaction_type === 'purchase' && d.fuel_card_id) {
    const card = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [d.fuel_card_id]);
    if (card) await checkCardBalance(card);
  } else if (d.transaction_type === 'transfer') {
    if (d.fuel_card_id) { const src = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [d.fuel_card_id]); if (src) await checkCardBalance(src); }
    if (d.transfer_to_card_id) { const dst = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [d.transfer_to_card_id]); if (dst) await checkCardBalance(dst); }
  }
  await auditLog('fuel_transactions', newId, 'CREATE', null, d, user.id);
  return { id: newId, message: 'Transaction recorded' };
});

route('delete', '/api/fuel-transactions/:tid', async ({ req, user }) => {
  const tid = pInt(req, 'tid');
  const tx = await queryOne('SELECT * FROM fuel_transactions WHERE id=%s', [tid]);
  if (!tx) throw new HTTPError(404, 'Transaction not found');
  const txAudit = await auditRow('SELECT * FROM fuel_transactions WHERE id=%s', [tid]);
  await transaction(async cur => {
    if (tx.total_cost) {
      const amt = num(tx.total_cost);
      if (tx.transaction_type === 'purchase' && tx.fuel_card_id) {
        await cur.execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [amt, tx.fuel_card_id]);
      } else if (tx.transaction_type === 'topup' && tx.fuel_card_id) {
        await cur.execute('UPDATE fuel_cards SET current_balance = current_balance - %s, updated_at=NOW() WHERE id=%s', [amt, tx.fuel_card_id]);
      } else if (tx.transaction_type === 'transfer') {
        if (tx.fuel_card_id) await cur.execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [amt, tx.fuel_card_id]);
        if (tx.transfer_to_card_id) await cur.execute('UPDATE fuel_cards SET current_balance = current_balance - %s, updated_at=NOW() WHERE id=%s', [amt, tx.transfer_to_card_id]);
      }
    }
    await cur.execute('DELETE FROM fuel_transactions WHERE id=%s', [tid]);
  });
  await auditLog('fuel_transactions', tid, 'DELETE', txAudit, null, user.id);
  return { message: 'Deleted' };
});

// ── Trips ────────────────────────────────────────────────────────────────────
route('get', '/api/trips', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), driver_id = qInt(req, 'driver_id'), project_id = qInt(req, 'project_id');
  const date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to'), limit = qInt(req, 'limit', 100);
  let sql = `SELECT t.*,v.unit_number,v.registration,
           d.first_name||' '||d.last_name AS driver_name,p.name AS project_name,p.code AS project_code
           FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
           LEFT JOIN drivers d ON d.id=t.driver_id LEFT JOIN projects p ON p.id=t.project_id WHERE 1=1`;
  const params = [];
  if (vehicle_id) { sql += ' AND t.vehicle_id=%s'; params.push(vehicle_id); }
  if (driver_id) { sql += ' AND t.driver_id=%s'; params.push(driver_id); }
  if (project_id) { sql += ' AND t.project_id=%s'; params.push(project_id); }
  if (date_from) { sql += ' AND t.trip_date>=%s'; params.push(date_from); }
  if (date_to) { sql += ' AND t.trip_date<=%s'; params.push(normDateTo(date_to)); }
  sql += ' ORDER BY t.trip_date DESC,t.departure_time DESC LIMIT %s'; params.push(limit);
  return query(sql, params);
});

route('post', '/api/trips', { model: 'Trip', status: 201 }, async ({ body: d }) => {
  const row = await execute(`INSERT INTO trips (vehicle_id,driver_id,project_id,trip_date,departure_time,return_time,
        origin,destination,purpose,odometer_start,odometer_end,passengers,notes)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.vehicle_id, d.driver_id, d.project_id, d.trip_date, d.departure_time,
    d.return_time, d.origin, d.destination, d.purpose, d.odometer_start,
    d.odometer_end, d.passengers, d.notes]);
  return { id: row.id, message: 'Trip logged' };
});

route('delete', '/api/trips/:tid', async ({ req }) => {
  const tid = pInt(req, 'tid');
  await execute('DELETE FROM trips WHERE id=%s', [tid]);
  return { message: 'Deleted' };
});

route('get', '/api/fuel-efficiency', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to');
  let tripFilter = '', fuelFilter = '';
  const tripParams = [], fuelParams = [];
  if (vehicle_id) { tripFilter += ' AND t.vehicle_id=%s'; fuelFilter += ' AND ft.vehicle_id=%s'; tripParams.push(vehicle_id); fuelParams.push(vehicle_id); }
  if (date_from) { tripFilter += ' AND t.trip_date>=%s'; fuelFilter += ' AND ft.transaction_date>=%s'; tripParams.push(date_from); fuelParams.push(date_from); }
  if (date_to) { tripFilter += ' AND t.trip_date<=%s'; fuelFilter += ' AND ft.transaction_date<=%s'; tripParams.push(normDateTo(date_to)); fuelParams.push(normDateTo(date_to)); }
  const rows = await query(`
        SELECT v.id, v.unit_number, v.registration, v.make, v.model, v.tank_capacity,
               COALESCE((SELECT SUM(t.distance) FROM trips t WHERE t.vehicle_id=v.id` + tripFilter + `),0) AS total_km,
               COALESCE((SELECT COUNT(*) FROM trips t WHERE t.vehicle_id=v.id` + tripFilter + `),0) AS trip_count,
               COALESCE((SELECT SUM(ft.litres) FROM fuel_transactions ft WHERE ft.vehicle_id=v.id AND ft.transaction_type='purchase'` + fuelFilter + `),0) AS total_litres,
               COALESCE((SELECT SUM(ft.total_cost) FROM fuel_transactions ft WHERE ft.vehicle_id=v.id AND ft.transaction_type='purchase'` + fuelFilter + `),0) AS total_fuel_cost,
               COALESCE((SELECT COUNT(*) FROM fuel_transactions ft WHERE ft.vehicle_id=v.id AND ft.transaction_type='purchase'` + fuelFilter + `),0) AS fuel_count
        FROM vehicles v
        WHERE v.is_active=true
        ORDER BY v.unit_number
    `, [...tripParams, ...tripParams, ...fuelParams, ...fuelParams, ...fuelParams]);
  for (const r of rows) {
    const km = num(r.total_km), litres = num(r.total_litres), cost = num(r.total_fuel_cost);
    r.km_per_litre = litres > 0 ? round2(km / litres) : null;
    r.litres_per_100km = km > 0 ? round2((litres / km) * 100) : null;
    r.cost_per_km = km > 0 ? round2(cost / km) : null;
    r.cost_per_litre_avg = litres > 0 ? round2(cost / litres) : null;
  }
  const fleetKm = rows.reduce((a, r) => a + num(r.total_km), 0);
  const fleetLitres = rows.reduce((a, r) => a + num(r.total_litres), 0);
  const fleetCost = rows.reduce((a, r) => a + num(r.total_fuel_cost), 0);
  const fleetKpl = fleetLitres > 0 ? round2(fleetKm / fleetLitres) : 0;
  const fleetL100 = fleetKm > 0 ? round2((fleetLitres / fleetKm) * 100) : 0;
  const fleetCpk = fleetKm > 0 ? round2(fleetCost / fleetKm) : 0;
  let monthlyFilter = ''; const monthlyParams = [];
  if (vehicle_id) { monthlyFilter += ' AND vehicle_id=%s'; monthlyParams.push(vehicle_id); }
  const monthly = await query(`
        SELECT TO_CHAR(DATE_TRUNC('month', m.month_date),'Mon YY') AS month,
               COALESCE(SUM(m.distance),0) AS km,
               COALESCE(SUM(m.litres),0) AS litres,
               COALESCE(SUM(m.fuel_cost),0) AS fuel_cost
        FROM (
            SELECT trip_date AS month_date, distance, 0 AS litres, 0 AS fuel_cost
            FROM trips WHERE trip_date >= NOW()-INTERVAL '6 months' ` + monthlyFilter + `
            UNION ALL
            SELECT transaction_date::date AS month_date, 0 AS distance, litres, total_cost
            FROM fuel_transactions WHERE transaction_type='purchase' AND transaction_date >= NOW()-INTERVAL '6 months' ` + monthlyFilter + `
        ) m
        GROUP BY DATE_TRUNC('month', m.month_date)
        ORDER BY DATE_TRUNC('month', m.month_date)
    `, [...monthlyParams, ...monthlyParams]);
  for (const m of monthly) {
    const km = num(m.km), litres = num(m.litres);
    m.km_per_litre = litres > 0 ? round2(km / litres) : null;
  }
  return {
    vehicles: rows,
    fleet: { total_km: fleetKm, total_litres: fleetLitres, total_cost: fleetCost, km_per_litre: fleetKpl, litres_per_100km: fleetL100, cost_per_km: fleetCpk },
    monthly,
  };
});

// ── Maintenance ──────────────────────────────────────────────────────────────
route('get', '/api/maintenance', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), limit = qInt(req, 'limit', 100);
  let sql = `SELECT mr.*,v.unit_number,v.registration,mt.name AS type_name,
           vn.name AS vendor_name,p.name AS project_name
           FROM maintenance_records mr JOIN vehicles v ON v.id=mr.vehicle_id
           LEFT JOIN maintenance_types mt ON mt.id=mr.maintenance_type_id
           LEFT JOIN vendors vn ON vn.id=mr.vendor_id LEFT JOIN projects p ON p.id=mr.project_id WHERE 1=1`;
  const params = [];
  if (vehicle_id) { sql += ' AND mr.vehicle_id=%s'; params.push(vehicle_id); }
  sql += ' ORDER BY mr.service_date DESC LIMIT %s'; params.push(limit);
  return query(sql, params);
});

route('post', '/api/maintenance', { model: 'Maintenance', status: 201 }, async ({ body: d }) => {
  const row = await execute(`INSERT INTO maintenance_records (vehicle_id,maintenance_type_id,vendor_id,project_id,
        service_date,odometer,description,technician,labour_cost,parts_cost,total_cost,
        invoice_number,next_due_date,next_due_odometer,notes)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.vehicle_id, d.maintenance_type_id, d.vendor_id, d.project_id,
    d.service_date, d.odometer, d.description, d.technician,
    d.labour_cost, d.parts_cost, d.total_cost, d.invoice_number,
    d.next_due_date, d.next_due_odometer, d.notes]);
  await execute("UPDATE reminders SET status='resolved' WHERE vehicle_id=%s AND reminder_type='service' AND status='active'", [d.vehicle_id]);
  if (d.next_due_date && d.maintenance_type_id) {
    await execute("INSERT INTO reminders (vehicle_id,reminder_type,title,due_date,priority) VALUES (%s,'service',%s,%s,'medium') ON CONFLICT DO NOTHING",
      [d.vehicle_id, `Service due — ${d.description}`, d.next_due_date]);
  }
  return { id: row.id, message: 'Record created' };
});

route('put', '/api/maintenance/:mid', { model: 'Maintenance' }, async ({ req, body: d }) => {
  const mid = pInt(req, 'mid');
  await execute(`UPDATE maintenance_records SET maintenance_type_id=%s,vendor_id=%s,project_id=%s,
        service_date=%s,odometer=%s,description=%s,technician=%s,labour_cost=%s,parts_cost=%s,
        total_cost=%s,invoice_number=%s,next_due_date=%s,next_due_odometer=%s,notes=%s,updated_at=NOW() WHERE id=%s`,
  [d.maintenance_type_id, d.vendor_id, d.project_id, d.service_date, d.odometer,
    d.description, d.technician, d.labour_cost, d.parts_cost, d.total_cost,
    d.invoice_number, d.next_due_date, d.next_due_odometer, d.notes, mid]);
  return { message: 'Updated' };
});

// ── Insurance ────────────────────────────────────────────────────────────────
route('get', '/api/insurance', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id');
  let sql = `SELECT ir.*,v.unit_number,v.registration,vn.name AS vendor_name,p.name AS project_name,
           'record' AS source
           FROM insurance_records ir JOIN vehicles v ON v.id=ir.vehicle_id
           LEFT JOIN vendors vn ON vn.id=ir.vendor_id LEFT JOIN projects p ON p.id=ir.project_id WHERE v.is_active=true`;
  const params = [];
  if (vehicle_id) { sql += ' AND ir.vehicle_id=%s'; params.push(vehicle_id); }
  const records = await query(sql + ' ORDER BY ir.expiry_date DESC', params);
  const covered = new Set(records.map(r => r.vehicle_id));
  let vsql = `SELECT v.id AS vehicle_id,v.unit_number,v.registration,v.insurance_policy AS policy_number,
            v.insurance_expiry AS expiry_date,v.insurance_cost AS cost,NULL AS start_date,
            vn.name AS vendor_name,NULL AS project_name,NULL AS notes,'vehicle' AS source
            FROM vehicles v LEFT JOIN vendors vn ON vn.id=v.insurance_vendor_id
            WHERE v.is_active=true AND v.insurance_expiry IS NOT NULL`;
  const vparams = [];
  if (vehicle_id) { vsql += ' AND v.id=%s'; vparams.push(vehicle_id); }
  for (const vr of await query(vsql + ' ORDER BY v.insurance_expiry DESC', vparams)) {
    if (!covered.has(vr.vehicle_id)) records.push(vr);
  }
  return records;
});

route('post', '/api/insurance', { model: 'Insurance', status: 201 }, async ({ body: d }) => {
  const row = await execute(`INSERT INTO insurance_records (vehicle_id,vendor_id,project_id,policy_number,start_date,expiry_date,cost,notes)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.vehicle_id, d.vendor_id, d.project_id, d.policy_number, d.start_date, d.expiry_date, d.cost, d.notes]);
  await execute('UPDATE vehicles SET insurance_expiry=%s,insurance_cost=%s,insurance_policy=%s,insurance_vendor_id=%s WHERE id=%s',
    [d.expiry_date, d.cost, d.policy_number, d.vendor_id, d.vehicle_id]);
  await refreshVehicleReminders(d.vehicle_id);
  return { id: row.id, message: 'Insurance record created' };
});

// ── Roadworthy ───────────────────────────────────────────────────────────────
route('get', '/api/roadworthy', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id');
  let sql = `SELECT rr.*,v.unit_number,v.registration,vn.name AS vendor_name,p.name AS project_name,
           'record' AS source
           FROM roadworthy_records rr JOIN vehicles v ON v.id=rr.vehicle_id
           LEFT JOIN vendors vn ON vn.id=rr.vendor_id LEFT JOIN projects p ON p.id=rr.project_id WHERE v.is_active=true`;
  const params = [];
  if (vehicle_id) { sql += ' AND rr.vehicle_id=%s'; params.push(vehicle_id); }
  const records = await query(sql + ' ORDER BY rr.expiry_date DESC', params);
  const covered = new Set(records.map(r => r.vehicle_id));
  let vsql = `SELECT v.id AS vehicle_id,v.unit_number,v.registration,v.roadworthy_number AS certificate_number,
            v.roadworthy_expiry AS expiry_date,v.roadworthy_cost AS cost,NULL AS issue_date,
            NULL AS vendor_name,NULL AS project_name,NULL AS notes,'vehicle' AS source
            FROM vehicles v WHERE v.is_active=true AND v.roadworthy_expiry IS NOT NULL`;
  const vparams = [];
  if (vehicle_id) { vsql += ' AND v.id=%s'; vparams.push(vehicle_id); }
  for (const vr of await query(vsql + ' ORDER BY v.roadworthy_expiry DESC', vparams)) {
    if (!covered.has(vr.vehicle_id)) records.push(vr);
  }
  return records;
});

route('post', '/api/roadworthy', { model: 'Roadworthy', status: 201 }, async ({ body: d }) => {
  const row = await execute(`INSERT INTO roadworthy_records (vehicle_id,vendor_id,project_id,certificate_number,issue_date,expiry_date,cost,notes)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id`,
  [d.vehicle_id, d.vendor_id, d.project_id, d.certificate_number, d.issue_date, d.expiry_date, d.cost, d.notes]);
  await execute('UPDATE vehicles SET roadworthy_expiry=%s,roadworthy_cost=%s,roadworthy_number=%s WHERE id=%s',
    [d.expiry_date, d.cost, d.certificate_number, d.vehicle_id]);
  await refreshVehicleReminders(d.vehicle_id);
  return { id: row.id, message: 'Roadworthy record created' };
});

// ── Reminders ────────────────────────────────────────────────────────────────
async function refreshAllReminders() {
  try {
    for (const v of await query('SELECT id FROM vehicles WHERE is_active=true')) await refreshVehicleReminders(v.id);
    for (const d of await query('SELECT id FROM drivers WHERE is_active=true')) await refreshDriverReminders(d.id);
    for (const c of await query('SELECT * FROM fuel_cards WHERE is_active=true')) await checkCardBalance(c);
  } catch (e) {
    console.error(`[REMINDER REFRESH WARN] ${e.message}`);
  }
}

route('post', '/api/reminders/refresh', async () => { await refreshAllReminders(); return { message: 'Reminders refreshed' }; });

route('get', '/api/reminders', async ({ req }) => {
  const status = qStr(req, 'status');
  await refreshAllReminders();
  let sql = `SELECT r.*,v.unit_number,v.registration,v.make,v.model,v.department_id,
           dep.name AS department_name,d.first_name||' '||d.last_name AS driver_name
           FROM reminders r LEFT JOIN vehicles v ON v.id=r.vehicle_id
           LEFT JOIN departments dep ON dep.id=v.department_id
           LEFT JOIN drivers d ON d.id=r.driver_id`;
  const params = [];
  if (status) { sql += ' WHERE r.status=%s'; params.push(status); }
  sql += " ORDER BY CASE r.priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, r.due_date ASC NULLS LAST";
  return query(sql, params);
});

route('put', '/api/reminders/:rid', { model: 'ReminderUpdate' }, async ({ req, body: d }) => {
  const rid = pInt(req, 'rid');
  if (d.status === 'acknowledged') await execute("UPDATE reminders SET status='acknowledged',acknowledged_at=NOW() WHERE id=%s", [rid]);
  else if (d.status === 'resolved') await execute("UPDATE reminders SET status='resolved',resolved_at=NOW() WHERE id=%s", [rid]);
  return { message: 'Updated' };
});

// ── Vendors ──────────────────────────────────────────────────────────────────
route('get', '/api/vendors', async ({ req }) => {
  const category = qStr(req, 'category');
  let sql = 'SELECT * FROM vendors WHERE is_active=true';
  const params = [];
  if (category) { sql += ' AND category=%s'; params.push(category); }
  return query(sql + ' ORDER BY name', params);
});

route('post', '/api/vendors', { model: 'Vendor', status: 201 }, async ({ body: d }) => {
  const row = await execute('INSERT INTO vendors (name,contact_person,phone,email,address,category,notes) VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id',
    [d.name, d.contact_person, d.phone, d.email, d.address, d.category, d.notes]);
  return { id: row.id, message: 'Vendor created' };
});

route('put', '/api/vendors/:vid', { model: 'Vendor' }, async ({ req, body: d }) => {
  const vid = pInt(req, 'vid');
  await execute('UPDATE vendors SET name=%s,contact_person=%s,phone=%s,email=%s,address=%s,category=%s,notes=%s,updated_at=NOW() WHERE id=%s',
    [d.name, d.contact_person, d.phone, d.email, d.address, d.category, d.notes, vid]);
  return { message: 'Updated' };
});

route('delete', '/api/vendors/:vid', async ({ req }) => {
  const vid = pInt(req, 'vid');
  await execute('UPDATE vendors SET is_active=false WHERE id=%s', [vid]);
  return { message: 'Deactivated' };
});

// ── Projects ─────────────────────────────────────────────────────────────────
route('get', '/api/projects', async () => query('SELECT * FROM projects ORDER BY is_active DESC,name'));

route('post', '/api/projects', { model: 'Project', status: 201 }, async ({ body: d }) => {
  const row = await execute('INSERT INTO projects (code,name,description,start_date,end_date) VALUES (%s,%s,%s,%s,%s) RETURNING id',
    [d.code, d.name, d.description, d.start_date, d.end_date]);
  return { id: row.id, message: 'Project created' };
});

route('put', '/api/projects/:pid', { model: 'Project' }, async ({ req, body: d }) => {
  const pid = pInt(req, 'pid');
  await execute('UPDATE projects SET code=%s,name=%s,description=%s,start_date=%s,end_date=%s WHERE id=%s',
    [d.code, d.name, d.description, d.start_date, d.end_date, pid]);
  return { message: 'Updated' };
});

// ── Users (admin) ────────────────────────────────────────────────────────────
route('get', '/api/users', { auth: 'admin' }, async () =>
  query('SELECT id,username,email,first_name,last_name,role,is_active,last_login,created_at FROM users ORDER BY first_name'));

route('get', '/api/audit-log', { auth: 'admin' }, async ({ req }) => {
  const table = qStr(req, 'table'), action = qStr(req, 'action'), user_id = qInt(req, 'user_id');
  const date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to'), limit = qInt(req, 'limit', 100);
  let sql = `SELECT a.*, u.username, u.first_name, u.last_name
           FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE 1=1`;
  const params = [];
  if (table) { sql += ' AND a.table_name=%s'; params.push(table); }
  if (action) { sql += ' AND a.action=%s'; params.push(action); }
  if (user_id) { sql += ' AND a.user_id=%s'; params.push(user_id); }
  if (date_from) { sql += ' AND a.created_at>=%s'; params.push(date_from); }
  if (date_to) { sql += ' AND a.created_at<=%s'; params.push(normDateTo(date_to)); }
  sql += ' ORDER BY a.created_at DESC LIMIT %s'; params.push(limit);
  const rows = await query(sql, params);
  if (my) {
    for (const r of rows) for (const k of ['old_values', 'new_values']) {
      if (typeof r[k] === 'string') { try { r[k] = my.jsonbOrder(JSON.parse(r[k])); } catch (_) { /* leave as text */ } }
    }
  }
  return rows;
});

route('post', '/api/users', { auth: 'admin', model: 'User', status: 201 }, async ({ body: d }) => {
  const pw = await bcrypt.hash(d.password, 12);
  const row = await execute('INSERT INTO users (username,email,password_hash,first_name,last_name,role) VALUES (%s,%s,%s,%s,%s,%s) RETURNING id',
    [d.username, d.email, pw, d.first_name, d.last_name, d.role]);
  return { id: row.id, message: 'User created' };
});

route('put', '/api/users/:uid/toggle', { auth: 'admin' }, async ({ req }) => {
  const uid = pInt(req, 'uid');
  await execute('UPDATE users SET is_active=NOT is_active WHERE id=%s', [uid]);
  return { message: 'Toggled' };
});

route('put', '/api/users/:uid/password', { auth: 'admin', model: 'PasswordChange' }, async ({ req, body: d }) => {
  const uid = pInt(req, 'uid');
  if (!d.password || d.password.length < 6) throw new HTTPError(400, 'Password must be at least 6 characters');
  const pw = await bcrypt.hash(d.password, 12);
  await execute('UPDATE users SET password_hash=%s WHERE id=%s', [pw, uid]);
  return { message: 'Password updated' };
});

// ── Photo upload (stored as base64 data URL, max 2MB) ───────────────────────
async function savePhoto(table, id, file) {
  if (!file) throw new HTTPError(422, [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null }]);
  if (file.size > 2000000) throw new HTTPError(400, 'Photo must be under 2MB');
  const b64 = `data:${file.mimetype};base64,` + file.buffer.toString('base64');
  await execute(`UPDATE ${table} SET photo_url=%s, updated_at=NOW() WHERE id=%s`, [b64, id]);
  return { message: 'Photo uploaded', photo_url: b64 };
}
route('post', '/api/vehicles/:vid/photo', { upload: true }, async ({ req }) => savePhoto('vehicles', pInt(req, 'vid'), req.file));
route('post', '/api/drivers/:did/photo', { upload: true }, async ({ req }) => savePhoto('drivers', pInt(req, 'did'), req.file));

// ── Lookups ──────────────────────────────────────────────────────────────────
route('get', '/api/lookups', async () => ({
  fuel_types: await query('SELECT * FROM fuel_types ORDER BY name'),
  departments: await query('SELECT * FROM departments ORDER BY name'),
  vehicle_types: await query('SELECT * FROM vehicle_types ORDER BY name'),
  vehicle_groups: await query('SELECT * FROM vehicle_groups ORDER BY name'),
  maintenance_types: await query('SELECT * FROM maintenance_types WHERE is_active=true ORDER BY name'),
  vendors: await query('SELECT id,name,category FROM vendors WHERE is_active=true ORDER BY name'),
  projects: await query('SELECT id,code,name FROM projects WHERE is_active=true ORDER BY name'),
  fuel_cards: await query('SELECT fc.id,fc.card_number,fc.card_type,v.unit_number FROM fuel_cards fc LEFT JOIN vehicles v ON v.id=fc.vehicle_id WHERE fc.is_active=true ORDER BY fc.card_number'),
  drivers: await query('SELECT id,employee_number,first_name,last_name FROM drivers WHERE is_active=true ORDER BY last_name'),
  vehicles: await query('SELECT id,unit_number,registration,make,model,photo_url FROM vehicles WHERE is_active=true ORDER BY unit_number'),
  driver_categories: await query('SELECT * FROM driver_categories ORDER BY name'),
  service_types: await query('SELECT * FROM service_types ORDER BY name'),
}));

// ── Reports ──────────────────────────────────────────────────────────────────
// Optional date_from / date_to filter for a report column
function rptPeriod(req, col) {
  const a = qStr(req, 'date_from'), b = qStr(req, 'date_to');
  let sql = ''; const params = [];
  if (a) { sql += ` AND ${col}>=%s`; params.push(a); }
  if (b) { sql += ` AND ${col}<=%s`; params.push(normDateTo(b)); }
  return [sql, params];
}

route('get', '/api/reports/vehicles', async ({ req }) => {
  const [fSql, fP] = rptPeriod(req, 'ft.transaction_date'), [mSql, mP] = rptPeriod(req, 'mr.service_date');
  return query(`
        SELECT v.unit_number,v.registration,v.make,v.model,v.year,
               d.name AS department,vg.name AS grp,
               v.insurance_expiry,v.roadworthy_expiry,v.current_odometer,
               COALESCE((SELECT SUM(ft.total_cost) FROM fuel_transactions ft WHERE ft.vehicle_id=v.id AND ft.transaction_type='purchase'` + fSql + `),0) AS total_fuel_cost,
               COALESCE((SELECT SUM(mr.total_cost) FROM maintenance_records mr WHERE mr.vehicle_id=v.id` + mSql + `),0) AS total_maint_cost,
               COALESCE(v.insurance_cost,0) AS insurance_cost,
               COALESCE(v.roadworthy_cost,0) AS roadworthy_cost
        FROM vehicles v LEFT JOIN departments d ON d.id=v.department_id
        LEFT JOIN vehicle_groups vg ON vg.id=v.group_id
        WHERE v.is_active=true
    `, [...fP, ...mP]).then(rows => rows.map(r => ({ ...r,
      total_cost: num(r.total_fuel_cost) + num(r.total_maint_cost) + num(r.insurance_cost) + num(r.roadworthy_cost) }))
      .sort((a, b) => b.total_cost - a.total_cost));
});

route('get', '/api/reports/fuel', async ({ req }) => {
  const date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to');
  const vehicle_id = qInt(req, 'vehicle_id'), project_id = qInt(req, 'project_id');
  let sql = `SELECT ft.transaction_date,v.unit_number,v.registration,
           d.first_name||' '||d.last_name AS driver,vn.name AS station,
           ft.location,ft2.name AS fuel_type,ft.litres,ft.cost_per_litre,ft.total_cost,
           ft.odometer_start,ft.odometer_end,
           ft.reference,p.name AS project,fc.card_number
           FROM fuel_transactions ft JOIN vehicles v ON v.id=ft.vehicle_id
           LEFT JOIN drivers d ON d.id=ft.driver_id LEFT JOIN vendors vn ON vn.id=ft.vendor_id
           LEFT JOIN fuel_types ft2 ON ft2.id=ft.fuel_type_id
           LEFT JOIN projects p ON p.id=ft.project_id LEFT JOIN fuel_cards fc ON fc.id=ft.fuel_card_id
           WHERE ft.transaction_type='purchase'`;
  const params = [];
  if (date_from) { sql += ' AND ft.transaction_date>=%s'; params.push(date_from); }
  if (date_to) { sql += ' AND ft.transaction_date<=%s'; params.push(normDateTo(date_to)); }
  if (vehicle_id) { sql += ' AND ft.vehicle_id=%s'; params.push(vehicle_id); }
  if (project_id) { sql += ' AND ft.project_id=%s'; params.push(project_id); }
  return query(sql + ' ORDER BY v.registration,v.unit_number,ft.transaction_date', params);
});

route('get', '/api/reports/personnel', async ({ req }) => {
  const [tSql, tP] = rptPeriod(req, 't.trip_date');
  return query(`
        SELECT d.employee_number,d.first_name,d.last_name,d.job_title,dep.name AS department,
               d.phone,d.licence_expiry,d.health_expiry,
               (SELECT COUNT(*) FROM trips t WHERE t.driver_id=d.id` + tSql + `) AS total_trips,
               COALESCE((SELECT SUM(t.distance) FROM trips t WHERE t.driver_id=d.id` + tSql + `),0) AS total_km
        FROM drivers d LEFT JOIN departments dep ON dep.id=d.department_id
        WHERE d.is_active=true ORDER BY d.last_name
    `, [...tP, ...tP]);
});

route('get', '/api/reports/vendors', async ({ req }) => {
  const [fSql, fP] = rptPeriod(req, 'ft.transaction_date'), [mSql, mP] = rptPeriod(req, 'mr.service_date');
  const rows = await query(`
        SELECT vn.name,vn.category,vn.phone,vn.address,
               COALESCE((SELECT SUM(ft.total_cost) FROM fuel_transactions ft WHERE ft.vendor_id=vn.id` + fSql + `),0) AS fuel_spend,
               COALESCE((SELECT SUM(mr.total_cost) FROM maintenance_records mr WHERE mr.vendor_id=vn.id` + mSql + `),0) AS maint_spend
        FROM vendors vn WHERE vn.is_active=true
    `, [...fP, ...mP]);
  return rows.map(r => ({ ...r, total_spend: num(r.fuel_spend) + num(r.maint_spend) })).sort((a, b) => b.total_spend - a.total_spend);
});

route('get', '/api/reports/project-costs', async ({ req }) => {
  // Each figure comes from its own sub-query, so fuel is not counted once per trip
  const [fSql, fP] = rptPeriod(req, 'ft.transaction_date'), [mSql, mP] = rptPeriod(req, 'mr.service_date'), [tSql, tP] = rptPeriod(req, 't.trip_date');
  return query(`
        SELECT p.code,p.name,
               COALESCE((SELECT SUM(ft.total_cost) FROM fuel_transactions ft WHERE ft.project_id=p.id AND ft.transaction_type='purchase'` + fSql + `),0) AS fuel_cost,
               COALESCE((SELECT SUM(mr.total_cost) FROM maintenance_records mr WHERE mr.project_id=p.id` + mSql + `),0) AS maint_cost,
               (SELECT COUNT(DISTINCT ft.vehicle_id) FROM fuel_transactions ft WHERE ft.project_id=p.id` + fSql + `) AS vehicles_used,
               (SELECT COUNT(*) FROM trips t WHERE t.project_id=p.id` + tSql + `) AS trips
        FROM projects p ORDER BY fuel_cost DESC
    `, [...fP, ...mP, ...fP, ...tP]);
});

function expiryReport(rows, status) {
  rows.sort((a, b) => {
    const ka = a.days_to_expiry !== null && a.days_to_expiry !== undefined ? a.days_to_expiry : 99999;
    const kb = b.days_to_expiry !== null && b.days_to_expiry !== undefined ? b.days_to_expiry : 99999;
    return ka - kb;
  });
  const result = [];
  for (const r of rows) {
    let d = r.days_to_expiry;
    d = d !== null && d !== undefined ? parseInt(d, 10) : null;
    let st;
    if (d === null) st = 'unknown';
    else if (d < 0) st = 'expired';
    else if (d <= 30) st = 'expiring';
    else st = 'valid';
    r.expiry_status = st;
    if (status && st !== status) continue;
    result.push(r);
  }
  const total_cost = result.reduce((a, r) => a + num(r.cost), 0);
  return {
    records: result,
    summary: {
      total_records: result.length, total_cost,
      expired: result.filter(r => r.expiry_status === 'expired').length,
      expiring: result.filter(r => r.expiry_status === 'expiring').length,
      valid: result.filter(r => r.expiry_status === 'valid').length,
    },
  };
}

route('get', '/api/reports/insurance', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), status = qStr(req, 'status');
  let sql = `SELECT ir.id,ir.policy_number,ir.start_date,ir.expiry_date,ir.cost,ir.notes,ir.vehicle_id,
           v.unit_number,v.registration,v.make,v.model,vn.name AS vendor_name,p.name AS project_name,
           (ir.expiry_date - CURRENT_DATE) AS days_to_expiry
           FROM insurance_records ir JOIN vehicles v ON v.id=ir.vehicle_id
           LEFT JOIN vendors vn ON vn.id=ir.vendor_id LEFT JOIN projects p ON p.id=ir.project_id
           WHERE v.is_active=true`;
  const params = [];
  if (vehicle_id) { sql += ' AND ir.vehicle_id=%s'; params.push(vehicle_id); }
  const rows = await query(sql + ' ORDER BY ir.expiry_date ASC', params);
  const covered = new Set(rows.map(r => r.vehicle_id));
  let vsql = `SELECT NULL AS id,v.insurance_policy AS policy_number,NULL AS start_date,
            v.insurance_expiry AS expiry_date,v.insurance_cost AS cost,NULL AS notes,v.id AS vehicle_id,
            v.unit_number,v.registration,v.make,v.model,vn.name AS vendor_name,NULL AS project_name,
            (v.insurance_expiry - CURRENT_DATE) AS days_to_expiry
            FROM vehicles v LEFT JOIN vendors vn ON vn.id=v.insurance_vendor_id
            WHERE v.is_active=true AND v.insurance_expiry IS NOT NULL`;
  const vparams = [];
  if (vehicle_id) { vsql += ' AND v.id=%s'; vparams.push(vehicle_id); }
  for (const vr of await query(vsql, vparams)) if (!covered.has(vr.vehicle_id)) rows.push(vr);
  return expiryReport(rows, status);
});

route('get', '/api/reports/roadworthy', async ({ req }) => {
  const vehicle_id = qInt(req, 'vehicle_id'), status = qStr(req, 'status');
  let sql = `SELECT rr.id,rr.certificate_number,rr.issue_date,rr.expiry_date,rr.cost,rr.notes,rr.vehicle_id,
           v.unit_number,v.registration,v.make,v.model,vn.name AS vendor_name,p.name AS project_name,
           (rr.expiry_date - CURRENT_DATE) AS days_to_expiry
           FROM roadworthy_records rr JOIN vehicles v ON v.id=rr.vehicle_id
           LEFT JOIN vendors vn ON vn.id=rr.vendor_id LEFT JOIN projects p ON p.id=rr.project_id
           WHERE v.is_active=true`;
  const params = [];
  if (vehicle_id) { sql += ' AND rr.vehicle_id=%s'; params.push(vehicle_id); }
  const rows = await query(sql + ' ORDER BY rr.expiry_date ASC', params);
  const covered = new Set(rows.map(r => r.vehicle_id));
  let vsql = `SELECT NULL AS id,v.roadworthy_number AS certificate_number,NULL AS issue_date,
            v.roadworthy_expiry AS expiry_date,v.roadworthy_cost AS cost,NULL AS notes,v.id AS vehicle_id,
            v.unit_number,v.registration,v.make,v.model,NULL AS vendor_name,NULL AS project_name,
            (v.roadworthy_expiry - CURRENT_DATE) AS days_to_expiry
            FROM vehicles v WHERE v.is_active=true AND v.roadworthy_expiry IS NOT NULL`;
  const vparams = [];
  if (vehicle_id) { vsql += ' AND v.id=%s'; vparams.push(vehicle_id); }
  for (const vr of await query(vsql, vparams)) if (!covered.has(vr.vehicle_id)) rows.push(vr);
  return expiryReport(rows, status);
});

// ── Settings ─────────────────────────────────────────────────────────────────
route('get', '/api/settings', async () => {
  const rows = await query('SELECT setting_key, setting_value, description FROM reminder_settings ORDER BY setting_key');
  const out = {};
  for (const r of rows) out[r.setting_key] = { value: r.setting_value, description: r.description };
  return out;
});

route('put', '/api/settings/:key', { model: 'SettingUpdate' }, async ({ req, body: d }) => {
  await execute('UPDATE reminder_settings SET setting_value=%s, updated_at=NOW() WHERE setting_key=%s', [d.value, req.params.key]);
  return { message: 'Updated' };
});

// ── Lookup management ────────────────────────────────────────────────────────
route('get', '/api/driver-categories', async () => query('SELECT * FROM driver_categories ORDER BY name'));
route('post', '/api/driver-categories', { model: 'Lookup', status: 201 }, async ({ body: d }) => {
  const row = await execute('INSERT INTO driver_categories (name) VALUES (%s) RETURNING id', [d.name]);
  return { id: row.id, message: 'Created' };
});
route('delete', '/api/driver-categories/:cid', async ({ req }) => {
  await execute('DELETE FROM driver_categories WHERE id=%s', [pInt(req, 'cid')]);
  return { message: 'Deleted' };
});
route('get', '/api/service-types', async () => query('SELECT * FROM service_types ORDER BY name'));
route('post', '/api/service-types', { model: 'Lookup', status: 201 }, async ({ body: d }) => {
  const row = await execute('INSERT INTO service_types (name) VALUES (%s) RETURNING id', [d.name]);
  return { id: row.id, message: 'Created' };
});
route('delete', '/api/service-types/:sid', async ({ req }) => {
  await execute('DELETE FROM service_types WHERE id=%s', [pInt(req, 'sid')]);
  return { message: 'Deleted' };
});

// ── Fuel card balance ────────────────────────────────────────────────────────
route('post', '/api/fuel-cards/:cid/topup', { model: 'CardTopup' }, async ({ req, body: d, user }) => {
  const cid = pInt(req, 'cid');
  const dt = d.topup_date || nowIsoLocal();
  await transaction(async cur => {
    await cur.execute('UPDATE fuel_cards SET current_balance = current_balance + %s, updated_at=NOW() WHERE id=%s', [d.amount, cid]);
    await cur.execute(`INSERT INTO fuel_transactions (transaction_date, transaction_type, fuel_card_id, total_cost, litres, reference, created_by)
                   VALUES (%s, 'topup', %s, %s, 1, %s, %s)`,
    [dt, cid, d.amount, d.reference || `Top-up GH₵${pyFloatStr(d.amount)}`, `user_${user.id}`]);
  });
  const card = await queryOne('SELECT * FROM fuel_cards WHERE id=%s', [cid]);
  await checkCardBalance(card);
  await auditLog('fuel_cards', cid, 'TOPUP', null, { amount: d.amount, reference: d.reference }, user.id);
  return { message: 'Card topped up' };
});

route('put', '/api/fuel-cards/:cid/threshold', { model: 'CardThreshold' }, async ({ req, body: d }) => {
  await execute('UPDATE fuel_cards SET balance_threshold=%s WHERE id=%s', [d.balance_threshold, pInt(req, 'cid')]);
  return { message: 'Threshold updated' };
});

// Python prints floats like 500.0; JS prints 500
function pyFloatStr(x) { return Number.isInteger(x) ? x.toFixed(1) : String(x); }

async function checkCardBalance(card) {
  if (!card) return;
  const bal = num(card.current_balance);
  const threshold = parseFloat(card.balance_threshold || 500) || 500;
  await execute("DELETE FROM reminders WHERE reference=%s AND reminder_type='fuel_card'", [`card_${card.id}`]);
  if (bal <= threshold) {
    const pri = bal <= 0 ? 'critical' : bal <= threshold * 0.5 ? 'high' : 'medium';
    await execute(`INSERT INTO reminders (reminder_type, title, priority, reference)
                   VALUES ('fuel_card', %s, %s, %s)`,
    [`Low balance on card ${card.card_number} — GH₵${bal.toFixed(2)} remaining`, pri, `card_${card.id}`]);
  }
}

route('get', '/api/fuel-cards/:cid/statement', async ({ req }) => {
  const cid = pInt(req, 'cid');
  const card = await queryOne(`SELECT fc.*, v.unit_number, v.registration, v.make, v.model,
                        d.first_name||' '||d.last_name AS driver_name
                        FROM fuel_cards fc LEFT JOIN vehicles v ON v.id=fc.vehicle_id
                        LEFT JOIN drivers d ON d.id=fc.driver_id WHERE fc.id=%s`, [cid]);
  const txns = await query(`SELECT ft.*, v.unit_number, v.registration,
                    d.first_name||' '||d.last_name AS driver_name,
                    vn.name AS vendor_name, p.name AS project_name,
                    fc_from.card_number AS from_card_number,
                    fc_to.card_number AS to_card_number,
                    CASE
                        WHEN ft.transaction_type='transfer' AND ft.transfer_to_card_id=%s THEN 'transfer_in'
                        WHEN ft.transaction_type='transfer' AND ft.fuel_card_id=%s THEN 'transfer_out'
                        ELSE ft.transaction_type
                    END AS display_type
                    FROM fuel_transactions ft
                    LEFT JOIN vehicles v ON v.id=ft.vehicle_id
                    LEFT JOIN drivers d ON d.id=ft.driver_id
                    LEFT JOIN vendors vn ON vn.id=ft.vendor_id
                    LEFT JOIN projects p ON p.id=ft.project_id
                    LEFT JOIN fuel_cards fc_from ON fc_from.id=ft.fuel_card_id
                    LEFT JOIN fuel_cards fc_to ON fc_to.id=ft.transfer_to_card_id
                    WHERE ft.fuel_card_id=%s OR ft.transfer_to_card_id=%s
                    ORDER BY ft.transaction_date, ft.id`, [cid, cid, cid, cid]);
  if (!card) throw new Error('card not found'); // Python raised AttributeError -> 500
  const topups = txns.filter(t => t.transaction_type === 'topup').reduce((a, t) => a + num(t.total_cost), 0);
  const expenses = txns.filter(t => t.transaction_type === 'purchase').reduce((a, t) => a + num(t.total_cost), 0);
  return { card, transactions: txns, summary: { topups, expenses, balance: num(card.current_balance), initial_balance: num(card.initial_balance) } };
});

route('get', '/api/reports/fuel-cards', async ({ req }) => {
  const date_from = qStr(req, 'date_from'), date_to = qStr(req, 'date_to');
  let periodFilter = ''; const periodParams = [];
  if (date_from) { periodFilter += ' AND transaction_date>=%s'; periodParams.push(date_from); }
  if (date_to) { periodFilter += ' AND transaction_date<=%s'; periodParams.push(normDateTo(date_to)); }
  let uptoFilter = ''; const uptoParams = [];
  if (date_to) { uptoFilter = ' AND transaction_date<=%s'; uptoParams.push(normDateTo(date_to)); }
  const allParams = [];
  for (let i = 0; i < 4; i++) allParams.push(...periodParams);
  for (let i = 0; i < 4; i++) allParams.push(...uptoParams);
  const cards = await query(`SELECT fc.*, v.unit_number, v.registration, v.make, v.model,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='topup'` + periodFilter + `),0) AS total_topups,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='purchase'` + periodFilter + `),0) AS total_expenses,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='transfer'` + periodFilter + `),0) AS total_transfers_out,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE transfer_to_card_id=fc.id AND transaction_type='transfer'` + periodFilter + `),0) AS total_transfers_in,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='topup'` + uptoFilter + `),0) AS cum_topups,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='purchase'` + uptoFilter + `),0) AS cum_purchases,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='transfer'` + uptoFilter + `),0) AS cum_transfers_out,
                     COALESCE((SELECT SUM(total_cost) FROM fuel_transactions WHERE transfer_to_card_id=fc.id AND transaction_type='transfer'` + uptoFilter + `),0) AS cum_transfers_in,
                     (SELECT MAX(transaction_date) FROM fuel_transactions WHERE fuel_card_id=fc.id AND transaction_type='purchase') AS last_used
                     FROM fuel_cards fc LEFT JOIN vehicles v ON v.id=fc.vehicle_id
                     WHERE fc.is_active=true ORDER BY fc.card_number`, allParams);
  for (const c of cards) {
    if (!date_to) c.period_end_balance = num(c.current_balance);
    else c.period_end_balance = num(c.initial_balance) + num(c.cum_topups) - num(c.cum_purchases) - num(c.cum_transfers_out) + num(c.cum_transfers_in);
  }
  const total_balance = cards.reduce((a, c) => a + num(c.period_end_balance), 0);
  const total_topups = cards.reduce((a, c) => a + num(c.total_topups), 0);
  const total_expenses = cards.reduce((a, c) => a + num(c.total_expenses), 0);
  return { cards, summary: { total_balance, total_topups, total_expenses } };
});

// ── Additions: backups, TripDesk sync, Fuel Watch, vehicle usage (see features.js) ──
features = require('./features')({
  app, route, query, queryOne, execute, HTTPError, qStr, qInt, pInt, num, round2, auditLog,
  dialect: DIALECT, mysqlConfig: MYSQL_CFG, dbReady, env: process.env,
});

// ── Health check (new; handy for Hostinger) ──────────────────────────────────
app.get('/healthz', async (req, res) => {
  try { await dbReady; if (my) await my.ping(); else await pool.query('SELECT 1'); res.json({ ok: true }); } catch (e) { res.status(503).json({ ok: false }); }
});

// Which database is in use, and (on MySQL) whether every table has the same row count as Supabase
route('get', '/api/db-status', { auth: 'admin' }, async () => {
  const out = { database: DIALECT };
  if (my && /^postgres/i.test(DATABASE_URL)) {
    try { out.compare_with_supabase = await mysqlDb.compareCounts(my, pool); } catch (e) { out.compare_error = e.message; }
  }
  if (migrationError) out.migration_error = migrationError;
  return out;
});

// ── 404 / errors in FastAPI's shape ──────────────────────────────────────────
app.use((req, res) => res.status(404).json({ detail: 'Not Found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof HTTPError) {
    if (err.status === 401 && err.detail === 'Not authenticated') res.set('WWW-Authenticate', 'Bearer');
    return res.status(err.status).json({ detail: err.detail });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(422).json({ detail: [{ type: 'json_invalid', loc: ['body', 1], msg: 'JSON decode error', input: {} }] });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ detail: 'Photo must be under 2MB' });
  console.error('[ERROR]', req.method, req.originalUrl, err && err.stack ? err.stack : err);
  res.status(500).type('text/plain').send('Internal Server Error');
});

if (require.main === module || !process.env.FLEET_NO_LISTEN) {
  dbReady.catch(() => {});
  app.listen(PORT, () => console.log(`THP Ghana Fleet API listening on port ${PORT}`));
}

module.exports = { app, pool };
