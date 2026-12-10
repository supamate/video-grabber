// Video Grabber Helper: the small local program the Video Grabber extension talks to (Chrome/Opera "native messaging").
// It runs yt-dlp for the extension: asks what the best version of a page's video is, downloads it with
// progress, and shows the result in Explorer. Messages are JSON, each prefixed with its 4-byte length.
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace VideoGrabberHelper;

static class Program
{
    const string Version = "1.0.0";
    static readonly Stream StdOut = Console.OpenStandardOutput();
    static readonly object WriteLock = new();
    static readonly Dictionary<string, Process> Running = new();
    static readonly string StateDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Video Grabber Helper");

    static string? YtDlp, Ffmpeg, Deno;
    static readonly bool Debug = Environment.GetEnvironmentVariable("VG_DEBUG") == "1";
    static void Log(string s)
    {
        if (!Debug) return;
        try { Directory.CreateDirectory(StateDir); File.AppendAllText(Path.Combine(StateDir, "debug.log"), $"{DateTime.Now:HH:mm:ss.fff} {s}\n"); } catch { }
    }

    static async Task Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--install") { Installer.Install(args.ElementAtOrDefault(1)); return; }
        if (args.Length > 0 && args[0] == "--uninstall") { Installer.Uninstall(); return; }
        FindTools();
        Log($"start yt-dlp={YtDlp} ffmpeg={Ffmpeg} deno={Deno}");
        var stdin = Console.OpenStandardInput();
        var tasks = new List<Task>();
        while (true)
        {
            var msg = await Read(stdin);
            Log("got " + (msg?.ToJsonString() ?? "<end>"));
            if (msg == null) break; // the extension closed the connection
            tasks.Add(Task.Run(() => Handle(msg)));
        }
        // Connection gone (tab closed): stop whatever is still downloading.
        lock (Running) foreach (var p in Running.Values) Kill(p);
    }

    // ---------- messaging ----------

    static async Task<JsonObject?> Read(Stream s)
    {
        var len = new byte[4];
        if (!await ReadExactly(s, len)) return null;
        int n = BitConverter.ToInt32(len, 0);
        if (n <= 0 || n > 64 * 1024 * 1024) return null;
        var buf = new byte[n];
        if (!await ReadExactly(s, buf)) return null;
        try { return JsonNode.Parse(buf) as JsonObject; } catch { return new JsonObject(); }
    }

    static async Task<bool> ReadExactly(Stream s, byte[] buf)
    {
        int got = 0;
        while (got < buf.Length)
        {
            int r = await s.ReadAsync(buf.AsMemory(got));
            if (r == 0) return false;
            got += r;
        }
        return true;
    }

    static void Send(JsonObject msg)
    {
        var bytes = Encoding.UTF8.GetBytes(msg.ToJsonString());
        Log("send " + (bytes.Length > 300 ? Encoding.UTF8.GetString(bytes, 0, 300) : Encoding.UTF8.GetString(bytes)));
        lock (WriteLock)
        {
            StdOut.Write(BitConverter.GetBytes(bytes.Length));
            StdOut.Write(bytes);
            StdOut.Flush();
        }
    }

    static async Task Handle(JsonObject m)
    {
        var cmd = (string?)m["cmd"];
        var reqId = m["reqId"]?.DeepClone();
        try
        {
            JsonObject? reply = cmd switch
            {
                "hello" => Hello(),
                "info" => await Info(m),
                "download" => await Download(m),
                "cancel" => Cancel(m),
                "show" => Show(m),
                _ => new JsonObject { ["type"] = "error", ["error"] = $"Unknown command {cmd}" },
            };
            if (reply != null)
            {
                if (reqId != null) reply["reqId"] = reqId;
                Send(reply);
            }
        }
        catch (Exception e)
        {
            var r = new JsonObject { ["type"] = "error", ["id"] = m["id"]?.DeepClone(), ["error"] = e.Message };
            if (reqId != null) r["reqId"] = reqId;
            Send(r);
        }
    }

    // ---------- tools ----------

    static void FindTools()
    {
        YtDlp = Find("yt-dlp", "yt-dlp*");
        Ffmpeg = Find("ffmpeg", "*FFmpeg*");
        Deno = Find("deno", "*Deno*");
    }

    static string? Find(string name, string pkgPattern)
    {
        var exe = name + ".exe";
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var dirs = new List<string> { AppContext.BaseDirectory };
        // A browser started before an install doesn't see the new PATH, so read the saved one too.
        foreach (var scope in new[] { EnvironmentVariableTarget.Process, EnvironmentVariableTarget.User, EnvironmentVariableTarget.Machine })
            dirs.AddRange((Environment.GetEnvironmentVariable("PATH", scope) ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries));
        dirs.Add(Path.Combine(local, "Microsoft", "WinGet", "Links"));
        foreach (var d in dirs)
        {
            try
            {
                var p = Path.Combine(Environment.ExpandEnvironmentVariables(d.Trim().Trim('"')), exe);
                if (File.Exists(p)) return p;
            }
            catch { }
        }
        try
        {
            var pkg = Path.Combine(local, "Microsoft", "WinGet", "Packages");
            if (Directory.Exists(pkg))
                foreach (var d in Directory.GetDirectories(pkg, pkgPattern))
                    foreach (var f in Directory.EnumerateFiles(d, exe, SearchOption.AllDirectories)) return f;
        }
        catch { }
        return null;
    }

    static ProcessStartInfo YtDlpStart(IEnumerable<string> args)
    {
        var psi = new ProcessStartInfo(YtDlp!)
        {
            UseShellExecute = false, CreateNoWindow = true,
            // Its own stdin: inheriting ours (the browser's pipe, which we're mid-read on) freezes its startup.
            RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        psi.Environment["PYTHONUTF8"] = "1";
        psi.Environment["PYTHONIOENCODING"] = "utf-8";
        var extra = new[] { Ffmpeg, Deno }.Where(p => p != null).Select(p => Path.GetDirectoryName(p)!);
        psi.Environment["PATH"] = string.Join(";", extra.Append(psi.Environment["PATH"] ?? ""));
        if (Ffmpeg != null) { psi.ArgumentList.Add("--ffmpeg-location"); psi.ArgumentList.Add(Path.GetDirectoryName(Ffmpeg)!); }
        foreach (var a in args) psi.ArgumentList.Add(a);
        return psi;
    }

    static void Kill(Process p) { try { if (!p.HasExited) p.Kill(true); } catch { } }

    /// <summary>Sites change and yt-dlp keeps up, so keep it current: at most one check a day, in the background.</summary>
    static void MaybeUpdate()
    {
        try
        {
            Directory.CreateDirectory(StateDir);
            var stamp = Path.Combine(StateDir, "last-update-check");
            if (File.Exists(stamp) && DateTime.UtcNow - File.GetLastWriteTimeUtc(stamp) < TimeSpan.FromDays(1)) return;
            lock (Running) if (Running.Count > 0) return; // never swap the program out mid-download
            File.WriteAllText(stamp, DateTime.UtcNow.ToString("o"));
            var p = Process.Start(YtDlpStart(["-U"]));
            _ = Task.Run(() => { p?.StandardOutput.ReadToEnd(); p?.StandardError.ReadToEnd(); p?.WaitForExit(120_000); });
        }
        catch { }
    }

    // ---------- commands ----------

    static JsonObject Hello()
    {
        string? ver = null;
        if (YtDlp != null)
        {
            try
            {
                using var p = Process.Start(YtDlpStart(["--version"]))!;
                ver = p.StandardOutput.ReadToEnd().Trim();
                p.WaitForExit(20_000);
            }
            catch { }
        }
        return new JsonObject
        {
            ["type"] = "hello", ["version"] = Version, ["ytdlp"] = ver,
            ["ffmpeg"] = Ffmpeg != null, ["deno"] = Deno != null, ["downloads"] = DownloadsDir(),
        };
    }

    static string Selector(int? height) =>
        height is int h && h > 0 ? $"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b" : "bv*+ba/b";

    static async Task<JsonObject> Info(JsonObject m)
    {
        if (YtDlp == null) return new JsonObject { ["type"] = "info", ["ok"] = false, ["error"] = "yt-dlp isn't installed." };
        MaybeUpdate();
        var url = (string)m["url"]!;
        using var cookies = CookieFile.From((string?)m["cookies"]);
        var args = new List<string> { "-J", "-f", Selector(null), "--no-playlist", "--no-warnings" };
        if (cookies != null) args.AddRange(["--cookies", cookies.Path]);
        args.Add(url);

        using var p = Process.Start(YtDlpStart(args))!;
        var errTask = p.StandardError.ReadToEndAsync();
        var outTask = p.StandardOutput.ReadToEndAsync();
        if (!p.WaitForExit(90_000)) { Kill(p); return Fail("It took too long to read this page."); }
        await p.WaitForExitAsync();
        var json = await outTask;
        var err = await errTask;
        if (p.ExitCode != 0 || !json.TrimStart().StartsWith('{')) return Fail(LastError(err));

        using var doc = JsonDocument.Parse(json);
        var j = doc.RootElement;
        if (Str(j, "_type") is "playlist" or "multi_video") return Fail("Unsupported URL: a playlist, not one video.");

        var heights = new SortedSet<int>(Comparer<int>.Create((a, b) => b.CompareTo(a)));
        if (j.TryGetProperty("formats", out var fmts) && fmts.ValueKind == JsonValueKind.Array)
            foreach (var f in fmts.EnumerateArray())
                if (Str(f, "vcodec") != "none" && Num(f, "height") is double fh && fh > 0) heights.Add((int)fh);

        // What "best" turned into: one file, or a video part plus an audio part.
        long size = 0;
        bool sizeKnown = true;
        var parts = j.TryGetProperty("requested_formats", out var rf) && rf.ValueKind == JsonValueKind.Array
            ? rf.EnumerateArray().ToList() : [j];
        foreach (var f in parts)
        {
            var s = Num(f, "filesize") ?? Num(f, "filesize_approx");
            if (s is double d && d > 0) size += (long)d; else sizeKnown = false;
        }
        var video = parts.FirstOrDefault(f => Str(f, "vcodec") is string v && v != "none");
        int? height = Num(j, "height") is double hh ? (int)hh : video.ValueKind == JsonValueKind.Object && Num(video, "height") is double vh ? (int)vh : null;
        double? fps = Num(j, "fps") ?? (video.ValueKind == JsonValueKind.Object ? Num(video, "fps") : null);

        return new JsonObject
        {
            ["type"] = "info", ["ok"] = true,
            ["title"] = Str(j, "title"), ["site"] = Str(j, "extractor_key"),
            ["duration"] = Num(j, "duration"), ["thumbnail"] = Str(j, "thumbnail"),
            ["isLive"] = j.TryGetProperty("is_live", out var live) && live.ValueKind == JsonValueKind.True,
            ["height"] = height, ["fps"] = fps is double fv ? Math.Round(fv) : null,
            ["size"] = sizeKnown && size > 0 ? size : null,
            ["heights"] = new JsonArray(heights.Select(h => (JsonNode)h).ToArray()),
        };

        static JsonObject Fail(string error) => new()
        {
            ["type"] = "info", ["ok"] = false, ["error"] = error,
            ["unsupported"] = error.Contains("Unsupported URL", StringComparison.OrdinalIgnoreCase),
            ["login"] = NeedsLogin(error),
        };
    }

    static async Task<JsonObject?> Download(JsonObject m)
    {
        var id = (string)m["id"]!;
        if (YtDlp == null) return new JsonObject { ["type"] = "error", ["id"] = id, ["error"] = "yt-dlp isn't installed." };
        var url = (string)m["url"]!;
        int? height = (int?)m["height"];
        var dir = (string?)m["dir"] is string d && Directory.Exists(d) ? d : DownloadsDir();
        var temp = Path.Combine(Path.GetTempPath(), "VideoGrabber_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        using var cookies = CookieFile.From((string?)m["cookies"]);

        var args = new List<string>
        {
            "-f", Selector(height), "--no-playlist", "--no-mtime",
            "--merge-output-format", "mp4", "--remux-video", "webm>mp4/mkv>mp4",
            "-P", dir, "-P", "temp:" + temp,
            "-o", "%(title).150B%(height& [{}p]|)s.%(ext)s",
            "--newline", "--progress",
            "--progress-template", "download:VGP|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.acodec)s",
            "--progress-template", "postprocess:VGPP|%(progress.status)s|%(progress.postprocessor)s",
            "--print", "after_move:VGF|%(filepath)s",
            // The console copy can lose characters like ⧸, so also have the exact path written to a UTF-8 file.
            "--print-to-file", "after_move:%(filepath)s", Path.Combine(temp, "final-path.txt"),
        };
        var started = DateTime.UtcNow;
        if (cookies != null) args.AddRange(["--cookies", cookies.Path]);
        args.Add(url);

        var p = Process.Start(YtDlpStart(args))!;
        lock (Running) Running[id] = p;
        string? final = null;
        var errors = new List<string>();
        void PostProcess(string l)
        {
            var pp = l.Split('|');
            var what = pp.Length > 2 ? pp[2] : "";
            if (what == "MoveFiles") return;
            Send(new JsonObject { ["type"] = "progress", ["id"] = id, ["phase"] = what.Contains("Merger") ? "merging" : "finishing" });
        }
        var errTask = Task.Run(async () =>
        {
            string? l;
            while ((l = await p.StandardError.ReadLineAsync()) != null)
            {
                Log("stderr " + l);
                if (l.StartsWith("VGPP|")) { PostProcess(l); continue; } // yt-dlp sends these to stderr
                if (l.StartsWith("ERROR:") || errors.Count < 40) errors.Add(l);
            }
        });
        string? line;
        string part = "";
        long lastSent = 0;
        while ((line = await p.StandardOutput.ReadLineAsync()) != null)
        {
            if (line.StartsWith("VGF|")) { final = line[4..].Trim(); continue; }
            if (line.StartsWith("VGPP|")) { PostProcess(line); continue; }
            if (!line.StartsWith("VGP|")) continue;
            var f = line.Split('|');
            if (f.Length < 9) continue;
            var kind = f[7] != "none" && f[7] != "NA" ? (f[8] != "none" && f[8] != "NA" ? "both" : "video") : "audio";
            var now = Environment.TickCount64;
            if (kind == part && f[1] != "finished" && now - lastSent < 250) continue; // a few updates a second is plenty
            part = kind;
            lastSent = now;
            Send(new JsonObject
            {
                ["type"] = "progress", ["id"] = id, ["phase"] = "downloading", ["part"] = kind,
                ["done"] = Long(f[2]), ["total"] = Long(f[3]) ?? Long(f[4]),
                ["speed"] = Long(f[5]), ["eta"] = Long(f[6]),
            });
        }
        await p.WaitForExitAsync();
        await errTask;
        bool cancelled;
        lock (Running) { cancelled = !Running.ContainsKey(id); Running.Remove(id); }
        try
        {
            var pf = Path.Combine(temp, "final-path.txt");
            if (File.Exists(pf) && File.ReadAllLines(pf, Encoding.UTF8).LastOrDefault(l => l.Trim().Length > 0) is string fromFile)
                final = fromFile.Trim();
        }
        catch { }
        if (p.ExitCode == 0 && (final == null || !File.Exists(final)))
        {
            // Last resort: the newest video that appeared in the folder during this download.
            try
            {
                final = new DirectoryInfo(dir).EnumerateFiles()
                    .Where(f => f.LastWriteTimeUtc >= started.AddSeconds(-2) && !f.Name.EndsWith(".part"))
                    .OrderByDescending(f => f.LastWriteTimeUtc).FirstOrDefault()?.FullName ?? final;
            }
            catch { }
        }
        try { Directory.Delete(temp, true); } catch { }

        Log($"exit {p.ExitCode} final={final} exists={(final != null && File.Exists(final))}");
        if (cancelled) return new JsonObject { ["type"] = "cancelled", ["id"] = id };
        if (p.ExitCode == 0 && final != null && File.Exists(final))
            return new JsonObject { ["type"] = "done", ["id"] = id, ["path"] = final, ["size"] = new FileInfo(final).Length };
        var msg = LastError(string.Join("\n", errors));
        return new JsonObject { ["type"] = "error", ["id"] = id, ["error"] = msg, ["login"] = NeedsLogin(msg) };
    }

    static JsonObject? Cancel(JsonObject m)
    {
        var id = (string?)m["id"] ?? "";
        Process? p;
        lock (Running) { Running.TryGetValue(id, out p); Running.Remove(id); }
        if (p != null) Kill(p);
        return null; // the download itself reports "cancelled"
    }

    static JsonObject? Show(JsonObject m)
    {
        var path = (string?)m["path"];
        var arg = path != null && File.Exists(path) ? $"/select,\"{path}\"" : $"\"{DownloadsDir()}\"";
        Process.Start(new ProcessStartInfo("explorer.exe", arg) { UseShellExecute = true });
        return new JsonObject { ["type"] = "shown" };
    }

    // ---------- bits ----------

    static string DownloadsDir()
    {
        try
        {
            // The real Downloads folder, even if it was moved to another drive.
            var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders");
            var v = key?.GetValue("{374DE290-123F-4565-9164-39C4925E467B}") as string;
            if (!string.IsNullOrEmpty(v)) return Environment.ExpandEnvironmentVariables(v);
        }
        catch { }
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
    }

    static bool NeedsLogin(string e) =>
        Regex.IsMatch(e, @"sign in|log ?in|logged|private|members|cookies|confirm your age|age.restricted|authenticat|premium|subscri|not a bot", RegexOptions.IgnoreCase);

    static string LastError(string err)
    {
        var lines = err.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
        var e = lines.LastOrDefault(l => l.StartsWith("ERROR:")) ?? lines.LastOrDefault() ?? "yt-dlp failed.";
        e = Regex.Replace(e, @"^ERROR:\s*(\[[^\]]+\]\s*)?", "");
        return e.Length > 400 ? e[..400] : e;
    }

    static string? Str(JsonElement e, string n) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(n, out var x) && x.ValueKind == JsonValueKind.String ? x.GetString() : null;
    static double? Num(JsonElement e, string n) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(n, out var x) && x.ValueKind == JsonValueKind.Number ? x.GetDouble() : null;
    static long? Long(string s) =>
        double.TryParse(s, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? (long)d : null;

    /// <summary>The page's cookies, in a temp file yt-dlp can read; deleted straight after.</summary>
    sealed class CookieFile : IDisposable
    {
        public string Path { get; }
        CookieFile(string p) => Path = p;
        public static CookieFile? From(string? text)
        {
            if (string.IsNullOrWhiteSpace(text)) return null;
            var p = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "vg_cookies_" + Guid.NewGuid().ToString("N") + ".txt");
            File.WriteAllText(p, text);
            return new CookieFile(p);
        }
        public void Dispose() { try { File.Delete(Path); } catch { } }
    }
}
