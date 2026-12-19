using System.Text.Json;
using System.Text.RegularExpressions;

namespace ModTrace;

// Return positions, so the original row (including unknown columns) survives the transition.
internal static class Library
{
    private sealed record Row(int Position, string Key, string Identity, int Score, long Updated, long Downloaded);

    private static Row Project(JsonElement row, int position)
    {
        string Field(string name) => row.TryGetProperty(name, out var value) ? value.ToString().Trim() : "";
        long Number(string name) => long.TryParse(Field(name), out var n) ? n : 0;
        var game = Field("game_domain").ToLowerInvariant();
        var key = $"{game}|{Field("mod_id")}:{Field("file_id")}";
        var mod = Field("official_mod_id");
        var file = Field("official_file_id");
        var official = mod.Length > 0 && file.Length > 0;
        var path = Field("path");
        var physical = Regex.Replace(path.Length > 0 ? path : Field("filename"), @"[\\/]+", "/").ToLowerInvariant();
        var identity = official ? $"official:{game}|{mod}:{file}" :
            physical.Length > 0 ? $"file:{physical}|{Number("size")}" : "key:" + key;
        var score = official ? 100 : 0;
        if (official && Field("mod_id") == mod && Field("file_id") == file) score += 50;
        if (Field("status") == "present") score += 20;
        if (path.Length > 0) score += 10;
        if (game.Length > 0) score += 8;
        foreach (var field in new[] { "mod_name", "author", "version", "mod_page" })
            if (Field(field).Length > 0) score += 2;
        return new(position, key, identity, score, Number("updated_at"), Number("downloaded_at"));
    }

    public static int[] Select(JsonElement rows) => rows.EnumerateArray().Select(Project)
        .GroupBy(row => row.Key).Select(group => group.Aggregate((a, b) => b.Updated >= a.Updated ? b : a))
        .GroupBy(row => row.Identity).Select(group => group.MaxBy(row => (row.Score, row.Updated))!)
        .OrderByDescending(row => row.Downloaded).Select(row => row.Position).ToArray();
}
