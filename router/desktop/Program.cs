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
        if (Environment.GetEnvironmentVariable("MODTRACE_TEST")=="1" && Environment.GetEnvironmentVariable("MODTRACE_HEADLESS")=="1" && port!=38766)
        {
            using var done=new ManualResetEventSlim();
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
    private readonly NotifyIcon tray;
    private readonly RegisteredWaitHandle listener;
    private readonly ToolStripMenuItem pause = new("暂停监控") { Enabled = false };

    private bool exiting;

    public MainWindow(Router router, EventWaitHandle wake)
    {

        Text = "ModTrace · 本地 Mod 资源管理器";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(840, 540);
        Size = new Size(1320, 860);
        using var bitmap = new Bitmap(Path.Combine(AppContext.BaseDirectory, "icon.png"));
        Icon = Icon.FromHandle(bitmap.GetHicon());
        Controls.Add(view);
        Controls.Add(new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
            Text = "正在连接本地资源库…\n首次启动需要索引已有归档。" });
        var menu = new ContextMenuStrip();
        menu.Items.Add("打开资源库", null, (_, _) => Restore());
        menu.Items.Add(pause);
        menu.Opening += async (_, _) => {
            pause.Enabled = false;
            try { pause.Checked = (await router.ReadStatus())?.Paused ?? false; pause.Enabled = true; }
            catch { /* service still starting */ }
        };
        pause.Click += async (_, _) => {
            try
            {
                await router.Post("pause", new { paused = !pause.Checked });
                if (view.CoreWebView2 != null) await view.ExecuteScriptAsync("void loadStatus()");
            }
            catch (Exception ex) { MessageBox.Show(ex.Message, "无法更新监控状态"); }
        };
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出", null, (_, _) => Quit());
        if (!Router.Packaged) menu.Items.Add("卸载", null, (_, _) => {
            if (MessageBox.Show("停止服务并移除启动项？本地数据和归档将保留。", "ModTrace",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            Process.Start(new ProcessStartInfo("powershell.exe")
            {
                UseShellExecute = false, CreateNoWindow = true,
                ArgumentList = { "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                    Path.Combine(Router.Root, "uninstall.ps1"), "-Port", router.Origin.Port.ToString() }
            });
            Quit();
        });
        tray = new NotifyIcon { Icon = Icon, Text = Text, ContextMenuStrip = menu, Visible = true };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) Restore(); };
        _ = Handle;
        listener = ThreadPool.RegisterWaitForSingleObject(wake, (_, _) => {
            if (!exiting) BeginInvoke(Restore);
        }, null, Timeout.Infinite, false);
        Shown += async (_, _) => {
            try
            {
                router.Exit += () => { if (!exiting) BeginInvoke(Quit); };
                await router.Connect();
#if UI_SMOKE
                if(Environment.GetEnvironmentVariable("MODTRACE_UI_SMOKE")=="1" && router.Origin.Port!=38766)
                    await router.Post("queue/submit",new{name="Demo",gameDomain="test",gameId=1,slug="demo",items=new[]{new{modId=1,fileId=2,uri="demo.zip"}}});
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
                        if (await view.ExecuteScriptAsync("document.querySelectorAll('#status-chips .chip').length === 4 && !!document.querySelector('#queue-box article')") != "true") continue;
                        await view.ExecuteScriptAsync("document.querySelector('[data-tab=tasks]').click()");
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
                                File.WriteAllText(Path.Combine(Router.DataDir, "ui.ok"), "queue paused");
                                break;
                            }
                        }
                        break;
                    }
                    File.WriteAllText(Path.Combine(Router.DataDir, "ui.json"), await view.ExecuteScriptAsync(
                        "JSON.stringify([typeof ModTrace,typeof boot,document.querySelector('#status-chips')?.innerText,document.querySelector('#queue-box')?.textContent,document.querySelector('#toast')?.textContent,window.uiErrors])"));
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

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!exiting && e.CloseReason is CloseReason.UserClosing or CloseReason.TaskManagerClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }
        exiting = true;
        listener.Unregister(null);
        tray.Dispose();
        base.OnFormClosing(e);
    }
}
