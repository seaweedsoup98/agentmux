using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>The panel at the tray icon: what needs the user, each agent with what is left of its plan, and what runs.</summary>
    internal sealed class Dashboard : Form
    {
        private const int PanelWidth = 340, Pad = 12, MaxJobs = 5;
        private readonly TrayContext _tray;
        private readonly UiPanel _head = new UiPanel(Color.White), _body = new UiPanel(Color.White) { AutoScroll = true };
        private readonly UiButton _refresh, _open;
        private readonly ToolTip _tip = new ToolTip();
        private readonly Point _anchor = Cursor.Position;
        private UiButton _updateAll, _dismissAll;
        private Look _look;
        private int _width, _y;
        private int P(double n) => _look.P(n);

        public Dashboard(TrayContext tray)
        {
            _tray = tray;
            _look = new Look(DeviceDpi, 12);
            Text = "AgentMux";
            BackColor = Ui.Edge;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = !tray.Smoke;
            KeyPreview = true;
            AutoScaleMode = AutoScaleMode.None;
            _refresh = new UiButton(() => _look, Ui.Refresh, ButtonStyle.Icon) { BackColor = Color.White, Color = Ui.Muted, AccessibleName = "Refresh" };
            _open = new UiButton(() => _look, Ui.Settings, ButtonStyle.Icon) { BackColor = Color.White, Color = Ui.Muted, AccessibleName = "Agents and jobs" };
            _tip.SetToolTip(_refresh, "Refresh");
            _tip.SetToolTip(_open, "Agents and jobs");
            _refresh.Click += async (s, e) => await tray.RefreshAllAsync();
            _open.Click += (s, e) => tray.OpenAgents(null);
            _head.Controls.AddRange(new Control[] { _refresh, _open });
            _head.Paint += DrawHead;
            Controls.AddRange(new Control[] { _head, _body });
            if (!tray.Smoke) Deactivate += (s, e) => { if (Visible && !IsDisposed) Close(); };
            KeyDown += (s, e) => { if (e.KeyCode == Keys.Escape) Close(); };
            Load += (s, e) => Render();
            DpiChanged += (s, e) => BeginInvoke((Action)Render);
        }

        public void Render()
        {
            if (IsDisposed) return;
            if (_look.Dpi != DeviceDpi)
            {
                var old = _look;
                _look = new Look(DeviceDpi, 12);
                old.Dispose();
            }
            var snapshot = _tray.Snapshot;
            var area = Screen.FromPoint(_anchor).WorkingArea;
            int width = Math.Min(P(PanelWidth), area.Width - P(16)), edge = P(1), offset = _body.VerticalScroll.Value;
            SuspendLayout();
            _body.SuspendLayout();
            _body.AutoScrollPosition = Point.Empty;
            while (_body.Controls.Count > 0) _body.Controls[0].Dispose();
            _width = width - 2 * edge;
            _y = 0;
            _refresh.Enabled = _tray.CanRefresh;
            _open.Enabled = _tray.Cli != null;

            var alerts = _tray.Alerts;
            Buttons(alerts);
            if (_tray.Problem != null)
                Alert("Could not refresh AgentMux", Ui.Red, "Details", () => { Close(); _tray.Details("AgentMux", _tray.Problem); }, null);
            foreach (var alert in alerts)
            {
                var level = J.Str(alert, "level");
                Alert(J.Str(alert, "title"), level == "error" ? Ui.Red : level == "update" ? Ui.Blue : Ui.Amber,
                    J.Str(alert, "action", "label") ?? "Details", () => _ = _tray.Act(alert),
                    TrayContext.CanDismiss(alert) ? () => _tray.Dismiss(new[] { alert }) : (Action)null, level != "update" || _tray.CanUpdate);
            }
            if (_y > 0) _y += P(4);
            if (snapshot != null)
            {
                foreach (var kind in TrayModel.Kinds) Agent(snapshot, kind);
                Jobs(snapshot);
            }

            int head = P(40), height = Math.Min(head + Math.Max(_y, P(8)) + 2 * edge, area.Height - P(16));
            ClientSize = new Size(width, height);
            _head.SetBounds(edge, edge, _width, head);
            _refresh.SetBounds(_width - P(8 + 28 + 28), P(6), P(28), P(28));
            _open.SetBounds(_width - P(8 + 28), P(6), P(28), P(28));
            _body.SetBounds(edge, edge + head, _width, height - head - 2 * edge);
            if (_y > _body.Height)
                foreach (Control c in _body.Controls) c.Width -= SystemInformation.GetVerticalScrollBarWidthForDpi(DeviceDpi);
            _body.ResumeLayout(true);
            _body.AutoScrollPosition = new Point(0, offset);
            _head.Invalidate();
            if (TopMost) Location = new Point(Math.Min(area.Right - width - P(8), Math.Max(area.Left + P(8), _anchor.X - width / 2)),
                _anchor.Y < area.Top + area.Height / 2 ? area.Top + P(8) : area.Bottom - height - P(8));
            ResumeLayout(true);
        }

        private void DrawHead(object sender, PaintEventArgs e)
        {
            int running = (int)(J.Num(_tray.Snapshot, "summary", "running") ?? 0), queued = (int)(J.Num(_tray.Snapshot, "summary", "queued") ?? 0);
            var state = _tray.Snapshot == null ? _tray.Problem == null ? "Checking…" : "Offline" :
                running + queued == 0 ? "Idle" : TrayModel.Join(running > 0 ? running + " running" : null, queued > 0 ? queued + " queued" : null);
            int name = _look.Width("AgentMux", _look.Title);
            Ui.Text(e.Graphics, "AgentMux", _look.Title, new Rectangle(P(Pad), 0, name, _head.Height), Ui.Ink);
            Ui.Text(e.Graphics, state, _look.Text, new Rectangle(P(Pad) + name + P(8), P(1), _refresh.Left - P(Pad) - name - P(12), _head.Height), Ui.Muted);
        }

        private void Add(Control control, int left, int height, int below)
        {
            control.SetBounds(left, _y, _width - 2 * left, height);
            control.Anchor = AnchorStyles.Left | AnchorStyles.Top;
            _body.Controls.Add(control);
            _y += height + below;
        }

        private void Alert(string title, Color color, string action, Action run, Action dismiss, bool enabled = true)
        {
            var back = color == Ui.Red ? Ui.SoftRed : color == Ui.Amber ? Ui.SoftAmber : Ui.Soft;
            var row = new UiPanel(Color.White);
            row.Paint += (s, e) => Ui.Box(e.Graphics, row.ClientRectangle, P(5), back);
            var text = new UiText(color) { Text = title, Font = _look.Text, BackColor = back };
            var button = new UiButton(() => _look, action, ButtonStyle.Link) { BackColor = back, Color = color, Enabled = enabled, AccessibleName = action + ": " + title };
            button.Click += (s, e) => run();
            _tip.SetToolTip(text, title);
            row.Controls.AddRange(new Control[] { text, button });
            UiButton close = null;
            if (dismiss != null)
            {
                close = new UiButton(() => _look, Ui.Close, ButtonStyle.Icon) { BackColor = back, Color = color, AccessibleName = "Dismiss: " + title };
                close.Click += (s, e) => dismiss();
                row.Controls.Add(close);
            }
            row.Layout += (s, e) =>
            {
                int right = row.Width - P(8);
                if (close != null) { close.SetBounds(right - P(18), P(4), P(20), P(20)); right -= P(24); }
                button.SetBounds(right - button.Fit(), P(4), button.Fit(), P(20));
                text.SetBounds(P(8), P(4), button.Left - P(16), P(20));
            };
            Add(row, P(8), P(28), P(4));
        }

        /// <summary>Above the alerts, right-aligned with them: Update all runs every update shown, Dismiss all dismisses the
        /// failures and updates shown. What still needs doing, such as a sign-in, stays. Each shows only when it has work.</summary>
        private void Buttons(List<Dictionary<string, object>> alerts)
        {
            var dismissible = alerts.Where(TrayContext.CanDismiss).ToList();
            bool updates = alerts.Any(a => J.Str(a, "level") == "update") || _tray.Updating != null;
            _updateAll = !updates ? null : new UiButton(() => _look, _tray.Updating != null ? "Updating…" : "Update all", ButtonStyle.Soft)
                { BackColor = Color.White, Enabled = _tray.CanUpdate, AccessibleName = "Update all: run every update shown" };
            _dismissAll = dismissible.Count == 0 ? null : new UiButton(() => _look, "Dismiss all", ButtonStyle.Soft)
                { BackColor = Color.White, AccessibleName = "Dismiss all failures and updates" };
            if (_updateAll == null && _dismissAll == null) return;
            if (_updateAll != null) _updateAll.Click += (s, e) => _ = _tray.UpdateAll();
            if (_dismissAll != null) _dismissAll.Click += (s, e) => _tray.Dismiss(dismissible);
            var buttons = new[] { _updateAll, _dismissAll }.Where(b => b != null).ToArray();
            var row = new UiPanel(Color.White);
            row.Controls.AddRange(buttons);
            row.Layout += (s, e) =>
            {
                int right = row.Width;
                foreach (var button in buttons.Reverse())
                {
                    int width = _look.Width(button.Text, _look.Bold) + P(20);
                    button.SetBounds(right - width, 0, width, row.Height);
                    right -= width + P(6);
                }
            };
            Add(row, P(8), P(26), P(6));
        }

        private void Agent(object snapshot, string kind)
        {
            var agent = TrayModel.Agent(snapshot, kind);
            var provider = TrayModel.Provider(snapshot, kind);
            var off = TrayModel.Off(snapshot, kind);
            var windows = off == null ? PlanWindow.Read(J.Obj(provider, "usage")) : new List<PlanWindow>();
            var pools = TrayModel.DefaultPools(provider);
            bool reading = off == null && windows.Count == 0 && _tray.ReadingUsage;
            var hint = kind == "claude" && off == null && !reading ? TrayModel.ClaudeUsage(provider) : null;
            bool stale = J.Str(provider, "usage", "freshness") == "stale" || _tray.LastError != null;
            var note = off != null ? null : reading ? "Reading usage…" : hint?.Text ?? (windows.Count == 0 ? J.Str(provider, "usage", "note") == null ? "Usage not available" : "Usage not reported" : stale ? "Updated " + J.Ago(J.Str(provider, "usage", "observedAt")) : null);
            string name = TrayModel.ShortLabel(kind), login = off == null ? _tray.LoginName(kind) : "", info = off ?? TrayModel.Defaults(agent);

            // A pool is named once; its other limits stand under the period of the first.
            string Pool(PlanWindow w) => w.Pool == null ? "" : w.Pool + " ";
            bool Again(int i) => windows[i].Pool != null && i > 0 && windows[i - 1].Pool == windows[i].Pool;
            int label = windows.Count == 0 ? 0 : Math.Max(P(62), windows.Max(w => _look.Width(Pool(w) + w.Label, _look.Text)) + P(8));
            int top = P(30), line = P(18);

            var tile = new UiTile(() => _look, TrayModel.Join(name, login, info) + (note == null ? "" : ". " + note), (g, t) =>
            {
                int x = P(Pad), right = t.Width - P(Pad);
                using (var rule = new SolidBrush(Ui.Line)) g.FillRectangle(rule, x, 0, right - x, P(1));
                Ui.Dot(g, new Rectangle(x, P(14), P(7), P(7)), _tray.StateColor(kind));
                int left = x + P(15), chevron = right - P(10);
                Ui.Text(g, Ui.Chevron, _look.Icon, new Rectangle(chevron, P(8), P(12), P(20)), Ui.Muted);
                int nameWidth = _look.Width(name, _look.Bold);
                Ui.Text(g, name, _look.Bold, new Rectangle(left, P(7), nameWidth, P(20)), off == null ? Ui.Ink : Ui.Muted);
                // The login gives way to the model: it is also in the window.
                int space = chevron - P(6) - left - nameWidth - P(8), infoWidth = Math.Min(_look.Width(info, _look.Text), space - (login == "" ? 0 : P(40)));
                Ui.Text(g, info, _look.Text, new Rectangle(chevron - P(6) - infoWidth, P(7), infoWidth, P(20)), Ui.Muted, right: true);
                Ui.Text(g, login, _look.Text, new Rectangle(left + nameWidth + P(8), P(7), space - infoWidth - P(8), P(20)), Ui.Muted);
                int y = top;
                for (int i = 0; i < windows.Count; i++, y += line)
                {
                    var w = windows[i];
                    var color = w.Color(stale || w.Spare(pools));
                    int indent = Again(i) ? _look.Width(Pool(w), _look.Text) : 0;
                    Ui.Text(g, Again(i) ? w.Label : Pool(w) + w.Label, _look.Text, new Rectangle(left + indent, y, label, line), Ui.Muted);
                    // Wide enough for a reset on another day, "Dec 24 16:26".
                    int reset = right - _look.Width("Sep 30 00:00", _look.Text), percent = reset - P(40);
                    Ui.Bar(g, new Rectangle(left + label, y + P(7), Math.Max(P(10), percent - P(4) - left - label), P(4)), w.Left, color);
                    Ui.Text(g, w.Left.HasValue ? w.Percent : "reset", _look.Text, new Rectangle(percent, y, P(34), line), color, right: true);
                    Ui.Text(g, w.Reset ?? "", _look.Text, new Rectangle(reset, y, right - reset, line), Ui.Muted, right: true);
                }
                if (reading) left += P(20);
                if (note != null) Ui.Text(g, note, _look.Text, new Rectangle(left, y, right - left - (hint?.Action == null ? 0 : P(70)), line), Ui.Muted);
            });
            if (reading) tile.Controls.Add(new UiSpinner { BackColor = Color.White, Bounds = new Rectangle(P(Pad) + P(15), top + P(2), P(14), P(14)) });
            tile.Click += (s, e) => _tray.OpenAgents(kind);
            _tip.SetToolTip(tile, TrayModel.Join(login, info));
            int height = top + (windows.Count + (note == null ? 0 : 1)) * line + P(windows.Count == 0 && note == null ? 4 : 7);
            if (hint?.Action != null)
            {
                bool connect = hint.Action == UsageHint.Connect;
                var act = new UiButton(() => _look, connect && _tray.Connecting ? "Connecting…" : hint.Action, ButtonStyle.Link)
                    { BackColor = Color.White, Enabled = !connect || _tray.CanConnect, AccessibleName = connect ? "Connect Claude usage" : "Claude usage details" };
                act.Click += (s, e) =>
                {
                    if (connect) { _tray.ConnectClaudeUsage(); return; }
                    Close();
                    _tray.Details("Claude usage", hint.Detail);
                };
                tile.Layout += (s, e) => act.SetBounds(tile.Width - P(Pad) - act.Fit(), top + windows.Count * line, act.Fit(), line);
                tile.Controls.Add(act);
            }
            Add(tile, 0, height, 0);
        }

        private void Jobs(object snapshot)
        {
            var running = J.List(snapshot, "jobs").Where(j => J.Str(j, "status") == "running").ToList();
            if (running.Count == 0) return;
            for (int i = 0; i < Math.Min(running.Count, MaxJobs); i++)
            {
                var job = running[i];
                bool first = i == 0, more = i == MaxJobs - 1 && running.Count > MaxJobs;
                var start = TrayModel.ParseUtc(J.Str(job, "startedAt"));
                string age = start.HasValue ? TrayModel.CompactSpan(DateTime.UtcNow - start.Value) : "";
                string name = more ? "and " + (running.Count - i) + " more" : TrayModel.Join(TrayModel.ShortLabel(J.Str(job, "provider")), J.Str(job, "name") ?? J.Str(job, "id"));
                var tile = new UiTile(() => _look, "Running: " + name, (g, t) =>
                {
                    int x = P(Pad), right = t.Width - P(Pad), y = first ? P(6) : 0;
                    if (first) using (var rule = new SolidBrush(Ui.Line)) g.FillRectangle(rule, x, 0, right - x, P(1));
                    Ui.Dot(g, new Rectangle(x, y + P(7), P(7), P(7)), Ui.Blue);
                    Ui.Text(g, name, _look.Text, new Rectangle(x + P(15), y, right - x - P(55), P(20)), Ui.Ink);
                    if (!more) Ui.Text(g, age, _look.Text, new Rectangle(right - P(40), y, P(40), P(20)), Ui.Muted, right: true);
                });
                tile.Click += (s, e) => _tray.OpenJobs(more ? null : J.Str(job, "id"));
                Add(tile, 0, P(first ? 26 : 20), 0);
            }
            _y += P(7);
        }

        private string ButtonsShown => "updateAll=" + (_updateAll != null ? "shown" : "hidden") + " dismissAll=" + (_dismissAll != null ? "shown" : "hidden");

        /// <summary>Says which buttons show and what can be dismissed. Only the fake CLI of scripts/verify-tray.mjs sets
        /// smokeUpdateAll and smokeDismiss, which press Update all, then Dismiss all.</summary>
        public async Task Check(StringBuilder report, bool update, bool dismiss)
        {
            report.AppendLine("dashboard " + ButtonsShown + " dismissible=" + string.Join(",", _tray.Alerts.Where(TrayContext.CanDismiss).Select(a => J.Str(a, "id"))));
            if (update && _updateAll != null)
            {
                _updateAll.PerformClick();
                await _tray.Updates;
                Render();
                report.AppendLine("dashboard after Update all alerts=" + string.Join(",", _tray.Alerts.Select(a => J.Str(a, "id"))) + " " + ButtonsShown);
                report.AppendLine("update result=" + _tray.UpdateResult?.Replace("\r", "").Replace("\n\n", " | ").Replace("\n", " "));
            }
            if (!dismiss || _dismissAll == null) return;
            _dismissAll.PerformClick();
            await _tray.Remembering;
            Render();
            report.AppendLine("dashboard after Dismiss all alerts=" + string.Join(",", _tray.Alerts.Select(a => J.Str(a, "id"))) + " " + ButtonsShown);
        }

        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            if (!disposing) return;
            _tip.Dispose();
            _look.Dispose();
        }
    }
}
