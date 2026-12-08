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
    internal sealed class SettingsDialog : Form
    {
        private static readonly string[] RoleLevels = { "none", "minimal", "low", "medium", "high", "xhigh", "max" };

        private readonly TrayContext _tray;
        private readonly ComboBox _agent = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 260 };
        private readonly CheckBox _enabled = new CheckBox { Text = "Enabled (valid spawn target)", AutoSize = true };
        private readonly ComboBox _model = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 380 };
        private readonly ComboBox _thought = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200 };
        private readonly Label _info = new Label { AutoSize = true, ForeColor = SystemColors.GrayText, MaximumSize = new Size(480, 0), Margin = new Padding(3, 6, 3, 3) };
        private readonly Button _saveDefaults = new Button { Text = "Save defaults", AutoSize = true };
        private readonly Button _recheck = new Button { Text = "Re-check catalog", AutoSize = true };
        private readonly Button _remove = new Button { Text = "Remove agent…", AutoSize = true };
        private readonly ListView _roles = new ListView { View = View.Details, FullRowSelect = true, HideSelection = false, Height = 110, Dock = DockStyle.Fill, MultiSelect = false };
        private readonly TextBox _role = new TextBox { Width = 140 };
        private readonly ComboBox _roleLevel = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 110 };
        private Dictionary<string, object> _list;
        private bool _loading;

        public SettingsDialog(TrayContext tray)
        {
            _tray = tray;
            Text = "Agent settings — AgentMux";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Font;
            Font = SystemFonts.MessageBoxFont;
            ClientSize = new Size(660, 620);

            var agentGroup = new GroupBox { Text = "Agent", Dock = DockStyle.Top, Height = 310 };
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

            var roleGroup = new GroupBox { Text = "Role defaults (thought level per role, all agents)", Dock = DockStyle.Fill };
            var roleGrid = Ui.Grid(1);
            _roles.Columns.Add("Role", 200);
            _roles.Columns.Add("Thought level", 160);
            roleGrid.Controls.Add(_roles, 0, 0);
            var roleEdit = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill };
            var setRole = new Button { Text = "Set", AutoSize = true };
            var clearRole = new Button { Text = "Clear selected", AutoSize = true };
            roleEdit.Controls.AddRange(new Control[] { Ui.Label("Role"), _role, Ui.Label("Level"), _roleLevel, setRole, clearRole });
            roleGrid.Controls.Add(roleEdit, 0, 1);
            roleGroup.Controls.Add(roleGrid);
            foreach (var level in RoleLevels) _roleLevel.Items.Add(level);
            _roleLevel.SelectedItem = "high";

            var close = new Button { Text = "Close", AutoSize = true, DialogResult = DialogResult.Cancel };
            Controls.Add(roleGroup);
            Controls.Add(agentGroup);
            Controls.Add(Ui.Buttons(close));
            CancelButton = close;

            _agent.SelectedIndexChanged += (s, e) => { if (!_loading) ShowAgent(); };
            _model.SelectedIndexChanged += (s, e) => { if (!_loading) FillLevels(J.Obj(Agent(Kind), "catalog"), _thought.SelectedItem is Choice c ? c.Value : null); };
            _enabled.CheckedChanged += async (s, e) => { if (!_loading) await Run("agents", _enabled.Checked ? "enable" : "disable", Kind, "--json"); };
            _saveDefaults.Click += async (s, e) => await SaveDefaults();
            _recheck.Click += async (s, e) => await Recheck();
            _remove.Click += async (s, e) => await Remove();
            _roles.SelectedIndexChanged += (s, e) =>
            {
                if (_roles.SelectedItems.Count == 0) return;
                _role.Text = _roles.SelectedItems[0].Text;
                _roleLevel.SelectedItem = _roles.SelectedItems[0].SubItems[1].Text;
            };
            setRole.Click += async (s, e) =>
            {
                var role = _role.Text.Trim();
                if (role.Length == 0) return;
                await Run("agents", "role-default", role, "--thought", (string)_roleLevel.SelectedItem, "--json");
            };
            clearRole.Click += async (s, e) =>
            {
                if (_roles.SelectedItems.Count == 0) return;
                await Run("agents", "role-default", _roles.SelectedItems[0].Text, "--clear", "--json");
            };
            Shown += async (s, e) => await Reload(null);
        }

        private string Kind => (_agent.SelectedItem as Choice)?.Value;

        private Dictionary<string, object> Agent(string kind) =>
            J.List(_list, "agents").FirstOrDefault(a => J.Str(a, "kind") == kind);

        private async Task Reload(string select)
        {
            SetBusy(true, "Loading…");
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(30), "agents", "list", "--json");
            if (IsDisposed) return;
            SetBusy(false, null);
            if (!result.Ok) { _info.Text = "Could not read the registry: " + result.ErrorMessage; return; }
            _list = result.Json;
            var keep = select ?? Kind;
            _loading = true;
            _agent.Items.Clear();
            foreach (var agent in J.List(_list, "agents")) _agent.Items.Add(new Choice(J.Str(agent, "kind"), J.Str(agent, "label"), true));
            _loading = false;
            if (_agent.Items.Count == 0) { ShowAgent(); }
            else Ui.Select(_agent, keep);
            _roles.Items.Clear();
            if (J.Obj(_list, "roleDefaults") is Dictionary<string, object> roles)
            {
                foreach (var pair in roles.OrderBy(p => p.Key))
                    _roles.Items.Add(new ListViewItem(new[] { pair.Key, J.Str(pair.Value, "thoughtLevel") ?? "" }));
            }
        }

        /// <summary>Show only the levels the chosen model offers. A level the model does not offer
        /// (or a model with no levels) falls back to the agent default, which Save stores as no level.</summary>
        private void FillLevels(object catalog, string keep)
        {
            var model = _model.SelectedItem is Choice m ? m.Value : null;
            var levels = Choice.LevelsFor(catalog, model);
            var any = Choice.FromCatalog(catalog, "thoughtLevels").Count > 0;
            _thought.Items.Clear();
            _thought.Items.Add(new Choice(null, levels.Count > 0 ? "(agent default)" : any ? "(this model has no thought level)" : "(not offered by this agent)"));
            foreach (var l in levels) _thought.Items.Add(l);
            _thought.Enabled = levels.Count > 0;
            if (keep != null && levels.Any(l => l.Value == keep)) Ui.Select(_thought, keep); else _thought.SelectedIndex = 0;
        }

        private void ShowAgent()
        {
            var agent = Agent(Kind);
            _loading = true;
            _model.Items.Clear();
            _thought.Items.Clear();
            var has = agent != null;
            _enabled.Enabled = _model.Enabled = _saveDefaults.Enabled = _recheck.Enabled = _remove.Enabled = has;
            if (!has)
            {
                _enabled.Checked = false;
                _info.Text = "No agents are registered. Use Agents → Register agent…";
                _loading = false;
                _thought.Enabled = false;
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
                "\nDefault changes apply to new sessions, not running ones.";
            _loading = false;
        }

        private void SetBusy(bool busy, string text)
        {
            UseWaitCursor = busy;
            _agent.Enabled = !busy;
            if (text != null) _info.Text = text;
        }

        private async Task<CliResult> Run(params string[] args)
        {
            SetBusy(true, null);
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), args);
            if (IsDisposed) return result;
            SetBusy(false, null);
            if (!result.Ok)
            {
                var message = result.ErrorMessage;
                var candidates = J.List(result.Json, "candidates").Select(c => J.Str(c, "value")).Take(8).ToList();
                if (candidates.Count > 0) message += "\nCandidates: " + string.Join(", ", candidates);
                MessageBox.Show(this, message, "AgentMux", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            await Reload(Kind);
            _ = _tray.RefreshAsync();
            return result;
        }

        private async Task SaveDefaults()
        {
            if (!(_model.SelectedItem is Choice model)) { MessageBox.Show(this, "Choose a default model.", "AgentMux"); return; }
            var args = new List<string> { "agents", "set-default", Kind, "--model", model.Value };
            if (_thought.SelectedItem is Choice level && level.Value != null) { args.Add("--thought"); args.Add(level.Value); }
            else args.Add("--clear-thought");
            args.Add("--json");
            var result = await Run(args.ToArray());
            if (result.Ok && !IsDisposed) _info.Text = "Saved. New sessions use " + model.Value + ".\n" + _info.Text;
        }

        private async Task Recheck()
        {
            _info.Text = "Re-checking the live catalog (no prompt is sent)…";
            var result = await Run("agents", "refresh", Kind, "--json");
            if (result.Ok && !IsDisposed && (!J.Bool(result.Json, "defaultsValid", "model") || !J.Bool(result.Json, "defaultsValid", "thoughtLevel")))
                MessageBox.Show(this, "The saved default is no longer offered by the agent. Choose a new default and save.", "AgentMux", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private async Task Remove()
        {
            var kind = Kind;
            if (kind == null) return;
            var answer = MessageBox.Show(this, "Remove " + TrayContext.KindLabel(kind) + " from the AgentMux registry?\nRunning sessions are not affected.",
                "AgentMux", MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
            if (answer != DialogResult.OK) return;
            await Run("agents", "remove", kind, "--json");
        }
    }
}
