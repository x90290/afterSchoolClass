(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.YuiLock = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 定数（vault 形式 v1）
  const VAULT_V = 1;
  const KDF_NAME = 'PBKDF2-SHA256';
  const DEFAULT_ITER = 600000;
  const MIN_ITER = 100000;
  const MAX_ITER = 5000000;
  const SALT_LEN = 16;
  const IV_LEN = 12;
  const PRF_SALT_LEN = 32;
  const MIN_PASS_LEN = 10;
  const HKDF_INFO = 'yui-lock-bio-v1';

  // ---- base64 ユーティリティ（btoa/atob は Node 22 と各ブラウザにあるが、Buffer 非依存で書く） ----
  function toBytes(x) {
    if (x instanceof Uint8Array) return x;
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    return new Uint8Array(x);
  }
  function b64Encode(buf) {
    const b = toBytes(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  }
  function b64Decode(str) {
    if (typeof str !== 'string') throw new Error('bad_base64');
    const s = atob(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function b64urlEncode(buf) {
    return b64Encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(str) {
    if (typeof str !== 'string') throw new Error('bad_base64');
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return b64Decode(s);
  }

  // 注入された crypto を解決する（モジュール読み込み時には触らない）
  function getCrypto(deps) {
    const c = (deps && deps.crypto) || (typeof globalThis !== 'undefined' ? globalThis.crypto : undefined);
    if (!c || !c.subtle) throw new Error('crypto_unavailable');
    return c;
  }
  function getCredentials(deps) {
    if (deps && deps.credentials) return deps.credentials;
    const nav = typeof globalThis !== 'undefined' ? globalThis.navigator : undefined;
    return nav && nav.credentials ? nav.credentials : null;
  }

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // ---- パスワード規則 ----
  function validatePassphrase(p) {
    if (typeof p !== 'string') return '請輸入密碼';
    if (Array.from(p).length < MIN_PASS_LEN) return '密碼至少需要 ' + MIN_PASS_LEN + ' 個字元';
    if (/^\d+$/.test(p)) return '密碼不可全為數字';
    return '';
  }

  // ---- AES-GCM 共通 ----
  async function aesEncrypt(c, key, iv, secret) {
    const plain = enc.encode(JSON.stringify(secret));
    return new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  }
  async function aesDecrypt(c, key, iv, ct) {
    const plain = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(dec.decode(plain));
  }

  // ---- パスワード vault ----
  async function derivePassKey(c, passphrase, salt, iter) {
    const base = await c.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return c.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  // deps.iter はテスト専用の反復回数注入（未指定なら 600000）。openVault 側の範囲検査は常に有効
  async function createVault(passphrase, secret, deps) {
    const err = validatePassphrase(passphrase);
    if (err) throw new Error('bad_passphrase_rule');
    const c = getCrypto(deps);
    const iter = (deps && deps.iter) || DEFAULT_ITER;
    const salt = c.getRandomValues(new Uint8Array(SALT_LEN));
    const iv = c.getRandomValues(new Uint8Array(IV_LEN));
    const key = await derivePassKey(c, passphrase, salt, iter);
    const ct = await aesEncrypt(c, key, iv, secret);
    return { v: VAULT_V, kdf: KDF_NAME, iter, salt: b64Encode(salt), iv: b64Encode(iv), ct: b64Encode(ct) };
  }

  function checkVault(vault) {
    if (!vault || typeof vault !== 'object') return false;
    if (vault.v !== VAULT_V || vault.kdf !== KDF_NAME) return false;
    if (!Number.isInteger(vault.iter) || vault.iter < MIN_ITER || vault.iter > MAX_ITER) return false;
    if (typeof vault.salt !== 'string' || typeof vault.iv !== 'string' || typeof vault.ct !== 'string') return false;
    try {
      if (b64Decode(vault.salt).length !== SALT_LEN) return false;
      if (b64Decode(vault.iv).length !== IV_LEN) return false;
      if (b64Decode(vault.ct).length < 16) return false;
    } catch (e) { return false; }
    return true;
  }

  async function openVault(passphrase, vault, deps) {
    if (!checkVault(vault)) throw new Error('bad_vault');
    const c = getCrypto(deps);
    try {
      const key = await derivePassKey(c, String(passphrase), b64Decode(vault.salt), vault.iter);
      return await aesDecrypt(c, key, b64Decode(vault.iv), b64Decode(vault.ct));
    } catch (e) {
      // 復号失敗＝パスワード誤り（または改ざん）
      throw new Error('bad_passphrase');
    }
  }

  // ---- 生体認証（WebAuthn PRF） ----
  async function bioAvailable(deps) {
    try {
      const PKC = (deps && 'PublicKeyCredential' in deps)
        ? deps.PublicKeyCredential
        : (typeof globalThis !== 'undefined' ? globalThis.PublicKeyCredential : undefined);
      if (!PKC || typeof PKC.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return false;
      if (!getCredentials(deps)) return false;
      return (await PKC.isUserVerifyingPlatformAuthenticatorAvailable()) === true;
    } catch (e) { return false; }
  }

  async function deriveBioKey(c, prfOutput) {
    const base = await c.subtle.importKey('raw', toBytes(prfOutput), 'HKDF', false, ['deriveKey']);
    return c.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(HKDF_INFO) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function prfFirst(cred) {
    const ext = cred && typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : null;
    return ext && ext.prf && ext.prf.results && ext.prf.results.first ? ext.prf.results.first : null;
  }

  async function prfGet(credentials, credId, prfSalt, rpId, c) {
    const opt = {
      challenge: c.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: credId }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: prfSalt } } }
    };
    if (rpId) opt.rpId = rpId;
    const got = await credentials.get({ publicKey: opt });
    const first = prfFirst(got);
    if (!first) throw new Error('prf_unsupported');
    return first;
  }

  function resolveRpId(opts, deps) {
    if (opts && opts.rpId) return opts.rpId;
    if (deps && deps.rpId) return deps.rpId;
    const loc = typeof globalThis !== 'undefined' ? globalThis.location : undefined;
    return loc && loc.hostname ? loc.hostname : undefined;
  }

  async function bioEnroll(secret, opts, deps) {
    const c = getCrypto(deps);
    const credentials = getCredentials(deps);
    if (!credentials) throw new Error('prf_unsupported');
    const o = opts || {};
    const rpId = resolveRpId(o, deps);
    const prfSalt = c.getRandomValues(new Uint8Array(PRF_SALT_LEN));
    const pk = {
      rp: Object.assign({ name: o.rpName || 'yui' }, rpId ? { id: rpId } : {}),
      user: {
        id: c.getRandomValues(new Uint8Array(16)),
        name: o.userName || 'yui',
        displayName: o.userName || 'yui'
      },
      challenge: c.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred'
      },
      extensions: { prf: { eval: { first: prfSalt } } }
    };
    const cred = await credentials.create({ publicKey: pk });
    if (!cred) throw new Error('prf_unsupported');
    const ext = typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : null;
    if (!ext || !ext.prf || ext.prf.enabled !== true) throw new Error('prf_unsupported');
    const credId = toBytes(cred.rawId);
    // 登録応答に PRF 出力が無ければ get で取り直す
    const first = prfFirst(cred) || await prfGet(credentials, credId, prfSalt, rpId, c);
    const key = await deriveBioKey(c, first);
    const iv = c.getRandomValues(new Uint8Array(IV_LEN));
    const ct = await aesEncrypt(c, key, iv, secret);
    // 同じ鍵で即時に復号検証してから返す
    let back;
    try { back = await aesDecrypt(c, key, iv, ct); } catch (e) { throw new Error('bio_verify_failed'); }
    if (JSON.stringify(back) !== JSON.stringify(secret)) throw new Error('bio_verify_failed');
    return { v: 1, credId: b64urlEncode(credId), prfSalt: b64Encode(prfSalt), iv: b64Encode(iv), ct: b64Encode(ct) };
  }

  async function bioOpen(bio, deps) {
    if (!bio || bio.v !== 1 || typeof bio.credId !== 'string' || typeof bio.prfSalt !== 'string' ||
        typeof bio.iv !== 'string' || typeof bio.ct !== 'string') throw new Error('bad_bio');
    const c = getCrypto(deps);
    const credentials = getCredentials(deps);
    if (!credentials) throw new Error('prf_unsupported');
    const first = await prfGet(credentials, b64urlDecode(bio.credId), b64Decode(bio.prfSalt), resolveRpId(bio, deps), c);
    const key = await deriveBioKey(c, first);
    return aesDecrypt(c, key, b64Decode(bio.iv), b64Decode(bio.ct));
  }

  return { validatePassphrase, createVault, openVault, bioAvailable, bioEnroll, bioOpen };
});
