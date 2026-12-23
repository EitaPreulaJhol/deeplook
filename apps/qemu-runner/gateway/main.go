// netgw: a rede da VM do sandbox (fase 2 das novas analises). Um processo por VM, sem privilegio
// nenhum: o QEMU entrega os quadros Ethernet num socket Unix (`-netdev stream`) e uma pilha TCP/IP
// em espaco de usuario (gVisor netstack) termina as conexoes aqui dentro. Dois modos:
//
//   - fake: internet simulada. DNS, HTTP(S), SMTP, FTP e NTP respondem algo plausivel e o que o
//     programa mandou fica registrado. Nada sai desta maquina: este modo nem tem codigo de discagem.
//   - internet: as conexoes TCP saem pelo proxy CONNECT (o servico sandbox-egress), que recusa
//     enderecos internos. E-mail e respondido aqui (nunca sai spam) e as portas de propagacao
//     (SMB, RDP, SSH...) sao recusadas.
//
// O TLS e aberto com uma CA gerada na subida; quem a instala na VM e a API. As chaves das sessoes
// saem em keys.log, para o Wireshark abrir o pcap.
package main

import (
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
)

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	log.SetPrefix("[netgw] ")
	socket := flag.String("socket", "", "socket Unix onde o QEMU conecta")
	dir := flag.String("dir", "", "pasta dos registros (events.jsonl, ca.pem, keys.log, files/)")
	mode := flag.String("mode", "fake", "fake ou internet")
	inspect := flag.Bool("tls", true, "abrir o TLS no modo internet")
	proxy := flag.String("proxy", "", "proxy CONNECT de saida (modo internet)")
	resolver := flag.String("dns", "1.1.1.1:53", "servidor DNS (TCP, pelo proxy) do modo internet")
	guest := flag.String("guest", "192.168.1.104", "IP entregue a VM")
	flag.Parse()

	if *socket == "" || *dir == "" || (*mode != "fake" && *mode != "internet") {
		flag.Usage()
		os.Exit(2)
	}
	cfg := Config{Mode: *mode, Inspect: *inspect || *mode == "fake", Dir: *dir, Resolver: *resolver}
	var err error
	if cfg.Guest, err = netip.ParseAddr(*guest); err != nil || !cfg.Guest.Is4() {
		log.Fatalf("IP da VM invalido: %s", *guest)
	}
	if *mode == "internet" {
		u, err := url.Parse(*proxy)
		if err != nil || u.Scheme != "http" || u.Host == "" {
			log.Fatal("o modo internet precisa de --proxy http://host:porta")
		}
		cfg.Proxy = u.Host
	}
	if err := os.MkdirAll(filepath.Join(*dir, "files"), 0o700); err != nil {
		log.Fatal(err)
	}
	gw, err := NewGateway(cfg)
	if err != nil {
		log.Fatal(err)
	}
	_ = os.Remove(*socket)
	ln, err := net.Listen("unix", *socket)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("modo %s, ouvindo em %s", *mode, *socket)
	conn, err := ln.Accept()
	if err != nil {
		log.Fatal(err)
	}
	// Um QEMU so: ninguem mais entra na rede desta VM.
	ln.Close()
	if err := gw.Serve(conn); err != nil && !errors.Is(err, io.EOF) {
		log.Printf("conexao com o QEMU encerrada: %v", err)
	}
	gw.rec.Close()
}
