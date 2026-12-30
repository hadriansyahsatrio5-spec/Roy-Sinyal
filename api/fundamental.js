// /api/fundamental : angka resmi terbaru dari BLS (tanpa API key)
const SERI = [
  // id, nama, jenis hitungan, arah (1: naik = USD kuat, -1: naik = USD lemah)
  ['CUSR0000SA0', 'CPI bulanan (m/m)', 'mom', 1],
  ['CUUR0000SA0', 'CPI tahunan (y/y)', 'yoy', 1],
  ['CUSR0000SA0L1E', 'CPI inti bulanan (m/m)', 'mom', 1],
  ['CUUR0000SA0L1E', 'CPI inti tahunan (y/y)', 'yoy', 1],
  ['WPSFD4', 'PPI bulanan (m/m)', 'mom', 1],
  ['WPUFD4', 'PPI tahunan (y/y)', 'yoy', 1],
  ['CES0000000001', 'Non-Farm Payrolls (NFP)', 'diff', 1],
  ['CES0500000003', 'Upah per jam (m/m)', 'mom', 1],
  ['LNS14000000', 'Tingkat pengangguran', 'level', -1],
  ['JTS000000000000000JOL', 'Lowongan kerja JOLTS', 'level', 1]
];

export default async function handler(req, res) {
  try {
    const r = await fetch('https://api.bls.gov/publicAPI/v1/timeseries/data/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesid: SERI.map(s => s[0]) })
    });
    const j = await r.json();
    if (j.status !== 'REQUEST_SUCCEEDED') throw new Error((j.message || [])[0] || 'BLS tidak menjawab');
    const data = SERI.map(([id, name, kind, dir]) => {
      const rows = j.Results.series.find(s => s.seriesID === id).data
        .filter(d => /^M(0\d|1[0-2])$/.test(d.period) && !isNaN(parseFloat(d.value)));
      const map = new Map(rows.map(d => [+d.year * 12 + +d.period.slice(1) - 1, +d.value]));
      const last = Math.max(...map.keys());
      const hitung = m => {
        const a = map.get(m), b = map.get(m - (kind === 'yoy' ? 12 : 1));
        if (a === undefined || (kind !== 'level' && b === undefined)) return null;
        return kind === 'yoy' || kind === 'mom' ? +((a / b - 1) * 100).toFixed(1) : kind === 'diff' ? Math.round(a - b) : a;
      };
      return { name, unit: kind === 'diff' || id.startsWith('JTS') ? ' ribu' : '%', dir, now: hitung(last), before: hitung(last - 1),
        period: new Date(Date.UTC(Math.floor(last / 12), last % 12, 1)).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
    });
    // disimpan 2 jam: batas gratis BLS kecil
    res.setHeader('Cache-Control', 's-maxage=7200, stale-while-revalidate=86400');
    res.json({ data });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: e.message });
  }
}
