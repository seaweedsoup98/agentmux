using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace AgentMux.Tray
{
    internal sealed class UsageHint
    {
        public const string Connect = "Connect", Details = "Details";
        public string Text, Action, Detail;
    }

    internal static class TrayModel
    {
        public static readonly string[] Kinds = { "codex", "claude", "antigravity" };
        public static Dictionary<string, object> Agent(object snapshot, string kind) =>
            J.List(snapshot, "agents").FirstOrDefault(a => J.Str(a, "kind") == kind);
        public static Dictionary<string, object> Provider(object snapshot, string kind) =>
            J.List(snapshot, "providers").FirstOrDefault(p => J.Str(p, "provider") == kind);

        /// <summary>Why Claude's plan percentages are missing or old, and what the user can do about it.
        /// Null when there is nothing to say. Connect is offered only where the snapshot offers the install
        /// (a 'missing' status line, and Claude Code's own usage query not known to work): a status line of the
        /// user's own is never replaced.</summary>
        public static UsageHint ClaudeUsage(object provider)
        {
            var usage = J.Obj(provider, "usage");
            bool percent = J.List(usage, "windows").Any(w => J.Num(w, "usedPercent").HasValue);
            bool stale = J.Str(usage, "freshness") == "stale";
            if (percent && !stale) return null;
            var setup = J.Str(usage, "setup", "status");
            var note = J.Str(usage, "note");
            bool offer = setup == "missing" && J.Obj(usage, "setup", "action") != null;
            if (percent) return offer
                ? new UsageHint { Text = "Updated " + J.Ago(J.Str(usage, "observedAt")), Action = UsageHint.Connect } : null;
            if (setup == "missing" && !offer) setup = null;
            switch (setup)
            {
                case "missing": return new UsageHint { Text = "Usage % is not connected", Action = UsageHint.Connect };
                case "installed": return new UsageHint { Text = "Connected · waiting for Claude Code's next reply" };
                case "conflict": return new UsageHint { Text = "No usage %: you have your own status line", Action = UsageHint.Details,
                    Detail = OwnStatusLine(usage) };
                default: return new UsageHint { Text = "Usage % unavailable", Action = string.IsNullOrEmpty(note) ? null : UsageHint.Details, Detail = note };
            }
        }

        /// <summary>The snapshot's reason, then how to feed AgentMux from a status line of the user's own.</summary>
        public static string OwnStatusLine(object usage)
        {
            var note = J.Str(usage, "note");
            return (string.IsNullOrEmpty(note) ? "Claude Code runs your own status line, so AgentMux left it unchanged." : note) +
                "\n\n" + (J.Str(usage, "setup", "text") ??
                "To show percentages here, also pipe its stdin JSON to \"agentmux usage capture-claude --quiet\" from that script.");
        }

        public static string AvailableUpdate(Dictionary<string, object> snapshot)
        {
            var update = J.Obj(snapshot, "update");
            if (update == null || !J.Bool(update, "available")) return null;
            var latest = J.Str(update, "latest");
            return string.IsNullOrEmpty(latest) ? null : latest;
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

        /// <summary>"codex-cli 0.177.4" and "2.1.347 (Claude Code)" without the name.</summary>
        public static string Version(string version)
        {
            var number = System.Text.RegularExpressions.Regex.Match(version ?? "", @"\d+\.\d[\w.+-]*");
            return number.Success ? number.Value : version;
        }

        /// <summary>"Opus (latest) · High", or "Orchestrator".</summary>
        public static string Defaults(object agent)
        {
            if (J.Obj(agent, "defaults", "orchestrator") != null) return "Orchestrator";
            return Join(J.Str(agent, "defaults", "modelName") ?? "Agent default", J.Str(agent, "defaults", "thoughtLevelName"));
        }

        /// <summary>Why an agent takes no jobs now, or null.</summary>
        public static string Off(object snapshot, string kind)
        {
            var provider = Provider(snapshot, kind);
            var agent = Agent(snapshot, kind);
            return !J.Bool(provider, "installed") ? J.Str(provider, "installation") == "broken" ? "Fails to start" : "Not installed" :
                agent == null ? "Not registered" : !J.Bool(agent, "enabled") ? "Off" : null;
        }

        /// <summary>The pools that new jobs with the agent's defaults use, or null when that is not known.</summary>
        public static List<string> DefaultPools(object provider) => J.Get(provider, "usage", "defaultPools") == null ? null : J.Strings(provider, "usage", "defaultPools");

        /// <summary>The smallest share left of any limit that new jobs with the agent's defaults count against.</summary>
        public static double? Lowest(object provider)
        {
            var pools = DefaultPools(provider);
            return PlanWindow.Read(J.Obj(provider, "usage")).Where(w => !w.Spare(pools)).Min(w => w.Left);
        }

        public static string Join(params string[] parts) => string.Join(" · ", parts.Where(p => !string.IsNullOrEmpty(p)));

        public static string ShortLabel(string kind) => kind == "antigravity" ? "AGY" : KindLabel(kind);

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
            // To the minute: "16:26" today, "Dec 24 16:26" on another day.
            return local.ToString(local.Date == DateTime.Today ? "HH:mm" : "MMM d HH:mm", CultureInfo.InvariantCulture);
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
