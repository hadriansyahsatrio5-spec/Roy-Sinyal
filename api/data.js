export default async function handler(req, res) {
  try {
    const url = 'https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=5min&outputsize=1000&timezone=UTC&apikey=' + process.env.TWELVE_KEY;
    const j = await (await fetch(url)).json();
    if (!j.values) throw new Error(j.message || 'Data kosong');
    const now = Date.now() / 1000;
    const c = j.values.reverse().map(v => ({
      time: Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000,
      open: +v.open, high: +v.high, low: +v.low, close: +v.close
    })).filter(x => x.time + 300 <= now && !closed(x.time)); // candle sudah close, di luar libur
    res.setHeader('Cache-Control', 's-maxage=120'); // hemat kuota API
    const out = { candles: c, ...analyze(c, now), last: lastSignal(c) };
    if (closed(now)) Object.assign(out, { holiday: true, last: null, signal: null, status: 'Pasar libur, tidak ada sinyal' });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

function analyze(c, now) {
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
    const before = c[c.length - 2].close;
    const buy = up && before <= range.high && k.close > range.high;
    const sell = !up && before >= range.low && k.close < range.low;
    if (buy || sell) {
      return { ...out, status: 'Sinyal aktif', signal: {
        ...levels(buy ? 'BUY' : 'SELL', k.close),
        reason: [
          'OCB: close menembus ' + (buy ? 'High' : 'Low') + ' candle harian sebelumnya',
          'High ' + range.high.toFixed(2) + ', Low ' + range.low.toFixed(2),
          'Searah tren'
        ] } };
    }
  }

  const zones = findZones(c, atr, support, resistance);
  const dir = up ? 1 : -1;
  const rejection = dir * (k.close - k.open) > 0;
  const hit = zones.filter(z => z.dir === dir && k.low <= z.hi && k.high >= z.lo &&
    (dir === 1 ? k.close > z.lo : k.close < z.hi));
  const names = [...new Set(hit.map(z => z.name))];
  if (!rejection || names.length < 2) return out; // minimal 2 konfirmasi

  const side = up ? 'BUY' : 'SELL';
  const reason = [
    'Konfluensi area: ' + names.join(' + '),
    'Candle penolakan sudah close',
    up ? 'Harga di atas rata-rata 50 candle' : 'Harga di bawah rata-rata 50 candle'
  ];
  return { ...out, status: 'Sinyal aktif', signal: { ...levels(side, k.close), reason } };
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
function openingRange(c) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = x => f.format((x.time + 7 * 3600) * 1000);
  const today = day(c[c.length - 1]);
  const before = c.filter(x => day(x) < today);
  if (!before.length) return null;
  const last = day(before[before.length - 1]);
  const d = before.filter(x => day(x) === last);
  return { high: Math.max(...d.map(x => x.high)), low: Math.min(...d.map(x => x.low)) };
}

// Sinyal terakhir dari riwayat candle, beserta hasilnya
function lastSignal(c) {
  let t = null;
  for (let i = Math.max(100, c.length - 288); i < c.length; i++) {
    const x = c[i];
    if (t && t.open) {
      const d = t.side === 'BUY' ? 1 : -1;
      const touch = p => d === 1 ? x.high >= p : x.low <= p;
      if (d === 1 ? x.low <= t.sl : x.high >= t.sl) { // SL dicek dulu supaya tidak terlalu optimis
        t.open = false; t.state = t.hit ? 'TP' + t.hit + ' kena, lalu SL' : 'Kena SL'; t.exit = t.sl;
      } else {
        const hit = [t.tp1, t.tp2, t.tp3].filter(touch).length;
        if (hit > t.hit) { t.hit = hit; t.state = 'TP' + hit + ' kena'; }
        if (hit === 3) { t.open = false; t.exit = t.tp3; }
      }
      continue;
    }
    const g = analyze(c.slice(Math.max(0, i - 599), i + 1), x.time + 300).signal;
    if (g) t = { ...g, time: x.time, open: true, hit: 0, state: 'Aktif' };
  }
  if (t) {
    const price = t.open ? c[c.length - 1].close : t.exit;
    t.pips = (price - t.entry) * (t.side === 'BUY' ? 10 : -10);
  }
  return t;
}
