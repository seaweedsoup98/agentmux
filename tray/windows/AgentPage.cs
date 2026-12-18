using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Everything about one agent: its state, plan usage, defaults for new jobs and saved logins.
    /// Each agent keeps its own page, so a change that is not saved yet and a running sign-in stay with it.</summary>
    internal sealed class AgentPage : UiPanel
    {
        private const int Row = 34, RowGap = 14;
        private readonly TrayContext _tray;
        private readonly Func<Look> _look;
        private readonly Action _arrange;
        private readonly UiCard _state, _notices, _usage, _defaults, _logins;
        private readonly UiText _name = new UiText(Ui.Ink), _info = new UiText(Ui.Muted), _on = new UiText(Ui.Muted) { Text = "Enabled" };
        private readonly UiText _seen = new UiText(Ui.Muted, right: true) { BackColor = Ui.Strip }, _usageNote = new UiText(Ui.Muted);
        private readonly UiText _modelLabel = new UiText(Ui.Muted) { Text = "Model" }, _levelLabel = new UiText(Ui.Muted) { Text = "Effort" };
        private readonly UiText _busyText = new UiText(Ui.Muted, right: true) { BackColor = Ui.Strip };
        private readonly UiText _loginNote = new UiText(Ui.Muted) { BackColor = Ui.Strip };
        private readonly UiButton _update, _usageAction, _check, _revert, _save, _add, _loginDetails;
        private readonly UiSwitch _enabled;
        private readonly UiPanel _windows = new UiPanel(Color.White);
        private readonly UiSelect _models = new UiSelect("Default model"), _levels = new UiSelect("Effort");
        private readonly OrchestratorRow _planner = new OrchestratorRow("Planner"), _executor = new OrchestratorRow("Executor");
        private readonly UiSpinner _checking = new UiSpinner { BackColor = Color.White }, _usageWait = new UiSpinner { BackColor = Color.White },
            _loginsWait = new UiSpinner { BackColor = Ui.Strip };
        private readonly ToolTip _tip = new ToolTip();

        private object _catalog, _probed;
        private List<PlanWindow> _plan = new List<PlanWindow>();
        private List<string> _pools;
        private bool _stale;
        private UsageHint _hint;
        /// <summary>What the boxes, the notices and the logins were last filled from; _saved is the choice in the boxes then.</summary>
        private string _shown, _noticesShown, _loginsShown, _saved;
        private bool _filling, _loginsAsked;
        /// <summary>What runs for the agent itself, and what went wrong with it.</summary>
        private string _busy, _error;
        /// <summary>What runs for its logins, and what went wrong with them.</summary>
        private string _loginBusy, _loginError;
        private CancellationTokenSource _signIn;
        private Task _loading;

        public readonly string Kind;
        private Dictionary<string, object> Agent => TrayModel.Agent(_tray.Snapshot, Kind);
        private Dictionary<string, object> Provider => TrayModel.Provider(_tray.Snapshot, Kind);
        private bool Installed => J.Bool(Provider, "installed");
        private bool Stopped => _tray.IsExiting || IsDisposed;
        private bool OrchestratorSelected => Kind == "antigravity" && Orchestrator.Is((_models.SelectedItem as Choice)?.Value);
        private List<SavedLogin> Logins => _tray.Logins.TryGetValue(Kind, out var rows) ? rows : null;
        private IEnumerable<UiSelect> Boxes => new[] { _models, _levels, _planner.Model, _planner.Level, _executor.Model, _executor.Level };
        /// <summary>Also a dismissed one: dismissing stops the announcement, not the update. Not one this tray just ran.</summary>
        private Dictionary<string, object> UpdateAlert =>
            J.List(_tray.Snapshot, "alerts").FirstOrDefault(a => J.Str(a, "agent") == Kind && J.Str(a, "level") == "update" && !_tray.Updated(a));

        public AgentPage(TrayContext tray, Func<Look> look, string kind, Action arrange) : base(Ui.Page)
        {
            _tray = tray;
            _look = look;
            _arrange = arrange;
            Kind = kind;
            _state = new UiCard(look);
            _notices = new UiCard(look);
            _usage = new UiCard(look, "Usage");
            _defaults = new UiCard(look, "Defaults for new jobs");
            _logins = new UiCard(look, "Logins");
            _update = new UiButton(look, "", ButtonStyle.Soft);
            _usageAction = new UiButton(look, "", ButtonStyle.Link);
            _enabled = new UiSwitch(look) { AccessibleName = "Enabled" };
            _check = new UiButton(look, "", ButtonStyle.Link) { BackColor = Ui.Strip };
            _revert = new UiButton(look, "Revert", ButtonStyle.Soft) { BackColor = Ui.Strip };
            _save = new UiButton(look, "Save", ButtonStyle.Primary) { BackColor = Ui.Strip };
            _add = new UiButton(look, "Add login", ButtonStyle.Link) { BackColor = Ui.Strip };
            _loginDetails = new UiButton(look, "Details", ButtonStyle.Link) { BackColor = Ui.Strip, AccessibleName = "Login error details" };

            _state.Controls.AddRange(new Control[] { _name, _info, _checking, _update, _on, _enabled });
            _usage.Controls.AddRange(new Control[] { _seen, _windows, _usageNote, _usageWait, _usageAction });
            _defaults.Controls.AddRange(new Control[] { _busyText, _check, _revert, _save, _modelLabel, _models, _levelLabel, _levels,
                _planner.Label, _planner.Model, _planner.Level, _executor.Label, _executor.Model, _executor.Level });
            _logins.Controls.AddRange(new Control[] { _loginNote, _loginsWait, _loginDetails, _add });
            Controls.AddRange(new Control[] { _state, _notices, _usage, _defaults, _logins });

            _windows.Paint += DrawWindows;
            _models.SelectedIndexChanged += (s, e) => { if (_filling) return; FillLevels(null); Changed(); };
            _levels.SelectedIndexChanged += (s, e) => Changed();
            foreach (var role in new[] { _planner, _executor })
            {
                role.Changed += Changed;
                role.Level.SelectedIndexChanged += (s, e) => Changed();
            }
            _enabled.Click += async (s, e) => await Execute(_enabled.Checked ? "disable" : "enable");
            _check.Click += async (s, e) => await Execute(Agent == null ? "probe" : "refresh");
            _save.Click += async (s, e) => await Execute(Agent == null ? "register" : "set-default");
            _revert.Click += (s, e) => { _shown = null; Render(); };
            _update.Click += async (s, e) => { if (UpdateAlert != null) await _tray.Act(UpdateAlert); };
            _usageAction.Click += (s, e) =>
            {
                if (_hint?.Action == UsageHint.Connect) _tray.ConnectClaudeUsage();
                else if (_hint != null) _tray.Details("Claude usage", _hint.Detail);
            };
            _add.Click += async (s, e) => { if (_signIn != null) _signIn.Cancel(); else await SignInAsync(null); };
            _loginDetails.Click += (s, e) => _tray.Details(TrayModel.KindLabel(Kind) + " logins", _loginError);
        }

        // ------------------------------------------------------------------ what it shows

        public void Apply()
        {
            var look = _look();
            _name.Font = look.Title;
            foreach (var text in new[] { _info, _on, _usageNote, _modelLabel, _levelLabel, _busyText, _planner.Label, _executor.Label }) text.Font = look.Text;
            foreach (var text in new[] { _seen, _loginNote }) text.Font = look.Small;
            foreach (var box in Boxes) box.Apply(look);
            _noticesShown = _loginsShown = null;
            Render();
        }

        public void Render()
        {
            if (Stopped) return;
            var agent = Agent;
            var provider = Provider;
            bool checking = _tray.Snapshot == null;
            _name.Text = TrayModel.ShortLabel(Kind);
            _info.Text = checking ? (_tray.Problem == null ? "Checking…" : "") :
                !Installed ? J.Str(provider, "installation") == "broken" ? "Fails to start" : "Not installed" :
                TrayModel.Join(TrayModel.Version(J.Str(provider, "version")), J.Bool(provider, "loginRequired") ? "Sign-in required" :
                    agent == null ? "Not registered" : !J.Bool(agent, "enabled") ? "Off" : J.Bool(provider, "available") ? "Ready" : "Unavailable");
            _enabled.Checked = J.Bool(agent, "enabled");
            _enabled.Visible = _on.Visible = agent != null;
            var latest = J.Str(provider, "update", "latest");
            _update.Visible = UpdateAlert != null;
            _update.Text = _tray.Updating != null ? "Updating…" : latest == null ? "Update" : "Update to " + latest;
            _update.Enabled = _tray.CanUpdate;

            _checking.Visible = checking && _tray.Problem == null;
            _usage.Visible = _defaults.Visible = !checking && Installed;
            _logins.Visible = checking ? Logins != null : Installed;
            RenderUsage(provider);
            // The same defaults again leave the boxes alone; so does a choice that is not saved yet.
            var shown = J.Write(new[] { J.Get(agent, "defaults"), J.Get(agent, "catalog"), agent == null ? _probed : null });
            if (shown != _shown && !Dirty && !Boxes.Any(b => b.DroppedDown))
            {
                _shown = shown;
                LoadCatalog(agent == null ? _probed : J.Obj(agent, "catalog"));
            }
            RenderNotices();
            RenderLogins();
            Sync();
        }

        private void RenderUsage(object provider)
        {
            _plan = PlanWindow.Read(J.Obj(provider, "usage"), resets: Kind == "claude");
            _pools = TrayModel.DefaultPools(provider);
            _hint = Kind == "claude" ? TrayModel.ClaudeUsage(provider) : null;
            bool stale = J.Str(provider, "usage", "freshness") == "stale" || _tray.LastError != null;
            _stale = _plan.Count > 0 && stale;
            // A pool that new jobs with the defaults do not use is drawn in gray, and named here once.
            var spare = _plan.Where(w => w.Spare(_pools)).Select(w => w.Pool).Distinct().ToList();
            _seen.Text = TrayModel.Join(_stale ? "Updated " + J.Ago(J.Str(provider, "usage", "observedAt")) : null,
                spare.Count > 0 ? string.Join(", ", spare) + " not in defaults" : null);
            _usageWait.Visible = _plan.Count == 0 && _tray.ReadingUsage;
            _usageNote.Text = _usageWait.Visible ? "Reading usage…" : _hint?.Text ?? (_plan.Count > 0 ? "" : J.Str(provider, "usage", "note") ?? "Usage is not available yet.");
            _usageNote.Wrap = _hint == null;
            bool connect = _hint?.Action == UsageHint.Connect;
            _usageAction.Visible = _hint?.Action != null;
            _usageAction.Text = connect && _tray.Connecting ? "Connecting…" : _hint?.Action ?? "";
            _usageAction.AccessibleName = connect ? "Connect Claude usage" : "Claude usage details";
            _usageAction.Enabled = !connect || _tray.CanConnect;
            _windows.AccessibleName = string.Join(", ", _plan.Select(w => LongName(w) + " " + w.Percent + " left"));
            _windows.Invalidate();
        }

        private string LongName(PlanWindow w) => w.LongName + (w.Spare(_pools) ? " · not in defaults" : "");

        private void DrawWindows(object sender, PaintEventArgs e)
        {
            var look = _look();
            bool stale = _stale;
            int y = 0;
            foreach (var w in _plan)
            {
                var line = new Rectangle(0, y, _windows.Width, look.P(20));
                var reset = TrayModel.FormatReset(w.ResetsAt);
                var left = w.Left.HasValue ? w.Percent + " left" : reset == null ? "Reset" : "";
                var color = w.Color(stale || w.Spare(_pools));
                if (reset != null)
                {
                    Ui.Text(e.Graphics, "resets " + reset, look.Text, line, Ui.Muted, right: true);
                    line.Width -= look.Width("resets " + reset, look.Text) + look.P(8);
                }
                Ui.Text(e.Graphics, left, look.Bold, line, color, right: true);
                line.Width -= look.Width(left, look.Bold) + look.P(8);
                Ui.Text(e.Graphics, w.LongName, look.Text, line, Ui.Ink);
                Ui.Bar(e.Graphics, new Rectangle(0, y + look.P(26), _windows.Width, look.P(8)), w.Left, color);
                y += look.P(Row + RowGap);
            }
        }

        private sealed class Notice
        {
            public string Text;
            public Color Color;
            public readonly List<KeyValuePair<string, Action>> Actions = new List<KeyValuePair<string, Action>>();
            public void Add(string label, Action run) => Actions.Add(new KeyValuePair<string, Action>(label, run));
        }

        /// <summary>What went wrong here, what needs the user and what AgentMux changed by itself. A newer version has
        /// its button beside the agent's name.</summary>
        private List<Notice> Notices()
        {
            var rows = new List<Notice>();
            if (_error != null)
            {
                var failed = new Notice { Text = _error.Split('\n')[0], Color = Ui.Red };
                failed.Add("Details", () => _tray.Details(TrayModel.KindLabel(Kind), _error));
                failed.Add("Dismiss", () => { _error = null; Render(); });
                rows.Add(failed);
            }
            foreach (var alert in _tray.Alerts.Where(a => J.Str(a, "agent") == Kind && J.Str(a, "level") != "update"))
            {
                // "Open Agents" is this window: say what the alert says instead.
                bool here = J.Str(alert, "action", "kind") == "agents";
                string title = J.Str(alert, "title"), detail = J.Str(alert, "detail") ?? title;
                var row = new Notice { Text = here ? detail : title, Color = J.Str(alert, "level") == "error" ? Ui.Red : Ui.Amber };
                if (here) row.Add("Details", () => _tray.Details(title, detail));
                else row.Add(J.Str(alert, "action", "label") ?? "Details", () => _ = _tray.Act(alert));
                rows.Add(row);
            }
            if (_tray.Snapshot != null && !Installed && rows.Count == 0)
                rows.Add(new Notice { Text = J.Str(Provider, "installHint") is string hint ? "Install it: " + hint : "Install it, then choose Refresh.", Color = Ui.Muted });
            if (Installed && Agent == null)
                rows.Add(new Notice { Text = "AgentMux does not use it yet. Load its models, choose the defaults, then Register.", Color = Ui.Muted });
            if (J.Str(Agent, "notice", "message") is string notice)
            {
                var row = new Notice { Text = notice, Color = Ui.Muted };
                if (notice.Length > 100) row.Add("Details", () => _tray.Details(TrayModel.KindLabel(Kind), notice));
                rows.Add(row);
            }
            return rows;
        }

        private void RenderNotices()
        {
            var rows = Notices();
            var shown = string.Join("\n", rows.Select(r => r.Text + "|" + r.Color.ToArgb() + "|" + string.Join("|", r.Actions.Select(a => a.Key))));
            if (shown == _noticesShown) return;
            _noticesShown = shown;
            while (_notices.Controls.Count > 0) _notices.Controls[0].Dispose();
            foreach (var row in rows)
            {
                var panel = new UiPanel(Color.White);
                var text = new UiText(row.Color) { Text = row.Text, Font = _look().Text };
                _tip.SetToolTip(text, row.Text);
                panel.Controls.Add(text);
                foreach (var action in row.Actions)
                {
                    var button = new UiButton(_look, action.Key, ButtonStyle.Link) { AccessibleName = action.Key + ": " + row.Text };
                    button.Click += (s, e) => action.Value();
                    panel.Controls.Add(button);
                }
                _notices.Controls.Add(panel);
            }
            _notices.Visible = rows.Count > 0;
        }

        // ------------------------------------------------------------------ defaults

        private void LoadCatalog(object catalog)
        {
            _catalog = catalog;
            _filling = true;
            _models.Items.Clear();
            var saved = J.Obj(Agent, "defaults");
            string model = J.Str(saved, "model") ?? J.Str(catalog, "current", "model");
            string planner = J.Str(saved, "orchestrator", "planner"), executor = J.Str(saved, "orchestrator", "executor");
            bool listed = false;
            foreach (var choice in Choice.FromCatalog(catalog, "models"))
            {
                bool orchestrator = Kind == "antigravity" && Orchestrator.Is(choice.Value);
                if (orchestrator && listed) continue; // One entry; the planner picks the actual model id.
                listed |= orchestrator;
                int i = _models.Items.Add(orchestrator ? new Choice(Orchestrator.Id, "Orchestrator") : choice);
                if (orchestrator ? Orchestrator.Is(model) : choice.Value == model) _models.SelectedIndex = i;
            }
            _planner.Load(catalog, Orchestrator.Planners(catalog), planner, m => Orchestrator.IdFor(m.Value) == model);
            _executor.Load(catalog, Orchestrator.Executors(catalog), executor, m => false);
            if (_models.SelectedIndex < 0 && Agent == null && _models.Items.Count > 0) _models.SelectedIndex = 0;
            FillLevels(J.Str(saved, "thoughtLevel"));
            _filling = false;
            // Roles that are only filled in here are not saved yet, and can be.
            _saved = OrchestratorSelected && CanSave && (_planner.Value != planner || _executor.Value != executor) ? "" : CurrentChoice();
        }

        private void FillLevels(string value)
        {
            bool filling = _filling;
            _filling = true;
            _levels.Items.Clear();
            var model = _models.SelectedItem as Choice;
            var levels = model == null ? new List<Choice>() : Choice.LevelsFor(_catalog, model.Value, Kind);
            _levels.Items.Add(new Choice(null, levels == null ? Choice.UnknownLevels :
                model != null && Kind == "antigravity" && levels.Count == 0 ? Choice.NotSupported : Choice.AgentDefault));
            _levels.SelectedIndex = 0;
            foreach (var level in levels ?? new List<Choice>())
            {
                int index = _levels.Items.Add(level);
                if (level.Value == value) _levels.SelectedIndex = index;
            }
            _filling = filling;
        }

        private string CurrentChoice() => OrchestratorSelected ? "orchestrator|" + _planner.Value + "|" + _executor.Value :
            (_models.SelectedItem as Choice)?.Value + "|" + (_levels.SelectedItem as Choice)?.Value;

        private bool CanSave => _models.SelectedIndex >= 0 && (OrchestratorSelected
            ? _planner.Value != null && _executor.Value != null
            : (_levels.SelectedItem as Choice)?.Name != Choice.UnknownLevels);

        /// <summary>The boxes hold a choice that is not saved yet.</summary>
        private bool Dirty => Agent != null && _shown != null && _models.SelectedIndex >= 0 && CurrentChoice() != _saved;

        private void Changed()
        {
            if (!_filling) Sync();
        }

        /// <summary>What can be used now, and where everything goes.</summary>
        private void Sync()
        {
            bool ready = _busy == null && Installed, registered = Agent != null, models = _models.Items.Count > 0, roles = OrchestratorSelected;
            _enabled.Enabled = _busy == null;
            _models.Enabled = ready && models;
            _levels.Enabled = ready && _levels.Items.Count > 1;
            _levels.Visible = _levelLabel.Visible = !roles;
            _planner.Sync(roles, ready);
            _executor.Sync(roles, ready);
            _busyText.Text = _busy ?? "";
            _busyText.Visible = _busy != null;
            _save.Text = registered ? "Save" : "Register";
            bool save = _busy == null && (registered ? Dirty : models);
            _save.Visible = save;
            _save.Enabled = ready && CanSave;
            _revert.Visible = save && registered;
            _check.Text = registered ? "Re-check models" : "Load models";
            _check.Visible = _busy == null && !save;
            _check.Enabled = ready;
            _arrange();
        }

        private async Task Execute(string action)
        {
            if (_busy != null || Stopped || _tray.Cli == null) return;
            var args = new List<string> { "agents", action, Kind };
            if (action == "register" || action == "set-default")
            {
                if (!CanSave) return;
                bool roles = OrchestratorSelected;
                args.AddRange(new[] { "--model", roles ? Orchestrator.IdFor(_planner.SelectedModel.Value) : ((Choice)_models.SelectedItem).Value });
                if (roles) args.AddRange(new[] { "--orchestrator", J.Write(new Dictionary<string, string> { { "planner", _planner.Value }, { "executor", _executor.Value } }) });
                if (!roles && _levels.SelectedItem is Choice level && level.Value != null) args.AddRange(new[] { "--effort", level.Value });
                else if (action == "set-default") args.Add("--clear-effort");
            }
            args.Add("--json");
            _error = null;
            _busy = action == "probe" || action == "refresh" ? "Checking models…" : "Saving…";
            Render();
            try
            {
                var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), args.ToArray());
                if (Stopped) return;
                if (!result.Ok) throw new InvalidOperationException(DialogHost.FormatCliError(result));
                if (action == "probe") { _probed = J.Obj(result.Json, "catalog"); return; }
                await _tray.RefreshAsync();
                if (Stopped) return;
                if (_tray.LastError != null) throw new InvalidOperationException(_tray.LastError);
                // Saved: the boxes show what the snapshot says now.
                if (action == "register" || action == "set-default") _probed = _shown = null;
            }
            catch (Exception error) { _error = error.Message; }
            finally
            {
                _busy = null;
                Render();
            }
        }

        // ------------------------------------------------------------------ logins

        private string LoginNote => Kind == "claude" ? "Running jobs keep their login. Claude Code keeps its own." :
            Kind == "antigravity" ? "Running jobs keep their login. AGY and Antigravity keep the Windows login." :
            "Running jobs keep their login. The Codex app keeps its own.";

        /// <summary>The saved logins; until they are read, the one in use. Its usage is the one shown above.</summary>
        private List<SavedLogin> ShownLogins()
        {
            var current = J.Str(Provider, "login", "id");
            var usage = J.Obj(Provider, "usage");
            if (Logins != null) return Logins.Select(l => l.Selected && l.Id == current ? l.WithUsage(usage) : l).ToList();
            if (current == null) return new List<SavedLogin>();
            return new List<SavedLogin> { new SavedLogin(new Dictionary<string, object> {
                { "id", current }, { "email", _tray.LoginEmail(Kind) }, { "selected", true }, { "usage", usage } }) };
        }

        private void RenderLogins()
        {
            var logins = ShownLogins();
            bool adding = _signIn != null;
            _loginsWait.Visible = _loginError == null && _loginBusy == null && Logins == null && _tray.ReadingLogins(Kind);
            _loginNote.Text = _loginError?.Split('\n')[0] ?? _loginBusy ?? (_loginsWait.Visible ? "Reading the saved logins…" : LoginNote);
            _loginNote.ForeColor = _loginError != null ? Ui.Red : Ui.Muted;
            _loginDetails.Visible = _loginError != null;
            _add.Text = adding ? "Cancel" : "Add login";
            bool ready = _loginBusy == null && _tray.Snapshot != null;
            _add.Enabled = adding || ready;
            bool failed = _loginError != null || _tray.Snapshot == null && _tray.Problem != null;
            bool Waiting(SavedLogin l) => l.Windows.Count == 0 && !l.SignedOut && !failed && (l.Kept || _tray.ReadingLogins(Kind) || l.Selected && _tray.ReadingUsage);
            var columns = PlanWindow.Columns(logins);

            var shown = ready + "\n" + string.Join("|", columns.Select(w => w.Name)) + "\n" +
                string.Join("\n", logins.Select(l => string.Join("|", l.Id, l.Email, l.Selected, l.SignedOut, l.Usage, l.LoginExpiresAt, Waiting(l))));
            if (shown == _loginsShown) return;
            _loginsShown = shown;
            foreach (var row in _logins.Controls.OfType<LoginRow>().ToList()) row.Dispose();
            foreach (var header in _logins.Controls.OfType<LoginHeader>().ToList()) header.Dispose();
            // The limits' names once, above the logins that show them.
            if (columns.Count > 0 && logins.Any(l => l.Windows.Count > 0)) _logins.Controls.Add(new LoginHeader(_look, columns, _pools));
            foreach (var login in logins)
            {
                var row = new LoginRow(_look, Kind, login, ready, _pools, columns, Waiting(login));
                row.Use += async () => await SwitchAsync(login);
                row.SignIn += async () => await SignInAsync(login);
                row.Remove += async () => await RemoveAsync(login);
                _tip.SetToolTip(row, TrayModel.Join(SavedLogin.Tag(Kind, login.Id), login.Usage, login.LoginExpiresAt.HasValue
                    ? "signed in until " + login.LoginExpiresAt.Value.ToLocalTime().ToString("yyyy-MM-dd") : null));
                _logins.Controls.Add(row);
            }
        }

        /// <summary>Reads the saved logins once the page is shown.</summary>
        public void Open()
        {
            if (_loginsAsked || _tray.Snapshot == null || !Installed) return;
            _loginsAsked = true;
            _ = LoadLoginsAsync();
        }

        /// <summary>Reads the saved logins: when the page is first shown, on Refresh and after a change.</summary>
        public Task LoadLoginsAsync()
        {
            if (_loading != null) return _loading;
            // A sign-in or a switch holds the lock, and reads them again when it is done.
            if (_tray.Smoke || _tray.Cli == null || !Installed || Stopped || _loginBusy != null) return Task.CompletedTask;
            _loading = ReadLoginsAsync();
            Render();
            return _loading;
        }

        private async Task ReadLoginsAsync()
        {
            try
            {
                await _tray.ReadLoginsAsync(Kind);
                if (_loginBusy == null) _loginError = null;
            }
            catch (Exception error) { _loginError = error.Message; }
            finally
            {
                _loading = null;
                Render();
            }
        }

        /// <summary>Runs one change of the logins at a time. `run` says whether they are to be read again.</summary>
        private async Task LoginOperation(string text, Func<Task<bool>> run)
        {
            if (_loginBusy != null || Stopped || _tray.Cli == null) return;
            bool read = false;
            _loginError = null;
            _loginBusy = text;
            Render();
            try
            {
                // Reading the logins and changing them hold the same lock.
                if (_loading != null) await _loading;
                _loginError = null;
                if (!Stopped) read = await run();
            }
            catch (Exception error) { _loginError = error.Message; }
            finally
            {
                _loginBusy = null;
                Render();
            }
            if (read) _ = LoadLoginsAsync();
        }

        private async Task<CliResult> Accounts(TimeSpan timeout, CancellationToken cancel, params string[] args)
        {
            var result = await _tray.Cli.RunAsync(timeout, cancel, new[] { "accounts" }.Concat(args).ToArray());
            if (!result.Canceled && (result.TimedOut || result.ExitCode != 0))
                throw new InvalidOperationException(SavedLogin.FormatError(result, signIn: args[0] == "enroll"));
            return result;
        }

        private Task SwitchAsync(SavedLogin login) => LoginOperation("Switching to " + login.DisplayName + "…", async () =>
        {
            var result = await Accounts(TimeSpan.FromSeconds(90), CancellationToken.None, "switch", Kind, login.Id, "--json");
            // Also with the window closed: the tray shows the new login's models and usage.
            if (_tray.IsExiting) return false;
            foreach (var row in Logins ?? new List<SavedLogin>()) row.Selected = row.Id == login.Id;
            if (J.Bool(result.Json, "changed")) await LoginChangedAsync();
            return true;
        });

        /// <summary>Adds a login, or signs one of AgentMux's own in again. The browser does the rest.</summary>
        private Task SignInAsync(SavedLogin again) => LoginOperation("Finish signing in in your browser…", async () =>
        {
            var signIn = _signIn = new CancellationTokenSource();
            CliResult result;
            try
            {
                Render();
                result = await Accounts(TimeSpan.FromMinutes(7), signIn.Token, "enroll", Kind, again?.Id);
            }
            finally { _signIn = null; }
            if (result.Canceled || _tray.IsExiting) return false;
            if (again?.Selected == true) await LoginChangedAsync();
            return true;
        });

        private async Task RemoveAsync(SavedLogin login)
        {
            if (_loginBusy != null || !DialogHost.ShowOwnedConfirm(FindForm(), "Remove login", login.RemoveMessage(Kind), "Remove", MessageBoxIcon.Warning)) return;
            await LoginOperation("Removing " + login.DisplayName + "…", async () =>
            {
                await Accounts(TimeSpan.FromSeconds(60), CancellationToken.None, "remove", Kind, login.Id, login.Email == "" ? null : login.Email, "--json");
                Logins?.RemoveAll(l => l.Id == login.Id);
                return true;
            });
        }

        /// <summary>Another login has its own models, plan usage and Claude status line state: read them all again.</summary>
        private async Task LoginChangedAsync()
        {
            var models = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), "agents", Agent == null ? "probe" : "refresh", Kind, "--json");
            if (_tray.IsExiting) return;
            if (!models.Ok) _error = "The login changed, but its models could not be read. " + DialogHost.FormatCliError(models);
            else if (Agent == null) _probed = J.Obj(models.Json, "catalog");
            await _tray.RefreshAsync(true);
        }

        // ------------------------------------------------------------------ layout

        /// <summary>Places everything for this width. Returns the height it takes.</summary>
        public int Arrange(int width)
        {
            var look = _look();
            int P(double n) => look.P(n);
            int Rows(int n) => n == 0 ? 0 : P(n * Row + (n - 1) * RowGap);
            int Fit(UiText text) => look.Width(text.Text, text.Font) + P(2);
            void Put(Control c, int left, int top, int w, int h) => c.SetBounds(left, top, Math.Max(0, w), h);
            int gap = P(10), pad = P(14), y = 0;

            _state.SetBounds(0, y, width, P(46));
            int x = pad;
            foreach (var text in new[] { _name, _info })
            {
                Put(text, x, P(10), Fit(text), P(26));
                x = text.Right + pad;
            }
            Put(_update, x, P(8), _update.Fit(), P(30));
            Put(_enabled, width - pad - P(42), P(11), P(42), P(24));
            Put(_on, _enabled.Left - P(8) - Fit(_on), P(10), Fit(_on), P(26));
            y += _state.Height;

            if (_notices.Controls.Count > 0)
            {
                y += gap;
                // Inside the card's round corners.
                int at = P(1), row = P(40), inset = P(8);
                foreach (Control panel in _notices.Controls)
                {
                    panel.SetBounds(inset, at, width - 2 * inset, row);
                    int right = panel.Width - (pad - inset);
                    foreach (var button in panel.Controls.OfType<UiButton>().Reverse())
                    {
                        Put(button, right - button.Fit(), P(7), button.Fit(), P(26));
                        right = button.Left - pad;
                    }
                    Put(panel.Controls[0], pad - inset, 0, right - (pad - inset), row);
                    at += row;
                }
                _notices.SetBounds(0, y, width, at + P(1));
                y += _notices.Height;
            }
            Put(_checking, x - pad + P(4), P(15), P(16), P(16));
            if (_tray.Snapshot == null) return Logins == null ? y : ArrangeLogins(width, y + gap);
            if (!Installed) return y;

            // Usage and defaults, side by side and equally high.
            y += gap;
            int half = (width - gap) / 2, body = P(UiCard.Head + 12);
            int rows = Rows(_plan.Count), note = _usageNote.Text == "" ? 0 : P(_usageNote.Wrap ? 60 : 20), between = rows > 0 && note > 0 ? P(10) : 0;
            int cards = body + Math.Max(rows + between + note, Rows(OrchestratorSelected ? 3 : 2)) + pad;
            int action = _hint?.Action == null ? 0 : _usageAction.Fit();
            _usage.SetBounds(0, y, half, cards);
            Put(_seen, 2 * pad + _usage.TitleWidth, P(4), half - 3 * pad - _usage.TitleWidth, P(30));
            Put(_windows, pad, body, half - 2 * pad, rows);
            int wait = _usageWait.Visible ? P(24) : 0;
            Put(_usageWait, pad, body + rows + between + P(2), P(16), P(16));
            Put(_usageNote, pad + wait, body + rows + between, half - 2 * pad - wait - (action > 0 ? action + pad : 0), note);
            Put(_usageAction, half - pad - action, body + rows + between, action, P(20));

            _defaults.SetBounds(half + gap, y, width - half - gap, cards);
            int end = _defaults.Width - pad, label = P(66), box = pad + label + gap, level = P(98);
            Put(_busyText, 2 * pad + _defaults.TitleWidth, P(4), end - 2 * pad - _defaults.TitleWidth, P(30));
            Put(_save, end - _save.Fit(), P(5), _save.Fit(), P(28));
            Put(_revert, _save.Left - P(8) - _revert.Fit(), P(5), _revert.Fit(), P(28));
            Put(_check, end - _check.Fit(), P(5), _check.Fit(), P(28));
            void Field(int index, UiText text, UiSelect main, UiSelect second)
            {
                int top = body + index * P(Row + RowGap);
                Put(text, pad, top, label, P(Row));
                Put(main, box, top, end - box - (second == null ? 0 : level + gap), P(Row));
                if (second != null) Put(second, end - level, top, level, P(Row));
            }
            Field(0, _modelLabel, _models, null);
            Field(1, _levelLabel, _levels, null);
            Field(1, _planner.Label, _planner.Model, _planner.Level);
            Field(2, _executor.Label, _executor.Model, _executor.Level);
            return ArrangeLogins(width, y + cards + gap);
        }

        private int ArrangeLogins(int width, int y)
        {
            var look = _look();
            int P(double n) => look.P(n);
            void Put(Control c, int left, int top, int w, int h) => c.SetBounds(left, top, Math.Max(0, w), h);
            int pad = P(14), edge = width - pad, start = pad + _logins.TitleWidth + P(12);
            Put(_loginsWait, start, P(11), P(16), P(16));
            if (_loginsWait.Visible) start += P(24);
            Put(_add, edge - _add.Fit(), P(5), _add.Fit(), P(28));
            edge = _add.Left - pad;
            Put(_loginDetails, edge - _loginDetails.Fit(), P(5), _loginDetails.Fit(), P(28));
            if (_loginError != null) edge = _loginDetails.Left - pad;
            Put(_loginNote, start, P(4), edge - start, P(30));
            int bottom = P(UiCard.Head);
            foreach (var header in _logins.Controls.OfType<LoginHeader>())
            {
                header.SetBounds(P(1), bottom, width - P(2), P(header.Tall));
                bottom = header.Bottom;
            }
            foreach (var login in _logins.Controls.OfType<LoginRow>())
            {
                login.SetBounds(P(1), bottom, width - P(2), P(LoginGrid.Row));
                bottom = login.Bottom;
            }
            _logins.SetBounds(0, y, width, bottom + P(5));
            return y + _logins.Height;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _signIn?.Cancel();
                _tip.Dispose();
            }
            base.Dispose(disposing);
        }

        // ------------------------------------------------------------------ smoke

        /// <summary>Goes through every model and effort. It only reads: switching must use the cached snapshot.</summary>
        public void CheckSelections(StringBuilder report)
        {
            void Require(bool ok, string problem) { if (!ok) throw new InvalidOperationException(Kind + ": " + problem); }
            Require(_save.Text == (Agent == null ? "Register" : "Save"), "wrong save button");
            Require(!Dirty, "changed without a choice");
            var live = Choice.FromCatalog(_catalog, "models").Select(m => m.Value).ToList();
            Require(Kind != "antigravity" || _models.Items.Cast<Choice>().Count(m => Orchestrator.Is(m.Value)) == (live.Any(Orchestrator.Is) ? 1 : 0), "wrong orchestrator entry");
            int before = _models.SelectedIndex;
            for (int i = 0; i < _models.Items.Count; i++)
            {
                _models.SelectedIndex = i;
                Require(Agent == null || i == before || Dirty, "another model cannot be saved");
                var model = (Choice)_models.Items[i];
                if (OrchestratorSelected)
                {
                    _planner.Check(J.Str(Agent, "defaults", "orchestrator", "planner"));
                    _executor.Check(J.Str(Agent, "defaults", "orchestrator", "executor"));
                    Require(_planner.Model.Items.Cast<Choice>().All(m => live.Contains(Orchestrator.IdFor(m.Value))), "wrong planner options");
                    Require(!_save.Enabled || (_planner.Value != null && _executor.Value != null), "incomplete orchestrator can be saved");
                    continue;
                }
                var own = J.Get(_catalog, "modelThoughtLevels", model.Value) as System.Collections.IList;
                bool agy = Kind == "antigravity";
                var expected = own != null ? own.OfType<string>().ToList() : agy ? new List<string>() :
                    Choice.FromCatalog(_catalog, "thoughtLevels").Select(l => l.Value).ToList();
                var shown = _levels.Items.Cast<Choice>().ToList();
                Require(shown.Skip(1).Select(l => l.Value).SequenceEqual(expected), "wrong effort options");
                var first = !agy || expected.Count > 0 ? Choice.AgentDefault : own != null ? Choice.NotSupported : Choice.UnknownLevels;
                Require(shown[0].Value == null && shown[0].Name == first, "wrong effort hint");
                Require(shown.All(l => l.Value != "xhigh" || l.Name == "XHigh"), "wrong effort label");
                Require(expected.Count > 0 || !_levels.Enabled, "effort enabled without options");
            }
            if (Agent != null)
            {
                // A refresh keeps a choice that is not saved yet; loading the saved one again drops it.
                var chosen = CurrentChoice();
                Render();
                Require(CurrentChoice() == chosen, "a refresh dropped the choice");
                _shown = null;
                Render();
                Require(!Dirty && _models.SelectedIndex == before, "Revert did not bring the saved choice back");
            }
            report.AppendLine("agent " + Kind + " " + _save.Text + " models=" + _models.Items.Count + (UpdateAlert != null ? " offers=" + _update.Text : ""));
        }

        /// <summary>The Claude usage line. Clicks Connect only when asked to.</summary>
        public void CheckUsage(StringBuilder report, bool click = false)
        {
            report.AppendLine("claude usage rows=" + _plan.Count + " action=" + (_hint?.Action == null ? "none" : _usageAction.Text) + " text=" + (_hint?.Text ?? "none"));
            if (_hint?.Detail != null) report.AppendLine("claude usage detail=" + _hint.Detail.Replace("\n", " "));
            if (click) _usageAction.PerformClick();
        }

        /// <summary>Shows the given logins, and says what each row offers.</summary>
        public void CheckLogins(StringBuilder report, string json)
        {
            _tray.Logins[Kind] = SavedLogin.Parse(json);
            Render();
            foreach (var row in Rows) report.AppendLine("login " + Kind + " " + row);
        }

        public IEnumerable<string> Rows => _logins.Controls.OfType<LoginRow>().Select(row => row.Describe());

        /// <summary>Signs a login in, through the fake CLI of scripts/verify-tray.mjs only.</summary>
        public async Task CheckSignIn(StringBuilder report, string id)
        {
            await SignInAsync(Logins.First(l => l.Id == id));
            report.AppendLine("login " + Kind + " signed in " + id + " error=" + (_loginError ?? _error ?? "none"));
        }

        /// <summary>Uses another login, through the fake CLI of scripts/verify-tray.mjs only.</summary>
        public async Task CheckSwitch(StringBuilder report, string id)
        {
            await SwitchAsync(Logins.First(l => l.Id == id));
            report.AppendLine("login " + Kind + " now " + Logins.First(l => l.Selected).Id + " error=" + (_loginError ?? _error ?? "none"));
        }
    }

    /// <summary>Where the login table puts its columns, in the header and in every row alike: the name, a cell for
    /// each limit, then the action. Sizes are at 96 DPI.</summary>
    internal static class LoginGrid
    {
        public const int Pad = 13, Names = 230, Action = 84, Gap = 16, Row = 52;

        /// <summary>Each cell's left edge, and the width they share, in a row or header this wide.</summary>
        public static int[] Cells(Look look, int width, int count, out int each)
        {
            int left = Left(look), right = width - look.P(Pad + Action + 20), gap = look.P(Gap);
            each = count == 0 ? 0 : Math.Max(look.P(40), (right - left - gap * (count - 1)) / count);
            var cells = new int[count];
            for (int i = 0; i < count; i++) cells[i] = left + i * (each + gap);
            return cells;
        }

        public static int Left(Look look) => look.P(Pad + Names + Gap);

        /// <summary>Where the longest one fits, a cell says "52% · Dec 22 12:00" on one line with a bar under it;
        /// otherwise the share and the reset on two lines. Cells of one width say it alike, in every row.</summary>
        public static bool Wide(Look look, int each) =>
            look.Width("100%", look.Bold) + look.P(6) + look.Width("· Sep 30 00:00", look.Small) <= each;

        /// <summary>"5 hours", "Week": the pool, if any, stands once above its limits.</summary>
        public static string Title(PlanWindow w) => w.Label == "5h" ? "5 hours" : w.Label;
    }

    /// <summary>The limits' names, once above the logins.</summary>
    internal sealed class LoginHeader : UiPanel
    {
        private readonly Func<Look> _look;
        private readonly List<PlanWindow> _columns;
        private readonly ICollection<string> _pools;

        public LoginHeader(Func<Look> look, List<PlanWindow> columns, ICollection<string> pools) : base(Color.White)
        {
            _look = look;
            _columns = columns;
            _pools = pools;
            AccessibleName = "Limits: " + string.Join("; ", columns.Select(w => w.LongName));
        }

        /// <summary>The header's height at 96 DPI: a second line for the pools' names, where there are pools.</summary>
        public int Tall => _columns.Any(w => w.Pool != null) ? 44 : 26;

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var look = _look();
            var cells = LoginGrid.Cells(look, Width, _columns.Count, out var each);
            bool pooled = Tall > 26;
            int line = look.P(18), top = pooled ? look.P(22) : 0;
            for (int i = 0; i < _columns.Count; i++)
            {
                var w = _columns[i];
                var color = w.Spare(_pools) ? Ui.Off : Ui.Muted;
                if (pooled && w.Pool != null && (i == 0 || _columns[i - 1].Pool != w.Pool))
                {
                    int span = _columns.Skip(i).TakeWhile(c => c.Pool == w.Pool).Count();
                    Ui.Text(e.Graphics, w.Pool, look.Small, new Rectangle(cells[i], look.P(4), span * each + (span - 1) * look.P(LoginGrid.Gap), line), color);
                }
                Ui.Text(e.Graphics, LoginGrid.Title(w), look.Small, new Rectangle(cells[i], top, each, pooled ? line : Height), color);
            }
        }
    }

    /// <summary>One saved login: who it is, what is left of its plan, and what can be done with it.</summary>
    internal sealed class LoginRow : UiPanel
    {
        private readonly Func<Look> _look;
        private readonly SavedLogin _login;
        private readonly string _name, _note, _state;
        private readonly Color _noteColor;
        private readonly List<PlanWindow> _columns;
        private readonly UiSpinner _wait;
        private readonly ICollection<string> _pools;
        private readonly UiButton _use, _again, _remove;
        public event Action Use, SignIn, Remove;

        public LoginRow(Func<Look> look, string kind, SavedLogin login, bool ready, ICollection<string> pools, List<PlanWindow> columns, bool waiting) : base(Color.White)
        {
            _look = look;
            _login = login;
            _pools = pools;
            var now = DateTime.UtcNow;
            var warning = login.SignedOut ? "Signed out" : login.ExpiryText(now);
            bool again = login.CanSignInAgain(kind, now);
            _name = login.Name(kind);
            // Under the name stands only what matters now.
            _note = warning ?? login.Seen ?? "";
            _noteColor = warning == null ? Ui.Muted : Ui.Amber;
            _state = waiting || login.Windows.Count > 0 ? null : login.SignedOut ? "Sign in to see usage" : "Usage not available";
            _columns = waiting || _state != null ? new List<PlanWindow>() : columns;
            if (waiting) Controls.Add(_wait = new UiSpinner { BackColor = Color.White });

            UiButton Button(string text, ButtonStyle style, Action click)
            {
                var button = new UiButton(look, text, style) { Enabled = ready, AccessibleName = text + " " + login.DisplayName };
                button.Click += (s, e) => click();
                Controls.Add(button);
                return button;
            }
            if (login.SignedOut && again) _use = Button("Sign in", ButtonStyle.Soft, () => SignIn?.Invoke());
            else if (!login.Selected) _use = Button("Use", ButtonStyle.Soft, () => Use?.Invoke());
            if (again && !login.SignedOut) _again = Button("Sign in again", ButtonStyle.Link, () => SignIn?.Invoke());
            if (login.CanRemove) _remove = Button("Remove", ButtonStyle.Link, () => Remove?.Invoke());
            AccessibleName = _name + (_note == "" ? "" : ", " + _note) + ", " + (waiting ? "Reading usage" : login.Usage) + (login.Selected ? ", current" : "");
        }

        public string Describe() => _login.Id + (_login.Selected ? " [current]" : "") + " name=" + _name + " note=" + _note +
            " usage=" + (_wait != null ? "reading" : _login.Usage) + " columns=" + string.Join(",", _columns.Select(w => w.Name)) +
            (_login.Windows.Any(w => w.Spare(_pools)) ? " gray=" + string.Join(",", _login.Windows.Where(w => w.Spare(_pools)).Select(w => w.Name)) : "") +
            " offers=" + string.Join(",", new[] { _use, _again, _remove }.Where(b => b != null).Select(b => b.Text));

        // The row is inside the card's 1 px edge.
        private int Pad => _look().P(LoginGrid.Pad);
        private int ActLeft => Width - Pad - _look().P(LoginGrid.Action);
        /// <summary>The name has its column to itself; the note, Sign in again and Remove stand under it.</summary>
        private bool Second => _note != "" || _again != null || _remove != null;
        private int NameTop => _look().P(Second ? 6 : 16);

        protected override void OnLayout(LayoutEventArgs e)
        {
            base.OnLayout(e);
            var look = _look();
            _use?.SetBounds(ActLeft, look.P(11), look.P(84), look.P(30));
            _wait?.SetBounds(LoginGrid.Left(look), look.P(18), look.P(16), look.P(16));
            int x = Pad + (_note == "" ? 0 : look.Width(_note, look.Small) + look.P(10));
            if (_again != null) { _again.SetBounds(x, look.P(26), _again.Fit(), look.P(20)); x = _again.Right + look.P(10); }
            _remove?.SetBounds(x, look.P(26), _remove.Fit(), look.P(20));
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var look = _look();
            var g = e.Graphics;
            int P(double n) => look.P(n);
            if (Top > P(UiCard.Head)) using (var line = new SolidBrush(Ui.Line)) g.FillRectangle(line, 0, 0, Width, P(1));
            int names = P(LoginGrid.Names);
            Ui.Text(g, _name, look.Bold, new Rectangle(Pad, NameTop, names, P(20)), Ui.Ink);
            Ui.Text(g, _note, look.Small, new Rectangle(Pad, P(26), names, P(20)), _noteColor);
            if (_state != null) Ui.Text(g, _state, look.Small, new Rectangle(LoginGrid.Left(look), 0, ActLeft - LoginGrid.Left(look), Height), Ui.Muted);

            var cells = LoginGrid.Cells(look, Width, _columns.Count, out var each);
            bool wide = LoginGrid.Wide(look, each);
            for (int i = 0; i < _columns.Count; i++)
            {
                var column = _columns[i];
                var w = _login.Windows.FirstOrDefault(column.Same) ?? new PlanWindow { Pool = column.Pool, PoolId = column.PoolId, Label = column.Label, Missing = true };
                var percent = w.Left.HasValue || w.Missing ? w.Percent : "reset";
                var color = w.Color(_login.Seen != null || w.Spare(_pools));
                int x = cells[i];
                if (wide)
                {
                    int share = look.Width(percent, look.Bold);
                    Ui.Text(g, percent, look.Bold, new Rectangle(x, P(8), each, P(20)), color);
                    if (w.Reset != null) Ui.Text(g, "· " + w.Reset, look.Small, new Rectangle(x + share + P(6), P(8), each - share - P(6), P(20)), Ui.Muted);
                    Ui.Bar(g, new Rectangle(x, P(32), each, P(4)), w.Left, color);
                }
                else
                {
                    Ui.Text(g, percent, look.Bold, new Rectangle(x, P(6), each, P(20)), color);
                    if (w.Reset != null) Ui.Text(g, w.Reset, look.Small, new Rectangle(x, P(26), each, P(20)), Ui.Muted);
                }
            }
            if (_use == null) TextRenderer.DrawText(g, "Current", look.Bold, new Rectangle(ActLeft, 0, P(84), Height),
                _login.SignedOut ? Ui.Amber : Ui.Green, Ui.Plain | TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
        }
    }
}
