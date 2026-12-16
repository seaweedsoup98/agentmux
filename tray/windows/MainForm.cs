using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>The AgentMux window: the agents and the jobs, a tab each.</summary>
    internal sealed class MainForm : Form
    {
        private readonly TrayContext _tray;
        private readonly UiPanel _bar = new UiPanel(Color.White), _banner = new UiPanel(Ui.SoftRed);
        private readonly UiPick _agentsTab, _jobsTab;
        private readonly UiText _version = new UiText(Ui.Muted, right: true), _problem = new UiText(Ui.Red);
        private readonly UiButton _refresh, _details, _retry;
        private readonly AgentsView _agents;
        private readonly JobsView _jobs;
        private Look _look;

        public MainForm(TrayContext tray, string kind)
        {
            _tray = tray;
            _look = new Look(DeviceDpi, 14);
            Func<Look> look = () => _look;
            Text = "AgentMux";
            Icon = TrayIcons.App;
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            ForeColor = Ui.Ink;
            KeyPreview = true;

            _agentsTab = new UiPick(DrawTab) { Text = "Agents", BackColor = Color.White };
            _jobsTab = new UiPick(DrawTab) { Text = "Jobs", BackColor = Color.White };
            _version.Text = "v" + Application.ProductVersion.Split('+')[0];
            _refresh = new UiButton(look, "Refresh", ButtonStyle.Link) { BackColor = Color.White };
            _details = new UiButton(look, "Details", ButtonStyle.Link) { BackColor = Ui.SoftRed };
            _retry = new UiButton(look, "Retry", ButtonStyle.Link) { BackColor = Ui.SoftRed };
            _agents = new AgentsView(tray, look);
            _jobs = new JobsView(tray, look);
            _bar.Controls.AddRange(new Control[] { _agentsTab, _jobsTab, _version, _refresh });
            _bar.Paint += (s, e) => { using (var edge = new SolidBrush(Ui.Edge)) e.Graphics.FillRectangle(edge, 0, _bar.Height - _look.P(1), _bar.Width, _look.P(1)); };
            _banner.Controls.AddRange(new Control[] { _problem, _details, _retry });
            Controls.AddRange(new Control[] { _bar, _banner, _agents, _jobs });

            _agentsTab.CheckedChanged += (s, e) => ShowTab();
            _jobsTab.CheckedChanged += (s, e) => ShowTab();
            _refresh.Click += (s, e) => RefreshAll();
            _retry.Click += (s, e) => RefreshAll();
            _details.Click += (s, e) => tray.Details("AgentMux", tray.Problem);
            KeyDown += (s, e) =>
            {
                // In an open drop-down list Escape closes the list.
                if (e.KeyCode == Keys.Escape && !_agents.Choosing) Close();
                else if (e.KeyCode == Keys.F5) RefreshAll();
            };
            DpiChanged += (s, e) => BeginInvoke((Action)ApplyDpi);
            Resize += (s, e) => Arrange();

            ClientSize = new Size(_look.P(840), _look.P(606));
            _agents.Select(kind ?? TrayModel.Kinds[0]);
            _agentsTab.Checked = true;
            ApplyDpi();
        }

        private void ApplyDpi()
        {
            if (IsDisposed) return;
            var old = _look;
            _look = new Look(DeviceDpi, 14);
            _version.Font = _look.Small;
            _problem.Font = _look.Text;
            MinimumSize = SizeFromClientSize(new Size(_look.P(780), _look.P(420)));
            _agents.Apply();
            _jobs.Apply();
            Render();
            Arrange();
            Invalidate(true);
            old.Dispose();
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            var area = Screen.FromControl(this).WorkingArea;
            if (!_tray.Smoke && (Width > area.Width || Height > area.Height))
            {
                MinimumSize = new Size(Math.Min(MinimumSize.Width, area.Width), Math.Min(MinimumSize.Height, area.Height));
                Size = new Size(Math.Min(Width, area.Width), Math.Min(Height, area.Height));
                Location = new Point(area.X + (area.Width - Width) / 2, area.Y + (area.Height - Height) / 2);
            }
            Render();
        }

        public void ShowAgent(string kind)
        {
            if (kind != null) _agents.Select(kind);
            _agentsTab.Checked = true;
            _agents.FocusKind();
        }

        public void ShowJob(string id)
        {
            _jobsTab.Checked = true;
            _jobs.Pick(id);
            _jobs.FocusList();
        }

        private void ShowTab()
        {
            _agents.Visible = _agentsTab.Checked;
            _jobs.Visible = !_agentsTab.Checked;
            Arrange();
        }

        private async void RefreshAll()
        {
            if (!_tray.CanRefresh) return;
            await _tray.RefreshAllAsync();
            if (!IsDisposed && _agentsTab.Checked) await _agents.Current.LoadLoginsAsync();
        }

        public void Render()
        {
            if (IsDisposed) return;
            _refresh.Enabled = _tray.CanRefresh;
            _refresh.Text = _tray.Refreshing ? "Refreshing…" : "Refresh";
            _problem.Text = "Could not refresh AgentMux. " + J.Clip(_tray.Problem, 200);
            _retry.Enabled = _tray.CanRefresh;
            _agents.Render();
            _jobs.Render();
            Arrange();
            _bar.Invalidate(true);
        }

        private void Arrange()
        {
            if (_jobs == null || ClientSize.Width == 0) return;
            int P(double n) => _look.P(n);
            int width = ClientSize.Width, y = P(42);
            _bar.SetBounds(0, 0, width, y);
            _agentsTab.SetBounds(P(4), 0, _look.Width(_agentsTab.Text, _look.Bold) + P(36), y - P(1));
            int running = Running;
            _jobsTab.SetBounds(_agentsTab.Right, 0, _look.Width(_jobsTab.Text, _look.Bold) + P(36) + (running > 0 ? P(8) + BadgeWidth(running) : 0), y - P(1));
            _refresh.SetBounds(width - P(16) - _refresh.Fit(), P(6), _refresh.Fit(), P(30));
            _version.SetBounds(_refresh.Left - P(94), P(6), P(80), P(30));

            _banner.Visible = _tray.Problem != null;
            if (_tray.Problem != null)
            {
                _banner.SetBounds(0, y, width, P(38));
                _retry.SetBounds(width - P(16) - _retry.Fit(), P(5), _retry.Fit(), P(28));
                _details.SetBounds(_retry.Left - P(14) - _details.Fit(), P(5), _details.Fit(), P(28));
                _problem.SetBounds(P(16), 0, _details.Left - P(30), P(38));
                y += P(38);
            }
            Control view = _agentsTab.Checked ? _agents : (Control)_jobs;
            view.SetBounds(0, y, width, ClientSize.Height - y);
        }

        private int Running => (int)((J.Num(_tray.Snapshot, "summary", "running") ?? 0) + (J.Num(_tray.Snapshot, "summary", "queued") ?? 0));
        private int BadgeWidth(int count) => Math.Max(_look.P(20), _look.Width(count.ToString(), _look.Small) + _look.P(12));

        private void DrawTab(Graphics g, UiPick tab)
        {
            int P(double n) => _look.P(n);
            var color = tab.Checked ? Ui.Blue : tab.Hover ? Ui.Ink : Ui.Muted;
            int text = _look.Width(tab.Text, _look.Bold);
            Ui.Text(g, tab.Text, tab.Checked ? _look.Bold : _look.Text, new Rectangle(P(18), 0, text, tab.Height), color);
            if (tab == _jobsTab && Running > 0)
            {
                var badge = new Rectangle(P(18) + text + P(8), (tab.Height - P(20)) / 2, BadgeWidth(Running), P(20));
                Ui.Box(g, badge, P(10), Ui.Blue);
                TextRenderer.DrawText(g, Running.ToString(), _look.Small, badge, Color.White, Ui.Plain | TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            }
            if (tab.Checked) using (var line = new SolidBrush(Ui.Blue)) g.FillRectangle(line, 0, tab.Height - P(2), tab.Width, P(2));
            if (tab.ShowsFocus) Ui.Focus(g, tab.ClientRectangle, P(4), P(1));
        }

        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            if (disposing) _look.Dispose();
        }

        // ------------------------------------------------------------------ smoke

        public AgentPage SmokePage(string kind) { ShowAgent(kind); return _agents.Current; }
        public JobsView SmokeJobs() { ShowJob(null); return _jobs; }
        public string SmokeTile(string kind) => _agents.Tile(kind);
        /// <summary>The logins as the window shows them before anything is read.</summary>
        public string SmokeLogins() => string.Concat(TrayModel.Kinds.SelectMany(kind => SmokePage(kind).Rows.Select(row => "kept " + kind + " " + row + Environment.NewLine)));
    }

    /// <summary>The Agents tab: which agent, and its page under it.</summary>
    internal sealed class AgentsView : UiPanel
    {
        private readonly TrayContext _tray;
        private readonly Func<Look> _look;
        // Scrolled as one, so that the page can be placed without the scroll position.
        private readonly UiPanel _content = new UiPanel(Ui.Page);
        private readonly Dictionary<string, AgentPage> _pages;
        private readonly Dictionary<string, UiPick> _kinds;
        private bool _arranging;

        public AgentPage Current { get; private set; }
        public bool Choosing => FindFocus(this) is ComboBox box && box.DroppedDown;

        public AgentsView(TrayContext tray, Func<Look> look) : base(Ui.Page)
        {
            _tray = tray;
            _look = look;
            // Up and down only: while it is made smaller the content is still as wide as before.
            HorizontalScroll.Maximum = 0;
            HorizontalScroll.Visible = false;
            AutoScroll = true;
            _pages = TrayModel.Kinds.ToDictionary(kind => kind, kind => new AgentPage(tray, look, kind, Arrange) { Visible = false });
            _kinds = TrayModel.Kinds.ToDictionary(kind => kind, kind => new UiPick((g, pick) => DrawKind(g, pick, kind)) { BackColor = Ui.Page });
            foreach (var pair in _kinds) pair.Value.CheckedChanged += (s, e) => { if (pair.Value.Checked) Select(pair.Key); };
            _content.Controls.AddRange(_kinds.Values.ToArray<Control>());
            _content.Controls.AddRange(_pages.Values.ToArray<Control>());
            Controls.Add(_content);
            Resize += (s, e) => Arrange();
            VisibleChanged += (s, e) => { if (Visible) Current?.Open(); };
        }

        private static Control FindFocus(Control parent) => parent.Focused ? parent :
            parent.Controls.Cast<Control>().Where(c => c.ContainsFocus).Select(FindFocus).FirstOrDefault();

        public void Select(string kind)
        {
            if (!_pages.ContainsKey(kind) || Current == _pages[kind]) return;
            Current = _pages[kind];
            _kinds[kind].Checked = true;
            Current.Visible = true;
            foreach (var page in _pages.Values) if (page != Current) page.Visible = false;
            AutoScrollPosition = Point.Empty;
            Arrange();
            if (Visible) Current.Open();
        }

        public void FocusKind() => _kinds[Current.Kind].Select();

        public void Apply()
        {
            foreach (var page in _pages.Values) page.Apply();
        }

        public void Render()
        {
            foreach (var page in _pages.Values) page.Render();
            foreach (var kind in _kinds) kind.Value.Text = string.Join(", ", Summary(kind.Key).Where(t => !string.IsNullOrEmpty(t)));
            foreach (var pick in _kinds.Values) pick.Invalidate();
            Arrange();
            if (Visible) Current.Open();
        }

        public string Tile(string kind) => string.Join(" ", Summary(kind).Take(2));

        private string[] Summary(string kind)
        {
            var provider = TrayModel.Provider(_tray.Snapshot, kind);
            var lowest = TrayModel.Lowest(provider);
            return new[] { TrayModel.ShortLabel(kind), lowest.HasValue ? lowest.Value.ToString("0") + "% left" : "",
                (_tray.Snapshot == null ? null : TrayModel.Off(_tray.Snapshot, kind)) ?? _tray.LoginName(kind) };
        }

        private void DrawKind(Graphics g, UiPick pick, string kind)
        {
            var look = _look();
            int P(double n) => look.P(n);
            Ui.Box(g, pick.ClientRectangle, P(7), pick.Checked ? Ui.Soft : pick.Hover ? Ui.Strip : Color.White, pick.Checked ? Ui.Blue : Ui.Edge, P(pick.Checked ? 2 : 1));
            var summary = Summary(kind);
            int right = pick.Width - P(14), percent = look.Width(summary[1], look.Text);
            Ui.Dot(g, new Rectangle(P(14), P(15), P(8), P(8)), _tray.StateColor(kind));
            Ui.Text(g, summary[0], look.Bold, new Rectangle(P(32), P(9), right - percent - P(40), P(20)), pick.Checked ? Ui.Blue : Ui.Ink);
            var lowest = TrayModel.Lowest(TrayModel.Provider(_tray.Snapshot, kind));
            Ui.Text(g, summary[1], look.Text, new Rectangle(right - percent, P(9), percent, P(20)), lowest.HasValue ? Ui.Level(lowest.Value) : Ui.Muted);
            Ui.Text(g, summary[2], look.Small, new Rectangle(P(32), P(29), right - P(32), P(18)), Ui.Muted);
            if (pick.ShowsFocus) Ui.Focus(g, pick.ClientRectangle, P(5), P(1));
        }

        private void Arrange()
        {
            if (_arranging || Current == null || ClientSize.Width == 0) return;
            _arranging = true;
            SuspendLayout();
            try
            {
                var look = _look();
                int bar = SystemInformation.GetVerticalScrollBarWidthForDpi(look.Dpi), full = Width;
                int height = Place(full);
                if (height > Height) height = Place(full - bar);
                _content.SetBounds(AutoScrollPosition.X, AutoScrollPosition.Y, height > Height ? full - bar : full, height);
            }
            finally
            {
                ResumeLayout(true);
                _arranging = false;
            }
        }

        private int Place(int width)
        {
            var look = _look();
            int pad = look.P(12), gap = look.P(10), each = (width - 2 * pad - 2 * gap) / 3, x = pad;
            foreach (var pick in _kinds.Values)
            {
                pick.SetBounds(x, pad, pick == _kinds.Values.Last() ? width - pad - x : each, look.P(56));
                x += each + gap;
            }
            int top = pad + look.P(56) + pad, height = Current.Arrange(width - 2 * pad);
            Current.SetBounds(pad, top, width - 2 * pad, height);
            return top + height + pad;
        }
    }
}
