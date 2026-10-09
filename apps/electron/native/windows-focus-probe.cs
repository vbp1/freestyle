// windows-focus-probe — "where would typed text go right now?"
//
// Long-lived helper for the pill. Each line on stdin asks for one probe; each
// probe answers with exactly one JSON line on stdout:
//
//   {"fg":{"class":"Notepad","rect":[l,t,r,b]}|null,
//    "caret":[l,t,r,b]|null,
//    "field":{"type":"Edit","editable":true,"rect":[l,t,r,b]}|null,
//    "noTarget":false}
//
// All rects are physical screen pixels (the process is per-monitor DPI aware),
// so they mean the same thing on every monitor whatever its scale.
//
//   fg       the foreground window
//   caret    the Win32 text caret of the foreground thread (classic Win32
//            controls, Notepad, Office, Scintilla); absent in Chromium/Electron
//   field    the UI Automation focused element (covers Chromium/Electron, WPF,
//            UWP), only looked up when there is no caret; bounded by a short
//            timeout because a hung app can stall UIA
//   noTarget true only when there is certainly no text field: no foreground
//            window, the desktop, or the taskbar
//
// Built with the .NET Framework C# compiler that ships with Windows, so it
// needs no extra runtime: see scripts/compile-native.js.

using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

static class FocusProbe
{
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct GUITHREADINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint threadId, ref GUITHREADINFO info);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);

    static readonly IntPtr PER_MONITOR_AWARE_V2 = new IntPtr(-4);
    const int UIA_TIMEOUT_MS = 120;

    // Windows that are definitely not a place to type into.
    static readonly string[] NoTargetClasses = {
        "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
    };

    static int Main()
    {
        try { SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2); } catch { }

        var stdout = Console.Out;
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            string answer;
            try { answer = Probe(); }
            catch (Exception e) { answer = "{\"error\":" + Str(e.GetType().Name) + "}"; }
            stdout.WriteLine(answer);
            stdout.Flush();
        }
        return 0;
    }

    static string Probe()
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero || !IsWindowVisible(fg))
            return "{\"fg\":null,\"caret\":null,\"field\":null,\"noTarget\":true}";

        var cls = new StringBuilder(256);
        GetClassName(fg, cls, cls.Capacity);
        string className = cls.ToString();
        RECT wr;
        GetWindowRect(fg, out wr);
        bool noTarget = Array.IndexOf(NoTargetClasses, className) >= 0;

        string caret = noTarget ? "null" : Caret(fg);
        // A caret already says where the text goes; UI Automation is only
        // asked when there is none, since it is the slow part.
        string field = noTarget || caret != "null" ? "null" : FocusedField();

        return "{\"fg\":{\"class\":" + Str(className) + ",\"rect\":" + Rect(wr) + "}"
            + ",\"caret\":" + caret
            + ",\"field\":" + field
            + ",\"noTarget\":" + (noTarget ? "true" : "false") + "}";
    }

    static string Caret(IntPtr fg)
    {
        uint pid;
        uint tid = GetWindowThreadProcessId(fg, out pid);
        var info = new GUITHREADINFO();
        info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        if (!GetGUIThreadInfo(tid, ref info) || info.hwndCaret == IntPtr.Zero)
            return "null";
        RECT c = info.rcCaret;
        if (c.Bottom <= c.Top) return "null";
        var topLeft = new POINT { X = c.Left, Y = c.Top };
        var bottomRight = new POINT { X = c.Right, Y = c.Bottom };
        if (!ClientToScreen(info.hwndCaret, ref topLeft)
            || !ClientToScreen(info.hwndCaret, ref bottomRight))
            return "null";
        return "[" + topLeft.X + "," + topLeft.Y + "," + bottomRight.X + "," + bottomRight.Y + "]";
    }

    // UI Automation can block for seconds on a hung target, so it runs on a
    // throwaway thread and the probe gives up waiting after UIA_TIMEOUT_MS.
    static string FocusedField()
    {
        string result = "null";
        var worker = new Thread(() =>
        {
            try { result = DescribeFocusedElement(); }
            catch { result = "null"; }
        });
        worker.IsBackground = true;
        worker.Start();
        return worker.Join(UIA_TIMEOUT_MS) ? result : "null";
    }

    static string DescribeFocusedElement()
    {
        AutomationElement el = AutomationElement.FocusedElement;
        if (el == null) return "null";
        var current = el.Current;
        string type = current.ControlType.ProgrammaticName.Replace("ControlType.", "");

        bool editable = false;
        object pattern;
        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            editable = !((ValuePattern)pattern).Current.IsReadOnly;
        else if (el.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            editable = type == "Edit" || type == "Document";

        System.Windows.Rect r = current.BoundingRectangle;
        string rect = r.IsEmpty
            ? "null"
            : "[" + (int)r.Left + "," + (int)r.Top + "," + (int)r.Right + "," + (int)r.Bottom + "]";
        return "{\"type\":" + Str(type) + ",\"editable\":" + (editable ? "true" : "false")
            + ",\"rect\":" + rect + "}";
    }

    static string Rect(RECT r)
    {
        return "[" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom + "]";
    }

    static string Str(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char ch in s)
        {
            if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
            else if (ch < 0x20) sb.AppendFormat("\\u{0:x4}", (int)ch);
            else sb.Append(ch);
        }
        return sb.Append('"').ToString();
    }
}
