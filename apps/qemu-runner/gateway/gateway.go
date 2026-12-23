package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/icmp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"
)

var errTooBig = errors.New("quadro grande demais")

type Config struct {
	Mode     string
	Inspect  bool
	Dir      string
	Proxy    string
	Resolver string
	Guest    netip.Addr
}

type Gateway struct {
	cfg      Config
	rec      *Recorder
	ca       *Authority
	names    *Names
	stack    *stack.Stack
	link     *channel.Endpoint
	wire     net.Conn
	wireMu   sync.Mutex
	guestMAC atomic.Pointer[net.HardwareAddr]

	mu sync.Mutex
	// Conexoes de dados do FTP simulado, pela porta anunciada no PASV.
	passive map[uint16]chan net.Conn
	// Destinos cujo cliente recusou a nossa CA: passam sem abrir.
	pinned map[string]bool
	// O que ja foi registrado como barrado ou sem resposta, para nao repetir a cada pacote.
	noted map[string]int

	up, down atomic.Int64
	limited  atomic.Bool
	conns    atomic.Int64
	rateMu   sync.Mutex
	rateAt   time.Time
	rate     int
}

const (
	nic = 1
	// Tetos do modo internet, por execucao: a VM nao serve para atacar terceiros.
	maxUpload     = 50 << 20
	maxDownload   = 1 << 30
	maxConns      = 200
	maxConnsMin   = 600
	idleTimeout   = 10 * time.Minute
	firstByteWait = 1500 * time.Millisecond
)

// Portas de e-mail: respondidas aqui nos dois modos.
var mailPorts = map[uint16]bool{25: true, 26: true, 465: true, 587: true, 2525: true}

// Portas de propagacao e de forca bruta: recusadas no modo internet.
var spreadPorts = map[uint16]bool{
	22: true, 23: true, 135: true, 137: true, 138: true, 139: true, 445: true, 1433: true, 2323: true,
	3306: true, 3389: true, 5432: true, 5900: true, 5985: true, 5986: true, 6379: true,
}

func NewGateway(cfg Config) (*Gateway, error) {
	rec, err := NewRecorder(cfg.Dir)
	if err != nil {
		return nil, err
	}
	ca, err := NewAuthority(cfg.Dir)
	if err != nil {
		return nil, err
	}
	g := &Gateway{
		cfg: cfg, rec: rec, ca: ca, names: NewNames(),
		passive: map[uint16]chan net.Conn{}, pinned: map[string]bool{}, noted: map[string]int{},
	}
	g.stack = stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol, icmp.NewProtocol4},
	})
	g.link = channel.New(4096, mtu, "")
	fail := func(what string, e tcpip.Error) error { return fmt.Errorf("%s: %s", what, e) }
	if e := g.stack.CreateNIC(nic, g.link); e != nil {
		return nil, fail("placa", e)
	}
	// Qualquer destino e "nosso": a pilha termina a conexao no endereco que a VM pediu.
	if e := g.stack.SetPromiscuousMode(nic, true); e != nil {
		return nil, fail("modo promiscuo", e)
	}
	if e := g.stack.SetSpoofing(nic, true); e != nil {
		return nil, fail("spoofing", e)
	}
	g.stack.SetRouteTable([]tcpip.Route{{Destination: header.IPv4EmptySubnet, NIC: nic}})
	sack := tcpip.TCPSACKEnabled(true)
	g.stack.SetTransportProtocolOption(tcp.ProtocolNumber, &sack)
	g.stack.SetTransportProtocolHandler(tcp.ProtocolNumber, tcp.NewForwarder(g.stack, 0, 256, g.onTCP).HandlePacket)
	g.stack.SetTransportProtocolHandler(udp.ProtocolNumber, udp.NewForwarder(g.stack, g.onUDP).HandlePacket)
	return g, nil
}

// Flow identifica uma conexao nos eventos.
type Flow struct {
	SrcPort uint16
	Dst     netip.Addr
	DstPort uint16
	Host    string
	TLS     bool
}

func (g *Gateway) flow(id stack.TransportEndpointID) Flow {
	dst := id.Local.Addr().Unmap()
	return Flow{SrcPort: id.Remote.Port(), Dst: dst, DstPort: id.Local.Port(), Host: g.names.Of(dst)}
}

func (f Flow) event(kind string) Event {
	return Event{Kind: kind, Proto: "tcp", SrcPort: f.SrcPort, Dst: f.Dst.String(), DstPort: f.DstPort, Host: f.Host, TLS: f.TLS}
}

// name e o nome do destino, ou o endereco quando a VM nao o resolveu.
func (f Flow) name() string {
	if f.Host != "" {
		return f.Host
	}
	return f.Dst.String()
}

func internal(a netip.Addr) bool {
	return a.IsPrivate() || a.IsLoopback() || a.IsLinkLocalUnicast() || a.IsUnspecified() || !a.IsGlobalUnicast()
}

// noteOnce registra um destino barrado uma vez so.
func (g *Gateway) noteOnce(e Event) {
	key := fmt.Sprintf("%s|%s|%s|%d|%s", e.Kind, e.Proto, e.Dst, e.DstPort, e.Error)
	g.mu.Lock()
	g.noted[key]++
	first := g.noted[key] == 1 && len(g.noted) < 2000
	g.mu.Unlock()
	if first {
		g.rec.Add(e)
	}
}

func (g *Gateway) refuse(r *tcp.ForwarderRequest, f Flow, reason string) {
	r.Complete(true)
	if reason != "" {
		e := f.event("blocked")
		e.Error = reason
		g.noteOnce(e)
	}
}

func accept(r *tcp.ForwarderRequest) net.Conn {
	var wq waiter.Queue
	ep, err := r.CreateEndpoint(&wq)
	if err != nil {
		r.Complete(true)
		return nil
	}
	r.Complete(false)
	return gonet.NewTCPConn(&wq, ep)
}

func (g *Gateway) onTCP(r *tcp.ForwarderRequest) {
	f := g.flow(r.ID())
	g.mu.Lock()
	data := g.passive[f.DstPort]
	delete(g.passive, f.DstPort)
	g.mu.Unlock()
	if data != nil {
		if c := accept(r); c != nil {
			data <- c
		}
		return
	}
	switch {
	case f.DstPort == 53:
		if c := accept(r); c != nil {
			g.dnsTCP(c, f)
		}
		return
	case f.Dst == routerIP:
		g.refuse(r, f, "")
		return
	case internal(f.Dst):
		g.refuse(r, f, "rede interna")
		return
	case g.cfg.Mode == "fake" || mailPorts[f.DstPort]:
		if c := accept(r); c != nil {
			defer c.Close()
			g.simulate(c, f)
		}
		return
	case spreadPorts[f.DstPort]:
		g.refuse(r, f, "porta de propagação")
		return
	}
	if why := g.admit(); why != "" {
		g.refuse(r, f, why)
		return
	}
	g.conns.Add(1)
	defer g.conns.Add(-1)
	// Disca antes de aceitar: destino fora do ar continua fora do ar para a VM.
	out, err := g.dial(netip.AddrPortFrom(f.Dst, f.DstPort).String())
	if err != nil {
		g.refuse(r, f, err.Error())
		return
	}
	defer out.Close()
	c := accept(r)
	if c == nil {
		return
	}
	defer c.Close()
	g.relay(c, out, f)
}

// admit aplica os tetos do modo internet.
func (g *Gateway) admit() string {
	if g.up.Load() > maxUpload || g.down.Load() > maxDownload {
		return "limite de tráfego da execução"
	}
	if g.conns.Load() >= maxConns {
		return "limite de conexões simultâneas"
	}
	g.rateMu.Lock()
	defer g.rateMu.Unlock()
	if now := time.Now(); now.Sub(g.rateAt) > time.Minute {
		g.rateAt, g.rate = now, 0
	}
	g.rate++
	if g.rate > maxConnsMin {
		return "limite de conexões por minuto"
	}
	return ""
}

func (g *Gateway) onUDP(r *udp.ForwarderRequest) bool {
	id := r.ID()
	f := g.flow(id)
	if f.DstPort != 53 && f.DstPort != 123 {
		if f.Dst != routerIP {
			// Sem resposta: o QUIC cai para TCP, que e aberto; o resto fica anotado.
			e := f.event("blocked")
			e.Proto, e.Error = "udp", "UDP sem resposta"
			g.noteOnce(e)
		}
		return true
	}
	var wq waiter.Queue
	ep, err := r.CreateEndpoint(&wq)
	if err != nil {
		return true
	}
	c := gonet.NewUDPConn(&wq, ep)
	go func() {
		defer c.Close()
		buf := make([]byte, 4096)
		for {
			_ = c.SetDeadline(time.Now().Add(15 * time.Second))
			n, err := c.Read(buf)
			if err != nil {
				return
			}
			var out []byte
			if f.DstPort == 53 {
				out = g.dns(buf[:n], f, false)
			} else {
				out = ntp(buf[:n], time.Now())
			}
			if out != nil {
				_, _ = c.Write(out)
			}
		}
	}()
	return true
}

// Peeked e uma conexao cujo comeco ja foi lido para saber o protocolo.
type Peeked struct {
	net.Conn
	r *bufio.Reader
}

func peekable(c net.Conn) *Peeked            { return &Peeked{c, bufio.NewReaderSize(c, 16<<10)} }
func (p *Peeked) Read(b []byte) (int, error) { return p.r.Read(b) }
func (p *Peeked) CloseWrite() error          { return closeWrite(p.Conn) }

func closeWrite(c net.Conn) error {
	if w, ok := c.(interface{ CloseWrite() error }); ok {
		return w.CloseWrite()
	}
	return c.Close()
}

// sniff olha o comeco da conversa sem consumir: "tls", "http", "raw" ou "" (nada ate o prazo).
func (p *Peeked) sniff(wait time.Duration) string {
	_ = p.SetReadDeadline(time.Now().Add(wait))
	defer p.SetReadDeadline(time.Time{})
	if _, err := p.r.Peek(1); err != nil {
		return ""
	}
	_ = p.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	head, _ := p.r.Peek(3)
	if len(head) == 3 && head[0] == 0x16 && head[1] == 3 && head[2] <= 4 {
		return "tls"
	}
	head, _ = p.r.Peek(8)
	for _, m := range []string{
		http.MethodGet, http.MethodPost, http.MethodHead, http.MethodPut, http.MethodDelete,
		http.MethodOptions, http.MethodPatch, http.MethodConnect, "PROPFIND",
	} {
		if n := min(len(m)+1, 8); len(head) >= n && bytes.Equal(head[:n], []byte(m + " ")[:n]) {
			return "http"
		}
	}
	return "raw"
}
