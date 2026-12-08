using System;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Coordinates single-instance dialogs, owned copyable error/detail dialogs, and confirmations.</summary>
    internal sealed class DialogHost
    {
        private Form _activeDialog;

        public string ActiveDialogKind { get; private set; }
        public string ActiveDialogName { get; private set; }
        public bool HasOpenDialog => _activeDialog != null && !_activeDialog.IsDisposed;

        public event EventHandler ActiveDialogChanged;

        public bool OpenDialog(string kind, string displayName, Func<Form> create, Func<Task> onClosed = null)
        {
            if (HasOpenDialog)
            {
                BringToFront(_activeDialog);
                return false;
            }

            var form = create();
            if (form.Icon == null) form.Icon = TrayIcons.App;

            _activeDialog = form;
            ActiveDialogKind = kind;
            ActiveDialogName = displayName;
            ActiveDialogChanged?.Invoke(this, EventArgs.Empty);

            form.FormClosed += async (s, e) =>
            {
                if (ReferenceEquals(_activeDialog, form))
                {
                    _activeDialog = null;
                    ActiveDialogKind = null;
                    ActiveDialogName = null;
                    ActiveDialogChanged?.Invoke(this, EventArgs.Empty);
                }
                if (onClosed != null) await onClosed();
            };

            form.Show();
            BringToFront(form);
            return true;
        }

        public void ShowDetails(string title, string heading, string fullText, MessageBoxIcon iconKind = MessageBoxIcon.Warning)
        {
            if (_activeDialog is TextMessageDialog existing && !existing.IsDisposed)
            {
                existing.SetContent(title, heading, fullText, iconKind);
                BringToFront(existing);
                return;
            }

            if (HasOpenDialog)
            {
                BringToFront(_activeDialog);
                ShowOwnedMessage(_activeDialog, title, heading, fullText, iconKind);
                return;
            }

            OpenDialog("details", "Details", () => new TextMessageDialog(title, heading, fullText, iconKind)
            {
                StartPosition = FormStartPosition.CenterScreen,
                ShowInTaskbar = true,
            });
        }

        public void ShowMessage(IWin32Window owner, string title, string heading, string fullText, MessageBoxIcon iconKind = MessageBoxIcon.Warning)
        {
            if (owner != null)
            {
                ShowOwnedMessage(owner, title, heading, fullText, iconKind);
                return;
            }

            if (HasOpenDialog)
            {
                BringToFront(_activeDialog);
                ShowOwnedMessage(_activeDialog, title, heading, fullText, iconKind);
                return;
            }

            ShowDetails(title, heading, fullText, iconKind);
        }

        public bool Confirm(
            IWin32Window owner,
            string title,
            string message,
            string confirmButtonText,
            MessageBoxIcon iconKind = MessageBoxIcon.Question)
        {
            if (owner != null) return ShowOwnedConfirm(owner, title, message, confirmButtonText, iconKind);

            if (HasOpenDialog)
            {
                BringToFront(_activeDialog);
                return ShowOwnedConfirm(_activeDialog, title, message, confirmButtonText, iconKind);
            }

            using (var dlg = new ConfirmDialog(title, message, confirmButtonText, iconKind)
            {
                StartPosition = FormStartPosition.CenterScreen,
                ShowInTaskbar = true,
                TopMost = true,
            })
            {
                _activeDialog = dlg;
                ActiveDialogKind = "confirm";
                ActiveDialogName = title;
                ActiveDialogChanged?.Invoke(this, EventArgs.Empty);
                try
                {
                    return dlg.ShowDialog() == DialogResult.OK;
                }
                finally
                {
                    if (ReferenceEquals(_activeDialog, dlg))
                    {
                        _activeDialog = null;
                        ActiveDialogKind = null;
                        ActiveDialogName = null;
                        ActiveDialogChanged?.Invoke(this, EventArgs.Empty);
                    }
                }
            }
        }

        public void CloseActive()
        {
            if (_activeDialog != null && !_activeDialog.IsDisposed) _activeDialog.Close();
        }

        public static void ShowOwnedMessage(
            IWin32Window owner,
            string title,
            string heading,
            string fullText,
            MessageBoxIcon iconKind = MessageBoxIcon.Warning)
        {
            using (var dlg = new TextMessageDialog(title, heading, fullText, iconKind))
            {
                if (owner != null)
                {
                    dlg.StartPosition = FormStartPosition.CenterParent;
                    dlg.ShowDialog(owner);
                }
                else
                {
                    dlg.StartPosition = FormStartPosition.CenterScreen;
                    dlg.ShowInTaskbar = true;
                    dlg.TopMost = true;
                    dlg.ShowDialog();
                }
            }
        }

        public static bool ShowOwnedConfirm(
            IWin32Window owner,
            string title,
            string message,
            string confirmButtonText,
            MessageBoxIcon iconKind = MessageBoxIcon.Question)
        {
            using (var dlg = new ConfirmDialog(title, message, confirmButtonText, iconKind))
            {
                if (owner != null)
                {
                    dlg.StartPosition = FormStartPosition.CenterParent;
                    return dlg.ShowDialog(owner) == DialogResult.OK;
                }

                dlg.StartPosition = FormStartPosition.CenterScreen;
                dlg.ShowInTaskbar = true;
                dlg.TopMost = true;
                return dlg.ShowDialog() == DialogResult.OK;
            }
        }

        public static string NormalizeNewLines(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            return text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", Environment.NewLine);
        }

        public static string FormatCliError(CliResult result)
        {
            if (result == null) return "Unknown error.";
            var message = result.ErrorMessage;
            var candidates = J.List(result.Json, "candidates")
                .Select(c => J.Str(c, "value"))
                .Where(v => !string.IsNullOrEmpty(v))
                .Take(8)
                .ToList();
            if (candidates.Count > 0) message += Environment.NewLine + "Candidates: " + string.Join(", ", candidates);
            return message;
        }

        private static void BringToFront(Form form)
        {
            if (form == null || form.IsDisposed) return;
            if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
            if (form.ShowInTaskbar)
            {
                form.TopMost = true;
                form.Activate();
                form.TopMost = false;
            }
            else
            {
                form.Activate();
            }
        }
    }

    /// <summary>Shared base dialog with app icon, busy indicator/locking, and owned error/confirm helpers.</summary>
    internal abstract class TrayDialog : Form
    {
        private readonly TableLayoutPanel _footer;
        private readonly ProgressBar _busyBar;
        private readonly Label _busyLabel;
        private readonly FlowLayoutPanel _buttonsPanel;

        protected bool IsBusy { get; private set; }

        protected TrayDialog()
        {
            Icon = TrayIcons.App;
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Font;
            Font = SystemFonts.MessageBoxFont;
            ShowInTaskbar = true;

            _busyBar = new ProgressBar
            {
                Style = ProgressBarStyle.Marquee,
                MarqueeAnimationSpeed = 30,
                Size = new Size(96, 15),
                Visible = false,
                Margin = new Padding(2, 6, 8, 3),
            };
            _busyLabel = new Label
            {
                AutoSize = true,
                ForeColor = SystemColors.GrayText,
                Visible = false,
                Margin = new Padding(0, 6, 6, 3),
            };
            var busyPanel = new FlowLayoutPanel
            {
                FlowDirection = FlowDirection.LeftToRight,
                WrapContents = false,
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(0),
            };
            busyPanel.Controls.Add(_busyBar);
            busyPanel.Controls.Add(_busyLabel);

            _buttonsPanel = new FlowLayoutPanel
            {
                FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false,
                AutoSize = true,
                Anchor = AnchorStyles.Right,
                Margin = new Padding(0),
            };

            _footer = new TableLayoutPanel
            {
                Dock = DockStyle.Bottom,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 1,
                Padding = new Padding(10, 4, 10, 10),
            };
            _footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            _footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            _footer.Controls.Add(busyPanel, 0, 0);
            _footer.Controls.Add(_buttonsPanel, 1, 0);
            Controls.Add(_footer);

            Shown += (s, e) =>
            {
                if (ShowInTaskbar && Owner == null)
                {
                    TopMost = true;
                    Activate();
                    TopMost = false;
                }
            };
        }

        protected void SetContent(Control content)
        {
            content.Dock = DockStyle.Fill;
            Controls.Add(content);
            content.BringToFront();
            _footer.SendToBack();
        }

        protected void SetFooterButtons(params Control[] controls)
        {
            _buttonsPanel.Controls.Clear();
            _buttonsPanel.Controls.AddRange(controls);
        }

        protected async Task<bool> RunBusyAsync(string statusText, Func<Task> action)
        {
            if (IsBusy || IsDisposed) return false;
            IsBusy = true;
            UseWaitCursor = true;
            _busyBar.Visible = true;
            _busyLabel.Text = statusText ?? "Working…";
            _busyLabel.Visible = true;
            UpdateControlStates();
            try
            {
                await action();
                return true;
            }
            finally
            {
                if (!IsDisposed)
                {
                    IsBusy = false;
                    UseWaitCursor = false;
                    _busyBar.Visible = false;
                    _busyLabel.Visible = false;
                    UpdateControlStates();
                }
            }
        }

        protected abstract void UpdateControlStates();

        protected void ShowError(string message, string title = "AgentMux", string heading = null)
        {
            DialogHost.ShowOwnedMessage(this, title, heading ?? title, message, MessageBoxIcon.Warning);
        }

        protected bool Confirm(string message, string confirmButtonText, string title = "AgentMux")
        {
            return DialogHost.ShowOwnedConfirm(this, title, message, confirmButtonText, MessageBoxIcon.Question);
        }
    }

    /// <summary>Owned, resizable, copyable message/details dialog (used for warnings and CLI errors).</summary>
    internal sealed class TextMessageDialog : Form
    {
        private readonly PictureBox _iconBox;
        private readonly Label _headingLabel;
        private readonly TextBox _bodyBox;
        private readonly Label _copiedLabel;
        private readonly Button _copyButton;
        private readonly Button _closeButton;
        private Bitmap _iconBitmap;

        public TextMessageDialog(string title, string heading, string fullText, MessageBoxIcon iconKind)
        {
            Icon = TrayIcons.App;
            FormBorderStyle = FormBorderStyle.Sizable;
            MinimizeBox = false;
            MaximizeBox = true;
            AutoScaleMode = AutoScaleMode.Font;
            Font = SystemFonts.MessageBoxFont;
            ClientSize = new Size(540, 280);
            MinimumSize = new Size(400, 220);
            ShowInTaskbar = false;

            _iconBox = new PictureBox
            {
                Size = new Size(32, 32),
                SizeMode = PictureBoxSizeMode.Zoom,
                Margin = new Padding(0, 0, 10, 0),
                Anchor = AnchorStyles.Left | AnchorStyles.Top,
            };
            _headingLabel = new Label
            {
                AutoSize = true,
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleLeft,
                Font = new Font(SystemFonts.MessageBoxFont, FontStyle.Bold),
                Margin = new Padding(0, 4, 0, 4),
            };

            var header = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 1,
                Padding = new Padding(12, 12, 12, 6),
            };
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            header.Controls.Add(_iconBox, 0, 0);
            header.Controls.Add(_headingLabel, 1, 0);

            _bodyBox = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                WordWrap = true,
                ScrollBars = ScrollBars.Vertical,
                BorderStyle = BorderStyle.FixedSingle,
                BackColor = SystemColors.Window,
                ForeColor = SystemColors.WindowText,
            };
            var bodyPanel = new Panel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(12, 4, 12, 8),
            };
            bodyPanel.Controls.Add(_bodyBox);

            _copiedLabel = new Label
            {
                AutoSize = true,
                ForeColor = SystemColors.GrayText,
                Visible = false,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(0, 6, 8, 3),
            };
            _copyButton = new Button { Text = "Copy", AutoSize = true };
            _closeButton = new Button { Text = "Close", AutoSize = true, DialogResult = DialogResult.OK };

            var buttons = new FlowLayoutPanel
            {
                FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false,
                AutoSize = true,
                Anchor = AnchorStyles.Right,
                Margin = new Padding(0),
            };
            buttons.Controls.Add(_closeButton);
            buttons.Controls.Add(_copyButton);

            var footer = new TableLayoutPanel
            {
                Dock = DockStyle.Bottom,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 1,
                Padding = new Padding(12, 4, 12, 10),
            };
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            footer.Controls.Add(_copiedLabel, 0, 0);
            footer.Controls.Add(buttons, 1, 0);

            Controls.Add(bodyPanel);
            Controls.Add(header);
            Controls.Add(footer);
            bodyPanel.BringToFront();
            header.SendToBack();
            footer.SendToBack();

            AcceptButton = _closeButton;
            CancelButton = _closeButton;

            _copyButton.Click += (s, e) => CopyBody();
            _closeButton.Click += (s, e) => Close();
            Shown += (s, e) =>
            {
                _bodyBox.Select(0, 0);
                _closeButton.Focus();
            };

            SetContent(title, heading, fullText, iconKind);
        }

        public void SetContent(string title, string heading, string fullText, MessageBoxIcon iconKind)
        {
            Text = string.IsNullOrEmpty(title) ? "AgentMux" : title;
            _headingLabel.Text = string.IsNullOrEmpty(heading) ? "Details" : heading;
            _bodyBox.Text = DialogHost.NormalizeNewLines(fullText);
            _bodyBox.Select(0, 0);
            _copyButton.Enabled = _bodyBox.TextLength > 0;
            _copiedLabel.Visible = false;

            var sysIcon = ResolveSystemIcon(iconKind);
            var oldBitmap = _iconBitmap;
            _iconBitmap = sysIcon.ToBitmap();
            _iconBox.Image = _iconBitmap;
            oldBitmap?.Dispose();
        }

        private void CopyBody()
        {
            try
            {
                if (_bodyBox.TextLength == 0) return;
                Clipboard.SetText(_bodyBox.Text);
                _copiedLabel.Text = "Copied to clipboard.";
                _copiedLabel.Visible = true;
            }
            catch (Exception ex)
            {
                _copiedLabel.Text = "Copy failed: " + ex.Message;
                _copiedLabel.Visible = true;
            }
        }

        private static Icon ResolveSystemIcon(MessageBoxIcon iconKind)
        {
            switch (iconKind)
            {
                case MessageBoxIcon.Error: return SystemIcons.Error;
                case MessageBoxIcon.Question: return SystemIcons.Question;
                case MessageBoxIcon.Information: return SystemIcons.Information;
                default: return SystemIcons.Warning;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _iconBox.Image = null;
                _iconBitmap?.Dispose();
                _iconBitmap = null;
                _headingLabel.Font.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>Owned confirmation dialog defaulting focus to Cancel for destructive actions.</summary>
    internal sealed class ConfirmDialog : Form
    {
        private readonly Bitmap _iconBitmap;

        public ConfirmDialog(string title, string message, string confirmButtonText, MessageBoxIcon iconKind)
        {
            Icon = TrayIcons.App;
            Text = string.IsNullOrEmpty(title) ? "AgentMux" : title;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = MaximizeBox = false;
            AutoScaleMode = AutoScaleMode.Font;
            Font = SystemFonts.MessageBoxFont;
            ClientSize = new Size(440, 165);
            ShowInTaskbar = false;

            var sysIcon = iconKind == MessageBoxIcon.Warning ? SystemIcons.Warning : SystemIcons.Question;
            _iconBitmap = sysIcon.ToBitmap();
            var iconBox = new PictureBox
            {
                Image = _iconBitmap,
                Size = new Size(32, 32),
                SizeMode = PictureBoxSizeMode.Zoom,
                Margin = new Padding(0, 0, 12, 0),
                Anchor = AnchorStyles.Left | AnchorStyles.Top,
            };

            var messageLabel = new Label
            {
                Text = DialogHost.NormalizeNewLines(message),
                AutoSize = true,
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.TopLeft,
                Margin = new Padding(0, 2, 0, 4),
            };

            var body = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 2,
                RowCount = 1,
                Padding = new Padding(14, 14, 14, 8),
            };
            body.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            body.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            body.Controls.Add(iconBox, 0, 0);
            body.Controls.Add(messageLabel, 1, 0);

            var cancel = new Button { Text = "Cancel", AutoSize = true, DialogResult = DialogResult.Cancel };
            var confirm = new Button { Text = string.IsNullOrEmpty(confirmButtonText) ? "OK" : confirmButtonText, AutoSize = true, DialogResult = DialogResult.OK };
            var buttons = new FlowLayoutPanel
            {
                Dock = DockStyle.Bottom,
                FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false,
                AutoSize = true,
                Padding = new Padding(10, 4, 10, 10),
            };
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(confirm);

            Controls.Add(body);
            Controls.Add(buttons);
            body.BringToFront();
            buttons.SendToBack();

            CancelButton = cancel;
            Shown += (s, e) => cancel.Focus();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _iconBitmap?.Dispose();
            base.Dispose(disposing);
        }
    }
}
