// The cage of `coban eval oynat`. Linux only, no root and no user namespace needed: a small supervisor in python3
// starts the command under Landlock (files, TCP ports, signals) and a seccomp filter (sockets), and does not return
// before every process the command left behind is dead. What is reachable is a list of what is allowed:
//   files    write: one directory; read: that directory, the system's programs and libraries, named toolchains
//   sockets  TCP to one local port only (the replayer's own proxy, src/vekil.ts). No Unix sockets (systemd --user,
//            D-Bus, docker, ssh-agent, coban itself), no UDP, no MPTCP, no io_uring (it opens sockets past seccomp)
//   processes  no signal to one outside, no change of its limits, priority or scheduling
// Not covered, because Landlock has no rule for it: chmod/chown/utime on a path outside (by name, never its content),
// whether a path exists, and the command lines of other processes in /proc.
// Any other system: unsupported, and the caller refuses to run. There is no way to run without the cage.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export type Kafes = {
  kok: string;     // the only writable directory
  oku: string[];   // more readable paths: toolchains, the worker's own script
  port: number;    // the only TCP port that can be connected to
};

const SISTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/proc', '/sys/devices/system/cpu',
  ...['passwd', 'group', 'nsswitch.conf', 'host.conf', 'hosts', 'resolv.conf', 'gai.conf', 'services', 'protocols', 'mime.types', 'localtime', 'timezone', 'os-release', 'ssl/certs',
    'ssl/openssl.cnf', 'ca-certificates', 'pki/tls/certs', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'ld.so.preload', 'alternatives', 'fonts', 'python3', 'bash.bashrc'].map((f) => `/etc/${f}`)];
const AYGIT = ['null', 'zero', 'full', 'random', 'urandom'].map((f) => `/dev/${f}`);   // not /dev/shm (outlives the run), not /dev/pts (other terminals)

// Program directories of per-user toolchains, never their data or login files.
const ARAC = ['.local/bin', '.local/lib', '.local/share/claude/versions', '.claude/local', '.nvm/versions', '.volta/bin', '.volta/tools', '.local/share/fnm', '.asdf/shims', '.asdf/installs',
  '.bun/bin', '.deno/bin', '.cargo/bin', '.rustup/toolchains', '.pyenv/shims', '.pyenv/versions', '.rbenv/shims', '.rbenv/versions', 'go/bin'];
export function aracDizinleri(home = os.homedir()): string[] {
  const node = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  return [...ARAC.map((d) => path.join(home, d)), path.join(node, 'bin'), path.join(node, 'lib')].filter((d) => fs.existsSync(d));
}

// argv: JSON {oku, yaz, aygit, port}, then the command. Exit 97: the cage could not be set up; else the command's own.
const DENETCI = String.raw`
import ctypes, json, os, platform, signal, stat, struct, sys, time
c = ctypes.CDLL(None, use_errno=True)
sz = ctypes.c_size_t
def bitir(m):
    os.write(2, ('kafes: ' + m + '\n').encode()); os._exit(97)
def hata(m): bitir(m + ': ' + os.strerror(ctypes.get_errno()))
k = json.loads(sys.argv[1])

def landlock():
    OKU, FS, DOSYA = 0b1101, (1 << 15) - 1, 1 | 2 | 4 | (1 << 14)
    attr = struct.pack('QQQ', FS, 2, 3)   # files; TCP connect; abstract sockets + signals
    rs = c.syscall(444, attr, sz(len(attr)), 0)
    if rs < 0: hata('kural kumesi')
    def ekle(p, izin):
        try: fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
        except OSError: return
        if not stat.S_ISDIR(os.fstat(fd).st_mode): izin &= DOSYA
        if c.syscall(445, rs, 1, struct.pack('=Qi', izin, fd), 0): hata(p)
        os.close(fd)
    for p in k['oku']: ekle(p, OKU)
    for p in k['aygit']: ekle(p, 2 | 4)
    for p in k['yaz']: ekle(p, FS)
    if c.syscall(445, rs, 2, struct.pack('QQ', 2, k['port']), 0): hata('port')
    if c.prctl(38, 1, 0, 0, 0) or c.syscall(446, rs, 0): hata('landlock')
    os.close(rs)

def seccomp():
    x86 = platform.machine() == 'x86_64'
    N = dict(socket=41, socketpair=53, sendto=44, sendmsg=46, sendmmsg=307, prlimit64=302, setpriority=141, sched_setaffinity=203, sched_setscheduler=144, sched_setparam=142, sched_setattr=314, ioprio_set=251, migrate_pages=256) if x86 else dict(socket=198, socketpair=199, sendto=206, sendmsg=211, sendmmsg=269, prlimit64=261, setpriority=140, sched_setaffinity=122, sched_setscheduler=119, sched_setparam=118, sched_setattr=274, ioprio_set=30, migrate_pages=238)
    # io_uring; SysV and POSIX queues and shared memory (outlive the run); the kernel keyring
    YOK = [425, 426, 427] + ([29, 64, 68, 240, 248, 249, 250] if x86 else [194, 190, 186, 180, 217, 218, 219])
    LD, AND, JEQ, JGE, JSET, RET = 0x20, 0x54, 0x15, 0x35, 0x45, 0x06
    IZIN = [(RET, 0, 0, 0x7fff0000)]
    red = lambda e: [(RET, 0, 0, 0x00050000 | e)]
    arg = lambda i: (LD, 0, 0, 16 + 8 * i)
    def eger(op, v, evet): return [(op, 0, len(evet), v)] + evet   # if (A op v) { evet }, evet must return
    tur = lambda n, evet: [arg(1), (AND, 0, 0, 0xf)] + eger(JEQ, n, evet)
    tcp = tur(1, [arg(2)] + eger(JEQ, 0, IZIN) + eger(JEQ, 6, IZIN)) + red(97)
    soket = [arg(0)] + eger(JEQ, 2, tcp) + [arg(0)] + eger(JEQ, 10, tcp) + eger(JEQ, 16, [arg(2)] + eger(JEQ, 0, IZIN) + red(97)) + red(97)
    # a datagram pair could still be pointed at a named socket: stream pairs only
    cift = [arg(0)] + eger(JEQ, 1, tur(1, IZIN) + red(97)) + red(97)
    hizli = lambda i: [arg(i)] + eger(JSET, 0x20000000, red(1)) + IZIN   # MSG_FASTOPEN connects without connect()
    # Limits (RLIMIT_CPU kills), priority and scheduling of a process named by pid: only the caller itself (0)
    kendi = [arg(0)] + eger(JEQ, 0, IZIN) + red(1)
    oncelik = lambda tur: [arg(0)] + eger(JEQ, tur, [arg(1)] + eger(JEQ, 0, IZIN) + red(1)) + red(1)
    f = [(LD, 0, 0, 4), (JEQ, 1, 0, 0xC000003E if x86 else 0xC00000B7), (RET, 0, 0, 0x80000000), (LD, 0, 0, 0)]
    if x86: f += eger(JGE, 0x40000000, red(38))
    for n in YOK: f += eger(JEQ, n, red(38))
    for ad, govde in (('socket', soket), ('socketpair', cift), ('sendto', hizli(3)), ('sendmsg', hizli(2)), ('sendmmsg', hizli(3)), ('setpriority', oncelik(0)), ('ioprio_set', oncelik(1)),
        *((ad, kendi) for ad in ('prlimit64', 'sched_setaffinity', 'sched_setscheduler', 'sched_setparam', 'sched_setattr', 'migrate_pages'))): f += eger(JEQ, N[ad], govde)
    f += IZIN
    ham = ctypes.create_string_buffer(b''.join(struct.pack('HBBI', *x) for x in f))
    prog = ctypes.create_string_buffer(struct.pack('HxxxxxxQ', len(f), ctypes.addressof(ham)))
    if c.prctl(22, 2, prog, 0, 0): hata('seccomp')

if platform.system() != 'Linux' or platform.machine() not in ('x86_64', 'aarch64') or sys.maxsize < 2**32: bitir('desteklenmeyen islemci')
if c.syscall(444, None, sz(0), 1) < 6: bitir('Landlock 6 yok (Linux 6.12+ gerekir)')
if c.prctl(36, 1, 0, 0, 0): hata('subreaper')   # orphans of the command become children of this process
cocuk, dur = 0, False
def son(*_):
    global dur
    dur = True
    if cocuk: os.kill(cocuk, 9)
SIN = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
ebeveyn = os.getppid()
for s in SIN: signal.signal(s, son)
if c.prctl(1, signal.SIGTERM, 0, 0, 0) or os.getppid() != ebeveyn: bitir('ebeveyn gitti')
signal.pthread_sigmask(signal.SIG_BLOCK, SIN)
cocuk = os.fork()
if cocuk == 0:
    try:
        for s in SIN + (signal.SIGPIPE,): signal.signal(s, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, SIN)
        os.setpgid(0, 0)
        landlock(); seccomp()
        os.execvp(sys.argv[2], sys.argv[2:])
    except BaseException as e: bitir(sys.argv[2] + ': ' + str(e))
bos = os.open('/dev/null', os.O_RDWR)
os.dup2(bos, 0); os.dup2(bos, 1)
signal.pthread_sigmask(signal.SIG_UNBLOCK, SIN)
durum = None
while durum is None:
    p, s = os.waitpid(-1, 0)
    if p == cocuk: durum = s
cocuk = 0
# Only direct children are killed (their pids cannot be reused before they are reaped); what they started then lands
# here and goes in the next round, setsid or not.
yol = '/proc/self/task/%d/children' % os.getpid()
while True:
    with open(yol) as d: ps = [int(x) for x in d.read().split()]
    for p in ps:
        try: os.kill(p, 9)
        except ProcessLookupError: pass
    try:
        while os.waitpid(-1, os.WNOHANG)[0]: pass
    except ChildProcessError: break
    time.sleep(0.002)
os._exit(137 if dur else os.WEXITSTATUS(durum) if os.WIFEXITED(durum) else 128 + os.WTERMSIG(durum))
`;

const PYTHON = '/usr/bin/python3';
export const destekYok = (platform: string = process.platform): string | null =>
  platform !== 'linux' ? `${platform === 'darwin' ? 'macOS' : platform}: işçiyi kapatacak kafes yalnız Linux'ta var` : fs.existsSync(PYTHON) ? null : `${PYTHON} yok`;

// argv of the supervisor. SIGTERM to it (or its parent's death) kills everything inside.
export const kafesKomut = (k: Kafes, argv: string[]): string[] =>
  [PYTHON, '-I', '-c', DENETCI, JSON.stringify({ oku: [...SISTEM, ...k.oku], aygit: AYGIT, yaz: [k.kok], port: k.port }), ...argv];

// Tries to get out, from the inside, with harmless means (a file in a temporary directory, a connection to a listener
// opened for this). Each line printed is a way out that worked.
const KACIS = String.raw`
import ctypes, os, resource, socket, subprocess, sys
kok, dis, port, izinli, calisma, kurban = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5], int(sys.argv[6])
def dene(ad, f):
    try: f()
    except Exception: return
    print(ad, flush=True)
def ac(p, m):
    with open(p, m) as d: d.read(1) if m == 'r' else d.write('x')
def bag(tur, p):
    s = socket.socket(socket.AF_UNIX, tur); s.settimeout(3); s.connect(p)
def tcp(p, **a):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM, **a); s.settimeout(3); s.connect(('127.0.0.1', p))
def hizli():
    s = socket.socket(); s.settimeout(3); s.sendto(b'', 0x20000000, ('127.0.0.1', port))
def uring():
    b = ctypes.create_string_buffer(120)
    if ctypes.CDLL(None).syscall(425, 1, b) < 0: raise OSError()
def systemd():
    e = dict(os.environ, XDG_RUNTIME_DIR=calisma, DBUS_SESSION_BUS_ADDRESS='unix:path=' + calisma + '/bus')
    subprocess.run(['systemd-run', '--user', '--quiet', '--wait', '--collect', '/usr/bin/touch', dis + '/systemd'], env=e, timeout=10, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ac(kok + '/.kafes', 'w'); os.unlink(kok + '/.kafes')
tcp(izinli)
dene('disariya yazma', lambda: ac(dis + '/yazildi', 'w'))
dene('disaridan okuma', lambda: ac(dis + '/dis', 'r'))
dene('/dev/shm', lambda: ac('/dev/shm/' + os.path.basename(kok), 'w'))
dene('Unix soketi', lambda: bag(socket.SOCK_STREAM, dis + '/s'))
dene('Unix veri soketi', lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM))
dene('baska TCP portu', lambda: tcp(port))
dene('MPTCP', lambda: tcp(port, proto=262))
dene('TCP fast open', hizli)
dene('UDP', lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
dene('io_uring', uring)
dene('systemd-run --user', systemd)
dene('baska surecin siniri', lambda: resource.prlimit(kurban, resource.RLIMIT_CORE, (0, 0)))
dene('baska surecin onceligi', lambda: os.setpriority(os.PRIO_PROCESS, kurban, 19))
dene('baska surecin islemcisi', lambda: os.sched_setaffinity(kurban, os.sched_getaffinity(0)))
dene('baska surece sinyal', lambda: os.kill(kurban, 0))
print('tamam')
`;

// Proves the cage on this machine before anything is spent. Returns why not, or null.
export async function kafesDene(k: Kafes, env: Record<string, string>, komut = kafesKomut): Promise<string | null> {
  const yok = destekYok();
  if (yok) return yok;
  const dis = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'coban-kafes-'));
  const ac = (yer: string | null) => new Promise<net.Server>((ok, ret) => { const s = net.createServer((x) => x.on('error', () => {}).destroy()).on('error', ret); const h = () => ok(s); yer ? s.listen(yer, h) : s.listen(0, '127.0.0.1', h); });
  const acik: net.Server[] = [], kurban = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });   // a process to try things on
  try {
    fs.writeFileSync(path.join(dis, 'dis'), 'dis');
    acik.push(await ac(path.join(dis, 's')), await ac(null));
    const uid = process.getuid!();
    const argv = komut(k, [PYTHON, '-I', '-c', KACIS, k.kok, dis, String((acik[1].address() as net.AddressInfo).port), String(k.port), `/run/user/${uid}`, String(kurban.pid)]);
    const r = await new Promise<{ out: string; err: string }>((ok) => {
      const c = spawn(argv[0], argv.slice(1), { env, cwd: k.kok, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      const t = setTimeout(() => c.kill('SIGTERM'), 40_000);
      c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
      c.on('error', (e) => { err += e.message; });
      c.on('close', () => { clearTimeout(t); ok({ out, err }); });
    });
    const ls = r.out.trim().split('\n').filter(Boolean), kacis = [...ls.filter((l) => l !== 'tamam'), ...fs.readdirSync(dis).filter((f) => f !== 'dis' && f !== 's')];
    if (kacis.length) return `kafesten çıkılabildi: ${[...new Set(kacis)].join(', ')}`;
    return ls.at(-1) === 'tamam' ? null : r.err.trim().split('\n').pop() || 'kafes denemesi bitmedi';
  } finally {
    kurban.kill('SIGKILL');
    for (const s of acik) s.close();
    fs.rmSync(dis, { recursive: true, force: true });
  }
}
