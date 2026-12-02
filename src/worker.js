// RankFlow Worker. Everything is served by the static assets binding, except
// /assets/videos/* (see wrangler.jsonc run_worker_first). The assets host
// ignores HTTP Range requests (always 200 + full body, no Accept-Ranges, no
// Content-Length), so browsers can't seek or resume a long video. This Worker
// loads the asset once per isolate and answers Range requests itself
// with 206 + Content-Range.

const cache = new Map(); // url -> Promise<{ bytes: ArrayBuffer, type: string, etag: string|null } | null>

function loadAsset(env, url) {
  let p = cache.get(url);
  if (!p) {
    p = (async () => {
      const res = await env.ASSETS.fetch(new Request(url, { method: 'GET' }));
      if (res.status !== 200) return null;
      return {
        bytes: await res.arrayBuffer(),
        type: res.headers.get('content-type') || 'application/octet-stream',
        etag: res.headers.get('etag'),
      };
    })();
    cache.set(url, p);
    p.then((v) => { if (!v) cache.delete(url); }, () => cache.delete(url));
  }
  return p;
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    url.search = '';
    const asset = await loadAsset(env, url.toString());
    if (!asset) return new Response('Not Found', { status: 404 });

    const total = asset.bytes.byteLength;
    const headers = new Headers({
      'Content-Type': asset.type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
    });
    if (asset.etag) headers.set('ETag', asset.etag);

    const rangeHeader = request.headers.get('Range');
    const range = parseRange(rangeHeader, total);
    const head = request.method === 'HEAD';

    if (range === 'unsatisfiable') {
      headers.set('Content-Range', `bytes */${total}`);
      return new Response(null, { status: 416, headers });
    }
    if (!range) {
      headers.set('Content-Length', String(total));
      return new Response(head ? null : asset.bytes, { status: 200, headers });
    }
    const { start, end } = range; // inclusive
    headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(head ? null : asset.bytes.slice(start, end + 1), { status: 206, headers });
  },
};

// {start,end} inclusive; 'unsatisfiable'; or null (no/invalid/multi-range header -> full 200).
function parseRange(header, total) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(total - suffix, 0);
    end = total - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? total - 1 : Math.min(parseInt(m[2], 10), total - 1);
  }
  if (start >= total || start > end) return 'unsatisfiable';
  return { start, end };
}