let amfiCache: { ts: number; text: string } | null = null;
const CACHE_MS = 30 * 60 * 1000;
const UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
};

async function getAMFIText(): Promise<string> {
  if (amfiCache && Date.now() - amfiCache.ts < CACHE_MS) return amfiCache.text;
  const r = await fetch('https://www.amfiindia.com/spages/NAVAll.txt', { headers: UA });
  if (!r.ok) throw new Error('AMFI error ' + r.status);
  const text = await r.text();
  if (text && text.length > 1000) amfiCache = { ts: Date.now(), text };
  return text;
}

async function lookupAMFI(wantIsin: Set<string>, wantCode: Set<string>) {
  const byIsin: Record<string, Record<string, unknown>> = {};
  const byCode: Record<string, Record<string, unknown>> = {};
  if (!wantIsin.size && !wantCode.size) return { byIsin, byCode };
  try {
    const raw = await getAMFIText();
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.indexOf(';') < 0) continue;
      const parts = line.split(';');
      if (parts.length < 6) continue;
      const code = parts[0].trim();
      if (!/^\d{4,7}$/.test(code)) continue;
      const nav = parseFloat(parts[parts.length - 2].trim());
      const dateStr = parts[parts.length - 1].trim();
      if (!isFinite(nav) || nav <= 0) continue;
      const isins: string[] = [];
      for (const f of [(parts[1] || '').toUpperCase(), (parts[2] || '').toUpperCase()]) {
        const m = f.match(/INF[A-Z0-9]{9}/g);
        if (m) isins.push(...m);
      }
      const hitCode = wantCode.has(code);
      const hitIsins = isins.filter((x) => wantIsin.has(x));
      if (!hitCode && !hitIsins.length) continue;
      const entry = { isin: isins[0] || '', code, name: parts[3].trim(), nav, date: dateStr };
      if (hitCode) byCode[code] = entry;
      for (const ix of hitIsins) byIsin[ix] = { ...entry, isin: ix };
    }
  } catch (_) {}
  for (const code of wantCode) {
    if (byCode[code]) continue;
    try {
      const r = await fetch('https://api.mfapi.in/mf/' + encodeURIComponent(code) + '/latest', { headers: UA });
      if (r.ok) {
        const j = await r.json();
        const d0 = j && j.data && j.data[0];
        const meta = (j && j.meta) || {};
        if (d0 && isFinite(parseFloat(d0.nav))) {
          byCode[code] = {
            isin: meta.isin_growth || meta.isin_div_reinvestment || '',
            code,
            name: meta.scheme_name || '',
            nav: parseFloat(d0.nav),
            date: d0.date || '',
          };
        }
      }
    } catch (_) {}
  }
  return { byIsin, byCode };
}

async function fetchGrowwQuote(sym: string) {
  const m = String(sym || '').trim().toUpperCase().match(/^([A-Z0-9.\-&]+)\.(NS|BO)$/);
  if (!m) return null;
  const code = m[1], exch = m[2] === 'BO' ? 'BSE' : 'NSE';
  try {
    const r = await fetch(
      'https://groww.in/v1/api/stocks_data/v1/tr_live_prices/exchange/' + exch + '/segment/CASH/' + encodeURIComponent(code) + '/latest',
      { headers: UA }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const price = Number((j && (j.ltp || j.close)) || 0);
    if (!(price > 0)) return null;
    return {
      symbol: sym,
      price,
      prevClose: Number((j && j.close) || 0),
      currency: 'INR',
      exchange: exch,
      name: code,
      date: new Date().toISOString().slice(0, 10),
    };
  } catch (_) {
    return null;
  }
}

async function fetchYahooQuote(sym: string) {
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const r = await fetch(
        'https://' + host + '/v8/finance/chart/' + encodeURIComponent(sym) + '?range=5d&interval=1d',
        { headers: UA }
      );
      if (!r.ok) continue;
      const j = await r.json();
      const res0 = j && j.chart && j.chart.result && j.chart.result[0];
      const meta = res0 && res0.meta;
      const closes = (res0 && res0.indicators && res0.indicators.quote && res0.indicators.quote[0] && res0.indicators.quote[0].close) || [];
      let lastClose = 0;
      for (let i = closes.length - 1; i >= 0; i--) {
        if (closes[i] > 0) { lastClose = Number(closes[i]); break; }
      }
      const price = Number((meta && meta.regularMarketPrice) || lastClose || (meta && meta.chartPreviousClose) || 0);
      if (!(price > 0)) continue;
      const ts = meta && meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString().slice(0, 10) : '';
      return {
        symbol: (meta && meta.symbol) || sym,
        price,
        prevClose: Number((meta && (meta.chartPreviousClose || meta.previousClose)) || 0),
        currency: (meta && meta.currency) || (sym.endsWith('.NS') || sym.endsWith('.BO') ? 'INR' : 'USD'),
        exchange: (meta && (meta.fullExchangeName || meta.exchangeName)) || '',
        name: (meta && (meta.shortName || meta.longName)) || sym,
        date: ts,
      };
    } catch (_) {}
  }
  return fetchGrowwQuote(sym);
}

export default async function market(request: Request): Promise<Response | void> {
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const op = url.searchParams.get('op') || 'quotes';

  try {
    if (op === 'search') {
      const q = (url.searchParams.get('q') || '').trim();
      const kind = (url.searchParams.get('kind') || 'eq').trim().toLowerCase();
      if (q.length < 2) return Response.json({ ok: true, items: [] });

      if (kind === 'mf') {
        const r = await fetch('https://api.mfapi.in/mf/search?q=' + encodeURIComponent(q), { headers: UA });
        const arr = r.ok ? await r.json() : [];
        const items = (Array.isArray(arr) ? arr : []).slice(0, 14).map((x: { schemeName: string; schemeCode: number }) => ({
          kind: 'mf',
          name: x.schemeName,
          code: String(x.schemeCode),
          sub: 'AMFI Code ' + x.schemeCode,
        }));
        return Response.json({ ok: true, items }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
      }

      if (kind === 'crypto') {
        const r = await fetch('https://api.coingecko.com/api/v3/search?query=' + encodeURIComponent(q), { headers: UA });
        const j = r.ok ? await r.json() : {};
        const items = ((j && j.coins) || []).slice(0, 12).map((c: { id: string; name: string; symbol: string }) => ({
          kind: 'crypto',
          name: c.name,
          coinId: c.id,
          symbol: String(c.symbol || '').toUpperCase(),
          sub: 'Crypto · ' + String(c.symbol || '').toUpperCase(),
        }));
        return Response.json({ ok: true, items }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
      }

      let r = await fetch(
        'https://query1.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=18&newsCount=0',
        { headers: UA }
      );
      if (!r.ok) {
        r = await fetch(
          'https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=18&newsCount=0',
          { headers: UA }
        );
      }
      const j = r.ok ? await r.json() : {};
      let quotes = ((j && j.quotes) || []).filter((x: { symbol?: string; quoteType?: string }) => x.symbol && x.quoteType !== 'CURRENCY');
      if (kind === 'eq' || kind === 'gold') {
        const inQ = quotes.filter((x: { symbol: string; exchange?: string }) => /\.NS$|\.BO$/i.test(x.symbol) || x.exchange === 'NSI' || x.exchange === 'BSE' || x.exchange === 'BOM');
        if (inQ.length) quotes = inQ;
      } else if (kind === 'gl') {
        const nonIn = quotes.filter((x: { symbol: string }) => !/\.NS$|\.BO$/i.test(x.symbol));
        if (nonIn.length) quotes = nonIn;
      }
      const items = quotes.slice(0, 14).map((x: { symbol: string; shortname?: string; longname?: string; exchange?: string; exchDisp?: string; typeDisp?: string; quoteType?: string }) => {
        const isIn = /\.NS$|\.BO$/i.test(x.symbol) || x.exchange === 'NSI' || x.exchange === 'BSE' || x.exchange === 'BOM';
        const ex = x.exchange === 'NSI' ? 'NSE' : x.exchange === 'BSE' || x.exchange === 'BOM' ? 'BSE' : x.exchDisp || x.exchange || '';
        return {
          kind,
          name: x.shortname || x.longname || x.symbol,
          symbol: x.symbol,
          exchange: ex,
          type: x.typeDisp || x.quoteType || 'Equity',
          cur: isIn ? 'INR' : 'USD',
          sub: x.symbol + (ex ? ' · ' + ex : '') + (x.typeDisp ? ' · ' + x.typeDisp : ''),
        };
      });
      if (!items.length && (kind === 'eq' || kind === 'gold')) {
        try {
          const gr = await fetch('https://groww.in/v1/api/search/v3/query/global/st_p_query?page=0&query=' + encodeURIComponent(q) + '&size=12&web=true', { headers: UA });
          const gj = gr.ok ? await gr.json() : {};
          const list = (gj && gj.data && gj.data.content) || [];
          for (const g of list) {
            const sc = g.nse_scrip_code || g.bse_scrip_code;
            if (!sc || (g.entity_type !== 'Stocks' && g.entity_type !== 'ETF')) continue;
            const suf = g.nse_scrip_code ? '.NS' : '.BO';
            const ex = g.nse_scrip_code ? 'NSE' : 'BSE';
            items.push({ kind, name: g.title || sc, symbol: sc + suf, exchange: ex, type: g.entity_type, cur: 'INR', sub: sc + suf + ' · ' + ex + ' · ' + g.entity_type });
          }
        } catch (_) {}
      }
      return Response.json({ ok: true, items }, { headers: { 'Cache-Control': 'public, max-age=1800' } });
    }

    if (op === 'mfdetail') {
      const code = (url.searchParams.get('code') || '').trim();
      if (!/^\d{4,7}$/.test(code)) return Response.json({ ok: false, error: 'Invalid code' }, { status: 400 });
      const r = await fetch('https://api.mfapi.in/mf/' + encodeURIComponent(code) + '/latest', { headers: UA });
      if (!r.ok) return Response.json({ ok: false, error: 'Upstream error' }, { status: 502 });
      const j = await r.json();
      const d0 = j && j.data && j.data[0];
      const meta = (j && j.meta) || {};
      return Response.json(
        { ok: true, code, name: meta.scheme_name || '', isin: meta.isin_growth || meta.isin_div_reinvestment || '', nav: d0 ? parseFloat(d0.nav) : 0, date: d0 ? d0.date : '' },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    const isins = new Set((url.searchParams.get('isins') || '').split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^INF[A-Z0-9]{9}$/.test(s)));
    const codes = new Set((url.searchParams.get('codes') || '').split(',').map((s) => s.trim()).filter((s) => /^\d{4,7}$/.test(s)));
    const symbols = (url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9.\-^=]{1,24}$/.test(s)).slice(0, 30);
    const coins = (url.searchParams.get('coins') || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9\-]{2,40}$/.test(s)).slice(0, 20);

    const wantFx = url.searchParams.get('fx') === '1';
    const wantBench = url.searchParams.get('bench') === '1';
    const baseSyms = wantFx ? ['USDINR=X', 'EURINR=X', 'GBPINR=X', 'GC=F'] : [];
    const reqSyms = Array.from(new Set([...symbols, ...baseSyms]));

    const [amfiRes, symPairs, coinRes, benchData] = await Promise.all([
      lookupAMFI(isins, codes),
      Promise.all(reqSyms.map(async (sym) => [sym, await fetchYahooQuote(sym)] as const)),
      coins.length
        ? fetch('https://api.coingecko.com/api/v3/simple/price?ids=' + encodeURIComponent(coins.join(',')) + '&vs_currencies=inr,usd', { headers: UA })
            .then((r) => (r.ok ? r.json() : {}))
            .catch(() => ({}))
        : Promise.resolve({}),
      wantBench
        ? fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=1y&interval=1mo', { headers: UA })
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => {
              const res0 = j && j.chart && j.chart.result && j.chart.result[0];
              const cls = (res0 && res0.indicators && res0.indicators.quote && res0.indicators.quote[0] && res0.indicators.quote[0].close) || [];
              const clean = cls.filter((v: number) => v > 0);
              if (clean.length >= 2) return { nifty1y: (clean[clean.length - 1] - clean[0]) / clean[0] };
              return null;
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const bySymbol: Record<string, unknown> = {};
    const fx: Record<string, number> = {};
    const symMap: Record<string, { price?: number }> = {};
    for (const [sym, val] of symPairs) {
      if (val) {
        symMap[sym] = val;
        if (symbols.includes(sym)) bySymbol[sym] = val;
      }
    }
    if (symMap['USDINR=X'] && Number(symMap['USDINR=X'].price) > 0) fx.USD = Math.round(Number(symMap['USDINR=X'].price) * 100) / 100;
    if (symMap['EURINR=X'] && Number(symMap['EURINR=X'].price) > 0) fx.EUR = Math.round(Number(symMap['EURINR=X'].price) * 100) / 100;
    if (symMap['GBPINR=X'] && Number(symMap['GBPINR=X'].price) > 0) fx.GBP = Math.round(Number(symMap['GBPINR=X'].price) * 100) / 100;
    if (symMap['GC=F'] && Number(symMap['GC=F'].price) > 0) {
      const usdInr = fx.USD || 88;
      fx.gold24g = Math.round((Number(symMap['GC=F'].price) * usdInr / 31.1034768) * 1.06);
    }
    if (benchData && typeof benchData.nifty1y === 'number') fx.nifty1y = Math.round(benchData.nifty1y * 10000) / 10000;

    return Response.json({ ok: true, byIsin: amfiRes.byIsin, byCode: amfiRes.byCode, bySymbol, byCoin: coinRes || {}, fx }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : 'Market fetch error' }, { status: 502 });
  }
}

export const config = { path: '/api/market' };
