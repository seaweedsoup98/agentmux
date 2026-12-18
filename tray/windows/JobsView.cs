using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>The Jobs tab: what AgentMux runs and ran, and the chosen job's task or result beside it.</summary>
    internal sealed class JobsView : UiPanel
    {
        private const int RowHeight = 60;
        private static readonly string[] Filters = { "All", "Active", "Failed" };
        private readonly TrayContext _tray;
        private readonly Func<Look> _look;
        private readonly UiPanel _chips = new UiPanel(Color.White), _detail = new UiPanel(Ui.Strip);
        private readonly UiPick[] _filters;
        private readonly UiList _list;
        private readonly UiText _empty = new UiText(Ui.Muted) { Wrap = true, BackColor = Color.White };
        private readonly UiCard _paper;
        private readonly TextBox _text = new TextBox { Multiline = true, ReadOnly = true, BorderStyle = BorderStyle.None, BackColor = Color.White, ForeColor = Ui.Ink };
        private readonly UiButton _act, _readAll;
        private readonly ToolTip _tip = new ToolTip();
        private readonly Timer _read = new Timer { Interval = 250 };
        /// <summary>The whole text of jobs whose snapshot has only its start. A job's task and its result are two texts.</summary>
        private readonly Dictionary<string, string> _whole = new Dictionary<string, string>();
        private readonly HashSet<string> _canceling = new HashSet<string>();
        private List<Dictionary<string, object>> _jobs = new List<Dictionary<string, object>>(), _shown = new List<Dictionary<string, object>>();
        private string _filter = Filters[0], _picked, _problem, _reading;
        private bool _filling;

        public JobsView(TrayContext tray, Func<Look> look) : base(Color.White)
        {
            _tray = tray;
            _look = look;
            Visible = false;
            _filters = Filters.Select(name => new UiPick(DrawFilter) { BackColor = Color.White, Tag = name, Checked = name == _filter }).ToArray();
            foreach (var chip in _filters) chip.CheckedChanged += (s, e) => { if (chip.Checked) { _filter = (string)chip.Tag; Fill(); } };
            _readAll = new UiButton(look, "Mark all read", ButtonStyle.Soft) { BackColor = Color.White, Visible = false, AccessibleName = "Mark all failed jobs read" };
            _readAll.Click += (s, e) => _tray.ReadAll();
            _chips.Controls.AddRange(_filters);
            _chips.Controls.Add(_readAll);
            _list = new UiList(DrawJob) { AccessibleName = "Jobs" };
            _list.SelectedIndexChanged += (s, e) =>
            {
                if (_filling || _list.SelectedIndex < 0) return;
                Choose(J.Str(_shown[_list.SelectedIndex], "id"));
                ShowDetail();
            };
            _paper = new UiCard(look);
            _paper.Controls.Add(_text);
            _act = new UiButton(look, "", ButtonStyle.Soft) { BackColor = Ui.Strip };
            _act.Click += async (s, e) => await Act();
            _detail.Controls.AddRange(new Control[] { _paper, _act });
            _detail.Paint += DrawDetail;
            Controls.AddRange(new Control[] { _chips, _empty, _list, _detail });
            _read.Tick += async (s, e) => { _read.Stop(); await ReadWhole(); };
            Resize += (s, e) => Arrange();
            VisibleChanged += (s, e) => { if (Visible) ShowDetail(); };
        }

        private Dictionary<string, object> Job => _shown.FirstOrDefault(j => J.Str(j, "id") == _picked);
        private static string Key(object job) => J.Str(job, "id") + (Active(job) ? ":task" : "");
        private static bool Active(object job) => J.Str(job, "status") == "running" || J.Str(job, "status") == "queued";
        private static bool Failed(object job) => J.Str(job, "status") == "failed" || J.Str(job, "status") == "blocked";
        private IEnumerable<Dictionary<string, object>> In(string filter) =>
            _jobs.Where(j => filter == "Active" ? Active(j) : filter != "Failed" || Failed(j));

        public void Apply()
        {
            var look = _look();
            _empty.Font = look.Text;
            _text.Font = look.Text;
            _list.ItemHeight = look.P(RowHeight);
            Arrange();
        }

        public void Render()
        {
            _jobs = J.List(_tray.Snapshot, "jobs");
            Fill();
        }

        /// <summary>Shows this job, or the list as it is.</summary>
        public void Pick(string id)
        {
            var job = _jobs.FirstOrDefault(j => J.Str(j, "id") == id);
            if (job == null) return;
            Choose(id);
            _filter = Failed(job) ? "Failed" : "All";
            foreach (var chip in _filters) chip.Checked = (string)chip.Tag == _filter;
            Fill();
        }

        public void FocusList() => _list.Select();

        private void Choose(string id)
        {
            if (id == _picked) return;
            _picked = id;
            _problem = null; // It was the other job's.
        }

        private void Fill()
        {
            foreach (var chip in _filters) chip.Text = (string)chip.Tag + " " + In((string)chip.Tag).Count();
            _readAll.Visible = _jobs.Any(_tray.IsUnread);
            var before = _shown.Select(j => J.Str(j, "id")).ToList();
            _shown = In(_filter).ToList();
            var ids = _shown.Select(j => J.Str(j, "id")).ToList();
            if (_picked == null || !ids.Contains(_picked)) Choose(ids.FirstOrDefault());
            _filling = true;
            if (!ids.SequenceEqual(before))
            {
                int top = _list.TopIndex;
                _list.BeginUpdate();
                _list.Items.Clear();
                _list.Items.AddRange(_shown.Select(j => (object)(J.Str(j, "name") ?? J.Str(j, "id"))).ToArray());
                if (_list.Items.Count > 0) _list.TopIndex = Math.Min(top, _list.Items.Count - 1);
                _list.EndUpdate();
            }
            int index = ids.IndexOf(_picked);
            if (_list.SelectedIndex != index) _list.SelectedIndex = index;
            _filling = false;
            _list.Invalidate();
            _list.Visible = ids.Count > 0;
            _empty.Visible = ids.Count == 0;
            _empty.Text = _tray.Snapshot == null ? (_tray.Problem == null ? "Checking…" : "") : _filter == "Active" ? "Nothing is running." :
                _filter == "Failed" ? "No failed jobs." : "No jobs yet. A job appears here when an agent gets work through AgentMux.";
            Arrange();
            ShowDetail();
        }

        // ------------------------------------------------------------------ one job

        private void ShowDetail()
        {
            var job = Job;
            _detail.Visible = job != null;
            if (job == null) return;
            var id = J.Str(job, "id");
            // Shown is read: the failure alert counts the rest.
            if (Visible && _tray.IsUnread(job))
            {
                _tray.Read(id);
                _readAll.Visible = _jobs.Any(_tray.IsUnread);
                _list.Invalidate();
            }
            bool cut = J.Bool(job, "truncated") && !_whole.ContainsKey(Key(job));
            var text = _whole.TryGetValue(Key(job), out var whole) ? whole : J.Str(job, "text") + (cut ? "…" : "");
            if (_problem != null) text += "\n\n" + _problem;
            if (string.IsNullOrWhiteSpace(text)) text = Active(job) ? "The task is not kept." : "The agent returned no text.";
            text = DialogHost.NormalizeNewLines(text.Trim());
            if (_text.Text != text) { _text.Text = text; _text.Select(0, 0); }
            bool canceling = Active(job) && _canceling.Contains(id);
            _act.Text = canceling ? "Canceling…" : Active(job) ? "Cancel job" : "Copy";
            _act.Enabled = !canceling;
            _tip.SetToolTip(_detail, TrayModel.Join(J.Str(job, "name"), id) + "\n" + J.Str(job, "cwd"));
            ArrangeDetail();
            _detail.Invalidate();
            _read.Stop();
            if (cut && _problem == null && _tray.Cli != null && Visible) _read.Start();
        }

        private async Task ReadWhole()
        {
            var job = Job;
            if (job == null || !J.Bool(job, "truncated") || _whole.ContainsKey(Key(job))) return;
            string id = _picked, key = Key(job);
            if (_reading == key) return;
            _reading = key;
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(30), "tray", "job", id, "--json");
            if (_reading == key) _reading = null;
            if (IsDisposed || _tray.IsExiting) return;
            var text = result.Ok ? J.Str(result.Json, "job", "text") : null;
            var read = text == null ? key : Key(J.Obj(result.Json, "job"));
            if (text != null) _whole[read] = text;
            if (read != key) { await _tray.RefreshAsync(); return; } // It ended meanwhile: this is its result.
            if (id != _picked) return;
            if (text == null) _problem = "The rest could not be read: " + result.ErrorMessage;
            ShowDetail();
        }

        private async Task Act()
        {
            var job = Job;
            if (job == null) return;
            if (!Active(job))
            {
                try { Clipboard.SetText(_text.Text); _act.Text = "Copied"; }
                catch (Exception error) { _tray.Details("Could not copy", error.Message); }
                return;
            }
            var id = J.Str(job, "id");
            if (_tray.Cli == null || !_canceling.Add(id)) return;
            _problem = null;
            ShowDetail();
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(30), "cancel", id, "--json");
            if (IsDisposed || _tray.IsExiting) return;
            if (!result.Ok && id == _picked)
                _problem = "Could not cancel: " + (J.Str(result.Json, "error") is string why ? why + " " + J.Str(result.Json, "next") : result.ErrorMessage);
            await _tray.RefreshAsync();
            _canceling.Remove(id);
            if (!IsDisposed) ShowDetail();
        }

        // ------------------------------------------------------------------ drawing

        /// <summary>A job's status, its color and its symbol (Segoe MDL2 Assets). A symbol, not a dot: the dot marks an unread failure.</summary>
        private static string Status(object job, out Color color, out string icon)
        {
            switch (J.Str(job, "status"))
            {
                case "running": color = Ui.Blue; icon = "\uE768"; return "Running"; // Play
                case "queued": color = Ui.Off; icon = "\uE823"; return "Queued"; // Recent
                case "succeeded": color = Ui.Green; icon = "\uE73E"; return "Done"; // CheckMark
                case "failed": color = Ui.Red; icon = "\uEA39"; return "Failed"; // Blocked2, a circled ×
                case "blocked": color = Ui.Red; icon = "\uF140"; return "Blocked"; // StatusCircleBlock, a circle with a slash
                case "canceled": color = Ui.Off; icon = "\uE711"; return "Canceled"; // Cancel, a plain ×
                default: color = Ui.Amber; icon = "\uE897"; return "Unknown"; // Help
            }
        }

        /// <summary>What it does now, or when it ended.</summary>
        private static string When(object job)
        {
            if (J.Str(job, "status") == "running") return J.Str(job, "activity") ?? "Working";
            if (J.Str(job, "status") == "queued") return "Waiting to start";
            var at = TrayModel.ParseUtc(J.Str(job, "finishedAt") ?? J.Str(job, "createdAt"));
            if (!at.HasValue) return "";
            var local = at.Value.ToLocalTime();
            var day = local.Date == DateTime.Today ? "Today" : local.Date == DateTime.Today.AddDays(-1) ? "Yesterday" :
                local.ToString("MMM d", System.Globalization.CultureInfo.InvariantCulture);
            return day + " " + local.ToString("HH:mm");
        }

        private static string Took(object job)
        {
            var start = TrayModel.ParseUtc(J.Str(job, "startedAt"));
            return start.HasValue ? TrayModel.CompactSpan((TrayModel.ParseUtc(J.Str(job, "finishedAt")) ?? DateTime.UtcNow) - start.Value) : "";
        }

        private static string Model(object job) => TrayModel.Join(J.Str(job, "model") ?? "Agent default", J.Str(job, "effort"));

        private void DrawJob(Graphics g, Rectangle row, int index, bool selected)
        {
            if (index >= _shown.Count) return;
            var job = _shown[index];
            var look = _look();
            int P(double n) => look.P(n);
            using (var fill = new SolidBrush(selected ? Ui.Soft : Color.White)) g.FillRectangle(fill, row);
            using (var line = new SolidBrush(Ui.Line)) g.FillRectangle(line, row.X, row.Y, row.Width, P(1));
            int x = row.X + P(12), right = row.Right - P(12), top = row.Y + P(10), second = top + P(20), gap = P(12);
            var status = Status(job, out var color, out var icon);
            // Unread: a failure the tray's alert counts, not shown yet. In the corner, apart from the status symbol.
            if (_tray.IsUnread(job)) Ui.Dot(g, new Rectangle(row.X + P(3), row.Y + P(5), P(7), P(7)), Ui.Blue);
            Ui.Text(g, icon, look.Icon, new Rectangle(x - P(1), row.Y, P(16), row.Height), color);
            Ui.Text(g, status, look.Text, new Rectangle(x + P(16), row.Y, P(70), row.Height), Ui.Ink);
            Ui.Text(g, Took(job), look.Text, new Rectangle(right - P(36), row.Y, P(36), row.Height), Ui.Muted, right: true);
            int wide = Math.Max(P(138), row.Width / 4), agent = right - P(36) - gap - wide, name = x + P(86) + gap;
            Ui.Text(g, TrayModel.ShortLabel(J.Str(job, "provider")), look.Text, new Rectangle(agent, top, wide, P(20)), Ui.Ink);
            Ui.Text(g, Model(job), look.Small, new Rectangle(agent, second, wide, P(20)), Ui.Muted);
            Ui.Text(g, J.Str(job, "name") ?? J.Str(job, "id"), look.Bold, new Rectangle(name, top, agent - gap - name, P(20)), Ui.Ink);
            Ui.Text(g, When(job), look.Small, new Rectangle(name, second, agent - gap - name, P(20)), Ui.Muted);
            if (selected && _list.Focused) Ui.Focus(g, row, P(4), P(1));
        }

        private void DrawFilter(Graphics g, UiPick chip)
        {
            var look = _look();
            if (chip.Checked || chip.Hover) Ui.Box(g, chip.ClientRectangle, chip.Height / 2f, chip.Checked ? Ui.Soft : Ui.Strip);
            TextRenderer.DrawText(g, chip.Text, chip.Checked ? look.Bold : look.Text, chip.ClientRectangle, chip.Checked ? Ui.Blue : Ui.Muted,
                Ui.Plain | TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            if (chip.ShowsFocus) Ui.Focus(g, chip.ClientRectangle, chip.Height / 2f, look.P(1));
        }

        private void DrawDetail(object sender, PaintEventArgs e)
        {
            var job = Job;
            if (job == null) return;
            var look = _look();
            var g = e.Graphics;
            int P(double n) => look.P(n);
            using (var line = new SolidBrush(Ui.Line)) g.FillRectangle(line, 0, 0, P(1), _detail.Height);
            int x = P(17), width = _detail.Width - P(33);
            Ui.Text(g, J.Str(job, "name") ?? J.Str(job, "id"), look.Title, new Rectangle(x, P(13), width, P(26)), Ui.Ink);
            var status = Status(job, out var color, out var icon);
            Ui.Text(g, icon, look.Icon, new Rectangle(x - P(1), P(40), P(16), P(20)), color);
            Ui.Text(g, status, look.Text, new Rectangle(x + P(16), P(40), width, P(20)), Ui.Ink);
            int after = x + P(16) + look.Width(status, look.Text) + P(8);
            Ui.Text(g, When(job), look.Text, new Rectangle(after, P(40), x + width - after, P(20)), Ui.Muted);
            int y = P(74);
            foreach (var row in new[] { ("Agent", TrayModel.ShortLabel(J.Str(job, "provider"))), ("Model", Model(job)), ("Folder", J.Str(job, "cwd") ?? "") })
            {
                Ui.Text(g, row.Item1, look.Text, new Rectangle(x, y, P(56), P(20)), Ui.Muted);
                // A long folder keeps its end.
                TextRenderer.DrawText(g, row.Item2, look.Text, new Rectangle(x + P(66), y, width - P(66), P(20)), Ui.Ink,
                    Ui.Plain | TextFormatFlags.VerticalCenter | (row.Item1 == "Folder" ? TextFormatFlags.PathEllipsis : TextFormatFlags.EndEllipsis));
                y += P(28);
            }
            Ui.Text(g, Active(job) ? "Task" : Failed(job) ? "What went wrong" : "Result", look.Bold, new Rectangle(x, P(166), width, P(20)), Ui.Ink);
        }

        // ------------------------------------------------------------------ layout

        private void Arrange()
        {
            if (ClientSize.Width == 0) return;
            var look = _look();
            int P(double n) => look.P(n);
            int detail = _shown.Count == 0 ? 0 : Math.Max(P(304), (int)(Width * .362)), list = Width - detail;
            _chips.SetBounds(P(12), P(12), list - P(24), P(30));
            int x = 0;
            foreach (var chip in _filters)
            {
                chip.SetBounds(x, 0, look.Width(chip.Text, look.Bold) + P(28), P(30));
                x = chip.Right + P(6);
            }
            _readAll.SetBounds(_chips.Width - _readAll.Fit(), 0, _readAll.Fit(), P(30));
            _list.SetBounds(P(8), P(52), list - P(16), Height - P(60));
            _empty.SetBounds(P(26), P(60), list - P(52), P(60));
            _detail.SetBounds(list, 0, detail, Height);
            ArrangeDetail();
        }

        private void ArrangeDetail()
        {
            if (_detail.Width == 0 || _detail.Height == 0) return;
            var look = _look();
            int P(double n) => look.P(n);
            int x = P(17), width = _detail.Width - P(33), button = _detail.Height - P(14) - P(30);
            _act.SetBounds(x, button, _act.Fit(), P(30));
            _paper.SetBounds(x, P(194), width, Math.Max(P(40), button - P(12) - P(194)));
            // The scroll bar takes its place only when the text needs it.
            int inner = width - P(28), height = _paper.Height - P(24);
            bool scroll = TextRenderer.MeasureText(_text.Text, look.Text, new Size(inner - P(2), int.MaxValue),
                TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl | TextFormatFlags.NoPrefix).Height > height;
            var bars = scroll ? ScrollBars.Vertical : ScrollBars.None;
            if (_text.ScrollBars != bars) _text.ScrollBars = bars;
            _text.SetBounds(P(14), P(12), scroll ? width - P(16) : inner, height);
            // Whole lines only.
            int second = scroll ? _text.GetFirstCharIndexFromLine(1) : 0;
            int line = second > 0 ? _text.GetPositionFromCharIndex(second).Y - _text.GetPositionFromCharIndex(0).Y : 0;
            if (line > 0) _text.Height = height - height % line;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _read.Dispose();
                _tip.Dispose();
            }
            base.Dispose(disposing);
        }

        // ------------------------------------------------------------------ smoke

        /// <summary>Goes through the filters and the jobs, which reads the unread ones. A job is canceled, or all are marked read
        /// first, only through the fake CLI of scripts/verify-tray.mjs.</summary>
        public async Task Check(StringBuilder report, string cancel, bool readAll)
        {
            string Unread() => "unread=" + string.Join(",", _jobs.Where(_tray.IsUnread).Select(j => J.Str(j, "id"))) + " readAll=" + (_readAll.Visible ? "shown" : "hidden");
            report.AppendLine("jobs " + Unread());
            if (readAll)
            {
                _readAll.PerformClick();
                await _tray.Remembering;
                Render();
                report.AppendLine("jobs after Mark all read " + Unread());
            }
            foreach (var chip in _filters.Reverse())
            {
                chip.Checked = true;
                report.AppendLine("jobs " + chip.Text + " rows=" + _list.Items.Count + " detail=" + (Job == null ? "none" : J.Str(Job, "id") + " " + _act.Text) +
                    (_shown.Count == 0 ? " empty=" + _empty.Text : ""));
            }
            for (int i = 0; i < _list.Items.Count; i++)
            {
                _list.SelectedIndex = i;
                if (_picked != J.Str(_shown[i], "id")) throw new InvalidOperationException("Wrong job shown");
            }
            if (_list.Items.Count > 0) _list.SelectedIndex = 0;
            if (cancel != null)
            {
                Pick(cancel);
                await Act();
                report.AppendLine("job " + cancel + " after cancel " + _act.Text + " text=" + _text.Text.Replace(Environment.NewLine, " "));
            }
            _read.Stop();
            await ReadWhole();
            Render();
            if (Job != null) report.AppendLine("job " + _picked + " text=" + _text.TextLength);
            await _tray.Remembering;
            report.AppendLine("jobs after showing each " + Unread());
        }
    }
}
