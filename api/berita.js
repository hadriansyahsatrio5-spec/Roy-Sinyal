// /api/berita : judul berita dari Google News RSS, ditandai dari kata kunci
const TOPIK = {
  xau: 'gold price XAUUSD', fed: 'Federal Reserve FOMC interest rate', inflasi: 'US inflation CPI PCE',
  bank: 'central bank gold reserves', geo: 'geopolitics safe haven gold'
};
const TURUN = /gold(?:(?!dollar|yield)[^.]){0,30}\b(falls?|drops?|slips?|slides?|declines?|sinks?|retreats?|tumbles?|plunges?|dips?|eases?)\b|rate[- ]hikes?|hawkish|(stronger|firmer) dollar|dollar (rises|gains|climbs|strengthens)/i;
const NAIK = /gold(?:(?!dollar|yield)[^.]){0,30}\b(rises?|gains?|climbs?|jumps?|surges?|rall(y|ies)|soars?|record high)\b|rate[- ]cuts?|dovish|(weaker|softer) dollar|dollar (falls|drops|weakens|slides)/i;

const bersih = t => t.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const ambil = (x, tag) => bersih((x.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>')) || [])[1] || '');

export default async function handler(req, res) {
  try {
    const cari = String(req.query.q || '').slice(0, 60).trim();
    const q = cari || TOPIK[req.query.topik] || TOPIK.xau;
    const r = await fetch('https://news.google.com/rss/search?hl=en-US&gl=US&ceid=US:en&q=' + encodeURIComponent(q + ' when:7d'));
    if (!r.ok) throw new Error('Sumber berita menjawab ' + r.status);
    const items = ((await r.text()).match(/<item>[\s\S]*?<\/item>/g) || []).map(x => {
      const source = ambil(x, 'source');
      const title = ambil(x, 'title').replace(' - ' + source, '');
      const a = NAIK.test(title), b = TURUN.test(title);
      return { title, source, link: ambil(x, 'link'), time: Date.parse(ambil(x, 'pubDate')), arah: a === b ? 'netral' : a ? 'bullish' : 'bearish' };
    }).filter(x => x.link.startsWith('https://')).sort((a, b) => b.time - a.time).slice(0, 25);
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=3600');
    res.json({ items });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: e.message });
  }
}
