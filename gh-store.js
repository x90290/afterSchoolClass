(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.YuiGhStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const API_BASE = 'https://api.github.com';
  const API_VERSION = '2022-11-28';
  const CHUNK = 0x8000;
  const DEFAULT_RETRY_MS = 60000;
  const DEFAULT_TIMEOUT_MS = 25000;
  const NET = { net: true };  // タイムアウト・取消の内部目印

  // 文字(UTF-8) → base64。呼び出しスタックを溢れさせないよう分割して処理する
  function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(String(str));
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  // base64 → 文字(UTF-8)。GitHub は 60 桁ごとに改行を入れるので空白を除去する
  function decodeBase64Utf8(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  function headerOf(res, name) {
    try {
      return res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
    } catch (e) {
      return null;
    }
  }

  // 限流の待ち時間(ms)。retry-after(秒) 優先、次に x-ratelimit-reset(epoch 秒)、取れなければ 60 秒
  function retryMsOf(res) {
    const ra = Number(headerOf(res, 'retry-after'));
    if (headerOf(res, 'retry-after') !== null && Number.isFinite(ra) && ra >= 0) return Math.ceil(ra * 1000);
    const resetRaw = headerOf(res, 'x-ratelimit-reset');
    const reset = Number(resetRaw);
    if (resetRaw !== null && resetRaw !== '' && Number.isFinite(reset) && reset > 0) {
      return Math.max(1000, reset * 1000 - Date.now());
    }
    return DEFAULT_RETRY_MS;
  }

  function isRateLimited403(res) {
    return headerOf(res, 'retry-after') !== null || headerOf(res, 'x-ratelimit-remaining') === '0';
  }

  // 非 2xx の共通分類。分類できない場合は null を返す(呼び出し側で個別処理)
  function classifyError(res) {
    const s = res.status;
    if (s === 404) return { kind: 'missing' };
    if (s === 401) return { kind: 'auth' };
    if (s === 429) return { kind: 'rate', retryMs: retryMsOf(res) };
    if (s === 403) {
      return isRateLimited403(res) ? { kind: 'rate', retryMs: retryMsOf(res) } : { kind: 'auth' };
    }
    if (s >= 500) return { kind: 'server', status: s };
    return null;
  }

  async function readJson(res) {
    try {
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function createStore(opts) {
    const o = opts || {};
    const owner = o.owner;
    const repo = o.repo;
    const path = o.path;
    const branch = o.branch;
    const token = o.token;
    const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const repoUrl = API_BASE + '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo);
    const fileUrl = repoUrl + '/contents/' + encodePath(path);

    // fetch は呼び出し時に解決する(モジュール読み込み時には触らない)
    function doFetch(url, init) {
      return o.fetch ? o.fetch(url, init) : globalThis.fetch(url, init);
    }

    function headers(accept, withBody) {
      const h = {
        'Accept': accept,
        'Authorization': 'Bearer ' + token,
        'X-GitHub-Api-Version': API_VERSION
      };
      if (withBody) h['Content-Type'] = 'application/json';
      return h;
    }

    // 進行中の操作（取消用）。cancel() で全て中止し、以後の結果は network に畳み込む
    const live = new Set();
    function newCtx() {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : { signal: undefined, abort() {} };
      const cx = { ctl, cancelled: false, hooks: new Set() };
      live.add(cx);
      return cx;
    }
    function cancel() {
      live.forEach(cx => {
        cx.cancelled = true;
        try { cx.ctl.abort(); } catch (e) { /* 無視 */ }
        cx.hooks.forEach(h => h());
      });
      live.clear();
    }
    // promise をタイムアウト・取消と競わせる。どちらかが先なら NET を返す（reject も NET に畳み込む）
    function race(cx, promise) {
      return new Promise(resolve => {
        if (cx.cancelled) { resolve(NET); return; }
        let done = false;
        const finish = v => { if (done) return; done = true; clearTimeout(timer); cx.hooks.delete(hook); resolve(v); };
        const hook = () => finish(NET);
        const timer = setTimeout(() => { try { cx.ctl.abort(); } catch (e) { /* 無視 */ } finish(NET); }, timeoutMs);
        cx.hooks.add(hook);
        promise.then(finish, () => finish(NET));
      });
    }
    // 操作を実行して、取消済みなら結果を network に差し替える
    async function run(inner) {
      const cx = newCtx();
      try {
        const r = await inner(cx);
        return cx.cancelled ? { kind: 'network' } : r;
      } finally {
        live.delete(cx);
      }
    }
    // fetch 実行。reject・タイムアウト・取消は { net: true } に畳み込む
    async function request(cx, url, init) {
      const r = await race(cx, (async () => doFetch(url, Object.assign({}, init, { signal: cx.ctl.signal })))());
      if (r === NET || !r || typeof r.status !== 'number') return { net: true };
      return { res: r };
    }
    // 本文の JSON 読み取り（本文待ちもタイムアウト・取消の対象）。失敗は null、タイムアウト・取消は NET
    function jsonOf(cx, res) {
      return race(cx, readJson(res));
    }

    async function fetchBlob(cx, sha) {
      const r = await request(cx, repoUrl + '/git/blobs/' + encodeURIComponent(sha), {
        method: 'GET',
        headers: headers('application/vnd.github+json'),
        cache: 'no-store'
      });
      if (r.net) return { kind: 'network' };
      const res = r.res;
      if (res.status !== 200) {
        return classifyError(res) || { kind: 'server', status: res.status };
      }
      const body = await jsonOf(cx, res);
      if (body === NET) return { kind: 'network' };
      if (!isPlainObject(body) || body.encoding !== 'base64' || typeof body.content !== 'string' || !body.content) {
        return { kind: 'invalid', message: 'blob_unreadable' };
      }
      return { kind: 'ok', content: body.content };
    }

    async function getInner(cx) {
      const r = await request(cx, fileUrl + '?ref=' + encodeURIComponent(branch), {
        method: 'GET',
        headers: headers('application/vnd.github.object+json'),
        cache: 'no-store'
      });
      if (r.net) return { kind: 'network' };
      const res = r.res;
      if (res.status !== 200) {
        if (res.status === 422) return { kind: 'invalid', message: 'http_422' };
        return classifyError(res) || { kind: 'server', status: res.status };
      }
      const body = await jsonOf(cx, res);
      if (body === NET) return { kind: 'network' };
      if (!isPlainObject(body) || body.type !== 'file') return { kind: 'invalid', message: 'not_a_file' };
      if (body.size === 0) return { kind: 'invalid', message: 'empty_file' };
      const sha = body.sha;
      if (typeof sha !== 'string' || !sha) return { kind: 'invalid', message: 'no_sha' };

      let b64 = '';
      if (body.encoding === 'base64' && typeof body.content === 'string' && body.content.trim() !== '') {
        b64 = body.content;
      } else if (body.encoding === 'none' || (!body.content && body.size > 0)) {
        // 1 MB 超は contents API が本文を返さないので blob API で取り直す
        const b = await fetchBlob(cx, sha);
        if (b.kind !== 'ok') return b;
        b64 = b.content;
      } else {
        return { kind: 'invalid', message: 'unsupported_encoding' };
      }

      let text;
      try {
        text = decodeBase64Utf8(b64);
      } catch (e) {
        return { kind: 'invalid', message: 'decode_failed' };
      }
      if (text === '') return { kind: 'invalid', message: 'empty_file' };
      let envelope;
      try {
        envelope = JSON.parse(text);
      } catch (e) {
        return { kind: 'invalid', message: 'json_parse_failed' };
      }
      if (!isPlainObject(envelope)) return { kind: 'invalid', message: 'envelope_not_object' };
      return { kind: 'ok', sha, envelope };
    }

    async function putInner(cx, envelope, baseSha) {
      let content;
      try {
        content = encodeBase64Utf8(JSON.stringify(envelope));
      } catch (e) {
        return { kind: 'invalid', message: 'encode_failed' };
      }
      const payload = {
        message: 'sync ' + new Date().toISOString(),
        content,
        branch
      };
      if (baseSha) payload.sha = baseSha;
      const r = await request(cx, fileUrl, {
        method: 'PUT',
        headers: headers('application/vnd.github+json', true),
        body: JSON.stringify(payload),
        cache: 'no-store'
      });
      if (r.net) return { kind: 'network' };
      const res = r.res;
      if (res.status === 200 || res.status === 201) {
        const body = await jsonOf(cx, res);
        if (body === NET) return { kind: 'network' };
        const sha = isPlainObject(body) && isPlainObject(body.content) && typeof body.content.sha === 'string'
          ? body.content.sha : null;
        let commitMs = 0;
        if (isPlainObject(body) && isPlainObject(body.commit) && isPlainObject(body.commit.committer)) {
          const t = Date.parse(body.commit.committer.date);
          if (Number.isFinite(t)) commitMs = t;
        }
        return { kind: 'ok', sha, commitMs };
      }
      if (res.status === 409) return { kind: 'conflict' };
      if (res.status === 422) {
        const body = await jsonOf(cx, res);
        if (body === NET) return { kind: 'network' };
        const msg = isPlainObject(body) && typeof body.message === 'string' ? body.message : '';
        if (/sha/i.test(msg)) return { kind: 'conflict' };
        return { kind: 'invalid', message: msg || 'http_422' };
      }
      return classifyError(res) || { kind: 'server', status: res.status };
    }

    async function probeInner(cx) {
      const r = await request(cx, repoUrl, {
        method: 'GET',
        headers: headers('application/vnd.github+json'),
        cache: 'no-store'
      });
      if (r.net) return { kind: 'network' };
      const res = r.res;
      if (res.status !== 200) {
        if (res.status === 422) return { kind: 'invalid', message: 'http_422' };
        return classifyError(res) || { kind: 'server', status: res.status };
      }
      const body = await jsonOf(cx, res);
      if (body === NET) return { kind: 'network' };
      if (!isPlainObject(body)) return { kind: 'invalid', message: 'bad_repo_response' };
      return { kind: 'ok', private: body.private === true };
    }

    return {
      get: () => run(cx => getInner(cx)),
      put: (envelope, baseSha) => run(cx => putInner(cx, envelope, baseSha)),
      probe: () => run(cx => probeInner(cx)),
      // 進行中の請求を中止し、後続の請求（blob 取得など）を出さない。結果は network
      cancel
    };
  }

  return { createStore, encodeBase64Utf8, decodeBase64Utf8 };
});
