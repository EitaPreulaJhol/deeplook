/*
 * Monitor de API do sandbox (docs/sandbox). Uma DLL carregada na amostra antes da primeira instrucao
 * dela, e nos processos que ela cria ou em que injeta. Registra o que o Sysmon nao ve: o texto antes
 * de cifrar, a leitura de arquivos e chaves, teclado e area de transferencia, checagens de maquina
 * virtual e de idioma, e a chamada que parte de memoria sem arquivo (codigo injetado).
 *
 * Nada e bloqueado nem alterado: cada gancho chama a funcao original e anota. Os ganchos sao do
 * MinHook (minhook/, licenca BSD). O registro sai em <pasta da DLL>\<pid>.log, uma linha JSON por
 * chamada, com teto por funcao: um programa em laco nao enche o disco nem para.
 *
 * So entram as chamadas do proprio programa: as que uma DLL do Windows faz por conta propria sao
 * ignoradas, menos as de bibliotecas que falam em nome dele (C, .NET, motores de script).
 */
#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <windows.h>
#include <winternl.h>
#include <stdint.h>
#include <stdio.h>

#include "minhook/MinHook.h"

typedef ULONG_PTR W;
#define MAX_ARGS 13
#define LINE_MAX 4096
#define PREVIEW 512

typedef struct {
  const char *module; /* onde procurar; NULL = fim */
  const char *name;
  void *detour;
  void **original;
  /* Um caractere por argumento:
   * s ANSI, w Unicode, d numero, x hexadecimal, p protecao, H processo (vira o PID), k chave-raiz,
   * a sockaddr, G GUID, D DATA_BLOB (de saida), P privilegios, - ignora.
   * Bn buffer com o tamanho no argumento n; Ln tamanho em *(DWORD*)argumento n; R tamanho no retorno. */
  const char *format;
  char when;  /* B: le os argumentos antes de chamar; A: depois */
  LONG cap;   /* chamadas registradas por processo */
  LONG count;
  BOOL done;
} Hook;

static HMODULE self;
static HANDLE out = INVALID_HANDLE_VALUE;
static DWORD tls;
static WCHAR dir[MAX_PATH];
static WCHAR windows[MAX_PATH];
static CRITICAL_SECTION lock;
static LONG lines;
#define LINES_MAX 20000

/* Dentro de um gancho, as chamadas que ele mesmo provoca nao contam. */
static BOOL enter(void) {
  DWORD e = GetLastError();
  BOOL first = TlsGetValue(tls) == NULL;
  if (first) TlsSetValue(tls, (void *)1);
  SetLastError(e);
  return first;
}
static void leave(void) {
  DWORD e = GetLastError();
  TlsSetValue(tls, NULL);
  SetLastError(e);
}

/* ------------------------------------------------------------------ quem chamou */

typedef struct {
  void *base;
  BOOL system;
} Module;
static Module modules[256];
static LONG module_count;

static BOOL starts_with(const WCHAR *s, const WCHAR *p) {
  size_t n = lstrlenW(p);
  return CompareStringOrdinal(s, (int)n, p, (int)n, TRUE) == CSTR_EQUAL;
}

/* Bibliotecas do Windows que agem em nome do programa. */
static BOOL speaks_for_program(const WCHAR *path) {
  static const WCHAR *names[] = {L"msvcrt", L"ucrtbase", L"msvcp", L"vcruntime", L"mfc", L"clr", L"mscor",
                                 L"system.", L"vbscript", L"jscript", L"wshom", L"scrrun", L"msvbvm", L"mswsock", NULL};
  const WCHAR *base = path;
  for (const WCHAR *p = path; *p; p++)
    if (*p == L'\\') base = p + 1;
  for (int i = 0; names[i]; i++)
    if (starts_with(base, names[i])) return TRUE;
  return FALSE;
}

/* Quem compila enquanto roda (.NET, JavaScript, Java) executa de memoria sem arquivo o tempo todo: nesses
   processos, isso nao quer dizer codigo desempacotado nem injetado (o PowerShell inteiro seria um). */
static BOOL compiles_at_run_time(void) {
  static const WCHAR *names[] = {L"clr.dll", L"coreclr.dll", L"mscorwks.dll", L"jscript9.dll", L"chakra.dll", L"jvm.dll", NULL};
  static volatile LONG known;
  if (known) return TRUE;
  for (int i = 0; names[i]; i++)
    if (GetModuleHandleW(names[i])) return InterlockedExchange(&known, 1), TRUE;
  return FALSE;
}

/* 0 = ignora (o Windows por conta propria), 1 = o programa, 2 = memoria sem arquivo. */
static int caller_kind(void *address) {
  MEMORY_BASIC_INFORMATION m;
  if (!VirtualQuery(address, &m, sizeof m)) return 1;
  if (m.Type != MEM_IMAGE) return compiles_at_run_time() ? 1 : 2;
  LONG n = module_count;
  for (LONG i = 0; i < n && i < 256; i++)
    if (modules[i].base == m.AllocationBase) return modules[i].system ? 0 : 1;
  WCHAR path[MAX_PATH];
  BOOL system = FALSE;
  if (m.AllocationBase == (void *)self) system = TRUE;
  else if (GetModuleFileNameW((HMODULE)m.AllocationBase, path, MAX_PATH))
    system = starts_with(path, windows) && m.AllocationBase != (void *)GetModuleHandleW(NULL) && !speaks_for_program(path);
  LONG at = InterlockedIncrement(&module_count) - 1;
  if (at < 256) {
    modules[at].system = system;
    modules[at].base = m.AllocationBase;
  }
  return system ? 0 : 1;
}

/* ------------------------------------------------------------------ linha JSON */

typedef struct {
  char text[LINE_MAX];
  int n;
} Line;

static void put(Line *l, const char *s) {
  while (*s && l->n < LINE_MAX - 8) l->text[l->n++] = *s++;
}
static void put_u64(Line *l, unsigned long long v, int base) {
  char b[24];
  int i = 24;
  b[--i] = 0;
  do {
    b[--i] = "0123456789abcdef"[v % base];
    v /= base;
  } while (v);
  put(l, b + i);
}
static void put_char(Line *l, char c) {
  char b[2] = {c, 0};
  if (c == '"' || c == '\\') put(l, "\\");
  if ((unsigned char)c < 0x20) put(l, " ");
  else put(l, b);
}
static BOOL readable(const void *p, size_t n) {
  if (!p) return FALSE;
  MEMORY_BASIC_INFORMATION m;
  if (!VirtualQuery(p, &m, sizeof m) || m.State != MEM_COMMIT) return FALSE;
  if (m.Protect & (PAGE_NOACCESS | PAGE_GUARD)) return FALSE;
  return (const char *)p + n <= (const char *)m.BaseAddress + m.RegionSize;
}
static size_t room(const void *p) {
  MEMORY_BASIC_INFORMATION m;
  if (!p || !VirtualQuery(p, &m, sizeof m) || m.State != MEM_COMMIT || (m.Protect & (PAGE_NOACCESS | PAGE_GUARD))) return 0;
  return (const char *)m.BaseAddress + m.RegionSize - (const char *)p;
}
static void put_wide(Line *l, const WCHAR *s, int max) {
  char u[1600];
  int len = 0;
  size_t space = room(s) / sizeof(WCHAR);
  while (len < max && (size_t)len < space && s[len]) len++;
  int n = WideCharToMultiByte(CP_UTF8, 0, s, len, u, sizeof u - 1, NULL, NULL);
  for (int i = 0; i < n; i++) put_char(l, u[i]);
}
static void put_ansi(Line *l, const char *s, int max) {
  WCHAR w[512];
  int len = 0;
  size_t space = room(s);
  while (len < max && len < 511 && (size_t)len < space && s[len]) len++;
  int n = MultiByteToWideChar(CP_ACP, 0, s, len, w, 511);
  w[n > 0 ? n : 0] = 0;
  put_wide(l, w, 511);
}
static void put_bytes(Line *l, const void *p, size_t n) {
  static const char hex[] = "0123456789abcdef";
  size_t space = room(p);
  if (n > space) n = space;
  put(l, "{\"n\":");
  put_u64(l, n, 10);
  put(l, ",\"x\":\"");
  for (size_t i = 0; i < n && i < PREVIEW; i++) {
    unsigned char c = ((const unsigned char *)p)[i];
    char b[3] = {hex[c >> 4], hex[c & 15], 0};
    put(l, b);
  }
  put(l, "\"}");
}

static BOOL is_atom(W v) { return v < 0x10000; }

static void put_args(Line *l, const Hook *h, const W *a, W r) {
  const char *f = h->format;
  BOOL first = TRUE;
  for (int i = 0; *f && i < MAX_ARGS; i++, f++) {
    char c = *f;
    if (c == '-') continue;
    if (!first) put(l, ",");
    first = FALSE;
    switch (c) {
      case 's':
      case 'w':
        if (is_atom(a[i])) {
          put_u64(l, a[i], 10);
          break;
        }
        put(l, "\"");
        if (c == 's') put_ansi(l, (const char *)a[i], 400);
        else put_wide(l, (const WCHAR *)a[i], 400);
        put(l, "\"");
        break;
      case 'd':
        put_u64(l, (DWORD)a[i], 10);
        break;
      case 'p':
      case 'x':
        put(l, "\"0x");
        put_u64(l, c == 'p' ? (DWORD)a[i] : a[i], 16);
        put(l, "\"");
        break;
      case 'H':
        put(l, "\"pid:");
        put_u64(l, (HANDLE)a[i] == GetCurrentProcess() ? GetCurrentProcessId() : GetProcessId((HANDLE)a[i]), 10);
        put(l, "\"");
        break;
      case 'k': {
        static const char *roots[] = {"HKCR", "HKCU", "HKLM", "HKU"};
        DWORD k = (DWORD)a[i];
        put(l, "\"");
        if (k >= 0x80000000 && k <= 0x80000003) put(l, roots[k - 0x80000000]);
        else put(l, "?");
        put(l, "\"");
        break;
      }
      case 'a': {
        const struct sockaddr_in *s = (const struct sockaddr_in *)a[i];
        put(l, "\"");
        if (readable(s, sizeof *s) && s->sin_family == AF_INET) {
          const unsigned char *b = (const unsigned char *)&s->sin_addr;
          for (int j = 0; j < 4; j++) {
            if (j) put(l, ".");
            put_u64(l, b[j], 10);
          }
          put(l, ":");
          put_u64(l, (unsigned short)((s->sin_port >> 8) | (s->sin_port << 8)), 10);
        } else put(l, "?");
        put(l, "\"");
        break;
      }
      case 'G': {
        const GUID *g = (const GUID *)a[i];
        char b[48] = "?";
        if (readable(g, sizeof *g))
          wsprintfA(b, "{%08lX-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X}", g->Data1, g->Data2, g->Data3, g->Data4[0], g->Data4[1],
                    g->Data4[2], g->Data4[3], g->Data4[4], g->Data4[5], g->Data4[6], g->Data4[7]);
        put(l, "\"");
        put(l, b);
        put(l, "\"");
        break;
      }
      case 'P': {
        const TOKEN_PRIVILEGES *t = (const TOKEN_PRIVILEGES *)a[i];
        WCHAR name[64] = L"?";
        DWORD n = 64;
        if (readable(t, sizeof *t) && t->PrivilegeCount) {
          LUID id = t->Privileges[0].Luid;
          LookupPrivilegeNameW(NULL, &id, name, &n);
        }
        put(l, "\"");
        put_wide(l, name, 64);
        put(l, "\"");
        break;
      }
      case 'D': {
        const struct {
          DWORD n;
          BYTE *p;
        } *b = (const void *)a[i];
        if (r && readable(b, sizeof *b)) put_bytes(l, b->p, b->n);
        else put(l, "null");
        break;
      }
      case 'R':
        if ((int)r > 0) put_bytes(l, (void *)a[i], (int)r);
        else put(l, "null");
        break;
      case 'B':
        put_bytes(l, (void *)a[i], (DWORD)a[*++f - '0']);
        break;
      case 'L': {
        const DWORD *n = (const DWORD *)a[*++f - '0'];
        if (readable(n, 4)) put_bytes(l, (void *)a[i], *n);
        else put(l, "null");
        break;
      }
      default:
        put(l, "null");
    }
  }
}

static void write_line(Line *l) {
  if (InterlockedIncrement(&lines) > LINES_MAX) return;
  put(l, "}\n");
  /* O fim da linha vale mesmo se o texto encheu. */
  if (l->text[l->n - 1] != '\n') l->text[l->n++] = '\n';
  DWORD done;
  WriteFile(out, l->text, l->n, &done, NULL);
}

static void begin(Line *l, const char *name, int kind) {
  FILETIME t;
  GetSystemTimeAsFileTime(&t);
  unsigned long long ms = (((unsigned long long)t.dwHighDateTime << 32) | t.dwLowDateTime) / 10000 - 11644473600000ULL;
  l->n = 0;
  put(l, "{\"t\":");
  put_u64(l, ms, 10);
  put(l, ",\"i\":");
  put_u64(l, GetCurrentThreadId(), 10);
  if (kind == 2) put(l, ",\"m\":1");
  put(l, ",\"a\":\"");
  put(l, name);
  put(l, "\"");
}

/* ------------------------------------------------------------------ filtros */

/* O que so interessa em alguns casos: devolve FALSE para nao registrar. */
static BOOL wanted(const Hook *h, const W *a) {
  const char *n = h->name;
#define EXECUTABLE(p) ((p) & (PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY))
  if (!lstrcmpA(n, "VirtualAlloc")) return EXECUTABLE((DWORD)a[3]) != 0;
  if (!lstrcmpA(n, "VirtualProtect")) return EXECUTABLE((DWORD)a[2]) != 0;
  if (!lstrcmpA(n, "NtQueryInformationProcess")) return a[1] == 7 || a[1] == 0x1e || a[1] == 0x1f;
  if (!lstrcmpA(n, "Sleep") || !lstrcmpA(n, "SleepEx")) return (DWORD)a[0] >= 1000;
  if (!lstrcmpA(n, "WriteProcessMemory") || !lstrcmpA(n, "CreateRemoteThread") || !lstrcmpA(n, "CreateRemoteThreadEx"))
    return GetProcessId((HANDLE)a[0]) != GetCurrentProcessId();
  return TRUE;
}

/* ------------------------------------------------------------------ ganchos genericos */

typedef W(WINAPI *F0)(void);
typedef W(WINAPI *F1)(W);
typedef W(WINAPI *F2)(W, W);
typedef W(WINAPI *F3)(W, W, W);
typedef W(WINAPI *F4)(W, W, W, W);
typedef W(WINAPI *F5)(W, W, W, W, W);
typedef W(WINAPI *F6)(W, W, W, W, W, W);
typedef W(WINAPI *F7)(W, W, W, W, W, W, W);
typedef W(WINAPI *F8)(W, W, W, W, W, W, W, W);
typedef W(WINAPI *F9)(W, W, W, W, W, W, W, W, W);
typedef W(WINAPI *F10)(W, W, W, W, W, W, W, W, W, W);
typedef W(WINAPI *F13)(W, W, W, W, W, W, W, W, W, W, W, W, W);

static void follow(DWORD pid);

typedef struct {
  BOOL on;
  Line line;
} Call;

static void before(Call *c, Hook *h, const W *a, void *ret) {
  c->on = FALSE;
  if (!enter()) return;
  int kind = caller_kind(ret);
  if (!kind || !wanted(h, a)) {
    leave();
    return;
  }
  LONG n = InterlockedIncrement(&h->count);
  if (n > h->cap) {
    leave();
    return;
  }
  c->on = TRUE;
  begin(&c->line, h->name, kind);
  if (n == h->cap) put(&c->line, ",\"last\":1");
  if (h->when == 'B') {
    put(&c->line, ",\"g\":[");
    put_args(&c->line, h, a, 0);
    put(&c->line, "]");
  }
  /* O codigo que vai para outro processo leva o monitor junto. */
  if (!lstrcmpA(h->name, "WriteProcessMemory")) follow(GetProcessId((HANDLE)a[0]));
}

static void after(Call *c, Hook *h, const W *a, W r) {
  if (!c->on) return;
  DWORD e = GetLastError();
  if (h->when == 'A') {
    put(&c->line, ",\"g\":[");
    put_args(&c->line, h, a, r);
    put(&c->line, "]");
  }
  put(&c->line, ",\"r\":");
  put_u64(&c->line, r, 10);
  write_line(&c->line);
  leave();
  SetLastError(e);
}

#define P1 W a0
#define P2 P1, W a1
#define P3 P2, W a2
#define P4 P3, W a3
#define P5 P4, W a4
#define P6 P5, W a5
#define P7 P6, W a6
#define P8 P7, W a7
#define P9 P8, W a8
#define P10 P9, W a9
#define P13 P10, W a10, W a11, W a12
#define A1 a0
#define A2 A1, a1
#define A3 A2, a2
#define A4 A3, a3
#define A5 A4, a4
#define A6 A5, a5
#define A7 A6, a6
#define A8 A7, a7
#define A9 A8, a8
#define A10 A9, a9
#define A13 A10, a10, a11, a12

enum {
#define X(module, name, n, format, when, cap) ID_##name,
#define X0(module, name, format, when, cap) ID_##name,
#include "hooks.h"
#undef X
#undef X0
  HOOKS
};
static void *originals[HOOKS];
static Hook hooks[];

#define X(module, name, n, format, when, cap)                    \
  static W WINAPI on_##name(P##n) {                              \
    W a[MAX_ARGS] = {A##n};                                      \
    Call c;                                                      \
    before(&c, &hooks[ID_##name], a, __builtin_return_address(0)); \
    W r = ((F##n)originals[ID_##name])(A##n);                    \
    after(&c, &hooks[ID_##name], a, r);                          \
    return r;                                                    \
  }
#define X0(module, name, format, when, cap)                      \
  static W WINAPI on_##name(void) {                              \
    W a[MAX_ARGS] = {0};                                         \
    Call c;                                                      \
    before(&c, &hooks[ID_##name], a, __builtin_return_address(0)); \
    W r = ((F0)originals[ID_##name])();                          \
    after(&c, &hooks[ID_##name], a, r);                          \
    return r;                                                    \
  }
#include "hooks.h"
#undef X
#undef X0

static Hook hooks[] = {
#define X(module, name, n, format, when, cap) {module, #name, on_##name, &originals[ID_##name], format, when, cap, 0, FALSE},
#define X0(module, name, format, when, cap) {module, #name, on_##name, &originals[ID_##name], format, when, cap, 0, FALSE},
#include "hooks.h"
#undef X
#undef X0
};

/* Liga os ganchos dos modulos ja carregados; chamado de novo a cada DLL que entra. */
static void install(void) {
  BOOL any = FALSE;
  EnterCriticalSection(&lock);
  for (int i = 0; i < HOOKS; i++) {
    Hook *h = &hooks[i];
    if (h->done) continue;
    HMODULE m = GetModuleHandleA(h->module);
    /* As funcoes do kernel32 e do advapi32 moram no kernelbase, quando ele as tem. */
    void *target = m ? (void *)GetProcAddress(m, h->name) : NULL;
    if (m && (!lstrcmpA(h->module, "kernel32") || !lstrcmpA(h->module, "advapi32"))) {
      HMODULE base = GetModuleHandleA("kernelbase");
      void *t = base ? (void *)GetProcAddress(base, h->name) : NULL;
      if (t) target = t;
    }
    if (!target) continue;
    h->done = TRUE;
    if (MH_CreateHook(target, h->detour, h->original) == MH_OK && MH_QueueEnableHook(target) == MH_OK) any = TRUE;
  }
  if (any) MH_ApplyQueued();
  LeaveCriticalSection(&lock);
}

static NTSTATUS(NTAPI *real_load)(PWSTR, PULONG, PUNICODE_STRING, PHANDLE);
static NTSTATUS NTAPI on_load(PWSTR path, PULONG flags, PUNICODE_STRING name, PHANDLE handle) {
  NTSTATUS s = real_load(path, flags, name, handle);
  if (s >= 0 && enter()) {
    install();
    leave();
  }
  return s;
}

/* ------------------------------------------------------------------ processos que ele cria */

static BOOL(WINAPI *real_create)(HANDLE, LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID, LPCWSTR,
                                 LPSTARTUPINFOW, LPPROCESS_INFORMATION, PHANDLE);

static BOOL same_bits(HANDLE p) {
  BOOL mine = FALSE, its = FALSE;
  IsWow64Process(GetCurrentProcess(), &mine);
  IsWow64Process(p, &its);
  return mine == its;
}

/* Num processo que ainda nao comecou, por uma APC na primeira thread; num que ja roda, por uma nova. */
static BOOL load_into(HANDLE p, HANDLE thread) {
  WCHAR path[MAX_PATH];
  GetModuleFileNameW(self, path, MAX_PATH);
  SIZE_T n = (lstrlenW(path) + 1) * sizeof(WCHAR);
  void *mem = VirtualAllocEx(p, NULL, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!mem) return FALSE;
  BOOL ok = FALSE;
  if (WriteProcessMemory(p, mem, path, n, NULL)) {
    FARPROC load = GetProcAddress(GetModuleHandleA("kernel32"), "LoadLibraryW");
    /* O nome fica na memoria dele: a APC so roda quando a thread comecar. */
    if (thread) return QueueUserAPC((PAPCFUNC)load, thread, (ULONG_PTR)mem) != 0;
    HANDLE t = CreateRemoteThread(p, NULL, 0, (LPTHREAD_START_ROUTINE)load, mem, 0, NULL);
    if (t) {
      ok = WaitForSingleObject(t, 5000) == WAIT_OBJECT_0;
      CloseHandle(t);
    }
  }
  if (ok) VirtualFreeEx(p, mem, 0, MEM_RELEASE);
  return ok;
}

/* Poe o monitor num processo; o de outra arquitetura vai pelo lancador dela. */
static void attach(HANDLE p, DWORD pid, HANDLE thread, DWORD tid) {
  if (same_bits(p)) {
    load_into(p, thread);
    return;
  }
  WCHAR cmd[MAX_PATH + 64];
  wsprintfW(cmd, L"\"%s\\wcm%d.exe\" /p %lu %lu", dir, sizeof(void *) == 8 ? 32 : 64, pid, tid);
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  if (!real_create(NULL, NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi, NULL)) return;
  WaitForSingleObject(pi.hProcess, 8000);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
}

static BOOL WINAPI on_create(HANDLE token, LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta, BOOL inherit,
                             DWORD flags, LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi, PHANDLE new_token) {
  if (!enter()) return real_create(token, app, cmd, pa, ta, inherit, flags, env, cwd, si, pi, new_token);
  Line l;
  begin(&l, "CreateProcessInternalW", caller_kind(__builtin_return_address(0)));
  put(&l, ",\"g\":[\"");
  if (app) put_wide(&l, app, 400);
  put(&l, "\",\"");
  if (cmd) put_wide(&l, cmd, 800);
  put(&l, "\",");
  put_u64(&l, flags, 10);
  put(&l, "]");
  BOOL ok = real_create(token, app, cmd, pa, ta, inherit, flags | CREATE_SUSPENDED, env, cwd, si, pi, new_token);
  DWORD e = GetLastError();
  if (ok && pi) {
    attach(pi->hProcess, pi->dwProcessId, pi->hThread, pi->dwThreadId);
    if (!(flags & CREATE_SUSPENDED)) ResumeThread(pi->hThread);
  }
  put(&l, ",\"r\":");
  put_u64(&l, ok && pi ? pi->dwProcessId : 0, 10);
  write_line(&l);
  leave();
  SetLastError(e);
  return ok;
}

/* Um processo que recebe codigo da amostra: uma vez cada um. */
static void follow(DWORD pid) {
  static DWORD seen[64];
  static LONG n;
  if (!pid || pid == GetCurrentProcessId()) return;
  for (LONG i = 0; i < n && i < 64; i++)
    if (seen[i] == pid) return;
  LONG at = InterlockedIncrement(&n) - 1;
  if (at >= 64) return;
  seen[at] = pid;
  HANDLE p = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, FALSE, pid);
  if (!p) return;
  attach(p, pid, NULL, 0);
  CloseHandle(p);
}

/* ------------------------------------------------------------------ entrada */

static void start(void) {
  WCHAR path[MAX_PATH];
  GetModuleFileNameW(self, dir, MAX_PATH);
  for (WCHAR *p = dir + lstrlenW(dir); p > dir; p--)
    if (*p == L'\\') {
      *p = 0;
      break;
    }
  GetWindowsDirectoryW(windows, MAX_PATH);
  lstrcatW(windows, L"\\");
  wsprintfW(path, L"%s\\%lu.log", dir, GetCurrentProcessId());
  out = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_ALWAYS, 0, NULL);
  if (out == INVALID_HANDLE_VALUE) return;
  tls = TlsAlloc();
  InitializeCriticalSection(&lock);
  Line l;
  begin(&l, "", 1);
  l.n -= 7; /* tira o ,"a":"" */
  WCHAR exe[MAX_PATH];
  GetModuleFileNameW(NULL, exe, MAX_PATH);
  put(&l, ",\"image\":\"");
  put_wide(&l, exe, MAX_PATH);
  put(&l, "\",\"bits\":");
  put_u64(&l, sizeof(void *) * 8, 10);
  write_line(&l);
  if (MH_Initialize() != MH_OK) return;
  install();
  HMODULE base = GetModuleHandleA("kernelbase");
  void *create = base ? (void *)GetProcAddress(base, "CreateProcessInternalW") : NULL;
  if (!create) create = (void *)GetProcAddress(GetModuleHandleA("kernel32"), "CreateProcessInternalW");
  if (create && MH_CreateHook(create, on_create, (void **)&real_create) == MH_OK) MH_EnableHook(create);
  void *load = (void *)GetProcAddress(GetModuleHandleA("ntdll"), "LdrLoadDll");
  if (load && MH_CreateHook(load, on_load, (void **)&real_load) == MH_OK) MH_EnableHook(load);
}

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID reserved) {
  (void)reserved;
  if (reason == DLL_PROCESS_ATTACH) {
    self = instance;
    DisableThreadLibraryCalls(instance);
    start();
  } else if (reason == DLL_PROCESS_DETACH && out != INVALID_HANDLE_VALUE) {
    /* O total das funcoes que passaram do teto. */
    if (enter()) {
      for (int i = 0; i < HOOKS; i++) {
        if (hooks[i].count <= hooks[i].cap) continue;
        Line l;
        begin(&l, hooks[i].name, 1);
        put(&l, ",\"total\":");
        put_u64(&l, hooks[i].count, 10);
        lines = 0;
        write_line(&l);
      }
      leave();
    }
  }
  return TRUE;
}
