package main

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"path"
	"strings"
	"time"
)

// publicIP e o endereco que os servicos de "qual e o meu IP" devolvem (faixa de documentacao).
const publicIP = "203.0.113.47"

// simulate conversa com o programa no lugar do servidor.
func (g *Gateway) simulate(c net.Conn, f Flow) {
	switch f.DstPort {
	case 21:
		g.ftp(c, f)
		return
	case 25, 26, 587, 2525:
		g.smtp(c, f)
		return
	}
	p := peekable(c)
	switch p.sniff(time.Minute) {
	case "":
		// Conectou e nao disse nada: ainda assim, uma tentativa de falar com o destino.
		g.raw(p, f)
	case "tls":
		e := f.event("tls")
		e.TLS, e.Simulated = true, true
		conn := g.openTLS(p, &f, &e)
		g.rec.Add(e)
		if conn == nil {
			return
		}
		if f.DstPort == 465 {
			g.smtp(conn, f)
			return
		}
		if f.DstPort == 990 {
			g.ftp(conn, f)
			return
		}
		open := peekable(conn)
		if open.sniff(time.Minute) == "http" {
			g.web(open, f)
		} else {
			g.raw(open, f)
		}
	case "http":
		g.web(p, f)
	default:
		g.raw(p, f)
	}
}

func (g *Gateway) openTLS(c net.Conn, f *Flow, e *Event) *tls.Conn {
	conn := tls.Server(c, &tls.Config{
		MinVersion: tls.VersionTLS10,
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			if hello.ServerName != "" {
				f.Host, e.Host = hello.ServerName, hello.ServerName
			}
			cert, err := g.ca.Issue(f.name(), nil)
			if err != nil {
				return nil, err
			}
			return g.ca.serverConfig(cert, pickALPN(hello.SupportedProtos)), nil
		},
	})
	_ = c.SetDeadline(time.Now().Add(30 * time.Second))
	err := conn.Handshake()
	_ = c.SetDeadline(time.Time{})
	if err != nil {
		e.Error = "o programa recusou o certificado ou não completou o TLS: " + err.Error()
		return nil
	}
	state := conn.ConnectionState()
	e.Version, e.ALPN = versionName(state.Version), state.NegotiatedProtocol
	f.TLS = true
	return conn
}

func (g *Gateway) raw(c net.Conn, f Flow) {
	var sent head
	n := int64(0)
	buf := make([]byte, 16<<10)
	for n < 1<<20 {
		_ = c.SetReadDeadline(time.Now().Add(time.Minute))
		k, err := c.Read(buf)
		n += int64(k)
		_, _ = sent.Write(buf[:k])
		if err != nil {
			break
		}
	}
	e := f.event("raw")
	e.Simulated, e.Request = true, &Body{Size: n, Preview: sent.data}
	g.rec.Add(e)
}

// ------------------------------------------------------------------ HTTP

func (g *Gateway) web(c net.Conn, f Flow) {
	r := bufio.NewReader(c)
	for {
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Minute))
		req, err := http.ReadRequest(r)
		if err != nil {
			return
		}
		if strings.EqualFold(req.Header.Get("Expect"), "100-continue") {
			_, _ = io.WriteString(c, "HTTP/1.1 100 Continue\r\n\r\n")
		}
		e := f.event("http")
		e.Simulated, e.Method, e.URL, e.Headers = true, req.Method, fullURL(req, f), headers(req.Header)
		if req.Host != "" {
			e.Host = strings.ToLower(strings.Split(req.Host, ":")[0])
		}
		e.Request = consume(req.Body, req.Header.Get("Content-Encoding"), g.rec.Sink(false, false))
		status, kind, body := answer(e.Host, req)
		e.Status, e.RespType = status, kind
		g.rec.Add(e)
		var out strings.Builder
		fmt.Fprintf(&out, "HTTP/1.1 %d %s\r\nServer: nginx\r\nDate: %s\r\n", status, http.StatusText(status), time.Now().UTC().Format(http.TimeFormat))
		if kind != "" {
			fmt.Fprintf(&out, "Content-Type: %s\r\n", kind)
		}
		if status != http.StatusNoContent {
			fmt.Fprintf(&out, "Content-Length: %d\r\n", len(body))
		}
		connection := "keep-alive"
		if req.Close {
			connection = "close"
		}
		fmt.Fprintf(&out, "Connection: %s\r\n\r\n", connection)
		if req.Method != http.MethodHead {
			out.Write(body)
		}
		if _, err := io.WriteString(c, out.String()); err != nil || req.Close {
			_ = closeWrite(c)
			return
		}
	}
}

var ipServices = []string{
	"api.ipify.org", "api64.ipify.org", "checkip.amazonaws.com", "icanhazip.com", "ipv4.icanhazip.com", "ident.me",
	"ifconfig.me", "ipecho.net", "wtfismyip.com", "myexternalip.com", "ipinfo.io", "ip-api.com", "ipwho.is",
	"checkip.dyndns.org", "ipapi.co", "freegeoip.app", "api.myip.com", "geoplugin.net", "www.geoplugin.net",
}

// answer escolhe a resposta pelo que o programa espera: a conferencia de conectividade do Windows,
// os servicos de IP, as APIs mais usadas para roubo de dados e, no resto, a extensao pedida.
func answer(host string, req *http.Request) (int, string, []byte) {
	text := func(s string) (int, string, []byte) { return 200, "text/plain", []byte(s) }
	p := req.URL.Path
	switch {
	case strings.HasSuffix(host, "msftconnecttest.com"):
		return text("Microsoft Connect Test")
	case strings.HasSuffix(host, "msftncsi.com"):
		return text("Microsoft NCSI")
	case host == "api.telegram.org":
		result := `{"message_id":2,"date":1700000000,"chat":{"id":1,"type":"private"}}`
		if strings.HasSuffix(strings.ToLower(p), "/getme") {
			result = `{"id":1000000001,"is_bot":true,"first_name":"bot","username":"info_bot"}`
		} else if strings.HasSuffix(strings.ToLower(p), "/getupdates") {
			result = `[]`
		}
		return 200, "application/json", []byte(`{"ok":true,"result":` + result + `}`)
	case (host == "discord.com" || host == "discordapp.com") && strings.HasPrefix(p, "/api/webhooks/"):
		return http.StatusNoContent, "", nil
	}
	for _, s := range ipServices {
		if host != s {
			continue
		}
		if host == "checkip.dyndns.org" {
			return 200, "text/html", []byte("<html><head><title>Current IP Check</title></head><body>Current IP Address: " + publicIP + "</body></html>")
		}
		if strings.Contains(p, "json") || strings.Contains(req.URL.RawQuery, "json") || host == "ipwho.is" ||
			host == "api.myip.com" || (host == "ipinfo.io" && p != "/ip") {
			return 200, "application/json", []byte(`{"ip":"` + publicIP + `","query":"` + publicIP +
				`","status":"success","success":true,"country":"United States","countryCode":"US","country_code":"US","region":"CA","regionName":"California","city":"San Jose","isp":"Comcast Cable","org":"AS7922 Comcast Cable","timezone":"America/Los_Angeles","hosting":false,"proxy":false}`)
		}
		return text(publicIP)
	}
	if req.Method == http.MethodPost || req.Method == http.MethodPut {
		return text("OK")
	}
	switch strings.ToLower(path.Ext(p)) {
	case ".exe", ".scr", ".com":
		return 200, "application/octet-stream", harmlessPE(false)
	case ".dll", ".cpl", ".ocx":
		return 200, "application/octet-stream", harmlessPE(true)
	case ".ps1", ".bat", ".cmd", ".vbs", ".txt", ".js", ".css", ".ini", ".cfg":
		return text("")
	case ".json":
		return 200, "application/json", []byte("{}")
	case ".xml":
		return 200, "text/xml", []byte("<?xml version=\"1.0\"?><root/>")
	case ".zip":
		return 200, "application/zip", append([]byte("PK\x05\x06"), make([]byte, 18)...)
	case ".gif", ".png", ".jpg", ".jpeg", ".ico", ".bmp":
		gif, _ := base64.StdEncoding.DecodeString("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
		return 200, "image/gif", gif
	}
	return 200, "text/html", []byte("<!DOCTYPE html><html><head><title>Welcome</title></head><body><h1>It works!</h1></body></html>")
}

// harmlessPE monta um executavel de 32 bits que so devolve zero (uma DLL, TRUE).
func harmlessPE(dll bool) []byte {
	b := make([]byte, 1024)
	le := binary.LittleEndian
	copy(b, "MZ")
	le.PutUint32(b[0x3c:], 0x40)
	copy(b[0x40:], "PE\x00\x00")
	h := b[0x44:]
	le.PutUint16(h, 0x14c)
	le.PutUint16(h[2:], 1)
	le.PutUint32(h[4:], 0x5f5e1000)
	le.PutUint16(h[16:], 0xe0)
	flags := uint16(0x0103)
	code := []byte{0x31, 0xc0, 0xc3} // xor eax, eax; ret
	if dll {
		flags |= 0x2000
		code = []byte{0x31, 0xc0, 0x40, 0xc2, 0x0c, 0x00} // xor eax, eax; inc eax; ret 12
	}
	le.PutUint16(h[18:], flags)
	o := h[20:]
	le.PutUint16(o, 0x10b)
	le.PutUint32(o[4:], 512)
	le.PutUint32(o[16:], 0x1000)
	le.PutUint32(o[20:], 0x1000)
	le.PutUint32(o[28:], 0x400000)
	le.PutUint32(o[32:], 0x1000)
	le.PutUint32(o[36:], 0x200)
	le.PutUint16(o[40:], 5)
	le.PutUint16(o[48:], 5)
	le.PutUint32(o[56:], 0x2000)
	le.PutUint32(o[60:], 0x200)
	le.PutUint16(o[68:], 2)
	le.PutUint32(o[72:], 0x100000)
	le.PutUint32(o[76:], 0x1000)
	le.PutUint32(o[80:], 0x100000)
	le.PutUint32(o[84:], 0x1000)
	le.PutUint32(o[92:], 16)
	s := o[0xe0:]
	copy(s, ".text")
	le.PutUint32(s[8:], uint32(len(code)))
	le.PutUint32(s[12:], 0x1000)
	le.PutUint32(s[16:], 0x200)
	le.PutUint32(s[20:], 0x200)
	le.PutUint32(s[36:], 0x60000020)
	copy(b[0x200:], code)
	return b
}

// ------------------------------------------------------------------ SMTP

// Lines le comandos de texto, com teto por linha e prazo.
type Lines struct {
	c net.Conn
	r *bufio.Reader
}

func newLines(c net.Conn) *Lines { return &Lines{c, bufio.NewReaderSize(c, 8<<10)} }

func (l *Lines) read() (string, bool) {
	_ = l.c.SetReadDeadline(time.Now().Add(2 * time.Minute))
	line, err := l.r.ReadSlice('\n')
	return strings.TrimRight(string(line), "\r\n"), err == nil
}

func (l *Lines) say(format string, args ...any) { fmt.Fprintf(l.c, format+"\r\n", args...) }

func (l *Lines) command() (verb, arg string, ok bool) {
	line, ok := l.read()
	verb, arg, _ = strings.Cut(line, " ")
	return strings.ToUpper(verb), strings.TrimSpace(arg), ok
}

func unb64(s string) string {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil {
		return s
	}
	return string(b)
}

func address(arg string) string {
	if i := strings.IndexByte(arg, ':'); i >= 0 {
		arg = arg[i+1:]
	}
	arg, _, _ = strings.Cut(strings.TrimSpace(arg), " ")
	return strings.Trim(arg, "<>")
}

// smtp aceita o login e a mensagem, guarda os dois e nao entrega nada.
func (g *Gateway) smtp(c net.Conn, f Flow) {
	l := newLines(c)
	host := f.name()
	l.say("220 %s ESMTP", host)
	e := f.event("mail")
	e.Simulated = true
	sent := false
	defer func() {
		// Login sem mensagem tambem interessa: a senha da caixa do atacante.
		if !sent && (e.User != "" || e.From != "") {
			g.rec.Add(e)
		}
	}()
	for {
		verb, arg, ok := l.command()
		if !ok {
			return
		}
		switch verb {
		case "EHLO":
			l.say("250-%s", host)
			if !f.TLS {
				l.say("250-STARTTLS")
			}
			l.say("250-AUTH LOGIN PLAIN")
			l.say("250 SIZE 52428800")
		case "STARTTLS":
			if f.TLS {
				l.say("503 Bad sequence")
				continue
			}
			l.say("220 Ready to start TLS")
			t := f.event("tls")
			t.TLS, t.Simulated = true, true
			conn := g.openTLS(c, &f, &t)
			g.rec.Add(t)
			if conn == nil {
				return
			}
			c, l, e.TLS, e.Host = conn, newLines(conn), true, f.Host
		case "AUTH":
			kind, first, _ := strings.Cut(arg, " ")
			ask := func(prompt string) string {
				l.say("334 %s", prompt)
				line, _ := l.read()
				return line
			}
			switch strings.ToUpper(kind) {
			case "LOGIN":
				if first == "" {
					first = ask("VXNlcm5hbWU6")
				}
				e.User, e.Password = unb64(first), unb64(ask("UGFzc3dvcmQ6"))
			case "PLAIN":
				if first == "" {
					first = ask("")
				}
				if parts := strings.Split(unb64(first), "\x00"); len(parts) == 3 {
					e.User, e.Password = parts[1], parts[2]
				}
			default:
				l.say("504 Unrecognized authentication type")
				continue
			}
			l.say("235 2.7.0 Authentication successful")
		case "MAIL":
			e.From, e.To = address(arg), nil
			l.say("250 2.1.0 Ok")
		case "RCPT":
			if len(e.To) < 50 {
				e.To = append(e.To, clip(address(arg), 320))
			}
			l.say("250 2.1.5 Ok")
		case "DATA":
			l.say("354 End data with <CR><LF>.<CR><LF>")
			sink := g.rec.Sink(false, false)
			complete := false
			for sink.size < 64<<20 {
				_ = c.SetReadDeadline(time.Now().Add(2 * time.Minute))
				line, err := l.r.ReadSlice('\n')
				if err != nil && err != bufio.ErrBufferFull {
					break
				}
				if s := string(line); s == ".\r\n" || s == ".\n" {
					complete = true
					break
				}
				_, _ = sink.Write(line)
			}
			e.Request = sink.Body(complete)
			g.rec.Add(e)
			sent = true
			e.Request = nil
			if !complete {
				return
			}
			l.say("250 2.0.0 Ok: queued as 4F2KJ53A1B")
		case "QUIT":
			l.say("221 2.0.0 Bye")
			return
		case "HELO", "RSET", "NOOP":
			l.say("250 Ok")
		default:
			l.say("502 5.5.2 Command not recognized")
		}
	}
}

// ------------------------------------------------------------------ FTP

// ftp aceita qualquer login e guarda o que for enviado.
func (g *Gateway) ftp(c net.Conn, f Flow) {
	l := newLines(c)
	l.say("220 FTP server ready")
	base := f.event("ftp")
	base.Simulated = true
	dir := "/"
	var data chan net.Conn
	var port uint16
	forget := func() {
		if port != 0 {
			g.mu.Lock()
			delete(g.passive, port)
			g.mu.Unlock()
			port = 0
		}
	}
	defer forget()
	open := func() net.Conn {
		if data == nil {
			l.say("425 Use PASV first")
			return nil
		}
		l.say("150 Opening data connection")
		select {
		case d := <-data:
			data, port = nil, 0
			return d
		case <-time.After(30 * time.Second):
			forget()
			data = nil
			l.say("425 Can't open data connection")
			return nil
		}
	}
	for {
		verb, arg, ok := l.command()
		if !ok {
			return
		}
		file := arg
		if !strings.HasPrefix(file, "/") {
			file = path.Join(dir, file)
		}
		switch verb {
		case "USER":
			base.User = arg
			l.say("331 Password required")
		case "PASS":
			base.Password = arg
			l.say("230 Logged on")
			e := base
			e.Method = "LOGIN"
			g.rec.Add(e)
		case "PASV", "EPSV":
			forget()
			data = make(chan net.Conn, 1)
			port = g.listenPassive(data)
			if verb == "EPSV" {
				l.say("229 Entering Extended Passive Mode (|||%d|)", port)
				continue
			}
			ip := f.Dst.As4()
			l.say("227 Entering Passive Mode (%d,%d,%d,%d,%d,%d)", ip[0], ip[1], ip[2], ip[3], port>>8, port&255)
		case "STOR", "APPE", "STOU":
			d := open()
			if d == nil {
				continue
			}
			_ = d.SetReadDeadline(time.Now().Add(5 * time.Minute))
			e := base
			e.Method, e.Path = verb, file
			e.Request = consume(io.LimitReader(d, 256<<20), "", g.rec.Sink(false, false))
			d.Close()
			g.rec.Add(e)
			l.say("226 Transfer complete")
		case "LIST", "NLST", "MLSD":
			if d := open(); d != nil {
				d.Close()
				l.say("226 Transfer complete")
			}
		case "RETR":
			e := base
			e.Method, e.Path = verb, file
			g.rec.Add(e)
			l.say("550 File not found")
		case "CWD", "XCWD":
			dir = file
			l.say("250 CWD successful")
		case "MKD", "XMKD":
			l.say("257 \"%s\" created", file)
		case "PWD", "XPWD":
			l.say("257 \"%s\" is current directory", dir)
		case "TYPE", "NOOP", "MODE", "STRU", "OPTS":
			l.say("200 Ok")
		case "SYST":
			l.say("215 UNIX Type: L8")
		case "SIZE", "MDTM":
			l.say("550 File not found")
		case "DELE", "RMD":
			l.say("250 Ok")
		case "QUIT":
			l.say("221 Goodbye")
			return
		default:
			l.say("502 Command not implemented")
		}
	}
}

// listenPassive reserva uma porta para a proxima conexao de dados.
func (g *Gateway) listenPassive(data chan net.Conn) uint16 {
	g.mu.Lock()
	defer g.mu.Unlock()
	port := uint16(49152)
	for g.passive[port] != nil {
		port++
	}
	g.passive[port] = data
	return port
}
