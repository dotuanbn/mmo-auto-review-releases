namespace MmoRemoteSupport;

internal sealed class SupportLease(TimeProvider clock)
{
    internal static readonly TimeSpan IdleLimit = TimeSpan.FromHours(2);
    private long activityTimestamp = clock.GetTimestamp();
    private DateTimeOffset localDeadline = clock.GetUtcNow() + IdleLimit;
    private DateTimeOffset remoteDeadline = DateTimeOffset.MaxValue;

    internal long ExpiresAt => (localDeadline < remoteDeadline ? localDeadline : remoteDeadline).ToUnixTimeMilliseconds();

    internal bool Expired => clock.GetUtcNow().ToUnixTimeMilliseconds() >= ExpiresAt
        || clock.GetElapsedTime(activityTimestamp) >= IdleLimit;

    internal void CaptureRemoteDeadline(long expiresAt)
    {
        var deadline = DateTimeOffset.FromUnixTimeMilliseconds(expiresAt);
        if (deadline < remoteDeadline) remoteDeadline = deadline;
    }

    internal void ApplyAcknowledgedActivity(long expiresAt)
    {
        if (Expired) return;

        remoteDeadline = DateTimeOffset.FromUnixTimeMilliseconds(expiresAt);
        activityTimestamp = clock.GetTimestamp();
        localDeadline = clock.GetUtcNow() + IdleLimit;
    }
}
