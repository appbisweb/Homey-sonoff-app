'use strict';

/**
 * Minimal HTTP(S) request on Node's http/https modules.
 *
 * Node's built-in fetch loads a complete HTTP client the first time it is
 * used, which costs an app on Homey about 25 MB of memory. The few requests
 * this app makes do not need it. Redirects, compressed responses and the
 * overall deadline behave like fetch.
 */

const MAX_REDIRECTS = 20;
const REDIRECT_STATUS = [301, 302, 303, 307, 308];
// Headers that describe a request body and must not survive a change to GET.
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
// Credentials that must not be sent to another origin.
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

const without = (headers, names) => Object.fromEntries(
  Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())),
);

/** Undo the Content-Encoding of a response body. */
function decode(buffer, encoding) {
  const codings = String(encoding || '').toLowerCase().split(',').map(item => item.trim())
    .filter(item => item && item !== 'identity');
  if (!codings.length || !buffer.length) return buffer;
  // eslint-disable-next-line global-require
  const zlib = require('zlib');
  let result = buffer;
  for (const coding of codings.reverse()) {
    if (coding === 'gzip' || coding === 'x-gzip') result = zlib.gunzipSync(result);
    else if (coding === 'deflate') result = zlib.inflateSync(result);
    else if (coding === 'br') result = zlib.brotliDecompressSync(result);
    else throw new Error(`Unsupported content encoding: ${coding}`);
  }
  return result;
}

function send(url, {
  method, headers, body, deadline,
}, redirects) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new Error('Request timed out'));
      return;
    }
    // eslint-disable-next-line global-require
    const transport = target.protocol === 'https:' ? require('https') : require('http');

    const allHeaders = { ...headers };
    if (body !== undefined) allHeaders['Content-Length'] = Buffer.byteLength(body);

    let timer = null;
    const finish = (settle, value) => {
      clearTimeout(timer);
      settle(value);
    };

    // agent: false -> one connection per request, closed afterwards
    const req = transport.request(target, { method, headers: allHeaders, agent: false }, res => {
      const status = res.statusCode || 0;

      if (REDIRECT_STATUS.includes(status) && res.headers.location) {
        res.resume();
        try {
          if (redirects >= MAX_REDIRECTS) throw new Error('Too many redirects');
          const next = new URL(res.headers.location, target);
          if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('Unsupported redirect');

          // Like fetch: 303 and POST after 301/302 continue as GET without a body.
          const toGet = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
          let nextHeaders = toGet ? without(headers, BODY_HEADERS) : headers;
          if (next.origin !== target.origin) nextHeaders = without(nextHeaders, CREDENTIAL_HEADERS);

          finish(resolve, send(next.toString(), {
            method: toGet ? 'GET' : method,
            headers: nextHeaders,
            body: toGet ? undefined : body,
            deadline,
          }, redirects + 1));
        } catch (err) {
          finish(reject, err);
        }
        return;
      }

      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', err => finish(reject, err));
      res.on('end', () => {
        try {
          let text = decode(Buffer.concat(chunks), res.headers['content-encoding']).toString('utf8');
          if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
          finish(resolve, { status, ok: status >= 200 && status < 300, text });
        } catch (err) {
          finish(reject, err);
        }
      });
    });

    timer = setTimeout(() => req.destroy(new Error('Request timed out')), remaining);
    req.on('error', err => finish(reject, err));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * @param {string} url
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {object} [options.headers]
 * @param {string} [options.body]
 * @param {number} [options.timeout] milliseconds for the whole request including redirects
 * @returns {Promise<{status: number, ok: boolean, text: string}>}
 */
async function request(url, {
  method = 'GET', headers = {}, body, timeout = 30000,
} = {}) {
  return send(url, {
    method, headers, body, deadline: Date.now() + timeout,
  }, 0);
}

module.exports = { request };
