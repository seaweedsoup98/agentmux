using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Owns the ContextMenuStrip built once and reconciles rows in place.
    /// Updates arriving while the menu (or any submenu) is open are deferred until Closed.</summary>
    internal sealed class TrayMenuView : IDisposable
    {
        private readonly ContextMenuStrip _menu;
        private readonly Font _boldFont;

        // Fixed top-level skeleton items.
        private readonly ToolStripMenuItem _headerItem;
        private readonly ToolStripSeparator _usageSep;
        private readonly ToolStripSeparator _sessionsSep;
        private readonly ToolStripSeparator _actionsSep;
        private readonly ToolStripMenuItem _agents;
        private readonly ToolStripMenuItem _updateItem;
        private readonly ToolStripMenuItem _refreshItem;
        private readonly ToolStripMenuItem _autostart;
        private readonly ToolStripMenuItem _quit;

        // Fixed Agents submenu skeleton items.
        private readonly ToolStripMenuItem _noAgentsItem;
        private readonly ToolStripSeparator _agentsSep;
        private readonly ToolStripMenuItem _registerItem;
        private readonly ToolStripMenuItem _settingsItem;

        // Dynamic section pools updated in place.
        private readonly List<ToolStripMenuItem> _warningItems = new List<ToolStripMenuItem>();
        private readonly List<ToolStripMenuItem> _usageItems = new List<ToolStripMenuItem>();
        private readonly List<ToolStripMenuItem> _sessionItems = new List<ToolStripMenuItem>();
        private readonly List<ToolStripMenuItem> _agentItems = new List<ToolStripMenuItem>();

        private TrayModel _pendingModel;
        private bool _isOpen;
        private bool _flushQueued;

        public ContextMenuStrip Menu => _menu;
        public bool IsOpen => _isOpen;

        public Action<TrayWarningItem> OnWarningClick;
        public Action<string, bool> OnAgentSetEnabled;
        public Action OnRegisterClick;
        public Action OnSettingsClick;
        public Action OnUpdateClick;
        public Action OnRefreshClick;
        public Action OnAutostartClick;
        public Action OnQuitClick;
        public Action OnOpening;
        public Action OnClosed;

        public TrayMenuView()
        {
            _boldFont = new Font(SystemFonts.MenuFont, FontStyle.Bold);
            _menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = true };

            _headerItem = new ToolStripMenuItem("AgentMux · Checking…") { Enabled = false, Font = _boldFont };
            _usageSep = new ToolStripSeparator { Available = false };
            _sessionsSep = new ToolStripSeparator { Available = false };
            _actionsSep = new ToolStripSeparator();
            _agents = new ToolStripMenuItem("Agents");
            _updateItem = new ToolStripMenuItem("Update", null, (s, e) => OnUpdateClick?.Invoke()) { Available = false };
            _refreshItem = new ToolStripMenuItem("Refresh", null, (s, e) => OnRefreshClick?.Invoke());
            _autostart = new ToolStripMenuItem("Start with Windows", null, (s, e) => OnAutostartClick?.Invoke());
            _quit = new ToolStripMenuItem("Quit", null, (s, e) => OnQuitClick?.Invoke());

            _noAgentsItem = new ToolStripMenuItem("No agents registered") { Enabled = false };
            _agentsSep = new ToolStripSeparator();
            _registerItem = new ToolStripMenuItem("Register agent…", null, (s, e) => OnRegisterClick?.Invoke());
            _settingsItem = new ToolStripMenuItem("Agent settings…", null, (s, e) => OnSettingsClick?.Invoke());

            _agents.DropDownItems.AddRange(new ToolStripItem[]
            {
                _noAgentsItem,
                _agentsSep,
                _registerItem,
                _settingsItem,
            });

            _menu.Items.AddRange(new ToolStripItem[]
            {
                _headerItem,
                _usageSep,
                _sessionsSep,
                _actionsSep,
                _agents,
                _updateItem,
                _refreshItem,
                _autostart,
                _quit,
            });

            _menu.Opening += (s, e) =>
            {
                _flushQueued = false;
                if (_pendingModel != null)
                {
                    var pending = _pendingModel;
                    _pendingModel = null;
                    ApplyInPlace(pending);
                }
                _isOpen = true;
                OnOpening?.Invoke();
            };

            _menu.Closed += (s, e) =>
            {
                _isOpen = false;
                OnClosed?.Invoke();
                QueueFlushPending();
            };
        }

        public void Update(TrayModel model)
        {
            if (model == null || _menu.IsDisposed) return;
            if (_isOpen)
            {
                _pendingModel = model;
                ApplyTextOnlyWhileOpen(model);
                return;
            }
            if (_flushQueued)
            {
                _pendingModel = model;
                return;
            }
            ApplyInPlace(model);
        }

        private void QueueFlushPending()
        {
            if (_flushQueued || _menu.IsDisposed) return;
            if (_menu.IsHandleCreated)
            {
                _flushQueued = true;
                try
                {
                    _menu.BeginInvoke((Action)FlushPendingModel);
                    return;
                }
                catch (InvalidOperationException)
                {
                    _flushQueued = false;
                }
            }
            FlushPendingModel();
        }

        private void FlushPendingModel()
        {
            _flushQueued = false;
            if (_menu.IsDisposed || _isOpen || _pendingModel == null) return;
            var pending = _pendingModel;
            _pendingModel = null;
            ApplyInPlace(pending);
        }

        public void SyncAutostart(bool isChecked, bool isEnabled)
        {
            SetChecked(_autostart, isChecked);
            SetEnabled(_autostart, isEnabled);
        }

        private void ApplyInPlace(TrayModel model)
        {
            _menu.SuspendLayout();
            try
            {
                SetText(_headerItem, EscapeMenuText(model.HeaderText));

                ReconcileSection(
                    _menu.Items,
                    _headerItem,
                    _warningItems,
                    model.Warnings.Count,
                    CreateWarningItem,
                    (item, index) => BindWarningItem(item, model.Warnings[index]));

                SetAvailable(_usageSep, model.UsageLines.Count > 0);
                ReconcileSection(
                    _menu.Items,
                    _usageSep,
                    _usageItems,
                    model.UsageLines.Count,
                    CreateReadOnlyItem,
                    (item, index) => SetText(item, EscapeMenuText(model.UsageLines[index])));

                SetAvailable(_sessionsSep, model.SessionLines.Count > 0);
                ReconcileSection(
                    _menu.Items,
                    _sessionsSep,
                    _sessionItems,
                    model.SessionLines.Count,
                    CreateReadOnlyItem,
                    (item, index) => SetText(item, EscapeMenuText(model.SessionLines[index])));

                SetEnabled(_agents, model.AgentsMenuEnabled);
                SetAvailable(_updateItem, model.UpdateVersion != null);
                if (model.UpdateVersion != null) SetText(_updateItem, EscapeMenuText("Update to " + model.UpdateVersion + "…"));
                SetEnabled(_refreshItem, model.RefreshEnabled);
                SetText(_refreshItem, EscapeMenuText(model.RefreshText));

                _agents.DropDown.SuspendLayout();
                try
                {
                    ReconcileSection(
                        _agents.DropDownItems,
                        null,
                        _agentItems,
                        model.Agents.Count,
                        CreateAgentItem,
                        (item, index) => BindAgentItem(item, model.Agents[index]));

                    SetAvailable(_noAgentsItem, model.Agents.Count == 0);
                    SetText(_registerItem, EscapeMenuText(model.RegisterText));
                    SetEnabled(_registerItem, model.RegisterEnabled);
                    SetToolTip(_registerItem, model.RegisterTooltip);

                    SetText(_settingsItem, EscapeMenuText(model.SettingsText));
                    SetEnabled(_settingsItem, model.SettingsEnabled);
                    SetToolTip(_settingsItem, model.SettingsTooltip);
                }
                finally
                {
                    _agents.DropDown.ResumeLayout(true);
                }
            }
            finally
            {
                _menu.ResumeLayout(true);
            }
        }

        private void ApplyTextOnlyWhileOpen(TrayModel model)
        {
            _menu.SuspendLayout();
            try
            {
                SetText(_headerItem, EscapeMenuText(model.HeaderText));
                UpdateTextPoolInPlace(_usageItems, model.UsageLines, ExtractUsageKey, ExtractProviderPrefix);
                UpdateTextPoolInPlace(_sessionItems, model.SessionLines, ExtractSessionKey, ExtractSessionKey);

                if (_agentItems.Count > 0)
                {
                    _agents.DropDown.SuspendLayout();
                    try
                    {
                        foreach (var item in _agentItems)
                        {
                            if (!(item.Tag is TrayAgentItem bound)) continue;
                            for (var i = 0; i < model.Agents.Count; i++)
                            {
                                var updated = model.Agents[i];
                                if (string.Equals(updated.Kind, bound.Kind, StringComparison.OrdinalIgnoreCase))
                                {
                                    SetText(item, EscapeMenuText(updated.DisplayText));
                                    break;
                                }
                            }
                        }
                    }
                    finally
                    {
                        _agents.DropDown.ResumeLayout(true);
                    }
                }
            }
            finally
            {
                _menu.ResumeLayout(true);
            }
        }

        private static void UpdateTextPoolInPlace(
            List<ToolStripMenuItem> items,
            IReadOnlyList<string> lines,
            Func<string, string> primaryKey,
            Func<string, string> secondaryKey)
        {
            if (items.Count == 0 || lines.Count == 0) return;
            var used = new bool[lines.Count];

            for (var i = 0; i < items.Count; i++)
            {
                var currentText = UnescapeMenuText(items[i].Text);
                var key = primaryKey(currentText);
                var matchedIndex = -1;

                for (var j = 0; j < lines.Count; j++)
                {
                    if (!used[j] && string.Equals(primaryKey(lines[j]), key, StringComparison.Ordinal))
                    {
                        matchedIndex = j;
                        break;
                    }
                }

                if (matchedIndex < 0)
                {
                    var fallbackKey = secondaryKey(currentText);
                    for (var j = 0; j < lines.Count; j++)
                    {
                        if (!used[j] && string.Equals(secondaryKey(lines[j]), fallbackKey, StringComparison.Ordinal))
                        {
                            matchedIndex = j;
                            break;
                        }
                    }
                }

                if (matchedIndex >= 0)
                {
                    used[matchedIndex] = true;
                    SetText(items[i], EscapeMenuText(lines[matchedIndex]));
                }
            }
        }

        private static string ExtractUsageKey(string line)
        {
            var idx = line.IndexOf(" — ", StringComparison.Ordinal);
            return idx >= 0 ? line.Substring(0, idx) : line;
        }

        private static string ExtractProviderPrefix(string line)
        {
            var key = ExtractUsageKey(line);
            var idx = key.IndexOf(" · ", StringComparison.Ordinal);
            return idx >= 0 ? key.Substring(0, idx) : key;
        }

        private static string ExtractSessionKey(string line)
        {
            var first = line.IndexOf(" · ", StringComparison.Ordinal);
            if (first < 0) return line;
            var second = line.IndexOf(" · ", first + 3, StringComparison.Ordinal);
            return second >= 0 ? line.Substring(0, second) : line;
        }

        private ToolStripMenuItem CreateWarningItem()
        {
            var item = new ToolStripMenuItem { ToolTipText = "Click for details" };
            item.Click += (s, e) =>
            {
                if (s is ToolStripMenuItem mi && mi.Tag is TrayWarningItem warning)
                {
                    var captured = warning;
                    OnWarningClick?.Invoke(captured);
                }
            };
            return item;
        }

        private static void BindWarningItem(ToolStripMenuItem item, TrayWarningItem warning)
        {
            item.Tag = warning;
            SetText(item, EscapeMenuText(warning.DisplayText));
            SetToolTip(item, "Click to view full details or copy");
        }

        private static ToolStripMenuItem CreateReadOnlyItem() => new ToolStripMenuItem { Enabled = false };

        private ToolStripMenuItem CreateAgentItem()
        {
            var toggleItem = new ToolStripMenuItem();
            toggleItem.Click += (s, e) =>
            {
                if (s is ToolStripMenuItem mi && mi.Tag is TrayAgentItem agent)
                {
                    var kind = agent.Kind;
                    var enable = !agent.Enabled;
                    OnAgentSetEnabled?.Invoke(kind, enable);
                }
            };

            var item = new ToolStripMenuItem();
            item.DropDownItems.Add(toggleItem);
            return item;
        }

        private static void BindAgentItem(ToolStripMenuItem item, TrayAgentItem agent)
        {
            item.Tag = agent;
            SetText(item, EscapeMenuText(agent.DisplayText));
            SetChecked(item, agent.Enabled);
            SetToolTip(item, agent.Enabled ? "Open submenu to disable." : "Open submenu to enable.");

            if (item.DropDownItems.Count > 0 && item.DropDownItems[0] is ToolStripMenuItem toggleItem)
            {
                toggleItem.Tag = agent;
                SetText(toggleItem, agent.Enabled ? "Disable…" : "Enable");
                SetToolTip(toggleItem, agent.Enabled
                    ? "Disable " + agent.Label + " after confirmation."
                    : "Enable " + agent.Label + " for new sessions.");
            }
        }

        private static void ReconcileSection(
            ToolStripItemCollection items,
            ToolStripItem anchor,
            List<ToolStripMenuItem> current,
            int targetCount,
            Func<ToolStripMenuItem> create,
            Action<ToolStripMenuItem, int> bind)
        {
            for (var i = current.Count - 1; i >= targetCount; i--)
            {
                var excess = current[i];
                current.RemoveAt(i);
                items.Remove(excess);
                excess.Dispose();
            }

            while (current.Count < targetCount)
            {
                var created = create();
                var insertAt = anchor == null
                    ? current.Count
                    : items.IndexOf(anchor) + 1 + current.Count;
                current.Add(created);
                items.Insert(insertAt, created);
            }

            for (var i = 0; i < targetCount; i++)
            {
                bind(current[i], i);
            }
        }

        private static string EscapeMenuText(string text) => string.IsNullOrEmpty(text) ? "" : text.Replace("&", "&&");

        private static string UnescapeMenuText(string text) => string.IsNullOrEmpty(text) ? "" : text.Replace("&&", "&");

        private static void SetText(ToolStripItem item, string value)
        {
            var next = value ?? "";
            if (!string.Equals(item.Text, next, StringComparison.Ordinal)) item.Text = next;
        }

        private static void SetEnabled(ToolStripItem item, bool value)
        {
            if (item.Enabled != value) item.Enabled = value;
        }

        private static void SetAvailable(ToolStripItem item, bool value)
        {
            if (item.Available != value) item.Available = value;
        }

        private static void SetChecked(ToolStripMenuItem item, bool value)
        {
            if (item.Checked != value) item.Checked = value;
        }

        private static void SetToolTip(ToolStripItem item, string value)
        {
            var next = value ?? "";
            if (!string.Equals(item.ToolTipText, next, StringComparison.Ordinal)) item.ToolTipText = next;
        }

        public void Dispose()
        {
            _menu.Dispose();
            _boldFont.Dispose();
        }
    }
}
