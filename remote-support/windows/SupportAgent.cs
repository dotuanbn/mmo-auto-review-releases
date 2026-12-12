using System.ComponentModel;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text.Json;

namespace MmoRemoteSupport;

internal sealed class SupportAgent : IDisposable
{
    private static readonly TimeSpan LaunchWait = TimeSpan.FromSeconds(35);
    private readonly TimeProvider clock = TimeProvider.System;
    private readonly object gate = new();
    private readonly CancellationTokenSource lifetime = new();
    private readonly CancellationTokenSource network = new();
    private readonly RelayClient relay = new();
    private readonly SemaphoreSlim pipeSlots = new(4);
    private readonly long launchedAt = TimeProvider.System.GetTimestamp();
    private ActiveSupport? active;
    private Task? pollTask;
    private bool starting;
    private bool stopping;
    private bool connected;

    private sealed record ActiveSupport(Uri Origin, string Token, SupportLease Lease, LocalApplication App);

    internal SupportState GetState(string? error = null)
    {
        lock (gate)
        {
            var isActive = active is not null && !stopping && !active.Lease.Expired;
            return new SupportState(true, isActive, DeviceProfiles.IsPaired, isActive && connected,
                isActive ? active?.Lease.ExpiresAt : null,
                isActive ? active?.Origin.GetLeftPart(UriPartial.Authority) : null, error);
        }
    }

    internal void Stop()
    {
        BeginStop();
        lifetime.Cancel();
    }

    internal async Task RunAsync(string pipeName)
    {
        var server = ServeAsync(pipeName);
        var monitor = MonitorAsync();
        try
        {
            await await Task.WhenAny(server, monitor);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
        {
        }
        finally
        {
            Stop();
            ActiveSupport? session;
            Task? polling;
            lock (gate)
            {
                session = active;
                polling = pollTask;
            }

            if (session is not null) await CloseBestEffortAsync(session);
            if (polling is not null)
            {
                try { await polling.WaitAsync(TimeSpan.FromMilliseconds(250)); }
                catch (TimeoutException) { }
                catch (OperationCanceledException) { }
            }
        }
    }

    private void BeginStop()
    {
        lock (gate)
        {
            if (stopping) return;
            stopping = true;
            connected = false;
        }
        network.Cancel();
    }

    private async Task ServeAsync(string pipeName)
    {
        var token = lifetime.Token;
        while (!token.IsCancellationRequested)
        {
            await pipeSlots.WaitAsync(token);
            var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 4, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            try
            {
                await pipe.WaitForConnectionAsync(token);
            }
            catch
            {
                await pipe.DisposeAsync();
                pipeSlots.Release();
                throw;
            }
            _ = HandleConnectionAsync(pipe);
        }
    }

    private async Task HandleConnectionAsync(NamedPipeServerStream pipe)
    {
        var stopAfterReply = false;
        try
        {
            await using (pipe)
            {
                ControlRequest request;
                using (var readTimeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token))
                {
                    readTimeout.CancelAfter(TimeSpan.FromSeconds(2));
                    request = await SupportProtocol.ReadAsync<ControlRequest>(pipe, true, readTimeout.Token);
                }

                SupportState state;
                switch (request.Op)
                {
                    case "status":
                        state = GetState();
                        break;
                    case "start":
                        state = await StartAsync(request);
                        break;
                    case "stop":
                        BeginStop();
                        stopAfterReply = true;
                        state = GetState();
                        break;
                    default:
                        state = GetState("invalid_request");
                        break;
                }

                using var writeTimeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                writeTimeout.CancelAfter(TimeSpan.FromSeconds(1));
                await SupportProtocol.WriteLineAsync(pipe, state, writeTimeout.Token);
            }
        }
        catch (Exception error) when (error is IOException or InvalidDataException or JsonException or OperationCanceledException)
        {
            // The local caller may close the pipe before the operation completes.
        }
        finally
        {
            if (stopAfterReply) lifetime.Cancel();
            pipeSlots.Release();
        }
    }

    private async Task<SupportState> StartAsync(ControlRequest request)
    {
        SupportLease lease;
        lock (gate)
        {
            if (stopping) return GetState("stopping");
            if (active is not null) return GetState();
            if (starting) return GetState("start_in_progress");

            starting = true;
            lease = new SupportLease(clock);
        }

        ActiveSupport? pendingSession = null;
        try
        {
            var target = LocalApplication.FromRequest(request);
            if (target is null) return GetState("invalid_configuration");

            var pair = !string.IsNullOrEmpty(request.RelayUrl) || !string.IsNullOrEmpty(request.PairingCode);
            DeviceProfile profile;
            Uri origin;
            if (pair)
            {
                var requestedOrigin = SupportProtocol.ParseOrigin(request.RelayUrl);
                if (requestedOrigin is null) return GetState("invalid_relay");
                if (!SupportProtocol.IsPairingCode(request.PairingCode)) return GetState("invalid_pairing_code");

                origin = requestedOrigin;
                RelayEnrollment enrollment;
                try
                {
                    enrollment = await relay.PostAsync<RelayEnrollment>(origin, "/api/device/enroll", null,
                        new { code = request.PairingCode }, network.Token);
                }
                catch (RelayRequestException error) when (error.AccessDenied)
                {
                    return GetState("invalid_pairing_code");
                }
                if (!SupportProtocol.IsBearer(enrollment.DeviceToken)) return GetState("invalid_relay_response");
                profile = new DeviceProfile(origin.GetLeftPart(UriPartial.Authority), enrollment.DeviceToken);
            }
            else
            {
                var existingProfile = DeviceProfiles.Read();
                if (existingProfile is null)
                {
                    if (DeviceProfiles.IsPaired) DeviceProfiles.RequirePairing();
                    return GetState("pairing_required");
                }
                profile = existingProfile;
                origin = new Uri(profile.Origin);
            }

            RelaySession session;
            try
            {
                session = await relay.PostAsync<RelaySession>(origin, "/api/device/open", profile.DeviceToken,
                    new { }, network.Token);
            }
            catch (RelayRequestException error) when (error.AccessDenied)
            {
                if (!pair) DeviceProfiles.RequirePairing();
                return GetState("pairing_required");
            }

            if (!SupportProtocol.IsBearer(session.SessionToken)) return GetState("invalid_relay_response");
            pendingSession = new ActiveSupport(origin, session.SessionToken, lease, target);
            if (!SupportProtocol.IsExpiry(session.ExpiresAt)) return GetState("invalid_relay_response");
            lease.CaptureRemoteDeadline(session.ExpiresAt);
            if (lease.Expired) return GetState("expired");

            network.Token.ThrowIfCancellationRequested();
            if (pair) DeviceProfiles.Save(profile);

            lock (gate)
            {
                if (stopping) return GetState("stopping");

                active = pendingSession;
                var activeSession = pendingSession;
                pendingSession = null;
                connected = true;
                pollTask = Task.Run(() => PollAsync(activeSession));
                return GetState();
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or CryptographicException)
        {
            return GetState("local_storage_error");
        }
        catch (Exception error) when (error is HttpRequestException or RelayRequestException or InvalidDataException
            or JsonException or OperationCanceledException)
        {
            return GetState(stopping ? "stopping" : "relay_unavailable");
        }
        finally
        {
            if (pendingSession is not null) await CloseBestEffortAsync(pendingSession);
            lock (gate) starting = false;
        }
    }

    private async Task MonitorAsync()
    {
        bool? wasRunning = null;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        var sampleAt = clock.GetTimestamp();
        while (await timer.WaitForNextTickAsync(lifetime.Token))
        {
            ActiveSupport? session;
            bool shouldStop;
            lock (gate)
            {
                session = active;
                shouldStop = session?.Lease.Expired == true
                    || (session is null && !starting && clock.GetElapsedTime(launchedAt) >= LaunchWait);
            }
            if (shouldStop || session?.App.Exists == false)
            {
                Stop();
                return;
            }

            if (session is not null && clock.GetElapsedTime(sampleAt) >= TimeSpan.FromSeconds(3))
            {
                sampleAt = clock.GetTimestamp();
                var running = session.App.IsRunning();
                if (!running && wasRunning != false)
                {
                    LocalApplication.RetainDiagnostics(session.App.Collect(includeWindowsEvent: true, running));
                }
                wasRunning = running;
            }
        }
    }

    private async Task PollAsync(ActiveSupport session)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var history = new Queue<string>();
        while (IsAuthorized(session))
        {
            var delay = TimeSpan.FromSeconds(2);
            try
            {
                var poll = await relay.PostAsync<RelayPoll>(session.Origin, "/api/device/poll", session.Token,
                    new { }, network.Token);
                if (!SupportProtocol.IsExpiry(poll.ExpiresAt)) throw new InvalidDataException("invalid_expiry");

                lock (gate)
                {
                    session.Lease.CaptureRemoteDeadline(poll.ExpiresAt);
                    connected = !stopping;
                }
                if (poll.Command is { } command && SupportProtocol.IsBearer(command.Id) && seen.Add(command.Id))
                {
                    history.Enqueue(command.Id);
                    if (history.Count > 256) seen.Remove(history.Dequeue());
                    await ExecuteCommandAsync(session, command);
                }
            }
            catch (RelayRequestException error) when (error.AccessDenied)
            {
                Stop();
                return;
            }
            catch (Exception error) when (error is HttpRequestException or RelayRequestException
                or IOException or InvalidDataException or JsonException or OperationCanceledException)
            {
                lock (gate) connected = false;
                delay = TimeSpan.FromSeconds(5);
            }

            if (!IsAuthorized(session)) return;
            try { await Task.Delay(delay, network.Token); }
            catch (OperationCanceledException) { return; }
        }
    }

    private async Task ExecuteCommandAsync(ActiveSupport session, RelayCommand command)
    {
        if (!IsAuthorized(session)) return;

        Dictionary<string, object>? diagnostics = null;
        bool ok = false;
        try
        {
            switch (command.Operation)
            {
                case "status":
                    diagnostics = new Dictionary<string, object> { ["appRunning"] = session.App.IsRunning() };
                    ok = true;
                    break;
                case "collect_diagnostics":
                    diagnostics = session.App.Collect(includeWindowsEvent: true);
                    ok = true;
                    break;
                case "open_app":
                    if (!session.App.IsRunning())
                    {
                        // A new app session can overwrite the previous health snapshot immediately.
                        LocalApplication.RetainDiagnostics(session.App.Collect(includeWindowsEvent: false, running: false));
                    }
                    lock (gate)
                    {
                        // Serialize launch with local revocation so a pending command cannot launch later.
                        if (IsAuthorized(session)) ok = session.App.Open();
                    }
                    break;
            }
        }
        catch (Exception error) when (error is InvalidOperationException or Win32Exception or IOException)
        {
            ok = false;
        }
        if (!IsAuthorized(session)) return;

        var acknowledgement = await relay.PostAsync<RelayAcknowledgement>(session.Origin, "/api/device/result", session.Token,
            new { id = command.Id, ok, diagnostics }, network.Token);

        lock (gate)
        {
            if (!IsAuthorized(session) || !SupportProtocol.IsExpiry(acknowledgement.ExpiresAt)) return;
            if (ok) session.Lease.ApplyAcknowledgedActivity(acknowledgement.ExpiresAt);
            else session.Lease.CaptureRemoteDeadline(acknowledgement.ExpiresAt);
        }
    }

    private bool IsAuthorized(ActiveSupport session)
    {
        lock (gate) return !stopping && ReferenceEquals(active, session) && !session.Lease.Expired;
    }

    private async Task CloseBestEffortAsync(ActiveSupport session)
    {
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(750));
            await relay.PostAsync<bool>(session.Origin, "/api/device/close", session.Token, new { }, timeout.Token);
        }
        catch (Exception error) when (error is HttpRequestException or RelayRequestException or OperationCanceledException)
        {
            // The local lease is already stopped. The relay will also expire its copy.
        }
    }

    public void Dispose()
    {
        lifetime.Dispose();
        network.Dispose();
        relay.Dispose();
    }
}
