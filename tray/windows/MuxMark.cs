using System.Drawing;
using System.Drawing.Drawing2D;

namespace AgentMux.Tray
{
    // Shared by the Windows shell icon generator and the live notification icon.
    internal static class MuxMark
    {
        public static Bitmap Render(int size, bool app, bool light, bool offline, Color badge)
        {
            var result = new Bitmap(size, size);
            using (var source = new Bitmap(size * 4, size * 4))
            using (var g = Graphics.FromImage(source))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.ScaleTransform(source.Width / 100f, source.Height / 100f);
                if (app)
                {
                    using (var tile = new GraphicsPath())
                    using (var gradient = new LinearGradientBrush(new Point(18, 0), new Point(78, 100),
                        Color.FromArgb(49, 144, 255), Color.FromArgb(69, 29, 190)))
                    {
                        tile.AddArc(2, 2, 47, 47, 180, 90);
                        tile.AddArc(51, 2, 47, 47, 270, 90);
                        tile.AddArc(51, 51, 47, 47, 0, 90);
                        tile.AddArc(2, 51, 47, 47, 90, 90);
                        tile.CloseFigure();
                        g.FillPath(gradient, tile);
                    }
                    g.TranslateTransform(12, 12);
                    g.ScaleTransform(.76f, .76f);
                }
                var ink = Color.FromArgb(offline ? 125 : 255,
                    light ? Color.FromArgb(23, 28, 44) : Color.White);
                var strokes = new[] { new Point(10, 76), new Point(35, 24),
                    new Point(48, 62), new Point(72, 24) };
                using (var pen = new Pen(ink, 17f))
                {
                    pen.StartCap = pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    if (app)
                    {
                        using (var fold = new LinearGradientBrush(new Point(0, 12), new Point(0, 88),
                            Color.FromArgb(38, 159, 252), Color.FromArgb(123, 255, 218)))
                        {
                            pen.Brush = fold;
                            g.DrawLine(pen, 72, 24, 90, 76);
                        }
                        pen.Color = Color.White;
                        g.DrawLines(pen, strokes);
                    }
                    else
                    {
                        // A single stroke keeps the translucent offline mark uniform.
                        System.Array.Resize(ref strokes, 5);
                        strokes[4] = new Point(90, 76);
                        g.DrawLines(pen, strokes);
                    }
                }
                if (!badge.IsEmpty)
                {
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.FillEllipse(Brushes.Transparent, 55, 51, 58, 58);
                    using (var fill = new SolidBrush(badge)) g.FillEllipse(fill, 66, 62, 34, 34);
                }
                using (var dst = Graphics.FromImage(result))
                {
                    dst.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    dst.PixelOffsetMode = PixelOffsetMode.Half;
                    dst.DrawImage(source, new Rectangle(0, 0, size, size));
                }
            }
            return result;
        }
    }
}
