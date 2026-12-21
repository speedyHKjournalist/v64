/* The stock Advanced Edition test-selection UI of 3DMark06 1.2.0. */
#include <windows.h>
#include <commctrl.h>
#include <dlgs.h>
#include <stdio.h>
#include <string.h>

static HWND named_window(const char *title, DWORD process)
{
    HWND window = FindWindowA(NULL, title);
    DWORD owner = 0;
    if(window) GetWindowThreadProcessId(window, &owner);
    return owner == process && IsWindowVisible(window) ? window : NULL;
}

/* Send the same control messages as a click. Coordinates are in the control's client area. */
static BOOL click(HWND window, int x, int y)
{
    RECT area;
    if(!window || !IsWindowEnabled(window) || !GetClientRect(window, &area) ||
       x < 0 || y < 0 || x >= area.right || y >= area.bottom) return FALSE;
    LPARAM point = MAKELPARAM(x, y);
    if(!PostMessageA(window, WM_MOUSEMOVE, 0, point) ||
       !PostMessageA(window, WM_LBUTTONDOWN, MK_LBUTTON, point)) return FALSE;
    Sleep(100);
    return PostMessageA(window, WM_LBUTTONUP, 0, point);
}

static BOOL click_center(HWND window)
{
    RECT size;
    return window && GetClientRect(window, &size) && click(window, size.right / 2, size.bottom / 2);
}

/* In the pinned English interface each skinned button row has a fixed size.
 * Look up the direct controls in the row, independent of Wayland placement. */
static BOOL click_button(HWND dialog, int width, int height, unsigned int count, BOOL rightmost)
{
    for(int attempt = 0; attempt < 60; attempt++)
    {
        HWND control = NULL, selected = NULL;
        unsigned int matches = 0;
        LONG edge = 0;
        while((control = FindWindowExA(dialog, control, "Button", NULL)))
        {
            RECT area;
            if(!IsWindowVisible(control) || !GetWindowRect(control, &area) ||
               area.right - area.left != width || area.bottom - area.top != height) continue;
            matches++;
            if(!selected || (rightmost ? area.left > edge : area.left < edge))
            {
                selected = control;
                edge = area.left;
            }
        }
        if(matches == count && click_center(selected)) return TRUE;
        Sleep(500);
    }
    return FALSE;
}

static unsigned int label_count(HWND dialog, const char *label)
{
    unsigned int count = 0;
    HWND control = NULL;
    while((control = FindWindowExA(dialog, control, "Static", label))) count++;
    return count;
}

static int failed(int code, const char *operation)
{
    fprintf(stderr, "3DMark06 UI failed to %s\n", operation);
    return code;
}

static BOOL CALLBACK find_tree(HWND window, LPARAM context)
{
    char type[32];
    if(!IsWindowVisible(window) || !GetClassNameA(window, type, sizeof(type)) || lstrcmpA(type, WC_TREEVIEWA)) return TRUE;
    *(HWND *)context = window;
    return FALSE;
}

static BOOL CALLBACK find_graphics_warning(HWND window, LPARAM context)
{
    char text[512];
    DWORD_PTR result;
    if(!IsWindowVisible(window) || !SendMessageTimeoutA(window, WM_GETTEXT, sizeof(text), (LPARAM)text,
        SMTO_ABORTIFHUNG, 100, &result) || !result) return TRUE;
    if(!strstr(text, "Your hardware does not support the features required to run 3DMark06")) return TRUE;
    fprintf(stderr, "%s\n", text);
    *(BOOL *)context = TRUE;
    return FALSE;
}

static int run_gt1(void)
{
    DWORD process = 0;
    HWND main_window = NULL;
    int ready = 0;
    for(int attempt = 0; attempt < 300; attempt++)
    {
        HWND warning = FindWindowA(NULL, "3DMark06");
        BOOL unsupported = FALSE;
        if(warning && IsWindowVisible(warning)) EnumChildWindows(warning, find_graphics_warning, (LPARAM)&unsupported);
        if(unsupported) return failed(20, "pass the benchmark's graphics capability check");
        main_window = FindWindowA(NULL, "3DMark06 - Advanced Edition");
        if(main_window && IsWindowVisible(main_window))
        {
            GetWindowThreadProcessId(main_window, &process);
            HWND tip = named_window("Tip Of The Day", process);
            if(tip) PostMessageA(tip, WM_CLOSE, 0, 0);
            if(!tip && IsWindowEnabled(main_window) && label_count(main_window, "1280 x 1024"))
            {
                if(++ready == 3) break;
            }
            else ready = 0;
        }
        main_window = NULL;
        Sleep(1000);
    }
    if(!main_window || !label_count(main_window, "None") || !label_count(main_window, "Optimal"))
        return failed(2, "find Advanced Edition with the expected settings");

    /* Select... is a skinned owner-drawn Win32 Button. */
    if(!click_button(main_window, 86, 26, 4, FALSE)) return failed(3, "press Select");
    HWND dialog = NULL;
    for(int attempt = 0; attempt < 60 && !dialog; attempt++)
    {
        Sleep(500);
        dialog = named_window("Select Tests", process);
    }
    if(!dialog) return failed(4, "open Select Tests");
    HWND tip = named_window("Tip Of The Day", process);
    if(tip) PostMessageA(tip, WM_CLOSE, 0, 0);
    if(!click_button(dialog, 62, 21, 2, TRUE)) return failed(4, "press Clear");
    for(int attempt = 0; attempt < 20 && !label_count(dialog, "0s"); attempt++) Sleep(500);
    if(!label_count(dialog, "0s")) return failed(5, "clear the previous test selection");

    HWND tree = NULL;
    EnumChildWindows(dialog, find_tree, (LPARAM)&tree);
    /* The left checkbox on the first SM2.0 child is Return to Proxycon. */
    if(!click(tree, 45, 23)) return failed(6, "activate the GT1 checkbox");
    for(int attempt = 0; attempt < 20 && label_count(dialog, "0s"); attempt++) Sleep(500);
    if(label_count(dialog, "0s")) return failed(7, "verify the GT1 checkbox");
    if(!click_button(dialog, 86, 26, 2, FALSE)) return failed(8, "apply the selection");
    for(int attempt = 0; attempt < 20 && IsWindowVisible(dialog); attempt++) Sleep(500);

    if(IsWindowVisible(dialog) || label_count(main_window, "1 of 2") != 1 || label_count(main_window, "0 of 2") != 2 ||
       !label_count(main_window, "0 of 7") || !label_count(main_window, "0 of 6")) return failed(9, "verify the applied counts");
    puts("GT1 selected in the original 3DMark06 UI");
    return click_button(main_window, 142, 30, 1, FALSE) ? 0 : failed(10, "press Run 3DMark");
}

/* In the stock result dialog, Save As is the rightmost button in the row
 * shared with Details and To Excel. Submit and Close are on separate rows. */
static HWND save_button(HWND dialog)
{
    HWND button = NULL;
    while((button = FindWindowExA(dialog, button, "Button", NULL)))
    {
        RECT area;
        if(!IsWindowVisible(button) || !GetWindowRect(button, &area)) continue;
        HWND right = button;
        LONG right_edge = area.right;
        unsigned int count = 1;
        HWND other = button;
        while((other = FindWindowExA(dialog, other, "Button", NULL)))
        {
            RECT neighbor;
            if(!IsWindowVisible(other) || !GetWindowRect(other, &neighbor) || neighbor.top != area.top) continue;
            count++;
            if(neighbor.right > right_edge)
            {
                right = other;
                right_edge = neighbor.right;
            }
        }
        if(count == 3 && IsWindowEnabled(right)) return right;
    }
    return NULL;
}

static int save_result(void)
{
    HWND main_window = FindWindowA(NULL, "3DMark06 - Advanced Edition");
    DWORD process = 0;
    if(!main_window || !GetWindowThreadProcessId(main_window, &process)) return failed(11, "find the benchmark window");
    HWND score = NULL;
    while(IsWindow(main_window) && !score)
    {
        Sleep(1000);
        score = named_window("3DMark Score", process);
    }
    if(!score) return failed(12, "find the Score dialog");
    HWND button = save_button(score);
    if(!click_center(button)) return failed(13, "press Save As");
    HWND dialog = NULL;
    for(int attempt = 0; attempt < 40 && !dialog; attempt++)
    {
        Sleep(500);
        dialog = named_window("Save As", process);
    }
    if(!dialog) return failed(14, "open the file chooser");
    HWND edit = GetDlgItem(dialog, edt1);
    if(!edit)
    {
        HWND combo = GetDlgItem(dialog, cmb13);
        if(combo) edit = (HWND)SendMessageA(combo, CBEM_GETEDITCONTROL, 0, 0);
    }
    static const char filename[] = "Z:\\tmp\\dxvk-gt1\\game\\proxycon.3dr";
    if(!edit || !SendMessageA(edit, WM_SETTEXT, 0, (LPARAM)filename)) return failed(15, "enter the result filename");
    button = GetDlgItem(dialog, IDOK);
    if(!click_center(button)) return failed(16, "confirm Save");
    DWORD attributes = INVALID_FILE_ATTRIBUTES;
    for(int attempt = 0; attempt < 60 && attributes == INVALID_FILE_ATTRIBUTES; attempt++)
    {
        Sleep(500);
        if(!IsWindowVisible(dialog)) attributes = GetFileAttributesA(filename);
    }
    if(attributes == INVALID_FILE_ATTRIBUTES || attributes & FILE_ATTRIBUTE_DIRECTORY) return failed(17, "verify the saved .3dr");
    PostMessageA(score, WM_CLOSE, 0, 0);
    for(int attempt = 0; attempt < 20 && IsWindowVisible(score); attempt++) Sleep(500);
    if(IsWindowVisible(score)) return failed(18, "close the Score dialog");
    puts("Saved Return to Proxycon result through the original 3DMark06 UI");
    return PostMessageA(main_window, WM_CLOSE, 0, 0) ? 0 : failed(19, "close the benchmark");
}

int main(int argc, char **argv)
{
    return argc == 2 && !strcmp(argv[1], "save") ? save_result() : run_gt1();
}
