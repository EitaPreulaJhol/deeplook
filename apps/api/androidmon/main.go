// Coletor do sandbox Android: segue os aplicativos pela auditoria do kernel e escreve os eventos no
// formato do Sysmon (processo, conexao, arquivo criado e apagado), que o resto do DeepLook ja entende.
//
//	mon run <pasta>             coleta ate a VM acabar
//	mon read <pasta> <ultimo>   os eventos depois do registro <ultimo>, em JSON
//	mon hook <injetor> <ganchos> <pasta> <pid>   os ganchos do Frida num aplicativo (hook.go)
//	mon trust <pem>             a CA do sandbox entre as do sistema
//	mon click <minutos> <pasta> o usuario simulado
//	mon calls <pasta> [pid:lido...]   o que os ganchos registraram
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	noParent  = "{00000000-0000-0000-0000-000000000000}"
	readMax   = 2000
	textMax   = 4000
	sameWait  = time.Second
	bornSlack = 5 * time.Second
	procsMax  = 20000
	stampForm = "2006-01-02T15:04:05.000000000Z"
)

type event struct {
	ID   int               `json:"id"`
	Rec  int64             `json:"rec"`
	Time string            `json:"time"`
	Data map[string]string `json:"data"`
}

// process e um aplicativo ou programa que ele abriu.
type process struct {
	guid, image, cmd, user, ppid string
	told                         bool
	at                           time.Time
}

// group junta os registros de uma chamada (o kernel manda um por parte).
type group struct {
	at                time.Time
	call              map[string]string
	args, names, news []string
	cwd               string
	to                string
	port              string
}

type monitor struct {
	out    *bufio.Writer
	rec    int64
	procs  map[string]*process
	groups map[string]*group
	order  []string
	seen   map[string]time.Time
}

func (m *monitor) emit(id int, at time.Time, data map[string]string) {
	m.rec++
	for k, v := range data {
		if len(v) > textMax {
			data[k] = strings.ToValidUTF8(v[:textMax], "")
		}
	}
	line, _ := json.Marshal(event{id, m.rec, at.Format(stampForm), data})
	_, _ = m.out.Write(append(line, '\n'))
}

// inspect le de /proc quem e o processo: um aplicativo nasce do zygote sem trocar de programa, e o nome
// dele (o pacote) so aparece na linha de comando.
func inspect(pid string, exe string) *process {
	p := &process{image: exe, guid: "{" + pid + "}"}
	if line := strings.TrimRight(readFile("/proc/"+pid+"/cmdline"), "\x00"); line != "" {
		p.cmd = strings.ReplaceAll(line, "\x00", " ")
		if strings.Contains(exe, "/app_process") {
			p.image = strings.SplitN(line, "\x00", 2)[0]
		}
	}
	for _, line := range strings.Split(readFile("/proc/"+pid+"/status"), "\n") {
		if v, ok := strings.CutPrefix(line, "PPid:"); ok {
			p.ppid = strings.TrimSpace(v)
		}
		if v, ok := strings.CutPrefix(line, "Uid:"); ok {
			p.user = userName(strings.Fields(v)[0])
		}
	}
	return p
}

// userName: u0_a123, como o Android chama a conta de cada aplicativo.
func userName(uid string) string {
	n, err := strconv.Atoi(uid)
	if err != nil || n < firstApp {
		return uid
	}
	return fmt.Sprintf("u%d_a%d", n/100000, n%100000-firstApp)
}

func generic(p *process) bool {
	return p.image == "" || strings.HasPrefix(p.image, "zygote") || strings.HasPrefix(p.image, "<pre-initialized>") ||
		strings.HasPrefix(p.image, "usap") || strings.Contains(p.image, "/app_process")
}

// know devolve o processo, contando que ele existe (evento 1) na primeira vez que faz algo.
func (m *monitor) know(pid, exe string, at time.Time) *process {
	p := m.procs[pid]
	if p == nil || generic(p) {
		guid := fmt.Sprintf("{app-%s-%d}", pid, at.UnixMilli())
		old := p
		p = inspect(pid, exe)
		p.guid, p.at = guid, at
		if old != nil {
			p.guid, p.told = old.guid, old.told
			if p.ppid == "" {
				p.ppid = old.ppid
			}
		}
		m.procs[pid] = p
	}
	if !p.told && !generic(p) {
		m.tell(pid, p, at)
	}
	return p
}

func (m *monitor) tell(pid string, p *process, at time.Time) {
	p.told = true
	parent, parentImage := noParent, ""
	if up := m.procs[p.ppid]; up != nil && up.told {
		parent, parentImage = up.guid, up.image
	}
	m.emit(1, at, map[string]string{
		"ProcessGuid": p.guid, "ProcessId": pid, "Image": p.image, "CommandLine": p.cmd, "User": p.user,
		"ParentProcessGuid": parent, "ParentProcessId": p.ppid, "ParentImage": parentImage,
	})
}

// forget esquece os processos mais antigos, que o Android ja encerrou.
func (m *monitor) forget() {
	if len(m.procs) < procsMax {
		return
	}
	for pid := range m.procs {
		if _, err := os.Stat("/proc/" + pid); err != nil {
			delete(m.procs, pid)
		}
	}
}

// O que todo aplicativo grava ao abrir, sem dizer nada dele.
var noise = regexp.MustCompile(`^/(?:proc|sys|dev|acct|apex)/|^/data/(?:misc|system|dalvik-cache)/|/(?:cache/WebView|app_webview|code_cache/(?:\.|startup_agents)|cache/oat_primary|no_backup/androidx)|/shaders?_cache|\.(?:odex|vdex|art)$|\.shaders_cache`)

func (m *monitor) finish(g *group) {
	s := g.call
	if s == nil {
		return
	}
	pid, exe := s["pid"], plain(s["exe"])
	switch strings.Trim(s["key"], `"`) {
	case "pr":
		if child := s["exit"]; child != "" && child[0] != '-' && child != "0" {
			up := m.know(pid, exe, g.at)
			// O fork so termina de ser registrado depois que o filho ja andou: o que ele fez vale mais.
			if c := m.procs[child]; c != nil && c.at.Sub(g.at).Abs() < bornSlack {
				if c.ppid == "" {
					c.ppid = pid
				}
				return
			}
			// Uma thread nova tambem passa por aqui; so conta se um dia aparecer como processo.
			m.procs[child] = &process{
				guid: fmt.Sprintf("{app-%s-%d}", child, g.at.UnixMilli()), image: up.image, cmd: up.cmd, user: up.user, ppid: pid, at: g.at,
			}
			m.forget()
		}
	case "ex":
		p := &process{
			at:   g.at,
			guid: fmt.Sprintf("{app-%s-%d}", pid, g.at.UnixMilli()), image: exe, cmd: strings.Join(g.args, " "),
			user: userName(s["uid"]), ppid: s["ppid"],
		}
		// O programa trocado continua filho de quem o pediu.
		if old := m.procs[pid]; old != nil && old.ppid != "" && m.procs[p.ppid] == nil {
			p.ppid = old.ppid
		}
		m.procs[pid] = p
		m.tell(pid, p, g.at)
	case "ne":
		if g.to == "" {
			return
		}
		key := pid + g.to + g.port
		last, again := m.seen[key]
		m.seen[key] = g.at
		if again && g.at.Sub(last) < sameWait {
			return
		}
		p := m.know(pid, exe, g.at)
		proto := "tcp"
		if g.port == "53" || g.port == "123" {
			proto = "udp"
		}
		m.emit(3, g.at, map[string]string{
			"ProcessGuid": p.guid, "ProcessId": pid, "Image": p.image, "User": p.user, "Protocol": proto,
			"Initiated": "true", "DestinationIp": g.to, "DestinationPort": g.port,
		})
	case "fi", "rm":
		names := g.news
		if len(names) == 0 {
			names = g.names
		}
		if len(names) == 0 {
			return
		}
		target := absolute(g.cwd, names[len(names)-1])
		if noise.MatchString(target) {
			return
		}
		id := 11
		if strings.Trim(s["key"], `"`) == "rm" {
			id = 23
		}
		p := m.know(pid, exe, g.at)
		m.emit(id, g.at, map[string]string{
			"ProcessGuid": p.guid, "ProcessId": pid, "Image": p.image, "User": p.user, "TargetFilename": target,
		})
	}
}

var argument = regexp.MustCompile(`\ba\d+=("[^"]*"|\S+)`)

func (m *monitor) record(kind uint16, text string) {
	serial, at, f, ok := parse(text)
	if !ok {
		return
	}
	if kind == typeEOE {
		if g := m.groups[serial]; g != nil {
			delete(m.groups, serial)
			m.finish(g)
		}
		return
	}
	g := m.groups[serial]
	if g == nil {
		if kind != typeSyscall {
			return
		}
		g = &group{at: at}
		m.groups[serial] = g
		m.order = append(m.order, serial)
	}
	switch kind {
	case typeSyscall:
		g.call = f
	case typeExecve:
		for _, a := range argument.FindAllStringSubmatch(text, -1) {
			g.args = append(g.args, plain(a[1]))
		}
	case typeCwd:
		g.cwd = plain(f["cwd"])
	case typePath:
		name := plain(f["name"])
		switch f["nametype"] {
		case "CREATE", "DELETE":
			g.news = append(g.news, name)
		case "NORMAL":
			g.names = append(g.names, name)
		}
	case typeSockaddr:
		if to, ok := peer(f["saddr"]); ok {
			g.to, g.port = to.Addr().String(), strconv.Itoa(int(to.Port()))
		}
	}
	// Um fim que se perdeu nao segura a memoria.
	for len(m.order) > 4096 {
		delete(m.groups, m.order[0])
		m.order = m.order[1:]
	}
}

func spool(dir string) string { return filepath.Join(dir, "events.jsonl") }

func lastRecord(dir string) int64 {
	var last int64
	eachEvent(dir, func(rec int64, _ []byte) bool { last = rec; return true })
	return last
}

func eachEvent(dir string, each func(rec int64, line []byte) bool) {
	f, err := os.Open(spool(dir))
	if err != nil {
		return
	}
	defer f.Close()
	in := bufio.NewScanner(f)
	in.Buffer(nil, 1<<20)
	for in.Scan() {
		var e struct {
			Rec int64 `json:"rec"`
		}
		if json.Unmarshal(in.Bytes(), &e) == nil && !each(e.Rec, in.Bytes()) {
			return
		}
	}
}

func run(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	// Um so: a coleta religada depois do reinicio continua o mesmo arquivo.
	lock, err := os.OpenFile(filepath.Join(dir, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil
	}
	if err := setRules(); err != nil {
		return fmt.Errorf("auditoria: %w", err)
	}
	f, err := os.OpenFile(spool(dir), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	m := &monitor{
		out: bufio.NewWriterSize(f, 1<<16), rec: lastRecord(dir), procs: map[string]*process{},
		groups: map[string]*group{}, seen: map[string]time.Time{},
	}
	type rec struct {
		kind uint16
		text string
	}
	in := make(chan rec, 1<<16)
	failed := make(chan error, 1)
	go func() { failed <- listen(func(kind uint16, text string) { in <- rec{kind, text} }) }()
	tick := time.NewTicker(500 * time.Millisecond)
	// O Android liga o limite dele de novo ao subir (logd-auditctl), depois do coletor.
	again := time.NewTicker(5 * time.Second)
	for {
		select {
		case r := <-in:
			m.record(r.kind, r.text)
		case <-tick.C:
			_ = m.out.Flush()
		case <-again.C:
			go func() { _ = setStatus() }()
		case err := <-failed:
			_ = m.out.Flush()
			return err
		}
	}
}

func read(dir string, after int64) {
	var lines []string
	eachEvent(dir, func(rec int64, line []byte) bool {
		if rec > after {
			lines = append(lines, string(line))
		}
		return len(lines) < readMax
	})
	fmt.Printf("{\"now\":%q,\"events\":[%s]}\n", time.Now().UTC().Format(stampForm), strings.Join(lines, ","))
}

func main() {
	if len(os.Args) >= 3 && os.Args[1] == "run" {
		if err := run(os.Args[2]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "read" {
		after, _ := strconv.ParseInt(os.Args[3], 10, 64)
		read(os.Args[2], after)
		return
	}
	if len(os.Args) == 6 && os.Args[1] == "hook" {
		if err := hook(os.Args[2], os.Args[3], os.Args[4], os.Args[5]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 3 && os.Args[1] == "trust" {
		if err := trust(os.Args[2]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("CA_OK")
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "click" {
		minutes, _ := strconv.Atoi(os.Args[2])
		click(minutes, os.Args[3])
		return
	}
	if len(os.Args) >= 3 && os.Args[1] == "calls" {
		calls(os.Args[2], os.Args[3:])
		return
	}
	fmt.Fprintln(os.Stderr, "uso: mon run <pasta> | mon read <pasta> <ultimo>")
	os.Exit(2)
}
