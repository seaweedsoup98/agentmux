using System.Collections.Generic;
using System.Linq;

namespace AgentMux.Tray
{
    /// <summary>A model or an effort to choose.</summary>
    internal sealed class Choice
    {
        public const string AgentDefault = "Agent default", NotSupported = "Not supported", UnknownLevels = "Unknown — re-check models";

        public readonly string Value, Name;
        public Choice(string value, string name) { Value = value; Name = string.IsNullOrWhiteSpace(name) ? value : name; }
        public override string ToString() => Name ?? "";

        public static List<Choice> FromCatalog(object catalog, string slot) =>
            J.List(catalog, slot).Select(c => new Choice(J.Str(c, "value"), J.Str(c, "name"))).Where(c => c.Value != null).ToList();

        /// <summary>The thought levels a model offers: its own list when the catalog knows it (an empty
        /// list for a model without any). Without one, null for AGY (its levels differ per model, so the
        /// union would mislead), else every level the agent offers.</summary>
        public static List<Choice> LevelsFor(object catalog, string model, string kind)
        {
            var all = FromCatalog(catalog, "thoughtLevels");
            if (model != null && J.Get(catalog, "modelThoughtLevels", model) is System.Collections.IList own)
                all = own.OfType<string>().Select(v => all.FirstOrDefault(c => c.Value == v) ?? new Choice(v, v)).ToList();
            else if (kind == "antigravity") return null;
            return all.Select(c => c.Value == "xhigh" ? new Choice(c.Value, "XHigh") : c).ToList();
        }
    }
}
