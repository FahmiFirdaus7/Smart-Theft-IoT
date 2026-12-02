// Regresi: tombol "Set posisi datar" (POST /pose/zero) — saat alat terpasang
// miring, sekali tekan orientasi sekarang jadi acuan 0° (datar), berlaku untuk
// laporan berikutnya dan langsung terlihat di payload tersimpan. DELETE /pose/zero
// mengembalikan ke offset default (tegak = 0°).
//
//   BASE=http://127.0.0.1:8123 node test_pose_zero.js
const BASE = process.env.BASE || 'http://127.0.0.1:8000';
const DEV = 'sg-device-001';
const API = BASE + '/api/v1/devices/' + DEV;
const H = { 'Content-Type': 'application/json' };

// Nilai default di server.js (blok "Kalibrasi mounting MPU6050")
const PITCH0 = -1.3, ROLL0 = -175.5;

let fails = 0;
function check(name, ok, extra) {
  console.log((ok ? 'ok   ' : 'GAGAL') + ' ' + name + (extra ? '  [' + extra + ']' : ''));
  if (!ok) fails++;
}
const near = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 0.051;

/** Kirim telemetri dengan sudut mentah firmware, kembalikan motion payload. */
async function tele(rawPitch, rawRoll) {
  await fetch(BASE + '/api/telemetry', { method: 'POST', headers: H, body: JSON.stringify({
    mode: 'powersafe', gps_fix: true, lat: -7.79, lng: 110.37, speed_kmh: 0, satellites: 8,
    mpu_ax: 0, mpu_ay: 0, mpu_az: 9.8, mpu_pitch: rawPitch, mpu_roll: rawRoll, mpu_vibration: false,
    battery_v: 3.9, relay1: 0, relay2: 0, alarm_active: false, reported_at: new Date().toISOString(),
  }) });
  const st = (await (await fetch(API + '/status')).json()).data;
  return st.report.motion;
}
const command = async () => (await (await fetch(API + '/command')).json()).data || {};

// 1. Tanpa kalibrasi khusus, posisi tegak (raw = default) tetap 0°/0°
let m = await tele(PITCH0, ROLL0);
check('default: tegak -> pitch 0.0 & roll 0.0', near(m.pitch_deg, 0) && near(m.roll_deg, 0),
  `pitch=${m.pitch_deg} roll=${m.roll_deg}`);

// 2. Alat terpasang miring: orientasi jauh dari 0° (belum dikalibrasi)
m = await tele(4.0, -170.0);
check('miring sebelum kalibrasi terbaca tidak nol', near(m.pitch_deg, 5.3) && near(m.roll_deg, -5.5),
  `pitch=${m.pitch_deg} roll=${m.roll_deg}`);
check('sudut mentah firmware ikut dilaporkan', near(m.pitch_raw_deg, 4) && near(m.roll_raw_deg, -170),
  `raw=${m.pitch_raw_deg}/${m.roll_raw_deg}`);

// 3. Tombol "Set posisi datar"
const zero = await (await fetch(API + '/pose/zero', { method: 'POST', headers: H })).json();
check('POST /pose/zero menyimpan offset & menyetel 0°/0°',
  zero.ok === true && near(zero.data.mount_pitch_deg, 4) && near(zero.data.mount_roll_deg, -170)
  && near(zero.data.pitch_deg, 0) && near(zero.data.roll_deg, 0), JSON.stringify(zero.data));

// 4. Payload tersimpan ikut dihitung ulang (panel langsung datar, tanpa nunggu laporan)
const st = (await (await fetch(API + '/status')).json()).data;
check('status langsung menampilkan 0°/0° setelah tombol',
  near(st.report.motion.pitch_deg, 0) && near(st.report.motion.roll_deg, 0),
  `pitch=${st.report.motion.pitch_deg} roll=${st.report.motion.roll_deg}`);

// 5. Offset tampil di GET /command
let cmd = await command();
check('GET /command membawa offset mounting', near(cmd.mount_pitch_deg, 4) && near(cmd.mount_roll_deg, -170),
  `mount=${cmd.mount_pitch_deg}/${cmd.mount_roll_deg}`);

// 6. Laporan baru dengan posisi yang sama tetap 0°/0°
m = await tele(4.0, -170.0);
check('posisi sama setelah kalibrasi -> 0°/0°', near(m.pitch_deg, 0) && near(m.roll_deg, 0),
  `pitch=${m.pitch_deg} roll=${m.roll_deg}`);

// 7. Miring lagi dari acuan baru harus tetap terbaca
m = await tele(6.0, -168.0);
check('kemiringan baru terbaca relatif terhadap acuan', near(m.pitch_deg, 2.0) && near(m.roll_deg, -2.0),
  `pitch=${m.pitch_deg} roll=${m.roll_deg}`);

// 8. DELETE /pose/zero -> kembali ke offset default
const del = await (await fetch(API + '/pose/zero', { method: 'DELETE', headers: H })).json();
cmd = await command();
check('DELETE /pose/zero menghapus offset', del.ok === true && cmd.mount_pitch_deg === null && cmd.mount_roll_deg === null,
  `mount=${cmd.mount_pitch_deg}/${cmd.mount_roll_deg}`);
m = await tele(4.0, -170.0);
check('kembali ke kalibrasi default (5.3 / -5.5)', near(m.pitch_deg, 5.3) && near(m.roll_deg, -5.5),
  `pitch=${m.pitch_deg} roll=${m.roll_deg}`);

console.log(fails === 0 ? 'SEMUA TEST LULUS' : fails + ' TEST GAGAL');
process.exit(fails === 0 ? 0 : 1);
