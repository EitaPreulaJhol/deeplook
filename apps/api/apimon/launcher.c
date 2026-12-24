/*
 * Lancador do monitor (monitor.c). Sem console e sem dependencias alem do Windows.
 *
 *   wcm64.exe <linha de comando>   abre o programa ja com o monitor, antes da primeira instrucao dele
 *   wcm64.exe /p <pid> <tid>       poe o monitor num processo da mesma arquitetura: por uma APC na
 *                                  thread <tid>, ainda suspensa, ou (0) por uma thread nova
 *
 * Um programa de 32 bits aberto pelo de 64 passa pelo wcm32.exe, e vice-versa.
 */
#define _WIN32_WINNT 0x0A00
#include <windows.h>

static WCHAR dir[MAX_PATH];

/* Num processo que ainda nao comecou, uma APC na primeira thread roda antes do programa dele. Uma thread
   remota faria o mesmo, mas o Sysmon a registraria como injecao da amostra. */
static BOOL load_into(HANDLE p, HANDLE thread) {
  WCHAR path[MAX_PATH];
  wsprintfW(path, L"%s\\wcm%d.dll", dir, (int)sizeof(void *) * 8);
  SIZE_T n = (lstrlenW(path) + 1) * sizeof(WCHAR);
  void *mem = VirtualAllocEx(p, NULL, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!mem || !WriteProcessMemory(p, mem, path, n, NULL)) return FALSE;
  FARPROC load = GetProcAddress(GetModuleHandleW(L"kernel32"), "LoadLibraryW");
  if (thread) return QueueUserAPC((PAPCFUNC)load, thread, (ULONG_PTR)mem) != 0;
  HANDLE t = CreateRemoteThread(p, NULL, 0, (LPTHREAD_START_ROUTINE)load, mem, 0, NULL);
  if (!t) return FALSE;
  DWORD base = 0;
  if (WaitForSingleObject(t, 10000) == WAIT_OBJECT_0) GetExitCodeThread(t, &base);
  CloseHandle(t);
  return base != 0;
}

static BOOL same_bits(HANDLE p) {
  BOOL mine = FALSE, its = FALSE;
  IsWow64Process(GetCurrentProcess(), &mine);
  IsWow64Process(p, &its);
  return mine == its;
}

static BOOL inject(HANDLE p, DWORD pid, HANDLE thread, DWORD tid) {
  if (same_bits(p)) return load_into(p, thread);
  WCHAR cmd[MAX_PATH + 64];
  wsprintfW(cmd, L"\"%s\\wcm%d.exe\" /p %lu %lu", dir, sizeof(void *) == 8 ? 32 : 64, pid, tid);
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  if (!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return FALSE;
  DWORD code = 1;
  WaitForSingleObject(pi.hProcess, 15000);
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  return code == 0;
}

/* O que vem depois do proprio nome na linha de comando, como veio. */
static WCHAR *rest(WCHAR *s) {
  if (*s == L'"') {
    for (s++; *s && *s != L'"'; s++) {}
    if (*s) s++;
  } else {
    while (*s && *s != L' ') s++;
  }
  while (*s == L' ') s++;
  return s;
}

int WINAPI WinMain(HINSTANCE instance, HINSTANCE previous, LPSTR line, int show) {
  (void)instance, (void)previous, (void)line, (void)show;
  GetModuleFileNameW(NULL, dir, MAX_PATH);
  for (WCHAR *p = dir + lstrlenW(dir); p > dir; p--)
    if (*p == L'\\') {
      *p = 0;
      break;
    }
  WCHAR *cmd = rest(GetCommandLineW());
  if (cmd[0] == L'/' && cmd[1] == L'p') {
    DWORD id[2] = {0, 0};
    int i = 0;
    for (WCHAR *p = cmd + 3; *p && i < 2; p++) {
      if (*p >= L'0' && *p <= L'9') id[i] = id[i] * 10 + (*p - L'0');
      else i++;
    }
    HANDLE p = OpenProcess(PROCESS_ALL_ACCESS, FALSE, id[0]);
    HANDLE t = id[1] ? OpenThread(THREAD_SET_CONTEXT, FALSE, id[1]) : NULL;
    return p && (t || !id[1]) && load_into(p, t) ? 0 : 1;
  }
  if (!*cmd) return 2;
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  if (!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_SUSPENDED, NULL, NULL, &si, &pi)) return 3;
  /* Sem o monitor, a amostra roda do mesmo jeito: melhor a execucao sem ele do que nenhuma. */
  BOOL ok = inject(pi.hProcess, pi.dwProcessId, pi.hThread, pi.dwThreadId);
  ResumeThread(pi.hThread);
  return ok ? 0 : 4;
}
