using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Change an agent's default model / thought level, enable or remove it, and edit role defaults.
    /// Reads `agentmux agents list --json`; writes through `agents set-default|enable|disable|remove|refresh|role-default`.</summary>
    internal sealed class SettingsDialog : TrayDialog
    {
        private static readonly string[] RoleLevels = { "none", "minimal", "low", "medium", "high", "xhigh", "max" };

        private readonly TrayContext _tray;
        private readonly ComboBox _agent = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 260 };
        private readonly CheckBox _enabled = new CheckBox { Text = "Enabled (valid spawn target)", AutoSize = true };
        private readonly ComboBox _model = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 380 };
        private readonly ComboBox _thought = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200 };
        private readonly Label _info = new Label { AutoSize = true, ForeColor = SystemColors.GrayText, Anchor = AnchorStyles.Left | AnchorStyles.Right, Margin = new Padding(3, 6, 3, 3) };
        private readonly Button _saveDefaults = new Button { Text = "Save defaults", AutoSize = true };
        private readonly Button _recheck = new Button { Text = "Re-check catalog", AutoSize = true };
        private readonly Button _remove = new Button { Text = "Remove agent…", AutoSize = true };
        private readonly ListView _roles = new ListView { View = View.Details, FullRowSelect = true, HideSelection = false, Height = 120, Dock = DockStyle.Fill, MultiSelect = false };
        private readonly TextBox _role = new TextBox { Width = 140 };
        private readonly ComboBox _roleLevel = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 110 };
        private readonly Button _setRole = new Button { Text = "Set", AutoSize = true };
        private readonly Button _clearRole = new Button { Text = "Clear selected", AutoSize = true };
        private Dictionary<string, object> _list;
        private bool _loading;
        private bool _thoughtLevelsAvailable;

        public SettingsDialog(TrayContext tray)
        {
            _tray = tray;
            Text = "Agent settings — AgentMux";
            FormBorderStyle = FormBorderStyle.Sizable;
            MaximizeBox = false;
            ClientSize = new Size(680, 620);
            MinimumSize = new Size(620, 540);

            var mainLayout = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 2,
                Padding = new Padding(10, 10, 10, 4),
            };
            mainLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            mainLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            mainLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            var agentGroup = new GroupBox { Text = "Agent", AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Dock = DockStyle.Fill };
            var grid = Ui.Grid(2);
            grid.Controls.Add(Ui.Label("Agent"), 0, 0); grid.Controls.Add(_agent, 1, 0);
            grid.Controls.Add(new Label(), 0, 1); grid.Controls.Add(_enabled, 1, 1);
            grid.Controls.Add(Ui.Label("Default model"), 0, 2); grid.Controls.Add(_model, 1, 2);
            grid.Controls.Add(Ui.Label("Thought level"), 0, 3); grid.Controls.Add(_thought, 1, 3);
            var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill };
            actions.Controls.AddRange(new Control[] { _saveDefaults, _recheck, _remove });
            grid.Controls.Add(actions, 1, 4);
            grid.Controls.Add(_info, 1, 5);
            agentGroup.Controls.Add(grid);

            var roleGroup = new GroupBox { Text = "Role defaults (thought level per role, all agents)", Dock = DockStyle.Fill, Margin = new Padding(0, 8, 0, 0) };
            var roleGrid = Ui.Grid(1);
            roleGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            roleGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            _roles.Columns.Add("Role", 200);
            _roles.Columns.Add("Thought level", 160);
            roleGrid.Controls.Add(_roles, 0, 0);
            var roleEdit = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill };
            roleEdit.Controls.AddRange(new Control[] { Ui.Label("Role"), _role, Ui.Label("Level"), _roleLevel, _setRole, _clearRole });
            roleGrid.Controls.Add(roleEdit, 0, 1);
            roleGroup.Controls.Add(roleGrid);
            foreach (var level in RoleLevels) _roleLevel.Items.Add(level);
            _roleLevel.SelectedItem = "high";

            mainLayout.Controls.Add(agentGroup, 0, 0);
            mainLayout.Controls.Add(roleGroup, 0, 1);
            SetContent(mainLayout);

            var close = new Button { Text = "Close", AutoSize = true, DialogResult = DialogResult.Cancel };
            SetFooterButtons(close);
            CancelButton = close;

            _agent.SelectedIndexChanged += (s, e) => { if (!_loading) ShowAgent(); };
            _model.SelectedIndexChanged += (s, e) =>
            {
                if (_loading) return;
                FillLevels(J.Obj(Agent(Kind), "catalog"), _thought.SelectedItem is Choice c ? c.Value : null);
                UpdateControlStates();
            };
            _enabled.CheckedChanged += async (s, e) =>
            {
                if (_loading) return;
                var kind = Kind;
                if (kind == null) return;
                var targetEnabled = _enabled.Checked;
                if (!targetEnabled)
                {
                    var confirmed = Confirm(
                        "Disable " + TrayModel.KindLabel(kind) + "?" + Environment.NewLine + Environment.NewLine +
                        "New sessions will not be able to spawn " + TrayModel.KindLabel(kind) + " until it is re-enabled. Running sessions are not affected.",
                        "Disable",
                        "AgentMux — Disable agent");
                    if (!confirmed)
                    {
                        _loading = true;
                        _enabled.Checked = true;
                        _loading = false;
                        return;
                    }
                }
                await RunCommandAndReloadAsync(
                    (targetEnabled ? "Enabling " : "Disabling ") + TrayModel.KindLabel(kind) + "…",
                    kind,
                    "agents", targetEnabled ? "enable" : "disable", kind, "--json");
            };
            _saveDefaults.Click += async (s, e) => await SaveDefaultsAsync();
            _recheck.Click += async (s, e) => await RecheckAsync();
            _remove.Click += async (s, e) => await RemoveAsync();
            _roles.SelectedIndexChanged += (s, e) =>
            {
                if (_roles.SelectedItems.Count > 0)
                {
                    _role.Text = _roles.SelectedItems[0].Text;
                    _roleLevel.SelectedItem = _roles.SelectedItems[0].SubItems[1].Text;
                }
                if (!_loading) UpdateControlStates();
            };
            _role.TextChanged += (s, e) => { if (!_loading) UpdateControlStates(); };
            _setRole.Click += async (s, e) =>
            {
                var role = _role.Text.Trim();
                if (role.Length == 0 || !(_roleLevel.SelectedItem is string level)) return;
                await RunCommandAndReloadAsync("Saving role default…", Kind, "agents", "role-default", role, "--thought", level, "--json");
            };
            _clearRole.Click += async (s, e) =>
            {
                if (_roles.SelectedItems.Count == 0) return;
                await RunCommandAndReloadAsync("Clearing role default…", Kind, "agents", "role-default", _roles.SelectedItems[0].Text, "--clear", "--json");
            };

            UpdateControlStates();
            Shown += async (s, e) => await RunBusyAsync("Loading agent settings…", () => ReloadCoreAsync(null));
        }

        private string Kind => (_agent.SelectedItem as Choice)?.Value;

        private Dictionary<string, object> Agent(string kind) =>
            J.List(_list, "agents").FirstOrDefault(a => J.Str(a, "kind") == kind);

        protected override void UpdateControlStates()
        {
            var hasAgent = Kind != null && Agent(Kind) != null;
            var hasModel = hasAgent && _model.SelectedItem is Choice;
            var hasRoleSelected = _roles.SelectedItems.Count > 0;
            var hasRoleInput = _role.Text.Trim().Length > 0;

            _agent.Enabled = !IsBusy && _agent.Items.Count > 0;
            _enabled.Enabled = !IsBusy && hasAgent;
            _model.Enabled = !IsBusy && hasAgent;
            _thought.Enabled = !IsBusy && hasAgent && _thoughtLevelsAvailable;
            _saveDefaults.Enabled = !IsBusy && hasAgent && hasModel;
            _recheck.Enabled = !IsBusy && hasAgent;
            _remove.Enabled = !IsBusy && hasAgent;

            _roles.Enabled = !IsBusy;
            _role.Enabled = !IsBusy;
            _roleLevel.Enabled = !IsBusy;
            _setRole.Enabled = !IsBusy && hasRoleInput;
            _clearRole.Enabled = !IsBusy && hasRoleSelected;
        }

        private async Task ReloadCoreAsync(string select)
        {
            if (_tray.IsExiting || IsDisposed) return;
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(30), "agents", "list", "--json");
            if (_tray.IsExiting || IsDisposed) return;
            if (!result.Ok)
            {
                _info.Text = "Could not read the registry: " + result.ErrorMessage;
                UpdateControlStates();
                return;
            }
            _list = result.Json;
            var keep = select ?? Kind;
            _loading = true;
            _agent.Items.Clear();
            foreach (var agent in J.List(_list, "agents"))
                _agent.Items.Add(new Choice(J.Str(agent, "kind"), J.Str(agent, "label"), true));
            _roles.Items.Clear();
            if (J.Obj(_list, "roleDefaults") is Dictionary<string, object> roles)
            {
                foreach (var pair in roles.OrderBy(p => p.Key))
                    _roles.Items.Add(new ListViewItem(new[] { pair.Key, J.Str(pair.Value, "thoughtLevel") ?? "" }));
            }
            if (_agent.Items.Count > 0) Ui.Select(_agent, keep);
            _loading = false;
            ShowAgent();
        }

        /// <summary>Show only the levels the chosen model offers. A level the model does not offer
        /// (or a model with no levels) falls back to the agent default, which Save stores as no level.</summary>
        private void FillLevels(object catalog, string keep)
        {
            var model = _model.SelectedItem is Choice m ? m.Value : null;
            var levels = Choice.LevelsFor(catalog, model);
            var any = Choice.FromCatalog(catalog, "thoughtLevels").Count > 0;
            _thoughtLevelsAvailable = levels.Count > 0;
            _thought.Items.Clear();
            _thought.Items.Add(new Choice(null, _thoughtLevelsAvailable ? "(agent default)" : any ? "(this model has no thought level)" : "(not offered by this agent)"));
            foreach (var l in levels) _thought.Items.Add(l);
            if (keep != null && levels.Any(l => l.Value == keep)) Ui.Select(_thought, keep);
            else _thought.SelectedIndex = 0;
        }

        private void ShowAgent()
        {
            var agent = Agent(Kind);
            _loading = true;
            _model.Items.Clear();
            _thought.Items.Clear();
            _thoughtLevelsAvailable = false;
            if (agent == null)
            {
                _enabled.Checked = false;
                _info.Text = "No agents are registered. Use Agents → Register agent…";
                _loading = false;
                UpdateControlStates();
                return;
            }
            _enabled.Checked = J.Bool(agent, "enabled");
            var catalog = J.Obj(agent, "catalog");
            foreach (var m in Choice.FromCatalog(catalog, "models")) _model.Items.Add(m);
            Ui.Select(_model, J.Str(agent, "defaults", "model"));
            FillLevels(catalog, J.Str(agent, "defaults", "thoughtLevel"));
            var info = J.Obj(agent, "agentInfo");
            _info.Text = "Transport " + J.Str(agent, "transport") +
                (info != null ? " · " + J.Str(info, "name") + " " + J.Str(info, "version") : "") +
                " · catalog checked " + J.Ago(J.Str(catalog, "observedAt")) +
                Environment.NewLine + "Default changes apply to new sessions, not running ones.";
            _loading = false;
            UpdateControlStates();
        }

        private async Task<CliResult> RunCommandAndReloadAsync(string statusText, string selectAfter, params string[] args)
        {
            CliResult result = null;
            var ran = await RunBusyAsync(statusText, async () =>
            {
                if (_tray.IsExiting || IsDisposed) return;
                result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), args);
                if (_tray.IsExiting || IsDisposed) return;
                if (!result.Ok)
                {
                    ShowError(DialogHost.FormatCliError(result), "AgentMux", "Command failed");
                }
                await ReloadCoreAsync(selectAfter);
                if (!_tray.IsExiting && !IsDisposed) _ = _tray.RefreshAsync();
            });
            return ran ? result : null;
        }

        private async Task SaveDefaultsAsync()
        {
            var kind = Kind;
            if (kind == null) return;
            if (!(_model.SelectedItem is Choice model))
            {
                ShowError("Choose a default model.", "AgentMux", "No model selected");
                return;
            }
            var args = new List<string> { "agents", "set-default", kind, "--model", model.Value };
            if (_thought.SelectedItem is Choice level && level.Value != null) { args.Add("--thought"); args.Add(level.Value); }
            else args.Add("--clear-thought");
            args.Add("--json");
            var result = await RunCommandAndReloadAsync("Saving defaults for " + TrayModel.KindLabel(kind) + "…", kind, args.ToArray());
            if (result != null && result.Ok && !IsDisposed)
                _info.Text = "Saved. New sessions use " + model.Value + "." + Environment.NewLine + _info.Text;
        }

        private async Task RecheckAsync()
        {
            var kind = Kind;
            if (kind == null) return;
            _info.Text = "Re-checking the live catalog (no prompt is sent)…";
            var result = await RunCommandAndReloadAsync("Re-checking " + TrayModel.KindLabel(kind) + " catalog…", kind, "agents", "refresh", kind, "--json");
            if (result != null && result.Ok && !IsDisposed && (!J.Bool(result.Json, "defaultsValid", "model") || !J.Bool(result.Json, "defaultsValid", "thoughtLevel")))
            {
                ShowError(
                    "The saved default is no longer offered by the agent. Choose a new default and save.",
                    "AgentMux",
                    "Saved default unavailable");
            }
        }

        private async Task RemoveAsync()
        {
            var kind = Kind;
            if (kind == null) return;
            var confirmed = Confirm(
                "Remove " + TrayModel.KindLabel(kind) + " from the AgentMux registry?" + Environment.NewLine + "Running sessions are not affected.",
                "Remove",
                "AgentMux — Remove agent");
            if (!confirmed) return;
            await RunCommandAndReloadAsync("Removing " + TrayModel.KindLabel(kind) + "…", null, "agents", "remove", kind, "--json");
        }
    }
}
