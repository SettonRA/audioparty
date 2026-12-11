// Host functionality - audio capture and streaming
let localStream = null;
let processedStream = null;
let hostAudioContext = null;
let hostGainNode = null;
const peerConnections = new Map(); // Map of listenerId -> RTCPeerConnection

// Per-listener connection recovery: a 'disconnected' peer connection often recovers by itself,
// so wait this long before rebuilding it; 'failed' is rebuilt straight away.
const PEER_DISCONNECT_GRACE_MS = 8000;
const peerRecoveryTimers = new Map(); // listenerId -> timeout id

// Initialize host controls when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initHostControls);
} else {
  initHostControls();
}

function initHostControls() {
  const startBtn = document.getElementById('start-streaming-btn');
  const stopBtn = document.getElementById('stop-streaming-btn');
  const cancelBtn = document.getElementById('cancel-host-btn');
  
  console.log('Initializing host controls, start button:', startBtn, 'stop button:', stopBtn);
  
  if (startBtn) {
    startBtn.addEventListener('click', async () => {
      console.log('Start streaming button clicked');
      
      try {
        await startAudioCapture();
      } catch (error) {
        console.error('Error starting audio capture:', error);
        alert('Failed to capture audio. Make sure you selected a tab and enabled "Share audio".');
      }
    });
  }
  
  if (stopBtn) {
    stopBtn.addEventListener('click', async () => {
      stopBtn.disabled = true;
      await endParty();
      stopStreaming();
      location.reload();
    });
  }
  
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      location.href = '/';
    });
  }
}

// Check TURN server status
async function checkTurnStatus() {
  const statusElement = document.getElementById('turn-status');
  if (!statusElement) return;
  
  try {
    const response = await fetch('/api/turn-status');
    const status = await response.json();
    
    if (status.available) {
      statusElement.textContent = '🟢 Relay: Online';
      statusElement.title = `TURN server (${status.server}) is reachable`;
      statusElement.style.color = '#4ade80';
    } else {
      statusElement.textContent = '🔴 Relay: Offline';
      statusElement.title = status.message;
      statusElement.style.color = '#f87171';
    }
  } catch (error) {
    statusElement.textContent = '⚠️ Relay: Error';
    statusElement.title = 'Failed to check TURN server status';
    statusElement.style.color = '#fb923c';
  }
}

// Check TURN status when host screen is shown
const hostScreenObserver = new MutationObserver((mutations) => {
  mutations.forEach((mutation) => {
    const hostScreen = document.getElementById('host-screen');
    if (hostScreen && !hostScreen.classList.contains('hidden')) {
      checkTurnStatus();
      // Re-check every 30 seconds while hosting
      const statusInterval = setInterval(() => {
        if (hostScreen.classList.contains('hidden')) {
          clearInterval(statusInterval);
        } else {
          checkTurnStatus();
        }
      }, 30000);
    }
  });
});

// Start observing when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    const hostScreen = document.getElementById('host-screen');
    if (hostScreen) {
      hostScreenObserver.observe(hostScreen, { attributes: true, attributeFilter: ['class'] });
    }
  });
} else {
  const hostScreen = document.getElementById('host-screen');
  if (hostScreen) {
    hostScreenObserver.observe(hostScreen, { attributes: true, attributeFilter: ['class'] });
  }
}

// Handle server disconnect: keep capturing audio and try to reclaim the room.
// Socket.IO reconnects automatically; the server holds the room open for a grace period.
let hostSocketDropped = false;

function setHostBanner(text) {
  let banner = document.getElementById('host-reconnect-banner');
  if (!text) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'host-reconnect-banner';
    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;padding:10px;text-align:center;' +
      'background:#fb923c;color:#000;font-weight:600;z-index:9999;';
    document.body.appendChild(banner);
  }
  banner.textContent = text;
}

// Tells the server the party is over so listeners are told right away, instead of the
// server holding the room open for the reconnect grace period. Resolves after the ack or 2s.
function endParty() {
  if (!currentRoomCode || !socket.connected) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    socket.emit('end-room', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Closing or reloading the tab ends the party too (best effort: the page can't wait for the ack)
window.addEventListener('pagehide', () => {
  if (localStream && currentRoomCode && socket.connected) {
    socket.emit('end-room');
  }
});

function endHostSessionAfterFailedResume(message) {
  setHostBanner(null);
  stopStreaming();
  alert(message);
  location.reload();
}

socket.on('disconnect', (reason) => {
  if (localStream) {
    console.log('Server disconnected while hosting:', reason);
    hostSocketDropped = true;
    setHostBanner('⚠️ Connection lost - reconnecting... (your party is being held open)');
  }
});

socket.on('connect', () => {
  if (!hostSocketDropped || !localStream) return;

  console.log('Reconnected while hosting - resuming room', currentRoomCode);
  socket.emit('resume-host', { roomId: currentRoomCode, hostToken: currentHostToken }, async (response) => {
    if (!response || !response.success) {
      endHostSessionAfterFailedResume('Lost connection for too long. Your party has ended.');
      return;
    }

    hostSocketDropped = false;
    setHostBanner(null);
    updateParticipantCount(response.participantCount);

    // Re-establish streams: listener ids are unchanged, but old peer connections
    // may be dead after a long outage, so rebuild any that aren't connected.
    for (const listenerId of response.listeners) {
      const existing = peerConnections.get(listenerId);
      if (existing && existing.connectionState === 'connected') continue;
      await createPeerConnection(listenerId);
    }

    // Drop connections for listeners that left during the outage
    for (const listenerId of [...peerConnections.keys()]) {
      if (!response.listeners.includes(listenerId)) {
        closePeerConnection(listenerId);
      }
    }
  });
});

async function startAudioCapture() {
  try {
    // Request screen/tab sharing with audio
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: true, // Required by getDisplayMedia API, but we stop the track
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: 48000,
        sampleSize: 16,
        channelCount: 2
      }
    });

    // Check if audio track exists
    const audioTracks = localStream.getAudioTracks();
    if (audioTracks.length === 0) {
      throw new Error('No audio track found. Please make sure to check "Share audio" when selecting the tab.');
    }

    console.log('Audio capture started:', audioTracks[0].label);

    // Stop video tracks - audio only mode
    localStream.getVideoTracks().forEach(track => track.stop());

    // Apply gain control to audio
    processedStream = applyGainControl(localStream);

    // Update UI
    document.getElementById('host-setup').classList.add('hidden');
    document.getElementById('host-streaming').classList.remove('hidden');

    // Initialize song detection
    if (typeof initializeSongDetection === 'function') {
      initializeSongDetection(localStream);
    }

    // Handle stream end (user stops sharing)
    localStream.getAudioTracks()[0].addEventListener('ended', async () => {
      console.log('Audio track ended');
      await endParty();
      stopStreaming();
      alert('Screen sharing stopped. The party has ended.');
      location.reload();
    });

  } catch (error) {
    throw error;
  }
}

function stopStreaming() {
  // Stop song detection
  if (typeof stopSongDetection === 'function') {
    stopSongDetection();
  }

  // Stop processed stream
  if (processedStream) {
    processedStream.getTracks().forEach(track => track.stop());
    processedStream = null;
  }

  // Close audio context
  if (hostAudioContext) {
    hostAudioContext.close();
    hostAudioContext = null;
    hostGainNode = null;
  }

  // Stop local stream
  if (localStream) {
    localStream.getTracks().forEach(track => track.stop());
    localStream = null;
  }

  // Close all peer connections
  peerRecoveryTimers.forEach(timer => clearTimeout(timer));
  peerRecoveryTimers.clear();
  peerConnections.forEach(pc => pc.close());
  peerConnections.clear();
}

function applyGainControl(stream) {
  // 48 kHz matches Opus, avoiding an extra resample when the device runs at 44.1 kHz
  hostAudioContext = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' });
  const source = hostAudioContext.createMediaStreamSource(stream);
  
  hostGainNode = hostAudioContext.createGain();
  hostGainNode.gain.value = 3.0; // Fixed 3x gain boost
  
  const destination = hostAudioContext.createMediaStreamDestination();
  source.connect(hostGainNode);
  hostGainNode.connect(destination);
  
  console.log('Applied gain control: 3.0x boost');
  return destination.stream;
}

// Handle new listener joining
socket.on('listener-joined', async (data) => {
  console.log('Listener joined:', data.listenerId);
  updateParticipantCount(data.participantCount);
  
  if (processedStream || localStream) {
    await createPeerConnection(data.listenerId);
  }
});

// Handle listener leaving
socket.on('listener-left', (data) => {
  console.log('Listener left:', data.listenerId);
  updateParticipantCount(data.participantCount);
  
  closePeerConnection(data.listenerId);
});

// A listener's stream died or never arrived and it asked for a fresh offer
socket.on('offer-requested', async (data) => {
  if (!(processedStream || localStream) || !data || !data.listenerId) return;
  console.log('Listener requested a new offer:', data.listenerId);
  await createPeerConnection(data.listenerId);
});

function closePeerConnection(listenerId) {
  const timer = peerRecoveryTimers.get(listenerId);
  if (timer) {
    clearTimeout(timer);
    peerRecoveryTimers.delete(listenerId);
  }
  const pc = peerConnections.get(listenerId);
  if (pc) {
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.onicecandidate = null;
    pc.close();
    peerConnections.delete(listenerId);
  }
}

// Rebuilds a listener's peer connection with a fresh offer (the listener replaces its side when it sees it)
function recoverPeerConnection(listenerId, pc) {
  if (peerConnections.get(listenerId) !== pc) return; // already replaced
  if (!socket.connected) return; // the resume-host flow rebuilds everything once we're back
  console.log(`[${listenerId}] Rebuilding peer connection (state: ${pc.connectionState})`);
  createPeerConnection(listenerId);
}

// Handle session ended by admin or automatic expiration
socket.on('host-disconnected', (data) => {
  if (currentMode !== 'host') return; // listeners handle this in app.js
  console.log('Session ended:', data);
  
  // Stop streaming
  stopStreaming();
  
  // Show error message
  alert(data && data.reason ? data.reason : 'Your session was ended by an administrator.');
  
  // Return to home
  window.location.href = '/';
});

async function createPeerConnection(listenerId) {
  // Replace any previous connection to this listener
  closePeerConnection(listenerId);

  const config = await getIceConfig();
  if (!(processedStream || localStream)) return; // streaming stopped while the config loaded
  closePeerConnection(listenerId); // a second call may have raced past the await

  const pc = new RTCPeerConnection(config);
  pc.pendingCandidates = []; // listener candidates that arrive before its answer
  peerConnections.set(listenerId, pc);

  pc.oniceconnectionstatechange = () => {
    console.log(`[${listenerId}] ICE connection state:`, pc.iceConnectionState);
  };

  pc.onconnectionstatechange = () => {
    if (peerConnections.get(listenerId) !== pc) return;
    console.log(`[${listenerId}] Connection state:`, pc.connectionState);

    const pending = peerRecoveryTimers.get(listenerId);
    switch (pc.connectionState) {
      case 'connected':
        if (pending) {
          clearTimeout(pending);
          peerRecoveryTimers.delete(listenerId);
        }
        break;
      case 'disconnected':
        // Often a brief network blip that ICE recovers from: give it a moment first
        if (!pending) {
          peerRecoveryTimers.set(listenerId, setTimeout(() => {
            peerRecoveryTimers.delete(listenerId);
            if (pc.connectionState !== 'connected') recoverPeerConnection(listenerId, pc);
          }, PEER_DISCONNECT_GRACE_MS));
        }
        break;
      case 'failed':
        if (pending) {
          clearTimeout(pending);
          peerRecoveryTimers.delete(listenerId);
        }
        recoverPeerConnection(listenerId, pc);
        break;
    }
  };

  // Add audio stream to peer connection (use processed stream if available)
  const streamToSend = processedStream || localStream;
  const audioTracks = streamToSend.getAudioTracks();
  console.log(`Adding ${audioTracks.length} audio tracks to peer connection for:`, listenerId);
  audioTracks.forEach(track => {
    const sender = pc.addTrack(track, localStream);
    console.log('Added audio track:', track.label, 'enabled:', track.enabled, 'readyState:', track.readyState);
    
    // Set encoding parameters for higher quality
    const params = sender.getParameters();
    if (!params.encodings) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = 192000; // matches maxaveragebitrate in tuneOpusSdp (transparent stereo Opus)
    params.encodings[0].priority = 'high';
    params.encodings[0].networkPriority = 'high';
    sender.setParameters(params).catch(err => console.log('Failed to set encoding params:', err));
  });

  // Handle ICE candidates
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      console.log(`Sending ICE candidate to ${listenerId}:`, {
        type: event.candidate.type,
        protocol: event.candidate.protocol,
        address: event.candidate.address,
        port: event.candidate.port,
        priority: event.candidate.priority
      });
      socket.emit('ice-candidate', {
        target: listenerId,
        candidate: event.candidate
      });
    } else {
      console.log('ICE gathering complete for:', listenerId);
    }
  };

  // Prefer Opus codec with high quality settings
  const transceivers = pc.getTransceivers();
  transceivers.forEach(transceiver => {
    if (transceiver.sender && transceiver.sender.track && transceiver.sender.track.kind === 'audio') {
      const capabilities = RTCRtpSender.getCapabilities('audio');
      if (capabilities && capabilities.codecs) {
        // Prefer Opus with maximum quality
        const opusCodec = capabilities.codecs.find(codec => 
          codec.mimeType === 'audio/opus' && codec.sdpFmtpLine && codec.sdpFmtpLine.includes('stereo=1')
        ) || capabilities.codecs.find(codec => codec.mimeType === 'audio/opus');
        
        if (opusCodec) {
          transceiver.setCodecPreferences([opusCodec]);
          console.log('Set Opus codec preference with stereo');
        }
      }
    }
  });

  // Create and send offer
  try {
    const offer = await pc.createOffer({
      offerToReceiveAudio: false,
      offerToReceiveVideo: false
    });
    const tunedOffer = tuneDescription(offer);
    await pc.setLocalDescription(tunedOffer);
    console.log('Local description set for:', listenerId);
    
    socket.emit('offer', {
      target: listenerId,
      offer: tunedOffer
    });
    
    console.log('Offer sent to:', listenerId);
  } catch (error) {
    console.error('Error creating offer:', error);
  }
}

// Handle answer from listener
socket.on('answer', async (data) => {
  console.log('Received answer from:', data.sender);
  const pc = peerConnections.get(data.sender);
  if (pc) {
    try {
      console.log('Setting remote description for:', data.sender);
      await pc.setRemoteDescription(new RTCSessionDescription(tuneDescription(data.answer)));
      console.log('Answer accepted from:', data.sender);

      const queued = pc.pendingCandidates || [];
      pc.pendingCandidates = [];
      for (const candidate of queued) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(err =>
          console.error('Error adding queued ICE candidate:', err));
      }
    } catch (error) {
      console.error('Error setting remote description:', error);
    }
  }
});

// Handle ICE candidates from listener
socket.on('ice-candidate', async (data) => {
  console.log('Received ICE candidate from:', data.sender);
  const pc = peerConnections.get(data.sender);
  if (pc) {
    if (!pc.remoteDescription) {
      pc.pendingCandidates.push(data.candidate);
      return;
    }
    try {
      await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (error) {
      console.error('Error adding ICE candidate:', error);
    }
  }
});

function updateParticipantCount(count) {
  document.getElementById('host-participant-count').textContent = count;
}

// Discord sharing functionality
let discordSharingEnabled = false;
const shareDiscordBtn = document.getElementById('share-discord-btn');

if (shareDiscordBtn) {
  shareDiscordBtn.addEventListener('click', () => {
    if (discordSharingEnabled) {
      // Already enabled, don't allow toggling off
      return;
    }
    
    discordSharingEnabled = true;
    
    // Get room code from the displayed text
    const roomCode = document.getElementById('host-room-code').textContent;
    
    console.log('Discord button clicked, enabled:', discordSharingEnabled, 'room:', roomCode);
    
    shareDiscordBtn.textContent = '✅ Sharing on Discord';
    shareDiscordBtn.classList.add('active');
    shareDiscordBtn.disabled = true;
    shareDiscordBtn.style.cursor = 'not-allowed';
    socket.emit('enable-discord-sharing', { roomId: roomCode });
    console.log('Emitted enable-discord-sharing for room:', roomCode);
  });
} else {
  console.error('Share Discord button not found!');
}
