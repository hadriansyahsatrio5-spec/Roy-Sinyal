import { createHash } from 'node:crypto';

const WEB = 'https://roy-sinyal.vercel.app';
const APP_ID = 'c00b4c9e-828b-4595-b9d5-bf849351eee0';

// Dipanggil tiap 5 menit: kirim notifikasi kalau ada sinyal baru
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!process.env.ONESIGNAL_KEY) throw new Error('ONESIGNAL_KEY belum diisi di Vercel');
    const d = await (await fetch(WEB + '/api/data')).json();
    if (d.error) throw new Error(d.error);
    const g = d.last;
    const age = g ? Date.now() / 1000 - (g.time + 300) : Infinity; // detik sejak sinyal muncul
    if (d.holiday || !g || !g.open || age > 900) return res.json({ sent: false, info: 'Tidak ada sinyal baru' });

    // Kunci yang sama untuk sinyal yang sama, supaya tidak terkirim dua kali
    const h = createHash('sha1').update(g.side + g.time + 'v2').digest('hex');
    const key = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    const text = `Entry ${g.entry.toFixed(2)} | SL ${g.sl.toFixed(2)} | TP ${g.tp1.toFixed(2)} / ${g.tp2.toFixed(2)} / ${g.tp3.toFixed(2)}`;

    const r = await fetch('https://api.onesignal.com/notifications?c=push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Key ' + process.env.ONESIGNAL_KEY },
      body: JSON.stringify({
        app_id: APP_ID, target_channel: 'push', filters: [{ field: 'session_count', relation: '>', value: '0' }],
        headings: { en: `Sinyal ${g.side} XAUUSD` }, contents: { en: text },
        url: WEB, idempotency_key: key, ttl: 900
      })
    });
    const out = await r.json();
    res.status(r.ok ? 200 : 500).json({ sent: r.ok && !!out.id, onesignal: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
