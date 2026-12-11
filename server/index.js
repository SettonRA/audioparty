require('dotenv').config({ quiet: true });
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const dgram = require('dgram');
const RoomManager = require('./rooms');
const ACRCloudService = require('./acrcloud-service');
const discordService = require('./discord-service');

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  // Tolerate brief network stalls / backgrounded tabs before declaring a socket dead
  pingInterval: 25000,
  pingTimeout: 60000
});

// How long a room survives after its host's socket drops, waiting for the host to reconnect
const HOST_GRACE_MS = (parseInt(process.env.HOST_GRACE_SECONDS, 10) || 60) * 1000;

const PORT = process.env.PORT || 3000;
const roomManager = new RoomManager();
const acrCloudService = new ACRCloudService();

// Maximum time a session may stay active before being auto-terminated
const SESSION_MAX_HOURS = parseFloat(process.env.SESSION_MAX_HOURS) || 6;
const MAX_SESSION_DURATION_MS = SESSION_MAX_HOURS * 60 * 60 * 1000;
const SESSION_EXPIRY_CHECK_INTERVAL_MS = 5 * 60 * 1000; // check every 5 minutes

// Ends a room/session, notifying participants and cleaning up Discord + room state
function terminateRoom(roomId, reason) {
  const room = roomManager.getRoom(roomId);
  if (!room) return false;

  io.to(roomId).emit('host-disconnected', { reason });

  if (room.discordSharingEnabled) {
    discordService.partyEnded(room.id);
  }

  roomManager.deleteRoom(roomId);
  console.log(`Room ${roomId} ended: ${reason}`);
  return true;
}

// Periodically sweep for sessions that have exceeded the max duration
setInterval(() => {
  const now = Date.now();
  for (const room of roomManager.getAllRooms()) {
    if (now - room.createdAt >= MAX_SESSION_DURATION_MS) {
      terminateRoom(room.id, `Session reached the ${SESSION_MAX_HOURS}-hour time limit and was automatically ended`);
    }
  }
}, SESSION_EXPIRY_CHECK_INTERVAL_MS);

// Initialize Discord bot
discordService.initialize().catch(err => {
  console.error('Discord initialization error:', err);
});

// Middleware
app.use(express.json({ limit: '10mb' }));

// Disable caching for JavaScript files to ensure clients get latest code
app.use((req, res, next) => {
  if (req.path.endsWith('.js')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Serve static files from client directory
app.use(express.static(path.join(__dirname, '../client')));

// Basic auth middleware for admin panel
const basicAuth = (req, res, next) => {
  const adminUsername = process.env.ADMIN_USERNAME;
  const adminPassword = process.env.ADMIN_PASSWORD;

  // If credentials are not configured, allow access without auth
  if (!adminUsername || !adminPassword) {
    return next();
  }

  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="AudioParty Admin"');
    return res.status(401).send('Authentication required');
  }

  const base64Credentials = authHeader.split(' ')[1];
  const credentials = Buffer.from(base64Credentials, 'base64').toString('utf-8');
  const [username, password] = credentials.split(':');

  if (username === adminUsername && password === adminPassword) {
    return next();
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="AudioParty Admin"');
  return res.status(401).send('Invalid credentials');
};

// Admin panel route
app.get('/admin', basicAuth, (req, res) => {
  res.sendFile(path.join(__dirname, '../client/admin.html'));
});

// Admin API: Get all active sessions
app.get('/api/admin/sessions', basicAuth, (req, res) => {
  const rooms = roomManager.getAllRooms();
  const sessions = rooms.map(room => ({
    roomId: room.id,
    hostId: room.hostId,
    participantCount: room.participants.length,
    currentSong: room.currentSong,
    createdAt: room.createdAt,
    discordSharing: room.discordSharingEnabled
  }));
  res.json({ sessions });
});

// Admin API: End a session
app.post('/api/admin/end-session', basicAuth, (req, res) => {
  const { roomId } = req.body;
  
  if (!roomId) {
    return res.status(400).json({ success: false, error: 'Room ID required' });
  }

  const ended = terminateRoom(roomId, 'Session ended by admin');

  if (!ended) {
    return res.status(404).json({ success: false, error: 'Room not found' });
  }

  res.json({ success: true, message: 'Session ended successfully' });
});

// ---- Desktop app download -------------------------------------------------------------
// Either serve a file straight from this server (DESKTOP_DOWNLOAD_FILE, default downloads/AudioParty.exe)
// or point at an external location (DESKTOP_DOWNLOAD_URL, e.g. a GitHub release). The URL wins if both are set.
const DESKTOP_DOWNLOAD_FILE = path.resolve(__dirname, '..', process.env.DESKTOP_DOWNLOAD_FILE || 'downloads/AudioParty.exe');
const DESKTOP_DOWNLOAD_URL = (() => {
  const raw = (process.env.DESKTOP_DOWNLOAD_URL || '').trim();
  if (!raw) return '';
  try {
    const { protocol } = new URL(raw);
    if (protocol === 'http:' || protocol === 'https:') return raw;
  } catch (e) { /* fall through */ }
  console.warn('DESKTOP_DOWNLOAD_URL ignored: it must be an http(s) URL');
  return '';
})();

function getDesktopDownload() {
  if (DESKTOP_DOWNLOAD_URL) {
    const name = decodeURIComponent(path.basename(new URL(DESKTOP_DOWNLOAD_URL).pathname)) || 'AudioParty';
    return { available: true, external: true, url: '/download/desktop', filename: name };
  }

  try {
    const stats = fs.statSync(DESKTOP_DOWNLOAD_FILE);
    if (stats.isFile()) {
      return {
        available: true,
        external: false,
        url: '/download/desktop',
        filename: path.basename(DESKTOP_DOWNLOAD_FILE),
        size: stats.size,
        updated: stats.mtime.toISOString()
      };
    }
  } catch (e) { /* file not there: no download offered */ }

  return { available: false };
}

// Tells the web UI whether to show the download button
app.get('/api/desktop-download', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json(getDesktopDownload());
});

app.get('/download/desktop', (req, res) => {
  const info = getDesktopDownload();
  if (!info.available) {
    return res.status(404).send('The desktop app download is not available');
  }

  console.log(`Desktop app download requested (${info.external ? 'redirect' : info.filename})`);
  if (info.external) return res.redirect(DESKTOP_DOWNLOAD_URL);
  res.download(DESKTOP_DOWNLOAD_FILE, info.filename);
});

// ---- TURN / ICE configuration ----------------------------------------------------------
// TURN_SECRET (coturn "use-auth-secret") makes the server hand out short-lived credentials
// (TURN REST API scheme: username "<expiry>:audioparty", password HMAC-SHA1(secret, username)).
// TURN_USERNAME/TURN_CREDENTIAL static credentials remain as a fallback for older setups.
const TURN_CREDENTIAL_TTL_SECONDS = (parseInt(process.env.TURN_CREDENTIAL_TTL_HOURS, 10) || 24) * 3600;

function getTurnCredentials() {
  if (process.env.TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS}:audioparty`;
    const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
    return { username, credential };
  }
  if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    return { username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL };
  }
  return null;
}

// API endpoint to get ICE server configuration
app.get('/api/ice-servers', (req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const creds = process.env.TURN_SERVER_URL && getTurnCredentials();

  if (creds) {
    const turnUrl = process.env.TURN_SERVER_URL.split('?')[0];
    // UDP first (best for audio), then TCP for networks that block UDP
    iceServers.push({ urls: turnUrl, ...creds });
    iceServers.push({ urls: `${turnUrl}?transport=tcp`, ...creds });
    // Optional TLS relay (e.g. turns:turn.example.com:443) for locked-down networks
    if (process.env.TURNS_SERVER_URL) {
      iceServers.push({ urls: process.env.TURNS_SERVER_URL, ...creds });
    }
  }

  res.set('Cache-Control', 'no-store');
  res.json({ iceServers });
});

// Sends a STUN Binding Request over UDP: a real answer proves the TURN service itself is up,
// not just that something is listening on the port.
function stunBindingCheck(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const transactionId = crypto.randomBytes(12);
    const request = Buffer.alloc(20);
    request.writeUInt16BE(0x0001, 0);      // Binding Request
    request.writeUInt16BE(0, 2);           // no attributes
    request.writeUInt32BE(0x2112A442, 4);  // magic cookie
    transactionId.copy(request, 8);

    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);

    sock.on('message', (msg) => {
      if (msg.length >= 20 && msg.readUInt16BE(0) === 0x0101 && msg.subarray(8, 20).equals(transactionId)) {
        finish({ ok: true });
      }
    });
    sock.on('error', (err) => finish({ ok: false, error: err.message }));
    sock.send(request, port, host, (err) => { if (err) finish({ ok: false, error: err.message }); });
  });
}

// API endpoint to check TURN server status
app.get('/api/turn-status', async (req, res) => {
  if (!process.env.TURN_SERVER_URL) {
    return res.json({ available: false, message: 'TURN server not configured' });
  }

  const match = process.env.TURN_SERVER_URL.match(/^turns?:([^:?]+):(\d+)/);
  if (!match) {
    return res.json({ available: false, message: 'Invalid TURN URL format' });
  }

  const [, host, port] = match;
  const result = await stunBindingCheck(host, parseInt(port, 10));
  res.json(result.ok
    ? { available: true, message: 'TURN server is responding', server: `${host}:${port}` }
    : { available: false, message: `TURN server not responding (${result.error})`, server: `${host}:${port}` });
});

// Catch-all route to serve index.html for room codes (enables URL-based room joining)
// Only match paths that look like room codes (6 alphanumeric characters)
app.get(/^\/[A-Z0-9]{6}$/, (req, res) => {
  res.sendFile(path.join(__dirname, '../client/index.html'));
});

// Root path
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../client/index.html'));
});

// Song recognition endpoint
app.post('/api/identify-song', async (req, res) => {
  try {
    console.log('Song identification request received');
    
    if (!acrCloudService.isConfigured()) {
      console.log('ACRCloud not configured');
      return res.status(503).json({
        success: false,
        error: 'Song recognition not configured'
      });
    }

    const { audioData } = req.body;
    
    if (!audioData) {
      console.log('No audio data in request');
      return res.status(400).json({
        success: false,
        error: 'No audio data provided'
      });
    }

    console.log(`Received audio data, size: ${audioData.length} bytes (base64)`);

    // Convert base64 audio data to buffer
    const audioBuffer = Buffer.from(audioData, 'base64');
    console.log(`Audio buffer size: ${audioBuffer.length} bytes`);
    
    // Identify the song
    console.log('Sending to ACRCloud...');
    const result = await acrCloudService.identify(audioBuffer);
    console.log('ACRCloud result:', JSON.stringify(result, null, 2));
    
    res.json(result);
  } catch (error) {
    console.error('Song identification error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Removes a listener from its room and tells the host and the rest of the room
function removeListener(socket, room) {
  roomManager.removeParticipant(room.id, socket.id);
  socket.leave(room.id);
  io.to(room.hostId).emit('listener-left', {
    listenerId: socket.id,
    participantCount: room.participants.length
  });
  io.to(room.id).emit('participant-count-updated', {
    participantCount: room.participants.length
  });
  console.log(`User ${socket.id} left room ${room.id}`);
}

// Minimum gap between a listener's stream re-offer requests
const OFFER_REQUEST_MIN_INTERVAL_MS = 3000;

// Socket.io connection handling
io.on('connection', (socket) => {
  console.log(`User connected: ${socket.id}`);

  // Create a new room
  socket.on('create-room', (callback) => {
    const respond = typeof callback === 'function' ? callback : () => {};

    // A socket hosts one party at a time: end any party it was still hosting
    const previous = roomManager.getRoomByParticipant(socket.id);
    if (previous && previous.hostId === socket.id) {
      socket.leave(previous.id);
      terminateRoom(previous.id, 'The host started a new party');
    } else if (previous) {
      removeListener(socket, previous);
    }

    const room = roomManager.createRoom(socket.id);
    socket.join(room.id);
    console.log(`Room created: ${room.id} by ${socket.id}`);
    respond({ success: true, roomId: room.id, hostToken: room.hostToken });
  });

  // Host ended the party on purpose: tear it down now instead of waiting out the reconnect grace period
  socket.on('end-room', (callback) => {
    const respond = typeof callback === 'function' ? callback : () => {};
    const room = roomManager.getRoomByParticipant(socket.id);

    if (!room || room.hostId !== socket.id) {
      respond({ success: false, error: 'Not hosting a party' });
      return;
    }

    // Leave first so the host doesn't get its own "party ended" notice
    socket.leave(room.id);
    terminateRoom(room.id, 'The host ended the party');
    respond({ success: true });
  });

  // Listener left on purpose (lets a client leave without dropping its socket)
  socket.on('leave-room', (callback) => {
    const respond = typeof callback === 'function' ? callback : () => {};
    const room = roomManager.getRoomByParticipant(socket.id);
    if (room && room.hostId !== socket.id) {
      removeListener(socket, room);
    }
    respond({ success: true });
  });

  // Listener's stream died or never arrived: ask the host to send a fresh offer
  socket.on('request-offer', () => {
    const room = roomManager.getRoomByParticipant(socket.id);
    if (!room || room.hostId === socket.id) return;
    if (room.hostGraceTimer) return; // host is offline; it rebuilds every stream when it resumes

    const now = Date.now();
    if (socket.data.lastOfferRequest && now - socket.data.lastOfferRequest < OFFER_REQUEST_MIN_INTERVAL_MS) return;
    socket.data.lastOfferRequest = now;

    console.log(`Listener ${socket.id} requested a new offer in room ${room.id}`);
    io.to(room.hostId).emit('offer-requested', { listenerId: socket.id });
  });

  // Host reconnected after a socket drop: reclaim the room under the new socket id
  socket.on('resume-host', (data, callback) => {
    const respond = typeof callback === 'function' ? callback : () => {};
    const room = data && roomManager.getRoom(data.roomId);

    if (!room || room.hostToken !== data.hostToken) {
      console.log(`resume-host rejected for ${socket.id} (room ${data && data.roomId} not found or bad token)`);
      respond({ success: false, error: 'Room no longer exists' });
      return;
    }

    if (room.hostGraceTimer) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }

    const oldHostId = room.hostId;
    room.hostId = socket.id;
    room.participants = room.participants.map(id => (id === oldHostId ? socket.id : id));
    socket.join(room.id);

    console.log(`Host resumed room ${room.id}: ${oldHostId} -> ${socket.id}`);
    io.to(room.id).emit('host-resumed', { hostId: socket.id });
    respond({
      success: true,
      roomId: room.id,
      listeners: room.participants.filter(id => id !== socket.id),
      participantCount: room.participants.length
    });
  });

  // Join an existing room
  socket.on('join-room', (roomId) => {
    console.log(`join-room request from ${socket.id} for room ${roomId}`);
    const room = roomManager.getRoom(roomId);
    
    if (!room) {
      console.log(`Room ${roomId} not found`);
      socket.emit('join-room-response', { success: false, error: 'Room not found' });
      return;
    }

    if (room.participants.length >= 10) {
      console.log(`Room ${roomId} is full`);
      socket.emit('join-room-response', { success: false, error: 'Room is full (max 10 participants)' });
      return;
    }

    if (room.participants.includes(socket.id)) {
      console.log(`User ${socket.id} already in room ${roomId}`);
      socket.emit('join-room-response', { success: false, error: 'Already in this room' });
      return;
    }

    roomManager.addParticipant(roomId, socket.id);
    socket.join(roomId);
    
    // Notify host that a listener joined
    io.to(room.hostId).emit('listener-joined', {
      listenerId: socket.id,
      participantCount: room.participants.length
    });

    // Notify all listeners in the room about the updated count
    io.to(roomId).emit('participant-count-updated', {
      participantCount: room.participants.length
    });

    const responseData = { 
      success: true,
      roomId: roomId,
      hostId: room.hostId,
      participantCount: room.participants.length 
    };
    console.log(`User ${socket.id} joined room ${roomId}, sending response:`, JSON.stringify(responseData));
    socket.emit('join-room-response', responseData);
  });

  // WebRTC Signaling: Forward offer from host to listener
  socket.on('offer', (data) => {
    console.log(`Offer from ${socket.id} to ${data.target}`);
    io.to(data.target).emit('offer', {
      offer: data.offer,
      sender: socket.id
    });
  });

  // WebRTC Signaling: Forward answer from listener to host
  socket.on('answer', (data) => {
    console.log(`Answer from ${socket.id} to ${data.target}`);
    io.to(data.target).emit('answer', {
      answer: data.answer,
      sender: socket.id
    });
  });

  // WebRTC Signaling: Forward ICE candidates
  socket.on('ice-candidate', (data) => {
    console.log(`ICE candidate from ${socket.id} to ${data.target}, candidate type: ${data.candidate?.type || 'unknown'}`);
    const forwardData = {
      candidate: data.candidate,
      sender: socket.id
    };
    console.log('Forwarding ICE candidate with sender:', forwardData.sender);
    io.to(data.target).emit('ice-candidate', forwardData);
  });

  // Enable Discord sharing
  socket.on('enable-discord-sharing', (data) => {
    const { roomId } = data;
    const room = roomManager.getRoom(roomId);
    if (room && room.hostId === socket.id) {
      room.discordSharingEnabled = true;
      console.log(`Discord sharing enabled for room ${roomId}`);
    }
  });

  // Song detection: Broadcast detected song to room
  socket.on('song-detected', (data) => {
    const { roomId, song } = data;
    console.log(`Song detected in room ${roomId}:`, song.title, '-', song.artist);
    
    // Update room's current song
    roomManager.updateCurrentSong(roomId, song);
    
    // Broadcast to all participants in the room (including host)
    io.to(roomId).emit('song-update', {
      song: song,
      timestamp: new Date().toISOString()
    });
    
    // Update Discord if enabled for this room
    const room = roomManager.getRoom(roomId);
    if (room && room.discordSharingEnabled) {
      discordService.updateNowPlaying(roomId, song, room.participants.length);
    }
  });

  // Handle disconnection
  socket.on('disconnect', (reason) => {
    console.log(`User disconnected: ${socket.id} (reason: ${reason})`);
    const room = roomManager.getRoomByParticipant(socket.id);

    if (room) {
      if (room.hostId === socket.id) {
        // Host's socket dropped - hold the room open briefly so the host can reconnect
        const roomId = room.id;
        io.to(roomId).emit('host-reconnecting', { graceSeconds: HOST_GRACE_MS / 1000 });
        console.log(`Host of room ${roomId} dropped (${reason}); holding room for ${HOST_GRACE_MS / 1000}s`);

        if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = setTimeout(() => {
          room.hostGraceTimer = null;
          console.log(`Room ${roomId} grace period expired - host did not return`);
          terminateRoom(roomId, 'Host disconnected');
        }, HOST_GRACE_MS);
      } else {
        removeListener(socket, room);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`AudioParty server running on http://localhost:${PORT}`);
});
