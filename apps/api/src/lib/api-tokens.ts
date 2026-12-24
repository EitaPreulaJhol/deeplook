import crypto from 'node:crypto';

import type { FastifyRequest } from 'fastify';

import type { ApiTokenScope } from '../generated/prisma/client';
import type { PublicUser, RoleName } from './auth';
import { passwordState } from './password-policy';
import { resolvePreferences } from './preferences';
import { prisma } from './prisma';

/** Prefixo dos tokens (facilita reconhecer um token vazado em logs e repositorios). */
export const TOKEN_PREFIX = 'dlk_';
/** Validade maxima de um token e quantos ativos cada usuario pode ter. */
export const TOKEN_MAX_DAYS = 90;
export const TOKEN_MAX_ACTIVE = 10;
/**
 * Requisicoes por minuto por token. O feed (item 5.3) tem teto maior: o MISP busca um arquivo por
 * evento, e com centenas de amostras 120 por minuto cortaria a sincronizacao no meio.
 */
const RATE_PER_MINUTE: Record<ApiTokenScope, number> = { SAMPLES: 120, STATUS: 120, FEED: 1200 };
/** Ultimo uso gravado no maximo uma vez por minuto (menos escrita no banco). */
const LAST_USED_EVERY_MS = 60_000;

/**
 * Rotas do escopo SAMPLES: so enviar e consultar amostras. Triagem, relatorios,
 * administracao, conta e download do arquivo continuam so pelo navegador.
 */
export const ALLOWED_ROUTES = new Set([
  // Especificacao OpenAPI destas rotas (item 93).
  'GET /api/openapi.json',
  'POST /api/entries/file',
  'POST /api/entries/url',
  'POST /api/entries/zip',
  'GET /api/entries',
  'GET /api/entries/:id',
  'GET /api/entries/:id/reports',
  'GET /api/entries/:id/events',
  'GET /api/entries/:id/iocs',
  'GET /api/entries/:id/iocs/export',
  'GET /api/entries/:id/reputation',
  'GET /api/entries/:id/antivirus',
  // Analise de funcoes (item 7.2): capacidades, ATT&CK e strings do FLOSS.
  'GET /api/entries/:id/capa',
  // Analise com o Ghidra (item 7.3): o resumo e o pseudo-C. O projeto .gzf (com os bytes da
  // amostra) fica de fora, como o download da amostra. A lista e cada funcao do pseudo-C
  // completo (plans/ghidra-pseudo-c) entram; o download do .c inteiro segue a regra do .gzf.
  'GET /api/entries/:id/ghidra',
  'GET /api/entries/:id/ghidra/functions',
  'GET /api/entries/:id/ghidra/functions/:entry',
  'GET /api/entries/:id/ghidra/search',
  // Sandbox: abrir um ambiente (quem tem papel de analista), acompanhar e ler o relatorio.
  'POST /api/entries/:id/sandbox',
  'GET /api/entries/:id/sandbox/sessions',
  'GET /api/sandbox/:id/report',
]);

/**
 * Rotas do escopo STATUS (item 3.2): so a leitura do status do sistema, para um monitor externo
 * (Uptime Kuma, Zabbix). Fica FORA de ALLOWED_ROUTES de proposito: aquela lista e a da
 * especificacao OpenAPI de quem integra amostras, e cada escopo alcanca so as suas rotas.
 */
export const STATUS_ROUTES = new Set(['GET /api/status']);

/**
 * Rotas do escopo FEED (item 5.3): o TAXII 2.1 e o feed MISP dos indicadores, so leitura. Cada
 * caminho do TAXII vale com e sem a barra final (os clientes variam).
 */
export const FEED_ROUTES = new Set(
  [
    '/api/taxii2/',
    '/api/taxii2/deeplook/',
    '/api/taxii2/deeplook/collections/',
    '/api/taxii2/deeplook/collections/:collectionId/',
    '/api/taxii2/deeplook/collections/:collectionId/objects/',
    '/api/taxii2/deeplook/collections/:collectionId/objects/:objectId/',
    '/api/taxii2/deeplook/collections/:collectionId/objects/:objectId/versions/',
    '/api/taxii2/deeplook/collections/:collectionId/manifest/',
  ]
    .flatMap((path) => [path, path.replace(/\/$/, '')])
    .concat(['/api/feeds/misp/manifest.json', '/api/feeds/misp/:file'])
    .map((path) => `GET ${path}`),
);

/** Escopos que alcancam a rota; vazio = a rota nao aceita token. */
export function scopesFor(route: string): ApiTokenScope[] {
  const scopes: ApiTokenScope[] = [];
  if (ALLOWED_ROUTES.has(route)) scopes.push('SAMPLES');
  if (STATUS_ROUTES.has(route)) scopes.push('STATUS');
  if (FEED_ROUTES.has(route)) scopes.push('FEED');
  return scopes;
}

export function newTokenSecret(): string {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

/** So o hash vai para o banco; o token em si aparece uma unica vez. */
export function hashToken(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Token do cabecalho `Authorization: Bearer ...`; null sem cabecalho ou com
 * outro esquema (segue para o cookie); '' se o Bearer vier malformado.
 */
export function bearerOf(req: FastifyRequest): string | null {
  const header = req.headers.authorization?.trim();
  // Basic com o token como senha, so no feed (item 5.3): clientes TAXII como o do Sentinel so
  // falam Basic. A API nunca pede Basic (sem WWW-Authenticate), entao o navegador nao o guarda.
  if (
    header &&
    /^Basic\s/i.test(header) &&
    FEED_ROUTES.has(`${req.method} ${req.routeOptions.url}`)
  ) {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    return decoded.includes(':') && password ? password : '';
  }
  if (!header || !/^Bearer\b/i.test(header)) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : '';
}

export type TokenAuth = { ok: true; user: PublicUser } | { ok: false; code: number; error: string };

const windows = new Map<string, { start: number; count: number }>();

function overRate(tokenId: string, now: number, limit: number): boolean {
  const w = windows.get(tokenId);
  if (!w || now - w.start >= 60_000) {
    windows.set(tokenId, { start: now, count: 1 });
    if (windows.size > 10_000) {
      for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
    }
    return false;
  }
  w.count += 1;
  return w.count > limit;
}

/**
 * Autentica a requisicao pelo token. Recusa rota fora das listas, token
 * desconhecido, revogado ou vencido, conta suspensa, token de outro escopo e
 * usuario sem a liberacao "Acesso por API" (dada manualmente por um admin).
 */
export async function authenticateToken(req: FastifyRequest, secret: string): Promise<TokenAuth> {
  const route = `${req.method} ${req.routeOptions.url ?? ''}`;
  const scopes = scopesFor(route);
  if (!scopes.length) {
    return {
      ok: false,
      code: 403,
      error: 'Esta rota não aceita token de API (só envio e consulta de amostras).',
    };
  }
  const invalid = { ok: false as const, code: 401, error: 'Token de API inválido ou expirado.' };
  if (!secret.startsWith(TOKEN_PREFIX)) return invalid;

  const token = await prisma.apiToken.findUnique({
    where: { tokenHash: hashToken(secret) },
    include: { user: true },
  });
  const now = Date.now();
  if (!token || token.revokedAt || token.expiresAt.getTime() <= now) return invalid;
  const u = token.user;
  if (u.status !== 'ACTIVE') return invalid;
  // So depois de provar que o token e valido: quem erra o token nao descobre os escopos.
  if (!scopes.includes(token.scope)) {
    return {
      ok: false,
      code: 403,
      error:
        token.scope === 'STATUS'
          ? 'Este token só consulta o status do sistema (GET /api/status).'
          : token.scope === 'FEED'
            ? 'Este token só lê o feed de indicadores (TAXII 2.1 e MISP).'
            : 'Este token não vale para esta rota.',
    };
  }
  // Os tokens de status e de feed sao de um administrador: se a conta deixou de ser, param.
  if ((token.scope === 'STATUS' || token.scope === 'FEED') && u.role !== 'ADMIN') {
    return {
      ok: false,
      code: 403,
      error: 'O dono deste token deixou de ser administrador.',
    };
  }
  const password = passwordState(u);
  if (password.mustChangePassword) {
    return {
      ok: false,
      code: 403,
      error:
        password.passwordChangeReason === 'expired'
          ? 'A senha da conta expirou: defina uma nova pelo navegador antes de usar a API.'
          : 'A conta precisa definir uma nova senha (redefinida pelo admin) antes de usar a API.',
    };
  }
  if (!u.apiAccess) {
    return { ok: false, code: 403, error: 'O acesso por API desta conta não está liberado.' };
  }
  if (overRate(token.id, now, RATE_PER_MINUTE[token.scope])) {
    return {
      ok: false,
      code: 429,
      error: 'Limite de requisições do token atingido. Aguarde 1 minuto.',
    };
  }

  if (
    !token.lastUsedAt ||
    now - token.lastUsedAt.getTime() >= LAST_USED_EVERY_MS ||
    token.lastUsedIp !== req.ip
  ) {
    await prisma.apiToken.update({
      where: { id: token.id },
      data: { lastUsedAt: new Date(now), lastUsedIp: req.ip },
    });
  }

  return {
    ok: true,
    user: {
      id: u.id,
      email: u.email,
      displayName: u.displayName,
      role: u.role as RoleName,
      status: 'ACTIVE',
      createdAt: u.createdAt,
      apiAccess: true,
      ...password,
      twoFactorEnabled: Boolean(u.twoFactorEnabledAt),
      ldap: u.authSource === 'LDAP',
      away: u.away,
      preferences: resolvePreferences(u.preferences),
    },
  };
}
