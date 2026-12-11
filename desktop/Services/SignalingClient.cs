using System;
using System.Text.Json;
using System.Threading.Tasks;
using SocketIOClient;

namespace AudioPartyDesktop.Services;

/// <summary>
/// Wraps the Socket.IO connection to the AudioParty signaling server.
/// Mirrors the same events used by the web client (client/js/host.js) and
/// the Node server (server/index.js) so no server changes are required.
/// </summary>
public class SignalingClient : IDisposable
{
    private readonly SocketIO _socket;
    private TaskCompletionSource<JoinRoomResult>? _pendingJoin;

    public string? CurrentRoomCode { get; private set; }

    public event Action? Connected;
    public event Action? Disconnected;
    public event Action<string, int>? ListenerJoined; // listenerId, participantCount
    public event Action<string, int>? ListenerLeft;    // listenerId, participantCount
    public event Action<int>? ParticipantCountUpdated;
    public event Action<string, string>? OfferReceived;        // sender, offer SDP JSON
    public event Action<string, string>? AnswerReceived;       // sender, answer SDP JSON
    public event Action<string, string>? IceCandidateReceived; // sender, candidate JSON
    public event Action<string?>? HostDisconnected; // reason
    public event Action<JsonElement>? SongUpdated;   // song object detected by the host
    public event Action? HostReconnecting;
    public event Action<string>? HostResumed;        // new host socket id
    public event Action<string>? OfferRequested;     // listenerId whose stream needs a fresh offer

    public bool IsConnected => _socket.Connected;

    private static readonly TimeSpan AckTimeout = TimeSpan.FromSeconds(8);

    public SignalingClient(string serverUrl)
    {
        var options = new SocketIOOptions
        {
            Reconnection = true
        };
        _socket = new SocketIO(new Uri(serverUrl), options, null);

        _socket.OnConnected += (_, _) => Connected?.Invoke();
        _socket.OnDisconnected += (_, _) => Disconnected?.Invoke();

        _socket.On("listener-joined", response =>
        {
            var data = Payload<ListenerJoinedPayload>(response);
            ListenerJoined?.Invoke(data.listenerId, data.participantCount);
            return Task.CompletedTask;
        });

        _socket.On("listener-left", response =>
        {
            var data = Payload<ListenerLeftPayload>(response);
            ListenerLeft?.Invoke(data.listenerId, data.participantCount);
            return Task.CompletedTask;
        });

        _socket.On("participant-count-updated", response =>
        {
            var data = Payload<ParticipantCountPayload>(response);
            ParticipantCountUpdated?.Invoke(data.participantCount);
            return Task.CompletedTask;
        });

        _socket.On("offer", response =>
        {
            var data = Payload<OfferPayload>(response);
            OfferReceived?.Invoke(data.sender, data.offer.GetRawText());
            return Task.CompletedTask;
        });

        _socket.On("answer", response =>
        {
            var data = Payload<AnswerPayload>(response);
            AnswerReceived?.Invoke(data.sender, data.answer.GetRawText());
            return Task.CompletedTask;
        });

        _socket.On("ice-candidate", response =>
        {
            var data = Payload<IceCandidatePayload>(response);
            IceCandidateReceived?.Invoke(data.sender, data.candidate.GetRawText());
            return Task.CompletedTask;
        });

        _socket.On("join-room-response", response =>
        {
            var data = Payload<JoinRoomPayload>(response);
            var result = new JoinRoomResult(data.success, data.error, data.roomId, data.hostId, data.participantCount);
            if (data.success) CurrentRoomCode = data.roomId;
            _pendingJoin?.TrySetResult(result);
            return Task.CompletedTask;
        });

        _socket.On("song-update", response =>
        {
            var data = Payload<SongUpdatePayload>(response);
            if (data.song.ValueKind == JsonValueKind.Object) SongUpdated?.Invoke(data.song.Clone());
            return Task.CompletedTask;
        });

        _socket.On("host-reconnecting", _ =>
        {
            HostReconnecting?.Invoke();
            return Task.CompletedTask;
        });

        _socket.On("host-resumed", response =>
        {
            var data = Payload<HostResumedPayload>(response);
            HostResumed?.Invoke(data.hostId);
            return Task.CompletedTask;
        });

        _socket.On("offer-requested", response =>
        {
            var data = Payload<OfferRequestedPayload>(response);
            if (!string.IsNullOrEmpty(data.listenerId)) OfferRequested?.Invoke(data.listenerId);
            return Task.CompletedTask;
        });

        _socket.On("host-disconnected", response =>
        {
            string? reason = null;
            try
            {
                var data = Payload<HostDisconnectedPayload>(response);
                reason = data?.reason;
            }
            catch { /* payload may be empty */ }
            HostDisconnected?.Invoke(reason);
            return Task.CompletedTask;
        });
    }

    private static T Payload<T>(IEventContext response) where T : class =>
        response.GetValue<T>(0) ?? throw new InvalidOperationException($"Server sent an empty {typeof(T).Name} payload");

    private static T Payload<T>(SocketIOClient.Common.Messages.IDataMessage response) where T : class =>
        response.GetValue<T>(0) ?? throw new InvalidOperationException($"Server sent an empty {typeof(T).Name} payload");

    public Task ConnectAsync() => _socket.ConnectAsync();

    public Task DisconnectAsync()
    {
        CurrentRoomCode = null;
        return _socket.DisconnectAsync();
    }

    /// <summary>Waits for an ack, giving up after <see cref="AckTimeout"/>.</summary>
    private static async Task<T> WithTimeout<T>(TaskCompletionSource<T> tcs, T onTimeout)
    {
        var finished = await Task.WhenAny(tcs.Task, Task.Delay(AckTimeout));
        return finished == tcs.Task ? await tcs.Task : onTimeout;
    }

    /// <summary>Creates a room. The host token lets this client reclaim the room after a socket drop.</summary>
    public async Task<CreateRoomResult> CreateRoomAsync()
    {
        var tcs = new TaskCompletionSource<CreateRoomResult?>(TaskCreationOptions.RunContinuationsAsynchronously);

        await _socket.EmitAsync("create-room", response =>
        {
            var data = Payload<CreateRoomResponse>(response);
            tcs.TrySetResult(data.success ? new CreateRoomResult(data.roomId, data.hostToken) : null);
            return Task.CompletedTask;
        });

        var result = await WithTimeout(tcs, null) ?? throw new InvalidOperationException("Failed to create room");
        CurrentRoomCode = result.RoomId;
        return result;
    }

    /// <summary>Reclaims a room after this client's socket reconnected (new socket id).</summary>
    public async Task<ResumeHostResult> ResumeHostAsync(string roomId, string hostToken)
    {
        var tcs = new TaskCompletionSource<ResumeHostResult>(TaskCreationOptions.RunContinuationsAsynchronously);

        await _socket.EmitAsync("resume-host", new object[] { new { roomId, hostToken } }, response =>
        {
            var data = Payload<ResumeHostResponse>(response);
            tcs.TrySetResult(new ResumeHostResult(data.success, data.error, data.listeners ?? Array.Empty<string>(), data.participantCount));
            return Task.CompletedTask;
        });

        return await WithTimeout(tcs, new ResumeHostResult(false, "The server did not respond", Array.Empty<string>(), 0));
    }

    /// <summary>Ends the party right away (the server otherwise holds a dropped host's room open).</summary>
    public async Task EndRoomAsync()
    {
        CurrentRoomCode = null;
        if (!_socket.Connected) return;
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        await _socket.EmitAsync("end-room", _ => { tcs.TrySetResult(true); return Task.CompletedTask; });
        await WithTimeout(tcs, false);
    }

    /// <summary>Leaves the party as a listener without dropping the socket.</summary>
    public async Task LeaveRoomAsync()
    {
        CurrentRoomCode = null;
        if (!_socket.Connected) return;
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        await _socket.EmitAsync("leave-room", _ => { tcs.TrySetResult(true); return Task.CompletedTask; });
        await WithTimeout(tcs, false);
    }

    /// <summary>Listener: asks the host for a fresh offer because the stream died or never arrived.</summary>
    public Task RequestOfferAsync() => _socket.Connected ? _socket.EmitAsync("request-offer") : Task.CompletedTask;

    /// <summary>Joins an existing room as a listener. Resolves with the server's join-room-response.</summary>
    public async Task<JoinRoomResult> JoinRoomAsync(string roomCode)
    {
        var tcs = new TaskCompletionSource<JoinRoomResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pendingJoin = tcs;
        await _socket.EmitAsync("join-room", new object[] { roomCode });

        var finished = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        if (finished != tcs.Task) return new JoinRoomResult(false, "The server did not respond", null, null, 0);
        return await tcs.Task;
    }

    public Task SendAnswerAsync(string targetId, string answerJson) =>
        _socket.EmitAsync("answer", new object[] { new { target = targetId, answer = JsonSerializer.Deserialize<JsonElement>(answerJson) } });

    /// <summary>
    /// Sends a WebRTC offer to a listener. <paramref name="offerJson"/> must already be a
    /// JSON-serialized RTCSessionDescriptionInit-shaped object (type/sdp).
    /// </summary>
    public Task SendOfferAsync(string targetId, string offerJson) =>
        _socket.EmitAsync("offer", new object[] { new { target = targetId, offer = JsonSerializer.Deserialize<JsonElement>(offerJson) } });

    public Task SendIceCandidateAsync(string targetId, string candidateJson) =>
        _socket.EmitAsync("ice-candidate", new object[] { new { target = targetId, candidate = JsonSerializer.Deserialize<JsonElement>(candidateJson) } });

    public Task EnableDiscordSharingAsync(string roomId) =>
        _socket.EmitAsync("enable-discord-sharing", new object[] { new { roomId } });

    public Task SendSongDetectedAsync(string roomId, object song) =>
        _socket.EmitAsync("song-detected", new object[] { new { roomId, song } });

    public void Dispose()
    {
        _socket.Dispose();
    }

    private class JoinRoomPayload
    {
        public bool success { get; set; }
        public string? error { get; set; }
        public string? roomId { get; set; }
        public string? hostId { get; set; }
        public int participantCount { get; set; }
    }

    private class SongUpdatePayload
    {
        public JsonElement song { get; set; }
    }

    private class HostResumedPayload
    {
        public string hostId { get; set; } = string.Empty;
    }

    private class CreateRoomResponse
    {
        public bool success { get; set; }
        public string roomId { get; set; } = string.Empty;
        public string hostToken { get; set; } = string.Empty;
    }

    private class ResumeHostResponse
    {
        public bool success { get; set; }
        public string? error { get; set; }
        public string[]? listeners { get; set; }
        public int participantCount { get; set; }
    }

    private class OfferRequestedPayload
    {
        public string listenerId { get; set; } = string.Empty;
    }

    private class ListenerJoinedPayload
    {
        public string listenerId { get; set; } = string.Empty;
        public int participantCount { get; set; }
    }

    private class ListenerLeftPayload
    {
        public string listenerId { get; set; } = string.Empty;
        public int participantCount { get; set; }
    }

    private class ParticipantCountPayload
    {
        public int participantCount { get; set; }
    }

    private class OfferPayload
    {
        public string sender { get; set; } = string.Empty;
        public JsonElement offer { get; set; }
    }

    private class AnswerPayload
    {
        public string sender { get; set; } = string.Empty;
        public JsonElement answer { get; set; }
    }

    private class IceCandidatePayload
    {
        public string sender { get; set; } = string.Empty;
        public JsonElement candidate { get; set; }
    }

    private class HostDisconnectedPayload
    {
        public string? reason { get; set; }
    }
}


public sealed record CreateRoomResult(string RoomId, string HostToken);

public sealed record ResumeHostResult(bool Success, string? Error, string[] Listeners, int ParticipantCount);

public sealed record JoinRoomResult(bool Success, string? Error, string? RoomId, string? HostId, int ParticipantCount);
