import { EVENT_IDS, SYSMON_READ_MAX } from './sysmon';

/**
 * O leitor de eventos da VM Linux (lib/sandbox-linux.ts), em Python, mandado a cada leitura. Une duas
 * fontes do template:
 *
 *  - o Sysmon para Linux: execucao, conexao e arquivo apagado, no diario do systemd;
 *  - a auditoria do kernel: `fork`, criacao de arquivo e conexao. O Sysmon nao diz o pai de quem nasceu
 *    de um `fork` sem `exec` (todo daemon faz isso), e so registra parte dos arquivos e das conexoes.
 *
 * A saida e a do Sysmon do Windows (parseSysmonRead). Cada processo que nasceu de um `fork` e fez algo
 * ganha um evento 1 proprio, com a linha de comando de quem o criou. Tudo vai para um arquivo da VM, em
 * ordem; a API pede a partir do ultimo registro que guardou, entao uma resposta perdida nao perde
 * evento. O que o proprio agente roda (descendentes do qemu-ga) fica de fora.
 */
export const LINUX_READER = String.raw`
import ipaddress, json, os, re, subprocess, sys, datetime
import xml.etree.ElementTree as ET
LAST = int(sys.argv[1]); IDS = {${EVENT_IDS.join(', ')}} - {11}
DIR = '/var/lib/.wu'; STATE = DIR + '/state.json'; SPOOL = DIR + '/events.jsonl'; AUDIT = '/var/log/audit/audit.log'
AGENT = '/usr/sbin/qemu-ga'
ZERO = '{00000000-0000-0000-0000-000000000000}'
NOISE = re.compile(r'^/(?:proc|sys|run|dev/(?:pts|null|tty|shm/sem\.)|var/log/(?:journal|audit)|var/lib/(?:\.wu|systemd|dpkg|apt)|var/cache)')
if subprocess.run(['systemctl', 'is-active', '--quiet', 'sysmon']).returncode:
    print('SYSMON_SEM_DADOS'); sys.exit(0)
os.makedirs(DIR, 0o700, exist_ok=True)
boot = open('/proc/sys/kernel/random/boot_id').read().strip()
try: st = json.load(open(STATE))
except Exception: st = {'boot': boot, 'audit': 0, 'cursor': '', 'rec': 0, 'procs': {}, 'net': {}}
if st['boot'] != boot: st['boot'] = boot; st['procs'] = {}
procs = st['procs']
def exe_of(pid):
    try: return os.readlink('/proc/%s/exe' % pid)
    except OSError: return ''
def iso(t): return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f') + '000Z'
def when(s): return datetime.datetime.strptime(s[:26].rstrip('Z'), '%Y-%m-%dT%H:%M:%S.%f').replace(tzinfo=datetime.timezone.utc).timestamp()
# Quem ja existia antes da primeira leitura: so interessa saber o que e do agente.
for pid in filter(str.isdigit, os.listdir('/proc')):
    if pid not in procs and exe_of(pid) == AGENT: procs[pid] = {'g': '', 'i': AGENT, 'c': '', 'own': 1, 'e': 1}
items = []
# ---- auditoria
def text(v):
    if v.startswith('"'): return v.strip('"')
    if v in ('(null)', '?'): return ''
    try: return bytes.fromhex(v).decode('utf-8', 'replace')
    except ValueError: return v
def peer(h):
    """IP e porta de um sockaddr; None no que nao e internet, no proprio computador e na porta 0."""
    b = bytes.fromhex(h) if re.fullmatch(r'(?:[0-9A-Fa-f]{2})+', h) else b''
    ip = b[4:8] if b[:2] == b'\x02\0' else b[8:24] if b[:2] == b'\x0a\0' else b''
    if len(ip) not in (4, 16): return None
    a = ipaddress.ip_address(ip); a = getattr(a, 'ipv4_mapped', None) or a
    port = int.from_bytes(b[2:4], 'big')
    return None if a.is_loopback or a.is_unspecified or not port else (str(a), str(port))
groups = {}
if os.path.exists(AUDIT):
    with open(AUDIT, 'rb') as f:
        if os.fstat(f.fileno()).st_size < st['audit']: st['audit'] = 0
        f.seek(st['audit']); data = f.read(64 << 20); end = data.rfind(b'\n') + 1; st['audit'] += end
    for line in data[:end].decode('utf-8', 'replace').split('\n'):
        m = re.match(r'type=(\w+) msg=audit\((\d+\.\d+):(\d+)\): (.*)', line)
        if not m or m[1] not in ('SYSCALL', 'CWD', 'PATH', 'SOCKADDR'): continue
        d = dict(re.findall(r'(\w+)=("[^"]*"|\S+)', m[4]))
        g = groups.setdefault(m[3], {'t': float(m[2]), 'p': []})
        if m[1] == 'SYSCALL': g.update(s=d)
        elif m[1] == 'SOCKADDR': g['to'] = peer(d.get('saddr', ''))
        elif m[1] == 'CWD': g['cwd'] = text(d.get('cwd', ''))
        else: g['p'].append(d)
for g in groups.values():
    s = g.get('s')
    if not s: continue
    if 'pr' == s.get('key', '').strip('"'):
        if int(s['exit']) > 0: items.append((g['t'], 0, 'fork', s['pid'], s['exit'], text(s['exe'])))
        continue
    if 'ne' == s.get('key', '').strip('"'):
        if g.get('to'): items.append((g['t'], 1, 'net', s['pid'], g['to'], text(s['exe'])))
        continue
    # Uma linha por operacao: o arquivo criado ou o destino da troca de nome; sem criacao, o aberto.
    names = [p for p in g['p'] if p.get('nametype') == 'CREATE'] or [p for p in g['p'] if p.get('nametype') == 'NORMAL'][-1:]
    for p in names[-1:]:
        path = os.path.normpath(os.path.join(g.get('cwd', '/'), text(p.get('name', ''))))
        if not NOISE.match(path): items.append((g['t'], 1, 'file', s['pid'], path, text(s['exe'])))
# ---- Sysmon
cmd = ['journalctl', '-t', 'sysmon', '-o', 'json', '--output-fields=MESSAGE', '--no-pager']
if st['cursor']: cmd += ['--after-cursor=' + st['cursor']]
for raw in subprocess.Popen(cmd, stdout=subprocess.PIPE).stdout:
    try: j = json.loads(raw)
    except ValueError: continue
    st['cursor'] = j.get('__CURSOR', st['cursor'])
    x = j.get('MESSAGE') or ''
    if isinstance(x, list): x = bytes(x).decode('utf-8', 'replace')
    try: ev = ET.fromstring(x)
    except ET.ParseError: continue
    i = int(ev.findtext('System/EventID') or 0)
    if i not in IDS: continue
    d = {n.get('Name'): (n.text or '')[:4000] for n in ev.iter('Data')}
    items.append((when(ev.find('System/TimeCreated').get('SystemTime')), 2, 'sysmon', i, d))
items.sort(key=lambda x: x[:2])
# ---- uniao
out = open(SPOOL, 'a')
def emit(i, t, d):
    st['rec'] += 1
    out.write(json.dumps({'id': i, 'rec': st['rec'], 'time': iso(t), 'data': d}) + '\n')
def born(pid, t):
    """O evento 1 de quem nasceu de um fork, e antes dele o dos pais; so quando faz algo."""
    r = procs.get(pid)
    if not r or r['e'] or r['own']: return r
    r['e'] = 1
    # O Sysmon data a execucao um pouco depois da auditoria: o pai pode ter chegado depois do fork.
    up = born(r['pp'], t) or {}
    if up.get('own'): r['own'] = 1; return r
    if not r['c']: r['c'] = up['c'] if up.get('i') == r['i'] else r['i']
    emit(1, r['t'], {'ProcessGuid': r['g'], 'ProcessId': pid, 'Image': r['i'], 'CommandLine': r['c'], 'ParentProcessGuid': up.get('g') or ZERO, 'ParentProcessId': r['pp'], 'ParentImage': up.get('i', ''), 'Fork': 'true'})
    return r
net = st.setdefault('net', {})
def seen(pid, ip, port, t, window):
    key = '%s %s %s' % (pid, ip, port); last = net.get(key); net[key] = max(t, last or 0)
    return last is not None and t - last < window
for it in items:
    t, kind = it[0], it[2]
    if kind == 'fork':
        up = procs.get(it[3]) or {}
        # Uma thread nova da o mesmo pid do processo; so processo conta.
        procs[it[4]] = {'g': '{fork-%s-%d}' % (it[4], int(t * 1000)), 'i': it[5], 'c': up.get('c', '') if up.get('i') == it[5] else '', 'pp': it[3], 'own': 1 if up.get('own') or it[5] == AGENT else 0, 'e': 0, 't': t}
    elif kind == 'net':
        r = born(it[3], t)
        if (r and r['own']) or seen(it[3], it[4][0], it[4][1], t, 1): continue
        emit(3, t, {'ProcessGuid': (r or {}).get('g') or ZERO, 'ProcessId': it[3], 'Image': it[5], 'Protocol': 'udp' if it[4][1] in ('53', '123') else 'tcp', 'Initiated': 'true', 'DestinationIp': it[4][0], 'DestinationPort': it[4][1]})
    elif kind == 'file':
        r = born(it[3], t)
        if r and r['own']: continue
        emit(11, t, {'ProcessGuid': (r or {}).get('g') or ZERO, 'ProcessId': it[3], 'Image': it[5], 'TargetFilename': it[4]})
    else:
        i, d = it[3], it[4]
        pid = d.get('ProcessId', '')
        if i == 1:
            up = born(d.get('ParentProcessId', ''), t) or {}
            # O Sysmon nem sempre diz a imagem do pai.
            own = 1 if up.get('own') or AGENT in (d.get('Image'), d.get('ParentImage')) else 0
            if up.get('g') and not own: d['ParentProcessGuid'] = up['g']; d['ParentImage'] = up.get('i') or d.get('ParentImage', '')
            procs[pid] = {'g': d.get('ProcessGuid', ''), 'i': d.get('Image', ''), 'c': d.get('CommandLine', ''), 'pp': d.get('ParentProcessId', ''), 'own': own, 'e': 1, 't': t}
            if own: continue
        else:
            r = born(pid, t)
            if r and r['own']: continue
            if r and r.get('g'): d['ProcessGuid'] = r['g']
            # A mesma conexao, que a auditoria ja trouxe.
            if i == 3 and seen(pid, d.get('DestinationIp', ''), d.get('DestinationPort', ''), t, 15): continue
            if i == 23 and NOISE.match(d.get('TargetFilename', '')): continue
        emit(i, t, d)
out.close()
if len(procs) > 20000:
    for pid in sorted(procs, key=lambda p: procs[p].get('t', 0))[:10000]:
        if not procs[pid]['own']: del procs[pid]
last = max(net.values(), default=0)
st['net'] = {k: v for k, v in net.items() if last - v < 60}
json.dump(st, open(STATE + '.new', 'w')); os.replace(STATE + '.new', STATE)
events = []
for line in open(SPOOL):
    e = json.loads(line)
    if e['rec'] > LAST: events.append(e)
    if len(events) >= ${SYSMON_READ_MAX}: break
print(json.dumps({'now': iso(datetime.datetime.now(datetime.timezone.utc).timestamp()), 'events': events}))
`.trim();
