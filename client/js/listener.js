// Listener functionality - receive and play audio stream
let peerConnection = null;
let hostId = null;
const remoteAudio = document.getElementById('remote-audio');
let iceCandidateQueue = [];
let negotiating = false;     // true while an offer is being applied; candidates are queued meanwhile
let offerGeneration = 0;     // guards against a newer offer arriving mid-negotiation

// Stream recovery: if the stream drops (or never arrives), ask the host for a fresh offer
const INITIAL_OFFER_WAIT_MS = 15000;      // no stream this long after joining -> ask for one
const LISTENER_DISCONNECT_GRACE_MS = 6000; // 'disconnected' often recovers by itself
const OFFER_RETRY_MS = 10000;
const MAX_OFFER_REQUESTS = 6;
let recoveryTimer = null;
let offerRequests = 0;
let listenerHostOffline = false; // host's socket is down; it rebuilds every stream when it returns

// Volume control
const volumeSlider = document.getElementById('volume-slider');
const volumeValue = document.getElementById('volume-value');

volumeSlider.addEventListener('input', (e) => {
  const volume = e.target.value;
  remoteAudio.volume = volume / 100;
  volumeValue.textContent = volume + '%';
});

// Leave party button
document.getElementById('leave-party-btn').addEventListener('click', () => {
  disconnectFromParty();
  // Redirect to home page instead of reload to avoid auto-rejoin
  window.location.href = '/';
});

function setListenerStatus(text, connected) {
  const status = document.getElementById('connection-status');
  status.textContent = text;
  status.classList.toggle('connected', !!connected);
  status.style.color = '';
}

function showListenerPlaying() {
  document.getElementById('listener-connecting').classList.add('hidden');
  document.getElementById('listener-error').classList.add('hidden');
  document.getElementById('listener-playing').classList.remove('hidden');
}

function scheduleRecovery(delayMs) {
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = setTimeout(recoveryTick, delayMs);
}

function cancelRecovery() {
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = null;
  offerRequests = 0;
}

function recoveryTick() {
  recoveryTimer = null;
  if (currentMode !== 'listener' || !hostId) return;
  if (peerConnection && peerConnection.connectionState === 'connected') {
    offerRequests = 0;
    return;
  }

  // While our socket or the host's is down, the reconnect flows handle it: just keep checking
  if (!socket.connected || listenerHostOffline) {
    scheduleRecovery(OFFER_RETRY_MS);
    return;
  }

  if (offerRequests >= MAX_OFFER_REQUESTS) {
    showError('Lost connection to the host. Try rejoining the party.');
    return;
  }

  offerRequests++;
  console.log(`Stream not connected - requesting a new offer (attempt ${offerRequests}/${MAX_OFFER_REQUESTS})`);
  setListenerStatus('🟡 Reconnecting...', false);
  socket.emit('request-offer');
  scheduleRecovery(OFFER_RETRY_MS);
}

socket.on('host-reconnecting', () => { listenerHostOffline = true; });
socket.on('host-resumed', () => { listenerHostOffline = false; });

function closeListenerPeerConnection() {
  if (!peerConnection) return;
  peerConnection.onconnectionstatechange = null;
  peerConnection.oniceconnectionstatechange = null;
  peerConnection.onicecandidate = null;
  peerConnection.ontrack = null;
  peerConnection.close();
  peerConnection = null;
}

function initListener(receivedHostId) {
  console.log('initListener called with hostId:', receivedHostId);
  hostId = receivedHostId;
  listenerHostOffline = false;

  // Joining (or rejoining after a socket drop): discard any old connection; the host
  // sends a fresh offer, and the peer connection is built when it arrives.
  closeListenerPeerConnection();
  iceCandidateQueue = [];
  cancelRecovery();
  scheduleRecovery(INITIAL_OFFER_WAIT_MS);
}

function setupPeerConnection(config) {
  const pc = new RTCPeerConnection(config);
  peerConnection = pc;

  pc.onicegatheringstatechange = () => {
    console.log('ICE gathering state:', pc.iceGatheringState);
  };

  pc.oniceconnectionstatechange = () => {
    console.log('ICE connection state:', pc.iceConnectionState);
  };

  // Handle incoming audio track
  pc.ontrack = (event) => {
    console.log('Received remote track:', event.track.kind, 'readyState:', event.track.readyState);
    if (event.track.kind !== 'audio') return;

    remoteAudio.srcObject = event.streams[0];

    const startPlayback = async () => {
      try {
        await remoteAudio.play();
        console.log('Audio playing successfully');
        showListenerPlaying();
        // The connection-state handler owns the status; only claim "Connected" if it really is
        if (pc.connectionState === 'connected') setListenerStatus('🟢 Connected', true);
        else setListenerStatus('🟡 Connecting...', false);
        remoteAudio.volume = volumeSlider.value / 100;
      } catch (err) {
        console.error('Error playing audio:', err);
        showListenerPlaying();

        if (err.name === 'NotAllowedError') {
          console.log('Autoplay blocked by browser, waiting for user interaction...');
          const status = document.getElementById('connection-status');
          status.textContent = '🟡 Click to unmute';
          status.style.color = '#fb923c';

          const activateAudio = async () => {
            try {
              await remoteAudio.play();
              console.log('Audio started after user interaction');
              if (pc.connectionState === 'connected') setListenerStatus('🟢 Connected', true);
              remoteAudio.volume = volumeSlider.value / 100;
            } catch (retryErr) {
              console.error('Failed to start audio after user interaction:', retryErr);
            }
          };
          document.addEventListener('click', activateAudio, { once: true });
        }
      }
    };

    startPlayback();
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit('ice-candidate', {
        target: hostId,
        candidate: event.candidate
      });
    } else {
      console.log('ICE gathering complete');
    }
  };

  pc.onconnectionstatechange = () => {
    if (peerConnection !== pc) return; // an old connection being torn down
    console.log('Connection state:', pc.connectionState);

    switch (pc.connectionState) {
      case 'connected':
        cancelRecovery();
        showListenerPlaying();
        setListenerStatus('🟢 Connected', true);
        break;
      case 'disconnected':
        // Usually a short network blip: give ICE a moment, then ask for a fresh offer
        setListenerStatus('🟡 Reconnecting...', false);
        if (!recoveryTimer) scheduleRecovery(LISTENER_DISCONNECT_GRACE_MS);
        break;
      case 'failed':
        setListenerStatus('🟡 Reconnecting...', false);
        scheduleRecovery(0);
        break;
      case 'closed':
        console.log('Connection closed');
        break;
    }
  };

  return pc;
}

// Handle offer from host: every offer starts a fresh peer connection
// (first join, or the host rebuilt its side after a drop or a stream request)
socket.on('offer', async (data) => {
  if (currentMode !== 'listener') return;
  console.log('Received offer from host');

  const generation = ++offerGeneration;
  negotiating = true;
  iceCandidateQueue = [];
  hostId = data.sender || hostId;

  try {
    const config = await getIceConfig();
    if (generation !== offerGeneration) return; // a newer offer took over

    closeListenerPeerConnection();
    const pc = setupPeerConnection(config);

    await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
    if (generation !== offerGeneration) return;

    // Apply candidates that arrived while the offer was being processed
    const queued = iceCandidateQueue;
    iceCandidateQueue = [];
    negotiating = false;
    for (const candidate of queued) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(err =>
        console.error('Error adding queued ICE candidate:', err));
    }

    const answer = tuneDescription(await pc.createAnswer()); // ask the host for stereo, high bitrate
    await pc.setLocalDescription(answer);
    if (generation !== offerGeneration) return;

    socket.emit('answer', {
      target: hostId,
      answer: answer
    });
    console.log('Answer sent to host:', hostId);
  } catch (error) {
    console.error('Error handling offer:', error);
    if (generation === offerGeneration) {
      negotiating = false;
      scheduleRecovery(OFFER_RETRY_MS); // ask again rather than giving up
    }
  }
});

// Handle ICE candidates from host
socket.on('ice-candidate', async (data) => {
  if (currentMode !== 'listener') return;

  if (negotiating || !peerConnection || !peerConnection.remoteDescription) {
    iceCandidateQueue.push(data.candidate);
    return;
  }

  try {
    await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
  } catch (error) {
    console.error('Error adding ICE candidate:', error);
  }
});

function disconnectFromParty() {
  cancelRecovery();
  hostId = null;
  closeListenerPeerConnection();
  
  if (remoteAudio.srcObject) {
    remoteAudio.srcObject.getTracks().forEach(track => track.stop());
    remoteAudio.srcObject = null;
  }
}

// Listen for song updates from host
socket.on('song-update', (data) => {
  console.log('Received song update:', data.song);
  updateListenerSongDisplay(data.song);
});

// Update song display for listeners
function updateListenerSongDisplay(song) {
  const container = document.getElementById('listener-song-display');
  if (!container) return;

  if (song) {
    container.innerHTML = `
      <div class="song-info">
        <div class="song-title">${escapeHtml(song.title)}</div>
        <div class="song-artist">${escapeHtml(song.artist)}</div>
        ${song.album ? `<div class="song-album">${escapeHtml(song.album)}</div>` : ''}
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="song-info">
        <div class="song-status">🎵 Waiting for song info...</div>
      </div>
    `;
  }
}

// Escape HTML helper (shared with song-detection.js)
if (typeof escapeHtml === 'undefined') {
  function escapeHtml(text) {
    const map = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, m => map[m]);
  }
}

