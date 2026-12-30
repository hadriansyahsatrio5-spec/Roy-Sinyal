// /api/news : kalender USD minggu ini (ekspor mingguan ForexFactory)
export default async function handler(req, res) {
  try {
    const r = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json');
    if (!r.ok) throw new Error('Sumber kalender menjawab ' + r.status);
    const events = (await r.json())
      .filter(e => e.country === 'USD' && (e.impact === 'High' || e.impact === 'Medium'))
      .map(e => ({ title: e.title, time: Date.parse(e.date), impact: e.impact, forecast: e.forecast || '', previous: e.previous || '' }))
      .sort((a, b) => a.time - b.time);
    // disimpan 1 jam di Vercel supaya sumbernya tidak sering dipanggil
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    res.json({ events });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: e.message });
  }
}
