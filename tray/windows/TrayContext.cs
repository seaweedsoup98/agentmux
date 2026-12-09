using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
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
        private static readonly MethodInfo ShowContextMenuMethod = FindShowContextMenuMethod();

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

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
        private bool _exiting;
        private bool _refreshAllRunning;
        private bool _updateRunning;
        /// <summary>The newest version a balloon was shown for, in this tray's memory.</summary>
        private string _notifiedUpdate;
        private Task _activeRefresh;
        private bool _activeRefreshHasUsage;
        private bool _queuedRefresh;
        private bool _queuedUsage;
        private TaskCompletionSource<bool> _queuedWaiter;
        private int _unacknowledgedFailures;
        private DateTime _lastUsageProbe = DateTime.MinValue;

        public TrayModel Model { get; private set; }
        public Dictionary<string, object> Snapshot { get; private set; }
        public string LastError { get; private set; }
        public AgentMuxCli Cli => _cli;
        public bool IsExiting => _exiting;
        public int ExitCode { get; private set; }

        private static MethodInfo FindShowContextMenuMethod()
        {
            try
            {
                return typeof(NotifyIcon).GetMethod(
                    "ShowContextMenu",
                    BindingFlags.Instance | BindingFlags.NonPublic);
            }
            catch
            {
                return null;
            }
        }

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
                OnUpdateClick = async () => await UpdateAsync(),
                OnRefreshClick = async () => await RefreshAllAsync(),
                OnAutostartClick = ToggleAutostart,
                OnQuitClick = () => ExitThread(),
                OnOpening = () =>
                {
                    if (_exiting) return;
                    _unacknowledgedFailures = 0;
                    SyncAutostartInMenu();
                    SyncView();
                    UpdateTimer();
                    _ = RefreshAsync(DateTime.UtcNow - _lastUsageProbe >= MenuUsageInterval, coalesceWithInFlight: true);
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
            _timer.Tick += async (s, e) =>
            {
                if (!_exiting) await RefreshAsync(forceUsage: false, coalesceWithInFlight: true);
            };
            _timer.Start();

            SyncAutostartInMenu();
            SyncView();
            _ = StartAsync();
        }

        private void ShowTrayMenu()
        {
            if (_exiting) return;
            if (ShowContextMenuMethod != null)
            {
                try
                {
                    ShowContextMenuMethod.Invoke(_icon, null);
                    return;
                }
                catch
                {
                    if (_menuView.IsOpen || _menuView.Menu.Visible) return;
                }
            }

            if (_menuView.IsOpen || _menuView.Menu.Visible) return;
            var handle = _menuView.Menu.Handle;
            if (handle != IntPtr.Zero) SetForegroundWindow(handle);
            _menuView.Menu.Show(Cursor.Position);
        }

        private async Task StartAsync()
        {
            if (_exiting) return;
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

            if (_exiting || _smokeLog == null) return;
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

        public Task RefreshAsync(bool forceUsage = false) => RefreshAsync(forceUsage, coalesceWithInFlight: false);

        private async Task RefreshAsync(bool forceUsage, bool coalesceWithInFlight)
        {
            if (_exiting) return;
            if (_cli == null)
            {
                _firstSnapshotPending = false;
                LastError = _cliProblem;
                SyncView();
                return;
            }

            if (_activeRefresh != null)
            {
                if (coalesceWithInFlight && (!forceUsage || _activeRefreshHasUsage))
                {
                    await _activeRefresh;
                    return;
                }

                _queuedRefresh = true;
                _queuedUsage |= forceUsage;
                if (_queuedWaiter == null) _queuedWaiter = new TaskCompletionSource<bool>();
                var waitTask = _queuedWaiter.Task;
                await waitTask;
                return;
            }

            var loop = RunRefreshLoopAsync(forceUsage);
            _activeRefresh = loop;
            await loop;
        }

        private async Task RunRefreshLoopAsync(bool initialUsage)
        {
            var usage = initialUsage;
            TaskCompletionSource<bool> currentWaiter = null;
            try
            {
                while (true)
                {
                    if (_exiting)
                    {
                        currentWaiter?.TrySetResult(true);
                        break;
                    }

                    _activeRefreshHasUsage = usage || DateTime.UtcNow - _lastUsageProbe >= PeriodicUsageInterval;
                    try
                    {
                        await ExecuteSingleSnapshotAsync(usage);
                    }
                    finally
                    {
                        currentWaiter?.TrySetResult(true);
                    }

                    if (_exiting || !_queuedRefresh) break;

                    usage = _queuedUsage;
                    currentWaiter = _queuedWaiter;
                    _queuedRefresh = false;
                    _queuedUsage = false;
                    _queuedWaiter = null;
                }
            }
            finally
            {
                _queuedRefresh = false;
                _queuedUsage = false;
                var leftover = _queuedWaiter;
                _queuedWaiter = null;
                leftover?.TrySetResult(true);
                _activeRefresh = null;
                _activeRefreshHasUsage = false;
            }
        }

        private async Task ExecuteSingleSnapshotAsync(bool forceUsage)
        {
            if (_exiting) return;
            var usage = forceUsage || DateTime.UtcNow - _lastUsageProbe >= PeriodicUsageInterval;
            if (usage) _lastUsageProbe = DateTime.UtcNow;
            var result = await _cli.RunAsync(TimeSpan.FromSeconds(usage ? 120 : 60), "tray-snapshot", "--json", usage ? "--usage" : null);
            if (_exiting) return;

            var isFirstAttempt = _firstSnapshotPending;
            _firstSnapshotPending = false;
            if (result.Ok)
            {
                Snapshot = result.Json;
                LastError = null;
                Notify(result.Json, suppressBalloons: isFirstAttempt);
                NotifyUpdate(result.Json);
            }
            else
            {
                LastError = result.ErrorMessage;
            }
            SyncView();
        }

        private void SyncView()
        {
            if (_exiting) return;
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
            if (_exiting) return;
            var interval = _menuView.IsOpen ? FastMs : SlowMs;
            if (_timer.Interval != interval) _timer.Interval = interval;
        }

        private void SyncAutostartInMenu()
        {
            if (_exiting) return;
            try { _menuView.SyncAutostart(Autostart.Enabled, true); }
            catch { _menuView.SyncAutostart(false, false); }
        }

        private void Notify(Dictionary<string, object> snapshot, bool suppressBalloons)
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

            if (suppressBalloons) return;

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

        /// <summary>One balloon the first time each newer version is seen.</summary>
        private void NotifyUpdate(Dictionary<string, object> snapshot)
        {
            var version = TrayModel.AvailableUpdate(snapshot);
            if (version == null || version == _notifiedUpdate) return;
            _notifiedUpdate = version;
            Balloon("AgentMux " + version + " is available", "Choose Update to " + version + " in the AgentMux menu.", ToolTipIcon.Info);
        }

        private void Balloon(string title, string text, ToolTipIcon icon)
        {
            if (_exiting || _smokeLog != null) return;
            _icon.ShowBalloonTip(10000, title, string.IsNullOrEmpty(text) ? " " : J.Clip(text, 250), icon);
        }

        public static string KindLabel(string kind) => TrayModel.KindLabel(kind);

        // ------------------------------------------------------------------ actions

        private async Task SetAgentEnabledAsync(string kind, bool enable)
        {
            if (_exiting || _cli == null || string.IsNullOrEmpty(kind)) return;
            if (!enable)
            {
                var confirmed = _dialogs.Confirm(
                    null,
                    "AgentMux — Disable agent",
                    "Disable " + TrayModel.KindLabel(kind) + "?" + Environment.NewLine + Environment.NewLine +
                    "New sessions will not be able to spawn " + TrayModel.KindLabel(kind) + " until it is re-enabled. Running sessions are not affected.",
                    "Disable",
                    MessageBoxIcon.Question);
                if (!confirmed || _exiting) return;
            }
            await RunAgentAction(enable ? "enable" : "disable", kind);
        }

        public async Task<CliResult> RunAgentAction(string action, string kind)
        {
            if (_exiting || _cli == null) return new CliResult { ExitCode = -1, Stderr = "AgentMux tray is exiting." };
            var result = await _cli.RunAsync(action == "refresh" ? TimeSpan.FromSeconds(120) : TimeSpan.FromSeconds(60), "agents", action, kind, "--json");
            if (_exiting) return result;
            if (!result.Ok)
            {
                _dialogs.ShowMessage(
                    null,
                    "AgentMux — " + action + " " + TrayModel.KindLabel(kind),
                    "Could not " + action + " " + TrayModel.KindLabel(kind),
                    DialogHost.FormatCliError(result),
                    MessageBoxIcon.Warning);
            }
            if (!_exiting) await RefreshAsync();
            return result;
        }

        /// <summary>Asks `update --check --json` whether this AgentMux can update itself, confirms, then
        /// starts `update --yes` in a console window of its own. That run's setup restarts the tray.</summary>
        private async Task UpdateAsync()
        {
            if (_exiting || _cli == null || _updateRunning) return;
            _updateRunning = true;
            try
            {
                const string title = "AgentMux — Update";
                var check = await _cli.RunAsync(TimeSpan.FromSeconds(60), "update", "--check", "--json");
                if (_exiting) return;
                var json = check.Json;
                var error = J.Str(json, "error");
                if (json == null || !string.IsNullOrEmpty(error))
                {
                    _dialogs.ShowMessage(null, title, "Could not check for a newer AgentMux", string.IsNullOrEmpty(error) ? DialogHost.FormatCliError(check) : error, MessageBoxIcon.Warning);
                    return;
                }
                var current = J.Str(json, "current") ?? "?";
                var latest = J.Str(json, "latest") ?? "?";
                if (!J.Bool(json, "available"))
                {
                    _dialogs.ShowMessage(null, title, "AgentMux " + current + " is up to date", "The latest published version is " + latest + ".", MessageBoxIcon.Information);
                    await RefreshAsync();
                    return;
                }
                if (!J.Bool(json, "canUpdate"))
                {
                    _dialogs.ShowMessage(null, title, "AgentMux " + latest + " is available", J.Str(json, "reason") ?? "This AgentMux cannot update itself.", MessageBoxIcon.Information);
                    return;
                }
                var confirmed = _dialogs.Confirm(
                    null,
                    title,
                    "Update AgentMux " + current + " to " + latest + "?" + Environment.NewLine + Environment.NewLine +
                    "A console window runs npm install -g, then the new version's setup --refresh. Setup restarts this tray. " +
                    "When it is done, fully quit and reopen your hosts.",
                    "Update",
                    MessageBoxIcon.Question);
                if (!confirmed || _exiting) return;
                if (!_cli.StartVisible("AgentMux update", out var startError, "update", "--yes"))
                    _dialogs.ShowMessage(null, title, "Could not start the update", startError, MessageBoxIcon.Warning);
            }
            finally
            {
                _updateRunning = false;
            }
        }

        private async Task RefreshAllAsync()
        {
            if (_exiting || _cli == null || _refreshAllRunning) return;
            _refreshAllRunning = true;
            SyncView();
            try
            {
                await RefreshAsync(forceUsage: true);
                if (_exiting) return;

                if (Snapshot == null)
                {
                    if (!string.IsNullOrEmpty(LastError))
                        Balloon("AgentMux refresh", "Refresh failed: " + LastError, ToolTipIcon.Warning);
                    return;
                }

                if (_dialogs.HasOpenDialog)
                {
                    var dialogName = string.IsNullOrEmpty(_dialogs.ActiveDialogName) ? "open dialog" : _dialogs.ActiveDialogName;
                    Balloon("AgentMux refresh", "Catalogs skipped: close " + dialogName + " first.", ToolTipIcon.Info);
                    return;
                }

                var problems = new List<string>();
                var refreshedAny = false;
                string skippedDialog = null;
                var agents = Model != null
                    ? Model.Agents.Where(a => a.Installed).ToList()
                    : new List<TrayAgentItem>();

                foreach (var agent in agents)
                {
                    if (_exiting) return;
                    if (_dialogs.HasOpenDialog)
                    {
                        skippedDialog = string.IsNullOrEmpty(_dialogs.ActiveDialogName) ? "open dialog" : _dialogs.ActiveDialogName;
                        break;
                    }
                    refreshedAny = true;
                    var result = await _cli.RunAsync(TimeSpan.FromSeconds(120), "agents", "refresh", agent.Kind, "--json");
                    if (_exiting) return;
                    if (!result.Ok)
                        problems.Add(agent.Label + ": " + result.ErrorMessage);
                    else if (!J.Bool(result.Json, "defaultsValid", "model") || !J.Bool(result.Json, "defaultsValid", "thoughtLevel"))
                        problems.Add(agent.Label + ": the saved default model or thought level is no longer offered; open Agent settings.");
                }

                if (refreshedAny) await RefreshAsync(forceUsage: false);
                if (_exiting) return;

                if (problems.Count > 0)
                {
                    _dialogs.ShowDetails(
                        "AgentMux — Refresh",
                        "Some agent catalogs need attention",
                        string.Join(Environment.NewLine + Environment.NewLine, problems),
                        MessageBoxIcon.Warning);
                }
                else if (skippedDialog != null)
                {
                    Balloon("AgentMux refresh", "Catalogs skipped: close " + skippedDialog + " first.", ToolTipIcon.Info);
                }
                else if (!string.IsNullOrEmpty(LastError))
                {
                    Balloon("AgentMux refresh", "Refresh failed: " + LastError, ToolTipIcon.Warning);
                }
                else
                {
                    Balloon(
                        "AgentMux refresh",
                        refreshedAny ? "Agent catalogs are up to date." : "Status and quota are up to date.",
                        ToolTipIcon.Info);
                }
            }
            finally
            {
                _refreshAllRunning = false;
                if (!_exiting) SyncView();
            }
        }

        private void ToggleAutostart()
        {
            if (_exiting) return;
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
            if (_exiting || _cli == null) return;
            _dialogs.OpenDialog(kind, displayName, create, () => _exiting ? Task.CompletedTask : RefreshAsync());
        }

        protected override void ExitThreadCore()
        {
            _exiting = true;
            _cli?.Stop();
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
