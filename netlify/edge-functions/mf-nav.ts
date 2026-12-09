let amfiCache: { ts: number; text: string } | null = null;
const CACHE_MS = 30 * 60 * 1000;

async function getAMFIText(): Promise<string> {
  if (amfiCache && Date.now() - amfiCache.ts < CACHE_MS) return amfiCache.text;
  const res = await fetch('https://www.amfiindia.com/spages/NAVAll.txt', {
    headers: { 'User-Agent': 'RupeeMate/1.0' },
  });
  if (!res.ok) throw new Error('AMFI feed error ' + res.status);
  const text = await res.text();
  if (text && text.length > 1000) amfiCache = { ts: Date.now(), text };
  return text;
}

export default async function mfNav(request: Request): Promise<Response | void> {
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const isins = (url.searchParams.get('isins') || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^INF[A-Z0-9]{9}$/.test(s));
  const codes = (url.searchParams.get('codes') || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d{4,7}$/.test(s));

  if (!isins.length && !codes.length) {
    return Response.json(
      { ok: false, error: 'Pass ?isins=INF... or ?codes=...' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const raw = await getAMFIText();
    const wantIsin = new Set(isins);
    const wantCode = new Set(codes);
    const byIsin: Record<string, { isin: string; code: string; name: string; nav: number; date: string }> = {};
    const byCode: Record<string, { isin: string; code: string; name: string; nav: number; date: string }> = {};

    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.indexOf(';') < 0) continue;
      const parts = line.split(';');
      if (parts.length < 6) continue;
      const code = parts[0].trim();
      if (!/^\d{4,7}$/.test(code)) continue;
      const navStr = parts[parts.length - 2].trim();
      const dateStr = parts[parts.length - 1].trim();
      const nav = parseFloat(navStr);
      if (!isFinite(nav) || nav <= 0) continue;
      const isinField1 = (parts[1] || '').trim().toUpperCase();
      const isinField2 = (parts[2] || '').trim().toUpperCase();
      const matchedIsins: string[] = [];
      for (const f of [isinField1, isinField2]) {
        const m = f.match(/INF[A-Z0-9]{9}/g);
        if (m) matchedIsins.push(...m);
      }
      const needCode = wantCode.has(code);
      const hitIsins = matchedIsins.filter((x) => wantIsin.has(x));
      if (!needCode && !hitIsins.length) continue;

      const name = parts[3].trim();
      const entry = { isin: matchedIsins[0] || '', code, name, nav, date: dateStr };
      if (needCode) byCode[code] = entry;
      for (const ix of hitIsins) byIsin[ix] = { ...entry, isin: ix };
    }

    return Response.json(
      { ok: true, source: 'amfi', byIsin, byCode },
      { headers: { 'Cache-Control': 'public, max-age=1800' } }
    );
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'NAV lookup failed' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

export const config = { path: '/mf-nav.json' };
