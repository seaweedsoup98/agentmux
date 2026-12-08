using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    internal sealed class Choice
    {
        public string Value;
        public string Name;
        public bool Plain;
        public Choice(string value, string name, bool plain = false) { Value = value; Name = name; Plain = plain; }
        public override string ToString() => Value == null || Plain ? Name : (Name == Value || string.IsNullOrEmpty(Name) ? Value : Name + "  (" + Value + ")");

        public static List<Choice> FromCatalog(object catalog, string slot) =>
            J.List(catalog, slot).Select(c => new Choice(J.Str(c, "value"), J.Str(c, "name"))).Where(c => c.Value != null).ToList();

        /// <summary>The thought levels a model offers: its own list when the catalog knows it (an empty
        /// list for a model without any), else every level the agent offers.</summary>
        public static List<Choice> LevelsFor(object catalog, string model)
        {
            var all = FromCatalog(catalog, "thoughtLevels");
            if (model == null || !(J.Get(catalog, "modelThoughtLevels", model) is System.Collections.IList own)) return all;
            return own.OfType<string>().Select(v => all.FirstOrDefault(c => c.Value == v) ?? new Choice(v, v)).ToList();
        }
    }

    internal static class Ui
    {
        public static Label Label(string text) => new Label { Text = text, AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(3, 7, 3, 3) };

        public static TableLayoutPanel Grid(int columns)
        {
            var grid = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = columns, AutoSize = true, Padding = new Padding(10) };
            for (var i = 0; i < columns; i++) grid.ColumnStyles.Add(i == columns - 1 ? new ColumnStyle(SizeType.Percent, 100) : new ColumnStyle(SizeType.AutoSize));
            return grid;
        }

        public static FlowLayoutPanel Buttons(params Control[] controls)
        {
            var panel = new FlowLayoutPanel { Dock = DockStyle.Bottom, FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Padding = new Padding(8) };
            panel.Controls.AddRange(controls);
            return panel;
        }

        public static void Select(ComboBox box, string value)
        {
            for (var i = 0; i < box.Items.Count; i++)
            {
                if (box.Items[i] is Choice c && c.Value == value) { box.SelectedIndex = i; return; }
            }
            if (box.Items.Count > 0 && box.SelectedIndex < 0) box.SelectedIndex = 0;
        }
    }

    /// <summary>Register an agent: probe its live catalog through `agentmux agents probe`, require a default
    /// model (and thought level when offered), then save with `agentmux agents register`.</summary>
    internal sealed class RegisterDialog : TrayDialog
    {
        private readonly TrayContext _tray;
        private readonly List<TrayKindItem> _availableKinds;
        private readonly ComboBox _kind = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 300 };
        private readonly ComboBox _transport = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 240 };
        private readonly ListBox _models = new ListBox { Height = 170, Dock = DockStyle.Fill, IntegralHeight = false };
        private readonly ComboBox _thought = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200 };
        private readonly Label _status = new Label { AutoSize = true, ForeColor = SystemColors.GrayText, Anchor = AnchorStyles.Left | AnchorStyles.Right, Margin = new Padding(3, 7, 3, 3) };
        private readonly Button _probe = new Button { Text = "Probe again", AutoSize = true };
        private readonly Button _save = new Button { Text = "Register", AutoSize = true, Enabled = false };
        private int _probeVersion;
        private bool _loading;
        private bool _thoughtLevelsAvailable;
        private object _catalog;

        public RegisterDialog(TrayContext tray)
        {
            _tray = tray;
            Text = "Register agent — AgentMux";
            FormBorderStyle = FormBorderStyle.Sizable;
            MaximizeBox = false;
            ClientSize = new Size(580, 480);
            MinimumSize = new Size(500, 420);

            var grid = Ui.Grid(2);
            grid.Controls.Add(Ui.Label("Agent"), 0, 0); grid.Controls.Add(_kind, 1, 0);
            grid.Controls.Add(Ui.Label("Transport"), 0, 1); grid.Controls.Add(_transport, 1, 1);
            grid.Controls.Add(Ui.Label("Default model"), 0, 2); grid.Controls.Add(_models, 1, 2);
            grid.Controls.Add(Ui.Label("Thought level"), 0, 3); grid.Controls.Add(_thought, 1, 3);
            grid.Controls.Add(_status, 1, 4);
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            SetContent(grid);

            var cancel = new Button { Text = "Cancel", AutoSize = true, DialogResult = DialogResult.Cancel };
            SetFooterButtons(cancel, _save, _probe);
            CancelButton = cancel;
            AcceptButton = _save;

            _availableKinds = _tray.Model?.Kinds?.Where(k => k.Installed != false).ToList() ?? new List<TrayKindItem>();
            _loading = true;
            if (_availableKinds.Count == 0)
            {
                _status.ForeColor = SystemColors.GrayText;
                _status.Text = "No installed agent CLIs were detected. Install Antigravity, Codex, or Claude Code, refresh the tray, and try again.";
            }
            else
            {
                var allUnknown = _availableKinds.All(k => !k.Installed.HasValue);
                var allKnownInstalled = _availableKinds.All(k => k.Installed == true);
                _kind.Items.Add(new Choice(null, allKnownInstalled ? "(choose an installed agent…)" : "(choose an agent…)", true));
                foreach (var k in _availableKinds)
                {
                    var label = k.Label;
                    if (k.Registered) label += "  (registered — re-register)";
                    if (!k.Installed.HasValue) label += "  (install status unknown)";
                    _kind.Items.Add(new Choice(k.Kind, label, true));
                }
                _kind.SelectedIndex = 0;
                _status.ForeColor = SystemColors.GrayText;
                _status.Text = allUnknown
                    ? "Status snapshot unavailable (install status unknown). Choose an agent above to probe its models."
                    : "Choose an agent above to probe its models.";
            }
            _loading = false;

            _kind.SelectedIndexChanged += async (s, e) =>
            {
                if (_loading) return;
                if (Kind == null)
                {
                    ClearCatalog();
                    _loading = true;
                    _transport.Items.Clear();
                    _loading = false;
                    _status.ForeColor = SystemColors.GrayText;
                    _status.Text = "Choose an agent above to probe its models.";
                    UpdateControlStates();
                    return;
                }
                FillTransports();
                await ProbeAsync();
            };
            _transport.SelectedIndexChanged += async (s, e) =>
            {
                if (!_loading && Kind != null) await ProbeAsync();
            };
            _models.SelectedIndexChanged += (s, e) =>
            {
                if (_loading) return;
                FillLevels(_thought.SelectedItem is Choice c ? c.Value : null);
                UpdateControlStates();
            };
            _thought.SelectedIndexChanged += (s, e) => { if (!_loading) UpdateControlStates(); };
            _probe.Click += async (s, e) => await ProbeAsync();
            _save.Click += async (s, e) => await SaveAsync();

            UpdateControlStates();
        }

        private string Kind => (_kind.SelectedItem as Choice)?.Value;
        private string Transport => (_transport.SelectedItem as Choice)?.Value;

        protected override void UpdateControlStates()
        {
            var hasKind = Kind != null;
            _kind.Enabled = !IsBusy && _availableKinds.Count > 0;
            _transport.Enabled = !IsBusy && hasKind && _transport.Items.Count > 0;
            _models.Enabled = !IsBusy && _models.Items.Count > 0;
            _thought.Enabled = !IsBusy && _thoughtLevelsAvailable;
            _probe.Enabled = !IsBusy && hasKind;
            _save.Enabled = !IsBusy && hasKind && _models.SelectedItem is Choice &&
                (!_thoughtLevelsAvailable || (_thought.SelectedItem is Choice c && c.Value != null));
        }

        private void ClearCatalog()
        {
            _loading = true;
            _catalog = null;
            _models.Items.Clear();
            _thought.Items.Clear();
            _thoughtLevelsAvailable = false;
            _loading = false;
        }

        private void FillTransports()
        {
            _loading = true;
            _transport.Items.Clear();
            var kind = _availableKinds.FirstOrDefault(k => k.Kind == Kind);
            var transports = kind != null ? new List<string>(kind.Transports) : new List<string>();
            var preferred = kind?.DefaultTransport;
            if (transports.Count == 0) transports.Add(preferred ?? "default");
            foreach (var t in transports)
                _transport.Items.Add(new Choice(t, t + (t == preferred ? " (recommended)" : ""), true));
            Ui.Select(_transport, preferred);
            _loading = false;
        }

        private async System.Threading.Tasks.Task ProbeAsync()
        {
            var kind = Kind;
            if (kind == null || _tray.IsExiting || IsDisposed) return;
            var version = ++_probeVersion;
            ClearCatalog();
            _status.ForeColor = SystemColors.GrayText;
            _status.Text = "Reading the live catalog from " + TrayModel.KindLabel(kind) + " (no prompt is sent)…";

            await RunBusyAsync("Probing " + TrayModel.KindLabel(kind) + "…", async () =>
            {
                if (_tray.IsExiting || IsDisposed) return;
                var args = new List<string> { "agents", "probe", kind, "--json" };
                if (Transport != null && Transport != "default") { args.Add("--transport"); args.Add(Transport); }
                var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), args.ToArray());
                if (_tray.IsExiting || IsDisposed || version != _probeVersion) return;
                if (!result.Ok)
                {
                    _status.ForeColor = Color.Firebrick;
                    _status.Text = "Probe failed: " + J.Clip(result.ErrorMessage, 200);
                    ShowError(DialogHost.FormatCliError(result), "AgentMux — Probe failed", "Could not probe " + TrayModel.KindLabel(kind));
                    return;
                }
                var catalog = J.Obj(result.Json, "catalog");
                _catalog = catalog;
                _loading = true;
                foreach (var model in Choice.FromCatalog(catalog, "models")) _models.Items.Add(model);
                var levels = Choice.FromCatalog(catalog, "thoughtLevels");
                var current = J.Str(catalog, "current", "model");
                for (var i = 0; i < _models.Items.Count; i++)
                {
                    if (((Choice)_models.Items[i]).Value == current) _models.SelectedIndex = i;
                }
                _loading = false;
                FillLevels(J.Str(catalog, "current", "thoughtLevel"));
                var info = J.Obj(result.Json, "agentInfo");
                _status.ForeColor = SystemColors.GrayText;
                _status.Text = _models.Items.Count + " models from " + J.Str(result.Json, "source") +
                    (info != null ? " · " + J.Str(info, "name") + " " + J.Str(info, "version") : "") +
                    (J.Str(result.Json, "note") != null ? Environment.NewLine + J.Str(result.Json, "note") : "") +
                    Environment.NewLine + "Choose the default model" + (levels.Count > 0 ? " and thought level" : "") + " for new sessions.";
            });
        }

        /// <summary>Show only the levels of the chosen model, keeping the previous pick when it is offered.</summary>
        private void FillLevels(string keep)
        {
            var model = _models.SelectedItem is Choice m ? m.Value : null;
            var levels = Choice.LevelsFor(_catalog, model);
            _thought.Items.Clear();
            if (levels.Count == 0)
            {
                var any = Choice.FromCatalog(_catalog, "thoughtLevels").Count > 0;
                _thought.Items.Add(new Choice(null, any ? "(this model has no thought level)" : "(not offered by this agent)"));
                _thought.SelectedIndex = 0;
                _thoughtLevelsAvailable = false;
                return;
            }
            _thoughtLevelsAvailable = true;
            foreach (var level in levels) _thought.Items.Add(level);
            Ui.Select(_thought, levels.Any(l => l.Value == keep) ? keep : null);
        }

        private async System.Threading.Tasks.Task SaveAsync()
        {
            var kind = Kind;
            if (kind == null || _tray.IsExiting || IsDisposed || !(_models.SelectedItem is Choice model)) return;
            var args = new List<string> { "agents", "register", kind, "--model", model.Value, "--json" };
            if (Transport != null && Transport != "default") { args.Add("--transport"); args.Add(Transport); }
            if (_thoughtLevelsAvailable && _thought.SelectedItem is Choice level && level.Value != null)
            {
                args.Add("--thought");
                args.Add(level.Value);
            }
            _status.ForeColor = SystemColors.GrayText;
            _status.Text = "Registering…";

            await RunBusyAsync("Registering " + TrayModel.KindLabel(kind) + "…", async () =>
            {
                if (_tray.IsExiting || IsDisposed) return;
                var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120), args.ToArray());
                if (_tray.IsExiting || IsDisposed) return;
                if (result.Ok)
                {
                    DialogResult = DialogResult.OK;
                    Close();
                    return;
                }
                _status.ForeColor = Color.Firebrick;
                _status.Text = "Registration failed.";
                ShowError(DialogHost.FormatCliError(result), "AgentMux — Registration failed", "Could not register " + TrayModel.KindLabel(kind));
            });
        }
    }
}
