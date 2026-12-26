using System.Diagnostics;

namespace ModTrace;

internal static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        int port = args.Length == 0 ? 38766 : int.Parse(args[0]);
        using var wake = new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\ModTrace-{port}", out bool first);
        if (!first) { wake.Set(); return; }
        using var router = new Router(port);
        if (Environment.GetEnvironmentVariable("MODTRACE_TEST") == "1" && Environment.GetEnvironmentVariable("MODTRACE_HEADLESS") == "1" && port != 38766)
        {
            using var done = new ManualResetEventSlim();
            router.Exit += done.Set;
            router.Connect().GetAwaiter().GetResult();
            done.Wait(TimeSpan.FromMinutes(2));
            return;
        }
        using var window = new MainWindow(router, wake);
        Application.Run(window);
    }
}

internal sealed class MainWindow : Form
{

    private readonly DesktopView view = new() { Dock = DockStyle.Fill, Visible = false };
    private readonly TrayIcon tray;
    private readonly RegisteredWaitHandle listener;
    private readonly ToolStripMenuItem pause = new("暂停监控") { Enabled = false };

    private bool exiting;

    public MainWindow(Router router, EventWaitHandle wake)
    {

        Text = "ModTrace · 本地 Mod 资源管理器";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(840, 540);
        Size = new Size(1320, 860);
        using var iconStream = typeof(TrayIcon).Assembly.GetManifestResourceStream("ModTrace.ico")!;
        Icon = new Icon(iconStream, SystemInformation.IconSize);
        Controls.Add(view);
        Controls.Add(new Label
        {
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Text = "正在连接本地资源库…\n首次启动需要索引已有归档。"
        });
        var menu = new ContextMenuStrip();
        menu.Items.Add("打开资源库", null, (_, _) => Restore());
        menu.Items.Add(pause);
        menu.Opening += async (_, _) =>
        {
            pause.Enabled = false;
            try { pause.Checked = (await router.ReadStatus())?.Paused ?? false; pause.Enabled = true; }
            catch { /* service still starting */ }
        };
        pause.Click += async (_, _) =>
        {
            try
            {
                await router.Post("pause", new { paused = !pause.Checked });
                if (view.CoreWebView2 != null) await view.ExecuteScriptAsync("window.dispatchEvent(new Event('focus'))");
            }
            catch (Exception ex) { MessageBox.Show(ex.Message, "无法更新监控状态"); }
        };
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出", null, (_, _) => Quit());
        if (!Router.Packaged) menu.Items.Add("卸载", null, (_, _) =>
        {
            if (MessageBox.Show("停止服务并移除启动项？本地数据和归档将保留。", "ModTrace",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            Process.Start(new ProcessStartInfo("powershell.exe")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                ArgumentList = { "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                    Path.Combine(Router.Root, "uninstall.ps1"), "-Port", router.Origin.Port.ToString() }
            });
            Quit();
        });
        tray = new TrayIcon(this, menu, Restore);
        listener = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) =>
        {
            if (!exiting) BeginInvoke(Restore);
        }, null, Timeout.Infinite, false);
        Shown += async (_, _) =>
        {
            try
            {
                router.Exit += () => { if (!exiting) BeginInvoke(Quit); };
                await router.Connect();
#if UI_SMOKE
                if(Environment.GetEnvironmentVariable("MODTRACE_UI_SMOKE")=="1" && router.Origin.Port!=38766)
                {
                    await router.Post("index/upsert",new{gameDomain="test",modId="7",fileId="11",filename="Example.zip",modName="Example",size=524288});
                    await router.Post("queue/submit",new{name="Demo",gameDomain="test",gameId=1,slug="demo",items=new[]{new{modId=1,fileId=2,uri="demo.zip"}}});
                }
#endif
                view.Visible = true;
                await view.LoadPanel(router.Origin);
                view.Focus();
#if UI_SMOKE
                if (Environment.GetEnvironmentVariable("MODTRACE_UI_SMOKE") == "1" &&
                    Environment.GetEnvironmentVariable("MODTRACE_TEST") == "1" && router.Origin.Port != 38766)
                {
                    for (int i = 0; i < 100; i++)
                    {
                        await Task.Delay(150);
                        await view.ExecuteScriptAsync("if(!document.querySelector('#panel-tasks'))document.querySelector('[data-tab=tasks]')?.click()");
                        if (await view.ExecuteScriptAsync("!!document.querySelector('.game-book') && !!document.querySelector('#queue-box article')") != "true") continue;
                        for (int k = 0; k < 40; k++)
                        {
                            await Task.Delay(100);
                            if (await view.ExecuteScriptAsync("!!document.querySelector('#queue-box article button:enabled')") == "true") break;
                        }
                        await view.ExecuteScriptAsync("document.querySelector('#queue-box article button').click()");
                        for (int j = 0; j < 50; j++)
                        {
                            await Task.Delay(100);
                            if (await view.ExecuteScriptAsync("!!document.querySelector('#queue-box article.paused')") == "true")
                            {
                                foreach (var tab in new[]{"visits","collections","health","dropzone","settings","index"})
                                {
                                    await view.ExecuteScriptAsync($"document.querySelector('[data-tab={tab}]').click()");
                                    await Task.Delay(250);
                                    var result = await view.ExecuteScriptAsync("document.querySelectorAll('main .panel.active').length===1 && window.uiErrors.length===0");
                                    if(result!="true")throw new InvalidOperationException("Tab failed: "+tab);
                                }
                                if (await view.ExecuteScriptAsync("!!document.querySelector('.game-book')")!="true")
                                    throw new InvalidOperationException("Shelf missing");
                                await view.ExecuteScriptAsync("document.querySelector('.game-book').click()");
                                await Task.Delay(150);
                                var detail=await view.ExecuteScriptAsync("document.querySelector('tr.row')?.click(); document.querySelectorAll('#status-chips .chip').length===4 && !!document.querySelector('tr.row')");
                                if(detail!="true")throw new InvalidOperationException("Library row missing");
                                await Task.Delay(100);
                                if(await view.ExecuteScriptAsync("!!document.querySelector('.archive-detail')")!="true")throw new InvalidOperationException("Details missing");
                                using var preview=File.Create(Path.Combine(Router.DataDir,"ui.png"));
                                await view.CoreWebView2.CapturePreviewAsync(Microsoft.Web.WebView2.Core.CoreWebView2CapturePreviewImageFormat.Png,preview);
                                if (!tray.RemoveForTest()) throw new InvalidOperationException("Initial tray icon missing");
                                Close();
                                await Task.Delay(400);
                                if (Visible || !tray.IsRegistered()) throw new InvalidOperationException("Tray registration failed");
                                tray.ProcessMessage(TrayIcon.Callback, 0x202);
                                if (!Visible) throw new InvalidOperationException("Tray restore failed");
                                File.WriteAllText(Path.Combine(Router.DataDir, "ui.ok"), "queue paused; seven tabs mounted; tray verified");
                                break;
                            }
                        }
                        break;
                    }
                    File.WriteAllText(Path.Combine(Router.DataDir, "ui.json"), await view.ExecuteScriptAsync(
                        "JSON.stringify([document.querySelector('#status-chips')?.innerText,document.querySelector('#queue-box')?.textContent,document.querySelector('#toast')?.textContent,window.uiErrors])"));
                    Quit();
                }
#endif
            }
            catch (Exception ex)
            {
                try
                {
                    Directory.CreateDirectory(Router.DataDir);
                    File.WriteAllText(Path.Combine(Router.DataDir, "startup.log"), $"{DateTimeOffset.Now:O} {ex}");
                }
                catch (Exception logError) { Debug.WriteLine(logError); }
                if (Environment.GetEnvironmentVariable("MODTRACE_TEST") != "1")
                    MessageBox.Show(ex.Message, "ModTrace 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Quit();
            }
        };
    }

    private void Restore()
    {
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    private void Quit() { exiting = true; Close(); }

    protected override void WndProc(ref Message m)
    {
        if (!exiting && tray != null && tray.ProcessMessage(m.Msg, m.LParam)) return;
        base.WndProc(ref m);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!exiting && e.CloseReason == CloseReason.UserClosing && !ModifierKeys.HasFlag(Keys.Shift))
        {
            e.Cancel = true;
            if (tray.EnsureRegistered()) Hide();
            else MessageBox.Show(this, "Windows 未能添加托盘图标。窗口将保持打开，请稍后重试。", "ModTrace");
            return;
        }
        exiting = true;
        listener.Unregister(null);
        tray.Dispose();
        base.OnFormClosing(e);
    }
}
