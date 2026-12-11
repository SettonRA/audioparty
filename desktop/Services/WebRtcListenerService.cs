using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Concentus;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;
using SIPSorcery.Net;
using SIPSorceryMedia.Abstractions;

namespace AudioPartyDesktop.Services;

public enum ListenerConnectionState { Connecting, Connected, Reconnecting, Lost }

/// <summary>
/// Listener side of a party: answers the host's WebRTC offer, receives the Opus RTP stream,
/// decodes it with Concentus and plays it on the default output device through NAudio.
/// Counterpart of <see cref="WebRtcHostService"/> and of client/js/listener.js.
/// </summary>
public sealed class WebRtcListenerService : IDisposable
{
    private const int SampleRate = 48000;
    private const int Channels = 2;
    private const int MaxFrameSamples = 5760; // 120 ms, the largest Opus frame

    private readonly SignalingClient _signaling;
    private readonly object _lock = new();
    private readonly List<string> _pendingCandidates = new();

    private List<RTCIceServer> _iceServers = new() { new RTCIceServer { urls = "stun:stun.l.google.com:19302" } };
    private RTCPeerConnection? _pc;
    private string? _hostId;
    private bool _remoteDescriptionSet;

    private IOpusDecoder? _decoder;
    private readonly short[] _pcm = new short[MaxFrameSamples * Channels];
    private BufferedWaveProvider? _buffer;
    private VolumeSampleProvider? _volume;
    private WaveOut? _output;
    private float _volumeLevel = 1f;
    private ushort _lastSequence;
    private bool _haveSequence;
    private int _lastFrameSamples = 960;
    private long _packetsReceived;

    // Stream recovery: if the stream drops (or never arrives), ask the host for a fresh offer
    private static readonly TimeSpan InitialOfferWait = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan DisconnectGrace = TimeSpan.FromSeconds(6); // 'disconnected' often recovers by itself
    private static readonly TimeSpan OfferRetryInterval = TimeSpan.FromSeconds(10);
    private const int MaxOfferRequests = 6;
    private CancellationTokenSource? _recoveryCts;
    private volatile bool _hostOffline;

    // SIPSorcery doesn't run ICE consent checks, so a dead path can stay "connected" forever.
    // Track media liveness instead: RTP, or RTCP reports (which keep flowing while the host is paused).
    private static readonly TimeSpan MediaSilenceLimit = TimeSpan.FromSeconds(12);
    private long _lastMediaTicks;
    private Timer? _livenessTimer;

    public event Action<ListenerConnectionState>? ConnectionStateChanged;

    public WebRtcListenerService(SignalingClient signaling)
    {
        _signaling = signaling;
        _signaling.OfferReceived += OnOfferReceived;
        _signaling.IceCandidateReceived += OnIceCandidateReceived;
        _signaling.HostResumed += OnHostResumed;
        _signaling.HostReconnecting += OnHostReconnecting;
    }

    public async Task LoadIceServersAsync(string serverUrl) => _iceServers = await IceServerProvider.LoadAsync(serverUrl);

    /// <summary>Playback volume, 0.0 – 1.0.</summary>
    public float Volume
    {
        get => _volumeLevel;
        set
        {
            _volumeLevel = Math.Clamp(value, 0f, 1f);
            if (_volume != null) _volume.Volume = _volumeLevel;
        }
    }

    private void OnHostResumed(string newHostId)
    {
        _hostId = newHostId;
        _hostOffline = false;
    }

    private void OnHostReconnecting() => _hostOffline = true;

    /// <summary>Call after joining (or rejoining) a party: requests a stream if none arrives in time.</summary>
    public void BeginSession()
    {
        _hostOffline = false;
        StartRecovery(InitialOfferWait, restart: true);
    }

    private void MarkMediaActivity() => Interlocked.Exchange(ref _lastMediaTicks, Environment.TickCount64);

    private bool MediaIsStale => Environment.TickCount64 - Interlocked.Read(ref _lastMediaTicks) > MediaSilenceLimit.TotalMilliseconds;

    /// <summary>Connected per ICE/DTLS and actually receiving media or RTCP.</summary>
    private bool IsConnected
    {
        get
        {
            lock (_lock)
            {
                if (_pc?.connectionState != RTCPeerConnectionState.connected) return false;
            }
            return !MediaIsStale;
        }
    }

    private void CheckLiveness(object? _)
    {
        bool connectedPc;
        lock (_lock) connectedPc = _pc?.connectionState == RTCPeerConnectionState.connected;
        if (!connectedPc || !MediaIsStale) return;

        lock (_lock)
        {
            if (_recoveryCts is not null) return; // already recovering
        }
        DebugLog.Write("[listener] no media or RTCP from the host for a while; treating the stream as dropped");
        ConnectionStateChanged?.Invoke(ListenerConnectionState.Reconnecting);
        StartRecovery(TimeSpan.Zero, restart: true);
    }

    /// <summary>
    /// Starts the recovery loop: after <paramref name="firstDelay"/>, and then every
    /// <see cref="OfferRetryInterval"/>, ask the host for a fresh offer until the stream connects.
    /// </summary>
    private void StartRecovery(TimeSpan firstDelay, bool restart)
    {
        CancellationToken token;
        lock (_lock)
        {
            if (_recoveryCts is not null && !restart) return; // already running
            _recoveryCts?.Cancel();
            _recoveryCts = new CancellationTokenSource();
            token = _recoveryCts.Token;
        }

        _ = Task.Run(async () =>
        {
            try
            {
                var delay = firstDelay;
                int requests = 0;
                while (true)
                {
                    await Task.Delay(delay, token);
                    delay = OfferRetryInterval;
                    if (IsConnected) break;

                    // While our socket or the host's is down, the reconnect flows handle it: keep checking
                    if (!_signaling.IsConnected || _hostOffline) continue;

                    if (requests >= MaxOfferRequests)
                    {
                        DebugLog.Write("[listener] no stream after repeated offer requests; giving up");
                        ConnectionStateChanged?.Invoke(ListenerConnectionState.Lost);
                        break;
                    }

                    requests++;
                    DebugLog.Write($"[listener] stream not connected - requesting a new offer ({requests}/{MaxOfferRequests})");
                    ConnectionStateChanged?.Invoke(ListenerConnectionState.Reconnecting);
                    await _signaling.RequestOfferAsync();
                }
            }
            catch (OperationCanceledException) { /* recovery cancelled */ }
            catch (Exception ex) { DebugLog.Write($"[listener] recovery loop failed: {ex.Message}"); }
            finally
            {
                lock (_lock)
                {
                    if (_recoveryCts?.Token == token) _recoveryCts = null;
                }
            }
        });
    }

    private void CancelRecovery()
    {
        lock (_lock)
        {
            _recoveryCts?.Cancel();
            _recoveryCts = null;
        }
    }

    private async void OnOfferReceived(string senderId, string offerJson)
    {
        try
        {
            DebugLog.Write($"[listener] offer received from {senderId}");
            ConnectionStateChanged?.Invoke(ListenerConnectionState.Connecting);

            // A new offer always means a fresh negotiation (first join, or the host rebuilt its side).
            CloseConnection();
            _hostId = senderId;

            var pc = new RTCPeerConnection(new RTCConfiguration { iceServers = _iceServers });
            var format = new AudioFormat(AudioCodecsEnum.OPUS, 111, SampleRate, Channels, "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1");
            pc.addTrack(new MediaStreamTrack(format, MediaStreamStatusEnum.RecvOnly));

            pc.OnRtpPacketReceived += OnRtpPacketReceived;
            pc.OnReceiveReport += (_, _, _) => MarkMediaActivity();
            MarkMediaActivity(); // give the new connection a full silence window
            _livenessTimer ??= new Timer(CheckLiveness, null, TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(2));
            pc.onicecandidate += candidate =>
            {
                if (candidate is not null && _hostId is not null)
                {
                    _ = _signaling.SendIceCandidateAsync(_hostId, candidate.toJSON());
                }
            };
            pc.oniceconnectionstatechange += state => DebugLog.Write($"[listener] ICE connection state: {state}");
            pc.onconnectionstatechange += state =>
            {
                DebugLog.Write($"[listener] connection state: {state}");
                lock (_lock)
                {
                    if (!ReferenceEquals(_pc, pc)) return; // an old connection being torn down
                }

                switch (state)
                {
                    case RTCPeerConnectionState.connected:
                        CancelRecovery();
                        ConnectionStateChanged?.Invoke(ListenerConnectionState.Connected);
                        break;
                    case RTCPeerConnectionState.disconnected:
                        ConnectionStateChanged?.Invoke(ListenerConnectionState.Reconnecting);
                        StartRecovery(DisconnectGrace, restart: false);
                        break;
                    case RTCPeerConnectionState.failed:
                    case RTCPeerConnectionState.closed:
                        // "closed" here means the host closed its side (DTLS close): we clear _pc
                        // before closing a connection ourselves, so our own closes never get this far.
                        ConnectionStateChanged?.Invoke(ListenerConnectionState.Reconnecting);
                        StartRecovery(TimeSpan.Zero, restart: true);
                        break;
                }
            };

            StartPlayback();
            lock (_lock) _pc = pc;

            if (!RTCSessionDescriptionInit.TryParse(offerJson, out var offer))
                throw new InvalidOperationException("Could not parse the host's offer");

            var result = pc.setRemoteDescription(offer);
            if (result != SetDescriptionResultEnum.OK)
                throw new InvalidOperationException($"Host offer rejected: {result}");

            // Candidates can arrive while the offer is being processed; apply the ones queued so far.
            List<string> queued;
            lock (_lock)
            {
                _remoteDescriptionSet = true;
                queued = new List<string>(_pendingCandidates);
                _pendingCandidates.Clear();
            }
            foreach (var json in queued) AddCandidate(pc, json);

            var answer = pc.createAnswer(null);
            await pc.setLocalDescription(answer);
            await _signaling.SendAnswerAsync(senderId, answer.toJSON());
            DebugLog.Write("[listener] answer sent");
        }
        catch (Exception ex)
        {
            DebugLog.Write($"[listener] failed to handle offer: {ex}");
            ConnectionStateChanged?.Invoke(ListenerConnectionState.Reconnecting);
            StartRecovery(OfferRetryInterval, restart: true); // ask for another offer rather than giving up
        }
    }

    private void OnIceCandidateReceived(string senderId, string candidateJson)
    {
        RTCPeerConnection? pc;
        lock (_lock)
        {
            pc = _pc;
            if (pc is null || !_remoteDescriptionSet)
            {
                _pendingCandidates.Add(candidateJson);
                return;
            }
        }
        AddCandidate(pc, candidateJson);
    }

    private static void AddCandidate(RTCPeerConnection pc, string candidateJson)
    {
        if (RTCIceCandidateInit.TryParse(candidateJson, out var init))
        {
            DebugLog.Write($"[listener] remote ICE candidate: {init.candidate}");
            pc.addIceCandidate(init);
        }
    }

    private void OnRtpPacketReceived(IPEndPoint remote, SDPMediaTypesEnum media, RTPPacket packet)
    {
        if (media != SDPMediaTypesEnum.audio || _decoder is null || _buffer is null) return;

        MarkMediaActivity();
        try
        {
            ushort sequence = packet.Header.SequenceNumber;
            if (_haveSequence)
            {
                short gap = (short)(sequence - _lastSequence);
                if (gap <= 0) return; // duplicate or late packet

                // Conceal a short run of lost packets instead of leaving a hole in the audio.
                for (int i = 1; i < gap && i <= 3; i++)
                {
                    int concealed = _decoder.Decode(ReadOnlySpan<byte>.Empty, _pcm, _lastFrameSamples, false);
                    WriteToBuffer(concealed);
                }
            }
            _lastSequence = sequence;
            _haveSequence = true;

            var payload = packet.Payload;
            if (payload is null || payload.Length == 0) return;

            int samples = _decoder.Decode(payload, _pcm, MaxFrameSamples, false);
            if (samples > 0) _lastFrameSamples = samples;
            WriteToBuffer(samples);

            if (++_packetsReceived == 1) DebugLog.Write($"[listener] first RTP packet: {payload.Length} bytes -> {samples} samples/channel");
        }
        catch (Exception ex)
        {
            DebugLog.Write($"[listener] decode failed: {ex.Message}");
        }
    }

    private void WriteToBuffer(int samplesPerChannel)
    {
        if (samplesPerChannel <= 0) return;
        var bytes = MemoryMarshal.AsBytes(_pcm.AsSpan(0, samplesPerChannel * Channels));
        _buffer!.AddSamples(bytes.ToArray(), 0, bytes.Length);
    }

    private void StartPlayback()
    {
        StopPlayback();

        _decoder = OpusCodecFactory.CreateDecoder(SampleRate, Channels);
        _buffer = new BufferedWaveProvider(new WaveFormat(SampleRate, 16, Channels), TimeSpan.FromMilliseconds(500))
        {
            DiscardOnBufferOverflow = true,
            ReadFully = true // play silence rather than stall while waiting for packets
        };
        _volume = new VolumeSampleProvider(_buffer.ToSampleProvider()) { Volume = _volumeLevel };

        _output = new WaveOut { BufferMilliseconds = 60, NumberOfBuffers = 2 }; // ~120 ms total latency
        _output.Init(_volume.ToWaveProvider16());
        _output.Play();

        _haveSequence = false;
        _packetsReceived = 0;
    }

    private void StopPlayback()
    {
        _output?.Stop();
        _output?.Dispose();
        _output = null;
        _volume = null;
        _buffer = null;
        _decoder = null;
    }

    private void CloseConnection()
    {
        RTCPeerConnection? pc;
        lock (_lock)
        {
            pc = _pc;
            _pc = null;
            _remoteDescriptionSet = false;
            _pendingCandidates.Clear();
        }

        if (pc != null)
        {
            pc.OnRtpPacketReceived -= OnRtpPacketReceived;
            pc.close();
        }
    }

    /// <summary>Tears down the connection and stops playback (leaving the party).</summary>
    public void Stop()
    {
        _livenessTimer?.Dispose();
        _livenessTimer = null;
        CancelRecovery();
        CloseConnection();
        StopPlayback();
        _hostId = null;
    }

    public void Dispose()
    {
        _signaling.OfferReceived -= OnOfferReceived;
        _signaling.IceCandidateReceived -= OnIceCandidateReceived;
        _signaling.HostResumed -= OnHostResumed;
        _signaling.HostReconnecting -= OnHostReconnecting;
        Stop();
    }
}
