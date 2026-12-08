using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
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
        private static readonly MethodInfo ShowContextMenuMethod = typeof(NotifyIcon).GetMethod(
            "ShowContextMenu",
            BindingFlags.Instance | BindingFlags.NonPublic);

        private readonly NotifyIcon _icon;
        private readonly TrayMenuView _menuView;
        private readonly DialogHost _dialogs;
        private readonly Timer _timer;
        private readonly AgentMuxCli _cli;
        private readonly string _cliProblem;
        private readonly string _configWarning;
        private readonly string _smokeLog;
        private readonly HashSet<string> _seenFailures = new HashSet<string>();
        private HashSet<string> _seenLogin = new HashSet<string>();
        private bool _firstSnapshotPending = true;
        private bool _firstNotifyBaseline = true;
        private bool _refreshing, _pendingRefresh, _pendingUsage, _refreshAllRunning;
        private int _unacknowledgedFailures;
        private DateTime _lastUsageProbe = DateTime.MinValue;

        public TrayModel Model { get; private set; }
        public Dictionary<string, object> Snapshot { get; private set; }
        public string LastError { get; private set; }
        public AgentMuxCli Cli => _cli;
        public int ExitCode { get; private set; }

        public TrayContext(string smokeLog)
        {
            _smokeLog = smokeLog;
            _cli = AgentMuxCli.Locate(out _cliProblem, out _configWarning);

            _dialogs = new DialogHost();
            _dialogs.ActiveDialogChanged += (s, e) => SyncView();

            _menuView = new TrayMenuView
            {
                OnWarningClick = w => _dialogs.ShowDetails(w.Title, w.Heading, w.FullText, MessageBoxIcon.Warning),
                OnAgentSetEnabled = async (kind, enable) => await SetAgentEnabledAsync(kind, enable),
                OnRegisterClick = () => OpenTrayDialog("register", "Register agent", () => new RegisterDialog(this)),
                OnSettingsClick = () => OpenTrayDialog("settings", "Agent settings", () => new SettingsDialog(this)),
                OnRefreshClick = async () => await RefreshAllAsync(),
                OnAutostartClick = ToggleAutostart,
                OnQuitClick = () => ExitThread(),
                OnOpening = () =>
                {
                    _unacknowledgedFailures = 0;
                    SyncAutostartInMenu();
                    SyncView();
                    _ = RefreshAsync(DateTime.UtcNow - _lastUsageProbe >= MenuUsageInterval);
                },
                OnClosed = () => UpdateTimer(),
            };

            _icon = new NotifyIcon
            {
                ContextMenuStrip = _menuView.Menu,
                Icon = TrayIcons.Normal,
                Text = "AgentMux: Checking…",
                Visible = smokeLog == null,
            };
            _icon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) ShowTrayMenu();
            };

            _timer = new Timer { Interval = SlowMs };
            _timer.Tick += async (s, e) => await RefreshAsync();
            _timer.Start();

            SyncAutostartInMenu();
            SyncView();
            _ = StartAsync();
        }

        private void ShowTrayMenu()
        {
            try
            {
                if (ShowContextMenuMethod != null)
                {
                    ShowContextMenuMethod.Invoke(_icon, null);
                    return;
                }
            }
            catch { /* fall back to Cursor.Position below */ }

            _menuView.Menu.Show(Cursor.Position);
        }

        private async Task StartAsync()
        {
            if (_cli == null)
            {
                _firstSnapshotPending = false;
                LastError = _cliProblem;
                SyncView();
                Balloon("AgentMux unavailable", _cliProblem, ToolTipIcon.Warning);
            }
            else
            {
                if (!string.IsNullOrEmpty(_configWarning))
                    Balloon("AgentMux configuration problem", _configWarning, ToolTipIcon.Warning);
                await RefreshAsync(true);
            }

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
                    if (item is ToolStripSeparator)
                    {
                        if (item.Available) sb.AppendLine(indent + "----");
                        continue;
                    }
                    if (!item.Available && !(item is ToolStripMenuItem m0 && m0.Visible)) continue;
                    var m = item as ToolStripMenuItem;
                    sb.AppendLine(indent + (m != null && m.Checked ? "[x] " : "") + item.Text + (item.Enabled ? "" : " (disabled)"));
                    if (m != null && m.HasDropDownItems) Walk(m.DropDownItems, indent + "  ");
                }
            }
            Walk(_menuView.Menu.Items, "");
            return sb.ToString();
        }

        // ------------------------------------------------------------------ refresh

        public async Task RefreshAsync(bool forceUsage = false)
        {
            if (_cli == null)
            {
                _firstSnapshotPending = false;
                LastError = _cliProblem;
                SyncView();
                return;
            }
            if (_refreshing) { _pendingRefresh = true; _pendingUsage |= forceUsage; return; }
            _refreshing = true;
            try
            {
                var usage = forceUsage || DateTime.UtcNow - _lastUsageProbe >= PeriodicUsageInterval;
                if (usage) _lastUsageProbe = DateTime.UtcNow;
                var result = await _cli.RunAsync(TimeSpan.FromSeconds(usage ? 120 : 60), "tray-snapshot", "--json", usage ? "--usage" : null);
                _firstSnapshotPending = false;
                if (result.Ok)
                {
                    Snapshot = result.Json;
                    LastError = null;
                    Notify(result.Json);
                }
                else LastError = result.ErrorMessage;
                SyncView();
            }
            finally { _refreshing = false; }
            if (_pendingRefresh)
            {
                var nextUsage = _pendingUsage;
                _pendingRefresh = _pendingUsage = false;
                await RefreshAsync(nextUsage);
            }
        }

        private void SyncView()
        {
            var model = TrayModel.Build(
                _firstSnapshotPending,
                _cli != null,
                Snapshot,
                LastError,
                _cli != null ? _configWarning : null,
                _unacknowledgedFailures,
                _dialogs.ActiveDialogKind,
                _dialogs.ActiveDialogName,
                _refreshAllRunning);
            Model = model;

            var icon = ResolveIcon(model.IconState);
            if (_icon.Icon != icon) _icon.Icon = icon;
            if (!string.Equals(_icon.Text, model.TooltipText, StringComparison.Ordinal))
                _icon.Text = model.TooltipText;

            _menuView.Update(model);
            UpdateTimer();
        }

        private static Icon ResolveIcon(TrayIconState state)
        {
            switch (state)
            {
                case TrayIconState.Normal: return TrayIcons.Normal;
                case TrayIconState.Ok: return TrayIcons.Ok;
                case TrayIconState.Busy: return TrayIcons.Busy;
                case TrayIconState.Attention: return TrayIcons.Attention;
                case TrayIconState.Error: return TrayIcons.Error;
                default: return TrayIcons.Offline;
            }
        }

        private void UpdateTimer()
        {
            var running = Model != null ? Model.RunningCount : 0;
            var interval = running > 0 ? FastMs : SlowMs;
            if (_timer.Interval != interval) _timer.Interval = interval;
        }

        private void SyncAutostartInMenu()
        {
            try { _menuView.SyncAutostart(Autostart.Enabled, true); }
            catch { _menuView.SyncAutostart(false, false); }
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

            var first = _firstNotifyBaseline;
            _firstNotifyBaseline = false;
            if (first) return;

            if (newLogin.Count > 0)
            {
                var names = newLogin.Select(TrayModel.KindLabel).ToList();
                var hints = J.List(snapshot, "providers")
                    .Where(p => newLogin.Contains(J.Str(p, "provider")))
                    .Select(p => J.Str(p, "loginHint"))
                    .Where(h => !string.IsNullOrEmpty(h))
                    .ToList();
                Balloon(
                    "Login required: " + string.Join(", ", names),
                    hints.Count > 0 ? string.Join(Environment.NewLine, hints) : "Sign in to the native CLI, then recover blocked jobs.",
                    ToolTipIcon.Warning);
            }

            if (fresh.Count == 0) return;
            _unacknowledgedFailures += fresh.Count;
            var head = fresh[0];
            var who = J.Str(head, "agentName") ?? TrayModel.ShortLabel(J.Str(head, "provider") ?? "agent");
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

        public static string KindLabel(string kind) => TrayModel.KindLabel(kind);

        // ------------------------------------------------------------------ actions

        private async Task SetAgentEnabledAsync(string kind, bool enable)
        {
            if (_cli == null || string.IsNullOrEmpty(kind)) return;
            if (!enable)
            {
                var confirmed = _dialogs.Confirm(
                    null,
                    "AgentMux — Disable agent",
                    "Disable " + TrayModel.KindLabel(kind) + "?" + Environment.NewLine + Environment.NewLine +
                    "New sessions will not be able to spawn " + TrayModel.KindLabel(kind) + " until it is re-enabled. Running sessions are not affected.",
                    "Disable",
                    MessageBoxIcon.Question);
                if (!confirmed) return;
            }
            await RunAgentAction(enable ? "enable" : "disable", kind);
        }

        public async Task<CliResult> RunAgentAction(string action, string kind)
        {
            var result = await _cli.RunAsync(action == "refresh" ? TimeSpan.FromSeconds(120) : TimeSpan.FromSeconds(60), "agents", action, kind, "--json");
            if (!result.Ok)
            {
                _dialogs.ShowMessage(
                    null,
                    "AgentMux — " + action + " " + TrayModel.KindLabel(kind),
                    "Could not " + action + " " + TrayModel.KindLabel(kind),
                    DialogHost.FormatCliError(result),
                    MessageBoxIcon.Warning);
            }
            await RefreshAsync();
            return result;
        }

        private async Task RefreshAllAsync()
        {
            if (_cli == null || _refreshAllRunning) return;
            _refreshAllRunning = true;
            SyncView();
            try
            {
                await RefreshAsync(forceUsage: true);
                if (Snapshot != null && !_dialogs.HasOpenDialog)
                {
                    var problems = new List<string>();
                    var refreshedAny = false;
                    var agents = Model != null
                        ? Model.Agents.Where(a => a.Installed).ToList()
                        : new List<TrayAgentItem>();

                    foreach (var agent in agents)
                    {
                        refreshedAny = true;
                        var result = await _cli.RunAsync(TimeSpan.FromSeconds(120), "agents", "refresh", agent.Kind, "--json");
                        if (!result.Ok)
                            problems.Add(agent.Label + ": " + result.ErrorMessage);
                        else if (!J.Bool(result.Json, "defaultsValid", "model") || !J.Bool(result.Json, "defaultsValid", "thoughtLevel"))
                            problems.Add(agent.Label + ": the saved default model or thought level is no longer offered; open Agent settings.");
                    }

                    if (refreshedAny) await RefreshAsync(forceUsage: false);
                    if (problems.Count > 0)
                    {
                        _dialogs.ShowDetails(
                            "AgentMux — Refresh",
                            "Some agent catalogs need attention",
                            string.Join(Environment.NewLine + Environment.NewLine, problems),
                            MessageBoxIcon.Warning);
                    }
                }
            }
            finally
            {
                _refreshAllRunning = false;
                SyncView();
            }
        }

        private void ToggleAutostart()
        {
            try
            {
                Autostart.Set(!Autostart.Enabled);
                SyncAutostartInMenu();
            }
            catch (Exception error)
            {
                _dialogs.ShowMessage(
                    null,
                    "AgentMux — Start with Windows",
                    "Could not update startup setting",
                    error.Message,
                    MessageBoxIcon.Warning);
            }
        }

        private void OpenTrayDialog(string kind, string displayName, Func<Form> create)
        {
            if (_cli == null) return;
            _dialogs.OpenDialog(kind, displayName, create, () => RefreshAsync());
        }

        protected override void ExitThreadCore()
        {
            _timer.Stop();
            _icon.Visible = false;
            _dialogs.CloseActive();
            base.ExitThreadCore();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _timer.Dispose();
                _icon.Dispose();
                _menuView.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
