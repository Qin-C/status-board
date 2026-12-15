'use strict';
// 找本会话自己的板 + 跑 board.py recheck(要核的行)。post-compact-checkpoint.js 与 daily-recheck.js 共用。
// 否过什么、为什么:复查失败与成功读到空名单等价会让调用方误记今日已核。
// 找板与 board-answers-inject.js 同一套:stop hook 学出来的 own → touch 写记录;找不到返回 ''。
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const crypto = require('crypto');
const BOARD_PY = path.join(os.homedir(), '.claude', 'scripts', 'board.py');
const BOARD_RUN = path.join(path.dirname(BOARD_PY), 'board_run.py');
const boardProgram = () => fs.existsSync(BOARD_RUN) ? BOARD_RUN : BOARD_PY;

// 与 boards-server.py 的 wake-alarm 共用日志、报警板及 board.py row 入口。
const ALARM_DIR = process.env.BOARD_HOOK_ALARM_DIR;
const WAKE_LOG_PATH = process.env.BOARD_HOOK_WAKE_LOG;
const ALARMS = path.resolve(ALARM_DIR || path.join(os.homedir(), '.status-board', 'board-server', 'hook-alarms'));
const WAKE_LOG = path.resolve(WAKE_LOG_PATH || path.join(os.homedir(), '.status-board', 'board-wake.log'));
const ALARM_SELFTEST_MARKER = process.env.BOARD_HOOK_SELFTEST_MARKER;
const alarmSelftest = () => Boolean(process.env.NODE_TEST_CONTEXT || process.env.HOOK_SELFTEST || process.env.BOARD_HOOK_SELFTEST);

// 允许尚未创建的临时路径，同时检查已存在的父目录软链接。
function resolvedTarget(file) {
  try { return fs.realpathSync(file); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    let exists = false;
    try { fs.lstatSync(file); exists = true; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (exists) throw new Error('报警路径含无法解析的软链接: ' + file);
    return path.join(resolvedTarget(path.dirname(file)), path.basename(file));
  }
}

function assertTestAlarmPaths() {
  if (!alarmSelftest()) return;
  if (!ALARM_DIR || !WAKE_LOG_PATH) {
    throw new Error('报警自检必须显式设置临时 BOARD_HOOK_ALARM_DIR 和 BOARD_HOOK_WAKE_LOG');
  }
  const canonical = resolvedTarget(path.join(os.userInfo().homedir, '.status-board'));
  for (const file of [ALARMS, WAKE_LOG]) {
    const target = resolvedTarget(file);
    if (target === canonical || target.startsWith(canonical + path.sep)) {
      throw new Error('报警自检禁止写真实报警路径: ' + target);
    }
  }
}

function wakeLog(line) {
  try {
    fs.mkdirSync(path.dirname(WAKE_LOG), { recursive: true });
    const marker = ALARM_SELFTEST_MARKER ? ALARM_SELFTEST_MARKER + ' ' : '';
    fs.appendFileSync(WAKE_LOG, `${new Date().toISOString()} ${marker}${line}\n`);
  } catch (err) {
    process.stderr.write(`[board-hook-alarms] 报警日志写失败: ${err.message}\n`);
  }
}

// 一次性写板进程。用系统文件锁串行排空，进程异常退出时锁由系统释放。
const ALARM_WORKER = String.raw`
import datetime, fcntl, json, os, re, subprocess, sys
from pathlib import Path

pending, program, config, log, scripts = map(lambda p: Path(p).expanduser(), sys.argv[1:])
sys.path.insert(0, str(scripts))
from board_paths import read_board_snapshot

def record(message):
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open('a', encoding='utf-8') as fh:
        fh.write(f'{datetime.datetime.now().astimezone().isoformat()} {message}\n')

def delivered(job, issue, message):
    if issue.get('daily'):
        (pending / ('.delivered-' + job.stem)).touch()
    record(message)
    job.unlink()


def duplicate_ack(result, tag):
    prefix = r'(?m)^[ \t]*[①-⑳㉑-㊿]?[ \t]*'
    return result.returncode == 2 and re.search(
        prefix + re.escape(tag + ' 板上(或留档页里)已经有了'), result.stderr + '\n' + result.stdout)


with (pending / '.lock').open('a') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)
    jobs = sorted(pending.glob('ntc-*.json'))
    if not jobs:
        sys.exit(0)
    try:
        cfg = json.loads(config.read_text(encoding='utf-8'))
        board = Path(cfg.get('alarm_board') or cfg['public_board']).expanduser()
        web = Path(cfg.get('web_root') or '~/.claude/boards-web').expanduser() / board.name
        archive = board.with_name(board.stem + '-留档.html')
        for job in jobs:
            try:
                issue = json.loads(job.read_text(encoding='utf-8'))
                ack = job.stem
                tag = f'data-ack="{ack}"'
                env = dict(os.environ, BOARD_SKILL_UPDATE='0', BOARD_SKILL_PUBLISH='0', BOARD_NO_BRIEF='1')
                env.pop('CLAUDE_CODE_HOST_SESSION_ID', None)
                cmd = [sys.executable, str(program)]
                adding = tag not in read_board_snapshot(board)
                if adding:
                    if archive.is_file() and tag in read_board_snapshot(archive):
                        delivered(job, issue, f'{ack} 行号已存在，视为已投递（留档）')
                        continue
                    # 12-08 状态板线:18:00 以后写的行当天没人核,预计日给次日。
                    fixed = os.environ.get('BOARD_HOOK_ALARM_NOW')  # 仅自检固定时钟
                    clock = datetime.datetime.fromisoformat(fixed) if fixed else datetime.datetime.now()
                    eta = (clock.date() + datetime.timedelta(days=1 if clock.hour >= 18 else 0)).strftime('%m-%d')
                    handoff = '交报警核对结论'
                    # 12-08 状态板线:现状写一句结论(出了什么事、影响到谁),标题写他看得懂的事;旧队列件没带就按标题兜底。
                    title = issue.get('display_title') or issue['title'].replace('待核对', '要查')
                    now_text = issue.get('now') or f'自动检查报:{title};只影响这条检查本身,你不用处理'
                    cmd += ['row', str(board), '--new', '--ack', ack, '--title', title,
                            '--status', 'todo', '--now', now_text,
                            '--next', f'状态板线 {eta} {handoff}', '--need-you', '不用',
                            '--say=' + issue['detail'], '--eta', eta, '--eta-what', handoff]
                elif not web.is_file() or tag not in read_board_snapshot(web):
                    cmd += ['touch', str(board)]
                # 依据: boards-server.py wake-alarm 的现行 120 秒写板预算，独立进程不占收尾钩子的预算。
                if len(cmd) > 2:
                    result = subprocess.run(cmd, env=env, cwd=Path.home(), capture_output=True, text=True, timeout=120)
                    if adding and duplicate_ack(result, tag):
                        delivered(job, issue, f'{ack} 行号已存在，视为已投递（board.py 确认）')
                        continue
                    if result.returncode:
                        detail = result.stderr.strip() or result.stdout.strip() or f'退出 {result.returncode}'
                        if tag not in read_board_snapshot(board) or not web.is_file() or tag not in read_board_snapshot(web):
                            raise RuntimeError(detail)
                        record(f'{ack} 已写入正本和镜像，board.py 退出 {result.returncode}: {detail}')
                if tag not in read_board_snapshot(board):
                    raise RuntimeError(f'board.py 退出 0 但正本找不到 {ack}')
                if not web.is_file() or tag not in read_board_snapshot(web):
                    raise RuntimeError(f'发布镜像找不到 {ack}')
                delivered(job, issue, f"{issue['hook']} 已进板 {board.name} {ack}")
            except Exception as err:
                record(f'{job.stem} 进板失败，待重试: {err}')
    except Exception as err:
        record(f'board-hook-alarms 进板失败，待重试: {err}')
`;

function drainBoardIssues() {
  // 自检只检查入队和日志。生产写板进程不会在自检中启动。
  if (alarmSelftest()) return;
  try {
    if (!fs.readdirSync(ALARMS).some(name => /^ntc-.*\.json$/.test(name))) return;
    const home = os.homedir();
    const config = process.env.BOARD_CONFIG || path.join(home, '.status-board', 'board-config.json');
    const args = ['-B', '-c', ALARM_WORKER, ALARMS, boardProgram(), config, WAKE_LOG, path.join(__dirname, '..', 'scripts')];
    if (process.env.BOARD_HOOK_ALARM_SYNC === '1') {
      cp.execFileSync('python3', args, { cwd: home, stdio: 'ignore' });
      return;
    }
    const child = cp.spawn('python3', args, { cwd: home, detached: true, stdio: 'ignore' });
    child.on('error', err => wakeLog(`board-hook-alarms 启动失败，待重试: ${err.message}`));
    child.unref();
  } catch (err) {
    if (err.code !== 'ENOENT') wakeLog(`board-hook-alarms 启动失败，待重试: ${err.message}`);
  }
}

// 12-08 状态板线(负责人截图看不懂「收到一条待核对的报警」「跨线回执对账待核对」):
//   板上报警行的标题写成他看得懂的事,现状写一句结论 —— 出了什么事、影响到谁。行号仍按原 title 算,改措辞不改去重。
//   否过什么、为什么:不在各调用方改 title —— title 进行号哈希,改了会让同一件报警重新上板一次。
const ALARM_WORDING = {
  '跨线回执对账待核对': ['别线派的活回执没对上', '有会话做完了别线派来的活,过了对方写的最晚期限还没回执(或派活标签写错位置、后台任务挂太久);发活的线可能还在等,你不用处理'],
  '回执检查失败': ['回执提醒这次没跑成', '收尾时检查「做完要回执」的提醒报错没跑成,这一轮可能漏提醒;只影响发活的线收回执,你不用处理'],
  '桌面提问和状态板卡待核对': ['有一条桌面提问可能没上板', '会话里问你的一句话没找到对应的板上卡,可能漏挂;影响是你在板上看不到这一问,状态板线去核'],
  '状态板归属记录读取失败': ['有会话认不出自己的板', '一个会话读不到「自己是哪块板」的记录,这一轮它的板上提醒可能缺;只影响那条线,你不用处理'],
  '状态板路径未确认': ['有会话找不到自己的板文件', '一个会话按记录找不到自己的板文件,这一轮它的板上提醒可能缺;只影响那条线,你不用处理'],
  '状态板复查失败': ['板上到期行的复查没跑成', '板上到期行的自动复查这次报错没跑成,到期提醒可能晚一轮;你不用处理'],
  '交代落板检查已降级': ['「交代有没有上板」当天没判', '判「你交代的事有没有落板」的模型调用失败,当天没判;影响是漏上板的交代可能没被发现,状态板线去补'],
  '回复落板检查失败': ['「回复里的结论有没有上板」没查成', '检查回复结论有没有落板的钩子报错,这一轮没查;可能有结论没上板,状态板线去核'],
  '状态板保鲜检查失败': ['板上过期行的检查没跑成', '检查板上过期行的钩子报错,这一轮过期行可能没被提醒;你不用处理'],
  '来源落板检查失败': ['群消息来源的落板检查没跑成', '检查群里来的事有没有落板的钩子报错,这一轮没查;可能有群里的事没上板,状态板线去核'],
  '无法确认当前面板': ['确认不了右侧面板开的是不是本线的板', '钩子读不到桌面版右侧面板状态,这一轮没核面板;只影响提醒,你不用处理'],
  '收尾关卡读取失败': ['收尾检查读不到配置', '会话收尾检查读配置报错,这一轮收尾提醒可能缺;你不用处理'],
};
function alarmWording(hook, title) {
  const hit = ALARM_WORDING[title];
  if (hit) return { title: hit[0], now: hit[1] };
  const plain = String(title).replace(/待核对/g, '要查');
  return { title: plain, now: `自动检查(${hook})报:${plain};只影响这条检查本身,你不用处理` };
}

function reportBoardIssue(hook, title, detail, { failed = true, dailyKey, dedupeKey } = {}) {
  assertTestAlarmPaths();
  const message = String(detail).replace(/[\x00-\x1f\x7f]+/g, ' ');
  if (failed) process.stderr.write(`[${hook}] ${title}: ${message}\n`);
  if (!dailyKey) wakeLog(`${hook} ${title}: ${message}`);
  // 同一证据或同日同因共用行号，命令失败后核对正本和镜像再清队列。
  const evidence = dailyKey || (dedupeKey ?? message);
  const ack = 'ntc-' + crypto.createHash('sha256').update(JSON.stringify([hook, title, evidence])).digest('base64url');
  try {
    fs.mkdirSync(ALARMS, { recursive: true });
    if (dailyKey && fs.existsSync(path.join(ALARMS, '.delivered-' + ack))) return true;
    const job = path.join(ALARMS, ack + '.json');
    const temp = job + '.' + process.pid + '.tmp';
    const wording = alarmWording(hook, title);
    fs.writeFileSync(temp, JSON.stringify({ hook, title, display_title: wording.title, now: wording.now,
      detail: message, daily: Boolean(dailyKey), selftest_run: ALARM_SELFTEST_MARKER }));
    try {
      fs.linkSync(temp, job);
      if (dailyKey) wakeLog(`${hook} ${title}: ${message}`);
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
    finally { fs.unlinkSync(temp); }
    drainBoardIssues();
    return true;
  } catch (err) {
    wakeLog(`${hook} 报警入队失败: ${err.message}`);
    process.stderr.write(`[${hook}] 报警入队失败: ${err.message}\n`);
    return false;
  }
}

if (require.main === module && process.argv[2] === '--assign-degraded') {
  const [backend, reason, day] = process.argv.slice(3);
  const ok = reportBoardIssue('board-reply-sync', '交代落板检查已降级',
    `${day}，${backend} 调用失败（${reason}），本轮没有交代落板判定。各轮降级见 board-hints.log 的 assign-judge-error。`,
    { failed: false, dailyKey: [day, backend, reason] });
  if (!ok) process.exitCode = 1;
}

// ⭐ 1113(客户项目甲-总控报):`board.py retire` 把板挪进 _retired/,8777 上原地留一页「已退场 → 去向」;state.json 里学到的 own 不会自己变。
//   ⇒ 认板时跳过退场的板:8777 上那份是去向页(<title>…(已退场)</title>,board.py _retired_page 写的)⇒ 是退场的。读不到 ⇒ 当没退场(不误杀)。
//   board-pane-check / board-answers-inject / ask-not-on-board / board-freshness-check 都从这里取同一个判断。
const WEB_DIR = process.env.OWN_BOARD_WEB_DIR || path.join(os.homedir(), '.claude', 'boards-web');
// Node 的 fs 没有 flock。macOS 用系统 Perl 的 flock，读每块板时省一次 Python 启动。
// Perl 和写方锁的是同一个 inode。超时交给原来的读失败路径，不能退到无锁读取。
const systemPerl = '/usr/bin/perl';
const useSystemPerl = process.platform === 'darwin' && fs.existsSync(systemPerl);
const perlRead = String.raw`
use strict;
use warnings;
use Fcntl qw(O_RDONLY LOCK_SH LOCK_NB);
use Errno;
sub fail {
    my @names = grep { $!{$_} } keys %!;
    print STDERR ($names[0] // 'EIO'), "\n";
    exit 1;
}

my ($mode, @args) = @ARGV;
if ($mode eq 'retired') {
    my ($marker, @files) = @args;
    for my $file (@files) {
        unless (sysopen(my $stream, $file, O_RDONLY)) {
            print '0';
            next;
        } else {
            unless (flock($stream, LOCK_SH | LOCK_NB)) {
                print '?';
                next;
            }
            my $count = sysread($stream, my $head, 400);
            print defined($count) && index($head, $marker) >= 0 ? '1' : '0';
        }
    }
    exit 0;
}

my ($file, $remaining) = @args;
sysopen(my $stream, $file, O_RDONLY) or fail();
flock($stream, LOCK_SH) or fail();
binmode(STDOUT, ':raw') or fail();
while ($remaining != 0) {
    my $size = $remaining > 0 && $remaining < 65536 ? $remaining : 65536;
    my $count = sysread($stream, my $chunk, $size);
    defined($count) or fail();
    last if $count == 0;
    print STDOUT $chunk or fail();
    $remaining -= $count if $remaining > 0;
}
`;

// 其余平台继续走路径模块的共享锁，Windows 使用与写方一致的字节锁。
const scripts = path.join(__dirname, '..', 'scripts');
const read = [
  'import errno, sys',
  'sys.path.insert(0, sys.argv[1])',
  'from board_paths import open_board_snapshot',
  'try:',
  '    with open_board_snapshot(sys.argv[2], binary=True) as stream:',
  '        raw = stream.read(int(sys.argv[3]))',
  'except OSError as exc:',
  '    print(errno.errorcode.get(exc.errno, "EIO"), file=sys.stderr)',
  '    sys.exit(1)',
  'sys.stdout.buffer.write(raw)',
].join('\n');

function readBoardSnapshot(file, limit = -1) {
  const command = useSystemPerl ? systemPerl : 'python3';
  const args = useSystemPerl
    ? ['-e', perlRead, '--', 'read', file, String(limit)]
    : ['-B', '-c', read, scripts, file, String(limit)];
  const result = cp.spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: Infinity,
    timeout: useSystemPerl ? 750 : 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr.trim();
    const error = new Error(`读板失败 ${file}: ${detail || result.signal || result.status}`);
    if (/^E[A-Z0-9_]+$/.test(detail)) error.code = detail;
    throw error;
  }
  return result.stdout;
}

const retiredTitle = '(已退场)</title>';
function isRetiredBoard(name) {
  if (!name) return false;
  try {
    return readBoardSnapshot(path.join(WEB_DIR, path.basename(String(name))), 400).includes(retiredTitle);
  } catch (_) { return false; }
}

function boardRetirementCheck(names) {
  if (!useSystemPerl) return isRetiredBoard;
  const candidates = [...new Set(names.map(name => path.basename(String(name))))];
  if (candidates.length < 2) return isRetiredBoard;
  // 状态里常有同一会话的多份记录。一次取各 inode 的共享锁。
  // 忙的板先留空，只在调用方实际需要该项时走带时限的单板读取。
  const result = cp.spawnSync(systemPerl, ['-e', perlRead, '--', 'retired', retiredTitle,
    ...candidates.map(name => path.join(WEB_DIR, name))], {
    encoding: 'utf8', timeout: 750, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0 || result.stdout.length !== candidates.length) return isRetiredBoard;
  const states = new Map(candidates.map((name, i) => [name, result.stdout[i]]));
  return name => {
    const key = path.basename(String(name));
    const state = states.get(key);
    if (state === '0' || state === '1') return state === '1';
    const retired = isRetiredBoard(name);
    states.set(key, retired ? '1' : '0');
    return retired;
  };
}

// state 里的 own 本来就是文件名。有规范目录和同名文件时，直接走 board.py path 的首选分支，
// 避免并行 Stop 时为这个常见情况启动大型 Python 脚本。别名仍交给 board.py path。
function exactBoardPath(cwd, name) {
  if (!cwd) return '';
  let root = cwd;
  try {
    const common = cp.execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'],
      // 依据: 仓根快路径，超时改走 board.py 解析。
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common) root = path.dirname(fs.realpathSync(path.resolve(cwd, common)));
  } catch (e) {
    if (e.code === 'ETIMEDOUT') throw e;
  }
  const file = path.join(root, '.claude', 'boards', path.basename(name));
  return fs.existsSync(file) ? file : '';
}

// 转录可能很大。只查头部完整 JSONL 行中的第一个有效会话目录（兼容 Claude 顶层 cwd 与 Codex session_meta.payload.cwd）。
function transcriptCwd(file) {
  if (!file) return '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(256 * 1024);
      const size = fs.readSync(fd, head, 0, head.length, 0);
      const lines = head.subarray(0, size).toString('utf8').split('\n');
      if (size === head.length) lines.pop();
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          const cwd = obj?.cwd || (obj?.type === 'session_meta' ? obj?.payload?.cwd : '');
          if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd;
        } catch {}
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  return '';
}

function rolloutMatchesSid(file, sid) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(64 * 1024);
      const size = fs.readSync(fd, head, 0, head.length, 0);
      const lines = head.subarray(0, size).toString('utf8').split('\n');
      if (size === head.length) lines.pop();
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'session_meta') return obj?.payload?.id === sid;
        } catch {}
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  return false;
}

// 缺 transcriptPath 时按精确 sid 到 CODEX_HOME/sessions 下定位 rollout-*.jsonl。
function findCodexRolloutBySid(sid) {
  if (!sid || /[\/\\]/.test(sid)) return '';
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const root = path.join(codexHome, 'sessions');
  try {
    if (!fs.existsSync(root)) return '';
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(sid)) {
          if (rolloutMatchesSid(full, sid)) return full;
        }
      }
    }
  } catch {}
  return '';
}

function resolveRelativeBoard(cwd, own, fallback) {
  let file, gitError;
  try { file = exactBoardPath(cwd, own); } catch (err) { gitError = err; }
  if (!file) {
    // 依据: 沿用认板路径的 5 秒预算，超时作为检查失败处理。
    file = cp.execFileSync('python3', [boardProgram(), 'path', path.basename(own).replace(/\.html$/, '')],
      { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop();
  }
  if (!file || !path.isAbsolute(file)) throw new Error('board.py path 没有给出绝对路径');
  fs.accessSync(file, fs.constants.R_OK);
  // board.py path 自己也能选到家目录。仓根查询超时时，不能把同名文件当成已确认。
  if (gitError && path.resolve(file) === fallback) throw gitError;
  return file;
}

const UNTRUSTED_PATH_SEGMENTS = new Set([
  'scratch', 'tmp', 'temp', 'fakehome', 'mirror', 'mirrors', 'boards-web',
  'selftest', 'selftests', 'fixture', 'fixtures', '__fixtures__',
  'test-mirror', 'test_mirror', 'staging', 'sandbox',
  '_retired', 'retired', '.retired', '_archive', '_archived', 'archive', 'archived',
]);
const UNTRUSTED_SEGMENT_RE = /^(?:stage|mirror|fakehome|selftest|test-mirror|test_mirror|_?retired|archived)[-_]|[-_](?:mirror|selftest|fakehome|retired|archived)$/i;

function safeRealpath(target) {
  if (!target || typeof target !== 'string') return '';
  try { return fs.realpathSync(target); } catch { return ''; }
}

function expandHome(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const home = os.homedir();
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(2));
  return raw;
}

function trustedBoardRoots() {
  const home = os.homedir();
  const cfgPath = process.env.BOARD_CONFIG || path.join(home, '.status-board', 'board-config.json');
  let configured = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (Array.isArray(parsed?.board_roots)) configured = parsed.board_roots;
  } catch {}
  const rawRoots = configured || [path.join(home, 'work'), path.join(home, '.claude')];
  const roots = [];
  const seen = new Set();
  for (const item of rawRoots) {
    const real = safeRealpath(expandHome(item));
    if (real && !seen.has(real)) {
      try {
        if (fs.statSync(real).isDirectory()) {
          seen.add(real);
          roots.push(real);
        }
      } catch {}
    }
  }
  return roots;
}

function isInsideDir(target, dir) {
  if (!target || !dir) return false;
  return target === dir || target.startsWith(dir + path.sep);
}

function matchingTrustedRoot(realPath, roots) {
  let best = '';
  for (const root of roots) {
    if (isInsideDir(realPath, root) && root.length > best.length) best = root;
  }
  return best;
}

function hasUntrustedPathSegment(relPath) {
  if (!relPath || relPath === '.') return false;
  for (const seg of relPath.split(/[\/\\]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return true;
    const low = seg.toLowerCase();
    if (UNTRUSTED_PATH_SEGMENTS.has(low) || UNTRUSTED_SEGMENT_RE.test(seg)) return true;
  }
  return false;
}

function hasRetiredMarker(dir, root) {
  let cur = dir;
  for (let i = 0; i < 16 && cur && isInsideDir(cur, root); i++) {
    if (fs.existsSync(path.join(cur, '.retired')) || fs.existsSync(path.join(cur, 'RETIRED'))) return true;
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function sameBoardName(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (/[\x00]/.test(a) || /[\x00]/.test(b)) return false;
  if (a.split(/[\/\\]/).includes('..') || b.split(/[\/\\]/).includes('..')) return false;
  const baseA = path.basename(a), baseB = path.basename(b);
  return baseA === baseB && baseA.endsWith('.html');
}

function collectRegisteredCwds(sid, own, stateObj, writesLines) {
  const cwds = [];
  const seen = new Set();
  const push = dir => {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\x00]/.test(dir)) return;
    if (!seen.has(dir)) {
      seen.add(dir);
      cwds.push(dir);
    }
  };
  if (Array.isArray(writesLines)) {
    for (let i = writesLines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(writesLines[i]);
        if (entry?.sid === sid && !entry.err && sameBoardName(entry.board, own)) push(entry.cwd);
      } catch {}
    }
  }
  if (stateObj && typeof stateObj === 'object') {
    const prefix = sid + '::';
    for (const [key, entry] of Object.entries(stateObj)) {
      if (key.startsWith(prefix) && entry?.own && sameBoardName(entry.own, own)) {
        push(key.slice(prefix.length));
      }
    }
  }
  return cwds;
}

function resolveTrustedRegisteredBoard(own, registeredCwds, skipCwds) {
  if (!registeredCwds.length || !sameBoardName(own, own)) return { file: '', error: null };
  const roots = trustedBoardRoots();
  if (!roots.length) return { file: '', error: null };
  const realWebDir = safeRealpath(WEB_DIR);
  const resolved = new Map();
  let lastGitErr = null;
  for (const regCwd of registeredCwds) {
    const realCwd = safeRealpath(regCwd);
    if (!realCwd || skipCwds.has(realCwd)) continue;
    try { if (!fs.statSync(realCwd).isDirectory()) continue; } catch { continue; }
    const cwdRoot = matchingTrustedRoot(realCwd, roots);
    if (!cwdRoot) continue;
    if (isInsideDir(realCwd, realWebDir)) continue;
    if (hasUntrustedPathSegment(path.relative(cwdRoot, realCwd))) continue;
    if (hasRetiredMarker(realCwd, cwdRoot)) continue;

    let file = '';
    try { file = exactBoardPath(realCwd, own); }
    catch (err) { lastGitErr = err; continue; }
    if (!file) continue;

    const realFile = safeRealpath(file);
    if (!realFile) continue;
    try {
      if (!fs.statSync(realFile).isFile()) continue;
      fs.accessSync(realFile, fs.constants.R_OK);
    } catch { continue; }
    const fileRoot = matchingTrustedRoot(realFile, roots);
    if (!fileRoot) continue;
    if (isInsideDir(realFile, realWebDir)) continue;
    if (hasUntrustedPathSegment(path.relative(fileRoot, realFile))) continue;
    if (hasRetiredMarker(path.dirname(realFile), fileRoot)) continue;
    if (path.basename(realFile) !== path.basename(own)) continue;
    try {
      if (readBoardSnapshot(realFile, 400).includes(retiredTitle)) continue;
    } catch { continue; }

    if (!resolved.has(realFile)) resolved.set(realFile, realCwd);
  }
  if (resolved.size === 1) return { file: [...resolved.keys()][0], error: null };
  if (resolved.size > 1) {
    return {
      file: '',
      error: Object.assign(new Error(`登记目录冲突：${[...resolved.keys()].join(' | ')}`), { code: 'EBOARDCONFLICT' }),
    };
  }
  return { file: '', error: lastGitErr };
}

function issueCategory(err) {
  return err.code || (err.status != null ? 'exit-' + err.status : err.name);
}

// 否过首次解析错误就报警：12-04 23:02 的读曾撞到截断覆盖。只给 JSON 解析重试一次，持续损坏仍报。
function readBoardStopState(file) {
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  try { return read(); }
  catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // 10 ms 给旧写入者的覆盖留一个短窗口；正常读取没有等待。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    try { return read(); }
    catch (retryErr) {
      if (retryErr.code === 'ENOENT') throw err;
      throw retryErr;
    }
  }
}

function ownBoard(sid, cwd, { report = true, transcriptPath } = {}) {
  if (!sid) return '';
  const q = process.env.OWN_BOARD_STATE_DIR || path.join(os.homedir(), '.status-board', 'board-stop-hook');
  let own = null;
  let stateObj = null;
  let writesLines = null;
  const readErrors = [], readErrorFiles = [];
  try {
    const st = readBoardStopState(path.join(q, 'state.json'));
    stateObj = st;
    const candidates = Object.entries(st).filter(([key, entry]) => key.startsWith(sid + '::') && entry?.own)
      .map(([, entry]) => entry.own);
    const retired = boardRetirementCheck(candidates);
    for (const name of candidates) if (!retired(name)) own = name;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      readErrors.push(`state.json: ${err.message}`);
      readErrorFiles.push('state.json');
    }
  }
  if (!own) {
    try {
      writesLines = fs.readFileSync(path.join(q, 'writes.jsonl'), 'utf8').trim().split('\n');
      for (let i = writesLines.length - 1; i >= 0 && !own; i--) {
        try {
          const entry = JSON.parse(writesLines[i]);
          if (entry.sid === sid && !entry.err && entry.board && !isRetiredBoard(entry.board)) own = entry.board;
        } catch {}
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        readErrors.push(`writes.jsonl: ${err.message}`);
        readErrorFiles.push('writes.jsonl');
      }
    }
  }
  if (readErrors.length) {
    const detail = `会话 ${sid}，${readErrors.join('；')}，写入声明${own ? '找到原板 ' + own : '未找到原板'}`;
    const dedupeKey = [sid, readErrorFiles];
    if (report) reportBoardIssue('own-board', '状态板归属记录读取失败', detail, { failed: !own, dedupeKey });
    if (!own) throw Object.assign(new Error(detail), { boardIssueKey: ['归属记录', dedupeKey] });
  }
  if (!own) return '';
  const fallback = path.join(os.homedir(), '.claude', 'boards', path.basename(own));
  let origin = '', originError, regError;
  try {
    if (path.isAbsolute(own)) {
      fs.accessSync(own, fs.constants.R_OK);
      return own;
    }
    return resolveRelativeBoard(cwd, own, fallback);
  } catch (err) {
    if (!path.isAbsolute(own)) {
      origin = transcriptCwd(transcriptPath);
      if (!origin) {
        const rollout = findCodexRolloutBySid(sid);
        if (rollout) origin = transcriptCwd(rollout);
      }
      if (origin && origin !== (cwd || process.cwd())) {
        try { return resolveRelativeBoard(origin, own, fallback); }
        catch (err) { originError = err; }
      }
      if (writesLines === null) {
        try { writesLines = fs.readFileSync(path.join(q, 'writes.jsonl'), 'utf8').trim().split('\n'); }
        catch { writesLines = []; }
      }
      const skipCwds = new Set();
      for (const dir of [cwd || process.cwd(), origin]) {
        const real = safeRealpath(dir);
        if (real) skipCwds.add(real);
      }
      const registeredCwds = collectRegisteredCwds(sid, own, stateObj, writesLines);
      const reg = resolveTrustedRegisteredBoard(own, registeredCwds, skipCwds);
      if (reg.file) return reg.file;
      if (reg.error) regError = reg.error;
    }
    const reason = e => String(e.stderr || e.message).trim();
    const retry = (originError ? `；起始目录 ${origin}；${reason(originError)}` : '') + (regError ? `；${reason(regError)}` : '');
    const detail = `原板 ${own}；会话目录 ${cwd || process.cwd()}；同名候选 ${fallback}；${reason(err)}${retry}`;
    const causeErr = regError || originError || err;
    const dedupeKey = [own, issueCategory(causeErr)];
    if (report) reportBoardIssue('own-board', '状态板路径未确认', detail, { dedupeKey });
    throw Object.assign(new Error(detail, { cause: causeErr }), { boardIssueKey: ['路径', dedupeKey] });
  }
}

// 状态板线 a548b58(负责人 11-04 19:57 方案页 dc6e06a「照这套改,两边一起」):没有要核的行 ⇒ 空串。
// 依据:board.py 读一个 HTML,10-28 实测 0.3 秒内;5 秒是给慢盘的余量,超了就不加这段。
function recheck(file, { report = true, throwOnError = true } = {}) {
  try {
    return cp.execFileSync('python3', [boardProgram(), 'recheck', file, '--quiet'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (report) reportBoardIssue('own-board', '状态板复查失败', `原板 ${file}；${String(err.stderr || err.message).trim()}`,
      { dedupeKey: [file, issueCategory(err)] });
    if (throwOnError) throw err;
    return '';
  }
}

// 12-15 板卡只有点发送才交。停留时间、失焦、语音暂停、keep 均不能代替用户提交。
// 独立方案页用自己的提交逻辑。拒绝 Date.parse 对越界日期的自动进位与非日期的宽松猜测。
function boardStamp(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const s = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    const ms = n >= 1e12 ? n : n * 1000;
    return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? BigInt(Math.round(ms * 1000)) : null;
  }
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6}))?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/.exec(s);
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 ||
      +m[3] > new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate()) return null;
  const ms = Date.parse(s.replace(/\.\d+/, ''));
  return Number.isFinite(ms) ? BigInt(ms) * 1000n + BigInt((m[5] || '').padEnd(6, '0')) : null;
}

function isSubmittedBoardAnswer(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (rec.queued === true || (rec.intent != null && rec.intent !== 'send')) return false;
  const ts = boardStamp(rec.ts);
  const sub = boardStamp(rec.sub);
  return ts !== null && sub !== null && sub >= ts;
}

module.exports = { isSubmittedBoardAnswer, readBoardSnapshot, ownBoard, recheck, isRetiredBoard, boardRetirementCheck, reportBoardIssue, drainBoardIssues, readBoardStopState, alarmWording, BOARD_PY, BOARD_RUN, boardProgram };
