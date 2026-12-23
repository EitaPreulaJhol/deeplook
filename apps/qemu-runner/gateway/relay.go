package main

import (
	"bufio"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"
)

const blockedHeader = "X-Deeplook-Blocked"

// dial abre a conexao pelo proxy de saida. E o unico ponto deste programa que disca.
func (g *Gateway) dial(target string) (net.Conn, error) {
	if g.cfg.Mode != "internet" {
		return nil, errors.New("sem saída neste modo")
	}
	c, err := net.DialTimeout("tcp", g.cfg.Proxy, 10*time.Second)
	if err != nil {
		return nil, errors.New("o proxy de saída não respondeu")
	}
	_ = c.SetDeadline(time.Now().Add(30 * time.Second))
	fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
	r := bufio.NewReader(c)
	resp, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect})
	if err != nil {
		c.Close()
		return nil, errors.New("o destino não respondeu")
	}
	if resp.StatusCode != http.StatusOK {
		c.Close()
		if why, err := url.PathUnescape(resp.Header.Get(blockedHeader)); err == nil && why != "" {
			return nil, errors.New(clip(why, 200))
		}
		return nil, errors.New("o destino não respondeu")
	}
	_ = c.SetDeadline(time.Time{})
	return &Peeked{c, r}, nil
}

func (g *Gateway) relay(client, server net.Conn, f Flow) {
	in := peekable(client)
	kind := in.sniff(firstByteWait)
	if kind != "tls" || !g.cfg.Inspect {
		if kind == "tls" {
			e := f.event("tls")
			e.TLS = true
			g.rec.Add(e)
		}
		g.pipe(in, server, f, kind == "http")
		return
	}
	key := fmt.Sprintf("%s:%d", f.Dst, f.DstPort)
	g.mu.Lock()
	pinned := g.pinned[key]
	g.mu.Unlock()
	if pinned {
		g.pipe(in, server, f, false)
		return
	}

	// O certificado sai depois de falar com o servidor de verdade, com o nome que o cliente pediu.
	e := f.event("tls")
	e.TLS = true
	var up *tls.Conn
	answered := false
	conf := &tls.Config{
		MinVersion: tls.VersionTLS10,
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			if hello.ServerName != "" {
				f.Host, e.Host = hello.ServerName, hello.ServerName
			}
			up = tls.Client(server, &tls.Config{
				ServerName: hello.ServerName, InsecureSkipVerify: true, MinVersion: tls.VersionTLS10,
				CipherSuites: legacyCiphers(), NextProtos: pickALPN(hello.SupportedProtos),
			})
			_ = server.SetDeadline(time.Now().Add(20 * time.Second))
			if err := up.Handshake(); err != nil {
				return nil, err
			}
			_ = server.SetDeadline(time.Time{})
			answered = true
			state := up.ConnectionState()
			e.Cert = describe(state.PeerCertificates, f.name())
			cert, err := g.ca.Issue(f.name(), state.PeerCertificates[0])
			if err != nil {
				return nil, err
			}
			var protos []string
			if state.NegotiatedProtocol != "" {
				protos = []string{state.NegotiatedProtocol}
			}
			return g.ca.serverConfig(cert, protos), nil
		},
	}
	down := tls.Server(in, conf)
	_ = in.SetDeadline(time.Now().Add(30 * time.Second))
	err := down.Handshake()
	_ = in.SetDeadline(time.Time{})
	if err != nil {
		if answered {
			// O cliente nao aceita a nossa CA (confere o certificado): da proxima vez, passa fechado.
			g.mu.Lock()
			g.pinned[key] = true
			g.mu.Unlock()
			e.Error = "o programa recusou o certificado; as próximas conexões passam sem abrir"
		} else {
			e.Error = "falha no TLS com o servidor: " + err.Error()
		}
		g.rec.Add(e)
		return
	}
	state := down.ConnectionState()
	e.Version, e.ALPN = versionName(state.Version), state.NegotiatedProtocol
	g.rec.Add(e)
	f.TLS = true
	open := peekable(down)
	g.pipe(open, up, f, open.sniff(firstByteWait) == "http")
}

// Tap copia um sentido da conversa para quem a le, sem nunca segurar nem mudar o que passa.
type Tap struct {
	count int64
	add   func(int64)
	w     io.Writer
}

func (t *Tap) Write(p []byte) (int, error) {
	t.count += int64(len(p))
	t.add(int64(len(p)))
	if t.w != nil {
		if _, err := t.w.Write(p); err != nil {
			t.w = nil
		}
	}
	return len(p), nil
}

type head struct{ data []byte }

func (h *head) Write(p []byte) (int, error) {
	if room := 2048 - len(h.data); room > 0 {
		h.data = append(h.data, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

// pipe repassa os bytes nos dois sentidos, sem altera-los; o HTTP e lido numa copia.
func (g *Gateway) pipe(client, server net.Conn, f Flow, isHTTP bool) {
	up := &Tap{add: func(n int64) { g.up.Add(n) }}
	down := &Tap{add: func(n int64) { g.down.Add(n) }}
	var sent, received head
	var watch sync.WaitGroup
	var reqW, respW *io.PipeWriter
	if isHTTP {
		var reqR, respR *io.PipeReader
		reqR, reqW = io.Pipe()
		respR, respW = io.Pipe()
		up.w, down.w = reqW, respW
		watch.Add(1)
		go func() {
			defer watch.Done()
			g.watchHTTP(reqR, respR, f)
		}()
	} else {
		up.w, down.w = &sent, &received
	}
	var both sync.WaitGroup
	copyTo := func(dst, src net.Conn, tap *Tap, end *io.PipeWriter) {
		defer both.Done()
		buf := make([]byte, 32<<10)
		for {
			_ = src.SetReadDeadline(time.Now().Add(idleTimeout))
			n, err := src.Read(buf)
			if n > 0 {
				_, _ = tap.Write(buf[:n])
				if g.up.Load() > maxUpload || g.down.Load() > maxDownload {
					if g.limited.CompareAndSwap(false, true) {
						g.rec.Add(Event{Kind: "limit", Error: "limite de tráfego da execução"})
					}
					client.Close()
					server.Close()
					break
				}
				if _, werr := dst.Write(buf[:n]); werr != nil {
					src.Close()
					break
				}
			}
			if err != nil {
				break
			}
		}
		if end != nil {
			end.Close()
		}
		_ = closeWrite(dst)
	}
	both.Add(2)
	go copyTo(server, client, up, reqW)
	go copyTo(client, server, down, respW)
	both.Wait()
	watch.Wait()
	if !isHTTP {
		e := f.event("raw")
		e.Request = &Body{Size: up.count, Preview: sent.data}
		e.Response = &Body{Size: down.count, Preview: received.data}
		g.rec.Add(e)
	}
}

func scheme(f Flow) string {
	if f.TLS {
		return "https"
	}
	return "http"
}

func fullURL(req *http.Request, f Flow) string {
	if req.URL.IsAbs() {
		return req.URL.String()
	}
	host := req.Host
	if host == "" {
		host = f.name()
	}
	if (f.TLS && f.DstPort != 443 || !f.TLS && f.DstPort != 80) && !strings.Contains(host, ":") {
		host = fmt.Sprintf("%s:%d", host, f.DstPort)
	}
	return scheme(f) + "://" + host + req.URL.RequestURI()
}

func headers(h http.Header) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		if len(out) >= 40 {
			break
		}
		out[clip(k, 100)] = clip(strings.Join(v, ", "), 1000)
	}
	return out
}

var codeExt = map[string]bool{
	".exe": true, ".dll": true, ".scr": true, ".ps1": true, ".vbs": true, ".js": false, ".bat": true,
	".cmd": true, ".hta": true, ".jar": true, ".msi": true, ".bin": true, ".dat": true, ".sct": true,
}

// watchHTTP le a copia da conversa. Fora do padrao, para de ler; a conversa segue.
func (g *Gateway) watchHTTP(reqs, resps *io.PipeReader, f Flow) {
	type pending struct {
		event  Event
		method string
		named  bool
	}
	queue := make(chan pending, 64)
	go func() {
		defer close(queue)
		defer reqs.Close()
		r := bufio.NewReader(reqs)
		for {
			req, err := http.ReadRequest(r)
			if err != nil {
				return
			}
			e := f.event("http")
			e.Method, e.URL, e.Headers = req.Method, fullURL(req, f), headers(req.Header)
			if h := req.Host; h != "" {
				e.Host = strings.ToLower(strings.Split(h, ":")[0])
			}
			e.Request = consume(req.Body, req.Header.Get("Content-Encoding"), g.rec.Sink(false, false))
			queue <- pending{e, req.Method, codeExt[strings.ToLower(path.Ext(req.URL.Path))]}
			if req.Header.Get("Upgrade") != "" {
				return
			}
		}
	}()
	r := bufio.NewReader(resps)
	broken := false
	for p := range queue {
		if !broken {
			resp, err := http.ReadResponse(r, &http.Request{Method: p.method})
			for err == nil && resp.StatusCode < 200 && resp.StatusCode != http.StatusSwitchingProtocols {
				resp, err = http.ReadResponse(r, &http.Request{Method: p.method})
			}
			if err != nil {
				broken = true
				resps.Close()
				p.event.Error = "sem resposta"
			} else {
				p.event.Status, p.event.RespType = resp.StatusCode, clip(resp.Header.Get("Content-Type"), 200)
				if resp.StatusCode == http.StatusSwitchingProtocols {
					broken = true
					resps.Close()
				} else {
					p.event.Response = consume(resp.Body, resp.Header.Get("Content-Encoding"), g.rec.Sink(true, p.named))
				}
			}
		}
		g.rec.Add(p.event)
	}
	resps.Close()
}
