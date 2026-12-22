// Gzip large JSON responses. The bootstrap payload is ~2.2 MB of JSON (8,000
// checklist rows) but only ~350 KB gzipped, and compression of function
// responses isn't guaranteed by every host — so do it here, with Node's
// built-in zlib (no extra dependency). Small responses are left alone.
const zlib = require('zlib');

const MIN_BYTES = 8 * 1024;

function compressJson(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return json(body);
    const raw = Buffer.from(JSON.stringify(body));
    if (raw.length < MIN_BYTES) return json(body);
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Encoding', 'gzip');
    res.set('Vary', 'Accept-Encoding');
    return res.send(zlib.gzipSync(raw, { level: 6 }));
  };
  next();
}

module.exports = { compressJson };
