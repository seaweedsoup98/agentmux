using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Web.Script.Serialization;

namespace AgentMux.Tray
{
    /// <summary>Tiny accessors over JavaScriptSerializer's Dictionary/object[] trees.</summary>
    internal static class J
    {
        private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 256 };

        public static Dictionary<string, object> Parse(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return null;
            try { return Serializer.DeserializeObject(text.Trim()) as Dictionary<string, object>; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }

        public static object Get(object node, params string[] path)
        {
            foreach (var key in path)
            {
                if (!(node is Dictionary<string, object> map) || !map.TryGetValue(key, out node)) return null;
            }
            return node;
        }

        public static string Str(object node, params string[] path)
        {
            var value = Get(node, path);
            switch (value)
            {
                case null: return null;
                case string s: return s;
                case bool b: return b ? "true" : "false";
                case IFormattable f: return f.ToString(null, CultureInfo.InvariantCulture);
                default: return null;
            }
        }

        public static bool Bool(object node, params string[] path) => Get(node, path) is bool b && b;

        public static double? Num(object node, params string[] path)
        {
            var value = Get(node, path);
            if (value is int i) return i;
            if (value is long l) return l;
            if (value is decimal d) return (double)d;
            if (value is double x) return x;
            return null;
        }

        public static Dictionary<string, object> Obj(object node, params string[] path) => Get(node, path) as Dictionary<string, object>;

        public static List<Dictionary<string, object>> List(object node, params string[] path)
        {
            var value = Get(node, path);
            if (value is object[] array) return array.OfType<Dictionary<string, object>>().ToList();
            return new List<Dictionary<string, object>>();
        }

        public static List<string> Strings(object node, params string[] path)
        {
            var value = Get(node, path);
            if (value is object[] array) return array.OfType<string>().ToList();
            return new List<string>();
        }

        public static string Time(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return "";
            if (!DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var utc)) return iso;
            var local = utc.ToLocalTime();
            return local.Date == DateTime.Today ? local.ToString("HH:mm:ss") : local.ToString("yyyy-MM-dd HH:mm");
        }

        public static string Ago(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return "";
            if (!DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var utc)) return iso;
            var span = DateTime.UtcNow - utc;
            if (span.TotalSeconds < 0) return "in " + Span(-span);
            return Span(span) + " ago";
        }

        public static string Until(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return "";
            if (!DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var utc)) return iso;
            var span = utc - DateTime.UtcNow;
            return span.TotalSeconds <= 0 ? "now" : "in " + Span(span);
        }

        private static string Span(TimeSpan span)
        {
            if (span.TotalMinutes < 1) return (int)span.TotalSeconds + "s";
            if (span.TotalHours < 1) return (int)span.TotalMinutes + "m";
            if (span.TotalDays < 1) return (int)span.TotalHours + "h " + span.Minutes + "m";
            return (int)span.TotalDays + "d " + span.Hours + "h";
        }

        public static string Clip(string text, int max)
        {
            if (string.IsNullOrEmpty(text)) return text ?? "";
            text = text.Replace("\r", " ").Replace("\n", " ");
            return text.Length <= max ? text : text.Substring(0, Math.Max(0, max - 1)) + "…";
        }
    }
}
