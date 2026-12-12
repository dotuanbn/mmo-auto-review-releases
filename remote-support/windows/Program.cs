using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace MmoRemoteSupport;

internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        if (args.Length != 1) return 0;

        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User?.Value;
        if (sid is null) return 1;

        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sid)))[..24].ToLowerInvariant();
        var pipeName = $"mmo-auto-review-remote-support-{key}";
        if (args[0] == "--stop-for-maintenance") return MaintenanceStop.Run(pipeName, sid);
        if (!Environment.UserInteractive || !string.Equals(args[0], key, StringComparison.Ordinal)) return 0;

        using var instance = new Mutex(true, $@"Local\MmoAutoReviewSupport-{key}", out var ownsInstance);
        if (!ownsInstance) return 0;

        ApplicationConfiguration.Initialize();
        using var agent = new SupportAgent();
        using var tray = new SupportTray(agent);
        var worker = Task.Run(() => RunAgentAsync(agent, tray, pipeName));
        Application.Run(tray);
        agent.Stop();
        try
        {
            worker.Wait(TimeSpan.FromSeconds(2));
        }
        catch (AggregateException)
        {
            // The tray is already closing; do not display or log relay exceptions.
        }
        return 0;
    }

    private static async Task RunAgentAsync(SupportAgent agent, SupportTray tray, string pipeName)
    {
        try
        {
            await agent.RunAsync(pipeName);
        }
        finally
        {
            tray.SignalFinished();
        }
    }
}

internal sealed class SupportTray : ApplicationContext
{
    private readonly Control dispatcher = new();
    private readonly NotifyIcon icon;
    private readonly ContextMenuStrip menu = new();
    private readonly ToolStripMenuItem statusItem;
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 1000 };

    internal SupportTray(SupportAgent agent)
    {
        // Create a dispatcher on the interactive Windows thread before starting the worker.
        _ = dispatcher.Handle;
        statusItem = new ToolStripMenuItem("MMO Auto Review") { Enabled = false };
        menu.Items.Add(statusItem);
        menu.Items.Add("Dừng hỗ trợ / Stop support", null, (_, _) => agent.Stop());
        icon = new NotifyIcon
        {
            Icon = SystemIcons.Information,
            Text = "MMO Auto Review — Hỗ trợ từ xa",
            ContextMenuStrip = menu,
        };
        timer.Tick += (_, _) =>
        {
            var state = agent.GetState();
            icon.Visible = state.Active;
            if (state.ExpiresAt is long expiresAt)
            {
                var localTime = DateTimeOffset.FromUnixTimeMilliseconds(expiresAt).ToLocalTime();
                statusItem.Text = $"Hỗ trợ từ xa đến / Support until {localTime:HH:mm}";
            }
        };
        timer.Start();
    }

    internal void SignalFinished()
    {
        try
        {
            dispatcher.BeginInvoke(ExitThread);
        }
        catch (InvalidOperationException)
        {
            // The interactive session may already be closing.
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            timer.Dispose();
            icon.Dispose();
            menu.Dispose();
            dispatcher.Dispose();
        }
        base.Dispose(disposing);
    }
}
