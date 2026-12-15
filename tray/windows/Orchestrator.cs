using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>AGY's Orchestrator: one model id per planner family, plus a separately chosen executor.</summary>
    internal static class Orchestrator
    {
        public const string Id = "gemini-pro-orchestrator";
        // Families match any version, so a newer Gemini or Claude model needs no change here.
        // Same patterns as src/orchestrator.ts, which validates the saved choice.
        private const string Neon = @"^gemini-\d[\d.-]*-neon$", Carbon = @"^gemini-\d[\d.-]*-carbon$",
            Hydrogen = @"^gemini-\d[\d.-]*-hydrogen$", Opus = @"^claude-opus-\d[\d.-]*$", Sonnet = @"^claude-sonnet-\d[\d.-]*$";

        public static bool Is(string model) => model != null && model.StartsWith(Id, StringComparison.Ordinal);

        public static string IdFor(string planner) =>
            planner == null ? null : Regex.IsMatch(planner, Neon) ? Id + "-neon" :
            Regex.IsMatch(planner, Carbon) ? Id : Regex.IsMatch(planner, Opus) ? Id + "-argon" : null;

        /// <summary>Planner models whose orchestrator id the live catalog offers.</summary>
        public static List<Choice> Planners(object catalog)
        {
            var ids = Choice.FromCatalog(catalog, "models").Select(m => m.Value).ToList();
            return Family(catalog, Neon, Carbon, Opus).Where(m => ids.Contains(IdFor(m.Value))).ToList();
        }

        public static List<Choice> Executors(object catalog) => Family(catalog, Hydrogen, Neon, Sonnet);

        private static List<Choice> Family(object catalog, params string[] families)
        {
            var models = Choice.FromCatalog(catalog, "models");
            return families.SelectMany(f => models.Where(m => Regex.IsMatch(m.Value, f))).ToList();
        }

        /// <summary>The saved spelling: "Gemini 4 Carbon (Low)"; null without a level, which cannot be saved.</summary>
        public static string Format(Choice model, string level) => string.IsNullOrEmpty(level) ? null :
            model.Name + " (" + (level == "xhigh" ? "XHigh" : char.ToUpperInvariant(level[0]) + level.Substring(1)) + ")";
    }

    /// <summary>One role of the Orchestrator: a model and its effort.</summary>
    internal sealed class OrchestratorRow
    {
        public readonly Label Label = new Label();
        public readonly ComboBox Model = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        public readonly ComboBox Level = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        public event Action Changed;
        private object _catalog;

        public OrchestratorRow(string role)
        {
            Label.Text = role;
            Model.AccessibleName = role + " model";
            Level.AccessibleName = role + " effort";
            Model.SelectedIndexChanged += (s, e) => { FillLevels(null); Changed?.Invoke(); };
        }

        public Choice SelectedModel => Model.SelectedItem as Choice;

        /// <summary>The saved form of this role; null while it cannot be saved.</summary>
        public string Value => SelectedModel == null ? null : Orchestrator.Format(SelectedModel, (Level.SelectedItem as Choice)?.Value);

        public void Load(object catalog, List<Choice> models, string saved, Func<Choice, bool> fallback)
        {
            _catalog = catalog;
            Model.Items.Clear();
            Level.Items.Clear();
            Model.Items.AddRange(models.ToArray());
            if (models.Count == 0) return;
            int index = saved == null ? -1 : models.FindIndex(m => saved == m.Name || saved.StartsWith(m.Name + " (", StringComparison.Ordinal));
            if (index < 0) index = models.FindIndex(m => fallback(m));
            Model.SelectedIndex = Math.Max(0, index);
            FillLevels(saved);
        }

        private void FillLevels(string saved)
        {
            Level.Items.Clear();
            var model = SelectedModel;
            var levels = model == null ? null : Choice.LevelsFor(_catalog, model.Value, "antigravity");
            if (levels == null || levels.Count == 0)
                Level.Items.Add(new Choice(null, levels != null ? AgentsForm.NotSupported : AgentsForm.UnknownLevels));
            else Level.Items.AddRange(levels.ToArray());
            int index = levels == null ? -1 : levels.FindIndex(l => Orchestrator.Format(model, l.Value) == saved);
            if (index < 0 && levels != null) index = levels.FindIndex(l => l.Value == "high");
            Level.SelectedIndex = Math.Max(0, index);
        }

        public void Sync(bool visible, bool ready)
        {
            Label.Visible = Model.Visible = Level.Visible = visible;
            Model.Enabled = ready && Model.Items.Count > 0;
            Level.Enabled = ready && (Level.SelectedItem as Choice)?.Value != null;
        }

        // Read-only smoke coverage: every model offers exactly its own levels and starts at High.
        public void Check(string saved)
        {
            var models = Model.Items.Cast<Choice>().ToList();
            if (models.Any(m => (Choice.LevelsFor(_catalog, m.Value, "antigravity") ?? new List<Choice>())
                .Any(l => Orchestrator.Format(m, l.Value) == saved)) && Value != saved)
                throw new InvalidOperationException("Saved " + Label.Text + " not restored");
            for (int i = 0; i < models.Count; i++)
            {
                Model.SelectedIndex = i;
                FillLevels(null);
                var own = (J.Get(_catalog, "modelThoughtLevels", models[i].Value) as System.Collections.IList)?.OfType<string>().ToList();
                var shown = Level.Items.Cast<Choice>().Where(l => l.Value != null).Select(l => l.Value).ToList();
                if (!shown.SequenceEqual(own ?? new List<string>())) throw new InvalidOperationException("Wrong " + Label.Text + " effort options");
                if ((Value == null) != (shown.Count == 0)) throw new InvalidOperationException("Wrong " + Label.Text + " value");
                if (shown.Contains("high") && Value != models[i].Name + " (High)") throw new InvalidOperationException("Wrong " + Label.Text + " default");
            }
        }
    }
}
