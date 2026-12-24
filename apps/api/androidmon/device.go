package main

import (
	"crypto/md5"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const cacerts = "/system/etc/security/cacerts"

// trust poe a CA do sandbox entre as do sistema: o Android so confia nelas, e o sistema e somente
// leitura. Uma copia das originais, com mais uma, fica por cima da pasta.
func trust(file string) error {
	raw, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return errors.New("certificado ilegivel")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return err
	}
	// O nome que o Android procura: o MD5 do titular, como o OpenSSL antigo fazia.
	sum := md5.Sum(cert.RawSubject)
	name := fmt.Sprintf("%08x.0", binary.LittleEndian.Uint32(sum[:]))
	if _, err := os.Stat(filepath.Join(cacerts, name)); err == nil {
		return nil
	}
	saved := map[string][]byte{name: raw}
	entries, err := os.ReadDir(cacerts)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if saved[e.Name()], err = os.ReadFile(filepath.Join(cacerts, e.Name())); err != nil {
			return err
		}
	}
	// Os aplicativos precisam ler: o agente roda com a mascara 077.
	defer syscall.Umask(syscall.Umask(0o022))
	if err := syscall.Mount("tmpfs", cacerts, "tmpfs", 0, "mode=755"); err != nil {
		return err
	}
	for n, body := range saved {
		if err := os.WriteFile(filepath.Join(cacerts, n), body, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// Botoes que fazem a amostra andar. O que recusa, desinstala ou fecha fica de fora.
var proceeds = regexp.MustCompile(`(?i)^(?:allow|allow all the time|while using the app|only this time|ok|continue|continue anyway|next|yes|install|install anyway|update|update anyway|open|open settings|activate|activate this device admin app|agree|i agree|accept|got it|start|enable|turn on|always|just once|wait|run|permitir|permitir sempre|durante o uso do app|somente desta vez|continuar|avançar|próximo|sim|instalar|instalar assim mesmo|atualizar|abrir|ativar|aceito|aceitar|concordo|entendi|iniciar|habilitar|sempre|só desta vez|aguarde|executar)$`)

type uiNode struct {
	Text      string   `xml:"text,attr"`
	Desc      string   `xml:"content-desc,attr"`
	Package   string   `xml:"package,attr"`
	Clickable string   `xml:"clickable,attr"`
	Enabled   string   `xml:"enabled,attr"`
	Bounds    string   `xml:"bounds,attr"`
	Nodes     []uiNode `xml:"node"`
}

var bounds = regexp.MustCompile(`^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$`)

// target acha o primeiro botao a apertar que ainda nao foi apertado duas vezes.
func target(n uiNode, seen map[string]int) (label, app string, x, y int, ok bool) {
	name := strings.TrimSpace(n.Text)
	if name == "" {
		name = strings.TrimSpace(n.Desc)
	}
	if n.Enabled == "true" && proceeds.MatchString(name) && seen[n.Package+name+n.Bounds] < 2 {
		if b := bounds.FindStringSubmatch(n.Bounds); b != nil {
			var v [4]int
			for i := range v {
				v[i], _ = strconv.Atoi(b[i+1])
			}
			if v[2] > v[0] && v[3] > v[1] {
				seen[n.Package+name+n.Bounds]++
				return name, n.Package, (v[0] + v[2]) / 2, (v[1] + v[3]) / 2, true
			}
		}
	}
	for _, c := range n.Nodes {
		if label, app, x, y, ok = target(c, seen); ok {
			return
		}
	}
	return "", "", 0, 0, false
}

// click e o usuario simulado: a cada poucos segundos, le a tela e aperta o que faz a amostra andar.
func click(minutes int, dir string) {
	log, err := os.OpenFile(filepath.Join(dir, "clicks.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer log.Close()
	screen := filepath.Join(dir, "ui.xml")
	seen := map[string]int{}
	for end := time.Now().Add(time.Duration(minutes) * time.Minute); time.Now().Before(end); time.Sleep(3 * time.Second) {
		_ = os.Remove(screen)
		_ = exec.Command("/system/bin/uiautomator", "dump", screen).Run()
		var root struct {
			Nodes []uiNode `xml:"node"`
		}
		if xml.Unmarshal([]byte(readFile(screen)), &root) != nil {
			continue
		}
		label, app, x, y, ok := target(uiNode{Nodes: root.Nodes}, seen)
		if !ok {
			continue
		}
		if exec.Command("/system/bin/input", "tap", strconv.Itoa(x), strconv.Itoa(y)).Run() == nil {
			line, _ := json.Marshal(map[string]string{"t": time.Now().UTC().Format(time.RFC3339Nano), "a": app, "b": label})
			_, _ = log.Write(append(line, '\n'))
		}
	}
}
