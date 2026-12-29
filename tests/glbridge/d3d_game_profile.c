/* Apply the XP test's display setting to the RAM overlay only. */
#include <windows.h>
#include <shlobj.h>
#include <stdio.h>

int main(void)
{
    char documents[MAX_PATH], path[MAX_PATH];
    if (FAILED(SHGetFolderPathA(NULL, CSIDL_PERSONAL, NULL, 0, documents))) return 1;
    int n = snprintf(path, sizeof(path), "%s\\My Games\\Oblivion\\Oblivion.ini", documents);
    if (n < 0 || n >= MAX_PATH) return 1;
    if (!CopyFileA("Oblivion_default.ini", path, TRUE) && GetLastError() != ERROR_FILE_EXISTS) return 1;
    if (!WritePrivateProfileStringA("BlurShaderHDR", "bDoHighDynamicRange", "0", path)) return 1;
    return GetPrivateProfileIntA("BlurShaderHDR", "bDoHighDynamicRange", 1, path) != 0;
}
