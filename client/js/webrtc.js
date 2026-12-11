// Shared WebRTC configuration and helpers (loaded before host.js and listener.js)

// How long fetched ICE servers are reused. TURN credentials are short-lived (server TURN_SECRET),
// so peer connections always use a recent copy instead of one fetched when the page loaded.
const ICE_CONFIG_MAX_AGE_MS = 60 * 60 * 1000;
const FALLBACK_ICE_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

let iceConfigCache = null;
let iceConfigFetchedAt = 0;

async function getIceConfig() {
  if (iceConfigCache && Date.now() - iceConfigFetchedAt < ICE_CONFIG_MAX_AGE_MS) {
    return iceConfigCache;
  }
  try {
    const res = await fetch('/api/ice-servers', { cache: 'no-store' });
    const config = await res.json();
    iceConfigCache = { ...config, iceCandidatePoolSize: 4 };
    iceConfigFetchedAt = Date.now();
    console.log('Loaded ICE server configuration:', iceConfigCache.iceServers.map(s => s.urls));
  } catch (err) {
    console.error('Failed to load ICE servers, using STUN only:', err);
    return iceConfigCache || FALLBACK_ICE_CONFIG;
  }
  return iceConfigCache;
}

// Warm the cache so the first connection doesn't wait on the fetch
getIceConfig();

// Opus settings for music. Chrome encodes mono at ~32 kbps unless the RECEIVER's SDP asks for
// stereo and a higher bitrate, so these go into the host's offer, the listener's answer, and the
// answer the host receives (which covers desktop listeners and older cached pages too).
const OPUS_MUSIC_PARAMS = {
  stereo: '1',
  'sprop-stereo': '1',
  maxaveragebitrate: '192000',
  maxplaybackrate: '48000',
  useinbandfec: '1'
};

function tuneOpusSdp(sdp) {
  if (!sdp) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol);
  const opusPts = new Set();
  lines.forEach(line => {
    const m = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (m) opusPts.add(m[1]);
  });
  if (opusPts.size === 0) return sdp;

  const seenFmtp = new Set();
  const out = lines.map(line => {
    const m = line.match(/^a=fmtp:(\d+) (.*)$/);
    if (!m || !opusPts.has(m[1])) return line;
    seenFmtp.add(m[1]);
    const params = new Map();
    m[2].split(';').map(p => p.trim()).filter(Boolean).forEach(p => {
      const [k, ...v] = p.split('=');
      params.set(k.trim(), v.join('=').trim());
    });
    Object.entries(OPUS_MUSIC_PARAMS).forEach(([k, v]) => params.set(k, v));
    return `a=fmtp:${m[1]} ` + [...params].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
  });

  // Opus payload with no fmtp line at all: add one right after its rtpmap
  const result = [];
  out.forEach(line => {
    result.push(line);
    const m = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (m && !seenFmtp.has(m[1])) {
      result.push(`a=fmtp:${m[1]} ` + Object.entries(OPUS_MUSIC_PARAMS).map(([k, v]) => `${k}=${v}`).join(';'));
    }
  });
  return result.join(eol);
}

function tuneDescription(desc) {
  return { type: desc.type, sdp: tuneOpusSdp(desc.sdp) };
}

// Check browser compatibility
function checkWebRTCSupport() {
  const hasWebRTC = !!(navigator.mediaDevices &&
                        navigator.mediaDevices.getUserMedia &&
                        window.RTCPeerConnection);

  if (!hasWebRTC) {
    alert('Your browser does not support WebRTC. Please use a modern browser like Chrome or Firefox.');
    return false;
  }

  return true;
}

// Initialize compatibility check on load
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    checkWebRTCSupport();
  });
}
