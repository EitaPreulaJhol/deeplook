# Usuários e acesso

Papéis, política de senha, AD/LDAP, 2FA, passkeys e tokens de API.

[← Voltar ao README](../README.pt-BR.md)

## Papéis

| Papel | O que pode fazer |
|---|---|
| **USER** (amigo) | Enviar amostras, ver o histórico global (leitura) e "Meus Uploads". |
| **ANALYST** | Tudo do USER + criar relatórios, definir status/veredito. |
| **ADMIN** | Tudo + gerenciar usuários e chaves de ativação. |

---

### Restringir o que o usuário comum vê

Por padrão, todos veem e exportam as amostras de todos. Em **Administração > Configurações**, a opção
"Usuários comuns veem só as amostras que eles mesmos enviaram" fecha isso, na hora e com registro
na Auditoria. Vale também para o token de API.

- **O que fica de fora:** amostra de outra pessoa responde "não encontrada". Listas, CSV, busca,
  ficha de indicador, relacionadas, mapa, avisos e favoritos ficam só com as dele, e o Histórico
  Global sai do menu.
- **O que continua:** a base de conhecimento, inteira. Analistas e admins seguem vendo tudo.

## Política de senha

- **Formato:** mínimo de 8 caracteres, com ao menos um número e um caractere especial
  (o que não é letra, inclusive acentuada, número nem espaço), e no máximo 72 bytes (o
  bcrypt ignora o que vem depois; acentos contam 2). Vale no cadastro, em
  Alterar senha e na tela "Definir nova senha"; senhas antigas fora da regra continuam
  valendo até a próxima troca.
- **Validade:** 90 dias desde a última troca (`PASSWORD_MAX_AGE_DAYS`; `0` desliga).
  Admins não expiram.
  - **Antes de vencer:** nos últimos 7 dias, o topo do app avisa "Sua senha expira em N
    dias. Alterar senha", e a aba Senha mostra a validade.
  - **Vencida:** o login leva à tela "Definir nova senha". Até trocar, o resto do sistema
    e os tokens de API da pessoa ficam bloqueados.
- **Administração:** a aba Usuários mostra "senha expirada".
- **Ao instalar a versão com a política,** a validade das contas existentes começa a
  contar a partir daquele dia.

## Login pelo AD/LDAP (opcional)

Sem `LDAP_URL`, nada muda. Com o AD configurado, a chave de ativação e o cadastro normal
continuam valendo.

- **Quem entra:**
  - quem tem conta local entra como sempre;
  - quem não tem entra com o usuário (ou e-mail) e a senha da rede. A conta é criada no
    primeiro acesso, com nome e e-mail do AD.
- **Papel pelos grupos:** `LDAP_ADMIN_GROUP` dá admin, `LDAP_ANALYST_GROUP` dá
  analista; sem grupo, usuário comum. O papel é atualizado a cada login e a mudança vai
  para a Auditoria.
- **Grupos dentro de grupos:** só valem com `LDAP_NESTED_GROUPS=true`, porque ligar pode dar
  papel a mais gente. A conta de serviço precisa ler o `memberOf` dos grupos. Limites: até 200
  grupos por login, e grupo primário ("Domain Users") e grupos de outro domínio não entram.
- **Senha e 2FA:** contas do AD não têm senha local. Troca, validade e redefinição
  ficam no AD; o 2FA do DeepLook continua valendo.
- **Segurança:**
  - só com TLS: `ldaps://`, ou `ldap://` com `LDAP_STARTTLS=true`, e certificado
    verificado (`LDAP_TLS_CA` com o PEM da CA interna, montado no container da API);
  - a busca usa a conta de serviço, com o valor digitado escapado no filtro;
  - toda falha mostra "Credenciais inválidas", e o motivo real vai para a Auditoria;
  - vale o mesmo limite de tentativas do login;
  - conta suspensa no DeepLook não entra, mesmo com a senha certa;
  - se o e-mail do AD já é de uma conta local, o AD **não** assume essa conta.
- **Quem sai do AD:** de hora em hora, a conta removida ou desativada no AD é suspensa, com
  sessões e tokens revogados, e o evento vai para a Auditoria. Reativar é com o admin. Com o AD
  fora do ar nada muda; se a maioria das contas parecer sumida, o provável é erro de
  configuração, e ninguém é suspenso.
- **Status:** o Status do sistema mostra a linha "AD/LDAP" (conexão, TLS e quantas
  contas do AD existem).

```env
LDAP_URL=ldaps://dc01.empresa.local:636
LDAP_TLS_CA=/run/secrets/ca-empresa.pem
LDAP_BIND_DN=CN=svc-deeplook,OU=Servicos,DC=empresa,DC=local
LDAP_BIND_PASSWORD=...
LDAP_BASE_DN=DC=empresa,DC=local
LDAP_ANALYST_GROUP=CN=SOC-Analistas,OU=Grupos,DC=empresa,DC=local
LDAP_ADMIN_GROUP=CN=SOC-Admins,OU=Grupos,DC=empresa,DC=local
# opcional: LDAP_USER_FILTER (padrão: sAMAccountName, userPrincipalName ou mail = {login})
```

## Autenticação em dois fatores (2FA)

Opcional, por usuário, em **Minha Conta > 2FA**:

1. **Ativar 2FA** mostra um QR code (e a chave para digitar à mão) para um aplicativo
   autenticador: Google Authenticator, Microsoft Authenticator, Aegis, 1Password etc.
2. Um código de 6 dígitos do aplicativo confirma a ativação.
3. Aparecem **10 códigos de recuperação**, uma única vez, com Copiar e Baixar. Cada um
   substitui o código do aplicativo em um login (ex.: celular perdido).

- **Login:** com 2FA ativo, depois da senha vem a etapa "Código". A sessão só é criada com
  o código certo. Quem entra com um código de recuperação é levado à aba 2FA com um aviso.
- **Gerar novos códigos** e **Desativar 2FA** pedem a senha e um código.
- **Admin:** a aba Usuários mostra quem tem 2FA e tem **Desativar 2FA** para quem perdeu
  o celular e os códigos (confirme a identidade antes).
- **Segurança:**
  - padrão TOTP (RFC 6238);
  - segredo guardado cifrado (AES-GCM) com a chave de dados: o `DATA_KEY` do `.env` ou, sem ele,
    uma chave derivada do `SESSION_SECRET`;
  - códigos de recuperação só como hash;
  - um código não vale duas vezes;
  - 5 tentativas a cada 5 minutos na etapa do código;
  - tudo entra na auditoria.
- **Chave de dados (`DATA_KEY`):** defina-a (`openssl rand -hex 32`, diferente do
  `SESSION_SECRET`) e guarde-a junto do backup. Na subida seguinte a API recifra com ela os 2FA
  já ativados, e a partir daí o `SESSION_SECRET` pode ser trocado sem afetar o 2FA. Para trocar
  o próprio `DATA_KEY`, ponha a chave nova em `DATA_KEY` e a antiga em `DATA_KEY_PREVIOUS`,
  reinicie e, quando o status do sistema (Configuração) disser que a troca terminou, apague o
  `DATA_KEY_PREVIOUS`.
- **Sem `DATA_KEY`** (modo antigo), trocar o `SESSION_SECRET` invalida os 2FA já ativados,
  porque o segredo não decifra mais; o status do sistema avisa enquanto houver conta nessa
  situação. O login avisa que o 2FA precisa ser reconfigurado; os códigos de recuperação
  continuam valendo, e o admin pode desativar o 2FA para a pessoa ativar de novo.
- **Tokens de API** não passam pelo 2FA (são para scripts).

## Passkeys (login alternativo)

Opcional, por usuário, em **Minha Conta > Passkeys**. Uma passkey (WebAuthn) deixa a pessoa entrar com a
biometria, o PIN ou a chave de segurança do aparelho, sem digitar a senha:

- **Cadastro:** só depois de entrar, com a conta já criada. Pede de novo a senha (e o código do 2FA, se a
  conta usa 2FA), porque a passkey entra sem senha. Até 10 por conta; cada uma tem nome, data de cadastro e
  último uso. Remover uma impede que ela entre.
- **Entrar:** a tela de login tem **Entrar com passkey**. O aparelho lista as contas dele e a pessoa escolhe
  uma; não se digita o e-mail. A senha continua valendo como antes.
- **Senha e 2FA:** a passkey exige a verificação do usuário (biometria ou PIN), então vale por senha e
  segundo fator: entrando com ela, o código do 2FA não é pedido. Conta do AD entra pelo AD e não tem passkeys.
- **Admin:** redefinir a senha de um usuário também remove as passkeys dele. Todo cadastro, remoção e
  login recusado vai para a auditoria.
- **Endereço:** a passkey fica amarrada ao endereço em que foi cadastrada, e os navegadores só a oferecem
  em HTTPS (ou `localhost`). Defina `WEBAUTHN_ORIGIN` (ex.: `https://deeplook.empresa.com`; vários,
  separados por vírgula) para fixar o endereço aceito; vazio, vale o da própria página. `WEBAUTHN_RP_ID`
  muda o domínio da credencial (padrão: o host do primeiro endereço). Trocar o domínio faz as passkeys
  cadastradas deixarem de funcionar.

## Acesso por API (tokens pessoais)

Scripts podem enviar e consultar amostras com um token pessoal, sem passar pelo navegador.

1. Um **admin** libera o usuário em Administração > Usuários > **Liberar API**. Sem essa
   liberação, nenhum token vale.
2. O usuário gera o token em **Minha Conta > Tokens de API** (validade de até 90 dias).
   O token aparece uma única vez.
3. Use no cabeçalho `Authorization`:

```bash
# listar as próprias amostras
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/entries?scope=mine"
# enviar um arquivo
curl -H "Authorization: Bearer dlk_..." -F file=@amostra.exe -F tags=phishing \
  "https://deeplook.exemplo/api/entries/file"
# enviar um link
curl -H "Authorization: Bearer dlk_..." -H "Content-Type: application/json" \
  -d '{"url":"https://site-suspeito.exemplo","title":"Link do e-mail"}' \
  "https://deeplook.exemplo/api/entries/url"
```

- **Permitido:** enviar arquivos, `.zip` (`/api/entries/zip`) e links; listar e consultar
  amostras, relatórios, histórico e IOCs.
- **Fora do token (403):** baixar o arquivo, triagem, relatórios, conta e administração.
- **Documentação:** Minha Conta > Tokens de API > **Documentação da API** (`/user/api`)
  lista as rotas, os campos e exemplos. A especificação OpenAPI 3.1 está em
  `/api/openapi.json` (com sessão ou token) e é gerada das validações das rotas.
- **Limite:** 120 requisições por minuto por token.
- **Troca de senha:** trocar a senha ou tê-la redefinida pelo admin revoga os tokens; a troca
  por validade vencida, não.
- **Revogação:** o usuário revoga em Minha Conta; o admin revoga um token na aba Tokens de
  API ou retira a liberação, o que revoga todos de uma vez. Suspender a conta também corta
  o acesso.

### Monitoramento: o status do sistema por token

Um monitor externo (Uptime Kuma, Zabbix...) lê o mesmo status da tela **Administração >
Status**, sem raspar HTML, com um token de finalidade **Monitoramento**:

1. Um **admin** com o "Acesso por API" liberado gera o token em **Minha Conta > Tokens de
   API**, escolhendo a finalidade *Monitoramento: só ler o status do sistema* (só
   administradores veem essa opção).
2. O monitor consulta:

```bash
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/status"
# 503 quando a situação geral é "error" (para monitor que só olha o código HTTP)
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/status?strict=1"
```

- A resposta traz `overall` (`ok`, `warn` ou `error`, a pior das verificações), `checkedAt` e a
  lista `checks` (banco, MinIO, antivírus, filas, **integridade dos arquivos**...).
- **Só leitura e só esta rota:** o token de status não alcança amostras, administração nem
  qualquer outra rota, e o token de amostras não lê o status. Se o dono deixar de ser admin,
  o token para de valer na hora.
- **Cache de 10 s** (e uma verificação por vez): `checkedAt` mostra a idade, e um monitor que
  pergunta de segundos em segundos não vira uma enxurrada de consultas ao banco, ao MinIO, ao
  ClamAV e ao LDAP. Use `GET`; `HEAD` não vale para token.
- Não confundir com `/api/health/ready`, que é pública e só diz *ok* ou *não* (usada pelo
  compose): o status por token é autenticado e traz o detalhe (endereços, versões, latências).

### Feed de indicadores: TAXII 2.1 e MISP

Outra ferramenta busca os indicadores sozinha, sem ninguém exportar arquivo, com um token de
finalidade **Feed de indicadores** (só **admin** gera, com o "Acesso por API" liberado):

- **TAXII 2.1** (OpenCTI, Microsoft Sentinel e outros): descoberta em `/api/taxii2/`, raiz
  `/api/taxii2/deeplook/` e uma coleção, **Indicadores do DeepLook**. Ela tem os objetos (com
  `added_after`, `limit`, `next`, `match[type]` e `match[id]`), o objeto, as versões e o
  manifesto. Autenticação por `Authorization: Bearer <token>` ou **Basic** com qualquer usuário e
  o token como senha (o conector TAXII do Sentinel só fala Basic). O Basic vale só nestas rotas.
- **Feed MISP**: no MISP, *Sync Actions > Feeds > Add Feed*, formato **MISP Feed**, URL
  `https://deeplook.exemplo/api/feeds/misp` e, em *Headers*, `Authorization: Bearer <token>`.
  O MISP lê o `manifest.json` e busca um evento por amostra.

```bash
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/taxii2/"
curl -u "feed:dlk_..." "https://deeplook.exemplo/api/taxii2/deeplook/collections/"
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/feeds/misp/manifest.json"
```

- **O que sai:** só os indicadores de amostras **maliciosas ou suspeitas**, fora da lixeira, e
  **nunca** os da lista de permitidos nem os **domínios da empresa** (com subdomínios, e-mails e
  URLs deles). Um indicador que também aparece numa amostra limpa sai com o veredito da pior.
- **Os mesmos ids** dos arquivos `.stix.json` e `.misp.json` da ficha: quem já importou um
  arquivo não ganha duplicata.
- **Atualização:** a versão de cada indicador é a última mudança das amostras dele, então quem
  busca com `added_after` recebe também a amostra que **virou** maliciosa depois. O conjunto é
  recalculado no máximo a cada minuto. Quando uma amostra deixa de ser maliciosa, o indicador
  some da coleção, mas o TAXII não avisa quem já o tinha.
- **Endereço público:** os links da descoberta usam `https` quando `COOKIE_SECURE=true` (atrás
  do Tunnel, o nginx recebe `http`).
- **Limite:** 1200 pedidos por minuto para este token (o MISP busca um arquivo por evento); os
  outros seguem com 120. Se o dono deixar de ser admin, o token para de valer.
