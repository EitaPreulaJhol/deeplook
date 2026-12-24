/* Uma "amostra" para o teste do monitor (test/run.sh): faz, de proposito, um pouco do que malware faz. */
#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "filho")) {
    CreateMutexW(NULL, FALSE, L"Global\\FilhoDoTeste");
    Sleep(1500);
    return 0;
  }
  IsDebuggerPresent();
  CreateMutexA(NULL, FALSE, "Global\\BotDoTeste");
  CreateFileW(L"C:\\users\\a\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data", GENERIC_READ, 7, NULL, OPEN_EXISTING, 0, NULL);
  FILE *f = fopen("C:\\pela-crt.txt", "r");
  if (f) fclose(f);
  HKEY k;
  RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Oracle\\VirtualBox Guest Additions", 0, KEY_READ, &k);

  BCRYPT_ALG_HANDLE alg;
  BCRYPT_KEY_HANDLE key;
  UCHAR secret[16] = "chave-do-teste!", text[32] = "senha=\"s3gr3d0\"", data[64], back[64];
  ULONG n = 0, m = 0;
  UCHAR iv[16] = {0}, iv2[16] = {0};
  BCryptOpenAlgorithmProvider(&alg, L"AES", NULL, 0);
  BCryptGenerateSymmetricKey(alg, &key, NULL, 0, secret, 16, 0);
  BCryptEncrypt(key, text, 32, NULL, iv, 16, data, 64, &n, 0);
  BCryptDecrypt(key, data, n, NULL, iv2, 16, back, 64, &m, 0);

  WSADATA w;
  WSAStartup(0x202, &w);
  SOCKET s = socket(AF_INET, SOCK_STREAM, 0);
  u_long nb = 1;
  ioctlsocket(s, FIONBIO, &nb);
  struct sockaddr_in to = {AF_INET, htons(4444), {{{127, 0, 0, 9}}}, {0}};
  connect(s, (struct sockaddr *)&to, sizeof to);

  /* Codigo em memoria sem arquivo: um salto para o CreateMutexA, que ve o retorno para ca. */
  unsigned char *code = VirtualAlloc(NULL, 4096, MEM_COMMIT, PAGE_EXECUTE_READWRITE);
  void *fn = (void *)CreateMutexA;
  int i = 0;
#ifdef _WIN64
  memcpy(code + i, "\x48\x83\xec\x28\x48\xb8", 6), i += 6; /* sub rsp,28h; mov rax,fn */
  memcpy(code + i, &fn, 8), i += 8;
  memcpy(code + i, "\xff\xd0\x48\x83\xc4\x28\xc3", 7); /* call rax; add rsp,28h; ret */
  ((HANDLE(*)(void *, BOOL, const char *))code)(NULL, FALSE, "Global\\DaMemoria");
#else
  /* push [esp+0ch] tres vezes; mov eax,fn; call eax; ret */
  memcpy(code + i, "\xff\x74\x24\x0c\xff\x74\x24\x0c\xff\x74\x24\x0c\xb8", 13), i += 13;
  memcpy(code + i, &fn, 4), i += 4;
  memcpy(code + i, "\xff\xd0\xc3", 3);
  ((HANDLE(__cdecl *)(void *, BOOL, const char *))code)(NULL, FALSE, "Global\\DaMemoria");
#endif

  /* Um filho da outra arquitetura, e memoria gravada nele. */
  char cmd[300];
  snprintf(cmd, sizeof cmd, "%s filho", argv[1]);
  STARTUPINFOA si = {sizeof si};
  PROCESS_INFORMATION pi;
  if (CreateProcessA(NULL, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
    void *r = VirtualAllocEx(pi.hProcess, NULL, 4096, MEM_COMMIT, PAGE_EXECUTE_READWRITE);
    WriteProcessMemory(pi.hProcess, r, "MZfalso", 8, NULL);
    WaitForSingleObject(pi.hProcess, 10000);
  }
  for (i = 0; i < 700; i++) GetFileAttributesW(L"C:\\laco");
  puts("fim");
  return 0;
}
