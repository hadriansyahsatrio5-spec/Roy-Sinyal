export default async function handler(req, res) {
  try {
    const url = 'https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=5min&outputsize=5000&timezone=UTC&apikey=' + process.env.TWELVE_KEY;
    const j = await (await fetch(url)).json();
    if (!j.values) throw new Error(j.message || 'Data kosong');
    const now = Date.now() / 1000;
    const all = j.values.reverse().map(v => ({
      time: Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000,
      open: +v.open, high: +v.high, low: +v.low, close: +v.close
    })).filter(x => !closed(x.time)); // di luar libur
    const c = all.filter(x => x.time + 300 <= now); // sinyal hanya dari candle yang sudah close
    res.setHeader('Cache-Control', 's-maxage=120'); // hemat kuota API
    const h = history(c);
    const { stats } = h;
    const { last, tps } = URL_DB ? await saved(c, h) : h;
    const out = { candles: all.slice(-1000), // chart ikut menampilkan candle yang sedang berjalan
      ...analyze(c.slice(-600), now), last, stats, history: tps, trades: h.trades, tersimpan: !!URL_DB };
    if (closed(now)) Object.assign(out, { holiday: true, last: null, signal: null, status: 'Pasar libur, tidak ada sinyal' });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Sinyal M5 hanya dipakai kalau tren M15 searah (M30 hanya informasi)
function analyze(c, now) {
  const r = analyzeM5(c, now);
  r.m15 = trendTF(c, 900);
  r.m30 = trendTF(c, 1800);
  if (r.signal) {
    const up = r.signal.side === 'BUY';
    if (r.m15 !== up) {
      r.signal = null;
      r.status = 'Sinyal ditahan: M15 belum searah';
    } else r.signal.reason = [...r.signal.reason, 'Tren M15 searah'];
  }
  return r;
}

// M15/M30 dibentuk dari candle M5 yang sudah close; naik = close di atas rata-rata 50 candle
function trendTF(c, sec) {
  const closes = new Map();
  for (const x of c) closes.set(Math.floor(x.time / sec), x.close);
  const last = c[c.length - 1];
  if ((last.time + 300) % sec !== 0) closes.delete(Math.floor(last.time / sec)); // belum close
  const a = [...closes.values()].slice(-50);
  return a[a.length - 1] > a.reduce((x, y) => x + y, 0) / a.length;
}

function analyzeM5(c, now) {
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  const k = c[c.length - 1];
  const prev = c.slice(-31, -1);
  const support = Math.min(...prev.map(x => x.low));
  const resistance = Math.max(...prev.map(x => x.high));
  const atr = avg(c.slice(-14).map(x => x.high - x.low));
  const up = k.close > avg(c.slice(-50).map(x => x.close));
  const act = Math.round((avg(c.slice(-5).map(x => x.high - x.low)) / atr - 1) * 100);
  const out = { support, resistance, up, act, signal: null, status: 'NO TRADE: syarat belum terpenuhi' };
  if (now - k.time > 900) return { ...out, status: 'Pasar tutup atau data terlambat' };
  if (resistance - support < 2) return { ...out, status: 'Pasar terlalu sepi, sinyal ditahan' };

  // Opening Candle Breakout: High/Low candle harian sebelumnya
  const range = openingRange(c);
  if (range) {
    const level = up ? range.high : range.low, d = up ? 1 : -1;
    // cari jebolan terbaru dalam 12 candle (1 jam) terakhir
    let j = c.length - 1;
    while (j > c.length - 13 && !(d * (c[j - 1].close - level) <= 0 && d * (c[j].close - level) > 0)) j--;
    if (j > c.length - 13) {
      if (retest(c, j, d, level)) {
        return { ...out, status: 'Sinyal aktif', signal: {
          ...levels(up ? 'BUY' : 'SELL', k.close),
          reason: [
            'OCB: retest ' + (up ? 'High' : 'Low') + ' candle harian sebelumnya lalu ditolak',
            'High ' + range.high.toFixed(2) + ', Low ' + range.low.toFixed(2),
            'Searah tren'
          ] } };
      }
      if (j === c.length - 1) return { ...out, status: WAIT + level.toFixed(2) };
    }
  }

  // Struktur: BOS / CHoCH / MSS saat close menembus swing, atau pullback ke FVG / OB
  const st = structure(c, atr);
  if (!st.dir) return out;
  const side = st.dir === 1 ? 'BUY' : 'SELL';
  if (st.event) return { ...out, status: WAIT + st.level.toFixed(2) }; // baru jebol: jangan entry dulu
  const b = st.brk;
  let first = b && c.length - 1 - b.i <= 12 && retest(c, b.i, b.dir, b.level) &&
    b.name + ': retest swing ' + (b.dir === 1 ? 'high ' : 'low ') + b.level.toFixed(2) + ' lalu ditolak';
  if (!first) {
    const hit = findZones(c, atr, support, resistance).filter(z => z.dir === st.dir && (z.name === 'FVG' || z.name === 'OB') &&
      k.low <= z.hi && k.high >= z.lo && (st.dir === 1 ? k.close > z.lo : k.close < z.hi));
    if (!hit.length || st.dir * (k.close - k.open) <= 0) return out;
    first = 'Pullback: area ' + [...new Set(hit.map(z => z.name))].join(' + ') + ' dengan candle penolakan';
  }
  const reason = [first, 'Struktur M5 ' + (st.dir === 1 ? 'bullish' : 'bearish')];
  return { ...out, status: 'Sinyal aktif', signal: { ...levels(side, k.close), reason } };
}

// Retest: setelah jebol di candle j, harga kembali ke level (toleransi 5 pips) lalu ditolak.
// Hanya retest pertama, maksimal 20 pips dari level, dan batal kalau close balik melewati level.
function retest(c, j, d, level) {
  const ok = x => d * ((d === 1 ? x.low : x.high) - level) <= 0.5 &&
    d * (x.close - level) > 0 && d * (x.close - x.open) > 0;
  const n = c.length - 1;
  for (let i = j + 1; i < n; i++) if (d * (c[i].close - level) <= 0 || ok(c[i])) return false;
  return n > j && ok(c[n]) && Math.abs(c[n].close - level) <= 2;
}
const WAIT = 'Level jebol, menunggu retest ';

// MSS = CHoCH yang ditembus candle kuat (body > 1.5 x rata-rata range)
function structure(c, atr) {
  let hi = null, lo = null, dir = 0, event = null, level = null, brk = null;
  const swing = (p, key, d) => [-2, -1, 1, 2].every(n => d * c[p][key] >= d * c[p + n][key]);
  for (let i = 4; i < c.length; i++) {
    const x = c[i], p = i - 2;
    if (swing(p, 'high', 1)) hi = x.close > c[p].high && c[i - 1].close > c[p].high ? hi : c[p].high;
    if (swing(p, 'low', -1)) lo = x.close < c[p].low && c[i - 1].close < c[p].low ? lo : c[p].low;
    const d = hi !== null && x.close > hi ? 1 : lo !== null && x.close < lo ? -1 : 0;
    if (!d) continue;
    const name = dir === -d ? (Math.abs(x.close - x.open) > 1.5 * atr ? 'MSS' : 'CHoCH') : 'BOS';
    brk = { i, dir: d, level: d === 1 ? hi : lo, name };
    if (i === c.length - 1) { event = name; level = brk.level; }
    dir = d;
    if (d === 1) hi = null; else lo = null;
  }
  return { dir, event, level, brk };
}

// 1 pip = 0.10. Entry 2: 30 pips, SL: 60 pips dari Entry 1. TP: RR 1:1, 1:2, 1:4
function levels(side, entry) {
  const d = side === 'BUY' ? 1 : -1, risk = 6;
  return { side, entry, entry2: entry - d * 3, sl: entry - d * risk,
    tp1: entry + d * risk, tp2: entry + d * 2 * risk, tp3: entry + d * 4 * risk };
}

// Pasar emas tutup: akhir pekan, Natal, Tahun Baru, dan tutup awal 24 Des (jam New York)
function closed(time) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(time * 1000).map(x => [x.type, x.value]));
  const min = +p.hour * 60 + +p.minute, date = p.month + '/' + p.day;
  return p.weekday === 'Sat' || (p.weekday === 'Fri' && min >= 1020) || (p.weekday === 'Sun' && min < 1080) ||
    date === '12/25' || date === '1/1' || (date === '12/24' && min >= 825);
}

// dir 1 = area beli, -1 = area jual
function findZones(c, atr, support, resistance) {
  const zones = [
    { name: 'SNR', dir: 1, lo: support, hi: support + atr },
    { name: 'SNR', dir: -1, lo: resistance - atr, hi: resistance }
  ];
  const n = c.length - 1; // candle terakhir dipakai untuk konfirmasi
  const add = (name, dir, lo, hi, from) => {
    // area gugur kalau sudah ditembus close
    const broken = c.slice(from, n).some(x => dir === 1 ? x.close < lo : x.close > hi);
    if (!broken) zones.push({ name, dir, lo, hi });
  };
  for (let i = Math.max(2, n - 60); i < n; i++) {
    const a = c[i - 2], p = c[i - 1], x = c[i];
    const body = x.close - x.open, pBody = p.close - p.open;
    const dir = Math.sign(body);
    if (x.low > a.high) add('FVG', 1, a.high, x.low, i + 1);
    if (x.high < a.low) add('FVG', -1, x.high, a.low, i + 1);
    if (Math.abs(body) > 1.5 * atr) {
      // OB: candle berlawanan sebelum dorongan kuat
      if (pBody * dir < 0 && (dir === 1 ? x.close > p.high : x.close < p.low)) add('OB', dir, p.low, p.high, i + 1);
      // SND: candle base kecil sebelum dorongan kuat
      if (Math.abs(pBody) < 0.5 * atr) add('SND', dir, p.low, p.high, i + 1);
    }
    // MSNR: level V (support) dan A (resistance) dari harga close
    if (pBody < 0 && body > 0) add('MSNR', 1, p.close - atr / 4, p.close + atr / 4, i + 1);
    if (pBody > 0 && body < 0) add('MSNR', -1, p.close - atr / 4, p.close + atr / 4, i + 1);
  }
  return zones;
}

// Candle harian: pergantian hari jam 17.00 New York, seperti umumnya broker emas
const days = new Map();
function openingRange(c) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = x => {
    if (!days.has(x.time)) days.set(x.time, f.format((x.time + 7 * 3600) * 1000));
    return days.get(x.time);
  };
  const today = day(c[c.length - 1]);
  const before = c.filter(x => day(x) < today);
  if (!before.length) return null;
  const last = day(before[before.length - 1]);
  const d = before.filter(x => day(x) === last);
  return { high: Math.max(...d.map(x => x.high)), low: Math.min(...d.map(x => x.low)) };
}

// Sinyal terakhir dari riwayat candle, beserta hasilnya
function history(c) {
  let t = null;
  const done = []; // sinyal yang sudah selesai
  for (let i = 100; i < c.length; i++) {
    const x = c[i];
    if (t && t.open) {
      step(t, x);
      if (!t.open) done.push(t);
      continue;
    }
    const g = analyze(c.slice(Math.max(0, i - 599), i + 1), x.time + 300).signal;
    if (g) t = { ...g, time: x.time, open: true, hit: 0, state: 'Aktif' };
  }
  const stat = list => {
    const pct = n => list.length ? Math.round(list.filter(x => x.hit >= n).length / list.length * 100) : 0;
    return { n: list.length, tp1: pct(1), tp2: pct(2), tp3: pct(3) };
  };
  // Probabilitas sinyal ini: riwayat sinyal serupa (arah dan jenis setup sama)
  const setup = x => x.reason[0].split(':')[0];
  const probOf = s => stat(done.filter(x => x.time !== s.time && x.side === s.side && setup(x) === setup(s)));
  if (t) finish(t, c, probOf);
  // Histori TP: 10 sinyal terakhir yang minimal kena TP1
  const all = t && t.open ? [...done, t] : done;
  const tps = all.filter(x => x.hit > 0).slice(-10)
    .map(({ time, side, entry, hit }) => ({ time, side, entry, hit }));
  const trades = done.map(({ time, side, hit }) => ({ time, side, hit })); // semua sinyal selesai, menang dan kalah
  return { last: t, stats: stat(done), tps, probOf, trades };
}

// Perbarui status sinyal dengan satu candle
function step(t, x) {
  const d = t.side === 'BUY' ? 1 : -1;
  const touch = p => d === 1 ? x.high >= p : x.low <= p;
  const stop = t.hit ? t.entry : t.sl; // setelah TP1, SL pindah ke Entry 1 (BE)
  if (d === 1 ? x.low <= stop : x.high >= stop) { // SL dicek dulu supaya tidak terlalu optimis
    t.open = false; t.state = t.hit ? 'TP' + t.hit + ' kena, lalu BE' : 'Kena SL'; t.exit = stop;
  } else {
    const hit = [t.tp1, t.tp2, t.tp3].filter(touch).length;
    if (hit > t.hit) { t.hit = hit; t.state = 'TP' + hit + ' kena'; }
    if (hit === 3) { t.open = false; t.exit = t.tp3; }
  }
}

function finish(t, c, probOf) {
  const price = t.open ? c[c.length - 1].close : t.exit;
  t.pips = (price - t.entry) * (t.side === 'BUY' ? 10 : -10);
  t.prob = probOf(t);
}

// Database Upstash Redis: sinyal dicatat sekali, web dan notifikasi membaca data yang sama
const URL_DB = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN_DB = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function redis(cmd) {
  const r = await fetch(URL_DB, { method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN_DB }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('Database: ' + j.error);
  return j.result;
}

async function saved(c, h) {
  const raw = await redis(['GET', 'sinyal']);
  const s = raw ? JSON.parse(raw) : { t: h.last, tps: h.tps, seen: c[c.length - 1].time };
  c.forEach((x, i) => {
    if (x.time <= s.seen) return;
    if (s.t && s.t.open) {
      step(s.t, x);
      if (s.t.hit) {
        const { time, side, entry, hit } = s.t;
        s.tps = [...s.tps.filter(y => y.time !== time), { time, side, entry, hit }].slice(-10);
      }
    } else if (i === c.length - 1) { // sinyal baru hanya dari candle terbaru
      const g = analyze(c.slice(-600), x.time + 300).signal;
      if (g) s.t = { ...g, time: x.time, open: true, hit: 0, state: 'Aktif' };
    }
    s.seen = x.time;
  });
  if (s.t) finish(s.t, c, h.probOf);
  await redis(['SET', 'sinyal', JSON.stringify(s)]);
  return { last: s.t, tps: s.tps };
}
