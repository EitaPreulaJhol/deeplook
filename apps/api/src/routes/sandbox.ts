import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import WebSocket from 'ws';
import { z } from 'zod';

import { env, sandboxEnabled, sandboxMock } from '../env';
import type { Prisma } from '../generated/prisma/client';
import { API_CATEGORIES, monitorAvailable, sampleMutexes } from '../lib/api-monitor';
import { audit } from '../lib/audit';
import { isAnalyst, loadUser, requireUser } from '../lib/auth';
import { attackMatrix, sessionBehaviors } from '../lib/behavior';
import { configFamilies, type ConfigResult } from '../lib/config-extract';
import { localizeText } from '../lib/data-language';
import { type Lang, requestLang } from '../lib/error-language';
import { recordEvent } from '../lib/events';
import { attachMockVnc } from '../lib/mock-vnc';
import { networkCaptureEnabled } from '../lib/network-capture';
import { collectNetwork, eventOwners, NETWORK_KINDS, networkEvents } from '../lib/network-events';
import { networkOwners, withOwners } from '../lib/network-owners';
import type { PeInfo } from '../lib/pe-analysis';
import { prisma } from '../lib/prisma';
import { processTree } from '../lib/process-tree';
import { riskOf } from '../lib/risk-score';
import { s3 } from '../lib/s3';
import { type SampleTree, sampleTree } from '../lib/sample-tree';
import {
  createSession,
  dispose,
  entryOs,
  getSession,
  latestSessionForEntry,
  listSessions,
  sampleFileName,
  sandboxReady,
} from '../lib/sandbox';
import { type GuestProcess, newProcesses } from '../lib/sandbox-artifacts';
import { autoPosition } from '../lib/sandbox-auto';
import { BROWSERS } from '../lib/sandbox-autorun';
import { compareSessions } from '../lib/sandbox-compare';
import {
  consoleWsUrl,
  control,
  controlAuth,
  controlNode,
  controlOrigin,
  controlRaw,
  controlVersion,
  createVncProxy,
  runnerFileWrite,
  runnerProfiles,
  storageSupportsIso,
  templateExists,
  verifyControlTls,
  waitTask,
} from '../lib/sandbox-control';
import { droppedBusy, droppedEnabled, recoverDropped } from '../lib/sandbox-dropped';
import type { Click } from '../lib/sandbox-interact';
import { LOCALE_IDS } from '../lib/sandbox-locale';
import { captureMemory, memdumpEnabled } from '../lib/sandbox-memdump';
import { networkOptions } from '../lib/sandbox-network';
import { rebootGuest } from '../lib/sandbox-reboot';
import { type RecordedFrame, recordedFrame } from '../lib/sandbox-recording';
import { scriptIndicators, scriptViews } from '../lib/sandbox-scripts';
import { activeSigmaCount, sigmaManifest } from '../lib/sigma-rules';
import { reevaluateSigma, sigmaHitsView } from '../lib/sigma-store';
import { suricataIndicators, type SuricataResult } from '../lib/suricata';
import {
  apiTime,
  describeEvent,
  DETAIL_KINDS,
  entrySysmonIndicators,
  sampleRunLists,
  sampleStart,
  sysmonOffset,
  sysmonTimeline,
  sysmonTimelineAll,
  sysmonView,
  TIMELINE_KINDS,
  TIMELINE_PAGE,
  type TimelineKind,
} from '../lib/sysmon-store';
import { sendValidationError } from '../lib/validation';

const ACTIVE = ['REQUESTED', 'PROVISIONING', 'RUNNING', 'STOPPING'] as const;

/** Senha efemera do console por sessao (o noVNC busca sob demanda no handshake). */
const consoleAuth = new Map<string, { password: string; expiresAt: number }>();

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function notEnabled(reply: FastifyReply) {
  return reply
    .code(503)
    .send({ error: 'O sandbox não está habilitado neste servidor (SANDBOX_ENABLED).' });
}

/** Teto do que o navegador manda antes de o console do runner abrir (o noVNC manda quase nada). */
const PENDING_MAX_BYTES = 1024 * 1024;

function rawSize(data: WebSocket.RawData): number {
  if (Array.isArray(data)) return data.reduce((sum, part) => sum + part.byteLength, 0);
  return data.byteLength;
}

/** A sessao do cookie continua valendo e a pessoa ainda pode operar este ambiente? */
async function stillAllowed(req: FastifyRequest, analystId: string): Promise<boolean> {
  const user = await loadUser(req);
  return Boolean(user && !user.mustChangePassword && canOperate({ analystId }, user));
}

/** Admin, ou o dono que continua analista: quem perdeu o papel nao opera o que abriu. */
function canOperate(
  session: { analystId: string; auto?: boolean },
  user: { id: string; role: string },
) {
  return (
    user.role === 'ADMIN' ||
    // O automatico nao e de ninguem: qualquer analista assume.
    (user.role === 'ANALYST' && (session.auto || session.analystId === user.id))
  );
}

/** Carrega a sessao garantindo que o usuario pode ver/operar (dono ou admin). */
async function loadOwned(
  id: string,
  user: { id: string; role: string },
  reply: FastifyReply,
): Promise<Awaited<ReturnType<typeof getSession>> | null> {
  const session = await getSession(id);
  if (!session) {
    reply.code(404).send({ error: 'Ambiente não encontrado.' });
    return null;
  }
  if (!canOperate(session, user)) {
    reply.code(403).send({ error: 'Este ambiente pertence a outro analista.' });
    return null;
  }
  return session;
}

/** Estado atual da VM no runner (best effort: nunca derruba a resposta). */
async function liveVmStatus(session: {
  vmid: number | null;
  node: string;
}): Promise<string | null> {
  if (!session.vmid) return null;
  try {
    const data = await control<{ status?: string }>(
      `/nodes/${session.node}/qemu/${session.vmid}/status/current`,
    );
    return data?.status ?? null;
  } catch {
    return null;
  }
}

/** O motivo de falha da execucao automatica sai no idioma de quem pede. */
function localizeSession<T extends { autoRunError?: string | null }>(session: T, lang: Lang): T {
  return session.autoRunError
    ? { ...session, autoRunError: localizeText(session.autoRunError, lang) }
    : session;
}

/** Funcoes exportadas que o dialogo sugere. */
const DLL_EXPORTS_MAX = 200;

/** As funcoes que a DLL exporta (o nome ou #ordinal); null se a amostra nao e uma DLL. */
async function dllExportsOf(entryId: string): Promise<string[] | null> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { originalFilename: true, staticInfo: true },
  });
  const symbols = (entry?.staticInfo as { pe?: PeInfo | null } | null)?.pe?.exports?.symbols ?? [];
  if (!/\.dll$/i.test(entry?.originalFilename ?? '')) return null;
  return symbols.slice(0, DLL_EXPORTS_MAX).map((s) => s.name ?? `#${s.ordinal}`);
}

const sampleOsOf = async (entryId: string) => {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { originalFilename: true, staticInfo: true, url: true },
  });
  return entry ? { sampleOs: entryOs(entry), link: Boolean(entry.url) } : null;
};

/** Opcoes de inicio do ambiente (dialogo "Abrir ambiente isolado"; ajustes, item 5). */
const LaunchBody = z.object({
  autoRun: z.boolean().optional(),
  /** Ate o SANDBOX_TTL_MINUTES (o mesmo teto de cada extensao). */
  minutes: z
    .number()
    .int()
    .min(5)
    .refine((m) => m <= env.SANDBOX_TTL_MINUTES, {
      message: `use até ${env.SANDBOX_TTL_MINUTES} minutos`,
    })
    .optional(),
  capture: z.boolean().optional(),
  /** Dump de memoria depois da execucao automatica (plans/novas-analises, item 3). */
  memoryDump: z.boolean().optional(),
  /** Argumentos da amostra na execucao automatica (uma linha). */
  args: z
    .string()
    .trim()
    .max(300, 'use até 300 caracteres')
    .regex(/^[^\p{Cc}]*$/u, 'não use quebras de linha nem caracteres de controle')
    .optional(),
  /** Funcao exportada da DLL: o nome ou #ordinal. */
  dllExport: z
    .string()
    .trim()
    .max(200, 'use até 200 caracteres')
    .regex(/^(#\d{1,5}|[\w?@$.<>:~-]+)?$/, 'informe o nome da função ou #ordinal')
    .optional(),
  /** Modo de rede (lib/sandbox-network.ts). */
  network: z.enum(['isolated', 'fake', 'internet']).optional(),
  /** Abrir o TLS no modo internet. */
  tlsInspect: z.boolean().optional(),
  /** Usuario simulado: mouse e cliques nos botoes que fazem a amostra andar. */
  interact: z.boolean().optional(),
  /** Reiniciar o Windows depois da execucao (SANDBOX_REBOOT_DELAY_S). */
  reboot: z.boolean().optional(),
  /** Monitor de API na amostra (so Windows). */
  apiMonitor: z.boolean().optional(),
  /** Idioma, teclado, regiao e fuso da VM. */
  locale: z.enum(LOCALE_IDS).optional(),
  /** O navegador que abre um link. */
  browser: z.enum(BROWSERS).optional(),
  /** Perfil de hardware/template construido no runner. */
  profile: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]*$/, 'perfil inválido')
    .optional(),
});

/** Formato da exportacao da linha do tempo (plans/ajustes-usabilidade, item 6). */
const ExportFormat = z.object({ format: z.enum(['csv', 'json']).default('csv') });

/**
 * Celula de CSV. O texto vem da amostra (linhas de comando, chaves, nomes): o que comecaria uma
 * formula na planilha (=, +, -, @, tab, CR) ganha um apostrofo na frente.
 */
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Filtros da linha do tempo de uma execucao (plans/sandbox-execucoes, fase 3). */
const CompareQuery = z.object({
  /** sample: so a amostra e o que ela abriu (padrao); all: tudo. */
  scope: z.enum(['sample', 'all']).optional(),
});

/** Com o TLS aberto, o certificado e o JA3S que estao no pcap sao os do gateway, nao os do servidor. */
const withoutServerTls = (r: SuricataResult): SuricataResult => ({
  ...r,
  tls: r.tls.map((s) => ({ ...s, ja3s: null, subject: null, issuer: null, notAfter: null })),
});

/** Processos ligados a amostra por evidencia (sem ser por parentesco) na resposta. */
const LINKED_MAX = 50;

const CALLS_PAGE = 200;
/** Itens de cada lista longa do relatorio em JSON. */
const REPORT_MAX = 5000;

/** O que a analise do dump de memoria achou numa regiao (apps/extract/memdump.py). */
interface MemoryFinding {
  configs?: { family: string; config: unknown }[];
  matches?: { family: string | null }[];
}
/** Arquivo que o analista manda para a VM. */
const SEND_MAX_MB = 100;
const CallsQuery = z.object({
  categories: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : [...API_CATEGORIES]))
    .pipe(z.array(z.enum(API_CATEGORIES)).min(1)),
  /** So as que partiram de memoria sem arquivo. */
  memory: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/** Quanto de cada script vai na lista (caracteres). */
const SCRIPT_PREVIEW = 4000;

const NETWORK_PAGE = 200;
const NetworkQuery = z.object({
  kinds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : [...NETWORK_KINDS]))
    .pipe(z.array(z.enum(NETWORK_KINDS)).min(1)),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

const TimelineQuery = z.object({
  /** sample: so a amostra e o que ela abriu; all: tudo (com o ruido do Windows). */
  scope: z.enum(['sample', 'all']).optional(),
  kinds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : [...TIMELINE_KINDS]))
    .pipe(z.array(z.enum(DETAIL_KINDS)).min(1)),
  /** So os eventos deste processo (ProcessGuid). */
  process: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export async function sandboxRoutes(app: FastifyInstance) {
  // ---- Diagnostico da integracao (admin) ----
  // Perfis de hardware instalados no runner (o dialogo de inicio mostra a lista).
  app.get('/api/sandbox/profiles', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    try {
      const profiles = await runnerProfiles();
      return reply.send({
        default: env.QEMU_PROFILE,
        profiles: profiles.length
          ? profiles
          : [{ id: env.QEMU_PROFILE, active: true, os: 'windows' }],
      });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/sandbox/health', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Acesso restrito a administradores.' });
    }

    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

    add(
      'sandbox-habilitado',
      sandboxEnabled,
      sandboxEnabled ? 'SANDBOX_ENABLED=true' : 'SANDBOX_ENABLED=false (feature inerte)',
    );
    add(
      'modo-mock',
      sandboxMock,
      sandboxMock ? 'SANDBOX_MOCK=true (nao fala com host real)' : 'usando o runner QEMU',
    );

    if (sandboxEnabled) {
      if (sandboxMock) {
        add('host-acessivel', true, 'simulado em memoria');
      } else {
        try {
          add('host-acessivel', true, await controlVersion());
        } catch (err) {
          add('host-acessivel', false, msg(err));
        }
      }

      try {
        const ok = await templateExists(env.SANDBOX_TEMPLATE_VMID);
        add('template', ok, `vmid ${env.SANDBOX_TEMPLATE_VMID} no node ${controlNode()}`);
      } catch (err) {
        add('template', false, msg(err));
      }

      try {
        const ok = await storageSupportsIso(env.SANDBOX_ISO_STORAGE);
        add('storage-iso', ok, `storage ${env.SANDBOX_ISO_STORAGE} aceita content iso`);
      } catch (err) {
        add('storage-iso', false, msg(err));
      }

      add(
        'usuario-console',
        sandboxMock || (Boolean(env.SANDBOX_USER) && Boolean(env.SANDBOX_PASSWORD)),
        sandboxMock
          ? 'modo mock: nao precisa de usuario do host'
          : 'console exige a senha do runner (QEMU_RUNNER_PASSWORD)',
      );
    }

    const activeSessions = await prisma.sandboxSession.count({
      where: { status: { in: [...ACTIVE] } },
    });

    return reply.send({
      enabled: sandboxEnabled,
      mock: sandboxMock,
      node: controlNode(),
      templateVmid: env.SANDBOX_TEMPLATE_VMID,
      isoStorage: env.SANDBOX_ISO_STORAGE,
      ttlMinutes: env.SANDBOX_TTL_MINUTES,
      maxActive: env.SANDBOX_MAX_ACTIVE,
      maxPerUser: env.SANDBOX_MAX_PER_USER,
      consoleEnabled: env.SANDBOX_CONSOLE_ENABLED === 'true',
      activeSessions,
      checks,
    });
  });

  // ---- Sessao ativa de uma amostra (painel do analista) ----
  app.get('/api/entries/:id/sandbox', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    // No, VM, IP e analista sao para quem opera: o painel so existe para analistas. A sessao mais
    // recente, mesmo encerrada: so a ativa deixava os artefatos (prints, processos, Sysmon,
    // captura) sem lugar na tela assim que o ambiente acabava.
    const session = isAnalyst(user) ? await latestSessionForEntry(id) : null;
    // Sysmon (plano pos-revisao, item 5.3): dominios e IPs que a VM procurou ou contatou, em
    // qualquer ambiente da amostra, vao para os IOCs sugeridos do relatorio.
    const sysmonFound = isAnalyst(user) ? await entrySysmonIndicators(id) : [];
    // O que o Suricata viu no trafego (plano pos-revisao, item 5.4): DNS, HTTP, TLS e os IPs dos
    // alertas.
    const traffic = isAnalyst(user)
      ? await prisma.networkCapture.findMany({
          where: { idsStatus: 'DONE', session: { entryId: id } },
          select: { idsResult: true },
        })
      : [];
    // DLL: as funcoes exportadas, para escolher qual o rundll32 chama. Null = nao e DLL.
    const dllExports = isAnalyst(user) ? await dllExportsOf(id) : null;
    return reply.send({
      enabled: sandboxEnabled,
      consoleEnabled: env.SANDBOX_CONSOLE_ENABLED === 'true',
      // Para o dialogo de inicio: o teto da duracao e se ha captura de rede para ligar ou nao.
      ttlMinutes: env.SANDBOX_TTL_MINUTES,
      captureEnabled: networkCaptureEnabled(),
      // Dump de memoria depois da execucao automatica (plans/novas-analises, item 3).
      memoryDumpEnabled: memdumpEnabled(),
      dllExports,
      // O monitor de API esta na imagem.
      apiMonitorAvailable: monitorAvailable(),
      // Modos de rede do runner e o que vale sem escolha.
      network: isAnalyst(user) ? await networkOptions() : null,
      // O sistema em que a amostra roda: o dialogo parte do template dele.
      // E se ela e um link, que abre no navegador da VM.
      ...(isAnalyst(user) ? await sampleOsOf(id) : null),
      // A posicao na fila do sandbox automatico (null = nao espera).
      autoPosition: isAnalyst(user) ? await autoPosition(id) : null,
      session: session ? localizeSession(session, requestLang(req)) : null,
      sysmonIndicators: sysmonFound,
      networkIndicators: [
        ...new Set([
          ...traffic.flatMap((c) => suricataIndicators(c.idsResult as unknown as SuricataResult)),
          ...(isAnalyst(user) ? await scriptIndicators(id) : []),
        ]),
      ],
    });
  });

  // ---- Execucoes da amostra (plans/sandbox-execucoes, fase 1) ----
  // Todas as sessoes, a mais recente primeiro: a secao do ambiente mostra a atual e lista as
  // anteriores, cada uma com os proprios artefatos (rota /api/sandbox/:id/artifacts).
  app.get('/api/entries/:id/sandbox/sessions', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!isAnalyst(user)) {
      return reply.code(403).send({ error: 'Somente analistas veem os artefatos do ambiente.' });
    }
    const { id } = req.params as { id: string };
    const sessions = await prisma.sandboxSession.findMany({
      where: { entryId: id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        createdAt: true,
        startedAt: true,
        stoppedAt: true,
        autoRun: true,
        autoRunAt: true,
        autoRunUser: true,
        autoRunSysmon: true,
        autoRunError: true,
        autoRunArgs: true,
        autoRunExport: true,
        network: true,
        auto: true,
        os: true,
        analyst: { select: { id: true, displayName: true } },
      },
    });
    const lang = requestLang(req);
    return reply.send({ sessions: sessions.map((s) => localizeSession(s, lang)) });
  });

  // ---- Abre o ambiente para uma amostra ----
  app.post('/api/entries/:id/sandbox', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!isAnalyst(user)) {
      return reply.code(403).send({ error: 'Somente analistas podem abrir um ambiente.' });
    }
    if (!sandboxEnabled) return notEnabled(reply);
    // Limpeza inicial ainda rodando (API recem-iniciada): sem sessao nova ate acabar.
    if (!sandboxReady()) {
      return reply
        .code(503)
        .send({ error: 'O sandbox está iniciando. Tente de novo em alguns segundos.' });
    }

    const { id } = req.params as { id: string };
    const entry = await prisma.entry.findUnique({ where: { id } });
    if (!entry) return reply.code(404).send({ error: 'Amostra não encontrada.' });

    // Opcoes do dialogo de inicio: execucao automatica (depois do boot e do Sysmon), duracao e
    // captura de rede (plans/ajustes-usabilidade, item 5).
    const options = LaunchBody.safeParse(req.body ?? {});
    if (!options.success) return sendValidationError(reply, options.error, 'Parâmetros inválidos.');
    const result = await createSession(entry, user.id, options.data);
    if (!result.ok) return reply.code(result.code).send({ error: result.error });
    await recordEvent(prisma, {
      entryId: entry.id,
      actorId: user.id,
      type: 'SANDBOX_OPENED',
      // A saida real para a internet fica no historico da amostra.
      ...(result.session.network === 'internet' && { detail: 'internet real' }),
    });

    return reply.code(201).send({ session: result.session });
  });

  // ---- Lista de ambientes (analista ve os seus; admin pode ver todos) ----
  app.get('/api/sandbox', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    if (!isAnalyst(user)) return reply.send({ sessions: [] });
    const query = req.query as { scope?: string; active?: string };
    const where: Prisma.SandboxSessionWhereInput = {};
    if (user.role !== 'ADMIN' || query.scope !== 'all') where.analystId = user.id;
    if (query.active === 'true') where.status = { in: [...ACTIVE] };

    const sessions = await listSessions(where);
    return reply.send({ sessions });
  });

  // ---- Detalhe (usado no polling do painel) ----
  app.get('/api/sandbox/:id', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;

    const vmStatus = session.status === 'RUNNING' ? await liveVmStatus(session) : null;
    return reply.send({ session: localizeSession(session, requestLang(req)), vmStatus });
  });

  // ---- Estende o tempo de vida ----
  app.post('/api/sandbox/:id/extend', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;
    if (!ACTIVE.includes(session.status as (typeof ACTIVE)[number])) {
      return reply.code(409).send({ error: 'Este ambiente já foi encerrado.' });
    }

    const requested = Number((req.body as { minutes?: number } | null)?.minutes);
    // Cada extensao vale no maximo um TTL (sem teto, um valor enorme vira data invalida).
    const minutes =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, env.SANDBOX_TTL_MINUTES)
        : env.SANDBOX_TTL_MINUTES;
    const base = Math.max(session.expiresAt.getTime(), Date.now());

    const updated = await prisma.sandboxSession.update({
      where: { id },
      data: { expiresAt: new Date(base + minutes * 60_000) },
    });
    return reply.send({ session: updated });
  });

  // ---- Liga/desliga a VM sem destruir o ambiente ----
  app.post('/api/sandbox/:id/power', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!sandboxEnabled) return notEnabled(reply);

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;
    if (!session.vmid) return reply.code(409).send({ error: 'A VM ainda não foi criada.' });

    const action = (req.body as { action?: string } | null)?.action;
    if (action !== 'on' && action !== 'off') {
      return reply.code(400).send({ error: 'Ação inválida (use "on" ou "off").' });
    }

    try {
      const upid = await control<string>(
        `/nodes/${session.node}/qemu/${session.vmid}/status/${action === 'on' ? 'start' : 'shutdown'}`,
        { method: 'POST' },
      );
      await waitTask(upid, 120_000);
      // Ao religar, o gateway da rede nasce de novo, com outra CA.
      if (action === 'on' && session.tlsInspect) {
        await prisma.sandboxSession.update({ where: { id }, data: { tlsCaAt: null } });
      }
    } catch (err) {
      return reply.code(502).send({ error: msg(err) });
    }

    return reply.send({ ok: true, vmStatus: await liveVmStatus(session) });
  });

  // ---- Descarta o ambiente (destroi a VM e apaga o ISO da amostra) ----
  app.delete('/api/sandbox/:id', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;

    await dispose(id, 'STOPPED');
    await recordEvent(prisma, {
      entryId: session.entryId,
      actorId: user.id,
      type: 'SANDBOX_CLOSED',
      detail: 'descartado',
    });
    return reply.send({ ok: true });
  });

  // ---- Captura de tela da VM (evidencia para o relatorio) ----
  app.get('/api/sandbox/:id/screenshot', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;
    if (!session.vmid) return reply.code(409).send({ error: 'A VM ainda não foi criada.' });

    const shot = await controlRaw(`/nodes/${session.node}/qemu/${session.vmid}/screenshot`, {
      method: 'POST',
    });
    if (shot.status >= 400) {
      return reply.code(502).send({ error: 'Nao foi possivel capturar a tela da VM.' });
    }
    reply.header('Content-Type', 'image/png');
    reply.header('Cache-Control', 'no-store');
    return reply.send(shot.body);
  });

  // ---- Artefatos (revisao 3.7): prints periodicos e processos, tambem depois de encerrado ----
  // Leitura para qualquer analista (sao evidencia da amostra); operar o ambiente continua sendo do
  // dono ou de um admin.
  const artifactSession = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireUser(req, reply);
    if (!user) return null;
    if (!isAnalyst(user)) {
      reply.code(403).send({ error: 'Somente analistas veem os artefatos do ambiente.' });
      return null;
    }
    const { id } = req.params as { id: string };
    const session = await prisma.sandboxSession.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        artifactsNote: true,
        startedAt: true,
        stoppedAt: true,
        tlsInspect: true,
        interact: true,
        clicks: true,
        reboot: true,
        rebootDueAt: true,
        rebootStatus: true,
        rebootAt: true,
        rebootBoot: true,
        os: true,
      },
    });
    if (!session) {
      reply.code(404).send({ error: 'Ambiente não encontrado.' });
      return null;
    }
    return { ...session, viewer: user };
  };

  app.get('/api/sandbox/:id/artifacts', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const [shots, lists, sysmon, capture] = await Promise.all([
      prisma.sandboxArtifact.findMany({
        where: { sessionId: session.id, kind: 'SCREENSHOT' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdAt: true },
      }),
      prisma.sandboxArtifact.findMany({
        where: { sessionId: session.id, kind: 'PROCESSES' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, processes: true },
      }),
      // Sysmon (plano pos-revisao, item 5.3): so a leitura mais recente.
      prisma.sandboxArtifact.findFirst({
        where: { sessionId: session.id, kind: 'SYSMON' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, sysmon: true },
      }),
      // Captura de rede e Suricata (plano pos-revisao, item 5.4).
      prisma.networkCapture.findUnique({ where: { sessionId: session.id } }),
    ]);
    const first = lists[0];
    const last = lists.at(-1);
    const processes = (last?.processes ?? []) as GuestProcess[];
    const lang = requestLang(req);
    const offsetMs = await sysmonOffset(session.id);
    const sysmonNow = sysmon ? await sysmonView(session.id, sysmon.sysmon, lang) : null;
    // Pronto so depois do fim do ambiente: a tela em andamento nao paga o cruzamento.
    const idsResult =
      capture?.idsStatus === 'DONE' && capture.idsResult
        ? withOwners(
            session.tlsInspect
              ? withoutServerTls(capture.idsResult as unknown as SuricataResult)
              : (capture.idsResult as object),
            await networkOwners(session.id, (await sampleOf(session.id)).tree),
          )
        : null;
    return reply.send({
      status: session.status,
      note: localizeText(session.artifactsNote, lang),
      intervalS: env.SANDBOX_ARTIFACT_INTERVAL_S,
      screenshots: shots,
      processes: last
        ? {
            at: last.createdAt,
            firstAt: first!.createdAt,
            lists: lists.length,
            current: processes,
            // O que surgiu desde a primeira listagem (a amostra rodando, o que ela abriu).
            appeared: newProcesses((first!.processes ?? []) as GuestProcess[], processes),
          }
        : null,
      sysmon: sysmon && sysmonNow ? { at: sysmon.createdAt, ...sysmonNow } : null,
      captureEnabled: networkCaptureEnabled(),
      // Usuario simulado: os cliques, no relogio da API.
      interaction: session.interact
        ? {
            clicks: ((session.clicks ?? []) as unknown as Click[]).map((c) => ({
              ...c,
              time: apiTime(new Date(c.time), offsetMs),
            })),
          }
        : null,
      reboot:
        session.reboot || session.rebootStatus
          ? {
              status: session.rebootStatus,
              at: session.rebootStatus ? session.rebootAt : null,
              dueAt: session.rebootDueAt,
            }
          : null,
      network: capture
        ? {
            status: capture.status,
            error: localizeText(capture.error, lang),
            mac: capture.mac || null,
            packets: capture.packets,
            bytes: capture.bytes,
            truncated: capture.truncated,
            startedAt: capture.startedAt,
            stoppedAt: capture.stoppedAt,
            pcap: Boolean(capture.storageKey),
            ids: capture.idsStatus
              ? {
                  status: capture.idsStatus,
                  error: localizeText(capture.idsError, lang),
                  ms: capture.idsMs,
                  finishedAt: capture.idsFinishedAt,
                  result: idsResult,
                }
              : null,
          }
        : null,
    });
  });

  // pcap da captura de rede (plano pos-revisao, 5.4): trafego de malware, so para analistas, como
  // anexo (nunca aberto no navegador) e com registro na auditoria.
  app.get('/api/sandbox/:id/pcap', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const capture = await prisma.networkCapture.findUnique({
      where: { sessionId: session.id },
      select: { storageKey: true, bytes: true, session: { select: { entry: true } } },
    });
    if (!capture?.storageKey) {
      return reply.code(404).send({ error: 'Captura de rede não encontrada.' });
    }
    const obj = await s3
      .send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: capture.storageKey }))
      .catch(() => null);
    if (!obj) return reply.code(404).send({ error: 'Captura de rede não encontrada.' });
    const user = session.viewer;
    const entry = capture.session.entry;
    await audit(prisma, req, {
      action: 'SANDBOX_PCAP_DOWNLOADED',
      actorId: user.id,
      targetUserId: entry.ownerId,
      targetLabel: entry.title,
      detail: `ambiente ${session.id} · ${capture.bytes ?? 0} bytes`,
    });
    return reply
      .header('Content-Type', 'application/vnd.tcpdump.pcap')
      .header('Content-Disposition', `attachment; filename="captura-${session.id}.pcap"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(obj.Body as Readable);
  });

  // ---- Conversas de rede registradas pelo gateway (lib/network-events.ts) ----
  app.get('/api/sandbox/:id/network', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const parsed = NetworkQuery.safeParse(req.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error, 'Parâmetros inválidos.');
    if (session.status === 'RUNNING') {
      await collectNetwork(session.id).catch((err: unknown) =>
        req.log.warn({ err }, '[rede] leitura falhou'),
      );
    }
    const { kinds, page } = parsed.data;
    const [row, counts, events, { tree }] = await Promise.all([
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: {
          network: true,
          tlsInspect: true,
          tlsCaAt: true,
          tlsCaError: true,
          tlsKeysKey: true,
        },
      }),
      prisma.sandboxNetworkEvent.groupBy({
        by: ['kind'],
        where: { sessionId: session.id },
        _count: true,
      }),
      networkEvents(session.id, { kinds, skip: (page - 1) * NETWORK_PAGE, take: NETWORK_PAGE }),
      sampleOf(session.id),
    ]);
    const owners = await networkOwners(session.id, tree);
    const lang = requestLang(req);
    return reply.send({
      mode: row!.network,
      tlsInspect: row!.tlsInspect,
      ca: { at: row!.tlsCaAt, error: localizeText(row!.tlsCaError, lang) },
      keys: Boolean(row!.tlsKeysKey),
      counts: Object.fromEntries(counts.map((c) => [c.kind, c._count])),
      page,
      pageSize: NETWORK_PAGE,
      events: events.map((e) => ({
        seq: e.seq,
        time: e.time,
        kind: e.kind,
        proto: e.proto,
        dst: e.dst,
        dstPort: e.dstPort,
        host: e.host,
        tls: e.tls,
        simulated: e.simulated,
        by: eventOwners(e, owners),
        ...e.data,
        error: localizeText(e.data.error ?? null, lang),
        cert: e.data.cert && {
          ...e.data.cert,
          problem: localizeText(e.data.cert.problem ?? null, lang),
        },
      })),
    });
  });

  // As chaves das sessoes TLS (formato SSLKEYLOGFILE), para o Wireshark abrir o pcap.
  app.get('/api/sandbox/:id/network/keys', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const row = await prisma.sandboxSession.findUnique({
      where: { id: session.id },
      select: { tlsKeysKey: true, entry: { select: { ownerId: true, title: true } } },
    });
    const obj = row?.tlsKeysKey
      ? await s3
          .send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: row.tlsKeysKey }))
          .catch(() => null)
      : null;
    if (!row || !obj) {
      return reply.code(404).send({ error: 'Chaves do TLS não encontradas.' });
    }
    await audit(prisma, req, {
      action: 'SANDBOX_PCAP_DOWNLOADED',
      actorId: session.viewer.id,
      targetUserId: row.entry.ownerId,
      targetLabel: row.entry.title,
      detail: `ambiente ${session.id} · chaves TLS`,
    });
    return reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="chaves-tls-${session.id}.log"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(obj.Body as Readable);
  });

  // ---- Linha do tempo de uma execucao (plans/sandbox-execucoes, fase 3) ----
  // Os eventos do Sysmon em ordem de tempo, com as marcas do ambiente (no ar, amostra aberta,
  // prints, fim) a parte. Padrao: so a amostra e o que ela abriu, quando ela aparece no Sysmon.
  app.get('/api/sandbox/:id/timeline', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const parsed = TimelineQuery.safeParse(req.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error, 'Parâmetros inválidos.');
    const extra = await prisma.sandboxSession.findUnique({
      where: { id: session.id },
      select: {
        autoRun: true,
        autoRunAt: true,
        entry: { select: { originalFilename: true, url: true } },
        artifacts: {
          where: { kind: 'SCREENSHOT' },
          orderBy: { createdAt: 'asc' },
          select: { id: true, createdAt: true },
        },
      },
    });
    const name =
      extra?.entry.url ??
      sampleFileName({ originalFilename: extra?.entry.originalFilename ?? null });
    const tree = await sampleTree(session.id, name);
    const scope = parsed.data.scope ?? (tree.size ? 'sample' : 'all');
    const { total, events, next } = await sysmonTimeline(session.id, {
      tree,
      sampleOnly: scope === 'sample',
      kinds: parsed.data.kinds as TimelineKind[],
      page: parsed.data.page,
      process: parsed.data.process,
    });
    const offsetMs = await sysmonOffset(session.id);
    const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
    const markers = [
      { kind: 'started', time: iso(session.startedAt) },
      ...(extra?.autoRun === 'DONE' ? [{ kind: 'autorun', time: iso(extra.autoRunAt) }] : []),
      { kind: 'sample', time: await sampleStart(session.id, tree) },
      ...(session.rebootBoot ? [{ kind: 'reboot', time: iso(session.rebootAt) }] : []),
      ...(extra?.artifacts ?? []).map((a) => ({
        kind: 'screenshot',
        time: iso(a.createdAt),
        id: a.id,
      })),
      { kind: 'stopped', time: iso(session.stoppedAt) },
    ].filter((m) => m.time);
    return reply.send({
      sample: {
        name,
        found: tree.size > 0,
        processes: tree.size,
        // Ligados por injecao, tarefa, servico, WMI...: a tela diz por que contam como da amostra.
        linked: tree
          .linked()
          .slice(0, LINKED_MAX)
          .map(({ image, pid, via, by, at }) => ({
            image,
            pid,
            via,
            by,
            time: apiTime(at, offsetMs),
          })),
      },
      scope,
      kinds: parsed.data.kinds,
      page: parsed.data.page,
      pageSize: TIMELINE_PAGE,
      total,
      events,
      next,
      markers,
    });
  });

  /** O nome do arquivo da amostra e a arvore de processos dela no Sysmon de uma execucao. */
  const sampleOf = async (sessionId: string) => {
    const row = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      select: { entryId: true, entry: { select: { originalFilename: true, url: true } } },
    });
    const name =
      row?.entry.url ?? sampleFileName({ originalFilename: row?.entry.originalFilename ?? null });
    return { name, entryId: row?.entryId ?? '', tree: await sampleTree(sessionId, name) };
  };

  /** Os pedidos HTTP e envios da amostra, sem repetir, para o resumo da execucao. */
  const sampleRequests = async (sessionId: string, tree: SampleTree) => {
    const [events, owners] = await Promise.all([
      networkEvents(sessionId, { kinds: ['http', 'mail', 'ftp'], take: 5000 }),
      networkOwners(sessionId, tree),
    ]);
    const lines = events
      // O que o Sysmon atribui a outro processo (o Windows) fica de fora.
      .filter((e) => {
        const by = eventOwners(e, owners);
        return by.some((o) => o.sample) || (!by.length && e.kind !== 'http');
      })
      .map((e) =>
        e.kind === 'http'
          ? `${e.data.method} ${e.data.url}`
          : e.kind === 'mail'
            ? `SMTP ${e.host ?? e.dst}: ${e.data.from ?? e.data.user ?? '?'} → ${e.data.to?.join(', ') || '?'}`
            : `FTP ${e.host ?? e.dst}: ${e.data.method} ${e.data.path ?? e.data.user ?? ''}`,
      );
    return [...new Set(lines)].slice(0, 50).map((l) => l.slice(0, 500));
  };

  // ---- Scripts como rodaram: PowerShell 4104 e AMSI (lib/sandbox-scripts.ts) ----
  app.get('/api/sandbox/:id/scripts', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { tree } = await sampleOf(session.id);
    const [row, scripts] = await Promise.all([
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: { scriptsAt: true, scriptsError: true },
      }),
      scriptViews(session.id, tree),
    ]);
    const lang = requestLang(req);
    return reply.send({
      enabled: Boolean(row?.scriptsAt),
      error: localizeText(row?.scriptsError ?? null, lang),
      // Os da amostra primeiro; o texto inteiro fica na rota de cada um.
      scripts: scripts
        .sort((a, b) => Number(b.sample) - Number(a.sample))
        .map((s) => ({
          ...s,
          text: s.text?.slice(0, SCRIPT_PREVIEW) ?? null,
          cut: (s.text?.length ?? 0) > SCRIPT_PREVIEW,
          analysis: s.analysis && {
            ...s.analysis,
            findings: s.analysis.findings.map((f) => ({
              ...f,
              why: localizeText(f.why, lang),
            })),
          },
        })),
    });
  });

  // ---- Chamadas de API da amostra (lib/api-monitor.ts) ----
  app.get('/api/sandbox/:id/api-calls', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const parsed = CallsQuery.safeParse(req.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error, 'Parâmetros inválidos.');
    const { categories, page, memory } = parsed.data;
    const where = {
      sessionId: session.id,
      category: { in: categories },
      ...(memory && { fromMemory: true }),
    };
    const [row, counts, fromMemory, total, calls, offsetMs] = await Promise.all([
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: { apiMonitor: true },
      }),
      prisma.sandboxApiCall.groupBy({
        by: ['category'],
        where: { sessionId: session.id },
        _count: true,
      }),
      prisma.sandboxApiCall.count({ where: { sessionId: session.id, fromMemory: true } }),
      prisma.sandboxApiCall.count({ where }),
      prisma.sandboxApiCall.findMany({
        where,
        orderBy: [{ time: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * CALLS_PAGE,
        take: CALLS_PAGE,
      }),
      sysmonOffset(session.id),
    ]);
    return reply.send({
      enabled: row?.apiMonitor ?? false,
      counts: Object.fromEntries(counts.map((c) => [c.category, c._count])),
      fromMemory,
      total,
      page,
      pageSize: CALLS_PAGE,
      mutexes: await sampleMutexes(session.id),
      calls: calls.map((c) => ({
        id: c.id,
        time: apiTime(c.time, offsetMs),
        pid: c.pid,
        image: c.image,
        api: c.api,
        category: c.category,
        args: c.args,
        result: c.result,
        fromMemory: c.fromMemory,
        count: c.count,
      })),
    });
  });

  // O texto inteiro de um script, como anexo: e codigo de malware, nunca aberto no navegador.
  app.get('/api/sandbox/:id/scripts/:scriptId', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { scriptId } = req.params as { scriptId: string };
    const script = await prisma.sandboxScript.findFirst({
      where: { id: scriptId, sessionId: session.id, text: { not: null } },
      select: { text: true, sha256: true },
    });
    if (!script) return reply.code(404).send({ error: 'Script não encontrado.' });
    return reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="script-${script.sha256}.txt"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(script.text);
  });

  // ---- Reinicia o Windows agora, para ver o que volta (lib/sandbox-reboot.ts) ----
  app.post('/api/sandbox/:id/reboot', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;
    if (session.status !== 'RUNNING') {
      return reply.code(409).send({ error: 'O ambiente não está no ar.' });
    }
    if (session.rebootStatus === 'REBOOTING') {
      return reply.code(409).send({ error: 'O Windows já está reiniciando.' });
    }
    void rebootGuest(id).catch((err: unknown) =>
      req.log.warn({ err }, '[reinicio] reinício falhou'),
    );
    return reply.code(202).send({ ok: true });
  });

  // ---- Dump de memoria dos processos da amostra (plans/novas-analises, item 3) ----
  app.get('/api/sandbox/:id/memory', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const dumps = await prisma.sandboxMemoryDump.findMany({
      where: { sessionId: session.id },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        pid: true,
        image: true,
        status: true,
        size: true,
        storedSize: true,
        sha256: true,
        error: true,
        trigger: true,
        result: true,
        children: true,
        createdAt: true,
        storedAt: true,
        finishedAt: true,
      },
    });
    const extra = await prisma.sandboxSession.findUnique({
      where: { id: session.id },
      select: { memoryDump: true, memoryDumpAt: true },
    });
    const lang = requestLang(req);
    return reply.send({
      // So do Windows: o despejo e o do MiniDumpWriteDump.
      enabled: memdumpEnabled() && session.os === 'windows',
      analysis: Boolean(env.EXTRACT_URL && env.EXTRACT_TOKEN),
      running: session.status === 'RUNNING',
      scheduledAt: extra?.memoryDumpAt?.toISOString() ?? null,
      requested: extra?.memoryDump ?? false,
      dumps: dumps.map((d) => ({
        ...d,
        size: d.size === null ? null : Number(d.size),
        storedSize: d.storedSize === null ? null : Number(d.storedSize),
        error: localizeText(d.error, lang),
      })),
    });
  });

  // ---- Arquivos que a amostra gravou, recuperados da VM (lib/sandbox-dropped.ts) ----
  app.get('/api/sandbox/:id/dropped', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const [files, extra] = await Promise.all([
      prisma.sandboxDroppedFile.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: { droppedFilesAt: true },
      }),
    ]);
    const lang = requestLang(req);
    return reply.send({
      enabled: droppedEnabled(),
      busy: droppedBusy(session.id),
      scheduledAt: extra?.droppedFilesAt?.toISOString() ?? null,
      files: files.map((f) => ({
        id: f.id,
        path: f.path,
        image: f.image,
        size: f.size === null ? null : Number(f.size),
        sha256: f.sha256,
        childEntryId: f.childEntryId,
        error: localizeText(f.error, lang),
      })),
    });
  });

  app.post('/api/sandbox/:id/dropped', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    if (!droppedEnabled()) {
      return reply.code(503).send({
        error: 'A recuperação de arquivos está desligada (SANDBOX_DROPPED_MAX_FILES=0).',
      });
    }
    if (session.status !== 'RUNNING') {
      return reply.code(409).send({ error: 'O ambiente não está no ar.' });
    }
    if (droppedBusy(session.id)) {
      return reply.code(409).send({ error: 'Já há uma recuperação de arquivos em andamento.' });
    }
    void recoverDropped(session.id).catch((err: unknown) =>
      req.log.warn({ err }, '[arquivos] recuperação falhou'),
    );
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/sandbox/:id/memory', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    if (!memdumpEnabled()) {
      return reply
        .code(503)
        .send({ error: 'O dump de memória está desligado (SANDBOX_MEMDUMP_MAX_MB=0).' });
    }
    if (session.status !== 'RUNNING') {
      return reply.code(409).send({ error: 'O ambiente não está no ar.' });
    }
    const busy = await prisma.sandboxMemoryDump.count({
      where: { sessionId: session.id, status: 'CAPTURING' },
    });
    if (busy) return reply.code(409).send({ error: 'Já há uma captura de memória em andamento.' });
    // Em segundo plano: o dump e a transferencia levam de segundos a minutos.
    void captureMemory(session.id).catch((err: unknown) =>
      req.log.warn({ err }, '[memória] captura falhou'),
    );
    return reply.code(202).send({ ok: true });
  });

  app.get('/api/sandbox/:id/memory/:dumpId/download', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { dumpId } = req.params as { dumpId: string };
    const dump = await prisma.sandboxMemoryDump.findFirst({
      where: { id: dumpId, sessionId: session.id, storageKey: { not: null } },
      select: {
        storageKey: true,
        pid: true,
        storedSize: true,
        session: { select: { entry: { select: { ownerId: true, title: true } } } },
      },
    });
    if (!dump) return reply.code(404).send({ error: 'Dump de memória não encontrado.' });
    const obj = await s3
      .send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: dump.storageKey! }))
      .catch(() => null);
    if (!obj) return reply.code(404).send({ error: 'Dump de memória não encontrado.' });
    await audit(prisma, req, {
      action: 'SANDBOX_MEMDUMP_DOWNLOADED',
      actorId: session.viewer.id,
      targetUserId: dump.session.entry.ownerId,
      targetLabel: dump.session.entry.title,
      detail: `ambiente ${session.id} · PID ${dump.pid} · ${Number(dump.storedSize ?? 0)} bytes`,
    });
    return reply
      .header('Content-Type', 'application/gzip')
      .header(
        'Content-Disposition',
        `attachment; filename="memoria-${session.id}-${dump.pid}.dmp.gz"`,
      )
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(obj.Body as Readable);
  });

  // ---- Diff entre duas execucoes da mesma amostra (plans/novas-analises, item 8) ----
  app.get('/api/sandbox/:id/compare/:other', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { other } = req.params as { other: string };
    const parsed = CompareQuery.safeParse(req.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error, 'Parâmetros inválidos.');
    const pair = await prisma.sandboxSession.findMany({
      where: { id: { in: [session.id, other] } },
      select: { id: true, entryId: true, startedAt: true, createdAt: true, stoppedAt: true },
    });
    const a = pair.find((p) => p.id === session.id);
    const b = pair.find((p) => p.id === other);
    if (!a || !b) return reply.code(404).send({ error: 'Ambiente não encontrado.' });
    if (a.id === b.id || a.entryId !== b.entryId) {
      return reply.code(400).send({ error: 'Compare duas execuções diferentes da mesma amostra.' });
    }
    const sampleOnly = (parsed.data.scope ?? 'sample') === 'sample';
    const result = await compareSessions(a.id, b.id, sampleOnly);
    const when = (s: typeof a) => (s.startedAt ?? s.createdAt).toISOString();
    return reply.send({
      a: { id: a.id, startedAt: when(a), stoppedAt: a.stoppedAt?.toISOString() ?? null },
      b: { id: b.id, startedAt: when(b), stoppedAt: b.stoppedAt?.toISOString() ?? null },
      scope: sampleOnly ? 'sample' : 'all',
      ...result,
    });
  });

  // ---- Resumo do comportamento em linguagem clara e matriz do ATT&CK (lib/behavior.ts) ----
  // ---- Gravacao da tela (lib/sandbox-recording.ts), depois que o ambiente encerra ----
  app.get('/api/sandbox/:id/recording', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const row = await prisma.sandboxSession.findUnique({
      where: { id: session.id },
      select: { recording: true },
    });
    return reply.send({
      frames: ((row?.recording ?? []) as unknown as RecordedFrame[]).map((f) => ({
        time: new Date(f.at).toISOString(),
      })),
    });
  });

  app.get('/api/sandbox/:id/recording/:index', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const png = await recordedFrame(session.id, Number((req.params as { index: string }).index));
    if (!png) return reply.code(404).send({ error: 'Quadro não encontrado.' });
    return reply
      .header('Content-Type', 'image/png')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=86400, immutable')
      .send(png);
  });

  // ---- Manda um arquivo para dentro da VM no ar (uma senha, um documento, outra amostra) ----
  app.post('/api/sandbox/:id/files', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const session = await loadOwned((req.params as { id: string }).id, user, reply);
    if (!session) return;
    if (session.status !== 'RUNNING' || !session.vmid) {
      return reply.code(409).send({ error: 'O ambiente não está no ar.' });
    }
    const part = await req.file({ limits: { fileSize: SEND_MAX_MB * 1024 * 1024 } });
    if (!part) return reply.code(400).send({ error: 'Nenhum arquivo foi enviado.' });
    const data = await part.toBuffer().catch(() => null);
    if (!data) {
      return reply.code(413).send({ error: `Arquivo maior que o limite de ${SEND_MAX_MB} MB.` });
    }
    const name = sampleFileName({ originalFilename: part.filename || 'arquivo' });
    const linux = session.os === 'linux';
    // A area de trabalho publica aparece para qualquer usuario logado.
    const path = linux ? `/tmp/${name}` : `C:\\Users\\Public\\Desktop\\${name}`;
    try {
      await runnerFileWrite(session.vmid, path, data);
    } catch (err) {
      req.log.warn({ err }, '[sandbox] envio de arquivo falhou');
      return reply.code(502).send({ error: 'A VM não aceitou o arquivo (o agente respondeu?).' });
    }
    await recordEvent(prisma, {
      entryId: session.entryId,
      actorId: user.id,
      type: 'SANDBOX_FILE_SENT',
      detail: `${name} · ${createHash('sha256').update(data).digest('hex')}`,
    });
    return reply.code(201).send({ path, size: data.length });
  });

  // ---- Tudo de uma execucao num JSON so, para o SIEM, o SOAR ou um script ----
  app.get('/api/sandbox/:id/report', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const lang = requestLang(req);
    const { tree, name, entryId } = await sampleOf(session.id);
    const offsetMs = await sysmonOffset(session.id);
    const [
      behaviors,
      hits,
      row,
      network,
      owners,
      calls,
      scripts,
      dropped,
      mutexes,
      risk,
      config,
      dumps,
      shots,
      events,
    ] = await Promise.all([
      sessionBehaviors(session.id, tree),
      sigmaHitsView(session.id, tree),
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: {
          os: true,
          profile: true,
          network: true,
          tlsInspect: true,
          locale: true,
          createdAt: true,
          autoRunAt: true,
          autoRunArgs: true,
          autoRunUser: true,
          clicks: true,
          recording: true,
          capture: { select: { idsResult: true, status: true } },
          entry: {
            select: {
              title: true,
              url: true,
              sha256: true,
              fileSize: true,
            },
          },
        },
      }),
      networkEvents(session.id, { take: REPORT_MAX }),
      networkOwners(session.id, tree),
      prisma.sandboxApiCall.findMany({
        where: { sessionId: session.id },
        orderBy: [{ time: 'asc' }, { id: 'asc' }],
        take: REPORT_MAX,
      }),
      scriptViews(session.id, tree),
      prisma.sandboxDroppedFile.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: 'asc' },
      }),
      sampleMutexes(session.id),
      riskOf(entryId, lang),
      prisma.serviceAnalysis.findFirst({
        where: { entryId, kind: 'CONFIG', status: 'DONE' },
        select: { result: true },
      }),
      prisma.sandboxMemoryDump.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.sandboxArtifact.findMany({
        where: { sessionId: session.id, kind: 'SCREENSHOT' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdAt: true },
      }),
      // Quem mexeu em cada arquivo, chave, modulo e pipe, e quando.
      sysmonTimelineAll(session.id, {
        tree,
        sampleOnly: true,
        kinds: DETAIL_KINDS.filter((k) => k !== 'process'),
      }),
    ]);
    const { capture, entry, recording, ...environment } = row!;
    const extracted = config?.result as unknown as ConfigResult | undefined;
    const inMemory = dumps.flatMap((d) =>
      ((d.result as { regions?: MemoryFinding[] } | null)?.regions ?? []).flatMap((r) => [
        ...(r.configs ?? []).map((c) => ({ ...c, source: 'memory' })),
        ...(r.matches ?? []).flatMap((m) =>
          m.family ? [{ family: m.family, source: 'memory' }] : [],
        ),
      ]),
    );
    const known = [
      ...(extracted?.configs ?? []).map((c) => ({ ...c, source: 'file' })),
      ...inMemory,
    ];
    const at = `/api/sandbox/${session.id}`;
    return reply
      .header('Content-Disposition', `attachment; filename="sandbox-${session.id}.json"`)
      .send({
        version: 1,
        sample: { id: entryId, name, ...entry, fileSize: Number(entry.fileSize ?? 0) || null },
        environment: {
          id: session.id,
          status: session.status,
          startedAt: session.startedAt,
          stoppedAt: session.stoppedAt,
          ...environment,
        },
        // A nota da amostra, com tudo o que o DeepLook sabe dela, e nao so desta execucao.
        verdict: risk && {
          score: risk.score,
          level: risk.level,
          suggested: risk.suggestedVerdict,
          reasons: risk.reasons,
          pending: risk.pending,
        },
        malware: {
          families: [
            ...new Set([
              ...(extracted ? configFamilies(extracted) : []),
              ...inMemory.map((c) => c.family),
            ]),
          ],
          configs: known.filter((c) => 'config' in c),
        },
        behaviors,
        attack: attackMatrix(
          behaviors,
          hits.filter((h) => h.sample),
        ),
        sigma: hits.map(({ ruleId, title, level, techniques, image, pid, sample, count }) => ({
          ruleId,
          title,
          level,
          techniques,
          image,
          pid,
          sample,
          count,
        })),
        suricata: capture?.idsResult ?? null,
        processes: (await processTree(session.id, tree, behaviors, hits)).nodes,
        activity: await sampleRunLists(session.id, tree),
        events: events.slice(0, REPORT_MAX).map(({ sample: _, ...e }) => e),
        eventsTotal: events.length,
        network: network.map((e) => ({
          time: e.time,
          kind: e.kind,
          proto: e.proto,
          dst: e.dst,
          dstPort: e.dstPort,
          host: e.host,
          tls: e.tls,
          simulated: e.simulated,
          by: eventOwners(e, owners),
          ...e.data,
        })),
        mutexes,
        apiCalls: calls.map((c) => ({
          time: apiTime(c.time, offsetMs),
          pid: c.pid,
          image: c.image,
          api: c.api,
          category: c.category,
          args: c.args,
          result: c.result,
          fromMemory: c.fromMemory,
          count: c.count,
        })),
        scripts: scripts.map((s) => ({ ...s, text: s.text?.slice(0, SCRIPT_PREVIEW) ?? null })),
        droppedFiles: dropped.map((f) => ({
          path: f.path,
          image: f.image,
          size: f.size === null ? null : Number(f.size),
          sha256: f.sha256,
          childEntryId: f.childEntryId,
          error: localizeText(f.error, lang),
        })),
        memoryDumps: dumps.map((d) => ({
          pid: d.pid,
          image: d.image,
          trigger: d.trigger,
          status: d.status,
          size: d.size === null ? null : Number(d.size),
          sha256: d.sha256,
          children: d.children ?? [],
          error: localizeText(d.error, lang),
          url: d.storageKey ? `${at}/memory/${d.id}/download` : null,
        })),
        // O que e grande fica de fora, com o endereco de onde baixar.
        downloads: {
          pcap: capture?.status === 'STORED' ? `${at}/pcap` : null,
          timeline: `${at}/timeline/export?format=json`,
          recording: Array.isArray(recording) && recording.length ? `${at}/recording` : null,
          screenshots: shots.map((s) => ({
            time: s.createdAt,
            url: `${at}/artifacts/${s.id}`,
          })),
        },
      });
  });

  // ---- Arvore de processos da amostra (lib/process-tree.ts) ----
  app.get('/api/sandbox/:id/processes', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { tree, name } = await sampleOf(session.id);
    const [behaviors, hits] = await Promise.all([
      sessionBehaviors(session.id, tree),
      sigmaHitsView(session.id, tree),
    ]);
    return reply.send({
      sample: { name, found: tree.size > 0 },
      ...(await processTree(session.id, tree, behaviors, hits)),
    });
  });

  app.get('/api/sandbox/:id/behavior', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { tree, name } = await sampleOf(session.id);
    const [behaviors, hits] = await Promise.all([
      sessionBehaviors(session.id, tree),
      sigmaHitsView(session.id, tree),
    ]);
    return reply.send({
      sample: { name, found: tree.size > 0 },
      behaviors,
      attack: attackMatrix(
        behaviors,
        hits.filter((h) => h.sample),
      ),
    });
  });

  // ---- Regras Sigma sobre o Sysmon (plans/novas-analises, item 1) ----
  app.get('/api/sandbox/:id/sigma', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { tree, name } = await sampleOf(session.id);
    const [hits, pending] = await Promise.all([
      sigmaHitsView(session.id, tree),
      prisma.sandboxSysmonEvent.count({ where: { sessionId: session.id, sigmaChecked: false } }),
    ]);
    const manifest = sigmaManifest();
    return reply.send({
      rules: {
        name: manifest?.name ?? null,
        release: manifest?.release ?? null,
        license: manifest?.license ?? null,
        url: manifest?.url ?? null,
        count: activeSigmaCount().vendored,
        team: activeSigmaCount().team,
      },
      sample: { name, found: tree.size > 0 },
      // Eventos ainda nao avaliados (a coleta seguinte, ou a subida da API, avalia).
      pending,
      hits,
    });
  });

  app.post('/api/sandbox/:id/sigma/reevaluate', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const created = await reevaluateSigma(session.id);
    return reply.send({ ok: true, hits: created });
  });

  // ---- Linha do tempo inteira para baixar (plans/ajustes-usabilidade, item 6) ----
  app.get('/api/sandbox/:id/timeline/export', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const parsed = TimelineQuery.merge(ExportFormat).safeParse(req.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error, 'Parâmetros inválidos.');
    const { name, entryId, tree } = await sampleOf(session.id);
    const scope = parsed.data.scope ?? (tree.size ? 'sample' : 'all');
    const events = await sysmonTimelineAll(session.id, {
      tree,
      sampleOnly: scope === 'sample',
      kinds: parsed.data.kinds as TimelineKind[],
    });
    const file = `deeplook-${entryId}-${session.id}-linha-do-tempo.${parsed.data.format}`;
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `attachment; filename="${file}"`);
    if (parsed.data.format === 'json') {
      reply.header('Content-Type', 'application/json; charset=utf-8');
      return reply.send(
        JSON.stringify({ sample: { name, found: tree.size > 0 }, scope, events }, null, 2),
      );
    }
    const header = ['time', 'kind', 'process', 'pid', 'sample', 'detail'];
    const rows = events.map((e) =>
      [e.time, e.kind, e.image, e.pid, e.sample, describeEvent(e)].map(csvCell).join(','),
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    // BOM: o Excel le o UTF-8 (caminhos com acento) sem pedir a codificacao.
    return reply.send(`\uFEFF${[header.join(','), ...rows].join('\r\n')}\r\n`);
  });

  // ---- Resumo de uma execucao (ficha impressa e Markdown; ajustes, item 6) ----
  app.get('/api/sandbox/:id/summary', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const lang = requestLang(req);
    const [{ name, tree }, row, statusRow, lists, shots] = await Promise.all([
      sampleOf(session.id),
      prisma.sandboxSession.findUnique({
        where: { id: session.id },
        select: {
          createdAt: true,
          autoRun: true,
          autoRunAt: true,
          autoRunUser: true,
          autoRunSysmon: true,
          autoRunArgs: true,
          autoRunExport: true,
          network: true,
          analyst: { select: { displayName: true } },
        },
      }),
      prisma.sandboxArtifact.findFirst({
        where: { sessionId: session.id, kind: 'SYSMON' },
        select: { sysmon: true },
      }),
      prisma.sandboxArtifact.findMany({
        where: { sessionId: session.id, kind: 'PROCESSES' },
        orderBy: { createdAt: 'asc' },
        select: { processes: true },
      }),
      prisma.sandboxArtifact.count({ where: { sessionId: session.id, kind: 'SCREENSHOT' } }),
    ]);
    const sysmon = statusRow?.sysmon as
      { available: boolean; reason?: string; events?: number } | null | undefined;
    const first = (lists[0]?.processes ?? []) as GuestProcess[];
    const last = (lists.at(-1)?.processes ?? []) as GuestProcess[];
    return reply.send({
      session: {
        id: session.id,
        status: session.status,
        createdAt: row?.createdAt,
        startedAt: session.startedAt,
        stoppedAt: session.stoppedAt,
        analyst: row?.analyst.displayName ?? null,
        autoRun: row?.autoRun ?? null,
        autoRunAt: row?.autoRunAt ?? null,
        autoRunUser: row?.autoRunUser ?? null,
        autoRunSysmon: row?.autoRunSysmon ?? null,
        autoRunArgs: row?.autoRunArgs ?? null,
        autoRunExport: row?.autoRunExport ?? null,
        network: row?.network ?? 'isolated',
      },
      sample: { name, found: tree.size > 0, processes: tree.size },
      sysmon: sysmon
        ? {
            available: sysmon.available,
            reason: localizeText(sysmon.reason ?? null, lang),
            events: sysmon.events ?? null,
          }
        : null,
      behaviors: await sessionBehaviors(session.id, tree),
      requests: await sampleRequests(session.id, tree),
      ...(await sampleRunLists(session.id, tree)),
      appeared: lists.length > 1 ? newProcesses(first, last) : [],
      screenshots: shots,
    });
  });

  app.get('/api/sandbox/:id/artifacts/:artifactId', async (req, reply) => {
    const session = await artifactSession(req, reply);
    if (!session) return;
    const { artifactId } = req.params as { artifactId: string };
    const shot = await prisma.sandboxArtifact.findFirst({
      where: { id: artifactId, sessionId: session.id, kind: 'SCREENSHOT' },
      select: { storageKey: true, createdAt: true },
    });
    if (!shot?.storageKey) return reply.code(404).send({ error: 'Print não encontrado.' });
    const obj = await s3.send(
      new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: shot.storageKey }),
    );
    return reply
      .header('Content-Type', 'image/png')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=3600')
      .send(obj.Body as Readable);
  });

  // ---- Console: o front so recebe o caminho do websocket (ticket fica aqui) ----
  app.get('/api/sandbox/:id/console', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;
    if (env.SANDBOX_CONSOLE_ENABLED !== 'true') {
      return reply
        .code(503)
        .send({ error: 'O console está desabilitado (SANDBOX_CONSOLE_ENABLED).' });
    }
    if (!session.vmid) return reply.code(409).send({ error: 'A VM ainda não foi criada.' });

    return reply.send({ wsPath: `/api/sandbox/${session.id}/console/ws` });
  });

  // ---- Senha VNC do console (o noVNC busca aqui no handshake) ----
  // O runner exige auth VNC (vncproxy -> vncwebsocket). O ticket continua so no
  // backend; ao navegador entregamos apenas a senha efemera do console.
  app.get('/api/sandbox/:id/console/credentials', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const session = await loadOwned(id, user, reply);
    if (!session) return;

    const entry = consoleAuth.get(session.id);
    if (!entry || entry.expiresAt < Date.now()) {
      return reply.code(409).send({ error: 'O console ainda não foi conectado.' });
    }
    reply.header('Cache-Control', 'no-store');
    return reply.send({ password: entry.password });
  });

  // ---- WebSocket do console: proxy autenticado para o vncwebsocket do runner ----
  // O navegador nunca ve o ticket do runner: ele fica so no backend.
  app.get('/api/sandbox/:id/console/ws', { websocket: true }, (socket, req) => {
    const fail = (code: number, reason: string) => {
      try {
        socket.close(code, reason.slice(0, 120));
      } catch {
        /* socket ja fechado */
      }
    };
    void (async () => {
      const user = await loadUser(req);
      if (!user) return fail(4401, 'nao autenticado');
      // Fora do requireUser: a senha a trocar tambem bloqueia o console.
      if (user.mustChangePassword) return fail(4403, 'defina uma nova senha');
      if (!sandboxEnabled) return fail(4403, 'sandbox desabilitado');
      if (env.SANDBOX_CONSOLE_ENABLED !== 'true') return fail(4403, 'console desabilitado');

      const { id } = req.params as { id: string };
      const session = await getSession(id);
      if (!session) return fail(4404, 'ambiente não encontrado');
      if (!canOperate(session, user)) {
        return fail(4403, 'sem permissao para este ambiente');
      }
      if (!session.vmid) return fail(4409, 'a VM ainda não existe');

      let upstream: WebSocket;
      try {
        if (sandboxMock && !env.SANDBOX_MOCK_VNC_URL) {
          // Sem um VNC de teste no modo mock: responde o RFB por aqui mesmo.
          return attachMockVnc(socket);
        }
        if (sandboxMock) {
          upstream = new WebSocket(env.SANDBOX_MOCK_VNC_URL, ['binary'], {
            perMessageDeflate: false,
            handshakeTimeout: 15_000,
          });
        } else {
          const proxy = await createVncProxy(session.vmid);
          const auth = await controlAuth();
          // Guarda a senha para o noVNC buscar em /console/credentials e
          // completar a auth VNC (o ticket permanece so no backend).
          consoleAuth.set(session.id, {
            password: proxy.password,
            expiresAt: Date.now() + 10 * 60_000,
          });
          upstream = new WebSocket(
            consoleWsUrl(session.vmid, proxy.port, proxy.ticket),
            ['binary'],
            {
              headers: {
                Cookie: auth.cookie,
                CSRFPreventionToken: auth.csrf,
                Origin: controlOrigin(),
              },
              rejectUnauthorized: verifyControlTls(),
              perMessageDeflate: false,
              handshakeTimeout: 15_000,
            },
          );
        }
      } catch (err) {
        return fail(4502, msg(err));
      }

      // O noVNC so fala depois do handshake do servidor, mas guardamos o que
      // chegar antes do upstream abrir para nao perder nada.
      const pending: { data: WebSocket.RawData; binary: boolean }[] = [];
      let pendingBytes = 0;
      let upstreamOpen = false;

      socket.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (!upstreamOpen) {
          // O noVNC manda poucos bytes antes do handshake: acima do teto e abuso de memoria.
          pendingBytes += rawSize(data);
          if (pendingBytes > PENDING_MAX_BYTES)
            return shutdown(1009, 'dados demais antes da conexão');
          pending.push({ data, binary: isBinary });
          return;
        }
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      });

      upstream.on('open', () => {
        upstreamOpen = true;
        for (const item of pending) upstream.send(item.data, { binary: item.binary });
        pending.length = 0;
      });

      upstream.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data, { binary: isBinary });
      });

      let ping: NodeJS.Timeout | null = null;
      const shutdown = (code: number, reason: string) => {
        if (ping) clearInterval(ping);
        ping = null;
        try {
          if (
            upstream.readyState === WebSocket.OPEN ||
            upstream.readyState === WebSocket.CONNECTING
          ) {
            upstream.close();
          }
        } catch {
          /* noop */
        }
        fail(code, reason);
      };

      // Ping periodico para manter o tunel (browser -> nginx -> API -> runner) vivo. No mesmo
      // tique, confere se quem abriu o console ainda pode: sem isto, sair, expirar a sessao ou
      // perder o papel nao fechava um console ja aberto.
      ping = setInterval(() => {
        if (upstream.readyState === WebSocket.OPEN) upstream.ping();
        void stillAllowed(req, session.analystId).then(
          (allowed) => {
            if (!allowed) shutdown(4401, 'sessão encerrada');
          },
          // Banco fora: nao derruba o console por causa da rede; confere de novo no proximo tique.
          () => undefined,
        );
      }, 30_000);
      ping.unref();

      socket.on('close', () => shutdown(1000, ''));
      socket.on('error', () => shutdown(1011, 'erro no console'));
      upstream.on('close', () => shutdown(1000, ''));
      upstream.on('error', (err: Error) => shutdown(1011, msg(err)));
    })().catch((err: unknown) => {
      // O loadUser e o getSession ficam fora de qualquer try: com o banco fora, a promessa
      // rejeitava sem ninguem ouvir e o Node encerrava a API (mesma classe do item 8.1).
      req.log.error({ err }, '[sandbox] falha ao abrir o console');
      fail(1011, 'erro interno');
    });
  });
}
