package main

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"

	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip/checksum"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

// A rede que a VM ve: a de um roteador domestico, e nao a 10.0.2.0/24 do QEMU, que qualquer
// malware reconhece. O roteador e o DNS sao o mesmo endereco, como nesses roteadores.
var (
	lan       = netip.MustParsePrefix("192.168.1.0/24")
	routerIP  = netip.MustParseAddr("192.168.1.1")
	routerMAC = net.HardwareAddr{0x50, 0xc7, 0xbf, 0x3a, 0x71, 0x0e}
	broadcast = net.HardwareAddr{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}
)

const (
	mtu      = 1500
	maxFrame = 65550
	etherIP4 = 0x0800
	etherARP = 0x0806
)

// Serve atende o QEMU: cada quadro vem com 4 bytes de tamanho (big-endian) na frente.
func (g *Gateway) Serve(conn net.Conn) error {
	defer conn.Close()
	g.wire = conn
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go g.pump(ctx)
	head := make([]byte, 4)
	for {
		if _, err := io.ReadFull(conn, head); err != nil {
			return err
		}
		size := binary.BigEndian.Uint32(head)
		if size > maxFrame {
			return errTooBig
		}
		frame := make([]byte, size)
		if _, err := io.ReadFull(conn, frame); err != nil {
			return err
		}
		g.frame(frame)
	}
}

func (g *Gateway) send(dst net.HardwareAddr, kind uint16, payload []byte) {
	size := max(14+len(payload), 60)
	out := make([]byte, 4+size)
	binary.BigEndian.PutUint32(out, uint32(size))
	copy(out[4:], dst)
	copy(out[10:], routerMAC)
	binary.BigEndian.PutUint16(out[16:], kind)
	copy(out[18:], payload)
	g.wireMu.Lock()
	defer g.wireMu.Unlock()
	_, _ = g.wire.Write(out)
}

// pump leva os pacotes da pilha para a VM.
func (g *Gateway) pump(ctx context.Context) {
	for {
		pkt := g.link.ReadContext(ctx)
		if pkt == nil {
			return
		}
		view := pkt.ToView()
		mac := g.guestMAC.Load()
		if mac != nil {
			g.send(*mac, etherIP4, view.AsSlice())
		}
		view.Release()
		pkt.DecRef()
	}
}

func (g *Gateway) frame(f []byte) {
	if len(f) < 14 {
		return
	}
	src := net.HardwareAddr(f[6:12])
	if src[0]&1 != 0 {
		return
	}
	if cur := g.guestMAC.Load(); cur == nil || cur.String() != src.String() {
		mac := append(net.HardwareAddr(nil), src...)
		g.guestMAC.Store(&mac)
	}
	payload := f[14:]
	switch binary.BigEndian.Uint16(f[12:]) {
	case etherARP:
		g.arp(payload)
	case etherIP4:
		g.ip4(payload)
	}
}

// arp responde so pelo roteador: os outros enderecos da rede nao existem, e a conferencia de
// endereco duplicado do Windows (um ARP pelo proprio IP) nao pode ter resposta.
func (g *Gateway) arp(p []byte) {
	if len(p) < 28 || binary.BigEndian.Uint16(p[6:]) != 1 {
		return
	}
	if target, _ := netip.AddrFromSlice(p[24:28]); target != routerIP {
		return
	}
	out := make([]byte, 28)
	copy(out, p[:6])
	binary.BigEndian.PutUint16(out[6:], 2)
	copy(out[8:], routerMAC)
	copy(out[14:], p[24:28])
	copy(out[18:], p[8:18])
	g.send(net.HardwareAddr(p[8:14]), etherARP, out)
}

func (g *Gateway) ip4(p []byte) {
	h := header.IPv4(p)
	if len(p) < header.IPv4MinimumSize || !h.IsValid(len(p)) {
		return
	}
	p = p[:h.TotalLength()]
	dst := h.DestinationAddress()
	src := h.SourceAddress()
	if h.TransportProtocol() == header.UDPProtocolNumber {
		if u := header.UDP(h.Payload()); len(u) >= header.UDPMinimumSize && u.DestinationPort() == 67 {
			g.dhcp(u.Payload())
			return
		}
	}
	if src != g.cfg.Guest || dst.IsMulticast() || dst == netip.AddrFrom4([4]byte{255, 255, 255, 255}) {
		return
	}
	if lan.Contains(dst) && dst != routerIP {
		return
	}
	if h.TransportProtocol() == header.ICMPv4ProtocolNumber {
		g.ping(p, dst)
		return
	}
	pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(p)})
	g.link.InjectInbound(header.IPv4ProtocolNumber, pkt)
	pkt.DecRef()
}

// ping responde ao eco no modo falso: muito programa pinga um endereco antes de agir. No modo
// internet o ICMP nao sai, e uma resposta daqui seria mentira.
func (g *Gateway) ping(p []byte, dst netip.Addr) {
	ip := header.IPv4(p)
	echo := header.ICMPv4(ip.Payload())
	if len(echo) < header.ICMPv4MinimumSize || echo.Type() != header.ICMPv4Echo {
		return
	}
	e := Event{Kind: "ping", Proto: "icmp", Dst: dst.String(), Host: g.names.Of(dst)}
	if dst != routerIP && (g.cfg.Mode != "fake" || internal(dst)) {
		e.Kind, e.Error = "blocked", "ICMP sem resposta"
		g.noteOnce(e)
		return
	}
	mac := g.guestMAC.Load()
	if mac == nil {
		return
	}
	e.Simulated = true
	if dst != routerIP {
		g.noteOnce(e)
	}
	src := ip.SourceAddress()
	ip.SetSourceAddress(ip.DestinationAddress())
	ip.SetDestinationAddress(src)
	ip.SetTTL(56)
	ip.SetChecksum(0)
	ip.SetChecksum(^ip.CalculateChecksum())
	echo.SetType(header.ICMPv4EchoReply)
	echo.SetChecksum(0)
	echo.SetChecksum(^checksum.Checksum(echo, 0))
	g.send(*mac, etherIP4, p)
}

// dhcp entrega sempre o mesmo endereco.
func (g *Gateway) dhcp(p []byte) {
	if len(p) < 240 || p[0] != 1 || binary.BigEndian.Uint32(p[236:]) != 0x63825363 {
		return
	}
	var kind byte
	var asked netip.Addr
	for o := p[240:]; len(o) >= 2 && o[0] != 255; {
		if o[0] == 0 {
			o = o[1:]
			continue
		}
		n := int(o[1])
		if len(o) < 2+n {
			break
		}
		if v := o[2 : 2+n]; o[0] == 53 && n == 1 {
			kind = v[0]
		} else if o[0] == 50 && n == 4 {
			asked, _ = netip.AddrFromSlice(v)
		}
		o = o[2+n:]
	}
	var reply byte
	switch kind {
	case 1: // DISCOVER
		reply = 2
	case 3: // REQUEST; o template pode pedir o endereco que tinha em outra rede
		if ciaddr, _ := netip.AddrFromSlice(p[12:16]); !asked.IsValid() {
			asked = ciaddr
		}
		reply = 5
		if asked != g.cfg.Guest {
			reply = 6
		}
	case 8: // INFORM
		reply = 5
	default:
		return
	}
	out := make([]byte, 240, 320)
	out[0], out[1], out[2] = 2, 1, 6
	copy(out[4:8], p[4:8])
	copy(out[10:12], p[10:12])
	guest, router := g.cfg.Guest.As4(), routerIP.As4()
	if reply != 6 && kind != 8 {
		copy(out[16:], guest[:])
	}
	copy(out[28:44], p[28:44])
	binary.BigEndian.PutUint32(out[236:], 0x63825363)
	out = append(out, 53, 1, reply, 54, 4)
	out = append(out, router[:]...)
	if reply != 6 {
		if kind != 8 {
			out = append(out, 51, 4, 0, 1, 0x51, 0x80)
		}
		out = append(out, 1, 4, 255, 255, 255, 0, 3, 4)
		out = append(out, router[:]...)
		out = append(out, 6, 4)
		out = append(out, router[:]...)
	}
	out = append(out, 255)

	pkt := make([]byte, 28+len(out))
	ip := header.IPv4(pkt)
	ip.Encode(&header.IPv4Fields{
		TotalLength: uint16(len(pkt)), TTL: 64, Protocol: uint8(header.UDPProtocolNumber),
		SrcAddr: routerIP, DstAddr: netip.AddrFrom4([4]byte{255, 255, 255, 255}),
	})
	ip.SetChecksum(^ip.CalculateChecksum())
	udp := header.UDP(pkt[20:])
	udp.Encode(&header.UDPFields{SrcPort: 67, DstPort: 68, Length: uint16(8 + len(out))})
	copy(pkt[28:], out)
	g.send(broadcast, etherIP4, pkt)
}
