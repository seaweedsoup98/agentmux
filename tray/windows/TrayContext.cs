using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    internal sealed class TrayContext : ApplicationContext
    {
        private const int FastMs = 15000;
        private const int SlowMs = 60000;
        private static readonly TimeSpan PeriodicUsageInterval = TimeSpan.FromMinutes(5);
        private static readonly TimeSpan MenuUsageInterval = TimeSpan.FromMinutes(2);
        private static readonly TimeSpan StaleAge = TimeSpan.FromMinutes(10);

        private readonly NotifyIcon _icon;
        private readonly ContextMenuStrip _menu;
        private readonly Timer _timer;
        private readonly Font _boldFont = new Font(SystemFonts.MenuFont, FontStyle.Bold);
        private readonly ToolStripMenuItem _agents, _refreshItem, _autostart, _quit;
        private readonly AgentMuxCli _cli;
        private readonly string _cliProblem;
        private readonly string _smokeLog;
        private readonly HashSet<string> _seenFailures = new HashSet<string>();
        private HashSet<string> _seenLogin = new HashSet<string>();
        private bool _refreshing, _pendingRefresh, _pendingUsage, _menuOpen, _firstSnapshot = true;
        private int _unacknowledgedFailures;
        private DateTime _lastUsageProbe = DateTime.MinValue;
        private Form _dialog;

        public Dictionary<string, object> Snapshot { get; private set; }
        public string LastError { get; private set; }
        public AgentMuxCli Cli => _cli;
        public int ExitCode { get; private set; }

        public TrayContext(string smokeLog)
        {
            _smokeLog = smokeLog;
            _cli = AgentMuxCli.Locate(out _cliProblem);

            _menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = true };
            _agents = new ToolStripMenuItem("Agents");
            _refreshItem = new ToolStripMenuItem("Refresh quota", null, async (s, e) => await RefreshAsync(true));
            _autostart = new ToolStripMenuItem("Start with Windows", null, (s, e) => ToggleAutostart());
            _quit = new ToolStripMenuItem("Quit", null, (s, e) => ExitThread());
            _menu.Opening += (s, e) =>
            {
                _menuOpen = true;
                _unacknowledgedFailures = 0;
                try { _autostart.Checked = Autostart.Enabled; } catch { _autostart.Enabled = false; }
                UpdateTimer();
                UpdateIcon();
                _ = RefreshAsync(DateTime.UtcNow - _lastUsageProbe >= MenuUsageInterval);
            };
            _menu.Closed += (s, e) => { _menuOpen = false; UpdateTimer(); };

            _icon = new NotifyIcon { ContextMenuStrip = _menu, Icon = TrayIcons.Offline, Text = "AgentMux", Visible = smokeLog == null };

            _timer = new Timer { Interval = SlowMs };
            _timer.Tick += async (s, e) => await RefreshAsync();
            _timer.Start();

            Rebuild();
            _ = StartAsync();
        }

        private async Task StartAsync()
        {
            await RefreshAsync(true);
            if (_smokeLog == null) return;
            var report = new StringBuilder(DescribeForSmoke());
            var windowsOk = true;
            foreach (var (name, create) in new (string, Func<Form>)[] {
                ("register", () => new RegisterDialog(this)), ("settings", () => new SettingsDialog(this)) })
            {
                try
                {
                    using (var form = create())
                    {
                        form.StartPosition = FormStartPosition.Manual;
                        form.Location = new Point(-32000, -32000);
                        form.ShowInTaskbar = false;
                        form.Show();
                        await Task.Delay(name == "register" ? 4000 : 2500);
                        using (var bitmap = new Bitmap(form.Width, form.Height))
                        {
                            form.DrawToBitmap(bitmap, new Rectangle(Point.Empty, form.Size));
                            bitmap.Save(_smokeLog + "." + name + ".png", System.Drawing.Imaging.ImageFormat.Png);
                        }
                        report.AppendLine("window " + name + " ok " + form.ClientSize.Width + "x" + form.ClientSize.Height);
                        form.Close();
                    }
                }
                catch (Exception error)
                {
                    windowsOk = false;
                    report.AppendLine("window " + name + " FAILED: " + error);
                }
            }
            try { File.WriteAllText(_smokeLog, report.ToString(), new UTF8Encoding(false)); }
            catch { /* the exit code still reports the result */ }
            ExitCode = Snapshot != null && windowsOk ? 0 : 1;
            ExitThread();
        }

        private string DescribeForSmoke()
        {
            var sb = new StringBuilder();
            sb.AppendLine("cli=" + (_cli?.Description ?? "(none) " + _cliProblem));
            sb.AppendLine("snapshot=" + (Snapshot != null ? "ok" : "failed"));
            if (LastError != null) sb.AppendLine("error=" + LastError);
            sb.AppendLine("tooltip=" + _icon.Text);
            void Walk(ToolStripItemCollection items, string indent)
            {
                foreach (ToolStripItem item in items)
                {
                    if (item is ToolStripSeparator) { sb.AppendLine(indent + "----"); continue; }
                    if (!item.Available && !(item is ToolStripMenuItem m0 && m0.Visible)) continue;
                    var m = item as ToolStripMenuItem;
                    sb.AppendLine(indent + (m != null && m.Checked ? "[x] " : "") + item.Text + (item.Enabled ? "" : " (disabled)"));
                    if (m != null && m.HasDropDownItems) Walk(m.DropDownItems, indent + "  ");
                }
            }
            Walk(_menu.Items, "");
            return sb.ToString();
        }

        // ------------------------------------------------------------------ refresh

        public async Task RefreshAsync(bool forceUsage = false)
        {
            if (_cli == null)
            {
                LastError = _cliProblem;
                Rebuild();
                return;
            }
            if (_refreshing) { _pendingRefresh = true; _pendingUsage |= forceUsage; return; }
            _refreshing = true;
            try
            {
                var usage = forceUsage || DateTime.UtcNow - _lastUsageProbe >= PeriodicUsageInterval;
                if (usage) _lastUsageProbe = DateTime.UtcNow;
                var result = await _cli.RunAsync(TimeSpan.FromSeconds(usage ? 120 : 60), "tray-snapshot", "--json", usage ? "--usage" : null);
                if (result.Ok)
                {
                    Snapshot = result.Json;
                    LastError = null;
                    Notify(result.Json);
                }
                else LastError = result.ErrorMessage;
                Rebuild();
            }
            finally { _refreshing = false; }
            if (_pendingRefresh)
            {
                var nextUsage = _pendingUsage;
                _pendingRefresh = _pendingUsage = false;
                await RefreshAsync(nextUsage);
            }
        }

        private void UpdateTimer()
        {
            var interval = _menuOpen ? FastMs : SlowMs;
            if (_timer.Interval != interval) _timer.Interval = interval;
        }

        private void Notify(Dictionary<string, object> snapshot)
        {
            var fresh = new List<Dictionary<string, object>>();
            foreach (var failure in J.List(snapshot, "failures"))
            {
                var id = J.Str(failure, "id");
                if (id != null && _seenFailures.Add(id)) fresh.Add(failure);
            }
            var login = new HashSet<string>(J.Strings(snapshot, "summary", "loginRequired"));
            var newLogin = login.Where(k => !_seenLogin.Contains(k)).ToList();
            _seenLogin = login;
            var first = _firstSnapshot;
            _firstSnapshot = false;

            if (newLogin.Count > 0)
            {
                var names = newLogin.Select(KindLabel).ToList();
                var hints = J.List(snapshot, "providers").Where(p => newLogin.Contains(J.Str(p, "provider")))
                    .Select(p => J.Str(p, "loginHint")).Where(h => !string.IsNullOrEmpty(h)).ToList();
                Balloon("Login required: " + string.Join(", ", names),
                    hints.Count > 0 ? string.Join("\n", hints) : "Sign in to the native CLI, then recover blocked jobs.", ToolTipIcon.Warning);
            }
            if (first || fresh.Count == 0) return;
            _unacknowledgedFailures += fresh.Count;
            var head = fresh[0];
            var who = J.Str(head, "agentName") ?? KindLabel(J.Str(head, "provider") ?? "agent");
            var text = fresh.Count == 1
                ? who + " job " + J.Str(head, "id") + " " + J.Str(head, "status") + ": " + J.Clip(J.Str(head, "error") ?? J.Str(head, "failureCode") ?? "no detail", 180)
                : fresh.Count + " jobs failed. Latest: " + who + " " + J.Clip(J.Str(head, "error") ?? "", 140);
            Balloon(fresh.Count == 1 ? "AgentMux job failed" : "AgentMux jobs failed", text, ToolTipIcon.Error);
        }

        private void Balloon(string title, string text, ToolTipIcon icon)
        {
            if (_smokeLog != null) return;
            _icon.ShowBalloonTip(10000, title, string.IsNullOrEmpty(text) ? " " : J.Clip(text, 250), icon);
        }

        public static string KindLabel(string kind)
        {
            switch (kind)
            {
                case "antigravity": return "Antigravity";
                case "codex": return "Codex";
                case "claude": return "Claude Code";
                default: return kind ?? "";
            }
        }

        private static string ShortLabel(string kind) => kind == "antigravity" ? "AGY" : KindLabel(kind);

        /// <summary>Snapshot notes (broker, registry, host versions) and provider warnings (stale path overrides).</summary>
        public static List<string> Warnings(Dictionary<string, object> snapshot)
        {
            var list = new List<string>(J.Strings(snapshot, "notes"));
            foreach (var p in J.List(snapshot, "providers"))
                foreach (var w in J.Strings(p, "warnings")) list.Add(KindLabel(J.Str(p, "provider")) + ": " + w);
            return list;
        }

        // ------------------------------------------------------------------ menu

        private static ToolStripMenuItem WarningItem(string display, string fullText)
        {
            var item = new ToolStripMenuItem(display) { ForeColor = SystemColors.GrayText, ToolTipText = "Click to copy full message" };
            item.Click += (s, e) => { try { if (!string.IsNullOrEmpty(fullText)) Clipboard.SetText(fullText); } catch { } };
            return item;
        }

        private void Rebuild()
        {
            var items = new List<ToolStripItem>();
            var summary = J.Obj(Snapshot, "summary");
            string statusText;
            if (Snapshot == null) statusText = "AgentMux unavailable";
            else
            {
                var running = (int)(J.Num(summary, "running") ?? 0);
                statusText = running > 0 ? "AgentMux · " + running + " running" : "AgentMux · idle";
            }
            items.Add(new ToolStripMenuItem(statusText) { Enabled = false, Font = _boldFont });

            var warnings = Snapshot != null ? Warnings(Snapshot) : new List<string>();
            if (Snapshot != null)
            {
                var login = J.Strings(summary, "loginRequired");
                if (login.Count > 0) warnings.Insert(0, "Login required: " + string.Join(", ", login.Select(KindLabel)));
            }
            if (!string.IsNullOrEmpty(LastError)) warnings.Insert(0, Snapshot == null ? LastError : "Last refresh failed: " + LastError);
            foreach (var w in warnings.Take(3)) items.Add(WarningItem("⚠ " + J.Clip(w, 88), w));
            if (warnings.Count > 3) items.Add(WarningItem("+" + (warnings.Count - 3) + " more", string.Join(Environment.NewLine, warnings)));

            var failures = J.List(Snapshot, "failures");
            if (failures.Count > 0)
            {
                var head = failures[0];
                var who = J.Str(head, "agentName") ?? ShortLabel(J.Str(head, "provider") ?? "agent");
                var detail = J.Str(head, "error") ?? J.Str(head, "failureCode") ?? "failed";
                var prefix = failures.Count == 1 ? "1 failed job (24h): " : failures.Count + " failed jobs (24h): ";
                var full = string.Join(Environment.NewLine, failures.Select(f =>
                    (J.Str(f, "agentName") ?? ShortLabel(J.Str(f, "provider") ?? "agent")) + " " + J.Str(f, "id") + ": " + (J.Str(f, "error") ?? J.Str(f, "failureCode") ?? "failed")));
                items.Add(WarningItem("⚠ " + J.Clip(prefix + who + " — " + detail, 88), full));
            }

            if (Snapshot != null)
            {
                var quotaLines = QuotaLines(Snapshot).ToList();
                if (quotaLines.Count > 0)
                {
                    items.Add(new ToolStripSeparator());
                    foreach (var line in quotaLines) items.Add(new ToolStripMenuItem(line) { Enabled = false });
                }

                var active = J.List(Snapshot, "sessions").Where(s => J.Bool(s, "active") || J.Str(s, "status") == "running").Take(5).ToList();
                if (active.Count > 0)
                {
                    items.Add(new ToolStripSeparator());
                    foreach (var s in active) items.Add(new ToolStripMenuItem(SessionLine(s)) { Enabled = false });
                }
            }

            items.Add(new ToolStripSeparator());
            var enabled = _cli != null;
            _agents.Enabled = _refreshItem.Enabled = enabled;
            BuildAgentsMenu();
            items.Add(_agents);
            items.Add(_refreshItem);
            items.Add(_autostart);
            items.Add(_quit);

            _menu.SuspendLayout();
            _menu.Items.Clear();
            _menu.Items.AddRange(items.ToArray());
            _menu.ResumeLayout();
            UpdateIcon();
        }

        private void UpdateIcon()
        {
            var summary = J.Obj(Snapshot, "summary");
            Icon icon;
            string tip;
            if (Snapshot == null) { icon = TrayIcons.Offline; tip = "AgentMux: unavailable"; }
            else
            {
                var running = (int)(J.Num(summary, "running") ?? 0);
                var awaiting = (int)(J.Num(summary, "awaitingPermission") ?? 0);
                var login = J.Strings(summary, "loginRequired").Count;
                if (_unacknowledgedFailures > 0) icon = TrayIcons.Error;
                else if (login > 0 || awaiting > 0 || Warnings(Snapshot).Count > 0) icon = TrayIcons.Attention;
                else if (running > 0) icon = TrayIcons.Busy;
                else icon = TrayIcons.Ok;
                tip = "AgentMux: " + (running > 0 ? running + " running" : "idle") +
                      (awaiting > 0 ? ", " + awaiting + " waiting" : "") +
                      (_unacknowledgedFailures > 0 ? ", " + _unacknowledgedFailures + " new failure(s)" : "") +
                      (login > 0 ? ", login required" : "");
            }
            if (_icon.Icon != icon) _icon.Icon = icon;
            _icon.Text = J.Clip(tip, 63);
        }

        private void BuildAgentsMenu()
        {
            var items = new List<ToolStripItem>();
            var agents = J.List(Snapshot, "agents");
            foreach (var agent in agents)
            {
                var kind = J.Str(agent, "kind");
                var label = J.Str(agent, "label") ?? KindLabel(kind);
                var model = J.Str(agent, "defaults", "modelName") ?? J.Str(agent, "defaults", "model") ?? "no default";
                var thought = J.Str(agent, "defaults", "thoughtLevel");
                var flags = "";
                if (J.Get(agent, "health") is Dictionary<string, object> health)
                {
                    if (!J.Bool(health, "installed")) flags = "  (not installed)";
                    else if (J.Bool(health, "loginRequired")) flags = "  (login required)";
                }
                var isEnabled = J.Bool(agent, "enabled");
                var item = new ToolStripMenuItem(label + " — " + model + (thought != null ? " · " + thought : "") + flags)
                {
                    Checked = isEnabled,
                    ToolTipText = isEnabled ? "Enabled. Click to disable." : "Disabled. Click to enable.",
                };
                item.Click += async (s, e) => await RunAgentAction(isEnabled ? "disable" : "enable", kind);
                items.Add(item);
            }
            if (agents.Count == 0) items.Add(new ToolStripMenuItem("No agents registered") { Enabled = false });
            items.Add(new ToolStripSeparator());
            items.Add(new ToolStripMenuItem("Register agent…", null, (s, e) => ShowDialog(() => new RegisterDialog(this))));
            items.Add(new ToolStripMenuItem("Agent settings…", null, (s, e) => ShowDialog(() => new SettingsDialog(this))) { Enabled = agents.Count > 0 });
            items.Add(new ToolStripMenuItem("Refresh (re-check catalogs)", null, async (s, e) => await RecheckCatalogs()) { Enabled = agents.Count > 0 });
            _agents.DropDownItems.Clear();
            _agents.DropDownItems.AddRange(items.ToArray());
        }

        public static string WindowLabel(Dictionary<string, object> window)
        {
            var name = J.Str(window, "window") ?? "";
            switch (name)
            {
                case "five_hour": return "5h";
                case "seven_day": return "7d";
                case "weekly": return "weekly";
                case "monthly": return "monthly";
                case "daily": return "daily";
            }
            var minutes = J.Num(window, "durationMinutes");
            if (minutes.HasValue)
            {
                var m = (int)Math.Round(minutes.Value);
                if (m >= 28 * 1440) return "monthly";
                if (m == 10080) return "7d";
                if (m == 300) return "5h";
                if (m >= 1440 && m % 1440 == 0) return (m / 1440) + "d";
                if (m >= 60 && m % 60 == 0) return (m / 60) + "h";
                return m + "m";
            }
            return name;
        }

        private static IEnumerable<string> QuotaLines(Dictionary<string, object> snapshot)
        {
            var registered = new HashSet<string>(J.List(snapshot, "agents").Select(a => J.Str(a, "kind")).Where(k => k != null));
            foreach (var p in J.List(snapshot, "providers"))
            {
                var kind = J.Str(p, "provider");
                if (kind == null) continue;
                var installed = J.Bool(p, "installed");
                if (!installed && !registered.Contains(kind)) continue;
                yield return FormatQuotaLine(kind, installed, J.Bool(p, "loginRequired"), J.Obj(p, "usage"));
            }
        }

        private static string FormatQuotaLine(string kind, bool installed, bool loginRequired, Dictionary<string, object> quota)
        {
            var label = ShortLabel(kind);
            if (!installed) return label + " — not installed";
            if (loginRequired) return label + " — login required";

            var allWindows = J.List(quota, "windows");
            var selected = SelectPools(allWindows)
                .OrderBy(w => J.Num(w, "durationMinutes") ?? double.MaxValue)
                .ToList();

            var parts = new List<string>();
            // Show when the tightest window resets: that is the one the user runs into first.
            string resetText = null;
            var tightest = int.MaxValue;
            foreach (var w in selected.Take(3))
            {
                var used = J.Num(w, "usedPercent");
                if (!used.HasValue) continue;
                var left = Math.Max(0, Math.Min(100, (int)Math.Round(100 - used.Value)));
                parts.Add(WindowLabel(w) + " " + left + "% left");
                var formattedReset = FormatReset(J.Str(w, "resetsAt"));
                if (formattedReset != null && left < tightest) { tightest = left; resetText = formattedReset; }
            }

            if (parts.Count == 0)
            {
                if (J.Str(quota, "report") != null) return label + " — usage unparsed";
                return kind == "claude"
                    ? label + " — quota appears after a Claude worker runs (or via the statusline feed)"
                    : label + " — no quota observed";
            }

            var text = label + " — " + string.Join(" · ", parts);
            if (resetText != null) text += " · resets " + resetText;
            var observedAt = ParseUtc(J.Str(quota, "observedAt"));
            if (observedAt.HasValue)
            {
                var age = DateTime.UtcNow - observedAt.Value;
                if (age > StaleAge) text += " (seen " + CompactSpan(age) + " ago)";
            }
            return text;
        }

        private static List<Dictionary<string, object>> SelectPools(List<Dictionary<string, object>> windows)
        {
            if (windows.Count == 0) return windows;
            var groups = windows.GroupBy(w => J.Str(w, "pool") ?? "").ToList();
            if (groups.Count <= 1) return windows;
            var used = groups.Where(g => g.Any(w => (J.Num(w, "usedPercent") ?? 0) > 0)).ToList();
            return (used.Count > 0 ? used : groups.Take(1)).SelectMany(g => g).ToList();
        }

        private static string SessionLine(Dictionary<string, object> session)
        {
            var who = ShortLabel(J.Str(session, "provider"));
            var name = J.Clip(J.Str(session, "name") ?? J.Str(session, "id") ?? "worker", 28);
            var activity = J.Clip(J.Str(session, "activity", "label") ?? J.Str(session, "state") ?? "running", 32);
            var started = ParseUtc(J.Str(session, "startedAt") ?? J.Str(session, "updatedAt"));
            var age = started.HasValue ? CompactSpan(DateTime.UtcNow - started.Value) : null;
            return who + " · " + name + " · " + activity + (age != null ? " · " + age : "");
        }

        private static DateTime? ParseUtc(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return null;
            return DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var utc) ? utc : (DateTime?)null;
        }

        private static string FormatReset(string iso)
        {
            var utc = ParseUtc(iso);
            if (!utc.HasValue || utc.Value <= DateTime.UtcNow) return null;
            var local = utc.Value.ToLocalTime();
            return local.Date == DateTime.Today ? local.ToString("HH:mm", CultureInfo.InvariantCulture) : local.ToString("MMM d", CultureInfo.InvariantCulture);
        }

        private static string CompactSpan(TimeSpan span)
        {
            if (span.TotalSeconds < 0) span = TimeSpan.Zero;
            if (span.TotalMinutes < 1) return (int)span.TotalSeconds + "s";
            if (span.TotalHours < 1) return (int)span.TotalMinutes + "m";
            if (span.TotalDays < 1) return (int)span.TotalHours + "h";
            return (int)span.TotalDays + "d";
        }

        // ------------------------------------------------------------------ actions

        public async Task<CliResult> RunAgentAction(string action, string kind)
        {
            var result = await _cli.RunAsync(action == "refresh" ? TimeSpan.FromSeconds(120) : TimeSpan.FromSeconds(60), "agents", action, kind, "--json");
            if (!result.Ok) MessageBox.Show(result.ErrorMessage, "AgentMux: " + action + " " + KindLabel(kind), MessageBoxButtons.OK, MessageBoxIcon.Warning);
            await RefreshAsync();
            return result;
        }

        private async Task RecheckCatalogs()
        {
            var problems = new List<string>();
            foreach (var agent in J.List(Snapshot, "agents"))
            {
                var kind = J.Str(agent, "kind");
                var result = await _cli.RunAsync(TimeSpan.FromSeconds(120), "agents", "refresh", kind, "--json");
                if (!result.Ok) problems.Add(KindLabel(kind) + ": " + result.ErrorMessage);
                else if (!J.Bool(result.Json, "defaultsValid", "model") || !J.Bool(result.Json, "defaultsValid", "thoughtLevel"))
                    problems.Add(KindLabel(kind) + ": the default model or thought level is no longer offered; open Agent settings.");
            }
            await RefreshAsync();
            if (problems.Count > 0) Balloon("Catalog re-check", string.Join("\n", problems), ToolTipIcon.Warning);
            else Balloon("Catalog re-check", "Agent catalogs are up to date.", ToolTipIcon.Info);
        }

        private void ToggleAutostart()
        {
            try { Autostart.Set(!Autostart.Enabled); _autostart.Checked = Autostart.Enabled; }
            catch (Exception error) { MessageBox.Show(error.Message, "AgentMux tray", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        }

        private void ShowDialog(Func<Form> create)
        {
            if (_cli == null) return;
            if (_dialog != null && !_dialog.IsDisposed) { _dialog.Activate(); return; }
            _dialog = create();
            _dialog.FormClosed += async (s, e) => { _dialog = null; await RefreshAsync(); };
            _dialog.Show();
            _dialog.Activate();
        }

        protected override void ExitThreadCore()
        {
            _timer.Stop();
            _icon.Visible = false;
            if (_dialog != null && !_dialog.IsDisposed) _dialog.Close();
            base.ExitThreadCore();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _timer.Dispose();
                _icon.Dispose();
                _menu.Dispose();
                _boldFont.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>Status icons drawn at startup (no resource files).</summary>
    internal static class TrayIcons
    {
        public static readonly Icon Ok = Make(Color.FromArgb(46, 160, 67));
        public static readonly Icon Busy = Make(Color.FromArgb(31, 111, 235));
        public static readonly Icon Attention = Make(Color.FromArgb(210, 153, 34));
        public static readonly Icon Error = Make(Color.FromArgb(207, 34, 46));
        public static readonly Icon Offline = Make(Color.FromArgb(110, 118, 129));

        private static Icon Make(Color color)
        {
            var size = SystemInformation.SmallIconSize;
            using (var bitmap = new Bitmap(size.Width, size.Height))
            {
                using (var g = Graphics.FromImage(bitmap))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(Color.Transparent);
                    using (var brush = new SolidBrush(color)) g.FillEllipse(brush, 0, 0, size.Width - 1, size.Height - 1);
                    using (var font = new Font("Segoe UI", size.Height * 0.48f, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (var format = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                        g.DrawString("A", font, Brushes.White, new RectangleF(0, 0, size.Width, size.Height + 1), format);
                }
                return Icon.FromHandle(bitmap.GetHicon());
            }
        }
    }
}
