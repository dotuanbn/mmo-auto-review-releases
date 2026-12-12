using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;

namespace MmoRemoteSupport;

internal sealed record ControlRequest(
    string Op,
    string? RelayUrl,
    string? PairingCode,
    string? DataRoot,
    string? BootstrapLogPath,
    string? AppExecutable);

internal sealed record SupportState(
    bool Available,
    bool Active,
    bool Paired,
    bool Connected,
    long? ExpiresAt,
    string? RelayUrl,
    string? Error);

internal static class SupportProtocol
{
    internal const int MessageLimit = 16 * 1024;
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        MaxDepth = 16,
        PropertyNameCaseInsensitive = false,
    };

    internal static Uri? ParseOrigin(string? input)
    {
        return input is { Length: > 0 and <= 253 }
            && Uri.TryCreate(input, UriKind.Absolute, out var origin)
            && origin.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.Ordinal)
            && string.IsNullOrEmpty(origin.UserInfo)
            && origin.AbsolutePath == "/"
            && string.IsNullOrEmpty(origin.Fragment)
            && string.IsNullOrEmpty(origin.Query)
            ? origin : null;
    }

    internal static bool IsPairingCode(string? value) => value is { Length: 22 }
        && value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    internal static bool IsBearer(string? value) => value is { Length: >= 22 and <= 128 }
        && value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    internal static bool IsExpiry(long value) => value > 0 && value <= DateTimeOffset.MaxValue.ToUnixTimeMilliseconds();

    internal static async Task<T> ReadAsync<T>(Stream stream, bool readLine, CancellationToken token)
    {
        byte[] buffer = new byte[1024];
        using var data = new MemoryStream();
        while (true)
        {
            var count = await stream.ReadAsync(buffer, token);
            if (count == 0)
            {
                if (readLine) throw new EndOfStreamException();
                break;
            }

            var newline = readLine ? Array.IndexOf(buffer, (byte)'\n', 0, count) : -1;
            var segment = newline < 0 ? count : newline;
            if (data.Length + segment > MessageLimit) throw new InvalidDataException("message_too_large");
            data.Write(buffer, 0, segment);
            if (newline >= 0) break;
        }

        return JsonSerializer.Deserialize<T>(data.GetBuffer().AsSpan(0, (int)data.Length), Json)
            ?? throw new InvalidDataException("invalid_message");
    }

    internal static async Task WriteLineAsync<T>(Stream stream, T payload, CancellationToken token)
    {
        var line = JsonSerializer.SerializeToUtf8Bytes(payload, Json);
        await stream.WriteAsync(line, token);
        await stream.WriteAsync("\n"u8.ToArray(), token);
        await stream.FlushAsync(token);
    }
}

internal sealed record DeviceProfile(string Origin, string DeviceToken);

internal static class DeviceProfiles
{
    private static readonly byte[] Entropy = "MMO Auto Review Remote Support device profile v1"u8.ToArray();
    private static readonly string Root = GetProfileRoot();
    private static readonly string ProfilePath = Path.Combine(Root, "profile.dpapi");
    private static readonly string PairingRequiredPath = Path.Combine(Root, "pairing-required");
    internal static string DiagnosticPath => Path.Combine(Root, "last-diagnostics.json");

    internal static bool IsPaired => File.Exists(ProfilePath) && !File.Exists(PairingRequiredPath);

    internal static DeviceProfile? Read()
    {
        if (!IsPaired) return null;

        try
        {
            using var stream = new FileStream(ProfilePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (stream.Length > SupportProtocol.MessageLimit) return null;
            byte[] encrypted = new byte[(int)stream.Length];
            stream.ReadExactly(encrypted);
            var bytes = ProtectedData.Unprotect(encrypted, Entropy, DataProtectionScope.CurrentUser);
            try
            {
                var profile = JsonSerializer.Deserialize<DeviceProfile>(bytes, SupportProtocol.Json);
                return profile is not null && SupportProtocol.ParseOrigin(profile.Origin) is not null
                    && SupportProtocol.IsBearer(profile.DeviceToken) ? profile : null;
            }
            finally
            {
                CryptographicOperations.ZeroMemory(bytes);
            }
        }
        catch (Exception error) when (error is CryptographicException or JsonException or FileNotFoundException)
        {
            return null;
        }
    }

    internal static void Save(DeviceProfile profile)
    {
        var plain = JsonSerializer.SerializeToUtf8Bytes(profile, SupportProtocol.Json);
        try
        {
            var ciphertext = ProtectedData.Protect(plain, Entropy, DataProtectionScope.CurrentUser);
            WriteAtomic(ProfilePath, ciphertext);
            File.Delete(PairingRequiredPath);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plain);
        }
    }

    internal static void RequirePairing() => WriteAtomic(PairingRequiredPath, []);

    private static string GetProfileRoot()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!Path.IsPathFullyQualified(localAppData)) throw new InvalidOperationException("missing_user_profile");
        return Path.Combine(localAppData, "MMO Auto Review", "Remote Support");
    }

    internal static void WriteAtomic(string path, byte[] content)
    {
        Directory.CreateDirectory(Root);
        var temp = Path.Combine(Root, $".{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(temp, content);
            File.Move(temp, path, true);
        }
        finally
        {
            File.Delete(temp);
        }
    }
}

internal sealed record RelayEnrollment(string DeviceId, string DeviceToken);
internal sealed record RelaySession(string SessionId, string SessionToken, long ExpiresAt);
internal sealed record RelayCommand(string Id, string Operation);
internal sealed record RelayPoll(RelayCommand? Command, long ExpiresAt);
internal sealed record RelayAcknowledgement(long ExpiresAt);

internal sealed class RelayRequestException(HttpStatusCode status) : Exception
{
    internal bool AccessDenied => status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden
        or HttpStatusCode.NotFound or HttpStatusCode.Gone;
}

internal sealed class RelayClient : IDisposable
{
    private readonly HttpClient client = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        ConnectTimeout = TimeSpan.FromSeconds(4),
        MaxResponseHeadersLength = 16,
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        UseCookies = false,
    });

    internal async Task<T> PostAsync<T>(
        Uri origin, string path, string? bearer, object payload, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, path))
        {
            Content = JsonContent.Create(payload, options: SupportProtocol.Json),
        };
        if (bearer is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);

        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        if (!response.IsSuccessStatusCode) throw new RelayRequestException(response.StatusCode);
        if (typeof(T) == typeof(bool)) return (T)(object)true;

        await using var content = await response.Content.ReadAsStreamAsync(timeout.Token);
        return await SupportProtocol.ReadAsync<T>(content, false, timeout.Token);
    }

    public void Dispose() => client.Dispose();
}
