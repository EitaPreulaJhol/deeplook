package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// hook roda o injetor do Frida num terminal virtual: num arquivo, ele guarda a saida num buffer, e os
// registros so chegariam quando ele acabasse. Uma linha de JSON por chamada vai para <pasta>/<pid>.log.
func hook(injector, script, dir, pid string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(filepath.Join(dir, pid+".log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return err
	}
	defer master.Close()
	var unlock, number int32
	for _, c := range []struct {
		request uintptr
		value   *int32
	}{{syscall.TIOCSPTLCK, &unlock}, {syscall.TIOCGPTN, &number}} {
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), c.request, uintptr(unsafe.Pointer(c.value))); e != 0 {
			return e
		}
	}
	slave, err := os.OpenFile("/dev/pts/"+strconv.Itoa(int(number)), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return err
	}
	cmd := exec.Command(injector, "-p", pid, "-s", script)
	cmd.Stdout, cmd.Stderr = slave, slave
	if err := cmd.Start(); err != nil {
		return err
	}
	slave.Close()
	copyLines(master, out)
	return cmd.Wait()
}

// copyLines leva so as linhas de JSON, inteiras.
func copyLines(from io.Reader, to io.Writer) {
	in := bufio.NewScanner(from)
	in.Buffer(nil, 1<<20)
	for in.Scan() {
		line := bytes.TrimSpace(in.Bytes())
		if bytes.HasPrefix(line, []byte("{")) {
			_, _ = to.Write(append(line, '\n'))
		}
	}
}

const callsMax = 512 << 10

// calls devolve o que cada processo registrou depois do ponto ja lido, so em linhas inteiras, no
// formato da leitura do Windows: APIMON|pid|fim|gzip em base64.
func calls(dir string, done []string) {
	read := map[string]int64{}
	for _, d := range done {
		pid, at, _ := strings.Cut(d, ":")
		read[pid], _ = strconv.ParseInt(at, 10, 64)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.log"))
	for _, name := range files {
		pid := strings.TrimSuffix(filepath.Base(name), ".log")
		f, err := os.Open(name)
		if err != nil {
			continue
		}
		body, _ := io.ReadAll(io.NewSectionReader(f, read[pid], callsMax))
		f.Close()
		end := bytes.LastIndexByte(body, '\n') + 1
		if end == 0 {
			continue
		}
		var z bytes.Buffer
		w := gzip.NewWriter(&z)
		_, _ = w.Write(body[:end])
		_ = w.Close()
		fmt.Printf("APIMON|%s|%d|%s\n", pid, read[pid]+int64(end), base64.StdEncoding.EncodeToString(z.Bytes()))
	}
	fmt.Println("APIMON_FIM")
}
