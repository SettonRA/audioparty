// Main application state and UI controller
const socket = io();

const screens = {
  landing: document.getElementById('landing-screen'),
  host: document.getElementById('host-screen'),
  listener: document.getElementById('listener-screen')
};

let currentMode = null; // 'host' or 'listener'
let pendingRoomCode = null;
let currentRoomCode = null;
let listenerRoomCode = null; // room the listener is in, kept so it can rejoin after a socket drop
let listenerRejoining = false; // true from a listener's socket drop until the rejoin succeeds
let currentHostToken = null; // secret that lets the host reclaim the room after a reconnect
let currentShareLink = null;

// Check for room code in URL path on load
window.addEventListener('DOMContentLoaded', () => {
  const pathParts = window.location.pathname.split('/').filter(p => p);
  console.log('URL path parts:', pathParts);
  
  if (pathParts.length > 0) {
    const roomCode = pathParts[0].toUpperCase();
    console.log('Checking room code:', roomCode);
    
    // Validate it's a 6-character alphanumeric code
    if (/^[A-Z0-9]{6}$/.test(roomCode)) {
      console.log('Valid room code detected via URL, auto-filling join form');
      
      // Auto-fill the room code and show the join form
      document.getElementById('room-code-input').value = roomCode;
      document.getElementById('join-form').classList.remove('hidden');
      document.getElementById('host-btn').disabled = true;
      document.getElementById('join-btn').disabled = true;
      
      // Clean up the URL to remove the room code
      window.history.replaceState({}, '', '/');
    }
  }
});

// Handle socket connection
socket.on('connect', () => {
  console.log('Connected to server');
  // If we have a pending room code from URL, we'll wait for user to click button
  // Manual code entry will call joinRoom directly
});

// Landing screen controls
document.getElementById('host-btn').addEventListener('click', () => {
  currentMode = 'host';
  showScreen('host');
  setupHostUI();
  createRoom();
});

document.getElementById('join-btn').addEventListener('click', () => {
  document.getElementById('join-form').classList.remove('hidden');
  document.getElementById('host-btn').disabled = true;
  document.getElementById('join-btn').disabled = true;
});

document.getElementById('join-cancel-btn').addEventListener('click', () => {
  document.getElementById('join-form').classList.add('hidden');
  document.getElementById('room-code-input').value = '';
  document.getElementById('host-btn').disabled = false;
  document.getElementById('join-btn').disabled = false;
});

document.getElementById('join-submit-btn').addEventListener('click', () => {
  const roomCode = document.getElementById('room-code-input').value.trim().toUpperCase();
  if (roomCode.length === 6) {
    currentMode = 'listener';
    showScreen('listener');
    joinRoom(roomCode);
  } else {
    alert('Please enter a valid 6-character room code');
  }
});

// Allow Enter key to submit room code
document.getElementById('room-code-input').addEventListener('keypress', (e) => {
  if (e.key === 'Enter') {
    document.getElementById('join-submit-btn').click();
  }
});

// Back to home button
document.getElementById('back-to-home-btn').addEventListener('click', () => {
  location.reload();
});

// Troubleshooting panel toggle
document.getElementById('troubleshooting-btn').addEventListener('click', () => {
  const panel = document.getElementById('troubleshooting-panel');
  panel.classList.toggle('hidden');
});

document.getElementById('close-troubleshooting-btn').addEventListener('click', () => {
  document.getElementById('troubleshooting-panel').classList.add('hidden');
});

// Utility functions
function showScreen(screenName) {
  Object.values(screens).forEach(screen => screen.classList.remove('active'));
  screens[screenName].classList.add('active');
}

function setupHostUI() {
  document.getElementById('host-setup-title').textContent = 'Start Your Party';
  document.getElementById('host-setup-instruction').textContent = 'Click below to share a browser tab with audio (Spotify, YouTube, etc.)';
  document.getElementById('start-streaming-btn').textContent = 'Share Audio Tab';
  document.getElementById('host-setup-hint').textContent = '💡 Make sure to check "Share audio" in the browser dialog';
}

function createRoom() {
  socket.emit('create-room', (response) => {
    if (response.success) {
      currentRoomCode = response.roomId;
      currentHostToken = response.hostToken;
      currentShareLink = `${window.location.origin}/${currentRoomCode}`;
      
      document.getElementById('host-room-code').textContent = currentRoomCode;
      
      console.log('Room created:', currentRoomCode);
    } else {
      alert('Failed to create room. Please try again.');
      showScreen('landing');
    }
  });
}

function joinRoom(roomCode) {
  console.log('Attempting to join room:', roomCode);
  socket.emit('join-room', roomCode);
}

// Listen for join-room response
socket.on('join-room-response', (response) => {
  console.log('join-room-response received');
  console.log('Response:', JSON.stringify(response, null, 2));
  
  if (response && response.success) {
    const roomCode = response.roomId;
    document.getElementById('listener-room-code').textContent = roomCode;
    document.getElementById('listener-participant-count').textContent = response.participantCount || '-';
    console.log('Joined room:', roomCode, 'Host ID:', response.hostId);
    listenerRoomCode = roomCode;

    if (listenerRejoining) {
      // Back after a socket drop: reset the UI to "connecting" until the new stream arrives
      listenerRejoining = false;
      document.getElementById('listener-error').classList.add('hidden');
      document.getElementById('listener-playing').classList.add('hidden');
      document.getElementById('listener-connecting').classList.remove('hidden');
    }

    if (!response.hostId) {
      console.error('ERROR: hostId is missing from response!');
      showError('Server error: missing host information');
      return;
    }
    
    // Listener logic will handle connection
    initListener(response.hostId);
  } else {
    listenerRejoining = false;
    const errorMsg = response.error || 'Failed to join room';
    console.error('Join room failed:', errorMsg);
    showError(errorMsg);
  }
});

// Listen for participant count updates
socket.on('participant-count-updated', (data) => {
  if (currentMode === 'listener') {
    console.log('Participant count updated:', data.participantCount);
    document.getElementById('listener-participant-count').textContent = data.participantCount;
  }
});

function showError(message) {
  document.getElementById('listener-connecting').classList.add('hidden');
  document.getElementById('listener-playing').classList.add('hidden');
  document.getElementById('listener-error').classList.remove('hidden');
  document.getElementById('error-message').textContent = message;
}

// Copy code button
document.getElementById('copy-code-btn').addEventListener('click', async () => {
  const copyBtn = document.getElementById('copy-code-btn');
  const originalText = copyBtn.textContent;
  
  try {
    await navigator.clipboard.writeText(currentRoomCode);
    copyBtn.textContent = '✓ Copied!';
    copyBtn.classList.add('copied');
    
    setTimeout(() => {
      copyBtn.textContent = originalText;
      copyBtn.classList.remove('copied');
    }, 2000);
  } catch (err) {
    console.error('Failed to copy code:', err);
  }
});

// Copy join link button
document.getElementById('copy-link-btn').addEventListener('click', async () => {
  const copyBtn = document.getElementById('copy-link-btn');
  const originalText = copyBtn.textContent;
  
  try {
    await navigator.clipboard.writeText(currentShareLink);
    copyBtn.textContent = '✓ Copied!';
    copyBtn.classList.add('copied');
    
    setTimeout(() => {
      copyBtn.textContent = originalText;
      copyBtn.classList.remove('copied');
    }, 2000);
  } catch (err) {
    console.error('Failed to copy link:', err);
  }
});

// Socket event handlers
socket.on('disconnect', (reason) => {
  console.log('Disconnected from server:', reason);
  // Host: host.js keeps the stream alive and reclaims the room on reconnect.
  if (currentMode === 'listener' && listenerRoomCode) {
    // Socket.IO reconnects on its own; we rejoin the room once it does (see 'connect' below)
    listenerRejoining = true;
    const status = document.getElementById('connection-status');
    status.textContent = '🟡 Reconnecting...';
    status.classList.remove('connected');
    // 'io server disconnect' means the server kicked us, and Socket.IO won't retry by itself
    if (reason === 'io server disconnect') {
      socket.connect();
    }
  } else if (currentMode === 'listener') {
    showError('Lost connection to server');
  }
});

// Handle reconnection
socket.on('connect', () => {
  console.log('Connected/Reconnected to server');
  // Listener whose socket dropped mid-party: rejoin the same room under the new socket id
  if (listenerRejoining && listenerRoomCode) {
    console.log('Rejoining room', listenerRoomCode);
    joinRoom(listenerRoomCode);
  }
  // If we have a pending room code from URL, join now
  if (pendingRoomCode) {
    joinRoom(pendingRoomCode);
    pendingRoomCode = null;
  }
});

socket.on('host-disconnected', (data) => {
  if (currentMode === 'listener') {
    listenerRoomCode = null; // party is over: don't rejoin on a later reconnect
    disconnectFromParty();
    showError(data && data.reason ? data.reason : 'Host ended the party');
  }
});

// Host's connection dropped; the server is holding the room open for a short grace period
socket.on('host-reconnecting', () => {
  if (currentMode === 'listener') {
    const status = document.getElementById('connection-status');
    status.textContent = '🟡 Host reconnecting...';
    status.classList.remove('connected');
  }
});

// Host is back (new socket id); point signaling at it and rebuild the stream if needed
socket.on('host-resumed', (data) => {
  if (currentMode === 'listener') {
    hostId = data.hostId;
    const status = document.getElementById('connection-status');
    if (peerConnection && peerConnection.connectionState === 'connected') {
      status.textContent = '🟢 Connected';
      status.classList.add('connected');
    }
  }
});
