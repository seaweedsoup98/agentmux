using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AgentMux.Tray
{
    internal sealed class CliResult
    {
        public int ExitCode;
        public string Stdout = "";
        public string Stderr = "";
        public bool TimedOut;
        public bool Canceled;
        public Dictionary<string, object> Json;

        public bool Ok => Json != null && J.Bool(Json, "ok");
        public bool NeedsInput => Json != null && J.Str(Json, "status") == "needs_input";

        public string ErrorMessage
        {
            get
            {
                if (TimedOut) return "AgentMux did not answer in time.";
                var message = J.Str(Json, "error", "message");
                if (!string.IsNullOrEmpty(message)) return message;
                var err = (Stderr ?? "").Trim();
                if (err.Length > 0) return J.Clip(err, 400);
                return "AgentMux exited with code " + ExitCode + (Json == null ? " and no JSON output" : "");
            }
        }
    }

    /// <summary>Runs the AgentMux CLI hidden (CreateNoWindow) and parses its --json output.
    /// Never parses human text. Location: agentmux-tray.json next to the executable (written by
    /// `agentmux tray install`), otherwise an npm global install found on PATH.</summary>
    internal sealed class AgentMuxCli
    {
        public const string ConfigName = "agentmux-tray.json";

        private readonly string _command;
        private readonly List<string> _baseArgs;
        private readonly Dictionary<string, string> _env;
        private readonly string _cwd;
        private volatile bool _stopped;
        public string Description { get; }

        public void Stop() => _stopped = true;

        private AgentMuxCli(string command, IEnumerable<string> baseArgs, Dictionary<string, string> env, string cwd, string description)
        {
            _command = command;
            _baseArgs = baseArgs.ToList();
            _env = env ?? new Dictionary<string, string>();
            _cwd = cwd;
            Description = description;
        }

        public static AgentMuxCli Locate(out string problem) => Locate(out problem, out _);

        public static AgentMuxCli Locate(out string problem, out string configWarning)
        {
            problem = null;
            configWarning = null;
            var dir = AppDomain.CurrentDomain.BaseDirectory;
            var configPath = Path.Combine(dir, ConfigName);
            if (File.Exists(configPath))
            {
                try
                {
                    var raw = File.ReadAllText(configPath, Encoding.UTF8);
                    if (!J.TryParse(raw, out var config, out var parseError))
                    {
                        configWarning = configPath + " is invalid JSON (" + parseError + "). Run `agentmux tray install` to repair it.";
                    }
                    else
                    {
                        var command = J.Str(config, "command");
                        if (!string.IsNullOrEmpty(command))
                        {
                            var env = new Dictionary<string, string>();
                            var envObj = J.Obj(config, "env");
                            if (envObj != null) foreach (var pair in envObj) if (pair.Value is string s) env[pair.Key] = s;
                            var cwd = J.Str(config, "cwd");
                            if (string.IsNullOrEmpty(cwd) || !Directory.Exists(cwd)) cwd = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                            return new AgentMuxCli(command, J.Strings(config, "args"), env, cwd, "config " + configPath);
                        }
                        configWarning = configPath + " has no command. Run `agentmux tray install` to repair it.";
                    }
                }
                catch (Exception error)
                {
                    configWarning = "Could not read " + configPath + ": " + error.Message + ". Run `agentmux tray install` to repair it.";
                }
            }

            // npm global install: <prefix>\agentmux.cmd next to <prefix>\node_modules\@jiho.ko\agentmux\dist\index.js
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                var folder = entry.Trim().Trim('"');
                if (folder.Length == 0 || !Path.IsPathRooted(folder)) continue;
                if (!File.Exists(Path.Combine(folder, "agentmux.cmd"))) continue;
                var script = Path.Combine(folder, "node_modules", "@jiho.ko", "agentmux", "dist", "index.js");
                var node = FindOnPath("node.exe");
                if (File.Exists(script) && node != null) return new AgentMuxCli(node, new[] { script }, null, home, "npm global " + script);
                return new AgentMuxCli(Path.Combine(Environment.SystemDirectory, "cmd.exe"), new[] { "/d", "/c", "agentmux" }, null, home, "PATH agentmux.cmd");
            }
            var notFound = "AgentMux was not found. Run `agentmux tray install`.";
            problem = configWarning != null ? configWarning + Environment.NewLine + notFound : notFound;
            return null;
        }

        private static string FindOnPath(string file)
        {
            foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                var folder = entry.Trim().Trim('"');
                if (folder.Length == 0 || !Path.IsPathRooted(folder)) continue;
                var candidate = Path.Combine(folder, file);
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }

        public Task<CliResult> RunAsync(params string[] args) => RunAsync(TimeSpan.FromSeconds(90), args);

        public Task<CliResult> RunAsync(TimeSpan timeout, params string[] args) => RunAsync(timeout, CancellationToken.None, args);

        public Task<CliResult> RunAsync(TimeSpan timeout, CancellationToken cancel, params string[] args)
        {
            if (_stopped) return Task.FromResult(new CliResult { ExitCode = -1, Stderr = "AgentMux tray is exiting." });
            var all = _baseArgs.Concat(args.Where(a => a != null)).ToList();
            return Task.Run(() => Run(all, timeout, cancel));
        }

        private CliResult Run(List<string> args, TimeSpan timeout, CancellationToken cancel)
        {
            var result = new CliResult();
            if (_stopped)
            {
                result.ExitCode = -1;
                result.Stderr = "AgentMux tray is exiting.";
                return result;
            }
            var psi = new ProcessStartInfo(_command, string.Join(" ", args.Select(Quote)))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
                WorkingDirectory = _cwd ?? Environment.CurrentDirectory,
            };
            foreach (var pair in _env) psi.EnvironmentVariables[pair.Key] = pair.Value;
            try
            {
                using (var process = Process.Start(psi))
                using (cancel.Register(KillLater, process.Id))
                {
                    process.StandardInput.Close();
                    var stdout = process.StandardOutput.ReadToEndAsync();
                    var stderr = process.StandardError.ReadToEndAsync();
                    if (!process.WaitForExit((int)timeout.TotalMilliseconds))
                    {
                        result.TimedOut = true;
                        KillTree(process.Id);
                        process.WaitForExit(5000);
                    }
                    else process.WaitForExit();
                    Task.WaitAll(new Task[] { stdout, stderr }, 5000);
                    result.Stdout = stdout.IsCompleted ? stdout.Result : "";
                    result.Stderr = stderr.IsCompleted ? stderr.Result : "";
                    result.Canceled = cancel.IsCancellationRequested;
                    result.ExitCode = result.TimedOut || result.Canceled ? -1 : process.ExitCode;
                }
            }
            catch (Exception error)
            {
                result.ExitCode = -1;
                result.Stderr = "Could not start AgentMux (" + _command + "): " + error.Message;
                return result;
            }
            result.Json = J.Parse(result.Stdout);
            return result;
        }

        /// <summary>Runs AgentMux in a console window of its own and does not wait for it: no pipe, no
        /// handle and no working directory of the tray's is kept, so the window outlives the tray
        /// (an update's setup stops this tray and starts the new one). The window stays open until
        /// Enter is pressed (the command's --pause), so its output can be read.
        /// The command starts directly, not through cmd.exe: a path with &amp; or % stays one argument.
        /// A console program started by the tray, which has no console, gets a window of its own.</summary>
        public bool StartVisible(out string error, params string[] args)
        {
            error = null;
            var psi = new ProcessStartInfo(_command,
                string.Join(" ", _baseArgs.Concat(args.Where(a => a != null)).Select(Quote)))
            {
                UseShellExecute = false,
                CreateNoWindow = false,
                WorkingDirectory = _cwd ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            };
            foreach (var pair in _env) psi.EnvironmentVariables[pair.Key] = pair.Value;
            try
            {
                using (Process.Start(psi)) { }
                return true;
            }
            catch (Exception e)
            {
                error = "Could not start " + _command + ": " + e.Message;
                return false;
            }
        }

        private static void KillLater(object pid) => Task.Run(() => KillTree((int)pid));

        private static void KillTree(int pid)
        {
            try
            {
                var kill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/T /F /PID " + pid)
                { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden };
                using (var p = Process.Start(kill)) p?.WaitForExit(5000);
            }
            catch { /* best effort */ }
        }

        /// <summary>Quote one argument for CommandLineToArgvW / the MSVC runtime.</summary>
        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
            var sb = new StringBuilder("\"");
            var backslashes = 0;
            foreach (var c in arg)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); }
                else { sb.Append('\\', backslashes); sb.Append(c); }
                backslashes = 0;
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }
}
