using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace AgentMux.Tray
{
    internal static class TrayModel
    {
        public static readonly string[] Kinds = { "codex", "claude", "antigravity" };
        public static Dictionary<string, object> Agent(object snapshot, string kind) =>
            J.List(snapshot, "agents").FirstOrDefault(a => J.Str(a, "kind") == kind);
        public static Dictionary<string, object> Provider(object snapshot, string kind) =>
            J.List(snapshot, "providers").FirstOrDefault(p => J.Str(p, "provider") == kind);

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
