using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>The fonts and the scale of one window at its monitor's DPI. Sizes are given at 96 DPI.</summary>
    internal sealed class Look : IDisposable
    {
        // Without a device context MeasureText adds the padding that NoPadding leaves out when drawing.
        private static readonly Graphics Measure = Graphics.FromImage(new Bitmap(1, 1));
        public readonly int Dpi;
        public readonly Font Text, Bold, Small, Title, Icon;

        public Look(int dpi, int size)
        {
            Dpi = dpi;
            Font Make(string family, double px) => new Font(family, (float)(px * dpi / 96), FontStyle.Regular, GraphicsUnit.Pixel);
            Text = Make("Segoe UI", size);
            Bold = Make("Segoe UI Semibold", size);
            Small = Make("Segoe UI", size - 1);
            Title = Make("Segoe UI Semibold", size + 3);
            Icon = Make("Segoe MDL2 Assets", size);
        }

        public int P(double n) => (int)Math.Round(n * Dpi / 96.0);
        public int Width(string text, Font font) => string.IsNullOrEmpty(text) ? 0 :
            TextRenderer.MeasureText(Measure, text, font, Size.Empty, Ui.Plain).Width + 1;

        public void Dispose()
        {
            foreach (var font in new[] { Text, Bold, Small, Title, Icon }) font.Dispose();
        }
    }

    internal static class Ui
    {
        public static readonly Color Ink = Color.FromArgb(24, 35, 53), Muted = Color.FromArgb(84, 101, 121), Blue = Color.FromArgb(25, 85, 178),
            Green = Color.FromArgb(0, 132, 100), Amber = Color.FromArgb(159, 85, 6), Red = Color.FromArgb(185, 44, 53),
            Soft = Color.FromArgb(232, 240, 252), SoftHover = Color.FromArgb(215, 229, 252), Strip = Color.FromArgb(246, 248, 251),
            Page = Color.FromArgb(234, 239, 245), Edge = Color.FromArgb(205, 214, 225), Line = Color.FromArgb(226, 232, 240),
            Track = Color.FromArgb(228, 234, 241), Off = Color.FromArgb(160, 172, 187),
            SoftRed = Color.FromArgb(252, 236, 237), SoftAmber = Color.FromArgb(253, 243, 228);

        public const TextFormatFlags Plain = TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.SingleLine;
        public const string Refresh = "", Settings = "", Chevron = "", Close = "";

        /// <summary>The color of what is left of a limit.</summary>
        public static Color Level(double left) => left <= 0 ? Red : left <= 10 ? Amber : Green;

        public static void Text(Graphics g, string text, Font font, Rectangle box, Color color, bool right = false) =>
            TextRenderer.DrawText(g, text ?? "", font, box, color, Plain | TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter |
                (right ? TextFormatFlags.Right : TextFormatFlags.Left));

        public static GraphicsPath Rounded(RectangleF box, float radius)
        {
            var path = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(box.Width, box.Height));
            if (d <= 0) { path.AddRectangle(box); return path; }
            path.AddArc(box.Left, box.Top, d, d, 180, 90);
            path.AddArc(box.Right - d, box.Top, d, d, 270, 90);
            path.AddArc(box.Right - d, box.Bottom - d, d, d, 0, 90);
            path.AddArc(box.Left, box.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        public static void Box(Graphics g, Rectangle box, float radius, Color fill, Color? edge = null, float width = 1)
        {
            var old = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var inner = new RectangleF(box.X, box.Y, box.Width, box.Height);
            if (edge.HasValue) inner.Inflate(-width / 2, -width / 2);
            using (var path = Rounded(inner, radius))
            {
                using (var brush = new SolidBrush(fill)) g.FillPath(brush, path);
                if (edge.HasValue) using (var pen = new Pen(edge.Value, width)) g.DrawPath(pen, path);
            }
            g.SmoothingMode = old;
        }

        public static void Dot(Graphics g, Rectangle box, Color color) => Box(g, box, box.Height, color);

        /// <summary>What is left of a limit, 0-100. Null draws only the track.</summary>
        public static void Bar(Graphics g, Rectangle box, double? left, Color color)
        {
            Box(g, box, box.Height / 2f, Track);
            int width = (int)Math.Round(box.Width * Math.Max(0, Math.Min(100, left ?? 0)) / 100);
            if (width <= 0) return;
            using (var clip = Rounded(box, box.Height / 2f))
            using (var brush = new SolidBrush(color))
            {
                var state = g.Save();
                g.SetClip(clip, CombineMode.Intersect);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.FillRectangle(brush, box.X, box.Y, width, box.Height);
                g.Restore(state);
            }
        }

        public static void Focus(Graphics g, Rectangle box, float radius, float width)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var inner = new RectangleF(box.X, box.Y, box.Width, box.Height);
            inner.Inflate(-width / 2 - 1, -width / 2 - 1);
            using (var path = Rounded(inner, radius))
            using (var pen = new Pen(Ink, width)) g.DrawPath(pen, path);
        }
    }

    /// <summary>One line of text without a label's inner margin, so that it lines up with what is drawn.</summary>
    internal sealed class UiText : Label
    {
        public bool Wrap;

        public UiText(Color color, bool right = false)
        {
            AutoSize = false;
            UseMnemonic = false;
            ForeColor = color;
            TextAlign = right ? ContentAlignment.MiddleRight : ContentAlignment.MiddleLeft;
            SetStyle(ControlStyles.ResizeRedraw, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            if (Wrap) TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, ForeColor, TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding |
                TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis);
            else Ui.Text(e.Graphics, Text, Font, ClientRectangle, ForeColor, TextAlign == ContentAlignment.MiddleRight);
        }
    }

    internal enum ButtonStyle { Soft, Primary, Link, Icon }

    internal sealed class UiButton : Button
    {
        private readonly Func<Look> _look;
        private bool _hover;
        public ButtonStyle Style;
        public Color? Color;

        public UiButton(Func<Look> look, string text, ButtonStyle style)
        {
            _look = look;
            Style = style;
            Text = text;
            UseMnemonic = false;
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        /// <summary>The width the text needs in this style.</summary>
        public int Fit()
        {
            var look = _look();
            return Style == ButtonStyle.Link ? look.Width(Text, look.Text) + look.P(2) : look.Width(Text, look.Bold) + look.P(28);
        }

        protected override void OnMouseEnter(EventArgs e) { _hover = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; base.OnMouseLeave(e); Invalidate(); }

        protected override void OnPaint(PaintEventArgs e)
        {
            var look = _look();
            var g = e.Graphics;
            bool hover = _hover && Enabled;
            g.Clear(BackColor);
            var color = !Enabled ? Ui.Off : Color ?? Ui.Blue;
            if (Style == ButtonStyle.Soft || Style == ButtonStyle.Primary)
            {
                bool primary = Style == ButtonStyle.Primary;
                var fill = !Enabled ? Ui.Track : primary ? Ui.Blue : hover ? Ui.SoftHover : Ui.Soft;
                if (primary && hover) fill = ControlPaint.Dark(Ui.Blue, .02f);
                Ui.Box(g, ClientRectangle, look.P(5), fill);
                if (primary && Enabled) color = System.Drawing.Color.White;
            }
            else if (Style == ButtonStyle.Icon && hover) Ui.Box(g, ClientRectangle, look.P(5), Ui.SoftHover);
            var font = Style == ButtonStyle.Link ? look.Text : Style == ButtonStyle.Icon ? look.Icon : look.Bold;
            TextRenderer.DrawText(g, Text, font, ClientRectangle, color, Ui.Plain | TextFormatFlags.EndEllipsis |
                TextFormatFlags.VerticalCenter | TextFormatFlags.HorizontalCenter);
            if (Style == ButtonStyle.Link && hover)
            {
                int w = Math.Min(Width, look.Width(Text, font)), y = (Height + look.P(17)) / 2;
                using (var pen = new Pen(color, look.P(1))) g.DrawLine(pen, (Width - w) / 2, y, (Width + w) / 2, y);
            }
            if (Focused && ShowFocusCues) Ui.Focus(g, ClientRectangle, look.P(4), look.P(1));
        }
    }

    /// <summary>An on/off switch.</summary>
    internal sealed class UiSwitch : CheckBox
    {
        private readonly Func<Look> _look;

        public UiSwitch(Func<Look> look)
        {
            _look = look;
            AutoSize = false;
            AutoCheck = false;
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var look = _look();
            e.Graphics.Clear(BackColor);
            var box = new Rectangle(look.P(2), (Height - look.P(20)) / 2, look.P(38), look.P(20));
            var fill = Checked ? Ui.Blue : Ui.Off;
            Ui.Box(e.Graphics, box, box.Height / 2f, Enabled ? fill : System.Drawing.Color.FromArgb(120, fill));
            int knob = look.P(14), margin = look.P(3);
            Ui.Dot(e.Graphics, new Rectangle(Checked ? box.Right - margin - knob : box.Left + margin, box.Top + margin, knob, knob), System.Drawing.Color.White);
            if (Focused && ShowFocusCues) Ui.Focus(e.Graphics, ClientRectangle, look.P(11), look.P(1));
        }
    }

    /// <summary>One of several choices, drawn by its owner: a tab, an agent or a filter. The arrow keys move between them.</summary>
    internal sealed class UiPick : RadioButton
    {
        private readonly Action<Graphics, UiPick> _draw;
        public bool Hover { get; private set; }

        public UiPick(Action<Graphics, UiPick> draw)
        {
            _draw = draw;
            AutoSize = false;
            Appearance = Appearance.Button;
            UseMnemonic = false;
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        public bool ShowsFocus => Focused && ShowFocusCues;
        protected override void OnMouseEnter(EventArgs e) { Hover = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { Hover = false; base.OnMouseLeave(e); Invalidate(); }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(BackColor);
            _draw(e.Graphics, this);
        }
    }

    /// <summary>A clickable row, drawn by its owner.</summary>
    internal sealed class UiTile : Button
    {
        private readonly Func<Look> _look;
        private readonly Action<Graphics, UiTile> _draw;
        private bool _hover;

        public UiTile(Func<Look> look, string name, Action<Graphics, UiTile> draw)
        {
            _look = look;
            _draw = draw;
            AccessibleName = name;
            UseMnemonic = false;
            BackColor = Color.White;
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnMouseEnter(EventArgs e) { _hover = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; base.OnMouseLeave(e); Invalidate(); }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(_hover ? Ui.Strip : BackColor);
            _draw(e.Graphics, this);
            if (Focused && ShowFocusCues) Ui.Focus(e.Graphics, ClientRectangle, _look().P(4), _look().P(1));
        }
    }

    /// <summary>A framed section of a page, with a title strip when it has a title.</summary>
    internal sealed class UiCard : Panel
    {
        public const int Head = 38;
        private readonly Func<Look> _look;
        private readonly string _title;

        public UiCard(Func<Look> look, string title = null)
        {
            _look = look;
            _title = title;
            BackColor = Color.White;
            AccessibleName = title;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        public int TitleWidth => _look().Width(_title, _look().Bold);

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            var look = _look();
            var g = e.Graphics;
            g.Clear(Parent?.BackColor ?? Ui.Page);
            Ui.Box(g, ClientRectangle, look.P(7), Color.White);
            if (_title != null)
            {
                var head = new Rectangle(0, 0, Width, look.P(Head));
                using (var clip = Ui.Rounded(ClientRectangle, look.P(7)))
                using (var strip = new SolidBrush(Ui.Strip))
                using (var line = new SolidBrush(Ui.Line))
                {
                    var state = g.Save();
                    g.SetClip(clip, CombineMode.Intersect);
                    g.FillRectangle(strip, head);
                    g.FillRectangle(line, 0, head.Bottom - look.P(1), Width, look.P(1));
                    g.Restore(state);
                }
                Ui.Text(g, _title, look.Bold, new Rectangle(look.P(14), 0, Width - look.P(28), head.Height), Ui.Ink);
            }
            using (var path = Ui.Rounded(new RectangleF(.5f, .5f, Width - 1, Height - 1), look.P(7)))
            using (var pen = new Pen(Ui.Edge))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.DrawPath(pen, path);
            }
        }
    }

    /// <summary>A turning circle: something is being read.</summary>
    internal sealed class UiSpinner : Control
    {
        private readonly Timer _timer = new Timer { Interval = 40 };

        public UiSpinner()
        {
            TabStop = false;
            AccessibleName = "Loading";
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            SetStyle(ControlStyles.Selectable, false);
            _timer.Tick += (s, e) => { if (Visible) Invalidate(); };
        }

        protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); _timer.Start(); }
        protected override void OnHandleDestroyed(EventArgs e) { _timer.Stop(); base.OnHandleDestroyed(e); }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.Clear(BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float size = Math.Min(Width, Height), line = Math.Max(1.5f, size / 8);
            var circle = new RectangleF(line / 2 + .5f, line / 2 + .5f, size - line - 1, size - line - 1);
            using (var track = new Pen(Ui.Track, line)) g.DrawEllipse(track, circle);
            using (var arc = new Pen(Ui.Blue, line) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                g.DrawArc(arc, circle, (Environment.TickCount & int.MaxValue) % 900 * .4f, 90);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _timer.Dispose();
            base.Dispose(disposing);
        }
    }

    /// <summary>A panel that is painted in one go.</summary>
    internal class UiPanel : Panel
    {
        public UiPanel(Color back)
        {
            BackColor = back;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }
    }

    /// <summary>A drop-down list in the window's own font and height.</summary>
    internal sealed class UiSelect : ComboBox
    {
        private Look _look;

        public UiSelect(string name)
        {
            AccessibleName = name;
            DropDownStyle = ComboBoxStyle.DropDownList;
            DrawMode = DrawMode.OwnerDrawFixed;
            BackColor = Color.White;
            ForeColor = Ui.Ink;
        }

        public void Apply(Look look)
        {
            _look = look;
            Font = look.Text;
            ItemHeight = look.P(28);
        }

        /// <summary>Wide enough for the longest choice.</summary>
        protected override void OnDropDown(EventArgs e)
        {
            int width = Width;
            foreach (var item in Items) width = Math.Max(width, _look.Width(item.ToString(), _look.Text) + _look.P(40));
            DropDownWidth = width;
            base.OnDropDown(e);
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            // Scrolling the page must not change a setting.
            if (!DroppedDown && e is HandledMouseEventArgs handled) { handled.Handled = true; return; }
            base.OnMouseWheel(e);
        }

        protected override void OnDrawItem(DrawItemEventArgs e)
        {
            if (_look == null) return;
            bool closed = (e.State & DrawItemState.ComboBoxEdit) != 0, selected = !closed && (e.State & DrawItemState.Selected) != 0;
            using (var brush = new SolidBrush(selected ? Ui.SoftHover : closed && !Enabled ? Ui.Strip : Color.White)) e.Graphics.FillRectangle(brush, e.Bounds);
            if (e.Index < 0) return;
            var box = e.Bounds;
            box.X += _look.P(closed ? 4 : 8);
            box.Width -= _look.P(closed ? 4 : 8);
            Ui.Text(e.Graphics, Items[e.Index].ToString(), _look.Text, box, !Enabled ? Ui.Muted : selected ? Ui.Blue : Ui.Ink);
        }
    }

    /// <summary>An owner-drawn list that does not flicker when its rows change.</summary>
    internal sealed class UiList : ListBox
    {
        private readonly Action<Graphics, Rectangle, int, bool> _draw;

        public UiList(Action<Graphics, Rectangle, int, bool> draw)
        {
            _draw = draw;
            BorderStyle = BorderStyle.None;
            IntegralHeight = false;
            DrawMode = DrawMode.OwnerDrawFixed;
            BackColor = Color.White;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnSelectedIndexChanged(EventArgs e) { Invalidate(); base.OnSelectedIndexChanged(e); }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(BackColor);
            for (int i = TopIndex; i < Items.Count; i++)
            {
                var box = GetItemRectangle(i);
                if (box.Top >= Height) break;
                _draw(e.Graphics, box, i, i == SelectedIndex);
            }
        }
    }
}
