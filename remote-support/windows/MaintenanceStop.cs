using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace MmoRemoteSupport;

internal static class MaintenanceStop
{
    private const uint TokenQuery = 0x0008;

    internal static int Run(string pipeName, string sid)
    {
        var imagePath = Environment.ProcessPath;
        if (imagePath is null) return 1;

        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            return StopAsync(pipeName, sid, imagePath, deadline.Token).GetAwaiter().GetResult() ? 0 : 1;
        }
        catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException or Win32Exception
            or OperationCanceledException or InvalidOperationException or System.Text.Json.JsonException)
        {
            return 1;
        }
    }

    private static async Task<bool> StopAsync(string pipeName, string sid, string imagePath, CancellationToken deadline)
    {
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, TokenImpersonationLevel.Identification);
        try
        {
            await pipe.ConnectAsync(800, deadline);
        }
        catch (Exception error) when (error is TimeoutException or IOException or UnauthorizedAccessException)
        {
            return NoMatchingProcess(sid, imagePath);
        }

        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out uint pid) || pid == 0 || pid == Environment.ProcessId)
        {
            return false;
        }

        Process server;
        try { server = Process.GetProcessById(checked((int)pid)); }
        catch (ArgumentException) { return NoMatchingProcess(sid, imagePath); }

        using (server)
        {
            if (Match(server, sid, imagePath) != true) return NoMatchingProcess(sid, imagePath);

            try
            {
                await SupportProtocol.WriteLineAsync(pipe, new { op = "stop" }, deadline);
                var state = await SupportProtocol.ReadAsync<SupportState>(pipe, true, deadline);
                if (state.Active) return false;
            }
            catch (IOException) when (server.HasExited)
            {
                // The verified helper may exit before the reply reaches the installer.
            }
            await server.WaitForExitAsync(deadline);
        }
        return NoMatchingProcess(sid, imagePath);
    }

    private static bool NoMatchingProcess(string sid, string imagePath)
    {
        var processes = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(imagePath));
        try
        {
            // An inaccessible same-name process may still hold the installed file open.
            return processes.All(process => process.Id == Environment.ProcessId || Match(process, sid, imagePath) == false);
        }
        finally
        {
            foreach (var process in processes) process.Dispose();
        }
    }

    private static bool? Match(Process process, string sid, string imagePath)
    {
        try
        {
            if (process.HasExited) return false;
            // Hold the verified process handle through the exit wait so the PID cannot be reused.
            var handle = process.SafeHandle;
            var actualPath = process.MainModule?.FileName;
            if (actualPath is null) return null;
            if (!string.Equals(actualPath, imagePath, StringComparison.OrdinalIgnoreCase)) return false;
            if (!OpenProcessToken(handle, TokenQuery, out var token)) return null;
            using (token)
            using (var owner = new WindowsIdentity(token.DangerousGetHandle()))
            {
                return owner.User is { } user ? string.Equals(user.Value, sid, StringComparison.Ordinal) : null;
            }
        }
        catch (InvalidOperationException) { return false; }
        catch (Win32Exception) { return null; }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint processId);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(SafeProcessHandle process, uint desiredAccess, out SafeAccessTokenHandle token);
}
