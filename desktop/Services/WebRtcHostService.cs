using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Concentus;
using Concentus.Enums;
using SIPSorcery.Net;
using SIPSorceryMedia.Abstractions;

namespace AudioPartyDesktop.Services;

/// <summary>
/// Manages one RTCPeerConnection per listener and feeds them Opus-encoded audio
/// frames captured from <see cref="AudioCaptureService"/>. Signaling (offer/answer/
/// ICE) flows through <see cref="SignalingClient"/> using the same events the web
/// client and Node server already use.
/// </summary>
public class WebRtcHostService : IDisposable
{
    private readonly SignalingClient _signaling;
    private readonly IOpusEncoder _opusEncoder;
    private readonly byte[] _encodeBuffer = new byte[4000];
    private readonly AudioFormat _opusFormat;
    private readonly ConcurrentDictionary<string, Peer> _peers = new();
    private readonly ConcurrentDictionary<string, int> _failureCounts = new(); // consecutive auto-rebuilds per listener
    private readonly object _peersLock = new(); // serialises replacing a listener's connection

    private const int DisconnectGraceMs = 8000; // 'disconnected' often recovers by itself
    private const int MaxAutoRebuilds = 5;
    private readonly int _samplesPerChannelPerFrame;

    public WebRtcHostService(SignalingClient signaling, int sampleRate = 48000)
    {
        _signaling = signaling;
        // SIPSorcery's built-in AudioEncoder downmixes to mono, so encode stereo with
        // Concentus directly and advertise stereo in the SDP so browsers decode it as such.
        _opusEncoder = OpusCodecFactory.CreateEncoder(sampleRate, 2, OpusApplication.OPUS_APPLICATION_AUDIO);
        _opusEncoder.Bitrate = 128_000;
        _opusEncoder.Complexity = 8;
        _opusFormat = new AudioFormat(AudioCodecsEnum.OPUS, 111, 48000, 2, "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1");
        _samplesPerChannelPerFrame = sampleRate / 1000 * 20; // 20ms frames

        DebugLog.Write($"Opus format selected: FormatID={_opusFormat.FormatID}, ClockRate={_opusFormat.ClockRate}, " +
                       $"RtpClockRate={_opusFormat.RtpClockRate}, Channels={_opusFormat.ChannelCount}, " +
                       $"Params={_opusFormat.Parameters}, samplesPerChannelPerFrame={_samplesPerChannelPerFrame}");

        _signaling.AnswerReceived += OnAnswerReceived;
        _signaling.IceCandidateReceived += OnIceCandidateReceived;
    }

    private List<RTCIceServer> _iceServers = new() { new RTCIceServer { urls = "stun:stun.l.google.com:19302" } };

    /// <summary>Loads STUN/TURN servers from the AudioParty server before listeners connect.</summary>
    public async Task LoadIceServersAsync(string serverUrl) => _iceServers = await IceServerProvider.LoadAsync(serverUrl);

    private int _encodedFramesLogged;

    /// <summary>Called by AudioCaptureService.FrameCaptured for every 20ms PCM frame (capture thread).</summary>
    public void SendAudioFrame(short[] interleavedPcm)
    {
        // ConcurrentDictionary enumeration is safe while signaling threads add/remove peers.
        bool anyConnected = false;
        foreach (var peer in _peers.Values)
        {
            if (peer.Pc.connectionState == RTCPeerConnectionState.connected) { anyConnected = true; break; }
        }
        if (!anyConnected) return;

        int encodedLength = _opusEncoder.Encode(interleavedPcm, _samplesPerChannelPerFrame, _encodeBuffer, _encodeBuffer.Length);
        var encoded = new byte[encodedLength];
        Buffer.BlockCopy(_encodeBuffer, 0, encoded, 0, encodedLength);

        if (_encodedFramesLogged < 10)
        {
            DebugLog.Write($"EncodeAudio: input samples={interleavedPcm.Length}, encoded bytes={encoded.Length}, peers={_peers.Count}");
            _encodedFramesLogged++;
        }

        foreach (var peer in _peers.Values)
        {
            if (peer.Pc.connectionState != RTCPeerConnectionState.connected) continue;
            try
            {
                peer.Pc.SendAudio((uint)_samplesPerChannelPerFrame, encoded);
            }
            catch (Exception ex)
            {
                DebugLog.Write($"SendAudio failed (peer closing?): {ex.Message}");
            }
        }
    }

    /// <summary>Creates (or replaces) the peer connection to a listener and sends it an offer.</summary>
    public async Task CreatePeerConnectionForListenerAsync(string listenerId)
    {
        var pc = new RTCPeerConnection(new RTCConfiguration { iceServers = _iceServers });
        var peer = new Peer(pc);

        lock (_peersLock)
        {
            if (_peers.TryRemove(listenerId, out var old)) ClosePeer(old);
            _peers[listenerId] = peer;
        }

        var audioTrack = new MediaStreamTrack(_opusFormat, MediaStreamStatusEnum.SendOnly);
        pc.addTrack(audioTrack);

        pc.onicecandidate += candidate =>
        {
            if (candidate is not null && IsCurrent(listenerId, peer))
            {
                DebugLog.Write($"[{listenerId}] local ICE candidate: {candidate.candidate}");
                _ = SafeSendAsync(() => _signaling.SendIceCandidateAsync(listenerId, candidate.toJSON()), "ICE candidate");
            }
        };

        pc.oniceconnectionstatechange += state => DebugLog.Write($"[{listenerId}] ICE connection state: {state}");
        pc.onicegatheringstatechange += state => DebugLog.Write($"[{listenerId}] ICE gathering state: {state}");

        pc.onconnectionstatechange += state =>
        {
            DebugLog.Write($"[{listenerId}] connection state: {state}");
            if (!IsCurrent(listenerId, peer)) return; // an old connection being torn down

            switch (state)
            {
                case RTCPeerConnectionState.connected:
                    peer.CancelRecovery();
                    _failureCounts.TryRemove(listenerId, out _);
                    break;
                case RTCPeerConnectionState.disconnected:
                    // Often a brief network blip that ICE recovers from: give it a moment first
                    ScheduleRecovery(listenerId, peer, DisconnectGraceMs);
                    break;
                case RTCPeerConnectionState.failed:
                    ScheduleRecovery(listenerId, peer, 0);
                    break;
            }
        };

        var offer = pc.createOffer(new RTCOfferOptions());
        await pc.setLocalDescription(offer);
        DebugLog.Write($"[{listenerId}] offer SDP:{Environment.NewLine}{offer.sdp}");

        await _signaling.SendOfferAsync(listenerId, offer.toJSON());
    }

    /// <summary>Rebuilds a listener's connection; never throws (safe to fire and forget).</summary>
    public async Task RebuildPeerConnectionAsync(string listenerId)
    {
        try
        {
            await CreatePeerConnectionForListenerAsync(listenerId);
        }
        catch (Exception ex)
        {
            DebugLog.Write($"[{listenerId}] rebuilding peer connection failed: {ex.Message}");
        }
    }

    /// <summary>
    /// After the host's socket reconnected: rebuild streams that aren't connected and drop
    /// listeners that left while we were away.
    /// </summary>
    public void ReconcileListeners(IReadOnlyCollection<string> listenerIds)
    {
        foreach (var id in _peers.Keys.ToList())
        {
            if (!listenerIds.Contains(id)) RemovePeerConnection(id);
        }

        foreach (var id in listenerIds)
        {
            if (_peers.TryGetValue(id, out var peer) && peer.Pc.connectionState == RTCPeerConnectionState.connected) continue;
            _ = RebuildPeerConnectionAsync(id);
        }
    }

    private bool IsCurrent(string listenerId, Peer peer) =>
        _peers.TryGetValue(listenerId, out var current) && ReferenceEquals(current, peer);

    private void ScheduleRecovery(string listenerId, Peer peer, int delayMs)
    {
        var token = peer.StartRecovery(replaceExisting: delayMs == 0);
        if (token is null) return; // a recovery is already pending

        _ = Task.Run(async () =>
        {
            try { await Task.Delay(delayMs, token.Value); }
            catch (OperationCanceledException) { return; }

            if (!IsCurrent(listenerId, peer) || peer.Pc.connectionState == RTCPeerConnectionState.connected) return;
            if (!_signaling.IsConnected) return; // the resume flow rebuilds everything once we're back

            int failures = _failureCounts.AddOrUpdate(listenerId, 1, (_, n) => n + 1);
            if (failures > MaxAutoRebuilds)
            {
                // Stop looping on an unreachable listener; it can still ask for a new offer itself.
                DebugLog.Write($"[{listenerId}] not rebuilding again after {failures - 1} failed attempts");
                return;
            }

            DebugLog.Write($"[{listenerId}] rebuilding peer connection (state: {peer.Pc.connectionState}, attempt {failures})");
            await RebuildPeerConnectionAsync(listenerId);
        });
    }

    private static async Task SafeSendAsync(Func<Task> send, string what)
    {
        try { await send(); }
        catch (Exception ex) { DebugLog.Write($"Sending {what} failed: {ex.Message}"); }
    }

    private void OnAnswerReceived(string senderId, string answerJson)
    {
        if (!_peers.TryGetValue(senderId, out var peer)) return;

        if (!RTCSessionDescriptionInit.TryParse(answerJson, out var answerInit))
        {
            DebugLog.Write($"[{senderId}] could not parse answer: {answerJson}");
            return;
        }

        List<string> queued;
        lock (peer.Lock)
        {
            var result = peer.Pc.setRemoteDescription(answerInit);
            DebugLog.Write($"[{senderId}] answer applied: {result}{Environment.NewLine}{answerInit.sdp}");
            if (result != SetDescriptionResultEnum.OK) return;

            peer.RemoteDescriptionSet = true;
            queued = new List<string>(peer.PendingCandidates);
            peer.PendingCandidates.Clear();
        }

        foreach (var json in queued) AddCandidate(senderId, peer.Pc, json);
    }

    private void OnIceCandidateReceived(string senderId, string candidateJson)
    {
        if (!_peers.TryGetValue(senderId, out var peer)) return;

        lock (peer.Lock)
        {
            // Candidates can beat the answer here; apply them once the answer is set
            if (!peer.RemoteDescriptionSet)
            {
                peer.PendingCandidates.Add(candidateJson);
                return;
            }
        }
        AddCandidate(senderId, peer.Pc, candidateJson);
    }

    private static void AddCandidate(string senderId, RTCPeerConnection pc, string candidateJson)
    {
        if (RTCIceCandidateInit.TryParse(candidateJson, out var candidateInit))
        {
            DebugLog.Write($"[{senderId}] remote ICE candidate: {candidateInit.candidate}");
            pc.addIceCandidate(candidateInit);
        }
        else
        {
            DebugLog.Write($"[{senderId}] could not parse remote candidate: {candidateJson}");
        }
    }

    public void RemovePeerConnection(string listenerId)
    {
        _failureCounts.TryRemove(listenerId, out _);
        if (_peers.TryRemove(listenerId, out var peer)) ClosePeer(peer);
    }

    private static void ClosePeer(Peer peer)
    {
        peer.CancelRecovery();
        try { peer.Pc.close(); }
        catch (Exception ex) { DebugLog.Write($"Closing peer connection failed: {ex.Message}"); }
    }

    public void CloseAll()
    {
        foreach (var id in _peers.Keys.ToList()) RemovePeerConnection(id);
        _failureCounts.Clear();
    }

    /// <summary>One listener's connection plus the state that goes with it.</summary>
    private sealed class Peer(RTCPeerConnection pc)
    {
        public RTCPeerConnection Pc { get; } = pc;
        public object Lock { get; } = new();
        public List<string> PendingCandidates { get; } = new();
        public bool RemoteDescriptionSet { get; set; }
        private CancellationTokenSource? _recovery;

        /// <summary>Returns a token for a new recovery, or null if one is pending and not replaced.</summary>
        public CancellationToken? StartRecovery(bool replaceExisting)
        {
            lock (Lock)
            {
                if (_recovery is not null && !replaceExisting) return null;
                _recovery?.Cancel();
                _recovery = new CancellationTokenSource();
                return _recovery.Token;
            }
        }

        public void CancelRecovery()
        {
            lock (Lock)
            {
                _recovery?.Cancel();
                _recovery = null;
            }
        }
    }

    public void Dispose()
    {
        _signaling.AnswerReceived -= OnAnswerReceived;
        _signaling.IceCandidateReceived -= OnIceCandidateReceived;
        CloseAll();
    }
}
