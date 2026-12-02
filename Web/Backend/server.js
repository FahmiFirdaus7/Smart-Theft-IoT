/**
 * SMARTGUARD backend — Node.js + Express + SQLite.
 *
 * Pengganti versi Python/FastAPI (arkip: archive/main.py). API-nya kompatibel penuh:
 * bentuk respons {ok,data,error}, kode status, dan perilaku validasi ikut versi lama,
 * jadi firmware main_1.cpp dan frontend dashboard.html tidak perlu diubah.
 *
 * Mengikuti kontrak di SMARTGUARD_Core v5.1 Bagian 7-8:
 *  - perangkat (ESP32) POST heartbeat / telemetry / events dengan Bearer token per perangkat
 *  - event didedup memakai event_id (retry aman)
 *  - dashboard GET status / location / battery / events, dan acknowledge event
 *  - status offline dihitung dari waktu laporan terakhir, bukan dari isi payload
 *
 * Menjalankan :
 *   npm install
 *   npm start                       -> http://127.0.0.1:8000
 *   npm run dev                     -> reload otomatis saat file diubah
 * Uji (server harus sudah jalan):
 *   node test_api.js
 *   node test_firmware.js
 */
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// Dashboard uji web-testing dipasang sebagai sub-app di route tersembunyi
// (lihat blok "Web-testing" di bawah). Import di sini tidak membuka port sendiri.
import { app as testingApp, configureTesting } from '../../web-testing/server.js';

// ---------------------------------------------------------------------------
// Konfigurasi — nama variabel lingkungan sama dengan versi Python.
// ---------------------------------------------------------------------------
const BASE = path.dirname(fileURLToPath(import.meta.url));

// Muat .env bila ada, memakai process.loadEnvFile bawaan Node (>=20.12) — tanpa dependensi.
// Nilai dari environment/shell tetap menang atas isi file. Tanpa .env pun server tetap jalan,
// karena semua variabel di bawah sudah punya default.
try {
  process.loadEnvFile(path.join(BASE, '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') console.warn(`[warn] Gagal memuat .env: ${err.message}`);
}

const DB_PATH = process.env.SMARTGUARD_DB || path.join(BASE, 'smartguard.db');
const WEB_DIR = process.env.SMARTGUARD_WEB_DIR || path.join(BASE, '..', 'Frontend');
// Hanya file/folder ini yang boleh diunduh browser (Backend/, archive/, node_modules, dll. TIDAK ikut)
const STATIC_FILES = new Set(['index.html', 'dashboard.html', 'config.js', 'sw.js', 'manifest.webmanifest', 'favicon.ico', 'motor3d.js', 'motor-default.png']);
const STATIC_DIRS = new Set(['css', 'js', 'assets', 'img', 'icons', 'fonts']);
const NO_CACHE_FILES = new Set(['sw.js', 'index.html', 'config.js', 'dashboard.html', 'motor3d.js', 'motor-default.png']);
const LEGACY_DEVICE_ID = process.env.SMARTGUARD_LEGACY_DEVICE || 'sg-device-001';
const LEGACY_KEY = process.env.SMARTGUARD_LEGACY_KEY || '';
const DEFAULT_INTERVAL_S = 600;              // heartbeat normal: 10 menit
const ALARM_INTERVAL_S = 30;                 // saat alarm aktif, lapor lebih sering
// Perangkat dianggap OFFLINE begitu tidak ada laporan selama ini (detik).
// Firmware lapor tiap 3 detik, jadi 60 detik = ~20 laporan terlewat. Bisa dioverride
// lewat env OFFLINE_AFTER_S.
const OFFLINE_AFTER_S = parseInt(process.env.OFFLINE_AFTER_S ?? '60', 10);
const RETENTION_DAYS = parseInt(process.env.LOCATION_RETENTION_DAYS ?? '30', 10);
const PORT = parseInt(process.env.PORT ?? '8000', 10);
const HOST = process.env.HOST || '0.0.0.0';  // 0.0.0.0 supaya ESP32 di WiFi yang sama bisa terhubung
const ACCESS_LOG = process.env.SMARTGUARD_ACCESS_LOG === '1';
const API = '/api/v1';

// Token perangkat. Format env: SMARTGUARD_DEVICE_TOKENS="sg-device-001=tokenrahasia,sg-device-002=token2"
function loadTokens() {
  const raw = process.env.SMARTGUARD_DEVICE_TOKENS || 'sg-device-001=dev-token-ganti-ini';
  const out = {};
  for (const pair of raw.split(',')) {
    const i = pair.indexOf('=');
    if (i >= 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}
const TOKENS = loadTokens();

// ---------------------------------------------------------------------------
// Util waktu — selalu UTC dan detik bulat, sama dengan strftime("%Y-%m-%dT%H:%M:%SZ")
// ---------------------------------------------------------------------------
function fmt(d) {
  return d.toISOString().slice(0, 19) + 'Z';
}

function nowIso() {
  return fmt(new Date());
}

/** parse ISO 8601 -> Date; gagal -> null (setara datetime.fromisoformat + try/except). */
function parseTs(s) {
  if (typeof s !== 'string' || s === '') return null;
  let t = Date.parse(s);
  if (Number.isNaN(t)) {
    // V8 bisa menolak fraksi detik lebih dari 3 digit; potong lalu coba lagi.
    const m = s.match(/^(.*T\d{2}:\d{2}:\d{2})\.(\d+)(.*)$/);
    if (m) t = Date.parse(`${m[1]}.${m[2].slice(0, 3)}${m[3]}`);
  }
  return Number.isNaN(t) ? null : new Date(t);
}

/** Zona waktu wajib ada (setara pydantic AwareDatetime). */
function hasTimeZone(s) {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(String(s).trim());
}

function isAwareDatetime(v) {
  return typeof v === 'string' && hasTimeZone(v) && parseTs(v) !== null;
}

// ---------------------------------------------------------------------------
// Database — satu koneksi dibuka seumur hidup proses (lebih cepat daripada
// membuka/tutup koneksi tiap request seperti versi Python).
// ---------------------------------------------------------------------------
const db = new DatabaseSync(DB_PATH);

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices(
        device_id TEXT PRIMARY KEY, last_seen_at TEXT, interval_s INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS status(
        device_id TEXT PRIMARY KEY, reported_at TEXT NOT NULL, received_at TEXT NOT NULL,
        payload TEXT NOT NULL, last_lat REAL, last_lon REAL, last_fix_at TEXT);
    CREATE TABLE IF NOT EXISTS events(
        event_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, event_type TEXT NOT NULL,
        severity TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL,
        payload TEXT NOT NULL, acknowledged_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_events_dev ON events(device_id, occurred_at DESC);
    CREATE TABLE IF NOT EXISTS locations(
        id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL, received_at TEXT NOT NULL,
        latitude REAL NOT NULL, longitude REAL NOT NULL,
        speed_kmh REAL, satellites INTEGER, distance_from_home_m REAL,
        alarm INTEGER NOT NULL DEFAULT 0,
        UNIQUE(device_id, recorded_at));
    CREATE INDEX IF NOT EXISTS idx_loc_dev ON locations(device_id, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS device_commands(
        device_id TEXT PRIMARY KEY, relay1 INTEGER NOT NULL DEFAULT 0, relay2 INTEGER NOT NULL DEFAULT 0,
        relay1_manual INTEGER NOT NULL DEFAULT 0, accel_baseline REAL,
        mount_pitch_deg REAL, mount_roll_deg REAL,
        mode TEXT NOT NULL DEFAULT 'overwatch', geofence_radius_m REAL NOT NULL DEFAULT 30,
        shock_threshold REAL NOT NULL DEFAULT 15, home_valid INTEGER NOT NULL DEFAULT 0,
        home_lat REAL NOT NULL DEFAULT 0, home_lng REAL NOT NULL DEFAULT 0,
        alarm_latched INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS safe_zones(
        zone_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, name TEXT NOT NULL,
        lat REAL NOT NULL, lng REAL NOT NULL, radius_m REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_zones_dev ON safe_zones(device_id, created_at);
  `);
  const cutoff = fmt(new Date(Date.now() - RETENTION_DAYS * 86400_000));
  db.prepare('DELETE FROM locations WHERE recorded_at < ?').run(cutoff);

  // Migrasi kolom: database lama tidak punya relay1_manual (mode manual kontak
  // mesin) maupun accel_baseline (titik nol akselerometer).
  const cmdCols = db.prepare('PRAGMA table_info(device_commands)').all().map((c) => c.name);
  if (!cmdCols.includes('relay1_manual')) {
    db.exec('ALTER TABLE device_commands ADD COLUMN relay1_manual INTEGER NOT NULL DEFAULT 0');
  }
  if (!cmdCols.includes('accel_baseline')) {
    db.exec('ALTER TABLE device_commands ADD COLUMN accel_baseline REAL');
  }
  // mount_pitch_deg / mount_roll_deg = offset kalibrasi mounting per perangkat
  // (tombol "Set posisi datar"). NULL = masih memakai default .env.
  if (!cmdCols.includes('mount_pitch_deg')) {
    db.exec('ALTER TABLE device_commands ADD COLUMN mount_pitch_deg REAL');
  }
  if (!cmdCols.includes('mount_roll_deg')) {
    db.exec('ALTER TABLE device_commands ADD COLUMN mount_roll_deg REAL');
  }
}

// ---------------------------------------------------------------------------
// Error & pembungkus respons — bentuknya sama dengan versi Python.
// ---------------------------------------------------------------------------
class ApiError extends Error {
  constructor(status, message, headers) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function bad(msg) {
  return new ApiError(400, 'Payload tidak valid — ' + msg);
}

function collect(errs) {
  if (errs.length) throw bad(errs.join('; '));
}

function ok(data) {
  return { ok: true, data: data ?? null, error: null };
}

function sendEnvelope(res, status, data, error, headers) {
  if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.status(status).json({ ok: error == null, data: data ?? null, error: error ?? null });
}

// ---------------------------------------------------------------------------
// Autentikasi
// ---------------------------------------------------------------------------
/** Perbandingan token tanpa membocorkan waktu (setara hmac.compare_digest). */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function deviceAuth(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) throw new ApiError(401, 'Token perangkat tidak ada');
  const expected = TOKENS[req.params.device_id];
  if (expected === undefined) throw new ApiError(404, 'Device tidak ditemukan');
  if (!safeEqual(auth.slice(7), expected)) throw new ApiError(403, 'Token perangkat tidak valid');
}

function knownDevice(deviceId) {
  if (!(deviceId in TOKENS)) throw new ApiError(404, 'Device tidak ditemukan');
}

function legacyAuth(req) {
  if (LEGACY_KEY && !safeEqual(req.headers['x-api-key'] || '', LEGACY_KEY)) {
    throw new ApiError(401, 'X-Api-Key tidak valid');
  }
}

// ---------------------------------------------------------------------------
// Validasi payload (setara model pydantic di versi Python)
// ---------------------------------------------------------------------------
const DICT_FIELDS = ['power', 'security', 'gps', 'motion', 'battery', 'connectivity', 'health'];
const TELEMETRY_FIELDS = ['schema_version', 'device_id', 'reported_at', ...DICT_FIELDS];
const EVENT_TYPES = new Set([
  'security_alarm', 'battery_low', 'battery_critical', 'device_started',
  'sensor_fault', 'connectivity_restored', 'event_queue_overflow',
]);
const SEVERITIES = new Set(['info', 'medium', 'high']);
const EVENT_FIELDS = ['schema_version', 'event_id', 'device_id', 'event_type', 'severity',
  'occurred_at', 'reason', 'location', 'distance_from_home_m', 'battery'];
const COMMAND_KEYS = ['relay1', 'relay1_manual', 'relay2', 'mode', 'geofence_radius_m', 'shock_threshold',
  'home_lat', 'home_lng', 'home_valid'];
const MODES = new Set(['armed', 'overwatch', 'powersafe']);

function bodyObject(req) {
  // Body kosong (Content-Length: 0) = tidak ada body, sama dengan FastAPI yang memakai default.
  const len = req.headers['content-length'];
  if ((len !== undefined && Number(len) === 0) || req.body === undefined || req.body === null) {
    throw bad('body: Field required');
  }
  if (typeof req.body !== 'object' || Array.isArray(req.body)) throw bad('body: Input should be a valid dictionary');
  return req.body;
}

function isDict(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateTelemetry(body) {
  const errs = [];
  if (!isDict(body)) throw bad('body: Input should be a valid dictionary');
  if (!Number.isInteger(body.schema_version)) {
    errs.push(body.schema_version === undefined ? 'schema_version: Field required'
      : 'schema_version: Input should be a valid integer');
  }
  if (typeof body.device_id !== 'string') {
    errs.push(body.device_id === undefined ? 'device_id: Field required'
      : 'device_id: Input should be a valid string');
  }
  if (!isAwareDatetime(body.reported_at)) {
    errs.push(body.reported_at === undefined ? 'reported_at: Field required'
      : 'reported_at: Input should be a valid datetime with timezone');
  }
  for (const k of DICT_FIELDS) {
    if (body[k] !== undefined && body[k] !== null && !isDict(body[k])) {
      errs.push(`${k}: Input should be a valid dictionary`);
    }
  }
  collect(errs);
  return body;
}

function validateEvent(body) {
  const errs = [];
  if (!isDict(body)) throw bad('body: Input should be a valid dictionary');
  if (!Number.isInteger(body.schema_version)) {
    errs.push(body.schema_version === undefined ? 'schema_version: Field required'
      : 'schema_version: Input should be a valid integer');
  }
  if (typeof body.event_id !== 'string') {
    errs.push(body.event_id === undefined ? 'event_id: Field required'
      : 'event_id: Input should be a valid string');
  } else if (body.event_id.length < 1 || body.event_id.length > 100) {
    errs.push('event_id: String should have at least 1 and at most 100 characters');
  }
  if (typeof body.device_id !== 'string') {
    errs.push(body.device_id === undefined ? 'device_id: Field required'
      : 'device_id: Input should be a valid string');
  }
  if (!EVENT_TYPES.has(body.event_type)) {
    errs.push(body.event_type === undefined ? 'event_type: Field required'
      : `event_type: Input should be one of: ${[...EVENT_TYPES].map(x => `'${x}'`).join(', ')}`);
  }
  if (!SEVERITIES.has(body.severity)) {
    errs.push(body.severity === undefined ? 'severity: Field required'
      : `severity: Input should be one of: ${[...SEVERITIES].map(x => `'${x}'`).join(', ')}`);
  }
  if (!isAwareDatetime(body.occurred_at)) {
    errs.push(body.occurred_at === undefined ? 'occurred_at: Field required'
      : 'occurred_at: Input should be a valid datetime with timezone');
  }
  if (body.reason !== undefined && body.reason !== null
      && (!Array.isArray(body.reason) || body.reason.some(r => typeof r !== 'string'))) {
    errs.push('reason: Input should be a valid list');
  }
  for (const k of ['location', 'battery']) {
    if (body[k] !== undefined && body[k] !== null && !isDict(body[k])) {
      errs.push(`${k}: Input should be a valid dictionary`);
    }
  }
  if (body.distance_from_home_m !== undefined && body.distance_from_home_m !== null
      && typeof body.distance_from_home_m !== 'number') {
    errs.push('distance_from_home_m: Input should be a valid number');
  }
  collect(errs);
  return body;
}

/** Bentuk payload yang disimpan — semua field model ikut ada (null bila kosong), seperti model_dump(). */
function normalizeFields(body, fields) {
  const out = {};
  for (const k of fields) out[k] = body[k] === undefined ? null : body[k];
  for (const [k, v] of Object.entries(body)) if (!fields.includes(k)) out[k] = v;
  return out;
}

/**
 * Validasi PUT .../command (setara CommandUpdate: extra="forbid").
 * Mengembalikan daftar perubahan; nilai null dibuang (exclude_none).
 */
function validateCommandUpdate(body) {
  if (!isDict(body)) throw bad('body: Input should be a valid dictionary');
  const errs = [];
  const changes = {};
  for (const [k, v] of Object.entries(body)) {
    if (!COMMAND_KEYS.includes(k)) {
      errs.push(`${k}: Extra inputs are not permitted`);
      continue;
    }
    if (v === null) continue;
    switch (k) {
      case 'relay1':
      case 'relay2':
        if (v === 0 || v === 1) changes[k] = v;
        else if (v === true) changes[k] = 1;
        else if (v === false) changes[k] = 0;
        else errs.push(`${k}: Input should be 0 or 1`);
        break;
      case 'mode':
        if (typeof v === 'string' && MODES.has(v)) changes[k] = v;
        else errs.push(`${k}: Input should be one of: ${[...MODES].map(x => `'${x}'`).join(', ')}`);
        break;
      case 'geofence_radius_m':
        if (typeof v === 'number' && v > 0 && v <= 5000) changes[k] = v;
        else errs.push(`${k}: Input should be greater than 0 and less than or equal to 5000`);
        break;
      case 'shock_threshold':
        if (typeof v === 'number' && v > 0 && v <= 100) changes[k] = v;
        else errs.push(`${k}: Input should be greater than 0 and less than or equal to 100`);
        break;
      case 'home_lat':
        if (typeof v === 'number' && v >= -90 && v <= 90) changes[k] = v;
        else errs.push(`${k}: Input should be greater than or equal to -90 and less than or equal to 90`);
        break;
      case 'home_lng':
        if (typeof v === 'number' && v >= -180 && v <= 180) changes[k] = v;
        else errs.push(`${k}: Input should be greater than or equal to -180 and less than or equal to 180`);
        break;
      case 'home_valid':
        if (typeof v === 'boolean') changes[k] = v;
        else errs.push(`${k}: Input should be a valid boolean`);
        break;
      case 'relay1_manual':
        if (typeof v === 'boolean') changes[k] = v;
        else errs.push(`${k}: Input should be a valid boolean`);
        break;
      default:
        break;
    }
  }
  collect(errs);
  // Kontak mesin (relay1) dikelola server secara otomatis (lihat syncRelay1).
  // Menulis relay1 tanpa menyebut relay1_manual = niat MANUAL (tombol emergency /
  // "Aktifkan motor"), jadi otomatisasi ditahan sampai kembali ke auto.
  if ('relay1' in changes && !('relay1_manual' in changes)) changes.relay1_manual = true;
  // Ganti mode = sesi baru: kontrol manual kontak dibuang supaya aturan auto berlaku
  // lagi (armed/overwatch tetap terkunci). Kirim relay1_manual eksplisit bila ingin
  // mempertahankan override saat ganti mode.
  if ('mode' in changes && !('relay1_manual' in changes)) changes.relay1_manual = false;
  if ('home_lat' in changes && 'home_lng' in changes && !('home_valid' in changes)) changes.home_valid = true;
  if (('home_lat' in changes) !== ('home_lng' in changes)) {
    throw bad('home_lat dan home_lng harus dikirim bersamaan');
  }
  return changes;
}

/** Query string bertipe angka dengan batas (setara Query(ge, le)). */
function intQuery(raw, def, min, max, name) {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw bad(`${name}: Input should be a valid integer`);
  if (n < min) throw bad(`${name}: Input should be greater than or equal to ${min}`);
  if (n > max) throw bad(`${name}: Input should be less than or equal to ${max}`);
  return n;
}

// ---------------------------------------------------------------------------
// Helper domain
// ---------------------------------------------------------------------------
function intervalFrom(reportedAt, dueAt) {
  const a = parseTs(reportedAt);
  const b = parseTs(dueAt);
  if (a && b) return Math.max(10, Math.min(86400, Math.trunc((b - a) / 1000)));
  return null;
}

function touch(deviceId, now, intervalS = null) {
  db.prepare('INSERT OR IGNORE INTO devices(device_id, last_seen_at, interval_s) VALUES(?,?,?)')
    .run(deviceId, now, DEFAULT_INTERVAL_S);
  db.prepare('UPDATE devices SET last_seen_at=?, interval_s=COALESCE(?, interval_s) WHERE device_id=?')
    .run(now, intervalS, deviceId);
}

function getPayload(deviceId) {
  const r = db.prepare('SELECT payload FROM status WHERE device_id=?').get(deviceId);
  return r ? JSON.parse(r.payload) : null;
}

function alarmActive(deviceId) {
  const p = getPayload(deviceId) || {};
  return Boolean(p.security && p.security.alarm_active);
}

function nextHeartbeat(deviceId) {
  return alarmActive(deviceId) ? ALARM_INTERVAL_S : DEFAULT_INTERVAL_S;
}

/** Titik sambung notifikasi (push/Telegram/email). Hanya dipanggil untuk event BARU. */
function notify(event) {
  console.log(`[NOTIF] ${String(event.severity).toUpperCase()} ${event.event_type} dari ${event.device_id}`);
}

function validCoord(lat, lon) {
  return typeof lat === 'number' && typeof lon === 'number'
    && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

/** Simpan satu titik riwayat. Titik dengan recorded_at sama diabaikan (retry aman). */
function saveLocation(deviceId, recordedAt, now, lat, lon, speed, sats, dist, alarm) {
  db.prepare(`INSERT OR IGNORE INTO locations(device_id,recorded_at,received_at,latitude,
              longitude,speed_kmh,satellites,distance_from_home_m,alarm)
              VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(deviceId, recordedAt, now, lat, lon, speed ?? null, sats ?? null, dist ?? null, alarm ? 1 : 0);
}

/**
 * Simpan status + titik lokasi dari satu laporan (format Bagian 7.2).
 * Mengembalikan interval heartbeat berikutnya.
 */
function storeTelemetry(deviceId, body) {
  const soc = body.battery && body.battery.soc_percent;
  if (soc !== undefined && soc !== null && !(typeof soc === 'number' && soc >= 0 && soc <= 100)) {
    throw new ApiError(400, 'battery.soc_percent harus 0-100');
  }
  const now = nowIso();
  const reportedDate = parseTs(body.reported_at);
  if (!reportedDate) throw bad('reported_at: Input should be a valid datetime with timezone');
  const reported = fmt(reportedDate);
  const payload = normalizeFields(body, TELEMETRY_FIELDS);
  const gps = body.gps || {};
  const lat = gps.latitude;
  const lon = gps.longitude;
  const hasFix = gps.fix === true && lat !== undefined && lat !== null && lon !== undefined && lon !== null;
  if (hasFix && !validCoord(lat, lon)) {
    throw new ApiError(400, 'gps.latitude/longitude di luar rentang yang valid');
  }
  const interval = intervalFrom(reported, body.power && body.power.next_heartbeat_due_at);
  let fixAt = reported;
  if (isAwareDatetime(gps.updated_at)) fixAt = fmt(parseTs(gps.updated_at));

  const old = db.prepare('SELECT last_lat,last_lon,last_fix_at FROM status WHERE device_id=?').get(deviceId);
  let ll;
  if (hasFix) ll = [lat, lon, gps.updated_at || reported];
  else if (old) ll = [old.last_lat, old.last_lon, old.last_fix_at];
  else ll = [null, null, null];

  // Laporan lama yang telat datang tidak menimpa status yang lebih baru.
  db.prepare(`INSERT INTO status(device_id,reported_at,received_at,payload,last_lat,last_lon,last_fix_at)
              VALUES(?,?,?,?,?,?,?)
              ON CONFLICT(device_id) DO UPDATE SET reported_at=excluded.reported_at,
                received_at=excluded.received_at, payload=excluded.payload,
                last_lat=excluded.last_lat, last_lon=excluded.last_lon,
                last_fix_at=excluded.last_fix_at
              WHERE excluded.reported_at >= status.reported_at`)
    .run(deviceId, reported, now, JSON.stringify(payload), ll[0], ll[1], ll[2]);

  if (hasFix) {
    saveLocation(deviceId, fixAt, now, lat, lon, gps.speed_kmh, gps.satellites,
      body.security && body.security.distance_from_home_m,
      (body.security && body.security.alarm_active) === true);
  }
  touch(deviceId, now, interval);
  return nextHeartbeat(deviceId);
}

/** Buat event (Bagian 7.3) dari sisi server. event_id unik per jenis + detik.
 *  `extra` ditumpuk ke payload — dipakai untuk `mode` (mode perangkat saat kejadian,
 *  dasar pengelompokan riwayat per sesi) dan `mode_from`/`mode_to` pada mode_changed. */
function addEvent(deviceId, etype, severity, occurred, reasons, loc, dist, batt, extra) {
  // Kunci unik per detik. Untuk mode_changed ditambahkan transisinya, supaya dua
  // perpindahan mode dalam detik yang sama tidak saling menimpa (INSERT OR IGNORE).
  const idKey = extra && extra.mode_from ? `-${extra.mode_from}_to_${extra.mode_to}` : '';
  const eid = `${deviceId}-${etype}-${Math.floor(Date.parse(occurred) / 1000)}${idKey}`;
  const ev = {
    schema_version: 1, event_id: eid, device_id: deviceId, event_type: etype,
    severity, occurred_at: occurred, reason: reasons, location: loc,
    distance_from_home_m: dist, battery: batt,
    ...(extra || {}),
  };
  const cur = db.prepare(`INSERT OR IGNORE INTO events(event_id,device_id,event_type,severity,
                          occurred_at,received_at,payload) VALUES(?,?,?,?,?,?,?)`)
    .run(eid, deviceId, etype, severity, occurred, nowIso(), JSON.stringify(ev));
  if (cur.changes === 1 && loc && loc.gps_fix) {
    saveLocation(deviceId, occurred, nowIso(), loc.latitude, loc.longitude, null, null, dist,
      etype === 'security_alarm');
  }
  return cur.changes === 1 ? ev : null;
}

/**
 * Titik nol (baseline) besar-medan akselerometer, dalam m/s².
 *
 * Saat kendaraan diam, |mag - 9,81| menyisakan offset alat (mis. 0,50 m/s²)
 * sehingga tile "Gerakan" tidak pernah membaca 0. Baseline inilah yang dipakai:
 *   acceleration_mps2 = |mag - baseline|
 *   - sampel pertama (baseline kosong) -> langsung dijadikan acuan
 *   - ada getaran                        -> dibekukan, supaya guncangan tetap terbaca
 *   - tidak bergerak                     -> ditarik lambat (EMA 5%) menuju pembacaan
 *     baru, sehingga diam = 0,00 tanpa perlu kalibrasi ulang
 *   - selisih sangat jauh (>3 m/s²)      -> melompat (pulih dari baseline saat diguncang)
 * Bisa diset ulang kapan saja lewat POST /motion/zero (tombol "Kalibrasi nol").
 */
function nextAccelBaseline(prev, mag, vibration, mpuOk) {
  if (!mpuOk || !Number.isFinite(mag)) return Number.isFinite(prev) ? prev : null;
  if (!Number.isFinite(prev)) return Math.round(mag * 100) / 100;
  if (vibration) return prev;
  const d = mag - prev;
  const next = Math.abs(d) > 3 ? mag : prev + 0.05 * d;
  return Math.round(next * 1000) / 1000;
}

/** Ambil (sekalian membuat bila belum ada) baris command perangkat. */
function getCommand(deviceId) {
  db.prepare('INSERT OR IGNORE INTO device_commands(device_id, updated_at) VALUES(?,?)')
    .run(deviceId, nowIso());
  const r = db.prepare('SELECT * FROM device_commands WHERE device_id=?').get(deviceId);
  syncRelay1(deviceId, r);
  return {
    relay1: r.relay1, relay1_manual: Boolean(r.relay1_manual), relay2: r.relay2,
    alarm_active: Boolean(r.alarm_latched),
    mode: r.mode, geofence_radius_m: r.geofence_radius_m, shock_threshold: r.shock_threshold,
    home_valid: Boolean(r.home_valid), home_lat: r.home_lat, home_lng: r.home_lng,
    accel_baseline: r.accel_baseline ?? null,
    // Offset kalibrasi mounting (null = default .env) — tombol "Set posisi datar".
    mount_pitch_deg: r.mount_pitch_deg ?? null,
    mount_roll_deg: r.mount_roll_deg ?? null,
  };
}

/**
 * Kontak mesin (Relay 1) dikelola server — firmware hanya menuruti command:
 *   relay1_manual = 1 -> nilai relay1 dipakai apa adanya (tombol emergency /
 *                        "Aktifkan motor" di overwatch), sampai kembali ke auto
 *                        atau mode berubah.
 *   relay1_manual = 0 -> OFF bila mode armed/overwatch ATAU kendaraan berada di
 *                        luar semua zona aktif; selainnya (powersafe & di dalam
 *                        zona aman) ON / normal.
 * Dipanggil dari getCommand() supaya selalu segar tiap perangkat polling.
 */
function syncRelay1(deviceId, r) {
  if (r.relay1_manual) return r.relay1;
  const p = getPayload(deviceId) || {};
  const sec = p.security || {};
  const reportedMode = p.power && p.power.operating_mode;
  const outside = sec.geofence_inside === false;
  // Kunci bila MODE PERINTAH atau MODE LAPORAN salah satunya armed/overwatch —
  // konservatif: kontak baru boleh ON kalau dua-duanya bilang bukan armed/overwatch.
  const locked = r.mode === 'armed' || r.mode === 'overwatch'
    || reportedMode === 'armed' || reportedMode === 'overwatch';
  const want = outside || locked ? 0 : 1;
  if (r.relay1 !== want) {
    db.prepare('UPDATE device_commands SET relay1=?, updated_at=? WHERE device_id=?')
      .run(want, nowIso(), deviceId);
    r.relay1 = want;
  }
  return want;
}

// ---------------------------------------------------------------------------
// Zona aman (multi-home). Aman bila posisi ada di DALAM minimal satu zona
// aktif (OR logic). Bila belum ada zona, geofence lama (HOME + radius) tetap
// dipakai supaya perangkat yang sudah berjalan tidak kehilangan perlindungan.
// ---------------------------------------------------------------------------
function listZones(deviceId, onlyActive = false) {
  const rows = onlyActive
    ? db.prepare(`SELECT zone_id,name,lat,lng,radius_m,active FROM safe_zones
                  WHERE device_id=? AND active=1 ORDER BY created_at`).all(deviceId)
    : db.prepare(`SELECT zone_id,name,lat,lng,radius_m,active FROM safe_zones
                  WHERE device_id=? ORDER BY created_at`).all(deviceId);
  return rows.map(z => ({ ...z, active: Boolean(z.active) }));
}

/** Evaluasi OR: inside=true bila posisi di dalam minimal satu zona aktif. */
function evalZones(lat, lng, zones) {
  let nearest = null;
  let insideZone = null;
  for (const z of zones) {
    const d = haversineM(lat, lng, z.lat, z.lng);
    if (nearest === null || d < nearest.dist_m) nearest = { zone: z, dist_m: d };
    // Zona yang benar-benar memuat posisi dipakai sebagai acuan jarak/radius,
    // supaya zona_name tidak menunjuk zona lain yang kebetulan lebih dekat pusatnya.
    if (d <= z.radius_m && (insideZone === null || d < insideZone.dist_m)) {
      insideZone = { zone: z, dist_m: d };
    }
  }
  return { inside: insideZone !== null, nearest, insideZone };
}

/** Validasi body zona. partial=true untuk PATCH (hanya field yang dikirim). */
function validateZone(body, partial = false) {
  if (!isDict(body)) throw bad('body: Input should be a valid dictionary');
  const out = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.trim().length > 60) {
      throw bad('name: harus string 1-60 karakter');
    }
    out.name = body.name.trim();
  }
  if (!partial || body.lat !== undefined) {
    if (typeof body.lat !== 'number' || !Number.isFinite(body.lat) || body.lat < -90 || body.lat > 90) {
      throw bad('lat: harus angka -90 sampai 90');
    }
    out.lat = body.lat;
  }
  if (!partial || body.lng !== undefined) {
    if (typeof body.lng !== 'number' || !Number.isFinite(body.lng) || body.lng < -180 || body.lng > 180) {
      throw bad('lng: harus angka -180 sampai 180');
    }
    out.lng = body.lng;
  }
  if (!partial || body.radius_m !== undefined) {
    if (typeof body.radius_m !== 'number' || !Number.isFinite(body.radius_m)
        || body.radius_m < 1 || body.radius_m > 5000) {
      throw bad('radius_m: harus angka 1-5000');
    }
    out.radius_m = body.radius_m;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') throw bad('active: harus boolean');
    out.active = body.active ? 1 : 0;
  }
  if (partial && Object.keys(out).length === 0) {
    throw bad('Tidak ada field zona yang diubah');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aplikasi
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');

// ---------------------------------------------------------------------------
// Web-testing (dashboard uji + halaman Debug) dipasang sebagai sub-app di
// route tersembunyi supaya tidak terlihat dari dashboard publik.
//   Dashboard : http://<ip>:<PORT>/​_testing/
//   Debug     : http://<ip>:<PORT>/​_testing/#/debug
// Ganti lewat env SMARTGUARD_TESTING_ROUTE, matikan dengan SMARTGUARD_TESTING=0.
// ---------------------------------------------------------------------------
const TESTING_ROUTE = (process.env.SMARTGUARD_TESTING_ROUTE || '/_testing').replace(/\/+$/, '') || '/_testing';
if (process.env.SMARTGUARD_TESTING !== '0') {
  // Aset frontend dibangun dengan base relatif, jadi "/​_testing" tanpa garis
  // miring harus dialihkan dulu supaya ./assets resolve ke /​_testing/assets.
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path === TESTING_ROUTE) {
      return res.redirect(TESTING_ROUTE + '/');
    }
    next();
  });
  // Jembatan baca menunjuk ke dirinya sendiri: dashboard uji melihat perangkat
  // yang mengirim ke endpoint legacy di root (POST /api/telemetry). Command dari
  // dashboard uji diteruskan ke SQLite supaya ESP32 asli menerimanya.
  const selfHost = (HOST === '0.0.0.0' || HOST === '::' || !HOST) ? '127.0.0.1' : HOST;
  configureTesting({
    backendUrl: process.env.BACKEND_URL ?? `http://${selfHost}:${PORT}`,
    forwardCommands: process.env.SMARTGUARD_TESTING_FORWARD !== '0',
  });
  app.use(TESTING_ROUTE, testingApp);
}

app.use(express.json({ limit: '1mb' }));

// CORS hanya perlu bila frontend di-host di origin lain, mis. SMARTGUARD_CORS_ORIGINS=https://app.contoh.com
const ORIGINS = (process.env.SMARTGUARD_CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
if (ORIGINS.length) {
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT');
      res.setHeader('Access-Control-Allow-Headers', '*');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
}

if (ACCESS_LOG) {
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - started}ms`));
    next();
  });
}

// ---------------------------------------------------------------------------
// Endpoint perangkat (Bagian 7)
// ---------------------------------------------------------------------------
app.post(`${API}/devices/:device_id/heartbeat`, (req, res) => {
  deviceAuth(req);
  const now = nowIso();
  let interval = null;
  if (req.body !== undefined && req.body !== null) {
    if (!isDict(req.body)) throw bad('body: Input should be a valid dictionary');
    interval = intervalFrom(req.body.reported_at, req.body.power && req.body.power.next_heartbeat_due_at);
  }
  touch(req.params.device_id, now, interval);
  res.json(ok({
    device_id: req.params.device_id,
    received_at: now,
    next_heartbeat_seconds: nextHeartbeat(req.params.device_id),
  }));
});

app.post(`${API}/devices/:device_id/telemetry`, (req, res) => {
  deviceAuth(req);
  const body = validateTelemetry(bodyObject(req));
  if (body.device_id !== req.params.device_id) {
    throw new ApiError(400, 'device_id pada body tidak sama dengan URL');
  }
  const nxt = storeTelemetry(req.params.device_id, body);
  res.json(ok({ device_id: req.params.device_id, received_at: nowIso(), next_heartbeat_seconds: nxt }));
});

app.post(`${API}/devices/:device_id/events`, (req, res) => {
  deviceAuth(req);
  const body = validateEvent(bodyObject(req));
  if (body.device_id !== req.params.device_id) {
    throw new ApiError(400, 'device_id pada body tidak sama dengan URL');
  }
  const now = nowIso();
  const payload = normalizeFields(body, EVENT_FIELDS);
  if (payload.reason === null) payload.reason = [];
  // Sisi device tidak wajib mengirim mode; lengkapi dari status terakhir supaya
  // event ikut terkelompok per sesi mode di riwayat dashboard.
  if (typeof payload.mode !== 'string' || payload.mode === '') {
    const p = getPayload(req.params.device_id);
    const m = p && p.power && p.power.operating_mode;
    if (typeof m === 'string' && m) payload.mode = m;
  }
  const cur = db.prepare(`INSERT OR IGNORE INTO events(event_id,device_id,event_type,severity,
                          occurred_at,received_at,payload) VALUES(?,?,?,?,?,?,?)`)
    .run(body.event_id, req.params.device_id, body.event_type, body.severity,
      fmt(parseTs(body.occurred_at)), now, JSON.stringify(payload));
  const isNew = cur.changes === 1;
  const loc = body.location || {};
  if (loc.gps_fix === true && validCoord(loc.latitude, loc.longitude)) {
    saveLocation(req.params.device_id, fmt(parseTs(body.occurred_at)), now, loc.latitude,
      loc.longitude, null, null, body.distance_from_home_m, body.event_type === 'security_alarm');
  }
  touch(req.params.device_id, now);
  if (isNew) notify(payload);
  res.json(ok({
    event_id: body.event_id, received_at: now, duplicate: !isNew,
    next_heartbeat_seconds: nextHeartbeat(req.params.device_id),
  }));
});

// ---------------------------------------------------------------------------
// Endpoint web app
// ---------------------------------------------------------------------------
app.get(`${API}/devices/:device_id/status`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const dev = db.prepare('SELECT * FROM devices WHERE device_id=?').get(deviceId);
  const st = db.prepare('SELECT reported_at, received_at, payload FROM status WHERE device_id=?').get(deviceId);
  if (!dev) {
    return res.json(ok({
      device_id: deviceId, connection: 'never', last_seen_at: null, received_at: null,
      age_seconds: null, reported_at: null, report: null,
    }));
  }
  const lastSeen = parseTs(dev.last_seen_at);
  const age = lastSeen ? Math.trunc((Date.now() - lastSeen.getTime()) / 1000) : null;
  const conn = age !== null && age > OFFLINE_AFTER_S ? 'offline' : 'online';
  const report = st ? JSON.parse(st.payload) : null;
  // Payload Bagian 7.2 ditaruh di level atas (sesuai README frontend) dan tetap disalin di "report".
  return res.json(ok({
    ...(report || {}),
    device_id: deviceId,
    connection: conn,
    last_seen_at: dev.last_seen_at,
    received_at: st ? st.received_at : null,
    age_seconds: age,
    expected_interval_seconds: dev.interval_s,
    reported_at: st ? st.reported_at : null,
    report,
  }));
});

app.get(`${API}/devices/:device_id/location`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const r = db.prepare('SELECT last_lat,last_lon,last_fix_at FROM status WHERE device_id=?').get(deviceId);
  const has = Boolean(r && r.last_lat !== null);
  return res.json(ok({
    device_id: deviceId,
    has_fix: has,
    latitude: has ? r.last_lat : null,
    longitude: has ? r.last_lon : null,
    fix_at: has ? r.last_fix_at : null,
  }));
});

app.get(`${API}/devices/:device_id/locations`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const limit = intQuery(req.query.limit, 100, 1, 500, 'limit');
  const since = req.query.since;
  let sinceS = null;
  if (since !== undefined) {
    const dt = parseTs(since);
    if (!dt || !hasTimeZone(since)) {
      throw new ApiError(400, 'since harus ISO 8601 dengan zona waktu, contoh 2026-11-03T00:00:00Z');
    }
    sinceS = fmt(dt);
  }
  const rows = db.prepare(`SELECT recorded_at, latitude, longitude, speed_kmh, satellites,
                           distance_from_home_m, alarm FROM locations
                           WHERE device_id=? AND (? IS NULL OR recorded_at >= ?)
                           ORDER BY recorded_at DESC LIMIT ?`)
    .all(deviceId, sinceS, sinceS, limit);
  return res.json(ok({
    items: rows.map(r => ({ ...r, alarm: Boolean(r.alarm) })),
    limit,
  }));
});

app.get(`${API}/devices/:device_id/battery`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const p = getPayload(deviceId);
  return res.json(ok({ device_id: deviceId, battery: (p || {}).battery ?? null }));
});

// Kalibrasi nol akselerometer: jadikan pembacaan besar-medan TERAKHIR sebagai titik
// 0 m/s² (tombol "Kalibrasi nol" di dashboard). Sebaiknya dijalankan saat kendaraan
// diam — tile "Gerakan" lalu membaca 0,00 sampai ada guncangan nyata.
app.post(`${API}/devices/:device_id/motion/zero`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const p = getPayload(deviceId) || {};
  const total = p.motion && p.motion.accel_total;
  if (!Number.isFinite(total)) {
    throw new ApiError(409, 'Belum ada pembacaan akselerometer — coba lagi setelah laporan berikutnya');
  }
  getCommand(deviceId);
  db.prepare('UPDATE device_commands SET accel_baseline=?, updated_at=? WHERE device_id=?')
    .run(total, nowIso(), deviceId);
  return res.json(ok({ device_id: deviceId, accel_baseline: total }));
});

// Set posisi datar (kalibrasi mounting dari web): jadikan orientasi TERAKHIR sebagai
// acuan 0° (tombol "Set posisi datar" di panel Posisi Kendaraan). Dipakai saat alat
// terpasang miring — sekali tekan, posisi kendaraan sekarang dianggap "datar"
// (pitch/roll 0°, avatar 3D tegak) dan berlaku sampai disetel ulang. Tersimpan per
// perangkat, langsung berlaku tanpa restart server.
// DELETE mengembalikan ke offset default (.env MPU_MOUNT_PITCH / MPU_MOUNT_ROLL).
app.post(`${API}/devices/:device_id/pose/zero`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const p = getPayload(deviceId) || {};
  const mo = p.motion || {};
  const cmd = getCommand(deviceId);
  // Sudut mentah: baca field raw tersimpan; laporan lama (sebelum field raw ada)
  // dipulihkan dari nilai terkalibrasi + offset yang berlaku (raw ≈ offset + arah × nilai).
  let rawPitch = Number.isFinite(mo.pitch_raw_deg) ? mo.pitch_raw_deg : null;
  let rawRoll = Number.isFinite(mo.roll_raw_deg) ? mo.roll_raw_deg : null;
  if (rawPitch === null && Number.isFinite(mo.pitch_deg)) {
    const m = Number.isFinite(cmd.mount_pitch_deg) ? cmd.mount_pitch_deg : MOUNT_PITCH_DEG;
    rawPitch = wrapDeg(m + MOUNT_PITCH_SIGN * mo.pitch_deg);
  }
  if (rawRoll === null && Number.isFinite(mo.roll_deg)) {
    const m = Number.isFinite(cmd.mount_roll_deg) ? cmd.mount_roll_deg : MOUNT_ROLL_DEG;
    rawRoll = wrapDeg(m + MOUNT_ROLL_SIGN * mo.roll_deg);
  }
  if (rawPitch === null || rawRoll === null) {
    throw new ApiError(409, 'Belum ada pembacaan orientasi MPU — coba lagi setelah laporan berikutnya');
  }
  db.prepare('UPDATE device_commands SET mount_pitch_deg=?, mount_roll_deg=?, updated_at=? WHERE device_id=?')
    .run(rawPitch, rawRoll, nowIso(), deviceId);
  const stamped = restampPose(deviceId, rawPitch, rawRoll, rawPitch, rawRoll);
  return res.json(ok({
    device_id: deviceId,
    mount_pitch_deg: Math.round(rawPitch * 100) / 100,
    mount_roll_deg: Math.round(rawRoll * 100) / 100,
    pitch_deg: stamped ? stamped.pitch : 0,
    roll_deg: stamped ? stamped.roll : 0,
  }));
});

app.delete(`${API}/devices/:device_id/pose/zero`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const p = getPayload(deviceId) || {};
  const mo = p.motion || {};
  getCommand(deviceId);
  db.prepare('UPDATE device_commands SET mount_pitch_deg=NULL, mount_roll_deg=NULL, updated_at=? WHERE device_id=?')
    .run(nowIso(), deviceId);
  // Payload tersimpan ikut dihitung ulang bila sudut mentahnya tersedia; kalau
  // tidak, laporan berikutnya otomatis memakai offset default lagi.
  const stamped = Number.isFinite(mo.pitch_raw_deg) && Number.isFinite(mo.roll_raw_deg)
    ? restampPose(deviceId, mo.pitch_raw_deg, mo.roll_raw_deg, MOUNT_PITCH_DEG, MOUNT_ROLL_DEG)
    : null;
  return res.json(ok({
    device_id: deviceId,
    mount_pitch_deg: null,
    mount_roll_deg: null,
    pitch_deg: stamped ? stamped.pitch : null,
    roll_deg: stamped ? stamped.roll : null,
  }));
});

/** Hitung ulang orientasi pada payload tersimpan setelah offset mounting berubah,
 *  supaya panel Posisi Kendaraan langsung menampilkan hasilnya tanpa menunggu
 *  laporan berikutnya. Mengembalikan ringkasan sudut baru atau null bila tidak ada data. */
function restampPose(deviceId, rawPitch, rawRoll, mountP, mountR) {
  const r = db.prepare('SELECT payload FROM status WHERE device_id=?').get(deviceId);
  if (!r) return null;
  const p = JSON.parse(r.payload);
  const mo = p.motion || {};
  mo.pitch_raw_deg = Math.round(rawPitch * 10) / 10;
  mo.roll_raw_deg = Math.round(rawRoll * 10) / 10;
  mo.pitch_deg = calibPitch(rawPitch, mountP);
  mo.roll_deg = calibRoll(rawRoll, mountR);
  p.motion = mo;
  db.prepare('UPDATE status SET payload=? WHERE device_id=?').run(JSON.stringify(p), deviceId);
  return { pitch: mo.pitch_deg, roll: mo.roll_deg };
}

app.get(`${API}/devices/:device_id/events`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const limit = intQuery(req.query.limit, 20, 1, 100, 'limit');
  let offset = intQuery(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
  const cursor = req.query.cursor;
  if (cursor !== undefined) {                      // cursor = posisi awal halaman berikutnya (dari next_cursor)
    if (!/^\d+$/.test(String(cursor))) throw bad('cursor: Input should be a valid integer');
    offset = Number(cursor);
  }
  const rows = db.prepare(`SELECT payload, received_at, acknowledged_at FROM events
                           WHERE device_id=? ORDER BY occurred_at DESC LIMIT ? OFFSET ?`)
    .all(deviceId, limit + 1, offset);
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map(r => ({
    ...JSON.parse(r.payload), received_at: r.received_at, acknowledged_at: r.acknowledged_at,
  }));
  return res.json(ok({
    items, limit, offset, next_cursor: more ? String(offset + limit) : null,
  }));
});

app.post(`${API}/devices/:device_id/events/:event_id/acknowledge`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const cur = db.prepare(`UPDATE events SET acknowledged_at=COALESCE(acknowledged_at, ?)
                          WHERE event_id=? AND device_id=?`)
    .run(nowIso(), req.params.event_id, deviceId);
  if (cur.changes === 0) throw new ApiError(404, 'Event tidak ditemukan');
  return res.json(ok({ event_id: req.params.event_id, acknowledged: true }));
});

// ---------------------------------------------------------------------------
// Perintah ke perangkat (disimpan di server, diambil perangkat saat polling)
// ---------------------------------------------------------------------------
app.get(`${API}/devices/:device_id/command`, (req, res) => {
  knownDevice(req.params.device_id);
  return res.json(ok(getCommand(req.params.device_id)));
});

app.put(`${API}/devices/:device_id/command`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const changes = validateCommandUpdate(bodyObject(req));
  getCommand(deviceId);
  for (const [k, v] of Object.entries(changes)) {
    // k berasal dari daftar COMMAND_KEYS (daftar tetap), aman dipakai sebagai nama kolom.
    db.prepare(`UPDATE device_commands SET ${k}=?, updated_at=? WHERE device_id=?`)
      .run(typeof v === 'boolean' ? (v ? 1 : 0) : v, nowIso(), deviceId);
  }
  return res.json(ok(getCommand(deviceId)));
});

app.post(`${API}/devices/:device_id/alarm/reset`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  getCommand(deviceId);
  // relay2 ikut dimatikan: server yang menyalakan tlakson saat alarm (lihat tepi
  // alarm di POST /api/telemetry), jadi reset harus mengembalikannya ke normal.
  db.prepare('UPDATE device_commands SET alarm_latched=0, relay2=0, updated_at=? WHERE device_id=?')
    .run(nowIso(), deviceId);
  // Reset alarm = mengakui semua kejadian alarm yang masih belum diakui, supaya
  // riwayat tidak menumpuk baris "belum diakui" setelah alarm ditangani.
  const acked = db.prepare(`UPDATE events SET acknowledged_at=COALESCE(acknowledged_at, ?)
                            WHERE device_id=? AND event_type='security_alarm'
                              AND acknowledged_at IS NULL`)
    .run(nowIso(), deviceId);
  return res.json(ok({ ...getCommand(deviceId), acknowledged_events: acked.changes }));
});

app.post(`${API}/devices/:device_id/home/current`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const r = db.prepare('SELECT last_lat,last_lon FROM status WHERE device_id=?').get(deviceId);
  if (!r || r.last_lat === null) {
    throw new ApiError(409, 'Belum ada posisi GPS yang valid untuk dijadikan titik awal');
  }
  getCommand(deviceId);
  db.prepare('UPDATE device_commands SET home_lat=?, home_lng=?, home_valid=1, updated_at=? WHERE device_id=?')
    .run(r.last_lat, r.last_lon, nowIso(), deviceId);
  return res.json(ok(getCommand(deviceId)));
});

// ---------------------------------------------------------------------------
// Zona aman (multi-home) — CRUD dari dashboard produksi
// ---------------------------------------------------------------------------
app.get(`${API}/devices/:device_id/zones`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  return res.json(ok(listZones(deviceId)));
});

app.post(`${API}/devices/:device_id/zones`, (req, res) => {
  const deviceId = req.params.device_id;
  knownDevice(deviceId);
  const z = validateZone(bodyObject(req));
  const id = crypto.randomUUID();
  const now = nowIso();
  db.prepare(`INSERT INTO safe_zones(zone_id,device_id,name,lat,lng,radius_m,active,created_at,updated_at)
              VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(id, deviceId, z.name, z.lat, z.lng, z.radius_m, z.active ?? 1, now, now);
  return res.status(201).json(ok(listZones(deviceId).find(x => x.zone_id === id)));
});

app.patch(`${API}/devices/:device_id/zones/:zone_id`, (req, res) => {
  const { device_id: deviceId, zone_id: zoneId } = req.params;
  knownDevice(deviceId);
  const existing = db.prepare('SELECT * FROM safe_zones WHERE zone_id=? AND device_id=?').get(zoneId, deviceId);
  if (!existing) throw new ApiError(404, 'Zona tidak ditemukan');
  const changes = validateZone(bodyObject(req), true);
  const merged = { ...existing, ...changes };
  db.prepare(`UPDATE safe_zones SET name=?, lat=?, lng=?, radius_m=?, active=?, updated_at=?
              WHERE zone_id=? AND device_id=?`)
    .run(merged.name, merged.lat, merged.lng, merged.radius_m, merged.active ? 1 : 0, nowIso(), zoneId, deviceId);
  return res.json(ok(listZones(deviceId).find(x => x.zone_id === zoneId)));
});

app.delete(`${API}/devices/:device_id/zones/:zone_id`, (req, res) => {
  const { device_id: deviceId, zone_id: zoneId } = req.params;
  knownDevice(deviceId);
  const cur = db.prepare('DELETE FROM safe_zones WHERE zone_id=? AND device_id=?').run(zoneId, deviceId);
  if (cur.changes === 0) throw new ApiError(404, 'Zona tidak ditemukan');
  return res.json(ok({ zone_id: zoneId, deleted: true }));
});

// ---------------------------------------------------------------------------
// Kompatibilitas firmware main_1.cpp: POST /api/telemetry & GET /api/command
// ---------------------------------------------------------------------------
function haversineM(lat1, lon1, lat2, lon2) {
  const toRad = x => x * Math.PI / 180;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 6371000.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------------------------------------------------------------------------
// Penghalusan posisi GPS (server)
// ---------------------------------------------------------------------------
// Receiver bawaan (NEO-6M + antena standar) punya jitter beberapa meter. Saat
// kendaraan PARKIR goyangan itu membuat jarak ke zona bolak-balik -> alarm
// geofence palsu. Selama hampir diam, posisi yang dipakai (geofence, riwayat,
// peta) adalah RATA-RATA jendela sampel terakhir. Begitu kendaraan bergerak —
// atau lompatan tak wajar berulang — jendela dibuang dan nilai mentah dipakai
// kembali, jadi tidak ada lag saat berkendara. (Firmware tidak perlu di-flash;
// tingkat lanjut: kirim hdop + SBAS, lihat docs.)
const GPS_SMOOTH_SPEED_KMH = numEnv('GPS_SMOOTH_SPEED_KMH', 1.5); // dianggap bergerak
const GPS_WINDOW = 20;              // sampel yang dirata-ratakan (±20 detik @ 1 Hz)
const GPS_OUTLIER_M = 30;           // lompatan > ini saat diam = mencurigakan
const GPS_OUTLIER_STREAK = 2;       // 2x berturut-turut -> kendaraan memang dipindah
const GPS_ACC_MIN_SAMPLES = 5;      // minimal ini sampel untuk memperkirakan akurasi
const GPS_NOMINAL_M = numEnv('GPS_NOMINAL_M', 2.5); // CEP tipikal NEO-6M tanpa SBAS

const gpsWindows = new Map(); // device_id -> { samples: [{lat,lng}], rejectStreak }

function meanPos(samples) {
  let la = 0, ln = 0;
  for (const s of samples) { la += s.lat; ln += s.lng; }
  return { lat: la / samples.length, lng: ln / samples.length };
}

/**
 * Estimasi akurasi posisi (meter) saat diam. Digabungkan secara RMS dari dua
 * komponen yang jujur:
 *   1. sebaran terukur jendela (goyangan receiver saat parkir) ×1.5
 *   2. lantai tipikal receiver NEO-6M tanpa SBAS (±2,5 m CEP) — sebaran kecil
 *      TIDAK membuat klaim akurasi yang terlalu optimis
 * Ini perkiraan, bukan nilai PES bawaan receiver (firmware belum kirim hdop).
 */
function accuracyOf(samples, mean) {
  if (samples.length < GPS_ACC_MIN_SAMPLES) return null;
  let sum2 = 0;
  for (const s of samples) {
    const d = haversineM(mean.lat, mean.lng, s.lat, s.lng);
    sum2 += d * d;
  }
  const rms = Math.sqrt(sum2 / samples.length);
  return Math.round(Math.sqrt(GPS_NOMINAL_M ** 2 + (1.5 * rms) ** 2) * 10) / 10;
}

/**
 * Posisi efektif untuk satu laporan. Mengembalikan {lat, lng, accuracy_m,
 * smoothed, rejected}. Lompatan saat diam ditolak sekali dulu (pakai rata-rata);
 * bila terjadi 2x berturut dianggap perpindahan nyata dan jendela di-reset.
 */
function smoothGps(deviceId, lat, lng, speedKmh) {
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  const raw = { lat: r6(lat), lng: r6(lng) };
  const st = gpsWindows.get(deviceId) || { samples: [], rejectStreak: 0 };
  const moving = Number.isFinite(speedKmh) && speedKmh >= GPS_SMOOTH_SPEED_KMH;

  if (moving || st.samples.length === 0) {
    gpsWindows.set(deviceId, { samples: moving ? [] : [raw], rejectStreak: 0 });
    return { ...raw, accuracy_m: null, smoothed: false, rejected: false };
  }

  const mean = meanPos(st.samples);
  if (haversineM(mean.lat, mean.lng, raw.lat, raw.lng) > GPS_OUTLIER_M) {
    st.rejectStreak += 1;
    if (st.rejectStreak >= GPS_OUTLIER_STREAK) {
      gpsWindows.set(deviceId, { samples: [raw], rejectStreak: 0 });
      return { ...raw, accuracy_m: null, smoothed: false, rejected: false };
    }
    gpsWindows.set(deviceId, st);
    return { lat: r6(mean.lat), lng: r6(mean.lng),
      accuracy_m: accuracyOf(st.samples, mean), smoothed: true, rejected: true };
  }

  st.rejectStreak = 0;
  st.samples.push(raw);
  if (st.samples.length > GPS_WINDOW) st.samples.shift();
  gpsWindows.set(deviceId, st);
  const m = meanPos(st.samples);
  return { lat: r6(m.lat), lng: r6(m.lng), accuracy_m: accuracyOf(st.samples, m),
    smoothed: st.samples.length > 1, rejected: false };
}

// ---------------------------------------------------------------------------
// Kalibrasi mounting MPU6050
// ---------------------------------------------------------------------------
// Papan dipasang TERBALIK pada kendaraan, jadi motor yang berdiri tegak
// (posisi paling datar / default) terbaca pitch ≈ -1.3° dan roll ≈ -175.5°.
// Offset di bawah mengubah sudut mentah firmware menjadi orientasi kendaraan:
//   tegak (default) = 0° · hidung naik = pitch positif · miring kanan = roll positif.
// Nilai mentahnya tetap dipakai apa adanya untuk deteksi getaran.
// Bila papan dipasang ulang, setel ulang lewat tombol "Set posisi datar" di
// dashboard (POST /pose/zero) — offset tersimpan per perangkat dan langsung
// berlaku tanpa restart. Nilai default di bawah (atau .env MPU_MOUNT_PITCH /
// MPU_MOUNT_ROLL) tetap dipakai sebelum tombol itu ditekan.
function numEnv(key, dflt) {
  const raw = process.env[key];
  const v = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(v) ? v : dflt;
}
const MOUNT_PITCH_DEG = numEnv('MPU_MOUNT_PITCH', -1.3);
const MOUNT_ROLL_DEG = numEnv('MPU_MOUNT_ROLL', -175.5);

// Arah sudut. Papan yang terpasang terbalik membuat ARAH putaran ikut terbalik:
// roll (kiri/kanan) sudah dibalik (-1) — melipat motor ke kanan jadi roll positif.
// Pitch (hidung naik) masih ikut mentah; kalau ternyata juga kebalik, set
// MPU_PITCH_SIGN=-1 di .env lalu restart.
const MOUNT_ROLL_SIGN = numEnv('MPU_ROLL_SIGN', -1);
const MOUNT_PITCH_SIGN = numEnv('MPU_PITCH_SIGN', 1);

// Lantai bising akselerometer (m/s²): noise MPU6050 sendiri ±0,1 m/s², jadi selisih
// lebih kecil dari ini dianggap diam — tile "Gerakan" tidak berkedip 0,03/0,08 saat
// parkir. Guncangan nyata jauh di atas ini dan tetap terbaca.
const ACCEL_DEADBAND_MPS2 = numEnv('MPU_ACCEL_DEADBAND', 0.1);

/** Bawa sudut ke rentang [-180, 180) — roll yang melewati ±180 tidak boleh jadi lompatan ~360°. */
function wrapDeg(d) {
  return (((d + 180) % 360) + 360) % 360 - 180;
}
/** Sudut mentah firmware -> orientasi kendaraan (dibulatkan 1 desimal).
 *  `mountDeg` = offset kalibrasi mounting per perangkat (tombol "Set posisi datar"
 *  di dashboard); bila belum pernah disetel (null), pakai konstanta default di atas. */
function calibPitch(raw, mountDeg) {
  const m = Number.isFinite(mountDeg) ? mountDeg : MOUNT_PITCH_DEG;
  return Math.round(MOUNT_PITCH_SIGN * (raw - m) * 10) / 10;
}
// wrap dulu (lewat ±180 tidak boleh jadi lompatan ~360°), baru dibalik arahnya.
function calibRoll(raw, mountDeg) {
  const m = Number.isFinite(mountDeg) ? mountDeg : MOUNT_ROLL_DEG;
  return Math.round(MOUNT_ROLL_SIGN * wrapDeg(raw - m) * 10) / 10;
}

/** Payload legacy (JSON datar dari firmware) -> bentuk Bagian 7.2. */
function buildLegacyPayload(deviceId, body, cmd, prev, now, nowMs) {
  const fix = body.gps_fix === true && validCoord(body.lat, body.lng);
  const mag = Math.sqrt(body.mpu_ax ** 2 + body.mpu_ay ** 2 + body.mpu_az ** 2);
  // Pin ADC yang mengambang (pembagi tegangan belum terpasang) membaca nilai acak kecil, dan firmware
  // mengirim 0 V sampai pembacaan baterai pertama. Baterai Li-ion 1S lewat pembagi 2:1 tidak mungkin di bawah ~2 V.
  const measured = body.battery_v >= 2.0;
  const mpuOk = !(body.mpu_ax === 0 && body.mpu_ay === 0 && body.mpu_az === 0); // nol semua = MPU6050 tidak terbaca
  // Titik nol akselerometer (lihat nextAccelBaseline) — supaya saat kendaraan diam
  // tile "Gerakan" membaca 0,00 m/s², bukan sisa offset alat.
  const baseline = nextAccelBaseline(cmd.accel_baseline, mag, body.mpu_vibration === true, mpuOk);
  // Orientasi kendaraan (derajat): pakai mpu_pitch/mpu_roll dari firmware (v5.3.0),
  // fallback hitung dari akselerometer per-sumbu. Dipakai avatar 3D di dashboard.
  // Keduanya lewat kalibrasi mounting di atas supaya posisi tegak = 0°. Sudut mentah
  // ikut disimpan (pitch_raw_deg/roll_raw_deg) — dipakai tombol "Set posisi datar".
  let pitchDeg = null, rollDeg = null, rawPitch = null, rawRoll = null;
  if (mpuOk) {
    if (Number.isFinite(body.mpu_pitch) && Number.isFinite(body.mpu_roll)) {
      rawPitch = body.mpu_pitch;
      rawRoll = body.mpu_roll;
    } else if (Number.isFinite(body.mpu_ax) && Number.isFinite(body.mpu_ay) && Number.isFinite(body.mpu_az)) {
      const radToDeg = 180 / Math.PI;
      rawPitch = Math.atan2(body.mpu_ax, Math.sqrt(body.mpu_ay ** 2 + body.mpu_az ** 2)) * radToDeg;
      rawRoll = Math.atan2(body.mpu_ay, body.mpu_az) * radToDeg;
    }
  }
  if (rawPitch !== null) {
    pitchDeg = calibPitch(rawPitch, cmd.mount_pitch_deg);
    rollDeg = calibRoll(rawRoll, cmd.mount_roll_deg);
  }
  const soc = measured ? Math.max(0, Math.min(100, Math.round((body.battery_v - 3.3) / (4.2 - 3.3) * 100))) : null;

  // Server adalah penentu: jarak dihitung dari zona aman yang tersimpan di server.
  // Bila sudah ada zona (multi-home), posisi aman bila di dalam SALAH SATU zona aktif.
  // Bila belum ada zona, pakai HOME + radius lama agar perangkat tetap terlindungi.
  const zones = listZones(deviceId, true);
  const radius = cmd.geofence_radius_m;
  let dist = null;
  let geo = false;
  let inside = null;
  let zoneName = null;
  let radiusEff = radius;
  // Posisi efektif: dihaluskan selama diam (lihat smoothGps) — dipakai untuk
  // geofence, riwayat lokasi, dan peta, supaya goyangan receiver saat parkir
  // tidak membuat jarak ke zona bolak-balik (alarm palsu).
  const pos = fix
    ? smoothGps(deviceId, body.lat, body.lng, body.speed_kmh)
    : { lat: null, lng: null, accuracy_m: null, smoothed: false, rejected: false };
  if (fix) {
    if (zones.length) {
      const zr = evalZones(pos.lat, pos.lng, zones);
      inside = zr.inside;
      geo = !zr.inside;
      // Di dalam zona: acuan = zona yang memuat posisi. Di luar: zona terdekat.
      const ref = zr.insideZone || zr.nearest;
      if (ref) {
        dist = Math.round(ref.dist_m * 10) / 10;
        radiusEff = ref.zone.radius_m;
        zoneName = ref.zone.name;
      }
    } else if (cmd.home_valid) {
      dist = haversineM(cmd.home_lat, cmd.home_lng, pos.lat, pos.lng);
      geo = dist > radius;
      inside = !geo;
      zoneName = 'HOME';
    }
  }
  // Alarm dari firmware dipercaya bila server membenarkan. Server juga memicu
  // alarm sendiri saat posisi valid berada di luar semua zona aktif (multi-home),
  // dan saat GETARAN terdeteksi pada mode ARMED (gerakan mencurigakan).
  // Catatan: firmware hanya MENG-ECHO alarm_active dari command terakhir — jadi
  // syarat "firmware bilang alarm" tidak bisa berdiri sendiri untuk deteksi gerak
  // (selalu false sebelum alarm ter-latch). Karena itu getaran di-OR-kan langsung.
  const armed = String(body.mode) === 'armed';
  const vibration = body.mpu_vibration === true;
  const alarmOk = geo || (armed && vibration) || (body.alarm_active === true && vibration);
  // Alarm bersifat EPISODE: status ALARM mengikuti latch (disetel saat kondisi
  // alarm baru MULAI, dibersihkan lewat /alarm/reset). Kondisi yang terus
  // berlanjut TIDAK menyetel ulang latch — kalau tidak, tombol "Reset alarm"
  // tidak pernah ada efeknya karena tiap laporan menyetelnya kembali.
  const alarmEff = cmd.alarm_active;

  const payload = {
    schema_version: 1,
    device_id: deviceId,
    reported_at: now,
    power: {
      mode: 'ACTIVE', operating_mode: body.mode, last_wake_reason: 'continuous',
      next_heartbeat_due_at: fmt(new Date(nowMs + 10_000)),
    },
    security: {
      state: alarmEff ? 'ALARM' : String(body.mode).toUpperCase(),
      alarm_active: alarmEff,
      alarm_condition_active: alarmOk, // memori kondisi untuk deteksi tepi episode alarm
      geofence_radius_m: radiusEff,
      distance_from_home_m: dist,
      geofence_inside: inside,
      ...(zoneName ? { zone_name: zoneName } : {}),
      ...(cmd.home_valid ? { home: { latitude: cmd.home_lat, longitude: cmd.home_lng } } : {}),
    },
    gps: {
      fix,
      latitude: pos.lat,
      longitude: pos.lng,
      speed_kmh: body.speed_kmh,
      satellites: body.satellites,
      // Estimasi sebaran (meter) saat diam — null saat bergerak / sampel belum cukup.
      accuracy_m: pos.accuracy_m,
      smoothed: pos.smoothed,   // true bila memakai rata-rata jendela diam
      rejected: pos.rejected,   // true bila sampel ini dibuang (lompatan saat diam)
      updated_at: now,
    },
    motion: {
      available: mpuOk,
      detected: mpuOk ? body.mpu_vibration === true : false,
      acceleration_mps2: mpuOk
        ? (Math.abs(mag - baseline) < ACCEL_DEADBAND_MPS2 ? 0 : Math.round(Math.abs(mag - baseline) * 100) / 100)
        : null,
      accel_total: mpuOk ? Math.round(mag * 100) / 100 : null,
      pitch_deg: pitchDeg,
      roll_deg: rollDeg,
      pitch_raw_deg: rawPitch === null ? null : Math.round(rawPitch * 10) / 10,
      roll_raw_deg: rawRoll === null ? null : Math.round(rawRoll * 10) / 10,
      updated_at: now,
    },
    battery: {
      voltage_v: measured ? body.battery_v : null,
      soc_percent: soc,
      status: soc === null ? null : (soc < 10 ? 'critical' : soc < 20 ? 'low' : 'normal'),
      charging: null,
      updated_at: now,
    },
    connectivity: {
      wifi_connected: true, api_reachable: true, ble_available: false, last_successful_sync_at: now,
    },
    health: {
      gps: fix ? 'ok' : 'no_fix',
      motion_sensor: mpuOk ? 'ok' : 'fault',
      battery_monitor: measured ? 'ok' : 'unknown',
      event_queue_size: 0,
    },
  };
  return { payload, meta: { fix, geo, alarmOk, mpuOk, measured, soc, baseline, lat: pos.lat, lng: pos.lng }, dist };
}

app.post('/api/telemetry', (req, res) => {
  legacyAuth(req);
  const dev = LEGACY_DEVICE_ID;
  knownDevice(dev);
  const body = bodyObject(req);
  const nowMs = Date.now();
  const now = fmt(new Date(nowMs));
  const cmd = getCommand(dev);
  const prev = getPayload(dev) || {};
  const { payload, meta, dist } = buildLegacyPayload(dev, body, cmd, prev, now, nowMs);

  // Deteksi tepi episode alarm: kondisi alarm baru saja MULAI (sebelumnya normal).
  // Latch hanya disetel di tepi ini — kondisi yang terus berlanjut tidak menyetel
  // ulang latch setelah di-reset (lihat buildLegacyPayload).
  const prevCond = Boolean(prev.security && prev.security.alarm_condition_active === true);
  const condEdge = meta.alarmOk && !prevCond;
  if (condEdge) {
    // relay2 = tlakson/alarm audio (GPIO33, blink 500 ms di firmware). Firmware hanya
    // menuruti nilai relay2 dari command — jadi server yang menyalakannya bersamaan
    // dengan latch alarm, dan mematikannya lagi lewat /alarm/reset.
    db.prepare('UPDATE device_commands SET alarm_latched=1, relay2=1, updated_at=? WHERE device_id=?').run(now, dev);
    payload.security.alarm_active = true;
    payload.security.state = 'ALARM';
  }

  storeTelemetry(dev, payload);

  // Simpan baseline akselerometer bila bergerak (EMA diam / lompatan recovery).
  if (meta.baseline !== null && meta.baseline !== undefined && meta.baseline !== cmd.accel_baseline) {
    db.prepare('UPDATE device_commands SET accel_baseline=?, updated_at=? WHERE device_id=?')
      .run(meta.baseline, now, dev);
  }

  const loc = meta.fix
    ? { latitude: meta.lat, longitude: meta.lng, gps_fix: true }
    : { gps_fix: false };
  const batt = meta.measured ? { soc_percent: meta.soc, voltage_v: body.battery_v } : null;
  const newEvents = [];

  // --- Sesi mode (timeseries riwayat) ---
  // Tiap perpindahan mode dicatat sebagai event mode_changed, sehingga riwayat di
  // dashboard bisa dikelompokkan per sesi: armed / overwatch / powersafe.
  const modeNow = String(payload.power.operating_mode
    || (prev.power && prev.power.operating_mode) || 'overwatch');
  const modePrev = prev.power && prev.power.operating_mode;
  if (modePrev && String(modePrev) !== modeNow) {
    const ev = addEvent(dev, 'mode_changed', 'info', now, [], loc, dist, batt,
      { mode: modeNow, mode_from: String(modePrev), mode_to: modeNow });
    if (ev) newEvents.push(ev);
  }

  if (condEdge) {
    const reasons = [];
    if (meta.geo) reasons.push('geofence_exceeded');
    if (body.mpu_vibration === true) reasons.push('motion_detected');
    const ev = addEvent(dev, 'security_alarm', 'high', now,
      reasons.length ? reasons : ['device_reported'], loc, dist, batt, { mode: modeNow });
    if (ev) newEvents.push(ev);
  }
  const prevSoc = prev.battery && prev.battery.soc_percent;
  if (meta.soc !== null && meta.soc < 20 && (prevSoc === null || prevSoc === undefined || prevSoc >= 20)) {
    const ev = addEvent(dev, 'battery_low', 'medium', now, [], loc, dist, batt, { mode: modeNow });
    if (ev) newEvents.push(ev);
  }
  for (const ev of newEvents) notify(ev);
  // Firmware menyimpan balasan ini; bentuknya sama dengan GET /api/command (tanpa pembungkus).
  res.json(getCommand(dev));
});

app.get('/api/command', (req, res) => {
  legacyAuth(req);
  knownDevice(LEGACY_DEVICE_ID);
  // Firmware membaca JSON polos, jadi tanpa {ok,data,error}.
  res.json(getCommand(LEGACY_DEVICE_ID));
});

// ---------------------------------------------------------------------------
// Frontend statis: hanya file/folder pada daftar putih
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

/**
 * Cari file frontend yang boleh disajikan. Mengembalikan path absolut, atau null (404).
 * Perlindungan: daftar putih file/folder, tolak path traversal, dan wajib resolusi di dalam WEB_DIR.
 */
function resolveStatic(urlPath) {
  let p = String(urlPath).replace(/^\/+/, '');
  if (!p) p = 'index.html';
  try {
    p = decodeURIComponent(p);
  } catch {
    return null;
  }
  if (p.includes('\\')) return null;
  // Selama css/app.css (hasil build Tailwind frontend utama) belum ada, "/" menampilkan dashboard.html
  if (p === 'index.html'
      && !fs.existsSync(path.join(WEB_DIR, 'css', 'app.css'))
      && fs.existsSync(path.join(WEB_DIR, 'dashboard.html'))) {
    p = 'dashboard.html';
  }
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return null;
  const parts = p.split('/').filter(x => x !== '' && x !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;

  let root;
  try {
    root = fs.realpathSync(WEB_DIR);
  } catch {
    return null;
  }
  let f;
  try {
    f = fs.realpathSync(path.join(root, ...parts)); // gagal (ENOENT) -> tidak ada -> 404
  } catch {
    return null;
  }
  if (parts.length === 1 && STATIC_FILES.has(parts[0])) {
    if (path.dirname(f) !== root) return null;
  } else if (parts.length >= 2 && STATIC_DIRS.has(parts[0])) {
    if (!f.startsWith(path.join(root, parts[0]) + path.sep)) return null;
  } else {
    return null;
  }
  if (!fs.statSync(f).isFile()) return null;
  return { file: f, rel: parts.join('/') };
}

function serveFile(req, res, target) {
  const st = fs.statSync(target.file);
  const etag = `W/"${st.mtimeMs.toString(16)}-${st.size.toString(16)}"`;
  res.setHeader('Content-Type', MIME[path.extname(target.rel).toLowerCase()] || 'application/octet-stream');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', st.mtime.toUTCString());
  if (NO_CACHE_FILES.has(target.rel)) res.setHeader('Cache-Control', 'no-cache');

  const inm = req.headers['if-none-match'];
  const ims = req.headers['if-modified-since'];
  const notModified = (inm && inm.split(',').some(t => t.trim() === etag || t.trim() === '*'))
    || (!inm && ims && Date.parse(ims) >= Math.floor(st.mtimeMs / 1000) * 1000);
  if (notModified) {
    res.status(304).end();
    return;
  }
  res.status(200).setHeader('Content-Length', st.size);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(target.file).on('error', err => res.destroy(err)).pipe(res);
}

app.use((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendEnvelope(res, 404, null, 'Tidak ditemukan');
  }
  const target = resolveStatic(req.path);
  if (!target) return sendEnvelope(res, 404, null, 'Tidak ditemukan');
  return serveFile(req, res, target);
});

// ---------------------------------------------------------------------------
// Penanganan error — semua balasan pakai pembungkus {ok,data,error}
// ---------------------------------------------------------------------------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) return sendEnvelope(res, err.status, null, err.message, err.headers);
  if (err && err.type === 'entity.parse.failed') {
    return sendEnvelope(res, 400, null, 'Payload tidak valid — body: JSON tidak valid');
  }
  if (err && err.type === 'entity.too.large') {
    return sendEnvelope(res, 413, null, 'Payload terlalu besar');
  }
  if (err instanceof URIError) return sendEnvelope(res, 404, null, 'Tidak ditemukan');
  console.error(err);
  return sendEnvelope(res, 500, null, 'Kesalahan server internal');
});

// ---------------------------------------------------------------------------
// Jalankan
// ---------------------------------------------------------------------------
initDb();

const server = app.listen(PORT, HOST, () => {
  const lan = HOST === '0.0.0.0' ? '0.0.0.0' : HOST;
  console.log(`SMARTGUARD backend (Express + SQLite)`);
  console.log(`  URL      : http://127.0.0.1:${PORT}/   (LAN: http://<ip-komputer>:${PORT}/ dari ${lan})`);
  console.log(`  Database : ${DB_PATH}`);
  console.log(`  Frontend : ${path.resolve(WEB_DIR)}`);
  console.log(`  Perangkat: ${Object.keys(TOKENS).join(', ') || '(tidak ada)'}${LEGACY_KEY ? ' + X-Api-Key' : ''}`);
  console.log(`  Uji      : node test_api.js  |  node test_firmware.js`);
});

server.on('error', err => {
  console.error('Server error:', err.message);
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} sudah dipakai. Jalankan dengan PORT lain, mis. $env:PORT=8001`);
  }
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      db.close();
    } catch { /* sudah tertutup */ }
    process.exit(0);
  });
}
