using System.ComponentModel;
using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.Text;
using System.Text.Json;

namespace MmoRemoteSupport;

internal sealed class LocalApplication
{
    private const string ExecutableName = "MMO Auto Review.exe";
    private const int HealthLimit = 256 * 1024;
    private const int BootstrapTailLimit = 64 * 1024;
    private readonly string executablePath;
    private readonly string healthPath;
    private readonly string bootstrapPath;
    private readonly int windowsSession;

    private LocalApplication(string executablePath, string healthPath, string bootstrapPath)
    {
        this.executablePath = executablePath;
        this.healthPath = healthPath;
        this.bootstrapPath = bootstrapPath;
        using var currentProcess = Process.GetCurrentProcess();
        windowsSession = currentProcess.SessionId;
    }

    internal static LocalApplication? FromRequest(ControlRequest request)
    {
        var executable = GetLocalPath(request.AppExecutable);
        var dataRoot = GetLocalPath(request.DataRoot);
        var bootstrap = GetLocalPath(request.BootstrapLogPath);
        if (executable is null || dataRoot is null || bootstrap is null) return null;

        var installedExe = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", ExecutableName));
        if (!SamePath(executable, installedExe) || !File.Exists(installedExe)) return null;

        var defaultBootstrap = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "MMO Auto Review", "bootstrap.log");
        var dataBootstrap = Path.Combine(dataRoot, "logs", "bootstrap.log");
        if (!SamePath(bootstrap, defaultBootstrap) && !SamePath(bootstrap, dataBootstrap)) return null;

        return new LocalApplication(installedExe, Path.Combine(dataRoot, "logs", "runtime-health.json"), bootstrap);
    }

    internal bool Exists => File.Exists(executablePath);

    internal bool IsRunning()
    {
        if (ReadMainIdentity() is { } identity)
        {
            var (pid, startedAt) = identity;
            try
            {
                using var main = Process.GetProcessById(pid);
                // The snapshot is written after process startup. Reject a later process that reused the PID.
                return IsAppProcess(main) && (startedAt is null || main.StartTime.ToUniversalTime() <= startedAt.Value.UtcDateTime);
            }
            catch (Exception error) when (error is ArgumentException or Win32Exception or InvalidOperationException)
            {
                return false;
            }
        }

        var processes = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExecutableName));
        try
        {
            return processes.Any(process => IsAppProcess(process, requireMainWindow: true));
        }
        finally
        {
            foreach (var process in processes) process.Dispose();
        }
    }

    internal bool Open()
    {
        if (IsRunning()) return true;
        if (!Exists) return false;

        using var process = Process.Start(new ProcessStartInfo(executablePath)
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(executablePath),
        });
        return process is not null;
    }

    internal Dictionary<string, object> Collect(bool includeWindowsEvent, bool? running = null)
    {
        var appRunning = running ?? IsRunning();
        var diagnostics = new Dictionary<string, object> { ["appRunning"] = appRunning };
        try
        {
            using var health = ReadHealth();
            if (health is not null)
            {
                var snapshot = health.RootElement;
                if (ReadChild(snapshot, "current") is JsonElement current)
                {
                    if (GetBoolean(current, "cleanExit") is bool cleanExit) diagnostics["cleanExit"] = cleanExit;
                    CopyNumeric(current, "uptimeSeconds", diagnostics, "currentUptimeMs", 1000);
                    if (ReadChild(current, "mainMemoryMb") is JsonElement memory)
                    {
                        CopyNumeric(memory, "rssMb", diagnostics, "memoryMb");
                    }
                }
                if (ReadChild(snapshot, "previous") is JsonElement previous)
                {
                    CopyNumeric(previous, "uptimeSeconds", diagnostics, "previousUptimeMs", 1000);
                }
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            // The app can publish a replacement snapshot while diagnostics are being collected.
        }

        if (ReadBootstrapCleanExit() is bool bootstrapCleanExit) diagnostics["bootstrapCleanExit"] = bootstrapCleanExit;
        if (includeWindowsEvent && FindLatestAppError() is (int id, long time))
        {
            diagnostics["windowsErrorId"] = id;
            diagnostics["windowsErrorAt"] = time;
        }

        ApplyPreviousEvidence(diagnostics);
        return diagnostics;
    }

    internal static void RetainDiagnostics(Dictionary<string, object> snapshot)
    {
        try
        {
            DeviceProfiles.WriteAtomic(DeviceProfiles.DiagnosticPath,
                JsonSerializer.SerializeToUtf8Bytes(snapshot, SupportProtocol.Json));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Failure to retain the local summary should not prevent stopping support.
        }
    }

    private static void ApplyPreviousEvidence(Dictionary<string, object> diagnostics)
    {
        try
        {
            using var retained = OpenForRead(DeviceProfiles.DiagnosticPath);
            if (retained.Length > SupportProtocol.MessageLimit) return;
            using var document = JsonDocument.Parse(retained);
            var previous = document.RootElement;
            if (!diagnostics.ContainsKey("previousUptimeMs") && diagnostics["appRunning"] is true)
            {
                CopyNumeric(previous, "currentUptimeMs", diagnostics, "previousUptimeMs");
            }
            if (diagnostics["appRunning"] is false)
            {
                if (!diagnostics.ContainsKey("currentUptimeMs"))
                {
                    CopyNumeric(previous, "currentUptimeMs", diagnostics, "currentUptimeMs");
                }
                if (!diagnostics.ContainsKey("cleanExit") && GetBoolean(previous, "cleanExit") is bool cleanExit)
                {
                    diagnostics["cleanExit"] = cleanExit;
                }
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            // No stable retained snapshot is available yet.
        }
    }

    private (int Pid, DateTimeOffset? StartedAt)? ReadMainIdentity()
    {
        try
        {
            using var health = ReadHealth();
            if (health is null || ReadChild(health.RootElement, "current") is not JsonElement session
                || session.ValueKind != JsonValueKind.Object
                || ReadChild(health.RootElement, "mainProcessId") is not { ValueKind: JsonValueKind.Number } pid
                || !pid.TryGetInt32(out int processId) || processId <= 0)
            {
                return null;
            }

            DateTimeOffset? startedAt = ReadChild(session, "startedAt") is { ValueKind: JsonValueKind.String } recorded
                && recorded.TryGetDateTimeOffset(out var startTime) ? startTime : null;
            return (processId, startedAt);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    private JsonDocument? ReadHealth()
    {
        using var stream = OpenForRead(healthPath);
        var length = stream.Length;
        if (length is <= 0 or > HealthLimit) return null;

        byte[] bytes = new byte[(int)length];
        stream.ReadExactly(bytes);
        if (stream.ReadByte() != -1) return null;
        return JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 16 });
    }

    private bool IsAppProcess(Process process, bool requireMainWindow = false)
    {
        try
        {
            return !process.HasExited && process.SessionId == windowsSession
                && SamePath(process.MainModule?.FileName, executablePath)
                && (!requireMainWindow || process.MainWindowHandle != IntPtr.Zero);
        }
        catch (Exception error) when (error is Win32Exception or InvalidOperationException)
        {
            return false;
        }
    }

    private (int Id, long Time)? FindLatestAppError()
    {
        try
        {
            var query = new EventLogQuery("Application", PathType.LogName,
                "*[System[(EventID=1000 or EventID=1001) and TimeCreated[timediff(@SystemTime) <= 86400000]]]")
            {
                ReverseDirection = true,
            };
            using var reader = new EventLogReader(query);
            for (var index = 0; index < 32; index++)
            {
                using var entry = reader.ReadEvent();
                if (entry is null) break;
                if (entry.ProviderName is "Application Error" or "Windows Error Reporting"
                    && entry.TimeCreated is DateTime eventTime && entry.Properties.Any(property =>
                    property.Value is string value && (SamePath(value, executablePath) || SamePath(value, ExecutableName))))
                {
                    return (entry.Id, new DateTimeOffset(eventTime).ToUnixTimeMilliseconds());
                }
            }
        }
        catch (Exception error) when (error is EventLogException or UnauthorizedAccessException or Win32Exception)
        {
            // Application event log permissions vary by Windows policy.
        }
        return null;
    }

    private bool? ReadBootstrapCleanExit()
    {
        try
        {
            using var stream = OpenForRead(bootstrapPath);
            var limit = (int)Math.Min(stream.Length, BootstrapTailLimit);
            stream.Seek(-limit, SeekOrigin.End);
            var bytes = new byte[limit];
            var count = stream.ReadAtLeast(bytes, limit, false);
            var tail = Encoding.UTF8.GetString(bytes, 0, count);
            const string exitMarker = "[AppShutdown] Completed clean=";
            var lastExit = tail.LastIndexOf(exitMarker, StringComparison.Ordinal);
            var lastStart = tail.LastIndexOf("[Bootstrap] Data root:", StringComparison.Ordinal);
            if (lastExit < 0 || lastExit < lastStart) return null;

            var result = tail.AsSpan(lastExit + exitMarker.Length);
            if (result.StartsWith("true", StringComparison.Ordinal)) return true;
            if (result.StartsWith("false", StringComparison.Ordinal)) return false;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // The bootstrap log may have been rotated.
        }
        return null;
    }

    private static string? GetLocalPath(string? value)
    {
        if (value is not { Length: > 0 and < 1024 } || !Path.IsPathFullyQualified(value)) return null;
        try
        {
            var path = Path.GetFullPath(value);
            return Path.GetPathRoot(path) is { Length: 3 } root && char.IsAsciiLetter(root[0]) ? path : null;
        }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return null;
        }
    }

    private static bool SamePath(string? first, string second) => string.Equals(first, second, StringComparison.OrdinalIgnoreCase);

    private static FileStream OpenForRead(string path) => new(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);

    private static JsonElement? ReadChild(JsonElement parent, string key) => parent.ValueKind == JsonValueKind.Object
        && parent.TryGetProperty(key, out var child) ? child : null;

    private static bool? GetBoolean(JsonElement parent, string key) => ReadChild(parent, key) switch
    {
        { ValueKind: JsonValueKind.True } => true,
        { ValueKind: JsonValueKind.False } => false,
        _ => null,
    };

    private static void CopyNumeric(JsonElement parent, string from, Dictionary<string, object> output, string to, int scale = 1)
    {
        if (ReadChild(parent, from) is { ValueKind: JsonValueKind.Number } number
            && number.TryGetDouble(out var value) && double.IsFinite(value) && value >= 0 && value <= 1_000_000_000_000 / scale)
        {
            output[to] = value * scale;
        }
    }
}
