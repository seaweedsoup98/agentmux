using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AgentMux.Tray
{
    internal static class TrayIcons
    {
        public static readonly Icon App = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        private static readonly Icon[,,] Cache = new Icon[2,5,4];
        private static readonly int[] Sizes = {16,20,24,32};
        private static readonly Color[] Dots = {Color.Empty, Color.DodgerBlue, Color.Orange, Color.FromArgb(238,68,68), Color.Empty};
        [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);

        public static Icon Status(bool offline, bool error, bool attention, bool busy)
        {
            var light = false;
            try { light = (int)Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "SystemUsesLightTheme", 0) == 1; }
            catch { /* use the default dark taskbar */ }
            if (SystemInformation.HighContrast) light = SystemColors.Window.GetBrightness() > .5;
            int theme = light ? 1 : 0;
            int state = offline ? 4 : error ? 3 : attention ? 2 : busy ? 1 : 0;
            int index = 0;
            while (index < 3 && Sizes[index] < SystemInformation.SmallIconSize.Width) index++;
            return Cache[theme,state,index] ?? (Cache[theme,state,index] = Draw(Sizes[index], light, state));
        }

        private static Icon Draw(int size, bool light, int state)
        {
            using (var bitmap = MuxMark.Render(size, false, light, state == 4, Dots[state]))
            {
                var handle = bitmap.GetHicon();
                try { using (var icon = Icon.FromHandle(handle)) return (Icon)icon.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }
    }
}
