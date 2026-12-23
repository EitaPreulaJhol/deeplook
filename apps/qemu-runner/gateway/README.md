# netgw: a rede da VM do sandbox

Um processo por VM. O QEMU conecta no socket Unix dele (`-netdev stream`) e entrega quadros Ethernet; uma
pilha TCP/IP em espaço de usuário (gVisor netstack) termina as conexões aqui dentro, sem root, sem `tap` e
sem capacidades extras no container.

| Arquivo      | O que faz                                                        |
| ------------ | ---------------------------------------------------------------- |
| `link.go`    | Quadros, ARP, DHCP e ping                                        |
| `gateway.go` | Para onde vai cada conexão, tetos e portas recusadas             |
| `dns.go`     | DNS (simulado ou pelo proxy) e NTP                               |
| `fake.go`    | Servidores simulados: HTTP, SMTP e FTP                           |
| `relay.go`   | Internet real: discagem pelo proxy, TLS aberto e leitura do HTTP |
| `ca.go`      | CA da execução e certificados                                    |
| `record.go`  | `events.jsonl` e arquivos baixados                               |

Saídas, na pasta `--dir`: `events.jsonl`, `ca.pem`, `keys.log` (SSLKEYLOGFILE) e `files/<sha256>`.

```bash
go test -race ./...
```

O único ponto que disca é `dial`, em `relay.go`, e ele recusa qualquer modo que não seja `internet`.
