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
