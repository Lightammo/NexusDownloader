using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Diagnostics;

namespace ModTrace;

internal sealed class DesktopView : WebView2
{
    // Serve only bundled assets in the embedded view. API requests go to the embedded loopback service.
    private static readonly Dictionary<string, (string File, string Mime)> Assets = new()
    {
        ["/"] = ("index.html", "text/html"),
        ["/ui/desktop.js"] = ("desktop.js", "text/javascript"),
        ["/ui/desktop.css"] = ("desktop.css", "text/css"),
        ["/ui/app.js"] = ("app.js", "text/javascript"),
        ["/ui/style.css"] = ("style.css", "text/css")
    };

    public async Task LoadPanel(Uri origin)
    {
        var profile = Path.Combine(Router.DataDir, "WebView2", origin.Port.ToString());
        var env = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
        await EnsureCoreWebView2Async(env);
        var core = CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        AllowExternalDrop = false;
        var files = Assets.ToDictionary(pair => new Uri(origin, pair.Key).AbsoluteUri, pair =>
            (Bytes: File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "ui", pair.Value.File)), pair.Value.Mime));
        foreach (var url in files.Keys)
            core.AddWebResourceRequestedFilter(url, CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => {
            if (files.TryGetValue(e.Request.Uri, out var file))
                e.Response = env.CreateWebResourceResponse(new MemoryStream(file.Bytes), 200, "OK",
                    $"Content-Type: {file.Mime}; charset=utf-8\r\nCache-Control: no-store");
        };
        var queue = new Uri(origin, "desktop/queue").AbsoluteUri;
        var control = new Uri(origin, "desktop/control").AbsoluteUri;
        core.AddWebResourceRequestedFilter(queue, CoreWebView2WebResourceContext.All);
        core.AddWebResourceRequestedFilter(control, CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => {
            if (e.Request.Uri == queue && e.Request.Method == "GET")
                e.Request.Uri = new Uri(origin, "api/queue").AbsoluteUri;
            if (e.Request.Uri == control && e.Request.Method == "POST")
                e.Request.Uri = new Uri(origin, "api/queue/control").AbsoluteUri;
        };
        core.NavigationStarting += (_, e) => {
            e.Cancel = new Uri(e.Uri).GetLeftPart(UriPartial.Query) != origin.AbsoluteUri;
        };
        core.NewWindowRequested += (_, e) => {
            e.Handled = true;
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var link) && link.Scheme == "https" &&
                (link.Host == "nexusmods.com" || link.Host.EndsWith(".nexusmods.com", StringComparison.OrdinalIgnoreCase)))
            {
                try { Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                catch (Exception ex) { MessageBox.Show(ex.Message, "无法打开 Nexus Mods"); }
            }
        };
#if UI_SMOKE
        await core.AddScriptToExecuteOnDocumentCreatedAsync("window.uiErrors=[]; window.onerror=(msg)=>uiErrors.push(String(msg));");
#endif
        core.Navigate(origin.AbsoluteUri);
    }
}
