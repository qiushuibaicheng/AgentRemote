$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class UnicodeInput
{
    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputData data;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public MouseInput mouse;
        [FieldOffset(0)] public KeyboardInput keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int x, y;
        public uint mouseData, flags, time;
        public IntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        public ushort key, scan;
        public uint flags, time;
        public IntPtr extraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int inputSize);

    public static void Type(string text)
    {
        var events = new INPUT[text.Length * 2];
        for (int i = 0; i < text.Length; i++)
        {
            char character = text[i];
            var input = new INPUT { type = 1 };
            if (character == '\n')
                input.data.keyboard.key = 13;
            else
            {
                input.data.keyboard.scan = character;
                input.data.keyboard.flags = 4; // KEYEVENTF_UNICODE
            }
            events[i * 2] = input;
            input.data.keyboard.flags |= 2; // KEYEVENTF_KEYUP
            events[i * 2 + 1] = input;
        }

        int size = Marshal.SizeOf(typeof(INPUT));
        uint count = SendInput((uint)events.Length, events, size);
        if (count == events.Length) return;
        if (count % 2 != 0)
            SendInput(1, new INPUT[] { events[count] }, size);
        throw new Win32Exception(Marshal.GetLastWin32Error(), "Windows rejected part or all of the text input");
    }
}
"@

[Console]::WriteLine('ready')
$encoded = [Console]::ReadLine()
if ($encoded) {
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
    [UnicodeInput]::Type($text)
}
