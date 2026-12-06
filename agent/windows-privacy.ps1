$ErrorActionPreference = 'Stop'
$build = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
if ([int]$build -lt 19041) { throw 'Screen privacy requires Windows 10 version 2004 or later.' }

Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

public sealed class PrivacyCurtain : Form
{
    private const int HotkeyId = 1;
    private const int HotkeyMessage = 0x0312;
    private const uint ExcludeFromCapture = 0x11;
    private static int closeRequested;
    private static long lastRenewal;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetLayeredWindowAttributes(IntPtr window, uint key, byte alpha, uint flags);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint flags);
    [DllImport("dwmapi.dll")]
    private static extern int DwmFlush();

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams {
        get {
            var parameters = base.CreateParams;
            // Layered, click-through, non-activating, and absent from Alt+Tab.
            parameters.ExStyle |= 0x00080000 | 0x00000020 | 0x08000000 | 0x00000080;
            return parameters;
        }
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == HotkeyMessage && message.WParam.ToInt32() == HotkeyId)
            Interlocked.Exchange(ref closeRequested, 1);
        base.WndProc(ref message);
    }

    private static void ReadLease()
    {
        try {
            string command;
            while ((command = Console.ReadLine()) != null) {
                if (command == "renew") Interlocked.Exchange(ref lastRenewal, Stopwatch.GetTimestamp());
            }
        } finally {
            Interlocked.Exchange(ref closeRequested, 1);
        }
    }

    public static void Run()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        var covers = new List<PrivacyCurtain>();
        IntPtr hotkeyWindow = IntPtr.Zero;
        EventHandler onDisplayChange = delegate { Interlocked.Exchange(ref closeRequested, 1); };
        SessionSwitchEventHandler onSessionChange = delegate(object sender, SessionSwitchEventArgs args) {
            if (args.Reason == SessionSwitchReason.SessionLock || args.Reason == SessionSwitchReason.SessionLogoff)
                Interlocked.Exchange(ref closeRequested, 1);
        };

        try {
            foreach (Screen screen in Screen.AllScreens) {
                var cover = new PrivacyCurtain {
                    StartPosition = FormStartPosition.Manual, Bounds = screen.Bounds,
                    FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false,
                    TopMost = true, BackColor = Color.Black, Text = "Agent Remote Privacy Curtain"
                };
                covers.Add(cover);
                uint actual;
                if (!SetLayeredWindowAttributes(cover.Handle, 0, 255, 2) ||
                    !SetWindowDisplayAffinity(cover.Handle, ExcludeFromCapture) ||
                    !GetWindowDisplayAffinity(cover.Handle, out actual) || actual != ExcludeFromCapture)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot exclude the black curtain from capture.");
            }

            // Ctrl+Alt+Shift+B restores the local display even with the phone disconnected.
            if (!RegisterHotKey(covers[0].Handle, HotkeyId, 0x4007, 0x42))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not reserve the restore hotkey.");
            hotkeyWindow = covers[0].Handle;
            SystemEvents.DisplaySettingsChanged += onDisplayChange;
            SystemEvents.SessionSwitch += onSessionChange;
            SetThreadExecutionState(0x80000003);

            Interlocked.Exchange(ref lastRenewal, Stopwatch.GetTimestamp());
            new Thread(ReadLease) { IsBackground = true }.Start();
            using (var timer = new System.Windows.Forms.Timer { Interval = 150 }) {
                timer.Tick += delegate {
                    long age = Stopwatch.GetTimestamp() - Interlocked.Read(ref lastRenewal);
                    if (Volatile.Read(ref closeRequested) != 0 || age >= Stopwatch.Frequency * 6) {
                        Application.ExitThread();
                        return;
                    }
                    foreach (PrivacyCurtain cover in covers)
                        SetWindowPos(cover.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0213);
                };
                foreach (PrivacyCurtain cover in covers) {
                    cover.Show();
                    cover.Refresh();
                }
                DwmFlush();
                Console.WriteLine("ready");
                timer.Start();
                Application.Run();
            }
        } finally {
            SystemEvents.DisplaySettingsChanged -= onDisplayChange;
            SystemEvents.SessionSwitch -= onSessionChange;
            if (hotkeyWindow != IntPtr.Zero) UnregisterHotKey(hotkeyWindow, HotkeyId);
            foreach (PrivacyCurtain cover in covers) cover.Dispose();
            SetThreadExecutionState(0x80000000);
        }
    }
}
"@
[PrivacyCurtain]::Run()
