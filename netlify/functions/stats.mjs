import { getStore } from '@netlify/blobs';

const STORE_NAME = 'gtc-site-stats-v1';
const KEY = 'counters';
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

function sanitize(raw){
  return {
    views: Math.max(0, Math.floor(Number(raw && raw.views) || 0)),
    games: Math.max(0, Math.floor(Number(raw && raw.games) || 0))
  };
}

export default async (req) => {
  try{
    const store = getStore({ name: STORE_NAME, consistency: 'strong' });

    if(req.method === 'GET'){
      const cur = await store.get(KEY, { type: 'json' });
      return new Response(JSON.stringify(sanitize(cur)), { status: 200, headers: HEADERS });
    }

    if(req.method === 'POST'){
      let body = {};
      try{ body = await req.json(); }catch(e){}
      const ev = body && (body.event === 'view' || body.event === 'game') ? body.event : null;
      if(!ev){
        const cur = await store.get(KEY, { type: 'json' });
        return new Response(JSON.stringify(sanitize(cur)), { status: 200, headers: HEADERS });
      }

      // Optimistic concurrency retry so simultaneous hits don't overwrite each other
      for(let attempt = 0; attempt < 6; attempt++){
        const res = await store.getWithMetadata(KEY, { type: 'json' });
        const cur = sanitize(res && res.data);
        if(ev === 'view') cur.views += 1;
        else if(ev === 'game') cur.games += 1;

        const opts = res && res.etag ? { onlyIfMatch: res.etag } : { onlyIfNew: true };
        const wr = await store.setJSON(KEY, cur, opts);
        if(!wr || wr.modified !== false){
          return new Response(JSON.stringify(cur), { status: 200, headers: HEADERS });
        }
      }

      // Final fallback write if contention persisted
      const latest = sanitize(await store.get(KEY, { type: 'json' }));
      if(ev === 'view') latest.views += 1;
      else if(ev === 'game') latest.games += 1;
      await store.setJSON(KEY, latest);
      return new Response(JSON.stringify(latest), { status: 200, headers: HEADERS });
    }

    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: HEADERS });
  }catch(err){
    return new Response(JSON.stringify({ error: 'Stats unavailable' }), { status: 503, headers: HEADERS });
  }
};
