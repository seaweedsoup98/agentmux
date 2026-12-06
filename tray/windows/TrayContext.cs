using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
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

        private readonly NotifyIcon _icon;
        private readonly ContextMenuStrip _menu;
        private readonly Timer _timer;
        private readonly ToolStripMenuItem _status, _detail, _agents, _usage, _dashboardItem, _refreshItem, _autostart;
        private readonly AgentMuxCli _cli;
        private readonly string _cliProblem;
        private readonly string _smokeLog;
        private readonly HashSet<string> _seenFailures = new HashSet<string>();
        private HashSet<string> _seenLogin = new HashSet<string>();
        private bool _refreshing, _pendingRefresh, _menuOpen, _firstSnapshot = true;
        private int _unacknowledgedFailures;
        private DateTime _lastUsageProbe = DateTime.MinValue;
        private DashboardForm _dashboard;
        private Form _dialog;

        public Dictionary<string, object> Snapshot { get; private set; }
        public string LastError { get; private set; }
        public AgentMuxCli Cli => _cli;
        public int ExitCode { get; private set; }
        public event Action SnapshotChanged;

        public TrayContext(string smokeLog)
        {
            _smokeLog = smokeLog;
            _cli = AgentMuxCli.Locate(out _cliProblem);

            _menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = true };
            _status = new ToolStripMenuItem("AgentMux: loading…") { Enabled = false, Font = new Font(SystemFonts.MenuFont, FontStyle.Bold) };
            _detail = new ToolStripMenuItem("") { Enabled = false, Visible = false };
            _agents = new ToolStripMenuItem("Agents");
            _usage = new ToolStripMenuItem("Usage");
            _dashboardItem = new ToolStripMenuItem("Open dashboard", null, (s, e) => ShowDashboard());
            _refreshItem = new ToolStripMenuItem("Refresh now", null, async (s, e) => await RefreshAsync());
            _autostart = new ToolStripMenuItem("Start with Windows", null, (s, e) => ToggleAutostart());
            var quit = new ToolStripMenuItem("Quit AgentMux tray", null, (s, e) => ExitThread());
            _menu.Items.AddRange(new ToolStripItem[] {
                _status, _detail, new ToolStripSeparator(), _agents, _usage, _dashboardItem, _refreshItem,
                new ToolStripSeparator(), _autostart, quit,
            });
            _menu.Opening += (s, e) =>
            {
                _menuOpen = true;
                _unacknowledgedFailures = 0;
                try { _autostart.Checked = Autostart.Enabled; } catch { _autostart.Enabled = false; }
                UpdateTimer();
                UpdateIcon();
                _ = RefreshAsync();
            };
            _menu.Closed += (s, e) => { _menuOpen = false; UpdateTimer(); };

            _icon = new NotifyIcon { ContextMenuStrip = _menu, Icon = TrayIcons.Offline, Text = "AgentMux", Visible = smokeLog == null };
            _icon.DoubleClick += (s, e) => ShowDashboard();
            _icon.BalloonTipClicked += (s, e) => ShowDashboard();

            _timer = new Timer { Interval = SlowMs };
            _timer.Tick += async (s, e) => await RefreshAsync();
            _timer.Start();

            BuildAgentsMenu();
            BuildUsageMenu();
            _ = StartAsync();
        }

        private async Task StartAsync()
        {
            await RefreshAsync();
            if (_smokeLog == null) return;
            var report = new StringBuilder(DescribeForSmoke());
            var windowsOk = true;
            // Open each window once, let it load, render it to a PNG next to the log, then close it.
            foreach (var (name, create) in new (string, Func<Form>)[] {
                ("dashboard", () => new DashboardForm(this)), ("register", () => new RegisterDialog(this)), ("settings", () => new SettingsDialog(this)) })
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
            if (_refreshing) { _pendingRefresh = true; return; }
            _refreshing = true;
            try
            {
                var dashboardOpen = _dashboard != null && !_dashboard.IsDisposed && _dashboard.Visible;
                var usage = forceUsage || (dashboardOpen && DateTime.UtcNow - _lastUsageProbe > TimeSpan.FromSeconds(60));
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
                SnapshotChanged?.Invoke();
            }
            finally { _refreshing = false; }
            if (_pendingRefresh)
            {
                _pendingRefresh = false;
                await RefreshAsync();
            }
        }

        private void UpdateTimer()
        {
            var fast = _menuOpen || (_dashboard != null && !_dashboard.IsDisposed && _dashboard.Visible);
            var interval = fast ? FastMs : SlowMs;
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

        /// <summary>Snapshot notes (broker, registry, host versions) and provider warnings (stale path overrides).</summary>
        public static List<string> Warnings(Dictionary<string, object> snapshot)
        {
            var list = new List<string>(J.Strings(snapshot, "notes"));
            foreach (var p in J.List(snapshot, "providers"))
                foreach (var w in J.Strings(p, "warnings")) list.Add(KindLabel(J.Str(p, "provider")) + ": " + w);
            return list;
        }

        // ------------------------------------------------------------------ menu

        private void Rebuild()
        {
            var summary = J.Obj(Snapshot, "summary");
            if (Snapshot == null)
            {
                _status.Text = "AgentMux unavailable";
                _detail.Text = J.Clip(LastError ?? "", 90);
                _detail.Visible = !string.IsNullOrEmpty(LastError);
            }
            else
            {
                var parts = new List<string>
                {
                    (int)(J.Num(summary, "running") ?? 0) + " running",
                    (int)(J.Num(summary, "queued") ?? 0) + " queued",
                };
                var awaiting = (int)(J.Num(summary, "awaitingPermission") ?? 0);
                if (awaiting > 0) parts.Add(awaiting + " awaiting permission");
                parts.Add((int)(J.Num(summary, "failedRecent") ?? 0) + " failed (24h)");
                _status.Text = "AgentMux: " + string.Join(" · ", parts);
                var login = J.Strings(summary, "loginRequired");
                var detail = new List<string>();
                if (login.Count > 0) detail.Add("Login required: " + string.Join(", ", login.Select(KindLabel)));
                if (LastError != null) detail.Add("Last refresh failed: " + J.Clip(LastError, 60));
                var warnings = Warnings(Snapshot);
                if (warnings.Count > 0) detail.Add("Warning: " + J.Clip(warnings[0], 70) + (warnings.Count > 1 ? " (+" + (warnings.Count - 1) + " more in Dashboard)" : ""));
                _detail.Text = string.Join(" · ", detail);
                _detail.Visible = detail.Count > 0;
            }
            var enabled = _cli != null;
            _agents.Enabled = _usage.Enabled = _dashboardItem.Enabled = _refreshItem.Enabled = enabled;
            BuildAgentsMenu();
            BuildUsageMenu();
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
                tip = "AgentMux: " + running + " running" + (awaiting > 0 ? ", " + awaiting + " waiting" : "") +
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

        private void BuildUsageMenu()
        {
            var items = new List<ToolStripItem>();
            foreach (var line in UsageLines(Snapshot)) items.Add(new ToolStripMenuItem(line) { Enabled = false });
            if (items.Count == 0) items.Add(new ToolStripMenuItem(Snapshot == null ? "Unavailable" : "No usage observed yet") { Enabled = false });
            items.Add(new ToolStripSeparator());
            items.Add(new ToolStripMenuItem("Probe quota now", null, async (s, e) => await RefreshAsync(true)));
            _usage.DropDownItems.Clear();
            _usage.DropDownItems.AddRange(items.ToArray());
        }

        public static string WindowLabel(Dictionary<string, object> window)
        {
            var minutes = J.Num(window, "durationMinutes");
            if (minutes.HasValue)
            {
                var m = minutes.Value;
                if (m >= 1440 && m % 1440 == 0) return (m / 1440) + "d";
                if (m >= 60 && m % 60 == 0) return (m / 60) + "h";
                return m + "m";
            }
            var name = J.Str(window, "window") ?? "";
            switch (name)
            {
                case "five_hour": return "5h";
                case "seven_day": return "7d";
                default: return name;
            }
        }

        private static IEnumerable<string> UsageLines(Dictionary<string, object> snapshot)
        {
            if (snapshot == null) yield break;
            var agents = J.List(snapshot, "agents");
            if (agents.Count > 0)
            {
                foreach (var agent in agents)
                {
                    var parts = new List<string>();
                    var quota = J.Obj(agent, "usage", "quota");
                    foreach (var w in J.List(quota, "windows").Take(4))
                    {
                        var used = J.Num(w, "usedPercent");
                        parts.Add(WindowLabel(w) + " " + (used.HasValue ? Math.Round(used.Value) + "%" : "?"));
                    }
                    var context = J.Obj(agent, "usage", "context");
                    if (context != null && J.Num(context, "percent").HasValue) parts.Add("context " + J.Num(context, "percent") + "%");
                    foreach (var cost in J.List(agent, "usage", "cost")) parts.Add(string.Format("{0:0.##} {1}", J.Num(cost, "amount") ?? 0, J.Str(cost, "currency")));
                    var fresh = J.Str(quota, "freshness");
                    if (parts.Count == 0 && J.Str(quota, "report") != null) parts.Add("native report available");
                    if (parts.Count == 0) parts.Add("no quota observed");
                    yield return (J.Str(agent, "label") ?? "") + ": " + string.Join(" · ", parts) + (fresh == "stale" ? " (stale)" : "");
                }
                yield break;
            }
            foreach (var p in J.List(snapshot, "providers"))
            {
                if (!J.Bool(p, "installed")) continue;
                var windows = J.List(p, "usage", "windows");
                var text = windows.Count == 0 ? "no quota observed" : string.Join(" · ", windows.Take(4).Select(w =>
                    WindowLabel(w) + " " + (J.Num(w, "usedPercent").HasValue ? Math.Round(J.Num(w, "usedPercent").Value) + "%" : "?")));
                yield return (J.Str(p, "label") ?? "") + ": " + text;
            }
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

        public void ShowDashboard()
        {
            if (_cli == null) return;
            if (_dashboard == null || _dashboard.IsDisposed)
            {
                _dashboard = new DashboardForm(this);
                _dashboard.VisibleChanged += (s, e) => { UpdateTimer(); if (_dashboard.Visible) _ = RefreshAsync(); };
                _dashboard.FormClosed += (s, e) => { _dashboard = null; UpdateTimer(); };
            }
            _unacknowledgedFailures = 0;
            UpdateIcon();
            _dashboard.Show();
            if (_dashboard.WindowState == FormWindowState.Minimized) _dashboard.WindowState = FormWindowState.Normal;
            _dashboard.Activate();
        }

        protected override void ExitThreadCore()
        {
            _timer.Stop();
            _icon.Visible = false;
            if (_dashboard != null && !_dashboard.IsDisposed) _dashboard.Close();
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
