using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Read-only view of the latest tray snapshot: agents, usage, sessions, failures.</summary>
    internal sealed class DashboardForm : Form
    {
        private readonly TrayContext _tray;
        private readonly Label _summary = new Label { Dock = DockStyle.Top, AutoSize = false, Height = 60, Padding = new Padding(8, 6, 8, 0) };
        private readonly ListView _agents = MakeList("Agent", 120, "Enabled", 75, "Transport", 95, "Installed", 80, "Health", 100, "Auth", 120, "Default model", 200, "Thought", 80, "Version", 230, "Catalog checked", 130);
        private readonly ListView _usage = MakeList("Agent", 130, "Window", 200, "Used", 110, "Resets", 130, "Freshness", 100, "Observed", 130);
        private readonly TextBox _usageNotes = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Bottom, Height = 120 };
        private readonly ListView _sessions = MakeList("Session", 160, "Provider", 100, "State", 150, "Activity", 230, "Plan", 230, "Context", 90, "Permissions", 110, "Parent", 160, "Updated", 100);
        private readonly ListView _failures = MakeList("Job", 170, "Agent", 130, "Status", 80, "Code", 190, "When", 100, "Error", 500);
        private readonly Label _footer = new Label { AutoSize = true, Margin = new Padding(3, 8, 3, 3), ForeColor = SystemColors.GrayText };

        public DashboardForm(TrayContext tray)
        {
            _tray = tray;
            Text = "AgentMux dashboard";
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Font;
            Font = SystemFonts.MessageBoxFont;
            ClientSize = new Size(1100, 600);
            MinimumSize = new Size(600, 360);
            Icon = TrayIcons.Ok;

            var tabs = new TabControl { Dock = DockStyle.Fill };
            tabs.TabPages.Add(Page("Agents", _agents));
            var usagePage = Page("Usage", _usage);
            usagePage.Controls.Add(_usageNotes);
            tabs.TabPages.Add(usagePage);
            tabs.TabPages.Add(Page("Sessions", _sessions));
            tabs.TabPages.Add(Page("Failures (24h)", _failures));

            var refresh = new Button { Text = "Refresh", AutoSize = true };
            var usage = new Button { Text = "Probe quota", AutoSize = true };
            refresh.Click += async (s, e) => await _tray.RefreshAsync();
            usage.Click += async (s, e) => await _tray.RefreshAsync(true);
            var bar = Ui.Buttons(refresh, usage, _footer);
            Controls.Add(tabs);
            Controls.Add(_summary);
            Controls.Add(bar);

            tray.SnapshotChanged += Render;
            FormClosed += (s, e) => tray.SnapshotChanged -= Render;
            Render();
        }

        private static TabPage Page(string title, Control content)
        {
            var page = new TabPage(title);
            page.Controls.Add(content);
            return page;
        }

        private static ListView MakeList(params object[] columns)
        {
            var list = new ListView { View = View.Details, FullRowSelect = true, Dock = DockStyle.Fill, HideSelection = false, ShowItemToolTips = true };
            for (var i = 0; i + 1 < columns.Length; i += 2) list.Columns.Add((string)columns[i], (int)columns[i + 1]);
            return list;
        }

        private static void Fill(ListView list, IEnumerable<string[]> rows, string empty)
        {
            list.BeginUpdate();
            list.Items.Clear();
            foreach (var row in rows) list.Items.Add(new ListViewItem(row) { ToolTipText = string.Join("  |  ", row.Where(c => !string.IsNullOrEmpty(c))) });
            if (list.Items.Count == 0) list.Items.Add(new ListViewItem(empty) { ForeColor = SystemColors.GrayText });
            list.EndUpdate();
        }

        private void Render()
        {
            if (IsDisposed) return;
            var snap = _tray.Snapshot;
            if (snap == null)
            {
                _summary.Text = "AgentMux unavailable: " + (_tray.LastError ?? "loading…");
                return;
            }
            var s = J.Obj(snap, "summary");
            var broker = J.Str(snap, "agentmux", "broker");
            _summary.Text = string.Format("{0} of {1} agents enabled · {2} active sessions · {3} running · {4} queued · {5} awaiting permission (approved by the parent agent) · {6} failed (24h)\nBroker: {7} · AgentMux {8}{9}",
                J.Num(s, "enabledAgents") ?? 0, J.Num(s, "registeredAgents") ?? 0, J.Num(s, "activeSessions") ?? 0, J.Num(s, "running") ?? 0,
                J.Num(s, "queued") ?? 0, J.Num(s, "awaitingPermission") ?? 0, J.Num(s, "failedRecent") ?? 0,
                broker, J.Str(snap, "agentmux", "version"),
                J.Strings(s, "loginRequired").Count > 0 ? " · Login required: " + string.Join(", ", J.Strings(s, "loginRequired").Select(TrayContext.KindLabel)) : "");
            _footer.Text = "Updated " + J.Time(J.Str(snap, "generatedAt")) + (_tray.LastError != null ? " · last refresh failed: " + J.Clip(_tray.LastError, 80) : "");

            var agents = J.List(snap, "agents");
            Fill(_agents, agents.Select(a =>
            {
                var health = J.Obj(a, "health");
                var info = J.Obj(a, "agentInfo");
                return new[]
                {
                    J.Str(a, "label"), J.Bool(a, "enabled") ? "yes" : "no", J.Str(a, "transport"),
                    health == null ? "?" : J.Bool(health, "installed") ? "yes" : "no",
                    J.Str(health, "state") + (J.List(health, "blocks").Count > 0 ? " (blocked)" : ""),
                    J.Bool(health, "loginRequired") ? "login required" : J.Str(health, "auth"),
                    J.Str(a, "defaults", "modelName") ?? "-", J.Str(a, "defaults", "thoughtLevel") ?? "-",
                    info != null ? (J.Str(info, "name") + " " + J.Str(info, "version")).Trim() : J.Str(health, "version") ?? "",
                    J.Ago(J.Str(a, "catalog", "observedAt")),
                };
            }), "No agents registered. Use the tray menu: Agents → Register agent…");

            var usageRows = new List<string[]>();
            var notes = new StringBuilder();
            foreach (var warning in TrayContext.Warnings(snap)) notes.AppendLine("Warning: " + warning);
            var sources = agents.Count > 0
                ? agents.Select(a => (label: J.Str(a, "label"), quota: J.Obj(a, "usage", "quota"), agent: a))
                : J.List(snap, "providers").Where(p => J.Bool(p, "installed")).Select(p => (label: J.Str(p, "label"), quota: J.Obj(p, "usage"), agent: (Dictionary<string, object>)null));
            foreach (var (label, quota, agent) in sources)
            {
                var freshness = J.Str(quota, "freshness") ?? "unknown";
                var windows = J.List(quota, "windows");
                foreach (var w in windows)
                {
                    var used = J.Num(w, "usedPercent");
                    usageRows.Add(new[]
                    {
                        label, (J.Str(w, "pool") != null && J.Str(w, "pool") != "codex" && J.Str(w, "pool") != "claude" ? J.Str(w, "pool") + " " : "") + TrayContext.WindowLabel(w),
                        used.HasValue ? Math.Round(used.Value, 1) + "%" : "unknown", J.Until(J.Str(w, "resetsAt")), freshness, J.Ago(J.Str(w, "observedAt")),
                    });
                }
                if (windows.Count == 0) usageRows.Add(new[] { label, "quota", "unknown", "", freshness, J.Ago(J.Str(quota, "observedAt")) });
                if (agent != null)
                {
                    var context = J.Obj(agent, "usage", "context");
                    if (context != null)
                        usageRows.Add(new[] { label, "context (latest session)", (J.Num(context, "percent")?.ToString() ?? "?") + "%", "", "observed", J.Ago(J.Str(context, "observedAt")) });
                    foreach (var cost in J.List(agent, "usage", "cost"))
                        usageRows.Add(new[] { label, "session cost", string.Format("{0:0.####} {1}", J.Num(cost, "amount") ?? 0, J.Str(cost, "currency")), "", "observed", "" });
                }
                var note = J.Str(quota, "note");
                var report = J.Str(quota, "report");
                if (note != null) notes.AppendLine(label + ": " + note);
                if (report != null) notes.AppendLine(label + " native report:\r\n" + report.Replace("\r\n", "\n").Replace("\n", "\r\n"));
            }
            Fill(_usage, usageRows, "No usage observed. Use “Probe quota”.");
            _usageNotes.Text = notes.Length > 0 ? notes.ToString() : "Quota percentages come only from native sources (Codex app-server, Claude statusline, AGY /usage report); nothing is inferred.";

            Fill(_sessions, J.List(snap, "sessions").Select(x =>
            {
                var plan = J.List(x, "plan");
                var planText = plan.Count == 0 ? "" : plan.Count(e => J.Str(e, "status") == "completed") + "/" + plan.Count + " " +
                    (plan.FirstOrDefault(e => J.Str(e, "status") == "in_progress") is Dictionary<string, object> current ? J.Clip(J.Str(current, "content"), 60) : "");
                var context = J.Obj(x, "contextUsage");
                var activity = J.Obj(x, "activity");
                return new[]
                {
                    J.Str(x, "name") ?? J.Str(x, "id"), J.Str(x, "provider"), J.Str(x, "state") + (J.Bool(x, "active") ? "" : " (inactive)"),
                    activity != null ? J.Clip(J.Str(activity, "label") + (J.Str(activity, "state") != null ? " · " + J.Str(activity, "state") : ""), 80) : "",
                    planText,
                    context != null ? (J.Num(context, "percent")?.ToString() ?? "?") + "%" : "",
                    (J.Num(x, "pendingPermissions") ?? 0) > 0 ? J.Num(x, "pendingPermissions") + " pending" : "",
                    J.Str(x, "parentAgentId") ?? (J.Str(x, "supervisorSessionId") != null ? "host " + J.Str(x, "supervisorSessionId") : "host"),
                    J.Ago(J.Str(x, "updatedAt")),
                };
            }), "No active sessions.");

            Fill(_failures, J.List(snap, "failures").Select(f => new[]
            {
                J.Str(f, "id"), J.Str(f, "agentName") ?? TrayContext.KindLabel(J.Str(f, "provider")), J.Str(f, "status"), J.Str(f, "failureCode") ?? "",
                J.Ago(J.Str(f, "finishedAt")), J.Clip((J.Str(f, "error") ?? "") + (J.Str(f, "action") != null ? " → " + J.Str(f, "action") : ""), 300),
            }), "No failed jobs in the last 24 hours.");
        }
    }
}
