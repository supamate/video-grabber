using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace VideoGrabberHelper;

/// <summary>
/// Registers this program with the browsers so the extension may start it ("native messaging host").
/// Finds the extension's ID by looking for an unpacked extension loaded from the given folder.
/// </summary>
static class Installer
{
    public const string HostName = "com.videograbber.helper";

    static readonly string[] RegistryRoots =
    [
        @"Software\Google\Chrome\NativeMessagingHosts",   // Chrome, and Opera / Opera GX read this one too
        @"Software\Chromium\NativeMessagingHosts",         // Opera / Opera GX, Brave
        @"Software\Microsoft\Edge\NativeMessagingHosts",
    ];

    public static void Install(string? extensionDir)
    {
        var exe = Environment.ProcessPath!;
        var ext = Path.GetFullPath(extensionDir ?? Path.Combine(AppContext.BaseDirectory, "..", "extension")).TrimEnd('\\');
        var ids = FindExtensionIds(ext);
        if (ids.Count == 0)
        {
            Console.WriteLine($"Couldn't find the extension loaded from {ext} in any browser.");
            Console.WriteLine("Load it (opera://extensions > Load unpacked), then run this again.");
            Environment.ExitCode = 2;
            return;
        }
        var manifest = new JsonObject
        {
            ["name"] = HostName,
            ["description"] = "Video Grabber Helper (runs yt-dlp for the Video Grabber extension)",
            ["path"] = exe,
            ["type"] = "stdio",
            ["allowed_origins"] = new JsonArray(ids.Select(id => (JsonNode)$"chrome-extension://{id}/").ToArray()),
        };
        var manifestPath = Path.Combine(Path.GetDirectoryName(exe)!, HostName + ".json");
        File.WriteAllText(manifestPath, manifest.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        foreach (var root in RegistryRoots)
        {
            using var key = Registry.CurrentUser.CreateSubKey($@"{root}\{HostName}");
            key.SetValue("", manifestPath);
        }
        Console.WriteLine($"Registered for extension ID(s): {string.Join(", ", ids)}");
    }

    public static void Uninstall()
    {
        foreach (var root in RegistryRoots)
            try { Registry.CurrentUser.DeleteSubKeyTree($@"{root}\{HostName}", false); } catch { }
        Console.WriteLine("Unregistered.");
    }

    static List<string> FindExtensionIds(string extDir)
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var roots = new List<string> { Path.Combine(roaming, "Opera Software") };
        roots.AddRange(new[] { @"Google\Chrome\User Data", @"Microsoft\Edge\User Data", @"BraveSoftware\Brave-Browser\User Data", @"Chromium\User Data", @"Vivaldi\User Data" }
            .Select(p => Path.Combine(local, p)));

        var ids = new SortedSet<string>();
        foreach (var root in roots.Where(Directory.Exists))
            foreach (var file in Files(root, 0))
            {
                try
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(file));
                    if (!doc.RootElement.TryGetProperty("extensions", out var exts)) continue;
                    foreach (var section in new[] { "settings", "opsettings" })
                    {
                        if (!exts.TryGetProperty(section, out var s) || s.ValueKind != JsonValueKind.Object) continue;
                        foreach (var e in s.EnumerateObject())
                            if (e.Value.ValueKind == JsonValueKind.Object && e.Value.TryGetProperty("path", out var p) &&
                                p.ValueKind == JsonValueKind.String &&
                                string.Equals(p.GetString()!.TrimEnd('\\'), extDir, StringComparison.OrdinalIgnoreCase))
                                ids.Add(e.Name);
                    }
                }
                catch { }
            }
        return [.. ids];
    }

    static IEnumerable<string> Files(string dir, int depth)
    {
        string[] here = [];
        try { here = Directory.GetFiles(dir); } catch { }
        foreach (var f in here)
        {
            var n = Path.GetFileName(f);
            if (n is "Preferences" or "Secure Preferences") yield return f;
        }
        if (depth >= 2) yield break;
        string[] subs = [];
        try { subs = Directory.GetDirectories(dir); } catch { }
        foreach (var d in subs)
            foreach (var f in Files(d, depth + 1)) yield return f;
    }
}
