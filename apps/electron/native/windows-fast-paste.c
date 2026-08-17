/**
 * Windows Fast Paste
 *
 * Injects Ctrl+V (or Ctrl+Shift+V for terminals) using the SendInput API.
 * Much faster than spawning PowerShell with SendKeys.
 *
 * Before pasting it clears the two states that make an injected paste vanish:
 * a window sitting in menu mode (left over from an Alt hotkey) and modifiers the
 * user is still holding. See prepare_focused_window().
 *
 * Usage: windows-fast-paste.exe [--terminal]
 *
 * Exit codes:
 *   0 - success
 *   1 - SendInput failed
 *
 * Compile with: cl /O2 windows-fast-paste.c /Fe:windows-fast-paste.exe user32.lib
 * Or with MinGW: gcc -O2 windows-fast-paste.c -o windows-fast-paste.exe -luser32
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>

/* Send one keystroke (down+up) for a virtual key. */
static void tap_vk(WORD vk) {
    INPUT taps[2];
    ZeroMemory(taps, sizeof(taps));
    taps[0].type = INPUT_KEYBOARD;
    taps[0].ki.wVk = vk;
    taps[1].type = INPUT_KEYBOARD;
    taps[1].ki.wVk = vk;
    taps[1].ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, taps, sizeof(INPUT));
}

/* Release a modifier that is still held. The Alt release is masked with a key
 * nothing binds (VK_NONAME, reserved and character-less) so that letting go of
 * Alt does not itself open the focused window's menu bar — Windows opens it on
 * an Alt press/release with no other key in between. */
static void release_modifier(WORD vk) {
    INPUT up[2];
    int idx = 0;

    if (!(GetAsyncKeyState(vk) & 0x8000)) return;

    ZeroMemory(up, sizeof(up));
    if (vk == VK_MENU || vk == VK_LMENU || vk == VK_RMENU) {
        up[idx].type = INPUT_KEYBOARD;
        up[idx].ki.wVk = VK_NONAME;
        idx++;
    }
    up[idx].type = INPUT_KEYBOARD;
    up[idx].ki.wVk = vk;
    up[idx].ki.dwFlags = KEYEVENTF_KEYUP;
    idx++;
    SendInput(idx, up, sizeof(INPUT));
}

/**
 * Make the focused window ready to receive Ctrl+V.
 *
 * Two states break a bare injected paste, and both are routine with a dictation
 * hotkey rather than exotic:
 *
 *   - Menu mode. An Alt hotkey leaves the window showing its access-key overlay
 *     (see windows-key-listener.c), and in that state the window routes
 *     keystrokes to menu handling, so the paste is swallowed. Escape is safe
 *     here precisely because menu handling consumes it — we only send it when
 *     GetGUIThreadInfo reports the foreground thread really is in a menu.
 *   - A held modifier. If the user has not let go of the hotkey yet, Ctrl+V
 *     arrives as Alt+Ctrl+V (or with Shift/Win mixed in) and does nothing.
 */
static void prepare_focused_window(void) {
    HWND fg = GetForegroundWindow();
    GUITHREADINFO gui;
    DWORD tid;

    if (fg) {
        ZeroMemory(&gui, sizeof(gui));
        gui.cbSize = sizeof(gui);
        tid = GetWindowThreadProcessId(fg, NULL);
        if (GetGUIThreadInfo(tid, &gui) &&
            (gui.flags & (GUI_INMENUMODE | GUI_SYSTEMMENUMODE | GUI_POPUPMENUMODE))) {
            tap_vk(VK_ESCAPE);
            /* Menu teardown is asynchronous; give the window a moment to hand
               focus back to its edit control before the paste lands. */
            Sleep(30);
        }
    }

    release_modifier(VK_LMENU);
    release_modifier(VK_RMENU);
    release_modifier(VK_MENU);
    release_modifier(VK_LWIN);
    release_modifier(VK_RWIN);
    release_modifier(VK_SHIFT);
}

/* Resolve the virtual key that types 'v' under the focused window's
 * keyboard layout, so paste works on non-QWERTY layouts. */
static WORD resolve_v_vk(void) {
    HKL hkl = NULL;
    HWND fg = GetForegroundWindow();
    if (fg) {
        DWORD tid = GetWindowThreadProcessId(fg, NULL);
        hkl = GetKeyboardLayout(tid);
    }
    SHORT scan = hkl ? VkKeyScanExW(L'v', hkl) : VkKeyScanW(L'v');
    if (scan == -1) return 'V';
    return (WORD)(scan & 0xFF);
}

int main(int argc, char* argv[]) {
    int use_shift = 0;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--terminal") == 0) {
            use_shift = 1;
        }
    }

    prepare_focused_window();

    WORD v_vk = resolve_v_vk();

    int nInputs = use_shift ? 8 : 6;
    INPUT inputs[8];
    ZeroMemory(inputs, sizeof(inputs));
    int idx = 0;

    /* Ctrl down */
    inputs[idx].type = INPUT_KEYBOARD;
    inputs[idx].ki.wVk = VK_CONTROL;
    idx++;

    /* Shift down (terminal mode) */
    if (use_shift) {
        inputs[idx].type = INPUT_KEYBOARD;
        inputs[idx].ki.wVk = VK_SHIFT;
        idx++;
    }

    /* V down */
    inputs[idx].type = INPUT_KEYBOARD;
    inputs[idx].ki.wVk = v_vk;
    idx++;

    /* V up */
    inputs[idx].type = INPUT_KEYBOARD;
    inputs[idx].ki.wVk = v_vk;
    inputs[idx].ki.dwFlags = KEYEVENTF_KEYUP;
    idx++;

    /* Shift up (terminal mode) */
    if (use_shift) {
        inputs[idx].type = INPUT_KEYBOARD;
        inputs[idx].ki.wVk = VK_SHIFT;
        inputs[idx].ki.dwFlags = KEYEVENTF_KEYUP;
        idx++;
    }

    /* Ctrl up */
    inputs[idx].type = INPUT_KEYBOARD;
    inputs[idx].ki.wVk = VK_CONTROL;
    inputs[idx].ki.dwFlags = KEYEVENTF_KEYUP;
    idx++;

    UINT sent = SendInput(idx, inputs, sizeof(INPUT));
    if (sent != (UINT)idx) {
        fprintf(stderr, "SendInput failed: sent %u of %d (error %lu)\n",
                sent, idx, GetLastError());
        return 1;
    }

    /* Brief delay to let the target app process the keystroke */
    Sleep(20);
    return 0;
}
