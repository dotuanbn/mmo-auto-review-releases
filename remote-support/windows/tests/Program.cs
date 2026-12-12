using MmoRemoteSupport;

static void Assert(bool condition, string name)
{
    if (!condition) throw new InvalidOperationException(name);
    Console.WriteLine($"PASS {name}");
}

var clock = new TestClock();
var lease = new SupportLease(clock);
var initial = clock.GetUtcNow() + TimeSpan.FromHours(2);
Assert(lease.ExpiresAt == initial.ToUnixTimeMilliseconds(), "initial consent expires after exactly two hours");

clock.Advance(TimeSpan.FromHours(1));
lease.CaptureRemoteDeadline((initial + TimeSpan.FromHours(1)).ToUnixTimeMilliseconds());
Assert(lease.ExpiresAt == initial.ToUnixTimeMilliseconds(), "passive polling cannot extend local consent");

clock.Advance(TimeSpan.FromHours(1));
Assert(lease.Expired, "local consent expires without network activity");
lease.ApplyAcknowledgedActivity((clock.GetUtcNow() + TimeSpan.FromHours(2)).ToUnixTimeMilliseconds());
Assert(lease.Expired, "acknowledged result cannot revive expired consent");

clock = new TestClock();
lease = new SupportLease(clock);
clock.Advance(TimeSpan.FromMinutes(45));
var renewed = clock.GetUtcNow() + TimeSpan.FromHours(2);
lease.ApplyAcknowledgedActivity(renewed.ToUnixTimeMilliseconds());
Assert(lease.ExpiresAt == renewed.ToUnixTimeMilliseconds(), "completed authorized operation extends consent once");

var shortened = clock.GetUtcNow() + TimeSpan.FromMinutes(20);
lease.CaptureRemoteDeadline(shortened.ToUnixTimeMilliseconds());
clock.Advance(TimeSpan.FromMinutes(20));
Assert(lease.Expired && lease.ExpiresAt == shortened.ToUnixTimeMilliseconds(), "remote deadline may shorten consent");

clock = new TestClock();
lease = new SupportLease(clock);
clock.Advance(TimeSpan.FromHours(2));
clock.AdjustWallTime(TimeSpan.FromHours(-1));
Assert(lease.Expired, "setting the system clock back cannot prolong local consent");

file sealed class TestClock : TimeProvider
{
    private DateTimeOffset utc = new(2026, 12, 12, 5, 0, 0, TimeSpan.Zero);
    private long ticks;

    public override DateTimeOffset GetUtcNow() => utc;
    public override long GetTimestamp() => ticks;
    public override long TimestampFrequency => TimeSpan.TicksPerSecond;

    internal void Advance(TimeSpan time)
    {
        ticks += time.Ticks;
        utc += time;
    }

    internal void AdjustWallTime(TimeSpan time) => utc += time;
}
