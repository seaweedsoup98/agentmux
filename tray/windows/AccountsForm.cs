using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    internal sealed class SavedAccount
    {
        public string Id { get; }
        public string Email { get; }
        public bool Selected { get; }
        public string Status { get; }

        public SavedAccount(string id, string email, bool selected, string status = null)
        {
            Id = id ?? "";
            Email = email ?? "";
            Selected = selected;
            Status = status ?? "";
        }

        public string DisplayName => !string.IsNullOrEmpty(Email) ? Email : Id;

        public string Tag(string kind)
        {
            if (string.Equals(Id, "default", StringComparison.OrdinalIgnoreCase)) return "Codex app (default)";
            if (string.Equals(Id, "windows", StringComparison.OrdinalIgnoreCase)) return "Windows";
            if (kind == "antigravity" && string.Equals(Id, "file", StringComparison.OrdinalIgnoreCase)) return "File login";
            if (kind == "claude") return "Slot " + Id;
            return Id;
        }

        public override string ToString() => DisplayName;
    }

    internal sealed class AccountsForm : Form
    {
        private static readonly Color Ink = Color.FromArgb(24, 35, 53);
        private static readonly Color Muted = Color.FromArgb(84, 101, 121);
        private static readonly Color Blue = Color.FromArgb(25, 85, 178);
        private static readonly Color SoftBlue = Color.FromArgb(232, 240, 252);
        private static readonly Color Green = Color.FromArgb(0, 132, 100);
        private static readonly Color Amber = Color.FromArgb(159, 85, 6);
        private static readonly Color ListBg = Color.FromArgb(242, 245, 249);
        private static readonly Color ListSelectedBg = Color.FromArgb(215, 229, 252);
        private static readonly Regex LinkPattern = new Regex(@"https?://\S+", RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private const string SmokeCodexJson = "[{\"id\":\"default\",\"email\":\"app@example.invalid\",\"selected\":false,\"status\":\"ready\"},{\"id\":\"chatgpt-1\",\"email\":\"one@example.invalid\",\"selected\":true,\"status\":\"ready\"},{\"id\":\"chatgpt-2\",\"email\":\"two@example.invalid\",\"selected\":false,\"status\":\"ready\"}]";
        private readonly TrayContext _tray;
        private readonly string _kind;
        private readonly bool _smoke;
        private readonly Font _titleFont, _boldFont, _tagFont;
        private readonly Label _heading = new Label();
        private readonly Label _current = new Label();
        private readonly Label _note = new Label();
        private readonly ListBox _list = new ListBox { BorderStyle = BorderStyle.None, IntegralHeight = false };
        private readonly Label _status = new Label();
        private readonly Button _details = new Button();
        private readonly Button _switch = new Button();
        private readonly Button _add = new Button();
        private readonly Button _remove = new Button();
        private readonly Button _reload = new Button();
        private readonly Button _close = new Button();

        private bool _busy;
        private string _error;

        public bool Changed { get; private set; }

        public AccountsForm(TrayContext tray, string kind, bool smoke = false)
        {
            _tray = tray;
            _kind = NormalizeKind(kind);
            _smoke = smoke;

            var label = TrayModel.KindLabel(_kind);
            Text = label + " accounts — AgentMux";
            Icon = TrayIcons.App;
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = false;
            MaximizeBox = false;
            Font = new Font("Segoe UI", 10f);
            _titleFont = new Font("Segoe UI", 15f, FontStyle.Bold);
            _boldFont = new Font(Font, FontStyle.Bold);
            _tagFont = new Font("Segoe UI", 8.5f);
            BackColor = Color.White;
            ForeColor = Ink;
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = new Size(P(520), P(414));
            KeyPreview = true;
            KeyDown += (s, e) => { if (e.KeyCode == Keys.Escape) Close(); };

            SuspendLayout();

            void Place(Control control, int x, int y, int w, int h)
            {
                control.SetBounds(P(x), P(y), P(w), P(h));
                if (control is Label lbl)
                {
                    lbl.AutoEllipsis = true;
                    lbl.UseMnemonic = false;
                    lbl.TextAlign = ContentAlignment.MiddleLeft;
                }
                else if (control is Button btn)
                {
                    btn.FlatStyle = FlatStyle.Flat;
                    btn.FlatAppearance.BorderSize = 0;
                    btn.BackColor = SoftBlue;
                    btn.ForeColor = Blue;
                    btn.Cursor = Cursors.Hand;
                    btn.UseMnemonic = false;
                }
                Controls.Add(control);
            }

            _heading.Font = _titleFont;
            _heading.Text = label + " accounts";
            Place(_heading, 20, 15, 480, 36);

            _current.Font = _boldFont;
            _current.Text = "Loading saved logins…";
            Place(_current, 20, 54, 480, 24);

            _note.ForeColor = Muted;
            _note.Text = ProviderNote(_kind);
            Place(_note, 20, 80, 480, 38);
            _note.TextAlign = ContentAlignment.TopLeft;

            _list.BackColor = ListBg;
            _list.DrawMode = DrawMode.OwnerDrawFixed;
            _list.ItemHeight = P(43);
            _list.AccessibleName = "Saved logins";
            _list.DrawItem += DrawAccountItem;
            Place(_list, 20, 124, 480, 172);

            Place(_status, 20, 304, 388, 42);
            _details.Text = "Details";
            Place(_details, 415, 310, 85, 30);

            _switch.Text = "Switch";
            _switch.BackColor = Blue;
            _switch.ForeColor = Color.White;
            Place(_switch, 20, 358, 90, 36);

            _add.Text = "Add account";
            Place(_add, 118, 358, 116, 36);

            _remove.Text = "Remove";
            Place(_remove, 242, 358, 90, 36);

            _reload.Text = "Reload";
            Place(_reload, 340, 358, 74, 36);

            _close.Text = "Close";
            _close.DialogResult = DialogResult.Cancel;
            Place(_close, 422, 358, 78, 36);
            CancelButton = _close;

            _list.SelectedIndexChanged += (s, e) => Sync();
            _switch.Click += async (s, e) => await SwitchSelectedAsync();
            _add.Click += async (s, e) => await EnrollAsync();
            _remove.Click += async (s, e) => await RemoveSelectedAsync();
            _reload.Click += async (s, e) => await LoadAsync(userTriggered: true);
            _close.Click += (s, e) => Close();
            _details.Click += (s, e) =>
            {
                if (!string.IsNullOrEmpty(_error))
                    DialogHost.ShowOwnedMessage(this, "AgentMux", label + " accounts", _error, MessageBoxIcon.Warning);
            };
            if (_smoke)
            {
                TopMost = false;
                ApplyAccounts(ParseSavedAccounts(SmokeCodexJson));
                SetStatus("", Muted);
            }
            else
            {
                Shown += async (s, e) => await LoadAsync(userTriggered: false);
                Sync();
            }

            ResumeLayout(true);
        }

        // Smoke coverage is read-only. Must never invoke accounts CLI commands.
        public void CheckSmoke(System.Text.StringBuilder report)
        {
            if (!_smoke || Changed || _list.Items.Count != 3)
                throw new InvalidOperationException("Unexpected accounts smoke state");

            _list.SelectedIndex = 0;
            if (!_switch.Enabled || _remove.Enabled)
                throw new InvalidOperationException("Default account protection failed");

            _list.SelectedIndex = 1;
            if (_switch.Enabled || _remove.Enabled)
                throw new InvalidOperationException("Active account protection failed");

            _list.SelectedIndex = 2;
            if (!_switch.Enabled || !_remove.Enabled)
                throw new InvalidOperationException("Inactive account actions failed");

            var agyFileActive = ParseSavedAccounts("[{\"id\":\"windows\",\"email\":\"win@example.invalid\",\"selected\":false},{\"id\":\"file\",\"email\":\"alt@example.invalid\",\"selected\":true}]");
            if (!CanSwitch(agyFileActive[0]) || CanRemove("antigravity", agyFileActive[0]) || CanSwitch(agyFileActive[1]) || CanRemove("antigravity", agyFileActive[1]))
                throw new InvalidOperationException("AGY Windows/active protection failed");

            var agyWinActive = ParseSavedAccounts("[{\"id\":\"windows\",\"email\":\"win@example.invalid\",\"selected\":true},{\"id\":\"file\",\"email\":\"alt@example.invalid\",\"selected\":false}]");
            if (CanRemove("antigravity", agyWinActive[0]) || !CanSwitch(agyWinActive[1]) || !CanRemove("antigravity", agyWinActive[1]))
                throw new InvalidOperationException("AGY file removal check failed");

            _list.SelectedIndex = 1;
            report.AppendLine("accounts codex rows=" + _list.Items.Count + " ok");
        }

        private int P(int n) => (int)Math.Round(n * DeviceDpi / 96.0);

        private SavedAccount SelectedAccount => _list.SelectedItem as SavedAccount;

        internal static string NormalizeKind(string kind)
        {
            var value = (kind ?? "").Trim().ToLowerInvariant();
            switch (value)
            {
                case "agy":
                case "gemini":
                case "antigravity":
                    return "antigravity";
                case "claude":
                case "claude-code":
                case "claudecode":
                    return "claude";
                case "codex":
                case "openai":
                case "":
                    return "codex";
                default:
                    return value;
            }
        }

        internal static List<SavedAccount> ParseSavedAccounts(string stdout)
        {
            var raw = (stdout ?? "").Trim();
            if (!raw.StartsWith("[", StringComparison.Ordinal))
                throw new InvalidOperationException("Could not read saved logins.");

            var wrapped = J.Parse("{\"items\":" + raw + "}");
            if (wrapped == null)
                throw new InvalidOperationException("Could not parse saved logins.");

            var rows = new List<SavedAccount>();
            foreach (var item in J.List(wrapped, "items"))
            {
                var id = J.Str(item, "id");
                if (string.IsNullOrEmpty(id)) continue;
                rows.Add(new SavedAccount(
                    id,
                    J.Str(item, "email"),
                    J.Bool(item, "selected"),
                    J.Str(item, "status")));
            }
            return rows;
        }

        internal static bool IsProtected(string kind, SavedAccount account)
        {
            if (account == null || account.Selected) return true;
            return string.Equals(account.Id, "default", StringComparison.OrdinalIgnoreCase)
                || string.Equals(account.Id, "windows", StringComparison.OrdinalIgnoreCase);
        }

        internal static bool CanSwitch(SavedAccount account) => account != null && !account.Selected;

        internal static bool CanRemove(string kind, SavedAccount account) =>
            account != null && !IsProtected(kind, account) && !string.IsNullOrEmpty(account.Email);

        internal static string ConfirmMessage(string kind, string action, SavedAccount account)
        {
            var target = account != null ? account.DisplayName : "this account";
            switch (NormalizeKind(kind))
            {
                case "claude":
                    if (action == "switch")
                        return "Switch Claude Code to " + target + "?" + Environment.NewLine + Environment.NewLine +
                               "Restores this login from Claude's cswap backup for future sessions.";
                    if (action == "add")
                        return "Add a Claude Code account?" + Environment.NewLine + Environment.NewLine +
                               "Saves your current login to cswap backup if needed, then opens your browser automatically to sign in.";
                    return "Remove " + target + "?" + Environment.NewLine + Environment.NewLine +
                           "Deletes this slot from Claude's cswap backup. Your active login stays signed in.";

                case "antigravity":
                    if (action == "switch")
                        return "Switch Antigravity to " + target + "?" + Environment.NewLine + Environment.NewLine +
                               "Changes which saved login (Windows or AGY file login) AgentMux uses.";
                    if (action == "add")
                        return "Add a second Antigravity account?" + Environment.NewLine + Environment.NewLine +
                               "Opens your browser automatically and saves the login in AGY's token file. Your Windows login stays protected.";
                    return "Remove " + target + "?" + Environment.NewLine + Environment.NewLine +
                           "Runs AGY logout to clear the saved file login. Your Windows login is unaffected.";

                default:
                    if (action == "switch")
                        return "Switch Codex to " + target + "?" + Environment.NewLine + Environment.NewLine +
                               "Changes AgentMux's local Codex selection only. Your Codex app login is untouched.";
                    if (action == "add")
                        return "Add a Codex account?" + Environment.NewLine + Environment.NewLine +
                               "Opens your browser automatically and stores credentials locally in AgentMux only. Your Codex app login is untouched.";
                    return "Remove " + target + "?" + Environment.NewLine + Environment.NewLine +
                           "Deletes this local AgentMux credential only. Your Codex app login and ChatGPT account are unaffected.";
            }
        }

        internal static string FormatError(CliResult result, bool redactLinks)
        {
            if (result == null) return "Command failed.";
            if (result.TimedOut)
                return redactLinks ? "Sign-in did not finish within 7 minutes." : "AgentMux did not answer in time.";

            if (!redactLinks)
            {
                var jsonMessage = J.Str(result.Json, "error", "message");
                if (!string.IsNullOrEmpty(jsonMessage)) return jsonMessage;
            }

            var err = (result.Stderr ?? "").Trim();
            if (err.Length > 0)
            {
                if (redactLinks) err = LinkPattern.Replace(err, "[link hidden]");
                return J.Clip(err, 400);
            }

            return "AgentMux exited with code " + result.ExitCode + ".";
        }

        internal void ApplyAccounts(IList<SavedAccount> accounts, string selectId = null)
        {
            var items = accounts ?? Array.Empty<SavedAccount>();
            _list.BeginUpdate();
            try
            {
                _list.Items.Clear();
                foreach (var account in items) _list.Items.Add(account);

                var index = -1;
                if (!string.IsNullOrEmpty(selectId))
                    index = FindIndex(items, a => string.Equals(a.Id, selectId, StringComparison.OrdinalIgnoreCase));
                if (index < 0)
                    index = FindIndex(items, a => a.Selected);
                if (index < 0 && items.Count > 0)
                    index = 0;

                if (index >= 0) _list.SelectedIndex = index;
            }
            finally
            {
                _list.EndUpdate();
            }

            var active = items.FirstOrDefault(a => a.Selected);
            _current.Text = active != null
                ? "Current login: " + active.DisplayName
                : items.Count > 0 ? "Current login: Not saved yet" : "No saved logins yet";
            Sync();
        }

        private static string ProviderNote(string kind)
        {
            switch (kind)
            {
                case "claude":
                    return "Saved logins use Claude's cswap backup. Active logins stay protected.";
                case "antigravity":
                    return "Your Windows login stays protected. A second Google account uses AGY's file login.";
                default:
                    return "Extra logins are stored locally in AgentMux only. Your Codex app login stays untouched.";
            }
        }

        private static int FindIndex(IList<SavedAccount> items, Func<SavedAccount, bool> predicate)
        {
            for (var i = 0; i < items.Count; i++)
            {
                if (predicate(items[i])) return i;
            }
            return -1;
        }

        private void DrawAccountItem(object sender, DrawItemEventArgs e)
        {
            if (e.Index < 0 || e.Index >= _list.Items.Count) return;
            var account = (SavedAccount)_list.Items[e.Index];
            var selected = (e.State & DrawItemState.Selected) != 0;

            using (var bg = new SolidBrush(selected ? ListSelectedBg : _list.BackColor))
                e.Graphics.FillRectangle(bg, e.Bounds);

            var padX = P(12);
            var badgeWidth = P(130);
            var leftWidth = Math.Max(P(80), e.Bounds.Width - padX * 2 - badgeWidth);
            var primaryRect = new Rectangle(e.Bounds.X + padX, e.Bounds.Y + P(4), leftWidth, P(20));
            var tagRect = new Rectangle(e.Bounds.X + padX, e.Bounds.Y + P(23), leftWidth, P(16));
            var badgeRect = new Rectangle(e.Bounds.Right - padX - badgeWidth, e.Bounds.Y, badgeWidth, e.Bounds.Height);

            TextRenderer.DrawText(
                e.Graphics,
                account.DisplayName,
                account.Selected ? _boldFont : Font,
                primaryRect,
                selected ? Blue : Ink,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);

            TextRenderer.DrawText(
                e.Graphics,
                account.Tag(_kind),
                _tagFont,
                tagRect,
                Muted,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);

            string badge = null;
            var badgeColor = Muted;
            if (account.Selected)
            {
                badge = "Current";
                badgeColor = Green;
            }
            else if (!string.IsNullOrEmpty(account.Status) && !string.Equals(account.Status, "ready", StringComparison.OrdinalIgnoreCase))
            {
                badge = account.Status;
                badgeColor = Amber;
            }
            else if (IsProtected(_kind, account))
            {
                badge = "Protected";
                badgeColor = Muted;
            }

            if (badge != null)
            {
                TextRenderer.DrawText(
                    e.Graphics,
                    badge,
                    account.Selected ? _boldFont : _tagFont,
                    badgeRect,
                    badgeColor,
                    TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
            }
        }

        private void Sync()
        {
            var hasCli = _smoke || _tray?.Cli != null;
            var selected = SelectedAccount;
            var ready = !_busy && hasCli;

            _list.Enabled = !_busy;
            _switch.Enabled = ready && CanSwitch(selected);
            _add.Enabled = ready;
            _remove.Enabled = ready && CanRemove(_kind, selected);
            _reload.Enabled = ready;
            _details.Visible = _error != null;

            _switch.BackColor = _switch.Enabled ? Blue : SoftBlue;
            _switch.ForeColor = _switch.Enabled ? Color.White : Blue;
        }

        private bool StopRequested() => _tray?.IsExiting == true || IsDisposed;

        private void SetStatus(string text, Color color, string error = null)
        {
            _error = error;
            _status.ForeColor = color;
            _status.Text = J.Clip(text ?? "", 120);
        }

        private async Task LoadAsync(bool userTriggered)
        {
            if (_smoke || _busy || StopRequested()) return;
            if (_tray?.Cli == null)
            {
                _current.Text = "Unavailable";
                SetStatus("AgentMux CLI is unavailable.", Color.Firebrick);
                ApplyAccounts(Array.Empty<SavedAccount>());
                return;
            }

            await RunOperationAsync(
                "Loading saved logins…",
                async () =>
                {
                    var selectedId = SelectedAccount?.Id;
                    await LoadCoreAsync(selectedId);
                    if (StopRequested()) return;
                    SetStatus(userTriggered ? "Account list updated." : "", userTriggered ? Green : Muted);
                });
        }

        private async Task LoadCoreAsync(string selectId)
        {
            var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(60), "accounts", "saved", _kind, "--json");
            if (StopRequested()) return;
            if (result.TimedOut || result.ExitCode != 0)
                throw new InvalidOperationException(FormatError(result, redactLinks: false));
            ApplyAccounts(ParseSavedAccounts(result.Stdout), selectId);
        }

        private async Task SwitchSelectedAsync()
        {
            var account = SelectedAccount;
            if (_smoke || _busy || StopRequested() || _tray?.Cli == null || !CanSwitch(account)) return;
            if (!DialogHost.ShowOwnedConfirm(this, "Switch account", ConfirmMessage(_kind, "switch", account), "Switch", MessageBoxIcon.Question))
                return;
            if (_busy || StopRequested()) return;

            await RunOperationAsync(
                "Switching login…",
                async () =>
                {
                    var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(90), "accounts", "switch", _kind, account.Id, "--json");
                    if (StopRequested()) return;
                    if (result.TimedOut || result.ExitCode != 0)
                        throw new InvalidOperationException(FormatError(result, redactLinks: false));

                    var switched = result.Json == null || J.Bool(result.Json, "changed");
                    if (switched) Changed = true;
                    await LoadCoreAsync(account.Id);
                    if (StopRequested()) return;
                    SetStatus(switched ? "Switched login." : "Already selected.", Green);
                });
        }

        private async Task EnrollAsync()
        {
            if (_smoke || _busy || StopRequested() || _tray?.Cli == null) return;
            if (!DialogHost.ShowOwnedConfirm(this, "Add account", ConfirmMessage(_kind, "add", null), "Continue", MessageBoxIcon.Question))
                return;
            if (_busy || StopRequested()) return;

            await RunOperationAsync(
                "Waiting for browser sign-in (up to 7 minutes)…",
                async () =>
                {
                    var result = await _tray.Cli.RunAsync(TimeSpan.FromMinutes(7), "accounts", "enroll", _kind);
                    if (StopRequested()) return;
                    if (result.TimedOut || result.ExitCode != 0)
                        throw new InvalidOperationException(FormatError(result, redactLinks: true));

                    Changed = true;
                    await LoadCoreAsync(SelectedAccount?.Id);
                    if (StopRequested()) return;
                    SetStatus("Account added.", Green);
                });
        }

        private async Task RemoveSelectedAsync()
        {
            var account = SelectedAccount;
            if (_smoke || _busy || StopRequested() || _tray?.Cli == null || !CanRemove(_kind, account)) return;
            if (!DialogHost.ShowOwnedConfirm(this, "Remove account", ConfirmMessage(_kind, "remove", account), "Remove", MessageBoxIcon.Warning))
                return;
            if (_busy || StopRequested()) return;

            await RunOperationAsync(
                "Removing saved login…",
                async () =>
                {
                    var result = await _tray.Cli.RunAsync(TimeSpan.FromSeconds(60), "accounts", "remove", _kind, account.Id, account.Email, "--json");
                    if (StopRequested()) return;
                    if (result.TimedOut || result.ExitCode != 0)
                        throw new InvalidOperationException(FormatError(result, redactLinks: false));

                    Changed = true;
                    await LoadCoreAsync(null);
                    if (StopRequested()) return;
                    SetStatus("Removed saved login.", Green);
                });
        }

        private async Task RunOperationAsync(string busyText, Func<Task> operation)
        {
            _busy = true;
            SetStatus(busyText, Color.DimGray);
            Sync();
            try
            {
                await operation();
            }
            catch (Exception error)
            {
                if (StopRequested()) return;
                SetStatus(error.Message.Split('\n')[0], Color.Firebrick, error.Message);
            }
            finally
            {
                _busy = false;
                if (!IsDisposed) Sync();
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _titleFont?.Dispose();
                _boldFont?.Dispose();
                _tagFont?.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
