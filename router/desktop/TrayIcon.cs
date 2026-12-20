using System.Runtime.InteropServices;

namespace ModTrace;

internal sealed class TrayIcon : IDisposable
{
    internal const int Callback = 0x8000 + 71;
    private static readonly uint TaskbarCreated = RegisterWindowMessage("TaskbarCreated");
    private readonly Form owner;
    private readonly ContextMenuStrip menu;
    private readonly Action restore;
    private readonly Icon icon;
    private IconData data;

    public TrayIcon(Form owner, ContextMenuStrip menu, Action restore)
    {
        this.owner = owner;
        this.menu = menu;
        this.restore = restore;
        icon = new Icon(owner.Icon!, SystemInformation.SmallIconSize);
        data = new IconData {
            Size = Marshal.SizeOf<IconData>(), Window = owner.Handle, Id = 1,
            Flags = 1 | 2 | 4, Message = Callback, Icon = icon.Handle, Tip = owner.Text
        };
        EnsureRegistered();
    }

    // NotifyIcon does not expose Explorer's result. Only hide after MODIFY or ADD succeeds.
    public bool EnsureRegistered() =>
        Shell_NotifyIcon(1, ref data) || Shell_NotifyIcon(0, ref data);

    public bool ProcessMessage(int message, nint value)
    {
        if (TaskbarCreated != 0 && message == TaskbarCreated)
        {
            if (!EnsureRegistered() && !owner.Visible) restore();
            return false;
        }
        if (message != Callback) return false;
        switch ((int)value)
        {
            case 0x202: // WM_LBUTTONUP
                restore();
                break;
            case 0x205: // WM_RBUTTONUP
                SetForegroundWindow(data.Window);
                menu.Show(Cursor.Position);
                break;
        }
        return true;
    }

    public void Dispose()
    {
        Shell_NotifyIcon(2, ref data);
        menu.Dispose();
        icon.Dispose();
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct IconData
    {
        public int Size;
        public nint Window;
        public int Id, Flags, Message;
        public nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public int State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string? Info;
        public int Version;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string? Title;
        public int InfoFlags;
        public Guid Guid;
        public nint BalloonIcon;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Shell_NotifyIcon(int operation, ref IconData data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string name);
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint window);

#if UI_SMOKE
    public bool RemoveForTest() => Shell_NotifyIcon(2, ref data);

    [StructLayout(LayoutKind.Sequential)]
    private struct Identifier
    {
        public int Size;
        public nint Window;
        public int Id;
        public Guid Guid;
    }

    [DllImport("shell32.dll")]
    private static extern int Shell_NotifyIconGetRect(ref Identifier id, out Rectangle rect);

    public bool IsRegistered()
    {
        var id = new Identifier { Size = Marshal.SizeOf<Identifier>(), Window = data.Window, Id = data.Id, Guid = data.Guid };
        return Shell_NotifyIconGetRect(ref id, out _) >= 0;
    }
#endif
}
