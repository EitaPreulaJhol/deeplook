package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Authority e a CA desta execucao: nasce com a VM e morre com ela.
type Authority struct {
	key   *rsa.PrivateKey
	cert  *x509.Certificate
	leaf  *rsa.PrivateKey
	keys  io.Writer
	mu    sync.Mutex
	cache map[string]*tls.Certificate
}

func serial() *big.Int {
	n, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	return n.Add(n, big.NewInt(1))
}

func NewAuthority(dir string) (*Authority, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	leaf, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber:          serial(),
		Subject:               pkix.Name{Country: []string{"US"}, Organization: []string{"Trusted Network Services"}, CommonName: "Trusted Network Root CA"},
		NotBefore:             now.AddDate(-3, 0, 0),
		NotAfter:              now.AddDate(10, 0, 0),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	// So o certificado vai para o disco; a chave fica na memoria deste processo.
	out := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(filepath.Join(dir, "ca.pem"), out, 0o600); err != nil {
		return nil, err
	}
	keys, err := os.OpenFile(filepath.Join(dir, "keys.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	return &Authority{key: key, cert: cert, leaf: leaf, keys: keys, cache: map[string]*tls.Certificate{}}, nil
}

// Issue cria o certificado do destino. Com o original (modo internet), copia o que o programa
// poderia conferir: o nome, os nomes alternativos e a validade.
func (a *Authority) Issue(name string, like *x509.Certificate) (*tls.Certificate, error) {
	cacheKey := name
	if like != nil {
		sum := sha256.Sum256(like.Raw)
		cacheKey += "|" + hex.EncodeToString(sum[:])
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if c := a.cache[cacheKey]; c != nil {
		return c, nil
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial(),
		Subject:      pkix.Name{CommonName: clip(name, 64)},
		NotBefore:    now.AddDate(0, 0, -20),
		NotAfter:     now.AddDate(0, 0, 70),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if like != nil {
		template.Subject = like.Subject
		template.DNSNames, template.IPAddresses = like.DNSNames, like.IPAddresses
		template.NotBefore, template.NotAfter = like.NotBefore, like.NotAfter
	} else if ip := net.ParseIP(name); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else {
		template.DNSNames = []string{name}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, a.cert, a.leaf.Public(), a.key)
	if err != nil {
		return nil, err
	}
	c := &tls.Certificate{Certificate: [][]byte{der, a.cert.Raw}, PrivateKey: a.leaf}
	if len(a.cache) < 5000 {
		a.cache[cacheKey] = c
	}
	return c, nil
}

// legacyCiphers inclui as cifras antigas: malware velho so fala elas.
func legacyCiphers() []uint16 {
	var out []uint16
	for _, c := range append(tls.CipherSuites(), tls.InsecureCipherSuites()...) {
		out = append(out, c.ID)
	}
	return out
}

func (a *Authority) serverConfig(cert *tls.Certificate, protos []string) *tls.Config {
	return &tls.Config{
		Certificates: []tls.Certificate{*cert},
		MinVersion:   tls.VersionTLS10,
		CipherSuites: legacyCiphers(),
		NextProtos:   protos,
		KeyLogWriter: a.keys,
	}
}

// pickALPN prefere o HTTP/1.1, que o registro sabe ler; se o cliente nao o oferece, repassa.
func pickALPN(offered []string) []string {
	if len(offered) == 0 {
		return nil
	}
	for _, p := range offered {
		if p == "http/1.1" {
			return []string{p}
		}
	}
	return offered
}

func versionName(v uint16) string { return tls.VersionName(v) }

func describe(chain []*x509.Certificate, name string) *Cert {
	leaf := chain[0]
	sum := sha256.Sum256(leaf.Raw)
	c := &Cert{
		Subject: clip(leaf.Subject.String(), 500), Issuer: clip(leaf.Issuer.String(), 500),
		NotAfter: leaf.NotAfter.UTC().Format(time.RFC3339), SHA256: hex.EncodeToString(sum[:]),
	}
	now := time.Now()
	switch {
	case leaf.Subject.String() == leaf.Issuer.String():
		c.Problem = "autoassinado"
	case now.After(leaf.NotAfter):
		c.Problem = "vencido"
	case now.Before(leaf.NotBefore):
		c.Problem = "ainda não vale"
	case leaf.VerifyHostname(strings.TrimSuffix(name, ".")) != nil:
		c.Problem = "não é deste nome"
	}
	return c
}
