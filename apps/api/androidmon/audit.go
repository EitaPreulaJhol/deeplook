package main

import (
	"encoding/binary"
	"encoding/hex"
	"net/netip"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// A auditoria do kernel, direto pelo netlink: o Android nao traz o auditd, e o logd so repassa o que e
// do SELinux. O coletor pede as regras, so para os aplicativos (uid >= 10000), e le a copia que o
// kernel publica para qualquer interessado, sem tomar o lugar do logd.

const (
	netlinkAudit = 9
	auditSet     = 1001
	auditAddRule = 1011

	typeSyscall  = 1300
	typePath     = 1302
	typeSockaddr = 1306
	typeCwd      = 1307
	typeExecve   = 1309
	typeEOE      = 1320

	fieldUID     = 1
	fieldArch    = 11
	fieldSuccess = 104
	fieldArg0    = 200
	fieldKey     = 210
	opEqual      = 0x40000000
	opAtLeast    = 0x60000000
	opMask       = 0x08000000

	archX64 = 0xC000003E
	archX86 = 0x40000003

	// Os aplicativos comecam aqui; abaixo, e o proprio Android.
	firstApp = 10000
	oCreat   = 0x40
)

type field struct{ id, op, value uint32 }

// rule monta um struct audit_rule_data: sempre, na saida da chamada.
func rule(arch uint32, calls []uint32, key string, extra ...field) []byte {
	fields := append([]field{{fieldArch, opEqual, arch}, {fieldUID, opAtLeast, firstApp}}, extra...)
	fields = append(fields, field{fieldKey, opEqual, uint32(len(key))})
	b := make([]byte, 0, 1100)
	u32 := func(v uint32) { b = binary.NativeEndian.AppendUint32(b, v) }
	u32(4) // AUDIT_FILTER_EXIT
	u32(2) // AUDIT_ALWAYS
	u32(uint32(len(fields)))
	var mask [64]uint32
	for _, c := range calls {
		mask[c/32] |= 1 << (c % 32)
	}
	for _, m := range mask {
		u32(m)
	}
	for _, pick := range []func(field) uint32{
		func(f field) uint32 { return f.id },
		func(f field) uint32 { return f.value },
		func(f field) uint32 { return f.op },
	} {
		for i := 0; i < 64; i++ {
			if i < len(fields) {
				u32(pick(fields[i]))
			} else {
				u32(0)
			}
		}
	}
	u32(uint32(len(key)))
	return append(b, key...)
}

func rules() [][]byte {
	ok := field{fieldSuccess, opEqual, 1}
	creates := func(arg uint32) field { return field{fieldArg0 + arg, opMask, oCreat} }
	return [][]byte{
		rule(archX64, []uint32{56, 57, 58, 435}, "pr"),
		rule(archX86, []uint32{2, 120, 190, 435}, "pr"),
		rule(archX64, []uint32{59, 322}, "ex", ok),
		rule(archX86, []uint32{11, 358}, "ex", ok),
		rule(archX64, []uint32{42}, "ne"),
		rule(archX86, []uint32{102, 362}, "ne"),
		rule(archX64, []uint32{257}, "fi", ok, creates(2)),
		rule(archX64, []uint32{2}, "fi", ok, creates(1)),
		rule(archX64, []uint32{82, 85, 264, 316}, "fi", ok),
		rule(archX86, []uint32{295}, "fi", ok, creates(2)),
		rule(archX86, []uint32{5}, "fi", ok, creates(1)),
		rule(archX86, []uint32{8, 38, 302, 353}, "fi", ok),
		rule(archX64, []uint32{87, 263}, "rm", ok),
		rule(archX86, []uint32{10, 301}, "rm", ok),
	}
}

func message(kind uint16, body []byte, seq uint32) []byte {
	b := make([]byte, syscall.NLMSG_HDRLEN, syscall.NLMSG_HDRLEN+len(body)+4)
	binary.NativeEndian.PutUint32(b, uint32(syscall.NLMSG_HDRLEN+len(body)))
	binary.NativeEndian.PutUint16(b[4:], kind)
	binary.NativeEndian.PutUint16(b[6:], syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
	binary.NativeEndian.PutUint32(b[8:], seq)
	b = append(b, body...)
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

// auditStatus e a struct audit_status: mascara, ligado, falha, pid, taxa, fila, perdidos, na fila, recursos,
// espera. Sem limite de taxa (o Android poe 5 por segundo, e o resto se perde) e sem espera: com a fila
// cheia, perde-se um evento, em vez de parar o sistema.
func auditStatus() []byte {
	status := make([]byte, 40)
	binary.NativeEndian.PutUint32(status, 0x01|0x08|0x10|0x20)
	binary.NativeEndian.PutUint32(status[4:], 1)
	binary.NativeEndian.PutUint32(status[20:], 65536)
	return status
}

// setRules liga a auditoria e as regras. Uma regra repetida (o coletor reaberto) nao e erro.
func setRules() error {
	bodies := [][]byte{message(auditSet, auditStatus(), 1)}
	for i, r := range rules() {
		bodies = append(bodies, message(auditAddRule, r, uint32(i+2)))
	}
	return request(bodies...)
}

func setStatus() error { return request(message(auditSet, auditStatus(), 1)) }

func request(bodies ...[]byte) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW, netlinkAudit)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	to := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 2})
	buf := make([]byte, 16384)
	for _, m := range bodies {
		if err := syscall.Sendto(fd, m, 0, to); err != nil {
			return err
		}
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			return err
		}
		if n >= 20 && binary.NativeEndian.Uint16(buf[4:]) == syscall.NLMSG_ERROR {
			code := -int32(binary.NativeEndian.Uint32(buf[16:]))
			if code != 0 && syscall.Errno(code) != syscall.EEXIST {
				return syscall.Errno(code)
			}
		}
	}
	return nil
}

// listen entrega cada registro do kernel: tipo e texto.
func listen(each func(kind uint16, text string)) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW, netlinkAudit)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, 33 /* SO_RCVBUFFORCE */, 32<<20)
	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: 1}); err != nil {
		return err
	}
	buf := make([]byte, 64<<10)
	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err == syscall.ENOBUFS || err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		if n > syscall.NLMSG_HDRLEN {
			each(binary.NativeEndian.Uint16(buf[4:]), strings.TrimRight(string(buf[syscall.NLMSG_HDRLEN:n]), "\x00\n"))
		}
	}
}

var (
	stamp = regexp.MustCompile(`^audit\((\d+)\.(\d+):(\d+)\): (.*)$`)
	pairs = regexp.MustCompile(`(\w+)=("[^"]*"|\S+)`)
)

func parse(text string) (serial string, at time.Time, fields map[string]string, ok bool) {
	m := stamp.FindStringSubmatch(text)
	if m == nil {
		return "", time.Time{}, nil, false
	}
	sec, _ := strconv.ParseInt(m[1], 10, 64)
	ms, _ := strconv.ParseInt(m[2], 10, 64)
	fields = map[string]string{}
	for _, p := range pairs.FindAllStringSubmatch(m[4], -1) {
		fields[p[1]] = p[2]
	}
	return m[3], time.UnixMilli(sec*1000 + ms).UTC(), fields, true
}

// plain desfaz o formato da auditoria: entre aspas, ou em hexadecimal quando ha espaco ou acento.
func plain(v string) string {
	if strings.HasPrefix(v, `"`) {
		return strings.Trim(v, `"`)
	}
	if v == "(null)" || v == "?" {
		return ""
	}
	if b, err := hex.DecodeString(v); err == nil && len(b) > 0 {
		return strings.ToValidUTF8(strings.ReplaceAll(string(b), "\x00", " "), "?")
	}
	return v
}

// peer le um sockaddr: o destino, se e internet e nao e o proprio aparelho.
func peer(v string) (netip.AddrPort, bool) {
	b, err := hex.DecodeString(v)
	if err != nil || len(b) < 8 {
		return netip.AddrPort{}, false
	}
	var ip netip.Addr
	switch {
	case b[0] == 2 && b[1] == 0:
		ip, _ = netip.AddrFromSlice(b[4:8])
	case b[0] == 10 && b[1] == 0 && len(b) >= 24:
		ip, _ = netip.AddrFromSlice(b[8:24])
		ip = ip.Unmap()
	default:
		return netip.AddrPort{}, false
	}
	port := binary.BigEndian.Uint16(b[2:])
	if port == 0 || ip.IsLoopback() || ip.IsUnspecified() {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(ip, port), true
}

func absolute(cwd, name string) string {
	if !strings.HasPrefix(name, "/") {
		name = cwd + "/" + name
	}
	return path.Clean(name)
}

func readFile(name string) string {
	b, _ := os.ReadFile(name)
	return string(b)
}
