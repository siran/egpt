// Uploads a voice note to the internet radio station a room is joined to:
// PUT <endpoint>/host/relay/<speaker>/<filename>, basic auth; 201 = ok. Only 5xx and transport
// failures retry (the station has been seen to drop a connection and accept the retry); 404
// (speaker not minted), 401/403, 413 and 415 never succeed.

// The station's cap, checked before any fetch.
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

// Permanent failures, each with its own actionable log line.
const PERMANENT_MESSAGE = {
  401: (speaker, endpoint) => `radio upload 401 [${speaker}] — our credential is wrong or revoked on ${endpoint}`,
  403: (speaker, endpoint) => `radio upload 403 [${speaker}] — our credential is refused on ${endpoint}`,
  404: (speaker, endpoint) => `radio upload 404 [${speaker}] — that speaker has not been minted on ${endpoint}; ask the operator to create it`,
  413: (speaker, _endpoint, filename) => `radio upload 413 [${speaker}] ${filename} — note too large for the station`,
  415: (speaker, _endpoint, filename) => `radio upload 415 [${speaker}] ${filename} — unsupported audio type`,
};

function basicAuth(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

/**
 * @param {object} o
 * @param {{endpoint:string, relay_user:string, relay_password:string}} o.radio  radio_service config
 * @param {string} o.speaker   station speaker name
 * @param {string} o.filename  see radioNoteFilename
 * @param {Buffer|Uint8Array} o.bytes
 * @param {Function} [o.fetch]
 * @param {Function} [o.onLog]
 * @param {number}   [o.maxAttempts]
 * @param {Function} [o.sleep]
 * @param {number}   [o.backoffMs]  attempt N waits backoffMs*N
 * @returns {Promise<{ok:boolean, status?:number, error?:string}>}
 */
export async function uploadNote({
  radio, speaker, filename, bytes,
  fetch: fetchFn = globalThis.fetch,
  onLog = () => {},
  maxAttempts = 3,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  backoffMs = 500,
} = {}) {
  const size = bytes?.length ?? bytes?.byteLength ?? 0;
  if (!bytes || size > MAX_UPLOAD_BYTES) {
    onLog(`radio upload refused [${speaker}] ${filename} — ${size} bytes over the station's ${MAX_UPLOAD_BYTES}-byte cap`);
    return { ok: false, error: 'too-large' };
  }
  const endpoint = String(radio?.endpoint ?? '').replace(/\/+$/, '');
  const url = `${endpoint}/host/relay/${encodeURIComponent(speaker)}/${encodeURIComponent(filename)}`;
  const auth = basicAuth(radio?.relay_user, radio?.relay_password);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    try {
      res = await fetchFn(url, { method: 'PUT', headers: { Authorization: auth }, body: bytes });
    } catch (e) {
      const msg = e?.message ?? e;
      if (attempt < maxAttempts) {
        onLog(`radio upload transport failure (attempt ${attempt}/${maxAttempts}) [${speaker}] ${filename}: ${msg} — retrying`);
        await sleep(backoffMs * attempt);
        continue;
      }
      onLog(`radio upload gave up after ${maxAttempts} attempts (transport failure) [${speaker}] ${filename}: ${msg}`);
      return { ok: false, error: 'transport' };
    }
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    const permanent = PERMANENT_MESSAGE[res.status];
    if (permanent) { onLog(permanent(speaker, endpoint, filename)); return { ok: false, status: res.status, error: 'permanent' }; }
    if (res.status >= 500) {
      if (attempt < maxAttempts) {
        onLog(`radio upload ${res.status} (attempt ${attempt}/${maxAttempts}) [${speaker}] ${filename} — station error, retrying`);
        await sleep(backoffMs * attempt);
        continue;
      }
      onLog(`radio upload gave up after ${maxAttempts} attempts (last status ${res.status}) [${speaker}] ${filename}`);
      return { ok: false, status: res.status, error: 'station' };
    }
    // Any other status is treated as permanent.
    onLog(`radio upload unexpected status ${res.status} [${speaker}] ${filename} — not retrying`);
    return { ok: false, status: res.status, error: 'unexpected' };
  }
  /* c8 ignore next */
  return { ok: false, error: 'transport' };   // unreachable
}

// ISO-timestamped because the station plays in filename order. `ext` is the source's: the audio
// is never transcoded.
export function radioNoteFilename(when, ext, rng = Math.random) {
  const iso = new Date(when ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  const short = rng().toString(36).slice(2, 8);
  return `${iso}-${short}.${ext}`;
}

// senderId → station speaker via the room's radio.hosts, else the default speaker, else null.
export function pickSpeaker(hosts, senderId, defaultSpeaker) {
  const h = (hosts && typeof hosts === 'object' && !Array.isArray(hosts)) ? hosts : {};
  if (senderId != null && h[senderId]) return h[senderId];
  return defaultSpeaker || null;
}
