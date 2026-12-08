# Interface

Idioma e aparência da interface.

[← Voltar ao README](../README.pt-BR.md)

## Idioma da interface

A interface existe em **português** e em **inglês**. O idioma é escolhido em **Minha Conta >
Preferências > Idioma** (vale para a conta, em qualquer máquina) ou, antes de entrar, no seletor da
barra azul das páginas públicas (fica guardado nesta máquina). Sem escolha, é português, mesmo com o
navegador em inglês. Datas e números seguem o idioma (`13/11/2026` ou `11/13/2026`).

- **Telas:** todas passam pelos dicionários de `apps/web/src/i18n`, um arquivo por área (`entry`,
  `analysis`, `cases`, `admin`...) com o português e o inglês lado a lado em cada linha; o
  TypeScript só aceita as chaves da área, e o teste reprova texto vazio ou `{valores}` diferentes
  entre os idiomas.
- **Erros da API:** a interface manda `Accept-Language` com o idioma dela, e a API traduz `error` e
  `details` das respostas de erro (`apps/api/src/lib/messages-en.ts`, mais de 300 mensagens). Scripts
  que não mandam o cabeçalho continuam recebendo português; para inglês, `Accept-Language: en`.
  O teste `tests/unit/messages-coverage.test.ts` lê o código da API e reprova mensagem de erro sem
  tradução.
- **Status, risco e análises:** o status do sistema, a pontuação de risco e o que as análises
  gravaram (alertas, achados de script, tipo do arquivo, motivos de falha) saem no idioma de quem
  pede (`Accept-Language`), inclusive pelo token de status. O banco guarda o português, e a API
  traduz na saída; registros antigos também saem traduzidos. Ao trocar o idioma, a interface busca
  de novo o que estava em cache.
- **Histórico, notificações e auditoria:** o detalhe que o sistema escreve sai no idioma de quem
  pede; o CSV da auditoria segue o idioma da interface (o link manda `?lang=`, que a API aceita em
  qualquer rota).
- **CSVs e especificação:** os CSVs (lista de amostras, auditoria, relatório gerencial,
  indicadores) seguem o idioma da interface, inclusive o separador (`;` em português, `,` em
  inglês para o Excel), e a especificação OpenAPI sai no idioma de quem pede.
- **Continua em português:** o que as pessoas escrevem (comentários, resoluções, títulos) e as
  exportações STIX e MISP.
- `node scripts/check-i18n.mjs` conta o texto em português solto no código (`--texts` lista cada um)
  e reprova `t()` no topo do módulo ou dentro de `useMemo` sem `locale` nas dependências (o texto não
  acompanharia a troca de idioma). Tabelas de rótulos no topo do módulo usam `localized()`. O CI roda
  com `--max 0`: texto que não é de interface (erro só para quem desenvolve, valor gravado pela API)
  leva um comentário `i18n-ok` com o motivo, na linha ou na anterior.

## Interface (estilo HP Service Manager 9)

A interface imita o **web client do HP Service Manager 9**, sem modernizar: tema
claro, Tahoma 12px, controles de 24px, masthead azul, **Navegador do Sistema** em
árvore, **abas de documento** para cada tela aberta, barra de mensagens única,
toolbar de ações por registro e formulários com rótulo à esquerda. O comportamento
dos controles vem do Carbon Design System; o visual vem dos tokens e do skin:

| Arquivo | Papel |
| --- | --- |
| `src/styles/_tokens.scss` | tokens `--dl-*` (cores, tipografia, medidas) — fonte única de verdade |
| `src/styles/hpsm.scss` | skin do app logado: realinha os tokens `--cds-*` do Carbon e estiliza os componentes `hpsm-*`/`dl-*` |
| `src/styles/auth.scss` | páginas públicas (home, login, cadastro) |
| `src/styles/app.scss` | entrada dos estilos + layout da casca; lista os módulos do Carbon usados (CSS seletivo) |
| `src/styles/_carbon-theme.scss` | tokens do tema claro `g10`, emitidos antes do skin do HPSM |

### Minha Conta e preferências

O nome do usuário no topo abre um submenu (Minha conta, Alterar senha, Preferências,
Sair). Em `/user` o usuário vê seus dados (somente leitura), troca a senha — o que
**encerra todas as sessões** e exige novo login — e ajusta as preferências: página
inicial (padrão: a **Página Inicial** de boas-vindas, `/inicio`), registros por página
e reabrir as abas da sessão anterior. Na aba **Notificações**, cada pessoa escolhe que avisos chegam
à Caixa de entrada; os que pedem ação (atribuição, atraso, relatório devolvido, resolução, pacotes
YARA) sempre chegam.

| Método | Rota | Função |
|---|---|---|
| PATCH | `/api/me/preferences` | Atualiza preferências (parcial) |
| POST | `/api/me/password` | Troca a senha e encerra todas as sessões |

---
