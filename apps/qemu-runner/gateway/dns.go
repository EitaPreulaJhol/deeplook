package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
)

// Names liga nomes e enderecos. No modo falso, cada nome ganha um endereco de 198.18.0.0/15, a
// faixa reservada a testes: nunca e o endereco de alguem, e quem le o relatorio ve que e simulado.
type Names struct {
	mu     sync.Mutex
	byName map[string]netip.Addr
	byAddr map[netip.Addr]string
	next   uint32
}

func NewNames() *Names {
	return &Names{byName: map[string]netip.Addr{}, byAddr: map[netip.Addr]string{}, next: 198<<24 | 18<<16 | 10}
}

func (n *Names) Of(a netip.Addr) string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.byAddr[a]
}

func (n *Names) Learn(name string, a netip.Addr) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.byAddr) < 50_000 {
		n.byAddr[a] = name
	}
}

func (n *Names) Fake(name string) netip.Addr {
	n.mu.Lock()
	defer n.mu.Unlock()
	if a, ok := n.byName[name]; ok {
		return a
	}
	if n.next >= 198<<24|20<<16 {
		n.next = 198<<24 | 18<<16 | 10
	}
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], n.next)
	n.next++
	a := netip.AddrFrom4(b)
	n.byName[name], n.byAddr[a] = a, name
	return a
}

// O endereco que o Windows espera na conferencia de conectividade.
const ncsiHost, ncsiAddr = "dns.msftncsi.com", "131.107.255.255"

// Nomes que nao existem numa internet de verdade (da rede local, ou sem dominio).
func unresolvable(name string) bool {
	if !strings.Contains(name, ".") {
		return true
	}
	for _, suffix := range []string{".local", ".lan", ".home", ".localdomain", ".internal", ".arpa", ".invalid", ".test"} {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return strings.HasPrefix(name, "wpad.") || strings.HasPrefix(name, "isatap.")
}

func (g *Gateway) dns(raw []byte, f Flow, tcp bool) []byte {
	q := new(dns.Msg)
	if q.Unpack(raw) != nil || q.Response || len(q.Question) != 1 {
		return nil
	}
	question := q.Question[0]
	name := strings.ToLower(strings.TrimSuffix(question.Name, "."))
	e := f.event("dns")
	e.Host, e.QType, e.Simulated = name, dns.TypeToString[question.Qtype], true
	if !tcp {
		e.Proto = "udp"
	}
	reply := new(dns.Msg)
	reply.SetReply(q)
	reply.RecursionAvailable = true
	switch {
	case unresolvable(name):
		reply.Rcode = dns.RcodeNameError
	case g.cfg.Mode == "fake":
		g.fakeAnswer(reply, question, name)
	default:
		e.Simulated = false
		answer, err := g.resolve(q)
		if err != nil {
			reply.Rcode, e.Error = dns.RcodeServerFailure, err.Error()
			break
		}
		reply.Rcode, reply.Answer = answer.Rcode, answer.Answer
		// A VM so tem IPv4: sem os AAAA, o programa nao perde tempo num endereco sem rota.
		if question.Qtype == dns.TypeAAAA {
			reply.Answer = nil
		}
	}
	for _, rr := range reply.Answer {
		if a, ok := rr.(*dns.A); ok {
			if ip, ok := netip.AddrFromSlice(a.A.To4()); ok {
				g.names.Learn(name, ip)
			}
		}
		if len(e.Answers) < 10 {
			e.Answers = append(e.Answers, clip(strings.TrimPrefix(rr.String(), rr.Header().String()), 255))
		}
	}
	if reply.Rcode != dns.RcodeSuccess && e.Error == "" {
		e.Error = dns.RcodeToString[reply.Rcode]
	}
	// A mesma consulta em laco (beacon) entra uma vez por minuto.
	if g.dnsNew(name, e.QType) {
		g.rec.Add(e)
	}
	if !tcp {
		reply.Truncate(1232)
	}
	out, err := reply.Pack()
	if err != nil {
		return nil
	}
	return out
}

func (g *Gateway) dnsNew(name, qtype string) bool {
	key := fmt.Sprintf("dns|%s|%s|%d", name, qtype, time.Now().Unix()/60)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.noted[key]++
	return g.noted[key] == 1
}

func (g *Gateway) fakeAnswer(reply *dns.Msg, q dns.Question, name string) {
	head := dns.RR_Header{Name: q.Name, Rrtype: q.Qtype, Class: dns.ClassINET, Ttl: 300}
	switch q.Qtype {
	case dns.TypeA:
		ip := g.names.Fake(name)
		if name == ncsiHost {
			ip = netip.MustParseAddr(ncsiAddr)
		}
		reply.Answer = []dns.RR{&dns.A{Hdr: head, A: net.IP(ip.AsSlice())}}
	case dns.TypeMX:
		reply.Answer = []dns.RR{&dns.MX{Hdr: head, Preference: 10, Mx: "mail." + q.Name}}
	case dns.TypeTXT:
		reply.Answer = []dns.RR{&dns.TXT{Hdr: head, Txt: []string{"v=spf1 a mx ~all"}}}
	}
}

// resolve pergunta ao servidor de verdade, por TCP e pelo proxy.
func (g *Gateway) resolve(q *dns.Msg) (*dns.Msg, error) {
	c, err := g.dial(g.cfg.Resolver)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	conn := &dns.Conn{Conn: tcpOnly{c}}
	if err := conn.WriteMsg(q); err != nil {
		return nil, err
	}
	return conn.ReadMsg()
}

// tcpOnly garante o formato com tamanho na frente, seja qual for a conexao por baixo.
type tcpOnly struct{ net.Conn }

func (g *Gateway) dnsTCP(c net.Conn, f Flow) {
	defer c.Close()
	head := make([]byte, 2)
	for {
		_ = c.SetDeadline(time.Now().Add(30 * time.Second))
		if _, err := io.ReadFull(c, head); err != nil {
			return
		}
		raw := make([]byte, binary.BigEndian.Uint16(head))
		if _, err := io.ReadFull(c, raw); err != nil {
			return
		}
		out := g.dns(raw, f, true)
		if out == nil {
			return
		}
		msg := binary.BigEndian.AppendUint16(nil, uint16(len(out)))
		if _, err := c.Write(append(msg, out...)); err != nil {
			return
		}
	}
}

// ntp responde a hora certa, para o relogio da VM (e a validade dos certificados) nao falhar.
func ntp(p []byte, now time.Time) []byte {
	if len(p) < 48 {
		return nil
	}
	out := make([]byte, 48)
	out[0], out[1], out[2], out[3] = p[0]&0x38|4, 2, p[2], 0xe9
	copy(out[12:], []byte{132, 163, 96, 1})
	stamp := func(at int) {
		binary.BigEndian.PutUint32(out[at:], uint32(now.Unix()+2208988800))
		binary.BigEndian.PutUint32(out[at+4:], uint32((uint64(now.Nanosecond())<<32)/1e9))
	}
	stamp(16)
	copy(out[24:32], p[40:48])
	stamp(32)
	stamp(40)
	return out
}
