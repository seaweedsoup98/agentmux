using System;
using System.Collections.Generic;
using System.Drawing;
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
        private Dashboard _panel;
        private MainForm _main;
        /// <summary>Alerts the user dismissed and failed jobs the user read, at once and until the snapshot says so itself.</summary>
        private readonly HashSet<string> _dismissed = new HashSet<string>(), _read = new HashSet<string>();
        /// <summary>Update alerts of agents this tray just updated: the snapshot reads versions again within 30 seconds.</summary>
        private readonly HashSet<string> _updated = new HashSet<string>();
        /// <summary>`tray dismiss` and `tray read`, one at a time, so that none is lost.</summary>
        private Task _remember = Task.CompletedTask;
        private readonly ContextMenuStrip _menu = new ContextMenuStrip();
        private readonly ToolStripMenuItem _startup = new ToolStripMenuItem("Start with Windows");
        private readonly ToolStripMenuItem _update = new ToolStripMenuItem();
        private readonly ToolStripMenuItem _refresh = new ToolStripMenuItem("Refresh");
        private readonly NotifyIcon _icon;
        private readonly DialogHost _dialogs;
        private readonly Timer _timer;
        private readonly AgentMuxCli _cli;
        private readonly string _cliProblem;
        private readonly string _configWarning;
        private readonly string _smokeLog;
        private HashSet<string> _seenAlerts = new HashSet<string>();
        private bool _firstSnapshotPending = true;
        private bool _exiting;
        private bool _refreshAllRunning;
        private bool _updateRunning;
        private Task _connect = Task.CompletedTask;
        private string _connectResult;
        private Task _activeRefresh;
        private bool _activeRefreshHasUsage;
        private bool _queuedRefresh;
        private bool _queuedUsage;
        private TaskCompletionSource<bool> _queuedWaiter;
        private DateTime _lastUsageProbe = DateTime.MinValue;

        public Dictionary<string, object> Snapshot { get; private set; }
        public string LastError { get; private set; }
        /// <summary>The saved logins of each agent as last read, and the emails of logins seen in use. The names are kept
        /// in a file beside the tray, so that the next start shows them at once.</summary>
        public readonly Dictionary<string, List<SavedLogin>> Logins = new Dictionary<string, List<SavedLogin>>();
        private readonly Dictionary<string, string> _emails = new Dictionary<string, string>();
        private readonly Dictionary<string, Task> _loginReads = new Dictionary<string, Task>();
        private readonly string _namesFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logins.json");
        public bool Smoke => _smokeLog != null;
        public bool ReadingUsage { get; private set; }
        public bool ReadingLogins(string kind) => _loginReads.TryGetValue(kind, out var read) && !read.IsCompleted;
        public AgentMuxCli Cli => _cli;
        public bool IsExiting => _exiting;
        public int ExitCode { get; private set; }

        public TrayContext(string smokeLog)
        {
            _smokeLog = smokeLog;
            _cli = AgentMuxCli.Locate(out _cliProblem, out _configWarning);
            LoadNames();

            _dialogs = new DialogHost();
            _dialogs.ActiveDialogChanged += (s, e) => SyncView();

            _menu.Items.Add("Open AgentMux", null, (s,e) => ShowDashboard());
            _menu.Items.Add("Agents…", null, (s,e) => OpenAgents(null)).Enabled = _cli != null;
            _refresh.Click += async (s,e) => await RefreshAllAsync();
            _update.Click += async (s,e) => await UpdateAsync();
            _startup.Click += (s,e) => ToggleAutostart();
            _menu.Items.AddRange(new ToolStripItem[] { _refresh, _update, new ToolStripSeparator(), _startup });
            _menu.Items.Add("Quit", null, (s,e) => Quit());
            _menu.Opening += (s,e) => SyncAutostartInMenu();

            _icon = new NotifyIcon
            {
                ContextMenuStrip = _menu,
                Icon = TrayIcons.Status(true,false,false,false),
                Text = "AgentMux: Checking…",
                Visible = smokeLog == null,
            };
            _icon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) ShowDashboard();
            };

            _timer = new Timer { Interval = SlowMs };
            _timer.Tick += async (s, e) =>
            {
                if (!_exiting) await RefreshAsync(forceUsage: false, coalesceWithInFlight: true);
            };
            // The hidden menu marshals theme changes to the tray's UI thread.
            _ = _menu.Handle;
            _timer.Start();
            Microsoft.Win32.SystemEvents.UserPreferenceChanged += ThemeChanged;

            SyncAutostartInMenu();
            SyncView();
            _ = StartAsync();
        }

        private void ThemeChanged(object sender, Microsoft.Win32.UserPreferenceChangedEventArgs args)
        {
            if (!_exiting && _menu.IsHandleCreated) _menu.BeginInvoke((Action)(() =>
            {
                if (!_exiting) _icon.Icon = StatusIcon();
            }));
        }

        private void ShowDashboard()
        {
            if (_exiting) return;
            if (_panel != null && !_panel.IsDisposed) { _panel.Close(); return; }
            _panel = new Dashboard(this);
            _panel.FormClosed += (s,e) => { _panel = null; UpdateTimer(); };
            _panel.Show();
            _panel.Activate();
            UpdateTimer();
            _ = RefreshAsync(DateTime.UtcNow - _lastUsageProbe >= MenuUsageInterval, true);
        }

        public void OpenAgents(string kind) => OpenMain(main => main.ShowAgent(kind));
        public void OpenJobs(string id) => OpenMain(main => main.ShowJob(id));

        private void OpenMain(Action<MainForm> show)
        {
            _panel?.Close();
            if (_cli == null || _exiting) return;
            if (_main == null) _dialogs.OpenDialog("agentmux", "AgentMux", () =>
            {
                var main = _main = new MainForm(this, null);
                main.FormClosed += (s, e) => { _main = null; UpdateTimer(); };
                show(main); // Before it is visible: only the page that is shown reads its logins.
                return main;
            });
            else _dialogs.OpenDialog("agentmux", "AgentMux", () => _main);
            if (_main == null) return; // Another dialog waits for an answer first.
            show(_main);
            UpdateTimer();
            _ = RefreshAsync(false, true);
        }

        private async Task StartAsync()
        {
            if (_exiting) return;
            string known = null;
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
                if (_smokeLog != null) using (var form = new MainForm(this, null)) known = form.SmokeLogins();
                // What is known already comes first, within a second. Usage and logins take the agents' own CLIs.
                _lastUsageProbe = DateTime.UtcNow;
                await RefreshAsync(false);
                var logins = _smokeLog == null ? ReadAllLoginsAsync() : Task.CompletedTask;
                await RefreshAsync(true);
                await logins;
            }

            if (_exiting || _smokeLog == null) return;
            var report = new StringBuilder(DescribeForSmoke() + known);
            var windowsOk = true;
            foreach (var (name, create) in new (string, Func<Form>)[] {
                ("dashboard", () => new Dashboard(this)),
                ("agents", () => new MainForm(this, J.Obj(TrayModel.Agent(Snapshot,"antigravity"),"defaults","orchestrator") != null ? "antigravity" : null)),
                ("jobs", () => new MainForm(this, null)) })
            {
                try
                {
                    using (var form = create())
                    {
                        form.StartPosition = FormStartPosition.Manual;
                        form.Location = new Point(-32000, -32000);
                        form.ShowInTaskbar = false;
                        form.Show();
                        if (form is MainForm main)
                        {
                            if (name == "jobs") await main.SmokeJobs().Check(report, J.Str(Snapshot, "smokeCancel"), J.Bool(Snapshot, "smokeReadAll"));
                            else await CheckAgents(main, report);
                        }
                        if (form is Dashboard panel) await panel.Check(report, J.Bool(Snapshot, "smokeUpdateAll"), J.Bool(Snapshot, "smokeDismiss"));
                        await Task.Delay(250);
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

        /// <summary>Something is run or changed only when the snapshot names it (smokeConnect, smokeRead, smokeLogins, smokeSwitch, smokeSignIn, smokeCancel, smokeDismiss, smokeReadAll, smokeUpdateAll), which only
        /// the fake CLI of scripts/verify-tray.mjs does: a smoke run against a real AgentMux changes nothing.</summary>
        private async Task CheckAgents(MainForm main, StringBuilder report)
        {
            var first = main.SmokePage(null).Kind;
            foreach (var kind in TrayModel.Kinds) main.SmokePage(kind).CheckSelections(report);
            foreach (var kind in TrayModel.Kinds) report.AppendLine("tile " + main.SmokeTile(kind));

            var claude = main.SmokePage("claude");
            var connect = J.Str(Snapshot, "smokeConnect") != null;
            claude.CheckUsage(report, connect);
            if (connect)
            {
                await _connect;
                main.Render();
                report.AppendLine("connect result=" + (_connectResult ?? "cancelled"));
                claude.CheckUsage(report);
            }

            if (J.Bool(Snapshot, "smokeRead"))
            {
                // A page that opens meanwhile waits for the same read.
                await Task.WhenAll(ReadAllLoginsAsync(), ReadLoginsAsync("claude"));
                report.AppendLine("logins read " + string.Join(" ", TrayModel.Kinds.Where(Logins.ContainsKey).Select(k => k + "=" + Logins[k].Count)));
            }
            var logins = J.Obj(Snapshot, "smokeLogins");
            foreach (var kind in TrayModel.Kinds.Where(k => J.Get(logins, k) != null)) main.SmokePage(kind).CheckLogins(report, J.Write(J.Get(logins, kind)));
            if (J.Str(Snapshot, "smokeSwitch") is string id) await main.SmokePage("antigravity").CheckSwitch(report, id);
            if (J.Str(Snapshot, "smokeSignIn") is string signIn) await main.SmokePage("antigravity").CheckSignIn(report, signIn);
            main.SmokePage(J.Str(Snapshot, "smokeKind") ?? first);
        }

        private string DescribeForSmoke()
        {
            var sb = new StringBuilder();
            sb.AppendLine("cli=" + (_cli?.Description ?? "(none) " + _cliProblem));
            sb.AppendLine("snapshot=" + (Snapshot != null ? "ok" : "failed"));
            if (LastError != null) sb.AppendLine("error=" + LastError);
            sb.AppendLine("tooltip=" + _icon.Text);
            sb.AppendLine("alerts=" + Alerts.Count);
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
            Walk(_menu.Items, "");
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
                        await ExecuteSingleSnapshotAsync(_activeRefreshHasUsage);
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

        private async Task ExecuteSingleSnapshotAsync(bool usage)
        {
            if (_exiting) return;
            if (usage)
            {
                _lastUsageProbe = DateTime.UtcNow;
                ReadingUsage = true;
                SyncView();
            }
            var result = await _cli.RunAsync(TimeSpan.FromSeconds(usage ? 120 : 60), "tray-snapshot", "--json", usage ? "--usage" : null);
            if (_exiting) return;
            if (usage) ReadingUsage = false;

            // What was wrong before the tray started is shown, not announced.
            var isFirstAttempt = _firstSnapshotPending;
            if (usage) _firstSnapshotPending = false;
            if (result.Ok)
            {
                Snapshot = result.Json;
                LastError = null;
                foreach (var provider in J.List(Snapshot, "providers"))
                {
                    string kind = J.Str(provider, "provider"), id = J.Str(provider, "login", "id");
                    if (id == null) continue;
                    if (J.Str(provider, "login", "email") is string email) _emails[kind + ":" + id] = email;
                    // Switched from a terminal since the logins were read.
                    if (Logins.TryGetValue(kind, out var logins)) foreach (var login in logins) login.Selected = login.Id == id;
                }
                Notify(suppressBalloons: isFirstAttempt);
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
            var alerts = Alerts;
            var running = (int)(J.Num(Snapshot, "summary", "running") ?? 0);
            var icon = StatusIcon();
            if (_icon.Icon != icon) _icon.Icon = icon;
            _icon.Text = J.Clip("AgentMux — " + (Updating ?? (Problem != null ? "Offline" : Snapshot == null ? "Checking…" :
                running > 0 ? running + " running" : "Idle")) +
                (alerts.Count == 0 ? "" : " · " + J.Str(alerts[0], "title")), 62);
            _refresh.Enabled = CanRefresh;
            var version = TrayModel.AvailableUpdate(Snapshot);
            _update.Available = version != null;
            _update.Text = "Update AgentMux to " + version + "…";
            _panel?.Render();
            _main?.Render();
            UpdateTimer();
        }

        /// <summary>The email of the login an agent's workers use, once it was seen. The snapshot has it only with usage.</summary>
        public string LoginEmail(string kind)
        {
            var id = J.Str(TrayModel.Provider(Snapshot, kind), "login", "id");
            return _emails.TryGetValue(kind + ":" + id, out var email) ? email : null;
        }

        /// <summary>Reads an agent's saved logins. It starts the agent's CLI for each of them, so never with every
        /// snapshot. A read that still runs is shared.</summary>
        public Task ReadLoginsAsync(string kind)
        {
            if (!_loginReads.TryGetValue(kind, out var read) || read.IsCompleted) _loginReads[kind] = read = ReadLogins(kind);
            return read;
        }

        private async Task ReadLogins(string kind)
        {
            var result = await _cli.RunAsync(TimeSpan.FromSeconds(60), "accounts", "saved", kind, "--json");
            if (_exiting) return;
            if (result.TimedOut || result.ExitCode != 0) throw new InvalidOperationException(SavedLogin.FormatError(result, signIn: false));
            SetLogins(kind, SavedLogin.Parse(result.Stdout));
        }

        /// <summary>Reads the logins of every agent in use once the tray has started, so that the window has their usage
        /// when it opens.</summary>
        private Task ReadAllLoginsAsync() => Task.WhenAll(TrayModel.Kinds.Where(kind => TrayModel.Off(Snapshot, kind) == null).Select(async kind =>
        {
            try { await ReadLoginsAsync(kind); }
            catch (Exception) { /* The agent's page reads them again and says what is wrong. */ }
            SyncView();
        }));

        /// <summary>An ID can be another account's than before, so what was known of this agent's logins is replaced.</summary>
        private void SetLogins(string kind, List<SavedLogin> logins)
        {
            string Known(string id) => Logins.TryGetValue(kind, out var before) ? before.FirstOrDefault(l => l.Id == id)?.Email ?? "" : "";
            Logins[kind] = logins = logins.Select(l => l.Email == "" ? l.WithEmail(Known(l.Id)) : l).ToList();
            SaveNames();
            foreach (var key in _emails.Keys.Where(k => k.StartsWith(kind + ":", StringComparison.Ordinal)).ToList()) _emails.Remove(key);
            foreach (var login in logins.Where(l => l.Email != "")) _emails[kind + ":" + login.Id] = login.Email;
        }

        private void LoadNames()
        {
            try
            {
                if (!File.Exists(_namesFile) || !J.TryParse(File.ReadAllText(_namesFile, Encoding.UTF8), out var names, out _)) return;
                foreach (var kind in TrayModel.Kinds.Where(k => J.Get(names, k) != null))
                {
                    Logins[kind] = J.List(names, kind).Select(l => new SavedLogin(new Dictionary<string, object>(l) { ["kept"] = true })).Where(l => l.Id != "").ToList();
                    foreach (var login in Logins[kind].Where(l => l.Email != "")) _emails[kind + ":" + login.Id] = login.Email;
                }
            }
            catch (Exception) { /* They are read again. */ }
        }

        private void SaveNames()
        {
            try
            {
                File.WriteAllText(_namesFile, J.Write(Logins.ToDictionary(p => p.Key, p => (object)p.Value.Select(l =>
                    new Dictionary<string, object> { ["id"] = l.Id, ["email"] = l.Email, ["selected"] = l.Selected }).ToList())), new UTF8Encoding(false));
            }
            catch (Exception) { /* The next start waits for them. */ }
        }

        public string LoginName(string kind)
        {
            if (Snapshot == null) return Logins.TryGetValue(kind, out var known) ? known.FirstOrDefault(l => l.Selected)?.Name(kind) ?? "" : "";
            var id = J.Str(TrayModel.Provider(Snapshot, kind), "login", "id");
            return id == null ? "" : LoginEmail(kind) ?? SavedLogin.Tag(kind, id);
        }

        public Color StateColor(string kind) => Snapshot == null || TrayModel.Off(Snapshot, kind) != null ? Ui.Off :
            J.Bool(TrayModel.Provider(Snapshot, kind), "loginRequired") ||
            Alerts.Any(a => J.Str(a, "agent") == kind && J.Str(a, "level") != "update") ? Ui.Amber : Ui.Green;

        public bool Refreshing => _refreshAllRunning;
        public bool CanRefresh => _cli != null && !_refreshAllRunning;
        private Icon StatusIcon()
        {
            var alerts = Alerts;
            return TrayIcons.Status(LastError != null || Snapshot == null,
                _configWarning != null || alerts.Any(a => J.Str(a,"level") == "error"),
                alerts.Count > 0, J.Num(Snapshot,"summary","running") > 0);
        }
        public string Problem => LastError ?? _configWarning;
        /// <summary>What the tray lists and announces. A dismissed update is in the snapshot only for its agent's Update button.</summary>
        public List<Dictionary<string, object>> Alerts => J.List(Snapshot,"alerts")
            .Where(a => !J.Bool(a,"dismissed") && !_dismissed.Contains(J.Str(a,"id")) && !Updated(a))
            .OrderBy(a => J.Str(a,"level") == "error" ? 0 : J.Str(a,"level") == "action" ? 1 : 2).ToList();

        public bool Updated(object alert) => _updated.Contains(J.Str(alert, "id"));

        public static bool IsFailure(object alert) => J.Str(alert, "id")?.StartsWith("failures:") == true;

        /// <summary>Failed jobs and updates can be dismissed. What still needs doing, such as a sign-in, goes away once it is done.</summary>
        public static bool CanDismiss(object alert) => IsFailure(alert) || J.Str(alert, "level") == "update";

        public Task Remembering => _remember;

        /// <summary>The user has seen these. AgentMux keeps that (`tray dismiss`): a failure alert marks every failed job in it
        /// read, so only a later failure is announced, and an update is announced again only for a newer version.</summary>
        public void Dismiss(IEnumerable<Dictionary<string, object>> alerts)
        {
            var ids = new List<string>();
            foreach (var alert in alerts.Where(CanDismiss).ToList())
            {
                if (IsFailure(alert)) foreach (var job in J.List(Snapshot, "jobs").Where(j => J.Bool(j, "unread"))) _read.Add(J.Str(job, "id"));
                if (J.Str(alert, "id") is string id && _dismissed.Add(id)) ids.Add(id);
            }
            SyncView();
            if (ids.Count > 0) Remember(new[] { "tray", "dismiss" }.Concat(ids).ToArray());
        }

        /// <summary>A failed job the user has not opened in the Jobs tab, nor dismissed with the failure alert.</summary>
        public bool IsUnread(object job) => J.Bool(job, "unread") && !_read.Contains(J.Str(job, "id"));

        /// <summary>The Jobs tab showed this failed job: the failure alert counts the rest (`tray read`).</summary>
        public void Read(string job)
        {
            if (job != null && _read.Add(job)) Remember("tray", "read", job);
        }

        /// <summary>Mark all read in the Jobs tab: the same as dismissing the failure alert.</summary>
        public void ReadAll() => Dismiss(J.List(Snapshot, "alerts").Where(IsFailure));

        /// <summary>An AgentMux without the command fails it: what was read then stays so only until the tray restarts.</summary>
        private void Remember(params string[] args)
        {
            if (_cli == null) return;
            var before = _remember;
            _remember = Run();
            async Task Run()
            {
                await before;
                if (!_exiting) await _cli.RunAsync(TimeSpan.FromSeconds(30), args);
            }
        }

        public void Details(string title, string text) =>
            _dialogs.ShowDetails("AgentMux", title, text, MessageBoxIcon.Information);

        public async Task Act(Dictionary<string, object> alert)
        {
            _panel?.Close();
            var kind = J.Str(alert, "agent");
            var args = J.Strings(alert,"action","args");
            var action = J.Str(alert,"action","kind");
            try
            {
                if (action == "agents") { OpenAgents(kind); return; }
                // Opening the job reads it alone; the list has the newest jobs only.
                if (action == "jobs" && args.Count > 0 && J.List(Snapshot, "jobs").Any(j => J.Str(j, "id") == args[0])) { OpenJobs(args[0]); return; }
                if (action == "agentmux" && _cli != null)
                {
                    if (args.SequenceEqual(new[]{"update"})) { await UpdateAsync(); return; }
                    if (TrayModel.Kinds.Contains(kind) && args.SequenceEqual(new[]{"agents","update",kind})) { await UpdateAgents(new List<string> { kind }); return; }
                    if (args.SequenceEqual(new[]{"setup"}))
                    {
                        if (!_cli.StartVisible(out var error, args.ToArray())) Details("Could not start AgentMux", error);
                        return;
                    }
                }
                if (action == "command" && TrayModel.Kinds.Contains(kind) && args.Count > 0 &&
                    args[0] == J.Str(TrayModel.Provider(Snapshot,kind),"executable") && Path.IsPathRooted(args[0]))
                {
                    var login = kind == "claude" ? "auth login" : kind == "codex" ? "login" : "";
                    using (System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(args[0],login) { UseShellExecute = true })) { }
                    return;
                }
                Details(J.Str(alert,"title"), J.Str(alert,"detail") ?? J.Str(alert,"title"));
            }
            catch (Exception ex) { Details("Could not open action", ex.Message); }
        }

        private void UpdateTimer()
        {
            if (_exiting) return;
            var interval = _panel != null || _main != null ? FastMs : SlowMs;
            if (_timer.Interval != interval) _timer.Interval = interval;
        }

        private void SyncAutostartInMenu()
        {
            if (_exiting) return;
            try { _startup.Checked = Autostart.Enabled; _startup.Enabled = true; }
            catch { _startup.Enabled = false; }
        }

        private void Notify(bool suppressBalloons)
        {
            var alerts = Alerts;
            var fresh = alerts.Where(a => !_seenAlerts.Contains(J.Str(a, "id"))).ToList();
            _seenAlerts = new HashSet<string>(alerts.Select(a => J.Str(a, "id")));
            if (fresh.Count == 0 || suppressBalloons) return;
            var first = fresh[0];
            var level = J.Str(first, "level");
            Balloon("AgentMux", J.Str(first, "title") + (fresh.Count > 1 ? "  (+" + (fresh.Count - 1) + ")" : ""),
                level == "error" ? ToolTipIcon.Error : level == "update" ? ToolTipIcon.Info : ToolTipIcon.Warning);
        }

        private void Balloon(string title, string text, ToolTipIcon icon)
        {
            if (_exiting || _smokeLog != null) return;
            _icon.ShowBalloonTip(10000, title, string.IsNullOrEmpty(text) ? " " : J.Clip(text, 250), icon);
        }


        // ------------------------------------------------------------------ actions

        /// <summary>What an agent update in progress is doing, for the tooltip and the buttons; null when none runs.</summary>
        public string Updating { get; private set; }
        public bool CanUpdate => _cli != null && !_exiting && Updating == null && !_updateRunning;
        public Task Updates { get; private set; } = Task.CompletedTask;
        /// <summary>How the last agent update went, as its balloon or message said.</summary>
        public string UpdateResult { get; private set; }

        /// <summary>Update all in the panel: every update it shows. The agents one after another, without a window; then
        /// AgentMux itself, whose update restarts this tray, so it asks first and runs in a window of its own.</summary>
        public Task UpdateAll() => Updates = UpdateAllAsync();

        private async Task UpdateAllAsync()
        {
            if (!CanUpdate) return;
            var updates = Alerts.Where(a => J.Str(a, "level") == "update").ToList();
            var kinds = updates.Select(a => J.Str(a, "agent"))
                .Where(k => TrayModel.Kinds.Contains(k) && updates.Any(a => J.Strings(a, "action", "args").SequenceEqual(new[] { "agents", "update", k }))).Distinct().ToList();
            if (kinds.Count > 0) await UpdateAgents(kinds);
            if (!_exiting && updates.Any(a => J.Strings(a, "action", "args").SequenceEqual(new[] { "update" }))) await UpdateAsync();
        }

        /// <summary>Runs `agents update <kind...> --json` without a window: it updates one agent at a time. The tooltip and the
        /// Update buttons say it runs; a balloon says how it went, or a message says why it did not.</summary>
        private async Task UpdateAgents(List<string> kinds)
        {
            if (!CanUpdate) return;
            var names = string.Join(" and ", kinds.Select(TrayModel.ShortLabel));
            Updating = "Updating " + names + "…";
            SyncView();
            CliResult result;
            try
            {
                // Each agent's updater may take 15 minutes, and its model list one more.
                result = await _cli.RunAsync(TimeSpan.FromMinutes(17 * kinds.Count), new[] { "agents", "update" }.Concat(kinds).Concat(new[] { "--json" }).ToArray());
            }
            finally { Updating = null; }
            if (_exiting) return;
            var rows = J.List(result.Json, "agents");
            if (rows.Count == 0 && J.Str(result.Json, "kind") != null) rows.Add(result.Json);
            foreach (var row in rows.Where(r => J.Bool(r, "updated")))
            {
                var done = J.List(Snapshot, "alerts").FirstOrDefault(a => J.Str(a, "level") == "update" && J.Str(a, "agent") == J.Str(row, "kind"));
                if (done != null) _updated.Add(J.Str(done, "id"));
            }
            var text = string.Join("\n\n", rows.Select(r => J.Str(r, "message")).Where(m => !string.IsNullOrEmpty(m)));
            bool ok = rows.Count == kinds.Count && rows.All(r => J.Bool(r, "ok"));
            if (!ok)
            {
                // The updater's own words say why; they are at the end of what it wrote.
                var output = (result.Stderr ?? "").Trim();
                if (rows.Count == 0) text = result.ErrorMessage;
                else if (output.Length > 0) text += "\n\nOutput:\n" + (output.Length > 1500 ? "…" + output.Substring(output.Length - 1500) : output);
            }
            UpdateResult = (ok ? "Updated: " : "Not updated: ") + text;
            SyncView();
            if (ok) Balloon("AgentMux", text, ToolTipIcon.Info);
            else if (_smokeLog == null) _dialogs.ShowMessage(null, "AgentMux — Update", "Could not update " + names, text, MessageBoxIcon.Warning);
            await RefreshAsync();
        }

        /// <summary>An agent update that is stopped halfway can leave its CLI broken: quitting then asks first.</summary>
        private void Quit()
        {
            if (Updating != null && !_dialogs.Confirm(null, "AgentMux", Updating + Environment.NewLine + Environment.NewLine +
                "Quit anyway? An update stopped halfway can leave the agent's CLI broken.", "Quit", MessageBoxIcon.Warning)) return;
            ExitThread();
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
                // A smoke run never starts it: it would replace the AgentMux that runs the tray.
                var confirmed = _smokeLog == null && _dialogs.Confirm(
                    null,
                    title,
                    "Update AgentMux " + current + " to " + latest + "?" + Environment.NewLine + Environment.NewLine +
                    "A console window runs npm install -g, then the new version's setup --refresh. Setup restarts this tray. " +
                    "When it is done, fully quit and reopen your hosts.",
                    "Update",
                    MessageBoxIcon.Question);
                if (!confirmed || _exiting) return;
                if (!_cli.StartVisible(out var startError, "update", "--yes", "--pause"))
                    _dialogs.ShowMessage(null, title, "Could not start the update", startError, MessageBoxIcon.Warning);
            }
            finally
            {
                _updateRunning = false;
            }
        }

        public bool Connecting => !_connect.IsCompleted;
        public bool CanConnect => _cli != null && !_exiting && !Connecting;

        public void ConnectClaudeUsage()
        {
            if (!CanConnect) return;
            _panel?.Close();
            _connect = ConnectClaudeUsageAsync();
        }

        /// <summary>After the user confirms, runs `usage claude-statusline install`, which leaves any status line
        /// of the user's own alone, then reads the snapshot again and says what it shows.</summary>
        private async Task ConnectClaudeUsageAsync()
        {
            const string title = "AgentMux — Claude usage";
            _connectResult = null;
            var confirmed = _smokeLog != null
                ? J.Str(Snapshot, "smokeConnect") == "confirm"
                : _dialogs.Confirm(null, title,
                    "Connect Claude Code usage?" + Environment.NewLine + Environment.NewLine +
                    "Adds a status line to Claude Code's settings so AgentMux can read your plan usage. " +
                    "A status line you already have is never replaced.",
                    "Connect", MessageBoxIcon.Question);
            if (!confirmed || _exiting) return;
            var install = await _cli.RunAsync(TimeSpan.FromSeconds(60), "usage", "claude-statusline", "install");
            if (_exiting) return;
            await RefreshAsync(true);
            if (_exiting) return;

            // The fresh snapshot decides; the exit code alone does not show whose status line is set.
            var usage = J.Obj(TrayModel.Provider(Snapshot, "claude"), "usage");
            var setup = LastError == null ? J.Str(usage, "setup", "status") : null;
            string text;
            var icon = MessageBoxIcon.Warning;
            if (setup == "conflict")
            {
                _connectResult = "Your own status line was left unchanged";
                text = TrayModel.OwnStatusLine(usage);
            }
            else if (install.TimedOut || install.ExitCode != 0)
            {
                _connectResult = "Could not connect Claude usage";
                text = install.ErrorMessage;
            }
            else if (setup == "installed")
            {
                _connectResult = "Claude usage is connected";
                text = "Percentages appear after Claude Code's next reply.";
                icon = MessageBoxIcon.Information;
            }
            else
            {
                _connectResult = "Could not confirm the connection";
                text = LastError ?? "AgentMux could not read Claude Code's status line setting. Choose Refresh to check again.";
            }
            if (_smokeLog == null) _dialogs.ShowMessage(null, title, _connectResult, text, icon);
        }

        public async Task RefreshAllAsync()
        {
            if (_exiting || !CanRefresh) return;
            _refreshAllRunning = true;
            SyncView();
            try { await RefreshAsync(true, true); }
            finally { _refreshAllRunning = false; SyncView(); }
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

        protected override void ExitThreadCore()
        {
            _exiting = true;
            _cli?.Stop();
            _timer.Stop();
            _icon.Visible = false;
            _panel?.Close();
            _dialogs.CloseActive();
            base.ExitThreadCore();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                Microsoft.Win32.SystemEvents.UserPreferenceChanged -= ThemeChanged;
                _timer.Dispose();
                _icon.Dispose();
                _menu.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
