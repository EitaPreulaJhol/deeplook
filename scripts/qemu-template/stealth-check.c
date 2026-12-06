/*
 * DeepLook stealth check (Windows x64, console).
 *
 * Roda dentro do guest e imprime os sinais que um malware/VM detector costuma olhar:
 * CPUID (bit/vendor de hypervisor e brand), SMBIOS, tabelas ACPI, dispositivos ACPI/PCI,
 * MAC, registro de BIOS/disco, servicos e processos de analise.
 *
 * Nao e um veredito: e um inventario para comparar antes/depois dos patches e do template.
 * Compile no host com scripts/qemu-template/build-stealth-check.sh (MinGW-w64).
 */
#define _WIN32_WINNT 0x0601
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <tlhelp32.h>
#include <intrin.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* FourCCs: RSMB e ACPI como DWORD (evita o aviso de multi-character do GCC). */
#define PROVIDER_RSMB 0x52534D42u
#define PROVIDER_ACPI 0x41435049u

static unsigned dword_le(const unsigned char *p) {
    return (unsigned)p[0] | ((unsigned)p[1] << 8) | ((unsigned)p[2] << 16) | ((unsigned)p[3] << 24);
}
static unsigned word_le(const unsigned char *p) {
    return (unsigned)p[0] | ((unsigned)p[1] << 8);
}

static void clean(char *s) {
    for (; *s; s++) if ((unsigned char)*s < 0x20 || (unsigned char)*s == 0x7f) *s = ' ';
}

/* String do SMBIOS: indice 1-based depois da area formatada. */
static const char *smbios_str(const unsigned char *table, unsigned len, unsigned index) {
    if (!index) return "";
    const unsigned char *p = table + len;
    for (unsigned i = 1; i < index; i++) {
        size_t n = strlen((const char *)p);
        p += n + 1;
        if (!*p) return "";
    }
    return (const char *)p;
}

static void print_smbios_string(const char *key, const unsigned char *table, unsigned len, unsigned off) {
    if (len <= off) return;
    const char *value = smbios_str(table, len, table[off]);
    char copy[256];
    snprintf(copy, sizeof(copy), "%s", value);
    clean(copy);
    printf("smbios_%s=%s\n", key, copy);
}

static void dump_smbios(void) {
    DWORD size = GetSystemFirmwareTable(PROVIDER_RSMB, 0, NULL, 0);
    if (!size) { printf("smbios=unavailable\n"); return; }
    unsigned char *buf = (unsigned char *)malloc(size);
    if (!buf) return;
    DWORD got = GetSystemFirmwareTable(PROVIDER_RSMB, 0, buf, size);
    if (!got) { free(buf); printf("smbios=unavailable\n"); return; }
    if (got < 8) { free(buf); printf("smbios=unavailable\n"); return; }
    /* RawSMBIOSData: 4 bytes de cabecalho + Length (DWORD) + a tabela. */
    unsigned smbios_len = dword_le(buf + 4);
    unsigned char *p = buf + 8;
    unsigned char *end = p + (smbios_len < got - 8 ? smbios_len : got - 8);
    while (p + 4 <= end) {
        unsigned type = p[0], len = p[1];
        if (len < 4) break;
        switch (type) {
        case 0:
            print_smbios_string("bios_vendor", p, len, 0x04);
            print_smbios_string("bios_version", p, len, 0x05);
            print_smbios_string("bios_date", p, len, 0x08);
            break;
        case 1:
            print_smbios_string("system_manufacturer", p, len, 0x04);
            print_smbios_string("system_product", p, len, 0x05);
            print_smbios_string("system_version", p, len, 0x06);
            print_smbios_string("system_serial", p, len, 0x07);
            print_smbios_string("system_sku", p, len, 0x19);
            print_smbios_string("system_family", p, len, 0x1a);
            if (len > 0x18) {
                printf("smbios_system_uuid=");
                for (int i = 0; i < 16; i++) printf("%02x", p[0x08 + i]);
                printf("\n");
            }
            break;
        case 2:
            print_smbios_string("board_manufacturer", p, len, 0x04);
            print_smbios_string("board_product", p, len, 0x05);
            print_smbios_string("board_version", p, len, 0x06);
            print_smbios_string("board_serial", p, len, 0x07);
            print_smbios_string("board_asset", p, len, 0x08);
            break;
        case 3:
            print_smbios_string("chassis_manufacturer", p, len, 0x04);
            print_smbios_string("chassis_version", p, len, 0x06);
            print_smbios_string("chassis_serial", p, len, 0x07);
            print_smbios_string("chassis_asset", p, len, 0x08);
            break;
        case 4:
            print_smbios_string("cpu_socket", p, len, 0x04);
            print_smbios_string("cpu_manufacturer", p, len, 0x07);
            print_smbios_string("cpu_version", p, len, 0x10);
            print_smbios_string("cpu_serial", p, len, 0x20);
            print_smbios_string("cpu_asset", p, len, 0x21);
            print_smbios_string("cpu_part", p, len, 0x22);
            if (len > 0x18) printf("smbios_cpu_max_speed=%u\n", word_le(p + 0x14));
            if (len > 0x18) printf("smbios_cpu_current_speed=%u\n", word_le(p + 0x16));
            break;
        case 17:
            print_smbios_string("dimm_locator", p, len, 0x10);
            print_smbios_string("dimm_bank", p, len, 0x11);
            print_smbios_string("dimm_manufacturer", p, len, 0x17);
            print_smbios_string("dimm_serial", p, len, 0x18);
            print_smbios_string("dimm_asset", p, len, 0x19);
            print_smbios_string("dimm_part", p, len, 0x1a);
            if (len > 0x16) printf("smbios_dimm_speed=%u\n", word_le(p + 0x15));
            break;
        default:
            break;
        }
        p += len;
        while (p + 1 < end && !(p[0] == 0 && p[1] == 0)) p++;
        p += 2;
    }
    free(buf);
}

static void dump_cpuid(void) {
    int regs[4];
    char vendor[13] = {0};
    __cpuid(regs, 0);
    memcpy(vendor, &regs[1], 4);
    memcpy(vendor + 4, &regs[3], 4);
    memcpy(vendor + 8, &regs[2], 4);
    printf("cpuid_vendor=%s\n", vendor);

    __cpuid(regs, 1);
    printf("cpuid_hypervisor_bit=%d\n", (regs[2] >> 31) & 1);

    __cpuid(regs, 0x40000000);
    char hv[13] = {0};
    memcpy(hv, &regs[1], 4);
    memcpy(hv + 4, &regs[2], 4);
    memcpy(hv + 8, &regs[3], 4);
    clean(hv);
    printf("cpuid_hypervisor_vendor=%s\n", hv);

    __cpuid(regs, 0x80000000);
    unsigned max = (unsigned)regs[0];
    char brand[49] = {0};
    if (max >= 0x80000004) {
        for (int i = 0; i < 3; i++) {
            __cpuid(regs, 0x80000002 + i);
            memcpy(brand + i * 16, regs, 16);
        }
        clean(brand);
        printf("cpuid_brand=%s\n", brand);
    }
}

static void dump_acpi(void) {
    UINT size = EnumSystemFirmwareTables(PROVIDER_ACPI, NULL, 0);
    if (!size) { printf("acpi=unavailable\n"); return; }
    DWORD *ids = (DWORD *)malloc(size);
    if (!ids) return;
    UINT got = EnumSystemFirmwareTables(PROVIDER_ACPI, ids, size);
    for (UINT i = 0; i + 4 <= got; i += 4) {
        DWORD id = ids[i / 4];
        DWORD len = GetSystemFirmwareTable(PROVIDER_ACPI, id, NULL, 0);
        if (!len) continue;
        unsigned char *buf = (unsigned char *)malloc(len);
        if (!buf) continue;
        DWORD read = GetSystemFirmwareTable(PROVIDER_ACPI, id, buf, len);
        if (read >= 36) {
            char sig[5] = {0}, oem[7] = {0}, table[9] = {0}, creator[5] = {0};
            memcpy(sig, buf, 4);
            memcpy(oem, buf + 10, 6);
            memcpy(table, buf + 16, 8);
            memcpy(creator, buf + 28, 4);
            printf("acpi_%s_oem_id=%s\n", sig, oem);
            printf("acpi_%s_table_id=%s\n", sig, table);
            printf("acpi_%s_creator_id=%s\n", sig, creator);
            printf("acpi_%s_oem_revision=%u\n", sig, dword_le(buf + 24));
        }
        free(buf);
    }
    free(ids);
}

static int contains_bytes(const unsigned char *buf, unsigned len, const char *needle) {
    size_t n = strlen(needle);
    if (n == 0 || len < n) return 0;
    for (unsigned i = 0; i + n <= len; i++) {
        if (!memcmp(buf + i, needle, n)) return 1;
    }
    return 0;
}

static void dump_acpi_blobs(void) {
    const char *names[] = {"DSDT", "SSDT", "FACP", "APIC", "MCFG", "WAET", "HPET", "FACS", "BERT", "BGRT"};
    for (unsigned i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
        DWORD id;
        memcpy(&id, names[i], 4);
        DWORD len = GetSystemFirmwareTable(PROVIDER_ACPI, id, NULL, 0);
        if (!len) continue;
        unsigned char *buf = (unsigned char *)malloc(len);
        if (!buf) continue;
        DWORD got = GetSystemFirmwareTable(PROVIDER_ACPI, id, buf, len);
        if (got >= 4) {
            printf("acpi_blob_%s_len=%lu\n", names[i], (unsigned long)got);
            printf("acpi_blob_%s_qemu0002=%d\n", names[i], contains_bytes(buf, got, "QEMU0002"));
            printf("acpi_blob_%s_bochs=%d\n", names[i], contains_bytes(buf, got, "BOCHS"));
            printf("acpi_blob_%s_bxpc=%d\n", names[i], contains_bytes(buf, got, "BXPC"));
            printf("acpi_blob_%s_ven1234=%d\n", names[i], contains_bytes(buf, got, "VEN_1234"));
        }
        free(buf);
    }
}

static void dump_registry(void) {
    HKEY key;
    if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, "HARDWARE\\DESCRIPTION\\System\\BIOS", 0, KEY_READ, &key) == ERROR_SUCCESS) {
        const char *names[] = {"BaseBoardManufacturer", "BaseBoardProduct", "BaseBoardVersion",
                               "SystemManufacturer", "SystemProductName", "SystemVersion",
                               "BIOSVendor", "BIOSVersion", "BIOSReleaseDate", "SystemBiosVersion",
                               "VideoBiosVersion"};
        for (unsigned i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
            char value[512];
            DWORD len = sizeof(value), type = 0;
            if (RegQueryValueExA(key, names[i], NULL, &type, (BYTE *)value, &len) == ERROR_SUCCESS && len) {
                value[sizeof(value) - 1] = 0;
                clean(value);
                printf("bios_reg_%s=%s\n", names[i], value);
            }
        }
        RegCloseKey(key);
    }

    if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Control\\SystemInformation", 0, KEY_READ, &key) == ERROR_SUCCESS) {
        const char *names[] = {"SystemManufacturer", "SystemProductName", "BIOSVersion", "BIOSReleaseDate"};
        for (unsigned i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
            char value[512];
            DWORD len = sizeof(value), type = 0;
            if (RegQueryValueExA(key, names[i], NULL, &type, (BYTE *)value, &len) == ERROR_SUCCESS && len) {
                value[sizeof(value) - 1] = 0;
                clean(value);
                printf("sysinfo_%s=%s\n", names[i], value);
            }
        }
        RegCloseKey(key);
    }

    if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Services\\Disk\\Enum", 0, KEY_READ, &key) == ERROR_SUCCESS) {
        for (DWORD i = 0; i < 16; i++) {
            char name[32];
            snprintf(name, sizeof(name), "%lu", (unsigned long)i);
            char value[512];
            DWORD len = sizeof(value), type = 0;
            if (RegQueryValueExA(key, name, NULL, &type, (BYTE *)value, &len) == ERROR_SUCCESS && len) {
                value[sizeof(value) - 1] = 0;
                clean(value);
                printf("disk_enum_%lu=%s\n", (unsigned long)i, value);
            }
        }
        RegCloseKey(key);
    }

    const char *roots[] = {"SYSTEM\\CurrentControlSet\\Enum\\ACPI", "SYSTEM\\CurrentControlSet\\Enum\\PCI"};
    for (unsigned r = 0; r < 2; r++) {
        if (RegOpenKeyExA(HKEY_LOCAL_MACHINE, roots[r], 0, KEY_READ, &key) != ERROR_SUCCESS) continue;
        for (DWORD i = 0;; i++) {
            char name[512];
            DWORD len = sizeof(name);
            if (RegEnumKeyExA(key, i, name, &len, NULL, NULL, NULL, NULL) != ERROR_SUCCESS) break;
            if (r == 0 || strstr(name, "VEN_1AF4") || strstr(name, "VEN_1234") ||
                strstr(name, "VEN_1B36") || strstr(name, "VEN_8086&DEV_1912") ||
                strstr(name, "QEMU")) {
                printf("%s_%s=present\n", r == 0 ? "acpi_enum" : "pci_enum", name);
            }
        }
        RegCloseKey(key);
    }
}

static void dump_mac(void) {
    ULONG size = 0;
    GetAdaptersAddresses(AF_UNSPEC, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, NULL, &size);
    if (!size) return;
    IP_ADAPTER_ADDRESSES *buf = (IP_ADAPTER_ADDRESSES *)malloc(size);
    if (!buf) return;
    if (GetAdaptersAddresses(AF_UNSPEC, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &size) == NO_ERROR) {
        for (IP_ADAPTER_ADDRESSES *a = buf; a; a = a->Next) {
            if (a->PhysicalAddressLength == 6) {
                printf("mac_%lu=", (unsigned long)a->IfIndex);
                for (int i = 0; i < 6; i++) printf("%s%02X", i ? ":" : "", a->PhysicalAddress[i]);
                printf("\n");
            }
        }
    }
    free(buf);
}

static int cmp_u64(const void *a, const void *b) {
    unsigned long long x = *(const unsigned long long *)a, y = *(const unsigned long long *)b;
    return x < y ? -1 : x > y ? 1 : 0;
}

static void dump_timing(void) {
    enum { RUNS = 200 };
    unsigned long long cpuid[RUNS], plain[RUNS];
    int regs[4];
    for (int i = 0; i < RUNS; i++) {
        unsigned long long a = __rdtsc();
        __cpuid(regs, 0);
        unsigned long long b = __rdtsc();
        cpuid[i] = b - a;
        a = __rdtsc();
        b = __rdtsc();
        plain[i] = b - a;
    }
    qsort(cpuid, RUNS, sizeof(cpuid[0]), cmp_u64);
    qsort(plain, RUNS, sizeof(plain[0]), cmp_u64);
    printf("timing_rdtsc_cpuid_min=%llu\n", cpuid[0]);
    printf("timing_rdtsc_cpuid_median=%llu\n", cpuid[RUNS / 2]);
    printf("timing_rdtsc_cpuid_max=%llu\n", cpuid[RUNS - 1]);
    printf("timing_rdtsc_plain_median=%llu\n", plain[RUNS / 2]);
}

static void dump_services_processes(void) {
    SC_HANDLE scm = OpenSCManagerA(NULL, NULL, SC_MANAGER_CONNECT);
    if (scm) {
        const char *names[] = {"qemu-ga", "Sysmon64", "SysmonDrv"};
        for (unsigned i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
            SC_HANDLE svc = OpenServiceA(scm, names[i], SERVICE_QUERY_STATUS);
            printf("service_%s=%s\n", names[i], svc ? "present" : "absent");
            if (svc) CloseServiceHandle(svc);
        }
        CloseServiceHandle(scm);
    }

    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32 pe;
        pe.dwSize = sizeof(pe);
        if (Process32First(snap, &pe)) {
            do {
                const char *n = pe.szExeFile;
                if (!_stricmp(n, "qemu-ga.exe") || !_stricmp(n, "Sysmon64.exe") ||
                    !_stricmp(n, "Sysmon.exe") || !_stricmp(n, "procmon.exe") ||
                    !_stricmp(n, "procexp.exe") || !_stricmp(n, "x64dbg.exe") ||
                    !_stricmp(n, "wireshark.exe") || !_stricmp(n, "regshot.exe")) {
                    printf("process_%s=present\n", n);
                }
            } while (Process32Next(snap, &pe));
        }
        CloseHandle(snap);
    }
}

int main(void) {
    printf("deeplook_stealth_check=1\n");
    char computer[256] = {0};
    DWORD len = sizeof(computer);
    GetComputerNameA(computer, &len);
    printf("computer=%s\n", computer);
    dump_cpuid();
    dump_smbios();
    dump_acpi();
    dump_acpi_blobs();
    dump_registry();
    dump_mac();
    dump_timing();
    dump_services_processes();
    return 0;
}
