using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    /// <summary>Application icon (loaded from embedded agentmux.ico) and state-tinted tray icons
    /// sharing the same rounded-square A-mux artwork.</summary>
    internal static class TrayIcons
    {
        private static readonly Color AppFallbackColor = Color.FromArgb(31, 111, 235);
        private static readonly Color CheckingColor = Color.FromArgb(13, 148, 136);

        public static readonly Icon App = LoadAppIcon();
        public static readonly Icon Normal = Make(CheckingColor);
        public static readonly Icon Ok = Make(Color.FromArgb(46, 160, 67));
        public static readonly Icon Busy = Make(Color.FromArgb(31, 111, 235));
        public static readonly Icon Attention = Make(Color.FromArgb(210, 153, 34));
        public static readonly Icon Error = Make(Color.FromArgb(207, 34, 46));
        public static readonly Icon Offline = Make(Color.FromArgb(110, 118, 129));

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        private static Icon LoadAppIcon()
        {
            try
            {
                using (var stream = typeof(TrayIcons).Assembly.GetManifestResourceStream("AgentMux.Tray.agentmux.ico"))
                {
                    if (stream != null) return new Icon(stream);
                }
            }
            catch { /* fall back to exe icon or procedural fallback */ }

            try
            {
                var associated = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (associated != null) return associated;
            }
            catch { /* fall back to procedural fallback */ }

            return Make(AppFallbackColor, 32);
        }

        private static Icon Make(Color fill, int? explicitSize = null)
        {
            var size = explicitSize ?? Math.Max(16, Math.Max(SystemInformation.SmallIconSize.Width, SystemInformation.SmallIconSize.Height));
            using (var bitmap = new Bitmap(size, size, PixelFormat.Format32bppArgb))
            {
                using (var g = Graphics.FromImage(bitmap))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.Clear(Color.Transparent);

                    float s = size;
                    var margin = s * 0.06f;
                    var boxSize = s - margin * 2f;
                    var cornerRadius = s * 0.22f;

                    using (var path = RoundedRect(margin, margin, boxSize, boxSize, cornerRadius))
                    using (var fillBrush = new SolidBrush(fill))
                    {
                        g.FillPath(fillBrush, path);
                        if (size >= 24)
                        {
                            var borderColor = Color.FromArgb(
                                Math.Max(0, (int)Math.Round(fill.R * 0.65)),
                                Math.Max(0, (int)Math.Round(fill.G * 0.68)),
                                Math.Max(0, (int)Math.Round(fill.B * 0.71)));
                            using (var borderPen = new Pen(borderColor, Math.Max(1f, s * 0.03f)))
                                g.DrawPath(borderPen, path);
                        }
                    }

                    // Geometric A-mux symbol: 3 multiplexer nodes joined as an "A".
                    var apexX = s * 0.50f;
                    var apexY = s * 0.24f;
                    var leftX = s * 0.26f;
                    var rightX = s * 0.74f;
                    var baseY = s * 0.75f;
                    var barLeftX = s * 0.345f;
                    var barRightX = s * 0.655f;
                    var barY = s * 0.57f;

                    using (var legPen = new Pen(Color.White, Math.Max(1.6f, s * 0.115f)) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(legPen, apexX, apexY, leftX, baseY);
                        g.DrawLine(legPen, apexX, apexY, rightX, baseY);
                    }

                    using (var barPen = new Pen(Color.White, Math.Max(1.4f, s * 0.095f)) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(barPen, barLeftX, barY, barRightX, barY);
                    }

                    var nr = Math.Max(1.5f, s * 0.095f);
                    var nd = nr * 2f;
                    g.FillEllipse(Brushes.White, apexX - nr, apexY - nr, nd, nd);
                    g.FillEllipse(Brushes.White, leftX - nr, baseY - nr, nd, nd);
                    g.FillEllipse(Brushes.White, rightX - nr, baseY - nr, nd, nd);
                }

                var hIcon = bitmap.GetHicon();
                try
                {
                    using (var temp = Icon.FromHandle(hIcon))
                        return (Icon)temp.Clone();
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        private static GraphicsPath RoundedRect(float x, float y, float width, float height, float radius)
        {
            var path = new GraphicsPath();
            var d = radius * 2f;
            path.AddArc(x, y, d, d, 180f, 90f);
            path.AddArc(x + width - d, y, d, d, 270f, 90f);
            path.AddArc(x + width - d, y + height - d, d, d, 0f, 90f);
            path.AddArc(x, y + height - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }
    }
}
