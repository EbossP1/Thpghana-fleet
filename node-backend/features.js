// Fleet additions (Dec 2026): database backup export, TripDesk mileage sync,
// Fuel Watch (fuel buying checks + driver scorecard), vehicle usage and service-by-km.
// Everything here runs on the server. The browser only ever receives fleet data it
// already shows elsewhere; TripDesk keys and staff details never leave the server.
const crypto = require('crypto');
const zlib = require('zlib');

module.exports = function registerFeatures(ctx) {
  const { app, route, query, queryOne, execute, HTTPError, qStr, qInt, pInt, num, round2,
    auditLog, dialect, mysqlConfig, dbReady, env } = ctx;

  // ── Tables these features need (created on start if missing) ──────────────
  async function ensureFeatureSchema() {
    await dbReady;
    if (dialect === 'mysql') {
      await execute(`CREATE TABLE IF NOT EXISTS fuel_flag_reviews (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transaction_id INT NOT NULL,
        rule VARCHAR(40) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'explained',
        note LONGTEXT,
        reviewed_by INT,
        reviewed_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
        UNIQUE KEY uq_flag (transaction_id, rule)
      ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
      const cols = await query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='trips'");
      const have = new Set(cols.map(r => r.c || r.C || r.COLUMN_NAME));
      if (!have.has('tripdesk_id')) await execute('ALTER TABLE trips ADD COLUMN tripdesk_id VARCHAR(64) NULL, ADD UNIQUE KEY uq_trips_tripdesk (tripdesk_id)');
    } else {
      await execute(`CREATE TABLE IF NOT EXISTS fuel_flag_reviews (
        id SERIAL PRIMARY KEY, transaction_id INT NOT NULL, rule VARCHAR(40) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'explained', note TEXT, reviewed_by INT,
        reviewed_at TIMESTAMP DEFAULT NOW(), UNIQUE (transaction_id, rule))`);
      await execute('ALTER TABLE trips ADD COLUMN IF NOT EXISTS tripdesk_id VARCHAR(64) UNIQUE');
    }
  }
  const schemaReady = ensureFeatureSchema().catch(e => { console.error('[FEATURES SCHEMA]', e.message); });

  // ── Settings with defaults (stored in reminder_settings so admins can change them) ──
  const DEFAULT_SETTINGS = {
    service_km_warning: ['1000', 'Warn this many km before a service is due by odometer'],
    fuel_watch_economy_drop_pct: ['25', 'Flag a fill when km per litre is this % below the vehicle\'s usual'],
    fuel_watch_price_diff_pct: ['15', 'Flag a fill when price per litre is this % away from that month\'s usual price'],
    fuel_watch_min_km_between_fills: ['50', 'Flag two fills of the same vehicle fewer than this many km apart'],
    fuel_watch_card_checks: ['1', 'Flag a card used on a vehicle or by a driver it is not assigned to (1 = on, 0 = off)'],
  };
  async function ensureSettings() {
    await schemaReady;
    for (const [k, [v, desc]] of Object.entries(DEFAULT_SETTINGS)) {
      const r = await queryOne('SELECT id FROM reminder_settings WHERE setting_key=%s', [k]);
      if (!r) await execute('INSERT INTO reminder_settings (setting_key, setting_value, description) VALUES (%s,%s,%s)', [k, v, desc]);
    }
  }
  const settingsReady = ensureSettings().catch(e => console.error('[FEATURES SETTINGS]', e.message));
  async function setting(key) {
    const r = await queryOne('SELECT setting_value FROM reminder_settings WHERE setting_key=%s', [key]);
    const v = parseFloat(r ? r.setting_value : DEFAULT_SETTINGS[key][0]);
    return Number.isFinite(v) ? v : parseFloat(DEFAULT_SETTINGS[key][0]);
  }

  const ready = Promise.all([schemaReady, settingsReady]);
  app.use(['/api/fuel-watch', '/api/vehicle-usage', '/api/tripdesk'], (req, res, next) => { ready.then(() => next(), next); });

  // ════════════════════════════════════════════════════════════════════════════
  // 1. BACKUP EXPORT  (called by the nightly GitHub Action with a secret token)
  // ════════════════════════════════════════════════════════════════════════════
  function tokenOk(given) {
    const want = env.BACKUP_TOKEN || '';
    if (want.length < 24 || typeof given !== 'string') return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(want).digest();
    return crypto.timingSafeEqual(a, b);
  }

  async function writeMysqlDump(out) {
    const mysql = require('mysql2/promise');
    const conn = await mysql.createConnection({
      ...mysqlConfig, charset: 'utf8mb4', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      decimalNumbers: false,
    });
    try {
      await conn.query("SET SESSION time_zone='+00:00'");
      await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
      const [tblRows] = await conn.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE' ORDER BY table_name");
      const tables = tblRows.map(r => r.t || r.T || r.TABLE_NAME);
      out(`-- THP Ghana Fleet database backup\n-- Created ${new Date().toISOString()} (UTC)\n-- Tables: ${tables.length}\n`);
      out('-- Restore: import this file into an EMPTY database (phpMyAdmin > Import, or: mysql dbname < file.sql)\n');
      out('SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET time_zone=\'+00:00\';\n\n');
      const counts = {};
      for (const t of tables) {
        const [[cr]] = await conn.query('SHOW CREATE TABLE ??', [t]);
        out(`DROP TABLE IF EXISTS \`${t}\`;\n${cr['Create Table']};\n\n`);
        const [colRows] = await conn.query("SELECT column_name AS c, extra AS e FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? ORDER BY ordinal_position", [t]);
        const cols = colRows.filter(c => !/GENERATED/i.test(c.e || c.E || '')).map(c => c.c || c.C);
        const colList = cols.map(c => '`' + c + '`').join(',');
        let lastId = 0, n = 0;
        const hasId = cols.includes('id');
        for (;;) {
          const [rows] = hasId
            ? await conn.query(`SELECT ${colList} FROM \`${t}\` WHERE id > ? ORDER BY id LIMIT 200`, [lastId])
            : await conn.query(`SELECT ${colList} FROM \`${t}\` LIMIT 200 OFFSET ${n}`);
          if (!rows.length) break;
          const values = rows.map(r => '(' + cols.map(c => conn.escape(r[c])).join(',') + ')').join(',\n');
          out(`INSERT INTO \`${t}\` (${colList}) VALUES\n${values};\n`);
          n += rows.length;
          if (hasId) lastId = rows[rows.length - 1].id;
          if (rows.length < 200) break;
        }
        counts[t] = n;
        out('\n');
      }
      await conn.query('COMMIT');
      out('SET FOREIGN_KEY_CHECKS=1;\n');
      out(`-- Row counts: ${JSON.stringify(counts)}\n-- END OF BACKUP\n`);
      return counts;
    } finally { await conn.end(); }
  }

  app.get('/api/backup/export', async (req, res) => {
    if (!tokenOk(req.get('x-backup-token'))) return res.status(404).json({ detail: 'Not Found' });
    if (dialect !== 'mysql') return res.status(501).json({ detail: 'Backup export needs the MySQL database' });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="fleet-${stamp}.sql.gz"`);
    res.setHeader('Cache-Control', 'no-store');
    const gz = zlib.createGzip();
    gz.pipe(res);
    try {
      const counts = await writeMysqlDump(s => gz.write(s));
      gz.end();
      console.log('[BACKUP] export done', JSON.stringify(counts));
    } catch (e) {
      console.error('[BACKUP] export failed', e.message);
      gz.write('\n-- BACKUP FAILED: ' + String(e.message).replace(/\n/g, ' ') + '\n');
      gz.end();
    }
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 2. TRIPDESK MILEAGE SYNC  (TripDesk → fleet trips, one way, server side only)
  // ════════════════════════════════════════════════════════════════════════════
  const TD_URL = (env.TRIPDESK_SUPABASE_URL || '').replace(/\/+$/, '');
  const TD_KEY = env.TRIPDESK_SUPABASE_KEY || '';
  const tdConfigured = () => !!(TD_URL && TD_KEY && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(TD_URL + "/"));
  // Only these trip columns are ever requested from TripDesk: no staff, emails or phone numbers.
  const TD_TRIP_COLS = 'id,vehicle,driver,driver_id,project,purpose,stops,dep_date,ret_date,status,odo_start,odo_end,trip_ended_at';
  const SKIP_STATUS = new Set(['cancelled', 'rejected']);
  const MAX_TRIP_KM = 5000;
  let tdState = { last_run: null, last_ok: null, running: false, result: null, error: null };

  const normPlate = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const normName = s => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-zÀ-ɏ ]/g, ' ').replace(/\s+/g, ' ').trim();
  function plateOf(vehicleText) {
    const s = String(vehicleText || '');
    const first = s.split(/\s+[—–-]\s+/)[0];
    return normPlate(first);
  }
  function parseStops(raw) {
    try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  const clip = (s, n) => (s == null ? null : String(s).slice(0, n));

  async function tdFetchTrips() {
    const url = `${TD_URL}/rest/v1/trips?select=${TD_TRIP_COLS}&odo_start=not.is.null&odo_end=not.is.null&order=dep_date.asc&limit=10000`;
    const r = await fetch(url, { headers: { apikey: TD_KEY, Authorization: 'Bearer ' + TD_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`TripDesk answered ${r.status}`);
    const rows = await r.json();
    if (!Array.isArray(rows)) throw new Error('TripDesk returned an unexpected answer');
    return rows;
  }

  async function runTripdeskSync(trigger) {
    if (!tdConfigured()) throw new HTTPError(400, 'TripDesk is not connected yet (TRIPDESK_SUPABASE_URL and TRIPDESK_SUPABASE_KEY are not set on the server)');
    if (tdState.running) throw new HTTPError(409, 'A TripDesk sync is already running');
    tdState.running = true; tdState.last_run = new Date().toISOString();
    try {
      const rows = await tdFetchTrips();
      const vehicles = await query('SELECT id, unit_number, registration, current_odometer FROM vehicles');
      const byPlate = new Map();
      for (const v of vehicles) {
        if (v.registration) byPlate.set(normPlate(v.registration), v);
        if (v.unit_number && !byPlate.has(normPlate(v.unit_number))) byPlate.set(normPlate(v.unit_number), v);
      }
      const drivers = await query('SELECT id, employee_number, first_name, last_name FROM drivers');
      const drvByEmp = new Map(drivers.filter(d => d.employee_number).map(d => [String(d.employee_number).trim().toUpperCase(), d]));
      const drvByName = new Map(drivers.map(d => [normName(`${d.first_name} ${d.last_name}`), d]));
      const projects = await query('SELECT id, code, name FROM projects');
      const projByKey = new Map();
      for (const p of projects) { projByKey.set(normName(p.name), p); if (p.code) projByKey.set(normName(p.code), p); }

      const res = { checked: rows.length, added: 0, updated: 0, unchanged: 0, skipped: 0, unmatched_vehicles: {}, odometers_updated: 0 };
      const maxOdo = new Map();
      for (const t of rows) {
        const start = parseInt(t.odo_start, 10), end = parseInt(t.odo_end, 10);
        if (SKIP_STATUS.has(String(t.status || '').toLowerCase()) || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > MAX_TRIP_KM) { res.skipped++; continue; }
        const plate = plateOf(t.vehicle);
        const v = byPlate.get(plate);
        if (!v) { const label = String(t.vehicle || '').split(/\s+[—–-]\s+/)[0].trim() || '(no vehicle)'; res.unmatched_vehicles[label] = (res.unmatched_vehicles[label] || 0) + 1; res.skipped++; continue; }
        const drv = drvByEmp.get(String(t.driver_id || '').trim().toUpperCase()) || drvByName.get(normName(t.driver));
        const proj = projByKey.get(normName(t.project));
        const stops = parseStops(t.stops);
        const origin = stops.length ? (stops[0].from || stops[0].origin || null) : null;
        const destination = stops.length ? (stops[0].to || stops[0].destination || null) : null;
        const notes = ['Imported from TripDesk'];
        if (!drv && t.driver) notes.push('Driver: ' + String(t.driver).replace(/\s+/g, ' ').trim());
        if (!proj && t.project) notes.push('Project: ' + t.project);
        const tripDate = String(t.dep_date || t.trip_ended_at || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate)) { res.skipped++; continue; }
        const vals = [v.id, drv ? drv.id : null, proj ? proj.id : null, tripDate, clip(origin, 200), clip(destination, 200),
          clip(t.purpose, 2000) || 'TripDesk trip', start, end, notes.join('. ')];
        const existing = await queryOne('SELECT id, vehicle_id, driver_id, project_id, trip_date, origin, destination, purpose, odometer_start, odometer_end, notes FROM trips WHERE tripdesk_id=%s', [String(t.id)]);
        if (!existing) {
          await execute(`INSERT INTO trips (vehicle_id,driver_id,project_id,trip_date,origin,destination,purpose,odometer_start,odometer_end,notes,passengers,tripdesk_id)
                         VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,0,%s)`, [...vals, String(t.id)]);
          res.added++;
        } else {
          const same = existing.vehicle_id === vals[0] && existing.driver_id === vals[1] && existing.project_id === vals[2] &&
            String(existing.trip_date).slice(0, 10) === vals[3] && existing.origin === vals[4] && existing.destination === vals[5] &&
            existing.purpose === vals[6] && existing.odometer_start === vals[7] && existing.odometer_end === vals[8] && existing.notes === vals[9];
          if (same) res.unchanged++;
          else {
            await execute(`UPDATE trips SET vehicle_id=%s,driver_id=%s,project_id=%s,trip_date=%s,origin=%s,destination=%s,purpose=%s,
                           odometer_start=%s,odometer_end=%s,notes=%s WHERE id=%s`, [...vals, existing.id]);
            res.updated++;
          }
        }
        if (!maxOdo.has(v.id) || maxOdo.get(v.id) < end) maxOdo.set(v.id, end);
      }
      for (const [vid, odo] of maxOdo) {
        const v = vehicles.find(x => x.id === vid);
        const cur = v ? (parseInt(v.current_odometer, 10) || 0) : 0;
        // Ignore a reading that jumps far past the fleet's figure (likely a typing error in TripDesk)
        if (v && cur < odo && (cur === 0 || odo - cur <= 20000)) {
          await execute('UPDATE vehicles SET current_odometer=%s, updated_at=NOW() WHERE id=%s AND (current_odometer IS NULL OR current_odometer<%s)', [odo, vid, odo]);
          res.odometers_updated++;
        }
      }
      tdState.result = res; tdState.error = null; tdState.last_ok = new Date().toISOString();
      console.log(`[TRIPDESK] sync (${trigger}) ${JSON.stringify(res)}`);
      return res;
    } catch (e) {
      tdState.error = e instanceof HTTPError ? e.detail : 'Could not read TripDesk: ' + e.message;
      console.error('[TRIPDESK] sync failed', e.message);
      throw e instanceof HTTPError ? e : new HTTPError(502, tdState.error);
    } finally { tdState.running = false; }
  }

  route('get', '/api/tripdesk/status', async () => {
    const r = await queryOne('SELECT COUNT(*) AS c, COALESCE(SUM(distance),0) AS km FROM trips WHERE tripdesk_id IS NOT NULL');
    return {
      configured: tdConfigured(), last_run: tdState.last_run, last_ok: tdState.last_ok, running: tdState.running,
      error: tdState.error, result: tdState.result, imported_trips: Number(r.c), imported_km: num(r.km), interval_minutes: 60,
    };
  });
  route('post', '/api/tripdesk/sync', { auth: 'admin' }, async ({ user }) => {
    const res = await runTripdeskSync('manual');
    await auditLog('trips', null, 'TRIPDESK_SYNC', null, { added: res.added, updated: res.updated, skipped: res.skipped }, user.id);
    return { message: 'TripDesk sync finished', ...res };
  });

  if (tdConfigured() && env.TRIPDESK_SYNC !== 'off') {
    const go = () => ready.then(() => runTripdeskSync('hourly')).catch(() => {});
    setTimeout(go, 90 * 1000).unref();
    setInterval(go, 60 * 60 * 1000).unref();
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 3. FUEL WATCH  (checks every fuel purchase; admins can mark a flag explained)
  // ════════════════════════════════════════════════════════════════════════════
  const RULES = {
    over_tank: 'More litres than the tank holds',
    odometer_back: 'Odometer lower than the last fill',
    odometer_same: 'Odometer unchanged since the last fill',
    too_soon: 'Filled again very soon after the last fill',
    low_economy: 'Km per litre well below this vehicle\'s usual',
    price_off: 'Price per litre unusual for that month',
    card_vehicle: 'Card used on a vehicle it is not assigned to',
    card_driver: 'Card used by a driver it is not assigned to',
  };
  const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const dayStr = s => String(s || '').slice(0, 10);
  function defaultFrom() { const d = new Date(); d.setUTCDate(d.getUTCDate() - 90); return d.toISOString().slice(0, 10); }

  async function fuelWatch(dateFrom, dateTo) {
    const [dropPct, pricePct, minKm, cardChecks] = [await setting('fuel_watch_economy_drop_pct'), await setting('fuel_watch_price_diff_pct'),
      await setting('fuel_watch_min_km_between_fills'), await setting('fuel_watch_card_checks')];
    const params = [];
    let upto = '';
    if (dateTo) { upto = ' AND ft.transaction_date<=%s'; params.push(dateTo + ' 23:59:59'); }
    const txs = await query(`SELECT ft.id, ft.transaction_date, ft.vehicle_id, ft.driver_id, ft.fuel_card_id, ft.litres, ft.cost_per_litre,
          ft.total_cost, ft.odometer_start, ft.odometer_end, ft.is_full_tank, ft.location, ft.invoice_number,
          v.unit_number, v.registration, v.tank_capacity,
          d.first_name, d.last_name, fc.card_number, fc.vehicle_id AS card_vehicle_id, fc.driver_id AS card_driver_id,
          vn.name AS vendor_name
        FROM fuel_transactions ft
        LEFT JOIN vehicles v ON v.id=ft.vehicle_id LEFT JOIN drivers d ON d.id=ft.driver_id
        LEFT JOIN fuel_cards fc ON fc.id=ft.fuel_card_id LEFT JOIN vendors vn ON vn.id=ft.vendor_id
        WHERE ft.transaction_type='purchase'` + upto + ' ORDER BY ft.transaction_date, ft.id', params);
    const reviews = await query('SELECT transaction_id, rule, status, note, reviewed_at FROM fuel_flag_reviews');
    const revMap = new Map(reviews.map(r => [`${r.transaction_id}|${r.rule}`, r]));

    // Price baseline: median price per litre per month across the fleet
    const priceOf = t => { const l = num(t.litres); return num(t.cost_per_litre) || (l > 0 ? num(t.total_cost) / l : 0); };
    const monthPrices = new Map();
    for (const t of txs) { const p = priceOf(t); if (p > 0) { const m = dayStr(t.transaction_date).slice(0, 7); if (!monthPrices.has(m)) monthPrices.set(m, []); monthPrices.get(m).push(p); } }
    const monthMedian = new Map([...monthPrices].map(([m, a]) => [m, median(a)]));

    // Walk each vehicle's fills in order to get distance since the previous fill
    const byVeh = new Map();
    for (const t of txs) { if (!t.vehicle_id) continue; if (!byVeh.has(t.vehicle_id)) byVeh.set(t.vehicle_id, []); byVeh.get(t.vehicle_id).push(t); }
    const info = new Map(); // tx id -> { km, kpl, prevReading }
    const vehKpl = new Map();
    for (const [vid, list] of byVeh) {
      let prevReading = null, prevDate = null;
      const kpls = [];
      for (const t of list) {
        const reading = t.odometer_end != null ? parseInt(t.odometer_end, 10) : (t.odometer_start != null ? parseInt(t.odometer_start, 10) : null);
        let km = null;
        if (t.odometer_end != null && t.odometer_start != null && t.odometer_end > t.odometer_start) km = t.odometer_end - t.odometer_start;
        else if (reading != null && prevReading != null && reading > prevReading) km = reading - prevReading;
        const litres = num(t.litres);
        const kpl = km != null && litres > 0 && km < 5000 ? km / litres : null;
        if (kpl != null && kpl > 0.5 && kpl < 40) kpls.push(kpl);
        const hours = prevDate ? (new Date(String(t.transaction_date).replace(' ', 'T') + 'Z') - new Date(String(prevDate).replace(' ', 'T') + 'Z')) / 3.6e6 : null;
        info.set(t.id, { reading, prevReading, km, kpl, hours });
        if (reading != null) prevReading = Math.max(prevReading || 0, reading);
        prevDate = t.transaction_date;
      }
      vehKpl.set(vid, kpls.length >= 3 ? median(kpls) : null);
    }

    const inPeriod = t => (!dateFrom || dayStr(t.transaction_date) >= dateFrom) && (!dateTo || dayStr(t.transaction_date) <= dateTo);
    const flags = [];
    for (const t of txs) {
      if (!inPeriod(t)) continue;
      const i = info.get(t.id) || {};
      const litres = num(t.litres);
      const add = (rule, detail) => {
        const rv = revMap.get(`${t.id}|${rule}`);
        flags.push({
          transaction_id: t.id, date: t.transaction_date, rule, rule_label: RULES[rule], detail,
          vehicle_id: t.vehicle_id, vehicle: t.registration || t.unit_number || null, unit_number: t.unit_number,
          driver_id: t.driver_id, driver_name: t.first_name ? `${t.first_name} ${t.last_name}` : null,
          card_number: t.card_number, litres, total_cost: num(t.total_cost), station: t.vendor_name || t.location || null,
          status: rv ? rv.status : 'open', review_note: rv ? rv.note : null, reviewed_at: rv ? rv.reviewed_at : null,
        });
      };
      const tank = num(t.tank_capacity);
      if (tank > 0 && litres > tank * 1.05) add('over_tank', `${round2(litres)} L bought, tank holds ${round2(tank)} L`);
      // A missing odometer is counted per driver (below) instead of flagged on every fill
      if (i.prevReading != null && i.reading != null) {
        if (i.reading < i.prevReading) add('odometer_back', `${i.reading.toLocaleString('en-US')} km, last fill was at ${i.prevReading.toLocaleString('en-US')} km`);
        else if (i.reading === i.prevReading) add('odometer_same', `Still ${i.reading.toLocaleString('en-US')} km`);
        else if (i.km != null && i.km < minKm) add('too_soon', `Only ${i.km} km since the last fill`);
      }
      if (i.hours != null && i.hours < 12 && !(i.km != null && i.km >= minKm) && !flags.some(f => f.transaction_id === t.id && f.rule === 'too_soon')) add('too_soon', `${Math.max(0, Math.round(i.hours))} hours after the last fill`);
      const base = vehKpl.get(t.vehicle_id);
      if (base && i.kpl != null && t.is_full_tank !== false && i.kpl < base * (1 - dropPct / 100)) add('low_economy', `${round2(i.kpl)} km/L, usual is ${round2(base)} km/L`);
      const p = priceOf(t), mp = monthMedian.get(dayStr(t.transaction_date).slice(0, 7));
      if (p > 0 && mp && monthPrices.get(dayStr(t.transaction_date).slice(0, 7)).length >= 5 && Math.abs(p - mp) / mp > pricePct / 100) add('price_off', `GH₵${round2(p)}/L, usual that month GH₵${round2(mp)}/L`);
      if (cardChecks && t.card_vehicle_id && t.vehicle_id && t.card_vehicle_id !== t.vehicle_id) add('card_vehicle', `Card ${t.card_number} belongs to another vehicle`);
      if (cardChecks && t.card_driver_id && t.driver_id && t.card_driver_id !== t.driver_id) add('card_driver', `Card ${t.card_number} is assigned to another driver`);
    }

    // Driver scorecard for the period
    const drv = new Map();
    for (const t of txs) {
      if (!inPeriod(t) || !t.driver_id) continue;
      if (!drv.has(t.driver_id)) drv.set(t.driver_id, { driver_id: t.driver_id, driver_name: `${t.first_name} ${t.last_name}`, fills: 0, litres: 0, cost: 0, km: 0, km_litres: 0, ratio_sum: 0, ratio_n: 0, open_flags: 0, explained_flags: 0, no_odometer: 0, vehicles: new Set() });
      const s = drv.get(t.driver_id), i = info.get(t.id) || {};
      s.fills++; s.litres += num(t.litres); s.cost += num(t.total_cost);
      if (t.vehicle_id && i.reading == null) s.no_odometer++;
      if (t.vehicle_id) s.vehicles.add(t.registration || t.unit_number);
      if (i.kpl != null && i.km != null) {
        s.km += i.km; s.km_litres += num(t.litres);
        const base = vehKpl.get(t.vehicle_id);
        if (base) { s.ratio_sum += i.kpl / base; s.ratio_n++; }
      }
    }
    for (const f of flags) { const s = drv.get(f.driver_id); if (s) { if (f.status === 'open') s.open_flags++; else s.explained_flags++; } }
    const drivers = [...drv.values()].map(s => {
      const rate = s.fills ? s.open_flags / s.fills : 0;
      const rating = s.open_flags >= 3 || rate >= 0.3 ? 'red' : s.open_flags >= 1 ? 'amber' : 'green';
      return {
        driver_id: s.driver_id, driver_name: s.driver_name, fills: s.fills, litres: round2(s.litres), cost: round2(s.cost),
        km: s.km, km_per_litre: s.km_litres > 0 ? round2(s.km / s.km_litres) : null,
        vs_vehicle_usual_pct: s.ratio_n ? Math.round(s.ratio_sum / s.ratio_n * 100) : null,
        open_flags: s.open_flags, explained_flags: s.explained_flags, no_odometer: s.no_odometer, rating, vehicles: [...s.vehicles].filter(Boolean).join(', '),
      };
    }).sort((a, b) => b.open_flags - a.open_flags || b.cost - a.cost);

    const periodTx = txs.filter(inPeriod);
    const withOdo = periodTx.filter(t => (info.get(t.id) || {}).reading != null).length;
    return {
      period: { date_from: dateFrom, date_to: dateTo },
      summary: {
        fills: periodTx.length, litres: round2(periodTx.reduce((a, t) => a + num(t.litres), 0)), cost: round2(periodTx.reduce((a, t) => a + num(t.total_cost), 0)),
        open_flags: flags.filter(f => f.status === 'open').length, explained_flags: flags.filter(f => f.status !== 'open').length,
        odometer_recorded_pct: periodTx.length ? Math.round(withOdo / periodTx.length * 100) : null,
      },
      rules: RULES, flags: flags.sort((a, b) => String(b.date).localeCompare(String(a.date))), drivers,
    };
  }

  route('get', '/api/fuel-watch', async ({ req }) => {
    const from = qStr(req, 'date_from') || defaultFrom();
    const to = qStr(req, 'date_to') || null;
    for (const d of [from, to]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HTTPError(422, 'Dates must look like 2026-12-31');
    return fuelWatch(from, to);
  });

  route('put', '/api/fuel-watch/review', { auth: 'admin' }, async ({ req, user }) => {
    const b = req.body || {};
    const tid = parseInt(b.transaction_id, 10), rule = String(b.rule || '');
    const status = b.status === 'open' ? 'open' : 'explained';
    if (!Number.isInteger(tid) || !RULES[rule]) throw new HTTPError(422, 'transaction_id and a valid rule are needed');
    if (status === 'explained' && !String(b.note || '').trim()) throw new HTTPError(422, 'Please write a short explanation');
    await execute('DELETE FROM fuel_flag_reviews WHERE transaction_id=%s AND rule=%s', [tid, rule]);
    if (status === 'explained') {
      await execute('INSERT INTO fuel_flag_reviews (transaction_id, rule, status, note, reviewed_by, reviewed_at) VALUES (%s,%s,%s,%s,%s,NOW())',
        [tid, rule, 'explained', String(b.note).slice(0, 2000), user.id]);
    }
    await auditLog('fuel_transactions', tid, status === 'explained' ? 'FLAG_EXPLAINED' : 'FLAG_REOPENED', null, { rule, note: b.note || null }, user.id);
    return { message: status === 'explained' ? 'Flag marked explained' : 'Flag reopened' };
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 4. VEHICLE USAGE + SERVICE BY KM
  // ════════════════════════════════════════════════════════════════════════════
  async function nextServiceByKm() {
    // Latest service record with a next-due odometer, per vehicle
    const rows = await query(`SELECT mr.vehicle_id, mr.next_due_odometer, mr.service_date, mr.description
        FROM maintenance_records mr WHERE mr.next_due_odometer IS NOT NULL ORDER BY mr.service_date, mr.id`);
    const m = new Map();
    for (const r of rows) m.set(r.vehicle_id, r);
    return m;
  }

  route('get', '/api/vehicle-usage', async ({ req }) => {
    const days = Math.min(Math.max(qInt(req, 'days', 30) || 30, 7), 365);
    const now = new Date();
    const start = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
    const monthStart = now.toISOString().slice(0, 8) + '01';
    const vehicles = await query(`SELECT v.id, v.unit_number, v.registration, v.make, v.model, v.current_odometer, vt.name AS vehicle_type
        FROM vehicles v LEFT JOIN vehicle_types vt ON vt.id=v.vehicle_type_id WHERE v.is_active=true ORDER BY v.unit_number`);
    const trips = await query('SELECT vehicle_id, trip_date, distance, odometer_start, odometer_end FROM trips WHERE trip_date>=%s', [start < monthStart ? start : monthStart]);
    const fills = await query("SELECT vehicle_id, transaction_date, odometer_start, odometer_end FROM fuel_transactions WHERE transaction_type='purchase' AND vehicle_id IS NOT NULL ORDER BY transaction_date, id");
    const svc = await nextServiceByKm();
    const warnKm = await setting('service_km_warning');

    const out = vehicles.map(v => {
      const vt = trips.filter(t => t.vehicle_id === v.id);
      const tripKm = (from) => vt.filter(t => dayStr(t.trip_date) >= from).reduce((a, t) => a + (num(t.distance) > 0 ? num(t.distance) : 0), 0);
      const tripDays = new Set(vt.filter(t => dayStr(t.trip_date) >= start).map(t => dayStr(t.trip_date)));
      for (const f of fills) if (f.vehicle_id === v.id && dayStr(f.transaction_date) >= start) tripDays.add(dayStr(f.transaction_date));
      // Odometer readings from fuel fills and trips, to estimate km where trips were not logged
      const readings = [];
      for (const f of fills) if (f.vehicle_id === v.id) { const r = f.odometer_end != null ? f.odometer_end : f.odometer_start; if (r != null) readings.push([dayStr(f.transaction_date), parseInt(r, 10)]); }
      for (const t of vt) { if (t.odometer_end != null) readings.push([dayStr(t.trip_date), parseInt(t.odometer_end, 10)]); }
      readings.sort((a, b) => a[0].localeCompare(b[0]));
      const odoKm = from => {
        const before = readings.filter(r => r[0] < from).map(r => r[1]);
        const inside = readings.filter(r => r[0] >= from).map(r => r[1]);
        if (!inside.length) return 0;
        const base = before.length ? Math.max(...before) : Math.min(...inside);
        return Math.max(0, Math.max(...inside) - base);
      };
      const kmPeriod = Math.max(tripKm(start), odoKm(start));
      const kmMonth = Math.max(tripKm(monthStart), odoKm(monthStart));
      const s = svc.get(v.id);
      const odo = parseInt(v.current_odometer, 10) || 0;
      const kmToService = s ? s.next_due_odometer - odo : null;
      return {
        id: v.id, unit_number: v.unit_number, registration: v.registration, make: v.make, model: v.model, vehicle_type: v.vehicle_type,
        current_odometer: odo, km_period: kmPeriod, km_this_month: kmMonth, trips_period: vt.filter(t => dayStr(t.trip_date) >= start).length,
        days_used: tripDays.size, last_used: readings.length ? readings[readings.length - 1][0] : null,
        next_service_odometer: s ? s.next_due_odometer : null, km_to_service: kmToService,
        service_status: kmToService == null ? 'unknown' : kmToService <= 0 ? 'overdue' : kmToService <= warnKm ? 'due_soon' : 'ok',
      };
    });
    const active = out.map(v => v.km_period).filter(k => k > 0);
    const med = median(active) || 0;
    for (const v of out) v.usage = v.km_period === 0 && v.days_used === 0 ? 'idle' : med > 0 && v.km_period >= med * 1.5 ? 'heavy' : 'normal';
    out.sort((a, b) => b.km_period - a.km_period);
    const suggested = out.filter(v => v.service_status !== 'overdue' && v.service_status !== 'due_soon')
      .sort((a, b) => a.km_this_month - b.km_this_month).slice(0, 5)
      .map(v => ({ id: v.id, unit_number: v.unit_number, registration: v.registration, km_this_month: v.km_this_month }));
    return {
      days, period_start: start, month_start: monthStart, median_km: Math.round(med), vehicles: out, suggested_next: suggested,
      totals: { km_period: out.reduce((a, v) => a + v.km_period, 0), heavy: out.filter(v => v.usage === 'heavy').length, idle: out.filter(v => v.usage === 'idle').length, service_due: out.filter(v => v.service_status === 'due_soon' || v.service_status === 'overdue').length },
    };
  });

  // Called from refreshVehicleReminders: one 'service_km' reminder per vehicle and due km,
  // raised when the vehicle is within the warning distance of its next service.
  async function refreshServiceKmReminder(v) {
    await ready;
    const rows = await query('SELECT next_due_odometer FROM maintenance_records WHERE vehicle_id=%s AND next_due_odometer IS NOT NULL ORDER BY service_date DESC, id DESC LIMIT 1', [v.id]);
    const prefix = `service_km_${v.id}_`;
    const warnKm = await setting('service_km_warning');
    const due = rows[0] ? parseInt(rows[0].next_due_odometer, 10) : null;
    const left = due != null ? due - (parseInt(v.current_odometer, 10) || 0) : null;
    const ref = due != null ? prefix + due : null;
    // Close reminders for older due distances (a newer service record replaced them)
    await execute("UPDATE reminders SET status='resolved', resolved_at=NOW() WHERE reminder_type='service_km' AND vehicle_id=%s AND status<>'resolved' AND (reference IS NULL OR reference<>%s)", [v.id, ref || '-']);
    if (due == null || left > warnKm) {
      if (ref) await execute("UPDATE reminders SET status='resolved', resolved_at=NOW() WHERE reference=%s AND reminder_type='service_km' AND status<>'resolved'", [ref]);
      return;
    }
    const label = `${v.unit_number}` + (v.registration ? ` - ${v.registration}` : '');
    const title = left <= 0
      ? `Service overdue by ${Math.abs(left).toLocaleString('en-US')} km (was due at ${due.toLocaleString('en-US')} km) — ${label}`
      : `Service due in ${left.toLocaleString('en-US')} km (at ${due.toLocaleString('en-US')} km) — ${label}`;
    const pri = left <= 0 ? 'critical' : left <= warnKm / 2 ? 'high' : 'medium';
    const existing = await queryOne("SELECT id, title, priority, status FROM reminders WHERE reference=%s AND reminder_type='service_km' ORDER BY id DESC LIMIT 1", [ref]);
    if (!existing) await execute("INSERT INTO reminders (vehicle_id, reminder_type, title, priority, reference) VALUES (%s,'service_km',%s,%s,%s)", [v.id, title, pri, ref]);
    else if (existing.status !== 'resolved' && (existing.title !== title || existing.priority !== pri)) await execute('UPDATE reminders SET title=%s, priority=%s WHERE id=%s', [title, pri, existing.id]);
  }

  // ── Reports overview: totals, month by month, top vehicles and projects for a period (no staff details) ──
  function checkDate(d) { if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HTTPError(422, 'Dates must look like 2026-12-31'); return d; }
  function shiftDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  async function periodTotals(from, to) {
    const f = await queryOne(`SELECT COUNT(*) AS fills, COALESCE(SUM(total_cost),0) AS cost, COALESCE(SUM(litres),0) AS litres
        FROM fuel_transactions WHERE transaction_type='purchase' AND transaction_date>=%s AND transaction_date<=%s`, [from, to + ' 23:59:59']);
    const m = await queryOne('SELECT COUNT(*) AS jobs, COALESCE(SUM(total_cost),0) AS cost FROM maintenance_records WHERE service_date>=%s AND service_date<=%s', [from, to]);
    return { fuel_cost: round2(num(f.cost)), litres: round2(num(f.litres)), fills: num(f.fills), maint_cost: round2(num(m.cost)), maint_jobs: num(m.jobs) };
  }
  route('get', '/api/reports/overview', async ({ req }) => {
    const today = new Date().toISOString().slice(0, 10);
    const to = checkDate(qStr(req, 'date_to')) || today;
    const from = checkDate(qStr(req, 'date_from')) || (to.slice(0, 4) + '-01-01');
    if (from > to) throw new HTTPError(422, 'The start date is after the end date');
    const toEnd = to + ' 23:59:59';
    const fuel = await query(`SELECT ft.transaction_date, ft.vehicle_id, ft.project_id, ft.litres, ft.total_cost
        FROM fuel_transactions ft WHERE ft.transaction_type='purchase' AND ft.transaction_date>=%s AND ft.transaction_date<=%s`, [from, toEnd]);
    const topups = await queryOne(`SELECT COUNT(*) AS n, COALESCE(SUM(total_cost),0) AS amount FROM fuel_transactions
        WHERE transaction_type='topup' AND transaction_date>=%s AND transaction_date<=%s`, [from, toEnd]);
    const maint = await query('SELECT service_date, vehicle_id, project_id, total_cost FROM maintenance_records WHERE service_date>=%s AND service_date<=%s', [from, to]);
    const trips = await query('SELECT trip_date, vehicle_id, project_id, distance FROM trips WHERE trip_date>=%s AND trip_date<=%s', [from, to]);
    const vehicles = await query('SELECT id, unit_number, registration, make, model, insurance_expiry, roadworthy_expiry FROM vehicles WHERE is_active=true');
    const projects = await query('SELECT id, code, name FROM projects');
    const vMap = new Map(vehicles.map(v => [v.id, v])), pMap = new Map(projects.map(p => [p.id, p]));

    // Month by month, including months with nothing
    const months = new Map();
    for (let m = from.slice(0, 7); m <= to.slice(0, 7);) {
      months.set(m, { month: m, fuel_cost: 0, litres: 0, fills: 0, maint_cost: 0, trips: 0, km: 0 });
      const [y, mo] = m.split('-').map(Number); m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
      if (months.size > 120) break;
    }
    const mon = d => months.get(dayStr(d).slice(0, 7));
    const perV = new Map(), perP = new Map();
    const vRow = id => { if (!perV.has(id)) perV.set(id, { fuel_cost: 0, litres: 0, fills: 0, maint_cost: 0, km: 0, trips: 0 }); return perV.get(id); };
    const pRow = id => { if (!perP.has(id)) perP.set(id, { fuel_cost: 0, maint_cost: 0, trips: 0, km: 0, vehicles: new Set() }); return perP.get(id); };
    let fuelCost = 0, litres = 0, km = 0, maintCost = 0;
    for (const f of fuel) {
      const c = num(f.total_cost), l = num(f.litres); fuelCost += c; litres += l;
      const m = mon(f.transaction_date); if (m) { m.fuel_cost += c; m.litres += l; m.fills++; }
      if (f.vehicle_id) { const r = vRow(f.vehicle_id); r.fuel_cost += c; r.litres += l; r.fills++; }
      if (f.project_id) { const r = pRow(f.project_id); r.fuel_cost += c; if (f.vehicle_id) r.vehicles.add(f.vehicle_id); }
    }
    for (const x of maint) {
      const c = num(x.total_cost); maintCost += c;
      const m = mon(x.service_date); if (m) m.maint_cost += c;
      if (x.vehicle_id) vRow(x.vehicle_id).maint_cost += c;
      if (x.project_id) pRow(x.project_id).maint_cost += c;
    }
    for (const t of trips) {
      const d = num(t.distance) > 0 ? num(t.distance) : 0; km += d;
      const m = mon(t.trip_date); if (m) { m.trips++; m.km += d; }
      if (t.vehicle_id) { const r = vRow(t.vehicle_id); r.km += d; r.trips++; }
      if (t.project_id) { const r = pRow(t.project_id); r.trips++; r.km += d; if (t.vehicle_id) r.vehicles.add(t.vehicle_id); }
    }
    const vehicleRows = [...perV.entries()].filter(([id]) => vMap.has(id)).map(([id, r]) => {
      const v = vMap.get(id);
      return { vehicle_id: id, unit_number: v.unit_number, registration: v.registration, make: v.make, model: v.model,
        fuel_cost: round2(r.fuel_cost), litres: round2(r.litres), fills: r.fills, maint_cost: round2(r.maint_cost), total_cost: round2(r.fuel_cost + r.maint_cost),
        trips: r.trips, km: r.km };
    }).sort((a, b) => b.total_cost - a.total_cost);
    const projectRows = [...perP.entries()].filter(([id]) => pMap.has(id)).map(([id, r]) => {
      const p = pMap.get(id);
      return { project_id: id, code: p.code, name: p.name, fuel_cost: round2(r.fuel_cost), maint_cost: round2(r.maint_cost),
        total_cost: round2(r.fuel_cost + r.maint_cost), trips: r.trips, km: r.km, vehicles: r.vehicles.size };
    }).sort((a, b) => b.total_cost - a.total_cost);

    // Same length of time just before, to compare
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const prevTo = shiftDays(from, -1), prevFrom = shiftDays(from, -days);
    const prev = await periodTotals(prevFrom, prevTo);

    const in30 = shiftDays(today, 30);
    const docs = { insurance_expired: 0, insurance_expiring: 0, roadworthy_expired: 0, roadworthy_expiring: 0 };
    for (const v of vehicles) {
      for (const k of ['insurance', 'roadworthy']) {
        const e = v[k + '_expiry'] ? dayStr(v[k + '_expiry']) : null; if (!e) continue;
        if (e < today) docs[k + '_expired']++; else if (e <= in30) docs[k + '_expiring']++;
      }
    }
    return {
      period: { date_from: from, date_to: to, days, previous: { date_from: prevFrom, date_to: prevTo } },
      totals: {
        fuel_cost: round2(fuelCost), litres: round2(litres), fills: fuel.length, avg_price: litres > 0 ? round2(fuelCost / litres) : null,
        maint_cost: round2(maintCost), maint_jobs: maint.length, total_cost: round2(fuelCost + maintCost),
        topups: round2(num(topups.amount)), topup_count: num(topups.n), trips: trips.length, km,
        active_vehicles: vehicleRows.length, fleet_size: vehicles.length,
      },
      previous: prev, documents: docs,
      monthly: [...months.values()].map(m => ({ ...m, fuel_cost: round2(m.fuel_cost), litres: round2(m.litres), maint_cost: round2(m.maint_cost) })),
      vehicles: vehicleRows, projects: projectRows,
    };
  });

  return { refreshServiceKmReminder, ready, runTripdeskSync };
};
