using System;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AgentMux.Tray
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            string smokeLog = null;
            for (var i = 0; i < args.Length; i++)
            {
                if (args[i] == "--smoke" && i + 1 < args.Length) smokeLog = args[++i];
            }

            // One tray per user session (a smoke run may coexist with a running tray).
            using (var mutex = new Mutex(true, smokeLog == null ? @"Local\AgentMuxTray" : @"Local\AgentMuxTraySmoke", out var created))
            {
                if (!created) return 0;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
                using (var context = new TrayContext(smokeLog))
                {
                    Application.Run(context);
                    return context.ExitCode;
                }
            }
        }
    }

    /// <summary>"Start with Windows": HKCU Run value shared with `agentmux tray install --autostart`.</summary>
    internal static class Autostart
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public const string ValueName = "AgentMux";
        /// <summary>The value's name in AgentMux 0.6; read as on, and replaced when the menu changes it.</summary>
        private const string LegacyValueName = "AgentMuxTray";

        public static bool Enabled
        {
            get
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKey, false))
                    return IsSet(key, ValueName) || IsSet(key, LegacyValueName);
            }
        }

        private static bool IsSet(RegistryKey key, string name) => key?.GetValue(name) is string value && value.Length > 0;

        public static void Set(bool enabled)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (enabled) key.SetValue(ValueName, "\"" + Application.ExecutablePath + "\"", RegistryValueKind.String);
                else if (key.GetValue(ValueName) != null) key.DeleteValue(ValueName, false);
                if (key.GetValue(LegacyValueName) != null) key.DeleteValue(LegacyValueName, false);
            }
        }
    }
}
