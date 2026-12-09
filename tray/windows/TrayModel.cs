using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace AgentMux.Tray
{
    internal enum TrayConnectionState
    {
        Checking,
        Ready,
        Unavailable,
    }

    internal enum TrayIconState
    {
        Normal,
        Ok,
        Busy,
        Attention,
        Error,
        Offline,
    }

    internal sealed class TrayWarningItem
    {
        public string DisplayText { get; }
        public string Title { get; }
        public string Heading { get; }
        public string FullText { get; }

        public TrayWarningItem(string displayText, string title, string heading, string fullText)
        {
            DisplayText = displayText;
            Title = title;
            Heading = heading;
            FullText = fullText;
        }
    }

    internal sealed class TrayAgentItem
    {
        public string Kind { get; }
        public string Label { get; }
        public string DisplayText { get; }
        public bool Enabled { get; }
        public bool Installed { get; }
        public bool LoginRequired { get; }

        public TrayAgentItem(string kind, string label, string displayText, bool enabled, bool installed, bool loginRequired)
        {
            Kind = kind;
            Label = label;
            DisplayText = displayText;
            Enabled = enabled;
            Installed = installed;
            LoginRequired = loginRequired;
        }
    }

    internal sealed class TrayKindItem
    {
        public string Kind { get; }
        public string Label { get; }
        public bool Registered { get; }
        public bool Enabled { get; }
        public bool? Installed { get; }
        public string DefaultTransport { get; }
        public IReadOnlyList<string> Transports { get; }

        public TrayKindItem(
            string kind,
            string label,
            bool registered,
            bool enabled,
            bool? installed,
            string defaultTransport,
            IReadOnlyList<string> transports)
        {
            Kind = kind;
            Label = label;
            Registered = registered;
            Enabled = enabled;
            Installed = installed;
            DefaultTransport = defaultTransport;
            Transports = transports;
        }
    }

    /// <summary>Pure immutable view model derived from the latest tray-snapshot JSON and tray state.</summary>
    internal sealed class TrayModel
    {
        private static readonly TimeSpan StaleAge = TimeSpan.FromMinutes(10);
        private static readonly string[] KnownKinds = { "antigravity", "codex", "claude" };

        public TrayConnectionState ConnectionState { get; }
        public TrayIconState IconState { get; }
        public string HeaderText { get; }
        public string TooltipText { get; }
        public int RunningCount { get; }
        public IReadOnlyList<TrayWarningItem> Warnings { get; }
        public IReadOnlyList<string> UsageLines { get; }
        public IReadOnlyList<string> SessionLines { get; }
        public IReadOnlyList<TrayAgentItem> Agents { get; }
        public IReadOnlyList<TrayKindItem> Kinds { get; }
        public bool AgentsMenuEnabled { get; }
        public bool RefreshEnabled { get; }
        public string RefreshText { get; }
        public string RegisterText { get; }
        public bool RegisterEnabled { get; }
        public string RegisterTooltip { get; }
        public string SettingsText { get; }
        public bool SettingsEnabled { get; }
        public string SettingsTooltip { get; }
        /// <summary>The newer version to offer ("Update to x.y.z"), or null.</summary>
        public string UpdateVersion { get; }

        private TrayModel(
            TrayConnectionState connectionState,
            TrayIconState iconState,
            string headerText,
            string tooltipText,
            int runningCount,
            IReadOnlyList<TrayWarningItem> warnings,
            IReadOnlyList<string> usageLines,
            IReadOnlyList<string> sessionLines,
            IReadOnlyList<TrayAgentItem> agents,
            IReadOnlyList<TrayKindItem> kinds,
            bool agentsMenuEnabled,
            bool refreshEnabled,
            string refreshText,
            string registerText,
            bool registerEnabled,
            string registerTooltip,
            string settingsText,
            bool settingsEnabled,
            string settingsTooltip,
            string updateVersion)
        {
            ConnectionState = connectionState;
            IconState = iconState;
            HeaderText = headerText;
            TooltipText = tooltipText;
            RunningCount = runningCount;
            Warnings = warnings;
            UsageLines = usageLines;
            SessionLines = sessionLines;
            Agents = agents;
            Kinds = kinds;
            AgentsMenuEnabled = agentsMenuEnabled;
            RefreshEnabled = refreshEnabled;
            RefreshText = refreshText;
            RegisterText = registerText;
            RegisterEnabled = registerEnabled;
            RegisterTooltip = registerTooltip;
            SettingsText = settingsText;
            SettingsEnabled = settingsEnabled;
            SettingsTooltip = settingsTooltip;
            UpdateVersion = updateVersion;
        }

        /// <summary>The snapshot's update field: the latest version when it is newer, otherwise null
        /// (also when the check failed or has not run yet).</summary>
        public static string AvailableUpdate(Dictionary<string, object> snapshot)
        {
            var update = J.Obj(snapshot, "update");
            if (update == null || !J.Bool(update, "available")) return null;
            var latest = J.Str(update, "latest");
            return string.IsNullOrEmpty(latest) ? null : latest;
        }

        public static TrayModel Build(
            bool firstSnapshotPending,
            bool cliAvailable,
            Dictionary<string, object> snapshot,
            string lastError,
            string configWarning,
            int unacknowledgedFailures,
            string activeDialogKind,
            string activeDialogName,
            bool refreshRunning)
        {
            var summary = J.Obj(snapshot, "summary");
            var snapshotNotes = snapshot != null ? ExtractWarnings(snapshot) : new List<string>();
            var running = snapshot != null ? (int)(J.Num(summary, "running") ?? 0) : 0;

            TrayConnectionState connectionState;
            TrayIconState iconState;
            string headerText;
            string tooltipText;

            if (snapshot != null)
            {
                connectionState = TrayConnectionState.Ready;
                headerText = running > 0 ? "AgentMux · " + running + " running" : "AgentMux · idle";
                var loginRequiredCount = J.Strings(summary, "loginRequired").Count;
                var hasAttention = loginRequiredCount > 0 ||
                    snapshotNotes.Count > 0 ||
                    !string.IsNullOrEmpty(configWarning) ||
                    !string.IsNullOrEmpty(lastError);

                if (unacknowledgedFailures > 0) iconState = TrayIconState.Error;
                else if (hasAttention) iconState = TrayIconState.Attention;
                else if (running > 0) iconState = TrayIconState.Busy;
                else iconState = TrayIconState.Ok;

                tooltipText = J.Clip(
                    "AgentMux: " + (running > 0 ? running + " running" : "idle") +
                    (unacknowledgedFailures > 0 ? ", " + unacknowledgedFailures + " new failure(s)" : "") +
                    (loginRequiredCount > 0 ? ", login required" : ""),
                    63);
            }
            else if (firstSnapshotPending && cliAvailable)
            {
                connectionState = TrayConnectionState.Checking;
                headerText = "AgentMux · Checking…";
                iconState = TrayIconState.Normal;
                tooltipText = "AgentMux: Checking…";
            }
            else
            {
                connectionState = TrayConnectionState.Unavailable;
                headerText = "AgentMux unavailable";
                iconState = TrayIconState.Offline;
                tooltipText = "AgentMux: unavailable";
            }

            var warnings = BuildWarningItems(snapshot, summary, snapshotNotes, lastError, configWarning);
            var usageLines = snapshot != null ? BuildUsageLines(snapshot) : new List<string>();
            var sessionLines = snapshot != null ? BuildSessionLines(snapshot) : new List<string>();
            var agents = snapshot != null ? BuildAgentItems(snapshot) : new List<TrayAgentItem>();
            var kinds = BuildKindItems(snapshot);

            BuildDialogMenuState(
                cliAvailable,
                agents.Count,
                activeDialogKind,
                activeDialogName,
                out var registerText,
                out var registerEnabled,
                out var registerTooltip,
                out var settingsText,
                out var settingsEnabled,
                out var settingsTooltip);

            return new TrayModel(
                connectionState,
                iconState,
                headerText,
                tooltipText,
                running,
                warnings,
                usageLines,
                sessionLines,
                agents,
                kinds,
                cliAvailable,
                cliAvailable && !refreshRunning,
                refreshRunning ? "Refreshing…" : "Refresh",
                registerText,
                registerEnabled,
                registerTooltip,
                settingsText,
                settingsEnabled,
                settingsTooltip,
                cliAvailable ? AvailableUpdate(snapshot) : null);
        }

        private static List<TrayWarningItem> BuildWarningItems(
            Dictionary<string, object> snapshot,
            Dictionary<string, object> summary,
            List<string> snapshotNotes,
            string lastError,
            string configWarning)
        {
            var items = new List<TrayWarningItem>();

            if (!string.IsNullOrEmpty(configWarning))
            {
                items.Add(new TrayWarningItem(
                    FormatWarningDisplay(configWarning),
                    "AgentMux — Configuration warning",
                    "Configuration problem in agentmux-tray.json",
                    configWarning));
            }

            if (!string.IsNullOrEmpty(lastError))
            {
                var heading = snapshot == null ? "AgentMux is unavailable" : "Last refresh failed";
                var text = snapshot == null ? lastError : "Last refresh failed: " + lastError;
                items.Add(new TrayWarningItem(
                    FormatWarningDisplay(text),
                    "AgentMux — Refresh error",
                    heading,
                    text));
            }

            if (snapshot != null)
            {
                var login = J.Strings(summary, "loginRequired");
                if (login.Count > 0)
                {
                    var shortLine = "Login required: " + string.Join(", ", login.Select(KindLabel));
                    var details = new List<string> { shortLine };
                    foreach (var p in J.List(snapshot, "providers"))
                    {
                        var kind = J.Str(p, "provider");
                        if (kind == null || !login.Contains(kind)) continue;
                        var hint = J.Str(p, "loginHint");
                        if (!string.IsNullOrEmpty(hint)) details.Add(KindLabel(kind) + ": " + hint);
                    }
                    details.Add("Sign in to the native CLI, then click Refresh in the AgentMux tray menu.");
                    items.Add(new TrayWarningItem(
                        FormatWarningDisplay(shortLine),
                        "AgentMux — Login required",
                        shortLine,
                        string.Join(Environment.NewLine + Environment.NewLine, details)));
                }

                foreach (var note in snapshotNotes.Take(3))
                {
                    items.Add(new TrayWarningItem(
                        FormatWarningDisplay(note),
                        "AgentMux — Warning",
                        "Warning details",
                        note));
                }

                if (snapshotNotes.Count > 3)
                {
                    var extra = snapshotNotes.Count - 3;
                    items.Add(new TrayWarningItem(
                        "+" + extra + " more warning" + (extra == 1 ? "" : "s") + "…",
                        "AgentMux — All warnings (" + snapshotNotes.Count + ")",
                        snapshotNotes.Count + " warnings",
                        string.Join(Environment.NewLine + Environment.NewLine, snapshotNotes)));
                }

                var failures = J.List(snapshot, "failures");
                if (failures.Count > 0)
                {
                    var head = failures[0];
                    var who = J.Str(head, "agentName") ?? ShortLabel(J.Str(head, "provider") ?? "agent");
                    var detail = J.Str(head, "error") ?? J.Str(head, "failureCode") ?? "failed";
                    var prefix = failures.Count == 1 ? "1 failed job (24h): " : failures.Count + " failed jobs (24h): ";
                    var fullLines = new List<string>();
                    foreach (var f in failures)
                    {
                        var fWho = J.Str(f, "agentName") ?? ShortLabel(J.Str(f, "provider") ?? "agent");
                        var fId = J.Str(f, "id");
                        var fStatus = J.Str(f, "status") ?? "failed";
                        var fError = J.Str(f, "error") ?? J.Str(f, "failureCode") ?? "failed";
                        var fAction = J.Str(f, "action");
                        var line = fWho + (string.IsNullOrEmpty(fId) ? "" : " (" + fId + ")") + " [" + fStatus + "]: " + fError;
                        if (!string.IsNullOrEmpty(fAction)) line += Environment.NewLine + "  Action: " + fAction;
                        fullLines.Add(line);
                    }
                    var heading = failures.Count == 1
                        ? "1 failed job in the last 24 hours"
                        : failures.Count + " failed jobs in the last 24 hours";
                    items.Add(new TrayWarningItem(
                        FormatWarningDisplay(prefix + who + " — " + detail),
                        "AgentMux — Failed jobs",
                        heading,
                        string.Join(Environment.NewLine + Environment.NewLine, fullLines)));
                }
            }

            return items;
        }

        private static string FormatWarningDisplay(string text)
        {
            var clipped = J.Clip(text, 86);
            if (!clipped.EndsWith("…", StringComparison.Ordinal)) clipped += "…";
            return "⚠ " + clipped;
        }

        private static List<TrayAgentItem> BuildAgentItems(Dictionary<string, object> snapshot)
        {
            var items = new List<TrayAgentItem>();
            foreach (var agent in J.List(snapshot, "agents"))
            {
                var kind = J.Str(agent, "kind");
                if (string.IsNullOrEmpty(kind)) continue;
                var label = J.Str(agent, "label") ?? KindLabel(kind);
                var model = J.Str(agent, "defaults", "modelName") ?? J.Str(agent, "defaults", "model") ?? "no default";
                var thought = J.Str(agent, "defaults", "thoughtLevel");
                var isEnabled = J.Bool(agent, "enabled");
                var installed = true;
                var loginRequired = false;
                var flags = "";
                if (!isEnabled) flags += "  (disabled)";
                if (J.Get(agent, "health") is Dictionary<string, object> health)
                {
                    installed = J.TryBool(health, "installed") ?? true;
                    loginRequired = J.Bool(health, "loginRequired");
                    if (!installed) flags += "  (not installed)";
                    else if (loginRequired) flags += "  (login required)";
                }

                var display = label + " — " + model + (thought != null ? " · " + thought : "") + flags;
                items.Add(new TrayAgentItem(kind, label, display, isEnabled, installed, loginRequired));
            }
            return items;
        }

        private static List<TrayKindItem> BuildKindItems(Dictionary<string, object> snapshot)
        {
            var providerInstalled = new Dictionary<string, bool?>(StringComparer.OrdinalIgnoreCase);
            if (snapshot != null)
            {
                foreach (var p in J.List(snapshot, "providers"))
                {
                    var kind = J.Str(p, "provider");
                    if (!string.IsNullOrEmpty(kind))
                        providerInstalled[kind] = J.TryBool(p, "installed");
                }
            }

            var items = new List<TrayKindItem>();
            if (snapshot != null)
            {
                foreach (var k in J.List(snapshot, "kinds"))
                {
                    var kind = J.Str(k, "kind");
                    if (string.IsNullOrEmpty(kind)) continue;
                    var label = J.Str(k, "label") ?? KindLabel(kind);
                    var registered = J.Bool(k, "registered");
                    var enabled = J.Bool(k, "enabled");
                    var installed = J.TryBool(k, "installed");
                    if (!installed.HasValue && providerInstalled.TryGetValue(kind, out var provInst))
                        installed = provInst;
                    var defaultTransport = J.Str(k, "defaultTransport");
                    var transports = J.Strings(k, "transports");
                    items.Add(new TrayKindItem(kind, label, registered, enabled, installed, defaultTransport, transports));
                }
            }

            if (items.Count == 0)
            {
                foreach (var kind in KnownKinds)
                {
                    bool? installed = null;
                    if (providerInstalled.TryGetValue(kind, out var provInst))
                        installed = provInst;
                    items.Add(new TrayKindItem(
                        kind,
                        KindLabel(kind),
                        false,
                        false,
                        installed,
                        null,
                        new List<string>()));
                }
            }

            return items;
        }

        private static void BuildDialogMenuState(
            bool cliAvailable,
            int registeredCount,
            string activeDialogKind,
            string activeDialogName,
            out string registerText,
            out bool registerEnabled,
            out string registerTooltip,
            out string settingsText,
            out bool settingsEnabled,
            out string settingsTooltip)
        {
            if (string.IsNullOrEmpty(activeDialogKind))
            {
                registerText = "Register agent…";
                registerEnabled = cliAvailable;
                registerTooltip = cliAvailable ? "" : "AgentMux CLI was not found.";

                settingsText = "Agent settings…";
                settingsEnabled = cliAvailable && registeredCount > 0;
                settingsTooltip = !cliAvailable
                    ? "AgentMux CLI was not found."
                    : (registeredCount == 0 ? "Register an agent first." : "");
                return;
            }

            var blockingName = string.IsNullOrEmpty(activeDialogName) ? "another window" : activeDialogName;
            if (activeDialogKind == "register")
            {
                registerText = "Register agent… (open)";
                registerEnabled = cliAvailable;
                registerTooltip = "Bring Register agent to front.";

                settingsText = "Agent settings… (close " + blockingName + " first)";
                settingsEnabled = false;
                settingsTooltip = "Close " + blockingName + " before opening Agent settings.";
            }
            else if (activeDialogKind == "settings")
            {
                registerText = "Register agent… (close " + blockingName + " first)";
                registerEnabled = false;
                registerTooltip = "Close " + blockingName + " before opening Register agent.";

                settingsText = "Agent settings… (open)";
                settingsEnabled = cliAvailable;
                settingsTooltip = "Bring Agent settings to front.";
            }
            else
            {
                registerText = "Register agent… (close " + blockingName + " first)";
                registerEnabled = false;
                registerTooltip = "Close " + blockingName + " before opening Register agent.";

                settingsText = "Agent settings… (close " + blockingName + " first)";
                settingsEnabled = false;
                settingsTooltip = "Close " + blockingName + " before opening Agent settings.";
            }
        }

        private static List<string> BuildUsageLines(Dictionary<string, object> snapshot)
        {
            var lines = new List<string>();
            var registered = new HashSet<string>(J.List(snapshot, "agents").Select(a => J.Str(a, "kind")).Where(k => k != null));
            foreach (var p in J.List(snapshot, "providers"))
            {
                var kind = J.Str(p, "provider");
                if (kind == null) continue;
                var installed = J.Bool(p, "installed");
                if (!installed && !registered.Contains(kind)) continue;
                AddQuotaLinesForProvider(lines, kind, installed, J.Bool(p, "loginRequired"), J.Obj(p, "usage"));
            }
            return lines;
        }

        private static void AddQuotaLinesForProvider(
            List<string> lines,
            string kind,
            bool installed,
            bool loginRequired,
            Dictionary<string, object> quota)
        {
            var label = ShortLabel(kind);
            if (!installed) { lines.Add(label + " — not installed"); return; }
            if (loginRequired) { lines.Add(label + " — login required"); return; }

            var windows = J.List(quota, "windows").Where(w => J.Num(w, "usedPercent").HasValue).ToList();
            if (windows.Count == 0)
            {
                if (J.Str(quota, "report") != null) { lines.Add(label + " — usage unparsed"); return; }
                lines.Add(kind == "claude"
                    ? label + " — quota appears after a Claude worker runs (or via the statusline feed)"
                    : label + " — no quota observed");
                return;
            }

            var staleSuffix = FormatStaleSuffix(ParseUtc(J.Str(quota, "observedAt")));
            foreach (var group in windows.GroupBy(w => J.Str(w, "pool") ?? ""))
            {
                var ordered = group
                    .OrderBy(w => J.Num(w, "durationMinutes") ?? double.MaxValue)
                    .ThenBy(w => J.Str(w, "window") ?? "", StringComparer.Ordinal)
                    .ToList();

                var parts = new List<string>();
                string resetText = null;
                var tightest = int.MaxValue;
                DateTime? groupObservedAt = null;
                foreach (var w in ordered)
                {
                    var used = J.Num(w, "usedPercent");
                    if (!used.HasValue) continue;
                    var left = Math.Max(0, Math.Min(100, (int)Math.Round(100 - used.Value)));
                    parts.Add(WindowLabel(w) + " " + left + "% left");
                    var formattedReset = FormatReset(J.Str(w, "resetsAt"));
                    if (formattedReset != null && left < tightest)
                    {
                        tightest = left;
                        resetText = formattedReset;
                    }
                    if (!groupObservedAt.HasValue) groupObservedAt = ParseUtc(J.Str(w, "observedAt"));
                }

                if (parts.Count == 0) continue;
                var pool = group.Key;
                var prefix = string.IsNullOrWhiteSpace(pool) ? label : label + " · " + pool;
                var ageSuffix = staleSuffix.Length > 0 ? staleSuffix : FormatStaleSuffix(groupObservedAt);
                var line = prefix + " — " + string.Join(" · ", parts) +
                    (resetText != null ? " · resets " + resetText : "") +
                    ageSuffix;
                lines.Add(line);
            }
        }

        private static string FormatStaleSuffix(DateTime? observedAt)
        {
            if (!observedAt.HasValue) return "";
            var age = DateTime.UtcNow - observedAt.Value;
            return age > StaleAge ? " (seen " + CompactSpan(age) + " ago)" : "";
        }

        private static List<string> BuildSessionLines(Dictionary<string, object> snapshot)
        {
            return J.List(snapshot, "sessions")
                .Where(s => J.Bool(s, "active") || J.Str(s, "status") == "running")
                .Take(5)
                .Select(SessionLine)
                .ToList();
        }

        private static string SessionLine(Dictionary<string, object> session)
        {
            var who = ShortLabel(J.Str(session, "provider"));
            var name = J.Clip(J.Str(session, "name") ?? J.Str(session, "id") ?? "worker", 28);
            var activity = J.Clip(J.Str(session, "activity", "label") ?? J.Str(session, "state") ?? "running", 32);
            var started = ParseUtc(J.Str(session, "startedAt") ?? J.Str(session, "updatedAt"));
            var age = started.HasValue ? CompactSpan(DateTime.UtcNow - started.Value) : null;
            return who + " · " + name + " · " + activity + (age != null ? " · " + age : "");
        }

        /// <summary>Snapshot notes (broker, registry, host versions) and provider warnings (stale path overrides).</summary>
        public static List<string> ExtractWarnings(Dictionary<string, object> snapshot)
        {
            var list = new List<string>(J.Strings(snapshot, "notes"));
            foreach (var p in J.List(snapshot, "providers"))
                foreach (var w in J.Strings(p, "warnings")) list.Add(KindLabel(J.Str(p, "provider")) + ": " + w);
            return list;
        }

        public static string KindLabel(string kind)
        {
            switch (kind)
            {
                case "antigravity": return "Antigravity";
                case "codex": return "Codex";
                case "claude": return "Claude Code";
                default: return kind ?? "";
            }
        }

        public static string ShortLabel(string kind) => kind == "antigravity" ? "AGY" : KindLabel(kind);

        public static string WindowLabel(Dictionary<string, object> window)
        {
            var name = J.Str(window, "window") ?? "";
            switch (name)
            {
                case "five_hour": return "5h";
                case "seven_day": return "7d";
                case "weekly": return "weekly";
                case "monthly": return "monthly";
                case "daily": return "daily";
                case "spend_limit": return "spend";
            }
            var minutes = J.Num(window, "durationMinutes");
            if (minutes.HasValue)
            {
                var m = (int)Math.Round(minutes.Value);
                if (m >= 28 * 1440) return "monthly";
                if (m == 10080) return "7d";
                if (m == 300) return "5h";
                if (m >= 1440 && m % 1440 == 0) return (m / 1440) + "d";
                if (m >= 60 && m % 60 == 0) return (m / 60) + "h";
                return m + "m";
            }
            return name;
        }

        public static DateTime? ParseUtc(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return null;
            return DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var utc) ? utc : (DateTime?)null;
        }

        public static string FormatReset(string iso)
        {
            var utc = ParseUtc(iso);
            if (!utc.HasValue || utc.Value <= DateTime.UtcNow) return null;
            var local = utc.Value.ToLocalTime();
            return local.Date == DateTime.Today
                ? local.ToString("HH:mm", CultureInfo.InvariantCulture)
                : local.ToString("MMM d", CultureInfo.InvariantCulture);
        }

        public static string CompactSpan(TimeSpan span)
        {
            if (span.TotalSeconds < 0) span = TimeSpan.Zero;
            if (span.TotalMinutes < 1) return (int)span.TotalSeconds + "s";
            if (span.TotalHours < 1) return (int)span.TotalMinutes + "m";
            if (span.TotalDays < 1) return (int)span.TotalHours + "h";
            return (int)span.TotalDays + "d";
        }
    }
}
