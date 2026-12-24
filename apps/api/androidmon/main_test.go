package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

// Os registros como o kernel os manda (de um Android de verdade), sem o /proc do aparelho: os PIDs nao
// existem aqui, e o programa vem do exe.
func collect(t *testing.T, records []string) []event {
	t.Helper()
	var out bytes.Buffer
	m := &monitor{out: bufio.NewWriter(&out), procs: map[string]*process{}, groups: map[string]*group{}, seen: map[string]time.Time{}}
	for _, r := range records {
		var kind uint16
		var text string
		if _, err := fmt.Sscanf(r, "%d", &kind); err != nil {
			t.Fatal(err)
		}
		text = r[5:]
		m.record(kind, text)
	}
	_ = m.out.Flush()
	var events []event
	for _, line := range bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n")) {
		var e event
		if err := json.Unmarshal(line, &e); err != nil {
			t.Fatal(err, string(line))
		}
		events = append(events, e)
	}
	return events
}

func call(serial int, ms int, fields string) string {
	return fmt.Sprintf("1300 audit(1798082513.%03d:%d): arch=c000003e success=yes %s", ms, serial, fields)
}

func TestCollect(t *testing.T) {
	const app = `ppid=9000093 pid=9000100 uid=10251 exe="/system/bin/banco"`
	const child = `ppid=9000100 pid=9000200 uid=10251 exe="/system/bin/sh"`
	events := collect(t, []string{
		call(1, 100, `exit=30 `+app+` key="fi"`),
		`1307 audit(1798082513.100:1): cwd="/"`,
		`1302 audit(1798082513.100:1): item=0 name="/data/user/0/com.teste/files/" nametype=PARENT`,
		`1302 audit(1798082513.100:1): item=1 name="/data/user/0/com.teste/files/payload.dex" nametype=CREATE`,
		`1320 audit(1798082513.100:1): `,
		// O exec do filho chega antes do fim do fork do pai.
		call(3, 210, `exit=0 `+child+` key="ex"`),
		`1309 audit(1798082513.210:3): argc=3 a0="sh" a1="-c" a2=69643B206C73`,
		`1320 audit(1798082513.210:3): `,
		call(2, 200, `exit=9000200 `+app+` key="pr"`),
		`1320 audit(1798082513.200:2): `,
		call(4, 300, `exit=-115 `+child+` key="ne"`),
		`1306 audit(1798082513.300:4): saddr=0200115C2D0909090000000000000000`,
		`1320 audit(1798082513.300:4): `,
		// O proprio aparelho e a mesma conexao de novo: fora.
		call(5, 310, `exit=0 `+child+` key="ne"`),
		`1306 audit(1798082513.310:5): saddr=0200115C7F0000010000000000000000`,
		`1320 audit(1798082513.310:5): `,
		call(6, 320, `exit=-115 `+child+` key="ne"`),
		`1306 audit(1798082513.320:6): saddr=0200115C2D0909090000000000000000`,
		`1320 audit(1798082513.320:6): `,
		call(7, 400, `exit=0 `+app+` key="rm"`),
		`1307 audit(1798082513.400:7): cwd="/data/user/0/com.teste"`,
		`1302 audit(1798082513.400:7): item=1 name="files/payload.dex" nametype=DELETE`,
		`1320 audit(1798082513.400:7): `,
	})
	got := ""
	for _, e := range events {
		got += fmt.Sprintf("%d %s %s%s%s\n", e.ID, e.Data["ProcessId"], e.Data["CommandLine"], e.Data["TargetFilename"], e.Data["DestinationIp"])
	}
	want := "1 9000100 \n11 9000100 /data/user/0/com.teste/files/payload.dex\n1 9000200 sh -c id; ls\n3 9000200 45.9.9.9\n23 9000100 /data/user/0/com.teste/files/payload.dex\n"
	if got != want {
		t.Fatalf("eventos:\n%s\nqueria:\n%s", got, want)
	}
	if events[2].Data["ParentProcessGuid"] != events[0].Data["ProcessGuid"] {
		t.Fatal("o filho sem o pai")
	}
	if events[2].Data["User"] != "u0_a251" {
		t.Fatal(events[2].Data["User"])
	}
}

func TestRule(t *testing.T) {
	r := rule(archX64, []uint32{42}, "ne")
	// 3 campos, a mascara, 3 vetores de 64, o tamanho do texto e o texto.
	if len(r) != 4*(3+64+64*3+1)+2 || r[12+4*1+1] != 1<<2 {
		t.Fatal(len(r), r[12:24])
	}
}

func TestTarget(t *testing.T) {
	button := func(text, enabled string) uiNode {
		return uiNode{Text: text, Enabled: enabled, Package: "p", Bounds: "[10,20][30,60]"}
	}
	seen := map[string]int{}
	root := uiNode{Nodes: []uiNode{button("Deny", "true"), button("Don't allow", "true"), button("Allow", "false"), {Nodes: []uiNode{button("Permitir", "true")}}}}
	for i := 0; i < 2; i++ {
		if label, _, x, y, ok := target(root, seen); !ok || label != "Permitir" || x != 20 || y != 40 {
			t.Fatal(label, x, y, ok)
		}
	}
	// Um botao que nao leva a nada nao prende o ajudante.
	if label, _, _, _, ok := target(root, seen); ok {
		t.Fatal(label)
	}
}
