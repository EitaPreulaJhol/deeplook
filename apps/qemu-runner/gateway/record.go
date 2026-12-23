package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	maxEvents    = 20_000
	maxLogBytes  = 32 << 20
	previewBytes = 8 << 10
	maxSaved     = 20
	maxSavedSize = 32 << 20
)

// Body e um corpo transferido: tamanho e hash do conteudo inteiro, e o comeco dele.
type Body struct {
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256,omitempty"`
	Preview []byte `json:"preview,omitempty"`
	// O arquivo inteiro foi guardado em files/<sha256>.
	Saved bool `json:"saved,omitempty"`
}

type Cert struct {
	Subject  string `json:"subject"`
	Issuer   string `json:"issuer"`
	NotAfter string `json:"notAfter"`
	SHA256   string `json:"sha256"`
	// Por que o certificado nao vale para um cliente comum (autoassinado, vencido, outro nome).
	Problem string `json:"problem,omitempty"`
}

// Event e uma linha do events.jsonl. So os campos do tipo dele vao preenchidos.
type Event struct {
	Seq  int    `json:"seq"`
	Time string `json:"time"`
	// dns, http, tls, mail, ftp, raw, ping, blocked ou limit.
	Kind    string `json:"kind"`
	Proto   string `json:"proto,omitempty"`
	SrcPort uint16 `json:"srcPort,omitempty"`
	Dst     string `json:"dst,omitempty"`
	DstPort uint16 `json:"dstPort,omitempty"`
	Host    string `json:"host,omitempty"`
	// Respondido aqui dentro: nada saiu.
	Simulated bool `json:"simulated,omitempty"`
	TLS       bool `json:"tls,omitempty"`

	QType   string   `json:"qtype,omitempty"`
	Answers []string `json:"answers,omitempty"`

	Method   string            `json:"method,omitempty"`
	URL      string            `json:"url,omitempty"`
	Headers  map[string]string `json:"headers,omitempty"`
	Status   int               `json:"status,omitempty"`
	RespType string            `json:"respType,omitempty"`
	Request  *Body             `json:"request,omitempty"`
	Response *Body             `json:"response,omitempty"`

	Version string `json:"version,omitempty"`
	ALPN    string `json:"alpn,omitempty"`
	Cert    *Cert  `json:"cert,omitempty"`

	User     string   `json:"user,omitempty"`
	Password string   `json:"password,omitempty"`
	From     string   `json:"from,omitempty"`
	To       []string `json:"to,omitempty"`
	Path     string   `json:"path,omitempty"`

	Count int    `json:"count,omitempty"`
	Error string `json:"error,omitempty"`
}

// Recorder grava os eventos em ordem, com teto: um programa em laco nao enche o disco.
type Recorder struct {
	mu    sync.Mutex
	file  *os.File
	dir   string
	seq   int
	bytes int
	saved map[string]bool
	full  bool
}

func NewRecorder(dir string) (*Recorder, error) {
	// Religada, a VM segue o mesmo registro: a numeracao continua.
	before, _ := os.ReadFile(filepath.Join(dir, "events.jsonl"))
	f, err := os.OpenFile(filepath.Join(dir, "events.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	return &Recorder{file: f, dir: dir, seq: bytes.Count(before, []byte{'\n'}), bytes: len(before), saved: map[string]bool{}}, nil
}

func (r *Recorder) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.file.Close()
}

func clip(s string, max int) string {
	if len(s) > max {
		s = s[:max]
	}
	return strings.ToValidUTF8(s, "\uFFFD")
}

func (r *Recorder) Add(e Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.full {
		return
	}
	if r.seq >= maxEvents-1 || r.bytes >= maxLogBytes {
		r.full = true
		e = Event{Kind: "limit", Error: "registro cheio"}
	}
	r.seq++
	e.Seq = r.seq
	e.Time = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	e.Host, e.URL, e.User, e.Password = clip(e.Host, 255), clip(e.URL, 4096), clip(e.User, 255), clip(e.Password, 255)
	e.From, e.Path, e.Error, e.Method = clip(e.From, 320), clip(e.Path, 1024), clip(e.Error, 300), clip(e.Method, 32)
	line, err := json.Marshal(e)
	if err != nil {
		return
	}
	line = append(line, '\n')
	r.bytes += len(line)
	_, _ = r.file.Write(line)
}

// Sink consome um corpo: conta, resume e guarda o comeco; com keep, guarda o arquivo inteiro
// quando parece codigo ou pacote.
type Sink struct {
	rec     *Recorder
	keep    bool
	named   bool
	hash    interface{ Sum([]byte) []byte }
	w       io.Writer
	size    int64
	preview []byte
	tmp     *os.File
	checked bool
}

func (r *Recorder) Sink(keep, named bool) *Sink {
	h := sha256.New()
	return &Sink{rec: r, keep: keep, named: named, hash: h, w: h}
}

func (s *Sink) Write(p []byte) (int, error) {
	_, _ = s.w.Write(p)
	s.size += int64(len(p))
	if room := previewBytes - len(s.preview); room > 0 {
		s.preview = append(s.preview, p[:min(room, len(p))]...)
	}
	if s.keep && !s.checked && len(s.preview) >= 8 {
		s.checked = true
		if s.named || looksLikeCode(s.preview) {
			if f, err := os.CreateTemp(filepath.Join(s.rec.dir, "files"), ".tmp-"); err == nil {
				s.tmp = f
				// O que ja passou esta inteiro no preview: a conferencia e feita nos primeiros bytes.
				if s.size > int64(len(s.preview)) {
					_, _ = f.Write(s.preview[:s.size-int64(len(p))])
					_, _ = f.Write(p)
				} else {
					_, _ = f.Write(s.preview)
				}
				return len(p), nil
			}
		}
	}
	if s.tmp != nil {
		if s.size > maxSavedSize {
			s.drop()
		} else if _, err := s.tmp.Write(p); err != nil {
			s.drop()
		}
	}
	return len(p), nil
}

func (s *Sink) drop() {
	name := s.tmp.Name()
	s.tmp.Close()
	_ = os.Remove(name)
	s.tmp = nil
}

// Body fecha o corpo. complete=false: a conexao caiu no meio, o hash nao identifica o arquivo.
func (s *Sink) Body(complete bool) *Body {
	if s.size == 0 {
		return nil
	}
	b := &Body{Size: s.size, Preview: s.preview}
	if complete {
		b.SHA256 = hex.EncodeToString(s.hash.Sum(nil))
	}
	if s.tmp == nil {
		return b
	}
	if !complete || !s.rec.claim(b.SHA256) {
		b.Saved = complete && s.rec.has(b.SHA256)
		s.drop()
		return b
	}
	name := s.tmp.Name()
	s.tmp.Close()
	s.tmp = nil
	b.Saved = os.Rename(name, filepath.Join(s.rec.dir, "files", b.SHA256)) == nil
	return b
}

func (r *Recorder) claim(sha string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.saved[sha] || len(r.saved) >= maxSaved {
		return false
	}
	r.saved[sha] = true
	return true
}

func (r *Recorder) has(sha string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.saved[sha]
}

func looksLikeCode(b []byte) bool {
	for _, magic := range []string{
		"MZ", "PK\x03\x04", "Rar!", "7z\xbc\xaf", "MSCF", "\x7fELF", "\xd0\xcf\x11\xe0", "#!", "\x4c\x00\x00\x00\x01\x14\x02",
	} {
		if bytes.HasPrefix(b, []byte(magic)) {
			return true
		}
	}
	return false
}

// decode abre o Content-Encoding: o hash e o conteudo guardado sao os do arquivo, nao os do envio.
func decode(body io.Reader, encoding string) io.Reader {
	r := bufio.NewReader(body)
	magic, _ := r.Peek(2)
	if len(magic) < 2 {
		return r
	}
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "gzip", "x-gzip":
		if magic[0] == 0x1f && magic[1] == 0x8b {
			if z, err := gzip.NewReader(r); err == nil {
				return z
			}
		}
	case "deflate":
		if magic[0]&0x0f == 8 && (int(magic[0])<<8|int(magic[1]))%31 == 0 {
			if z, err := zlib.NewReader(r); err == nil {
				return z
			}
		}
	}
	return r
}

// consume le o corpo ate o fim, com teto contra bomba de descompressao.
func consume(body io.Reader, encoding string, s *Sink) *Body {
	const limit = 1 << 30
	n, err := io.Copy(s, io.LimitReader(decode(body, encoding), limit))
	return s.Body(err == nil && n < limit)
}
