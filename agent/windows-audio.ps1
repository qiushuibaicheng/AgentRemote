$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class SystemSound
{
    private static readonly Guid AudioClientId = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid CaptureClientId = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        public ushort FormatTag, Channels;
        public uint SampleRate, BytesPerSecond;
        public ushort BlockAlign, BitsPerSample, ExtraSize;
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface DeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, uint state, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out Device device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface Device
    {
        [PreserveSig] int Activate(ref Guid iid, uint flags, IntPtr activation, [MarshalAs(UnmanagedType.IUnknown)] out object client);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface AudioClient
    {
        [PreserveSig] int Initialize(int mode, uint flags, long duration, long period, ref WaveFormat format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int mode, IntPtr format, IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long standard, out long minimum);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface CaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong clock);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    private static void Check(int result)
    {
        if (result < 0) Marshal.ThrowExceptionForHR(result);
    }

    public static void Capture()
    {
        var enumerator = (DeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")));
        Device device;
        // eRender + eMultimedia selects the Windows media playback endpoint.
        Check(enumerator.GetDefaultAudioEndpoint(0, 1, out device));
        var iid = AudioClientId;
        object instance;
        Check(device.Activate(ref iid, 23, IntPtr.Zero, out instance));
        var audio = (AudioClient)instance;
        var format = new WaveFormat {
            FormatTag = 1, Channels = 2, SampleRate = 48000, BytesPerSecond = 192000,
            BlockAlign = 4, BitsPerSample = 16
        };
        // Shared-mode loopback, event callbacks and the Windows PCM converter.
        const uint flags = 0x80000000 | 0x08000000 | 0x00020000 | 0x00040000;
        Check(audio.Initialize(0, flags, 1000000, 0, ref format, IntPtr.Zero));
        using (var ready = new AutoResetEvent(false))
        using (Stream output = Console.OpenStandardOutput())
        {
            Check(audio.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()));
            iid = CaptureClientId;
            object capture;
            Check(audio.GetService(ref iid, out capture));
            var reader = (CaptureClient)capture;
            byte[] buffer = new byte[19200];
            Check(audio.Start());
            Console.Error.WriteLine("capture-ready");
            try {
                for (;;) {
                    ready.WaitOne(100);
                    uint packets;
                    Check(reader.GetNextPacketSize(out packets));
                    while (packets > 0) {
                        IntPtr data; uint frames, status; ulong position, clock;
                        Check(reader.GetBuffer(out data, out frames, out status, out position, out clock));
                        int bytes = checked((int)frames * format.BlockAlign);
                        try {
                            if (bytes > buffer.Length) buffer = new byte[bytes];
                            if ((status & 2) != 0) Array.Clear(buffer, 0, bytes);
                            else if (bytes != 0) Marshal.Copy(data, buffer, 0, bytes);
                        } finally { Check(reader.ReleaseBuffer(frames)); }
                        if (bytes != 0) output.Write(buffer, 0, bytes);
                        Check(reader.GetNextPacketSize(out packets));
                    }
                }
            } finally { audio.Stop(); }
        }
    }
}
"@
[SystemSound]::Capture()
