using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text.RegularExpressions;

namespace AgentMux.Tray
{
    /// <summary>One row of `accounts saved`: a login AgentMux's workers of a kind can use.</summary>
    internal sealed class SavedLogin
    {
        private static readonly Regex LinkPattern = new Regex(@"https?://\S+", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        /// <summary>A sign-in that lapses within this long is shown with a warning.</summary>
        private static readonly TimeSpan ExpiryWarning = TimeSpan.FromDays(7);

        private readonly Dictionary<string, object> _row;
        public readonly string Id, Email;
        public bool Selected;
        public readonly bool SignedOut;
        /// <summary>Only its name is known, from the last time: the login itself was not read yet.</summary>
        public readonly bool Kept;
        public readonly List<PlanWindow> Windows;
        /// <summary>What is left of every plan window, as last seen for this login.</summary>
        public readonly string Usage;
        /// <summary>"seen 3h ago", for a reading that is not a current one.</summary>
        public readonly string Seen;
        /// <summary>When the sign-in itself lapses (Claude), in UTC.</summary>
        public readonly DateTime? LoginExpiresAt;

        public SavedLogin(Dictionary<string, object> row)
        {
            _row = row;
            Id = J.Str(row, "id") ?? "";
            Email = J.Str(row, "email") ?? "";
            Selected = J.Bool(row, "selected");
            SignedOut = J.Str(row, "status") == "sign-in required";
            Kept = J.Bool(row, "kept");
            LoginExpiresAt = TrayModel.ParseUtc(J.Str(row, "loginExpiresAt"));
            var seen = J.Str(row, "usage", "observedAt");
            if (DateTime.UtcNow - TrayModel.ParseUtc(seen) > TimeSpan.FromMinutes(15)) Seen = "seen " + J.Ago(seen);
            Windows = PlanWindow.Read(J.Obj(row, "usage"));
            Usage = Windows.Count == 0 ? "Usage unknown" :
                string.Join(" · ", Windows.Select(w => w.Name + (w.Left.HasValue ? " " + w.Percent + " left" : " reset") +
                    (w.Reset is string at ? " (resets " + at + ")" : ""))) + (Seen == null ? "" : " · " + Seen);
        }

        /// <summary>The same login under the name it had: a signed-out one does not say its own.</summary>
        public SavedLogin WithEmail(string email) => new SavedLogin(new Dictionary<string, object>(_row) { ["email"] = email });

        /// <summary>The same login with another reading of its usage.</summary>
        public SavedLogin WithUsage(object usage) => new SavedLogin(new Dictionary<string, object>(_row) { ["usage"] = usage, ["selected"] = Selected });

        public string DisplayName => Email != "" ? Email : Id;
        public string Name(string kind) => Email != "" || !IsOwn ? DisplayName : Tag(kind, Id);
        /// <summary>The agent's own login (the Codex app, Claude Code or AGY's Windows login). AgentMux never signs it out.</summary>
        public bool IsOwn => Id == "default" || Id == "windows";
        /// <summary>The file login of AgentMux 0.8.0, in AGY's own user folder: it can only be removed.</summary>
        private bool IsLegacy(string kind) => kind == "antigravity" && Id == "file";
        public bool CanRemove => !Selected && !IsOwn;

        public static string Tag(string kind, string id) =>
            id == "windows" ? "Windows login" : kind == "antigravity" && id == "file" ? "File login" :
            id != "default" ? "Added in AgentMux" : kind == "claude" ? "Claude Code login" : "Codex app login";

        /// <summary>AgentMux signs in only its own logins again, never the app's own.</summary>
        public bool CanSignInAgain(string kind, DateTime utcNow) =>
            !IsOwn && !IsLegacy(kind) && (SignedOut || ExpiryText(utcNow) != null);

        /// <summary>"Sign-in expires in 3 days", or null while it is far off or unknown.</summary>
        public string ExpiryText(DateTime utcNow)
        {
            if (!LoginExpiresAt.HasValue || SignedOut) return null;
            var left = LoginExpiresAt.Value - utcNow;
            if (left > ExpiryWarning) return null;
            if (left <= TimeSpan.Zero) return "Sign-in expired";
            var days = (int)Math.Ceiling(left.TotalDays);
            return days <= 1 ? "Sign-in expires today" : "Sign-in expires in " + days + " days";
        }

        public static List<SavedLogin> Parse(string stdout)
        {
            var raw = (stdout ?? "").Trim();
            var wrapped = raw.StartsWith("[", StringComparison.Ordinal) ? J.Parse("{\"items\":" + raw + "}") : null;
            if (wrapped == null) throw new InvalidOperationException("Could not read the saved logins.");
            return J.List(wrapped, "items").Select(row => new SavedLogin(row)).Where(login => login.Id != "").ToList();
        }

        public string RemoveMessage(string kind) => "Remove " + DisplayName + "?" + Environment.NewLine + Environment.NewLine +
            (kind == "claude" ? "Signs out and deletes this AgentMux login. Conversations and your Claude Code login stay." :
             IsLegacy(kind) ? "Runs AGY logout to clear this file login. Your Windows login is unaffected." :
             kind == "antigravity" ? "Signs out and deletes this AgentMux login. Conversations and your AGY Windows login stay." :
             "Signs out and deletes this AgentMux login. Conversations and your Codex app login stay.");

        /// <summary>Why an accounts command failed. A sign-in prints its link, which is not shown.</summary>
        public static string FormatError(CliResult result, bool signIn)
        {
            if (result.TimedOut) return signIn ? "Sign-in did not finish within 7 minutes." : "AgentMux did not answer in time.";
            var message = J.Str(result.Json, "error", "message");
            if (!signIn && !string.IsNullOrEmpty(message)) return message;
            var err = (result.Stderr ?? "").Trim();
            if (err.Length == 0) return "AgentMux exited with code " + result.ExitCode + ".";
            return J.Clip(signIn ? LinkPattern.Replace(err, "[link hidden]") : err, 400);
        }
    }

    /// <summary>One limit of a plan: what is left of it and when it starts again.</summary>
    internal sealed class PlanWindow
    {
        public string Pool, PoolId, Label, ResetsAt;
        public double? Left;
        /// <summary>Other logins have this limit, and this one did not report it.</summary>
        public bool Missing;

        /// <summary>A pool that the agent's defaults for new jobs do not use. `pools` is null when that is not known.</summary>
        public bool Spare(ICollection<string> pools) => pools != null && PoolId != null && !pools.Contains(PoolId);

        /// <summary>How much is left, in the color of how little; a spare pool or an old reading stays gray.</summary>
        public Color Color(bool muted = false) => muted || !Left.HasValue ? Ui.Muted : Ui.Level(Left.Value);

        public string Name => Pool == null ? Label : Pool + " " + Label;
        /// <summary>"Gemini, 5 hours".</summary>
        public string LongName => (Pool == null ? "" : Pool + ", ") + (Label == "5h" ? "5 hours" : Pool == null ? Label : char.ToLowerInvariant(Label[0]) + Label.Substring(1));
        public string Percent => Left.HasValue ? Left.Value.ToString("0") + "%" : "—";
        /// <summary>When it starts again, to the minute; null when that is not known or past.</summary>
        public string Reset => TrayModel.FormatReset(ResetsAt);
        public bool Same(PlanWindow other) => Pool == other.Pool && Label == other.Label;

        /// <summary>Every limit that one of the logins has, in one order: each login shows the same ones.</summary>
        public static List<PlanWindow> Columns(IEnumerable<SavedLogin> logins)
        {
            var all = new List<PlanWindow>();
            foreach (var w in logins.SelectMany(l => l.Windows)) if (!all.Any(w.Same)) all.Add(w);
            var pools = all.Select(w => w.Pool).Distinct().ToList();
            return all.OrderBy(w => pools.IndexOf(w.Pool)).ThenBy(w => w.Label == "5h" ? 0 : 1).ToList();
        }

        /// <summary>The limits that say something: a share, or that their period ended since. Each pool's short one
        /// first. Claude's stream can report only when a window resets: `resets` keeps those too.</summary>
        public static List<PlanWindow> Read(object usage, bool resets = false)
        {
            var windows = J.List(usage, "windows");
            var pools = windows.Select(w => J.Str(w, "poolLabel")).Distinct().ToList();
            return windows.Where(w => J.Num(w, "usedPercent").HasValue || J.Str(w, "status") == "reset" ||
                    (resets && TrayModel.FormatReset(J.Str(w, "resetsAt")) != null))
                .OrderBy(w => pools.IndexOf(J.Str(w, "poolLabel"))).ThenBy(w => J.Str(w, "label") == "5h" ? 0 : 1)
                .Select(w => new PlanWindow
                {
                    Pool = J.Str(w, "poolLabel"), PoolId = J.Str(w, "pool"), Label = J.Str(w, "label") ?? "Usage", ResetsAt = J.Str(w, "resetsAt"),
                    Left = J.Num(w, "usedPercent") is double used ? Math.Max(0, Math.Min(100, 100 - used)) : (double?)null,
                }).ToList();
        }
    }
}
