#!/usr/bin/env python3
"""状态板的 http 伺服(只绑回环)。

为什么不是裸的 `python3 -m http.server`(2026-08-27 AI平台线实测报的):
  它对 .html 回的响应头是 `Content-type: text/html`,**不带 charset** ⇒ 浏览器
  只能靠页面里的 `<meta charset>`。也就是说那一个 meta 是**唯一那道闸**,漏了就
  整页中文乱码。这里把 charset 补进响应头,**两道闸总比一道稳**
  —— 万一哪块板的 meta 被人改没了,还有这一层兜着。
"""
import contextlib, datetime, http.server, os, re, socketserver, sys, threading
try:
    import fcntl
except ImportError:
    fcntl = None

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import board_paths as BP        # 落点表(缺省 = 本机现状),见 board_paths.py
try:
    import board_orphan_drafts as _orphan_drafts
except ImportError:
    _orphan_drafts = None

# 0910(CI/AI Review #4658 查到,本线复现):串行 TCPServer + handler 无 timeout ⇒ 一个连上却不发完整请求行的客户端
#   (浏览器预连接就会造出来)把整个 8777 卡死,进程活着、端口照常握手 ⇒ KeepAlive 救不了、板整页白「连续 N 次取不到」。
#   修法两处缺一不可:线程化(别的连接不排队)+ handler 超时(半开连接自己被踢)。
_ANSWER_ERRORS = set()
_ACK_LOCK = threading.Lock()   # 线程化之后 /_ack 的读改写不再天然串行,这把锁接替「伺服是单线程」那条前提

ROOT = BP.web_root()
PORT = BP.port()
# 点号保留给机器编号，草稿里的手写题号不能用。
ANNO_ID = re.compile(r"anno-[0-9a-f]{8}\.[0-9]+\.[0-9]+")

# 只读接口 GET /_harness_helpers.json(兼容旧前端,固定 AI Harness) 与 GET /_board_helpers.json(全已登记工作线通用接口)。
# 拒绝任何查询参数; 仅限本机回环 Host 与同源读取(无 CORS, Cross-Origin-Resource-Policy: same-origin, no-store)。
# /_board_helpers.json 由服务端按同源合法板 Referer + line-registry 权威映射确定本板归属工作线, 拒绝客户端传线名/路径与未知/无映射板。
# 复用同目录 agent-run.sh ps --json --line <归属线>, 按线隔离单飞锁 + 短缓存防并发风暴, 异常或超时返回 503 绝不伪装空闲或泄别线。
# 否过什么、为什么(12-14):
#   1. 否过允许 ?line= / ?board= 选线 —— 拒绝一切 query 参数, 由服务端按同源 Referer 固定映射, 避免跨线串读与伪造归属;
#   2. 否过按页面显示名/标题猜线 —— 只认 line-registry + launch-titles/精确板文件名/launch-sessions/writes.jsonl 权威映射;
#   3. 否过原文黑名单脱敏 —— brief / last_activity 可能含路径、ID、命令与凭据, 改用字段与词表白名单;
#   4. 否过异常回退 {tasks:[]} 或陈旧缓存 —— 超时/非零退出/坏 JSON 一律 503, 且只清该线缓存不波及别线;
#   5. 否过另写目录扫描器 —— 直接复用 agent-run.sh ps --json --line, 与现役状态口径保持一致。
_HARNESS_HELPERS_LINE = "AI Harness"
_HARNESS_HELPERS_TTL = 18.0           # 依据: 高于前端失焦/退避 15 秒轮询周期, 避免失焦板与退避后每次请求必跨硬过期陷入永久假 stale 循环
_HARNESS_HELPERS_SOFT_TTL = 6.0       # 依据: 6 秒触发非阻塞后台预刷新, 前台 5 秒轮询与失焦 15 秒轮询均在新鲜窗内平滑换代、零阻塞
_HARNESS_HELPERS_SWR_WAIT = 0.08      # 依据: 偶发跨过 TTL 且上次健康时最多等 80ms 拿新快照, 超时或失败立刻降级 stale 不卡顿
_HARNESS_HELPERS_STALE_TTL = 45.0     # 依据: 高负载抖动期允许最多 45 秒短暂旧缓存(SWR非阻塞+后台刷新), 超时停用旧缓存转 503 绝不永久挂起
_HARNESS_HELPERS_TIMEOUT = 15.0       # 依据: 高负载下子进程回退兜底超时 15 秒
_HARNESS_HELPERS_HTTP_WAIT = 0.65     # 依据: 同线已有刷新在飞且无可用缓存时合并等待上限 650ms, 正常 20-300ms 采集全部 200, 慢采集立刻释放连接防占满 6 连接
_HARNESS_HELPERS_EXPIRED_WAIT = 0.35  # 依据: 陈旧缓存过期后触发后台刷新时 HTTP 最多等 350ms, 慢采集立刻回 503 释放连接
_HARNESS_HELPERS_COLD_WAIT = 1.5      # 依据: 首次冷启动无历史缓存时单次 HTTP 最多等 1.5s, 后台继续刷完写缓存, 绝不挂死 15s
_HARNESS_HELPERS_DONE_TTL = 180       # 依据: 已完成与失败任务在接口中保留 180 秒, 旧缓存输出时亦实时剔除超时项
_HARNESS_HELPERS_RETRY_BASE = 1.0     # 依据: 后台限时重试初始退避 1 秒
_HARNESS_HELPERS_RETRY_MAX = 8.0      # 依据: 后台限时重试最大退避 8 秒
_HARNESS_HELPERS_MAX_RETRIES = 3      # 依据: 保留旧常量名供兼容; 实际按退避上限持续单飞重试, 不在陈旧期内停止重试
_HARNESS_HELPERS_COLD_RETRIES = 1     # 依据: 冷启动遇瞬时非超时错误有限重试 1 次
_HARNESS_HELPERS_COLD_RETRY_DELAY = 0.15
_BOARD_HELPERS_REGISTRY_TTL = 60.0    # 依据: line-registry 列表变化低频, 60 秒新鲜缓存
_BOARD_HELPERS_REGISTRY_SOFT_TTL = 30.0    # 依据: registry 新鲜期过半提前单飞异步刷新, 避免高负载时等到过期才阻塞
_BOARD_HELPERS_REGISTRY_STALE_TTL = 600.0  # 依据: registry 偶发慢/超时时允许 10 分钟内非阻塞复用旧映射并后台刷新
_BOARD_HELPERS_REGISTRY_TIMEOUT = 15.0  # 依据: 高负载下 node line-registry.js list --json 兜底超时 15 秒
_BOARD_HELPERS_REGISTRY_HTTP_WAIT = 0.5 # 依据: registry 无缓存且已有刷新在飞时的合并等待上限, 防占满同源连接
_HELPERS_FAST_SCAN_TTL = 2.0          # 依据: 多板并发切换/轮询时 2 秒共享快速采集去重, 避免多板重复读盘
_HELPERS_FAST_SCAN_STALE_TTL = 10.0   # 依据: 快扫正在后台慢扫时允许并发线程复用近 10 秒快照, 避免多线在全局锁排队
_HELPERS_FAST_SCAN_WAIT_MAX = 6.0     # 依据: 仅后台刷新线程调用快扫合并等待, 6 秒上限避免 2-4 秒盘抖动把多线同时打成 fast_scan_wait_timeout
_HELPERS_FAST_SCAN_LOOKBACK_DAYS = 3  # 依据: 仅检视近 3 天或非标准前缀近 1 小时活跃目录, 绝不遍翻 5500+ 历史任务
_HELPERS_FAST_SCAN_COLD_MAX = 4096    # 依据: 近期日期前缀中已完结超 15 分钟冷目录的 mtime 记忆表上限, 防止反复 stat summary.json 与 rounds/
_LATENCY_LOG_SLOW_MS = 300.0          # 依据: 仅记录超过 300ms 的慢请求/慢采集及降级恢复事件, 正常 20ms 请求不刷屏
_LATENCY_LOG_MAX_BYTES = 2 * 1024 * 1024
_LATENCY_LOG_LOCK = threading.Lock()
_HELPERS_STALE_LOG_LAST = {}
_HELPERS_DATE_DIR_RE = re.compile(r"^\d{8}-")
_BOARD_MAP_FILE_CACHE = {}
_BOARD_MAP_FILE_LOCK = threading.Lock()
_HARNESS_HELPERS_LOCK = threading.Lock()
_HARNESS_HELPERS_CACHE = {
    "ts": None, "updated_epoch": None, "tasks": None, "finished_epochs": None,
    "body": None, "body_with_line": None, "board_name": None, "line": None,
    "refreshing": False, "retry_count": 0, "next_retry_ts": 0.0,
    "last_error": None, "ever_succeeded": False,
}
_HELPERS_CACHE_GUARD = threading.Lock()
_HELPERS_LINE_LOCKS = {_HARNESS_HELPERS_LINE: _HARNESS_HELPERS_LOCK}
_HELPERS_LINE_CONDS = {_HARNESS_HELPERS_LINE: threading.Condition(_HARNESS_HELPERS_LOCK)}
_HELPERS_LINE_CACHE = {_HARNESS_HELPERS_LINE: _HARNESS_HELPERS_CACHE}
_HELPERS_FAST_SCAN_LOCK = threading.Lock()
_HELPERS_FAST_SCAN_COND = threading.Condition(_HELPERS_FAST_SCAN_LOCK)
_HELPERS_FAST_SCAN_CACHE = {"ts": None, "rows": None, "refreshing": False, "last_error": None}
_HELPERS_FAST_SCAN_COLD_CACHE = {}
_BOARD_REGISTRY_LOCK = threading.Lock()
_BOARD_REGISTRY_COND = threading.Condition(_BOARD_REGISTRY_LOCK)
_BOARD_REGISTRY_CACHE = {
    "ts": None, "data": None, "refreshing": False,
    "retry_count": 0, "next_retry_ts": 0.0, "last_error": None,
}
_DEFAULT_HARNESS_PS_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-run.sh")
_HARNESS_PS_SCRIPT = _DEFAULT_HARNESS_PS_SCRIPT
_BOARD_LINE_REGISTRY_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "line-registry.js")
_HELPERS_RUNS_ROOT = os.path.expanduser("~/.status-board/codex-runs")
_HELPERS_SLOTS_DIR = os.path.expanduser("~/.status-board/codex-run.slots")
_HELPERS_LEGACY_LOCK = os.path.expanduser("~/.status-board/codex-run.lock")
_HELPERS_WAIT_DIR = os.path.expanduser("~/.status-board/codex-wait")
_HELPERS_WAIT_META_DIR = os.path.expanduser("~/.status-board/codex-wait-meta")
_HARNESS_ENGINE_MAP = {"gemini-app": "Gemini App", "agy": "agy"}
_HARNESS_SAFE_WORDS = {
    "gemini": "Gemini", "app": "App", "agy": "agy", "codex": "Codex",
    "claude": "Claude", "neon": "Neon", "carbon": "Carbon", "harness": "Harness",
    "api": "API", "json": "JSON", "http": "HTTP", "https": "HTTPS",
    "ui": "UI", "ci": "CI", "pr": "PR", "git": "Git", "mcp": "MCP",
    "cli": "CLI", "host": "Host", "cors": "CORS", "kit": "kit",
    "html": "HTML", "css": "CSS", "sql": "SQL", "ssh": "SSH",
    "dns": "DNS", "tls": "TLS", "ssl": "SSL", "rag": "RAG", "ocr": "OCR",
    "tts": "TTS", "asr": "ASR", "diff": "diff", "patch": "patch",
}
_HARNESS_FAILED_ACTIVITY = {
    "timeout": "已超时",
    "app-stopped": "已中断",
    "lost": "已失联",
    "network": "网络异常",
    "blocked": "已停下",
    "empty": "无输出",
    "partial": "未完成",
}
_HARNESS_STATE_ORDER = {"running": 0, "queued": 1, "failed": 2, "done": 3}
_HARNESS_HELPERS_HEADERS = (
    ("Cross-Origin-Resource-Policy", "same-origin"),
    ("X-Content-Type-Options", "nosniff"),
    ("Vary", "Origin, Sec-Fetch-Site"),
)
_BOARD_HELPERS_HEADERS = (
    ("Cross-Origin-Resource-Policy", "same-origin"),
    ("X-Content-Type-Options", "nosniff"),
    ("Vary", "Origin, Referer, Sec-Fetch-Site"),
)


def _harness_norm_line(value):
    s = re.split(r"[（(]", str(value or ""), maxsplit=1)[0].strip()
    return re.sub(r"\s*v[0-9]+(?:\.[0-9]+)*$", "", s, flags=re.I).rstrip()


_HARNESS_WORK_NAME_KEYS = (
    "work_name", "task_label", "work_label", "subtask_name",
    "subtask_label", "display_name", "short_name", "task_name", "label",
)
_HARNESS_DISPATCH_CLAUSE_RE = re.compile(
    r"^(?:你?只许碰|你?只许改|你?只碰|你?只改|仅许碰|仅许改|仅碰|仅改|仅授权|授权只读|你?独占|"
    r"禁改|禁止|禁普通|勿|不许|绝不|严禁|不可|无需|不要|不能|不得|不改变|不跳过|不直接|不重复|"
    r"正本误报已修|立刻续|续本目录|续做|续跑|续接|"
    r"先核|先读|按本目录|前件已退|及相同验收|独立新任务|忽略此前|开始实施前|分批写|"
    r"第一批|第二批|验收|核日志|先交事实|核正本|若|如|如果|真实测试只在|问题以实测为准|"
    r"有问题必须查实|成功后|缺失则|其他人负责|由别件负责|由另件负责|"
    r"本机与|按实际结果|锁内耐心等|最后五段|五段交回|保留真实用户|写前重核|归属冲突|排除)"
)
_HARNESS_META_FILLER_RE = re.compile(
    r"^(?:紧急|加急|重要|同件|同件新证据|新证据|同件.*实证核验|实证核验|查真实原因|找同类|"
    r"目标|注意|说明|补充|背景|现状|样本|证据|附注)$"
)
_HARNESS_SUBORDINATE_START_RE = re.compile(
    r"^(?:是|还是|是否|能否|且|或|但|但是|否则|并|而|以及|其中)"
)
_HARNESS_GOAL_VERB_RE = re.compile(
    r"(?:修复|解决|支持|实现|区分|补齐|防止|避免|排查|优化|同步|恢复|统一|改造|新增|重构|处理)"
)
_HARNESS_META_MAX_BYTES = 65536       # 依据: 单次运行 meta.json / summary.json 仅数 KB, 64 KiB 上限防异常大文件
_HARNESS_PRIOR_ROUND_CAP = 20         # 依据: 正常转派为 2-5 轮, 20 轮上限防伪造超大轮次号循环读盘


def _harness_scrub_display_name(text, max_len=28, strip_quotes=False):
    """对单句任务名或本板行短事名执行路径/凭据/ID/姓名白名单清洗; 不足 2 个汉字返回空串。"""
    scrub = str(text or "").strip()
    if not scrub:
        return ""
    if strip_quotes:
        scrub = re.sub(r"“[^”]*”|「[^」]*」|『[^』]*』|\"[^\"]*\"|'[^']*'", " ", scrub)
    scrub = re.sub(r"(?:https?|file)://\S+", " ", scrub, flags=re.I)
    scrub = re.sub(r"\S+@\S+", " ", scrub)
    scrub = re.sub(r"(?:~|\.\.?)/[^\s，,。；;：:（）()\[\]'\"`]+", " ", scrub)
    scrub = re.sub(r"(?<![A-Za-z0-9_])/(?:[^\s/，,。；;：:（）()\[\]'\"`]+/)+[^\s，,。；;：:（）()\[\]'\"`]*", " ", scrub)
    scrub = re.sub(r"\b[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+\b", " ", scrub)
    scrub = re.sub(r"[A-Za-z]:\\[^\s，,。；;：:（）()\[\]'\"`]+", " ", scrub)
    scrub = re.sub(r"\b[A-Za-z0-9._-]+\.(?:py|sh|js|ts|tsx|json|jsonl|md|html|css|yml|yaml|env|log|patch|diff|txt|db|sqlite|pem|key)\b", " ", scrub, flags=re.I)
    scrub = re.sub(r"\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs]|AKIA|AIza)[A-Za-z0-9_-]{6,}\b", " ", scrub)
    scrub = re.sub(r"(?i)\b(?:bearer|token|secret|password|passwd|apikey|api_key|cookie|auth|authorization|credential|prompt)\b\s*[:=：]?\s*\S*", " ", scrub)
    scrub = re.sub(r"(?:密码|密钥|凭据|口令|私钥|提示词|姓名|实名|联系人|用户名)\s*[:=：是]?\s*\S*", " ", scrub)
    scrub = re.sub(r"[\u4e00-\u9fff]{2,3}\s*(?:\d{1,2}[-/月]\d{1,2}日?\s*)?\d{1,2}:\d{2}\s*(?:亲口|打回|明确授权|要求|反馈|提出|批示|拍板|说)?", " ", scrub)
    scrub = re.sub(r"[\u4e00-\u9fff]{2,3}\s*\d{1,2}[-/月]\d{1,2}日?\s*(?:亲口|打回|明确授权|要求|反馈|提出|批示|拍板|说)", " ", scrub)
    scrub = re.sub(r"\b[A-Z][A-Z0-9_]{3,}=\S*", " ", scrub)
    scrub = re.sub(r"\b[A-Z][A-Z0-9_]{4,}\b", " ", scrub)
    scrub = re.sub(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", " ", scrub)
    scrub = re.sub(r"\b\d{8}-\d{6}(?:-[A-Za-z0-9_-]+)?\b", " ", scrub)
    scrub = re.sub(r"\b[rR]\d{4}-[0-9a-fA-F]{4,}\b", " ", scrub)
    scrub = re.sub(r"\b\d{1,2}:\d{2}(?::\d{2})?\b", " ", scrub)
    scrub = re.sub(r"#[A-Za-z0-9_-]+", " ", scrub)
    scrub = re.sub(r"(?i)\b(?:ask|card|row|task|conv|sess|session|run|pid|id)[-_:=]?[A-Za-z0-9]{4,}\b", " ", scrub)
    scrub = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", " ", scrub)
    scrub = re.sub(r"\b[0-9a-fA-F]{6,}\b", " ", scrub)
    scrub = re.sub(r"\b[A-Za-z0-9_-]{16,}\b", " ", scrub)
    tokens = []
    cjk_count = 0
    for m in re.finditer(r"[\u4e00-\u9fff]+|[A-Za-z]+", scrub):
        tok = m.group(0)
        if "\u4e00" <= tok[0] <= "\u9fff":
            tokens.append(tok)
            cjk_count += len(tok)
        else:
            safe = _HARNESS_SAFE_WORDS.get(tok.lower())
            if safe:
                tokens.append(safe)
    if cjk_count < 2:
        return ""
    out = ""
    truncated = False
    for tok in tokens:
        sep = " " if (out and (out[-1].isascii() or tok[0].isascii())) else ""
        cand = out + sep + tok
        if len(cand) <= max_len:
            out = cand
        else:
            if not out:
                out = tok[:max_len - 1]
            elif tok[0] >= "\u4e00":
                rem = (max_len - 1) - len(out) - len(sep)
                if rem >= 2:
                    out = out + sep + tok[:rem]
            truncated = True
            break
    out = out.strip()
    if not out:
        return ""
    return (out + "…") if truncated else out


def _harness_is_dispatch_clause(clause):
    head = str(clause or "").strip()
    head = re.sub(r"^(?:\[[^\]]{1,24}\]\s*)+", "", head)
    head = re.sub(r"^(?:\d{1,2}:\d{2}(?::\d{2})?\s*)+", "", head)
    head = re.sub(r"^(?:#[A-Za-z0-9_-]+\s*)+", "", head)
    head = re.sub(r"^(?:任务|Task)\s*[:：]\s*", "", head, flags=re.I)
    head = head.strip()
    if not head:
        return True
    if _HARNESS_DISPATCH_CLAUSE_RE.match(head):
        return True
    if re.match(r"^续\s*(?:#[A-Za-z0-9_-]+|[0-9a-f]{6,})", head, flags=re.I):
        return True
    if re.search(r"(?:由别件负责|由另件负责|其他人负责)$", head):
        return True
    return False


def _harness_safe_intent(brief, max_len=24):
    """仅从 ps 自带 brief 文本提取安全分工短意图(绝不读原任务书文件), 提取不到返回空串。"""
    raw = str(brief or "").strip()
    if not raw:
        return ""
    text = "。".join(ln.strip() for ln in raw.splitlines()[:4] if ln.strip())[:700]
    sentences = [s.strip() for s in re.split(r"[。！？；]", text) if s.strip()][:10]
    best = None
    for s_idx, sent in enumerate(sentences):
        sent = re.sub(r"^\s*#+\s*", "", sent)
        sent = re.sub(r"^(?:\[[^\]]{1,24}\]\s*)+", "", sent)
        sent = re.sub(r"^(?:任务|Task)\s*[:：]\s*", "", sent, flags=re.I)
        clauses = [c.strip() for c in re.split(r"[，,]", sent) if c.strip()]
        for c_idx, clause in enumerate(clauses):
            if _harness_is_dispatch_clause(clause):
                continue
            cand_raw = re.sub(r"^(?:[0-9a-f]{4}\s+|#[A-Za-z0-9_-]+\s+)+", "", clause).strip()
            cand_raw = re.sub(r"^(?:可在本范围内对明确|可在本范围内对|可在本范围内|用户要|你负责|目标(?:是)?)", "", cand_raw).strip()
            if not cand_raw or _harness_is_dispatch_clause(cand_raw) or _HARNESS_SUBORDINATE_START_RE.match(cand_raw):
                continue
            sub_raw = cand_raw.split("、")[0].strip() if len(cand_raw) > max_len else cand_raw
            cleaned = _harness_scrub_display_name(sub_raw, max_len=max_len, strip_quotes=True)
            if not cleaned or _HARNESS_META_FILLER_RE.match(cleaned) or _HARNESS_SUBORDINATE_START_RE.match(cleaned):
                continue
            if c_idx + 1 < len(clauses) and len(cleaned) <= 12:
                nxt = clauses[c_idx + 1]
                if (not _harness_is_dispatch_clause(nxt)
                        and not _HARNESS_SUBORDINATE_START_RE.match(nxt)
                        and not re.search(r"[\d:/\\.]|ask-|r\d{4}-|#", nxt)):
                    nxt_clean = _harness_scrub_display_name(nxt, max_len=10, strip_quotes=True)
                    if (nxt_clean and not _HARNESS_META_FILLER_RE.match(nxt_clean)
                            and len(cleaned) + 1 + len(nxt_clean) <= max_len):
                        cleaned = f"{cleaned}·{nxt_clean}"
            if len(re.findall(r"[\u4e00-\u9fff]", cleaned)) < 4:
                continue
            score = 100 - s_idx * 4 - c_idx * 2
            if _HARNESS_GOAL_VERB_RE.search(cleaned):
                score += 40
            if re.search(r"\b\d{1,2}:\d{2}\b|\bask-|\br\d{4}-|\.html\b|\.jsonl?\b|[“「]", clause):
                score -= 50
            if re.search(r"(?:~|\.\.?)/|/[A-Za-z]|\.(?:py|js|sh|md)\b", clause):
                score -= 25
            if best is None or score > best[0]:
                best = (score, cleaned)
    return best[1] if best else ""


def _harness_safe_name(brief, engine_label):
    fallback = f"{engine_label} 任务"
    raw = str(brief or "").strip()
    if not raw:
        return fallback
    first = raw.splitlines()[0].strip()
    first = re.sub(r"^\s*#+\s*", "", first)
    first = re.sub(r"^(?:\[[^\]]{1,24}\]\s*)+", "", first)
    first = re.sub(r"^(?:任务|Task)\s*[:：]\s*", "", first, flags=re.I)
    sentence = re.split(r"[。！？；\n]", first, maxsplit=1)[0].strip()
    if sentence:
        for clause in re.split(r"[，,]", sentence):
            clause = clause.strip()
            if not clause or _harness_is_dispatch_clause(clause):
                continue
            cleaned = _harness_scrub_display_name(clause, strip_quotes=True)
            if cleaned and not _HARNESS_META_FILLER_RE.match(cleaned):
                return cleaned
    intent = _harness_safe_intent(raw)
    if intent:
        return intent
    return fallback


def _harness_safe_activity(row, engine_label, state, now):
    if state == "done":
        return "已完成"
    if state == "failed":
        outcome = str(row.get("outcome") or "").strip().lower()
        return _HARNESS_FAILED_ACTIVITY.get(outcome, "已失败")
    if state == "queued":
        qtext = str(row.get("queue_status") or row.get("last_activity") or "")
        pos = row.get("queue_position")
        pos_int = pos if isinstance(pos, int) and not isinstance(pos, bool) and pos > 0 else 0
        pos_suffix = f"·第{pos_int}" if pos_int else ""
        if "等送活锁" in qtext:
            return f"排队中·等送活锁{pos_suffix}"
        if "等用户空闲" in qtext:
            return f"排队中·等用户空闲{pos_suffix}"
        if "等并发位" in qtext:
            return f"排队中·等并发位{pos_suffix}"
        return f"排队中{pos_suffix}"
    try:
        last_ev = float(row.get("last_event_epoch") or 0)
    except (ValueError, TypeError):
        last_ev = 0.0
    if engine_label == "Gemini App":
        act = str(row.get("last_activity") or "")
        app_state = str(row.get("app_state") or "").strip().lower()
        if "工作目录文件有变化" in act:
            return "执行中·文件有更新"
        if "还在生成" in act or app_state == "generating":
            return "执行中·生成中"
        if app_state in ("stalled", "stuck"):
            return "疑似停滞"
        if app_state in ("waiting", "queued"):
            return "等待响应"
        if last_ev > 0 and 0 <= now - last_ev <= 120:
            return "执行中·刚有动静"
        return "执行中"
    if last_ev > 0:
        idle = now - last_ev
        if 0 <= idle <= 120:
            return "执行中·持续输出"
        if idle > 300:
            return "执行中·静默中"
        if idle > 120:
            return "执行中·思考中"
    return "执行中"


def _harness_origin_key(raw_dir):
    """把真实运行目录归并到父件目录(如 .../run-id/rounds/2 -> .../run-id); 无目录返回 None, 不按标题猜。"""
    s = str(raw_dir or "").strip()
    if not s:
        return None
    norm = os.path.normpath(s)
    parent = os.path.dirname(norm)
    base = os.path.basename(norm)
    if os.path.basename(parent) == "rounds" and base.isdigit():
        return os.path.dirname(parent)
    return norm


def _harness_read_json_nofollow(path, max_bytes=_HARNESS_META_MAX_BYTES):
    """只读打开单个普通 JSON 元数据文件(拒软链、拒非常规文件、限大小), 不读任务正文/日志/转录。"""
    import json, stat
    if not path or "\x00" in path:
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > max_bytes:
            return None
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, min(8192, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                return None
            chunks.append(chunk)
        data = json.loads(b"".join(chunks).decode("utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    finally:
        os.close(fd)


def _harness_verified_run_dir(raw_dir):
    """核验 ps 返回的运行目录为真实绝对目录且无路径穿越/软链, 返回 (origin_dir, round_dir, path_round) 或 None。"""
    s = str(raw_dir or "").strip()
    if not s or "\x00" in s or not os.path.isabs(s):
        return None
    raw_parts = [p for p in s.split("/") if p]
    if ".." in raw_parts or "." in raw_parts:
        return None
    norm = os.path.normpath(s)
    if norm != "/" and os.path.islink(norm):
        return None
    if not os.path.isdir(norm):
        return None
    parent = os.path.dirname(norm)
    base = os.path.basename(norm)
    if os.path.basename(parent) == "rounds" and base.isdigit():
        path_round = int(base)
        if path_round < 2:
            return None
        origin = os.path.dirname(parent)
        if not origin or os.path.islink(parent) or os.path.islink(origin) or not os.path.isdir(origin):
            return None
        real_origin = os.path.realpath(origin)
        real_rounds = os.path.realpath(parent)
        real_round = os.path.realpath(norm)
        if real_rounds != os.path.join(real_origin, "rounds") or real_round != os.path.join(real_rounds, base):
            return None
        return origin, norm, path_round
    return norm, norm, 1


def _harness_recover_prior_rounds(raw_dir, latest_round, existing_rounds, target_norm):
    """仅基于当前 ps 已证实的同线同一父件 rounds/<R> 目录, 按需只读缺失旧轮的 meta.json/summary.json。"""
    if latest_round <= 1:
        return []
    verified = _harness_verified_run_dir(raw_dir)
    if verified is None:
        return []
    origin, _, path_round = verified
    if path_round < 2:
        return []
    max_round = min(latest_round, path_round, _HARNESS_PRIOR_ROUND_CAP)
    real_origin = os.path.realpath(origin)
    rounds_dir = os.path.join(origin, "rounds")
    real_rounds = os.path.realpath(rounds_dir)
    recovered = []
    for rnum in range(1, max_round):
        if rnum in existing_rounds:
            continue
        cand_dir = origin if rnum == 1 else os.path.join(rounds_dir, str(rnum))
        expected_real = real_origin if rnum == 1 else os.path.join(real_rounds, str(rnum))
        if os.path.islink(cand_dir) or not os.path.isdir(cand_dir) or os.path.realpath(cand_dir) != expected_real:
            continue
        meta = _harness_read_json_nofollow(os.path.join(cand_dir, "meta.json"))
        if meta is None:
            continue
        if _harness_norm_line(meta.get("line")) != target_norm:
            continue
        raw_mr = meta.get("round")
        if raw_mr is not None:
            if isinstance(raw_mr, bool):
                continue
            try:
                if int(raw_mr) != rnum:
                    continue
            except (ValueError, TypeError):
                continue
        summary = _harness_read_json_nofollow(os.path.join(cand_dir, "summary.json")) or {}
        engine_raw = str(meta.get("engine") or summary.get("engine") or "").strip().lower()
        engine_label = _HARNESS_ENGINE_MAP.get(engine_raw)
        if not engine_label:
            continue
        outcome = str(meta.get("outcome") or summary.get("outcome") or "").strip().lower()
        status_raw = str(meta.get("status") or "").strip().lower()
        if not outcome and not status_raw:
            continue
        if outcome == "ok" or (not outcome and status_raw == "ok"):
            state = "done"
            activity = "已完成"
        else:
            state = "failed"
            activity = _HARNESS_FAILED_ACTIVITY.get(outcome or status_raw, "已失败")
        try:
            started = float(meta.get("started_epoch") or 0)
        except (ValueError, TypeError):
            started = 0.0
        raw_fin = meta.get("finished_epoch")
        if raw_fin is None:
            raw_fin = summary.get("finished_epoch")
        try:
            finished = float(raw_fin) if raw_fin is not None else 0.0
        except (ValueError, TypeError):
            finished = 0.0
        raw_sec = meta.get("seconds")
        if raw_sec is None:
            raw_sec = summary.get("seconds")
        try:
            seconds = float(raw_sec) if raw_sec is not None else 0.0
        except (ValueError, TypeError):
            seconds = 0.0
        if finished > 0 and started > 0 and finished >= started:
            elapsed = max(0, int(finished - started))
        elif seconds > 0:
            elapsed = max(0, int(seconds))
        else:
            elapsed = 0
        recovered.append((rnum, started, {
            "engine": engine_label,
            "state": state,
            "round": rnum,
            "elapsed": elapsed,
            "activity": activity,
        }))
    return recovered


def _harness_clean_work_label(value, max_len=28):
    """校验并清洗结构化分工短名; 含指令前缀或清洗后为空/纯填充词则返回空串。"""
    if not isinstance(value, str):
        return ""
    raw = value.strip()
    if not raw or _harness_is_dispatch_clause(raw):
        return ""
    cleaned = _harness_scrub_display_name(raw, max_len=max_len, strip_quotes=True)
    if not cleaned or _HARNESS_META_FILLER_RE.match(cleaned):
        return ""
    return cleaned


def _harness_structured_work_name(row, raw_dir, target_norm=None):
    """优先读取 ps 行或同线只读 meta 中的结构化安全分工短名, 拒软链与跨线。"""
    if isinstance(row, dict):
        for key in _HARNESS_WORK_NAME_KEYS:
            cleaned = _harness_clean_work_label(row.get(key))
            if cleaned:
                return cleaned
    verified = _harness_verified_run_dir(raw_dir)
    if verified is None:
        return ""
    origin, round_dir, _ = verified
    cand_dirs = [round_dir] if origin == round_dir else [round_dir, origin]
    for cdir in cand_dirs:
        for fn in ("meta.json", "meta.pending.json"):
            meta = _harness_read_json_nofollow(os.path.join(cdir, fn))
            if not meta:
                continue
            if target_norm and meta.get("line") and _harness_norm_line(meta.get("line")) != target_norm:
                continue
            for key in _HARNESS_WORK_NAME_KEYS:
                cleaned = _harness_clean_work_label(meta.get(key))
                if cleaned:
                    return cleaned
    return ""


def _harness_origin_sort_key(origin, earliest_started):
    """仅作内部稳定排序键(绝不暴露给前端): 保证刷新和跨轮转派后并行编号稳定。"""
    base = os.path.basename(str(origin or ""))
    m = re.match(r"^(\d{8}-\d{6})", base)
    ts_prefix = m.group(1) if m else ""
    return (0 if ts_prefix else 1, ts_prefix, float(earliest_started or 0.0), str(origin or ""))


def _harness_append_parallel_suffix(base_name, suffix, max_len=28):
    base = str(base_name or "").strip()
    if not base:
        return suffix.lstrip("·")
    if len(base) + len(suffix) <= max_len:
        return base + suffix
    keep = max(2, max_len - len(suffix) - 1)
    trimmed = base.rstrip("…")[:keep].rstrip()
    return f"{trimmed}…{suffix}"


def _harness_board_row_info(raw_dir, board_name, board_cache, target_norm=None, root=None):
    """严格限定本板同源: 按运行元数据里的 board_row 读取本板对应 (row_ack, 短事名), 绝不跨板/跨线或读软链。"""
    if not board_name:
        return "", ""
    verified = _harness_verified_run_dir(raw_dir)
    if verified is None:
        return "", ""
    origin, round_dir, _ = verified
    cand_dirs = [round_dir] if origin == round_dir else [round_dir, origin]
    row_ack = ""
    for cdir in cand_dirs:
        for fn in ("meta.json", "meta.pending.json"):
            meta = _harness_read_json_nofollow(os.path.join(cdir, fn))
            if not meta:
                continue
            if target_norm and meta.get("line") and _harness_norm_line(meta.get("line")) != target_norm:
                continue
            br = meta.get("board_row")
            if not isinstance(br, dict):
                continue
            row_board = os.path.basename(str(br.get("board") or "").strip())
            ack = str(br.get("row") or "").strip()
            if row_board == board_name and re.fullmatch(r"[A-Za-z0-9._-]{2,80}", ack):
                row_ack = ack
                break
        if row_ack:
            break
    if not row_ack:
        return "", ""
    if board_name not in board_cache:
        src = None
        base_root = root or ROOT
        cand = os.path.join(base_root, board_name)
        try:
            if (not os.path.islink(cand)
                    and os.path.dirname(os.path.realpath(cand)) == os.path.realpath(base_root)
                    and os.path.isfile(cand)):
                src = BP.read_board_snapshot(cand)
        except OSError:
            src = None
        board_cache[board_name] = src
    src = board_cache.get(board_name)
    if not src:
        return row_ack, ""
    try:
        import board
        a, b, z = board._row_span(src, row_ack)
        f = board._row_facts(src[a:b], src[b:z])
        t = board._html_unescape_attr(f.get("name") or "").strip()
        if not t:
            t = board._accept_row_name(board._html_unescape_attr(f.get("title") or ""))
            m = board._ROW_TITLE_SRC.match(t)
            t = (t[m.end():].strip() if m and t[m.end():].strip() else t)
    except (OSError, ValueError, KeyError, AttributeError, ImportError):
        return row_ack, ""
    return row_ack, _harness_scrub_display_name(t)


def _harness_board_row_name(raw_dir, board_name, board_cache, target_norm=None, root=None):
    return _harness_board_row_info(raw_dir, board_name, board_cache, target_norm=target_norm, root=root)[1]


def _harness_sanitize_rows(rows, now, line=_HARNESS_HELPERS_LINE, board_name=None, _meta_out=None):
    if not isinstance(rows, list):
        raise ValueError("ps output must be a list")
    target_norm = _harness_norm_line(line)
    if not target_norm:
        raise ValueError("invalid target line")
    grouped = {}
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        if _harness_norm_line(row.get("line")) != target_norm:
            continue
        engine_label = _HARNESS_ENGINE_MAP.get(str(row.get("engine") or "").strip().lower())
        if not engine_label:
            continue
        raw_state = str(row.get("state") or "").strip().lower()
        if raw_state == "queued":
            state = "queued"
        elif raw_state == "running":
            state = "running"
        elif raw_state == "failed":
            state = "failed"
        elif raw_state == "done":
            outcome = str(row.get("outcome") or "").strip().lower()
            state = "done" if outcome == "ok" else "failed"
        else:
            continue
        raw_round = row.get("round", 1)
        if isinstance(raw_round, bool):
            round_num = 1
        else:
            try:
                round_num = int(raw_round)
            except (ValueError, TypeError):
                round_num = 1
        if round_num < 1:
            round_num = 1
        try:
            started = float(row.get("started_epoch") or 0)
        except (ValueError, TypeError):
            started = 0.0
        expired_done = False
        finished_val = None
        if state in ("done", "failed"):
            try:
                finished = float(row.get("finished_epoch"))
            except (ValueError, TypeError):
                continue
            finished_val = finished
            age = now - finished
            if not (0 <= age <= _HARNESS_HELPERS_DONE_TTL):
                expired_done = True
            elapsed = max(0, int(finished - started)) if started > 0 else 0
        else:
            elapsed = max(0, int(now - started)) if started > 0 else 0
        raw_dir = row.get("dir")
        item = {
            "engine": engine_label,
            "state": state,
            "round": round_num,
            "name": _harness_safe_name(row.get("brief"), engine_label),
            "elapsed": elapsed,
            "activity": _harness_safe_activity(row, engine_label, state, now),
        }
        origin = _harness_origin_key(raw_dir) or f"__nodir_{idx}"
        grouped.setdefault(origin, []).append((round_num, started, expired_done, item, raw_dir, row, finished_val))

    board_cache = {}
    records = []
    row_ack_counts = {}
    for origin, members in grouped.items():
        members.sort(key=lambda entry: (entry[0], entry[1]))
        latest_round, _, latest_expired, latest_item, latest_dir, _, latest_finished = members[-1]
        if latest_expired:
            continue
        structured_name = ""
        for m in reversed(members):
            structured_name = _harness_structured_work_name(m[5], m[4], target_norm=target_norm)
            if structured_name:
                break
        row_ack, row_name = ("", "")
        if board_name:
            row_ack, row_name = _harness_board_row_info(latest_dir, board_name, board_cache, target_norm=target_norm)
            if row_ack:
                row_ack_counts[row_ack] = row_ack_counts.get(row_ack, 0) + 1
        brief_intent = ""
        for m in reversed(members):
            brief_intent = _harness_safe_intent(m[5].get("brief"))
            if brief_intent:
                break
        prior_entries = [
            (m[0], m[1], {
                "engine": m[3]["engine"],
                "state": m[3]["state"],
                "round": m[3]["round"],
                "elapsed": m[3]["elapsed"],
                "activity": m[3]["activity"],
            })
            for m in members[:-1]
        ]
        existing_rounds = {entry[0] for entry in prior_entries}
        if latest_round > 1:
            recovered = _harness_recover_prior_rounds(latest_dir, latest_round, existing_rounds, target_norm)
            if recovered:
                prior_entries.extend(recovered)
        if prior_entries:
            prior_entries.sort(key=lambda entry: (entry[0], entry[1]))
            latest_item = dict(latest_item, history=[entry[2] for entry in prior_entries])
        started_vals = [m[1] for m in members if m[1] > 0]
        earliest_started = min(started_vals) if started_vals else 0.0
        records.append({
            "item": latest_item,
            "finished_epoch": latest_finished,
            "structured_name": structured_name,
            "row_ack": row_ack,
            "row_name": row_name,
            "brief_intent": brief_intent,
            "stable_key": _harness_origin_sort_key(origin, earliest_started),
            "needs_same_item_parallel": False,
        })

    # 命名优先级: 1.结构化安全分工短名 -> 2.单件保留本板好读事名; 同事项多件并行用 ps 安全短意图 -> 3.无法区分则明确同事项并行并稳定编号
    for rec in records:
        item = rec["item"]
        row_ack = rec["row_ack"]
        row_name = rec["row_name"]
        if rec["structured_name"]:
            item["name"] = rec["structured_name"]
        elif row_ack and row_ack_counts.get(row_ack, 0) == 1 and row_name:
            item["name"] = row_name
        elif row_ack and row_ack_counts.get(row_ack, 0) >= 2:
            if rec["brief_intent"] and rec["brief_intent"] != row_name:
                item["name"] = rec["brief_intent"]
            else:
                item["name"] = row_name or item["name"]
                rec["needs_same_item_parallel"] = True

    # 对同事项无法区分分工的并行任务按稳定父件顺序编号
    same_item_unlabeled = {}
    for rec in records:
        if rec["needs_same_item_parallel"] and rec["row_ack"]:
            same_item_unlabeled.setdefault(rec["row_ack"], []).append(rec)
    for group in same_item_unlabeled.values():
        group.sort(key=lambda r: r["stable_key"])
        for seq, rec in enumerate(group, 1):
            rec["item"]["name"] = _harness_append_parallel_suffix(rec["item"]["name"], f"·同事项并行{seq}")

    # 兜底防重名: 任何不同父件仍出现相同显示名时, 按稳定父件顺序附加并行编号
    by_name = {}
    for rec in records:
        by_name.setdefault(rec["item"]["name"], []).append(rec)
    for dup_name, group in by_name.items():
        if len(group) < 2:
            continue
        group.sort(key=lambda r: r["stable_key"])
        acks = {r["row_ack"] for r in group}
        same_item = len(acks) == 1 and next(iter(acks)) != ""
        tag = "同事项并行" if same_item else "并行"
        for seq, rec in enumerate(group, 1):
            rec["item"]["name"] = _harness_append_parallel_suffix(dup_name, f"·{tag}{seq}")

    records.sort(key=lambda rec: (
        _HARNESS_STATE_ORDER.get(rec["item"]["state"], 9),
        -rec["item"]["elapsed"],
        rec["item"]["engine"],
        rec["item"]["name"],
        rec["item"]["round"],
    ))
    tasks = [rec["item"] for rec in records]
    if isinstance(_meta_out, dict):
        _meta_out["finished_epochs"] = [rec["finished_epoch"] for rec in records]
    return {"tasks": tasks}


class _HelpersUnavailableError(RuntimeError):
    def __init__(self, kind="unavailable", initial_load=True, last_updated_at=None, retrying=True):
        super().__init__(kind)
        self.kind = kind
        self.initial_load = bool(initial_load)
        self.last_updated_at = last_updated_at
        self.retrying = bool(retrying)


def _helpers_iso_ts(epoch):
    import datetime as _dt
    if epoch is None:
        return None
    try:
        return _dt.datetime.fromtimestamp(float(epoch)).astimezone().isoformat(timespec="seconds")
    except (OSError, OverflowError, ValueError, TypeError):
        return None


def _latency_log(kind, **fields):
    """克制记录慢请求/采集异常/降级与恢复原因, 写进隔离的 state/board-server/latency.log。"""
    import time
    try:
        d = BP.state("board-server")
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, "latency.log")
        parts = [time.strftime("%Y-%m-%d %H:%M:%S"), f"kind={kind}"]
        for k, v in fields.items():
            if v is None or v == "":
                continue
            sv = str(v).replace("\n", " ").replace("\r", " ")
            if len(sv) > 120:
                sv = sv[:117] + "..."
            parts.append(f"{k}={sv}")
        line = " ".join(parts) + "\n"
        with _LATENCY_LOG_LOCK:
            try:
                if os.path.exists(path) and os.path.getsize(path) > _LATENCY_LOG_MAX_BYTES:
                    os.replace(path, path + ".1")
            except OSError:
                pass
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(line)
    except Exception:
        pass


def _helpers_line_slot(line):
    key = _harness_norm_line(line)
    if not key:
        raise ValueError("invalid target line")
    with _HELPERS_CACHE_GUARD:
        lock = _HELPERS_LINE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _HELPERS_LINE_LOCKS[key] = lock
        cond = _HELPERS_LINE_CONDS.get(key)
        if cond is None:
            cond = threading.Condition(lock)
            _HELPERS_LINE_CONDS[key] = cond
        cache = _HELPERS_LINE_CACHE.get(key)
        if cache is None:
            cache = {
                "ts": None, "updated_epoch": None, "tasks": None, "finished_epochs": None,
                "body": None, "body_with_line": None, "board_name": None, "line": None,
                "refreshing": False, "retry_count": 0, "next_retry_ts": 0.0,
                "last_error": None, "ever_succeeded": False,
            }
            _HELPERS_LINE_CACHE[key] = cache
        return lock, cond, cache


def _helpers_fast_read_small(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read(4096).strip()
    except OSError:
        return ""


def _helpers_fast_last_activity(run_dir):
    import json
    ev_path = os.path.join(run_dir, "events.jsonl")
    try:
        stamp = os.stat(ev_path).st_mtime
        command = ""
        scanned = 0
        with open(ev_path, "rb") as fh:
            fh.seek(0, 2)
            pos = fh.tell()
            buf = b""
            while pos or buf:
                if pos:
                    size = min(pos, 65536)
                    pos -= size
                    fh.seek(pos)
                    buf = fh.read(size) + buf
                parts = buf.split(b"\n")
                buf = parts.pop(0) if pos else b""
                for raw in reversed(parts):
                    if not raw:
                        continue
                    try:
                        e = json.loads(raw)
                        item = e.get("item") or {}
                        if item.get("type") == "command_execution":
                            command = command or str(item.get("command") or "")
                            continue
                        if item.get("type") != "agent_message":
                            continue
                        sentences = [
                            x.strip()
                            for x in re.split(r"(?<=[。！？；])|(?<=[.!?])\s+|\n+", str(item.get("text") or ""))
                            if x.strip()
                        ]
                        if sentences:
                            return stamp, re.sub(r"\s+", " ", sentences[0]).strip()[:80]
                    except (ValueError, TypeError, AttributeError):
                        continue
                if scanned + 65536 > 262144:
                    break
                scanned += 65536
        return stamp, re.sub(r"\s+", " ", command).strip()[:80]
    except OSError:
        return 0, ""


def _helpers_fast_gapp_state(run_dir, engine, outcome=None):
    import glob as _glob, json
    app_state = ""
    if engine != "gemini-app":
        return app_state
    state_tasks = os.path.join(os.environ.get("GEMINI_APP_RUN_STATE_DIR", "/tmp/gemini-app-run-state"), "tasks")
    st = None
    if os.path.isdir(state_tasks):
        cands = []
        gpid = _helpers_fast_read_small(os.path.join(run_dir, "gemini-app-pid"))
        if gpid:
            cands = sorted(
                _glob.glob(os.path.join(state_tasks, f"*-{gpid}.json")),
                key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
                reverse=True,
            )
        if not cands:
            tdir = _helpers_fast_read_small(os.path.join(run_dir, "gemini-task-dir"))
            if tdir:
                tname = os.path.basename(tdir.rstrip("/"))
                if tname:
                    cands = sorted(
                        _glob.glob(os.path.join(state_tasks, f"{tname}-*.json")),
                        key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
                        reverse=True,
                    )
        for sf in cands[:4]:
            try:
                with open(sf, "r", encoding="utf-8") as fh:
                    st = json.load(fh)
                break
            except (OSError, ValueError):
                continue
    if isinstance(st, dict):
        app_state = str(st.get("app_state") or "")
    if not app_state and outcome is not None:
        app_state = "done" if outcome == "ok" else "failed"
    return app_state


def _helpers_fast_run_row(run_dir, meta, outcome=None):
    parent = os.path.dirname(run_dir)
    is_round = os.path.basename(parent) == "rounds"
    origin = os.path.dirname(parent) if is_round else run_dir
    brief = os.path.basename(origin)
    try:
        with open(os.path.join(origin, "brief.md"), "r", encoding="utf-8", errors="replace") as fh:
            first_line = fh.readline()
        if first_line:
            brief = re.sub(r"^\s*#+\s*", "", first_line).strip() or brief
    except OSError:
        pass
    line = _helpers_fast_read_small(os.path.join(run_dir, "line")) or str(meta.get("line") or "")
    engine = _helpers_fast_read_small(os.path.join(run_dir, "engine")) or str(meta.get("engine") or "codex")
    stamp, activity = _helpers_fast_last_activity(run_dir)
    app_state = _helpers_fast_gapp_state(run_dir, engine, outcome=outcome)
    started_raw = meta.get("started_epoch")
    if started_raw is None:
        pid_path = os.path.join(run_dir, "pid")
        try:
            started_val = os.stat(pid_path).st_mtime if os.path.exists(pid_path) else os.stat(run_dir).st_mtime
        except OSError:
            started_val = 0.0
    else:
        try:
            started_val = float(started_raw)
        except (ValueError, TypeError):
            started_val = 0.0
    round_raw = meta.get("round", os.path.basename(run_dir) if is_round else 1)
    try:
        round_val = int(round_raw)
    except (ValueError, TypeError):
        round_val = 1
    row = {
        "dir": run_dir,
        "brief": brief,
        "line": line,
        "started_epoch": started_val,
        "round": round_val,
        "last_event_epoch": stamp,
        "last_activity": activity,
        "engine": engine,
        "app_state": app_state,
    }
    for wk in _HARNESS_WORK_NAME_KEYS:
        if meta.get(wk):
            row[wk] = meta[wk]
    return row


def _harness_fast_scan_collect(now=None):
    """在锁外执行原生快速采集: 跳过明确早于近 N 天的 YYYYMMDD- 历史目录(不做 entry.stat), 绝不遍翻 5500+ 历史任务。"""
    import datetime as _dt, json, stat as _stat, time
    cur_now = float(now) if now is not None else time.time()
    rows = []
    seen = set()
    running_pids = set()
    done_window = float(_HARNESS_HELPERS_DONE_TTL) + 60.0
    stats = {"scanned": 0, "skipped_old": 0, "skipped_cold": 0}

    # 1. 活跃运行槽位 (~/.status-board/codex-run.slots/*/ + ~/.status-board/codex-run.lock)
    slot_dirs = []
    if os.path.isdir(_HELPERS_SLOTS_DIR):
        try:
            with os.scandir(_HELPERS_SLOTS_DIR) as it:
                slot_dirs = sorted(e.path for e in it if e.is_dir(follow_symlinks=False))
        except OSError:
            slot_dirs = []
    if os.path.isdir(_HELPERS_LEGACY_LOCK):
        slot_dirs.append(_HELPERS_LEGACY_LOCK)
    for slot in slot_dirs:
        try:
            run_dir = _helpers_fast_read_small(os.path.join(slot, "run"))
            pid_str = _helpers_fast_read_small(os.path.join(slot, "pid"))
            if not run_dir or not pid_str:
                continue
            pid = int(pid_str)
            os.kill(pid, 0)
            running_pids.add(pid)
            if run_dir in seen or os.path.exists(os.path.join(run_dir, "meta.json")):
                continue
            seen.add(run_dir)
            try:
                with open(os.path.join(run_dir, "meta.pending.json"), "r", encoding="utf-8") as fh:
                    meta = json.load(fh)
                if not isinstance(meta, dict):
                    meta = {}
            except (OSError, ValueError):
                meta = {}
            row = _helpers_fast_run_row(run_dir, meta)
            row["state"] = "running"
            if row["engine"] == "gemini-app":
                q_path = os.path.join(run_dir, "gemini-app-queue.json")
                started_flag = os.path.join(run_dir, "gemini-app-started")
                if os.path.isfile(q_path) and not os.path.exists(started_flag):
                    try:
                        with open(q_path, "r", encoding="utf-8") as fh:
                            qinfo = json.load(fh)
                    except (OSError, ValueError):
                        qinfo = {}
                    if isinstance(qinfo, dict) and qinfo.get("status", "queued") == "queued":
                        wr = str(qinfo.get("wait_reason") or "")
                        if wr == "dispatch_lock":
                            qlabel = "等送活锁"
                        elif wr == "user_idle_for_folder_menu":
                            qlabel = "等用户空闲(连文件夹)"
                        else:
                            qlabel = "等并发位"
                        qsince = qinfo.get("queued_at")
                        if qsince:
                            try:
                                row["started_epoch"] = float(qsince)
                            except (ValueError, TypeError):
                                pass
                        row["state"] = "queued"
                        row["app_state"] = ""
                        row["last_event_epoch"] = 0
                        row["last_activity"] = qlabel
                        row["queue_status"] = qlabel
                        if qinfo.get("position"):
                            row["queue_position"] = qinfo["position"]
                elif os.path.isfile(q_path):
                    try:
                        with open(q_path, "r", encoding="utf-8") as fh:
                            qinfo = json.load(fh)
                        if isinstance(qinfo, dict) and qinfo.get("dispatched_at"):
                            row["started_epoch"] = float(qinfo["dispatched_at"])
                    except (OSError, ValueError, TypeError):
                        pass
            rows.append(row)
        except (OSError, ValueError, TypeError):
            continue

    # 2. 结构化排队元数据 (~/.status-board/codex-wait-meta/*/meta.json)
    if os.path.isdir(_HELPERS_WAIT_META_DIR):
        try:
            with os.scandir(_HELPERS_WAIT_META_DIR) as it:
                wait_entries = sorted(e.path for e in it if e.is_dir(follow_symlinks=False))
        except OSError:
            wait_entries = []
        for wdir in wait_entries:
            try:
                pid = int(os.path.basename(wdir))
                if pid in running_pids or not os.path.isfile(os.path.join(_HELPERS_WAIT_DIR, str(pid))):
                    continue
                os.kill(pid, 0)
                with open(os.path.join(wdir, "meta.json"), "r", encoding="utf-8") as fh:
                    meta = json.load(fh)
                if not isinstance(meta, dict):
                    continue
                qstatus = str(meta.get("queue_status") or "")
                qrow = {
                    "dir": wdir,
                    "brief": str(meta.get("brief") or ""),
                    "line": str(meta.get("line") or ""),
                    "started_epoch": float(meta.get("queued_at", meta.get("started_epoch", cur_now)) or cur_now),
                    "round": int(meta.get("round", 1) or 1),
                    "state": "queued",
                    "last_event_epoch": 0,
                    "last_activity": qstatus,
                    "engine": str(meta.get("engine") or "codex"),
                    "app_state": "",
                }
                if qstatus:
                    qrow["queue_status"] = qstatus
                for wk in _HARNESS_WORK_NAME_KEYS:
                    if meta.get(wk):
                        qrow[wk] = meta[wk]
                rows.append(qrow)
            except (OSError, ValueError, TypeError, KeyError):
                continue

    # 3. 近期已完成/失败任务(按日期前缀近 N 天剪枝: 明确早于近 N 天的 YYYYMMDD- 历史目录直接跳过不做 stat)
    if os.path.isdir(_HELPERS_RUNS_ROOT):
        today = _dt.datetime.fromtimestamp(cur_now).date()
        recent_prefixes = tuple(
            (today - _dt.timedelta(days=d)).strftime("%Y%m%d-")
            for d in range(max(1, int(_HELPERS_FAST_SCAN_LOOKBACK_DAYS)))
        )

        cold_cutoff = max(done_window, 900.0)

        def _maybe_add_done(rdir):
            if rdir in seen:
                return "active"
            s_path = os.path.join(rdir, "summary.json")
            try:
                st = os.lstat(s_path)
                if not _stat.S_ISREG(st.st_mode):
                    return "pending"
                if cur_now - st.st_mtime > cold_cutoff:
                    return "expired"
                with open(s_path, "r", encoding="utf-8") as fh:
                    summary = json.load(fh)
                if not isinstance(summary, dict):
                    return "pending"
                finished = float(summary.get("finished_epoch", st.st_mtime))
                if not (0 <= cur_now - finished <= done_window):
                    return "expired" if (cur_now - finished) > cold_cutoff else "pending"
                with open(os.path.join(rdir, "meta.json"), "r", encoding="utf-8") as fh:
                    meta = json.load(fh)
                if not isinstance(meta, dict):
                    return "pending"
                outcome = str(summary.get("outcome") or "")
                drow = _helpers_fast_run_row(rdir, meta, outcome=outcome)
                drow["state"] = "done"
                drow["outcome"] = outcome
                drow["finished_epoch"] = finished
                seen.add(rdir)
                rows.append(drow)
                return "recent"
            except (OSError, ValueError, TypeError, KeyError):
                return "pending"

        try:
            with os.scandir(_HELPERS_RUNS_ROOT) as it:
                for entry in it:
                    try:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                        name = entry.name
                        if not name.startswith(recent_prefixes):
                            if _HELPERS_DATE_DIR_RE.match(name):
                                stats["skipped_old"] += 1
                                continue
                            st = entry.stat(follow_symlinks=False)
                            if cur_now - st.st_mtime > 3600.0:
                                stats["skipped_old"] += 1
                                continue
                        epath = entry.path
                        cached_cold = _HELPERS_FAST_SCAN_COLD_CACHE.get(epath)
                        if cached_cold is not None:
                            c_dir_ns, c_rounds_ns = cached_cold
                            cur_dir_ns = entry.stat(follow_symlinks=False).st_mtime_ns
                            if cur_dir_ns == c_dir_ns:
                                if c_rounds_ns is None:
                                    stats["skipped_cold"] += 1
                                    continue
                                rsub_c = os.path.join(epath, "rounds")
                                try:
                                    if os.lstat(rsub_c).st_mtime_ns == c_rounds_ns:
                                        stats["skipped_cold"] += 1
                                        continue
                                except OSError:
                                    pass
                            _HELPERS_FAST_SCAN_COLD_CACHE.pop(epath, None)
                        stats["scanned"] += 1
                        root_state = _maybe_add_done(epath)
                        rounds_all_expired = True
                        rounds_mtime_ns = None
                        rsub = os.path.join(epath, "rounds")
                        if os.path.isdir(rsub) and not os.path.islink(rsub):
                            try:
                                rounds_mtime_ns = os.lstat(rsub).st_mtime_ns
                            except OSError:
                                rounds_all_expired = False
                            with os.scandir(rsub) as rit:
                                for rentry in rit:
                                    if rentry.is_dir(follow_symlinks=False):
                                        if _maybe_add_done(rentry.path) != "expired":
                                            rounds_all_expired = False
                        if root_state == "expired" and rounds_all_expired:
                            if len(_HELPERS_FAST_SCAN_COLD_CACHE) >= _HELPERS_FAST_SCAN_COLD_MAX:
                                _HELPERS_FAST_SCAN_COLD_CACHE.clear()
                            _HELPERS_FAST_SCAN_COLD_CACHE[epath] = (
                                entry.stat(follow_symlinks=False).st_mtime_ns,
                                rounds_mtime_ns,
                            )
                    except OSError:
                        continue
        except OSError:
            pass

    return rows, stats


def _harness_fast_scan_rows(now=None, timeout=None):
    """快速原生采集(锁外扫盘 + singleflight 合并 + 近期快照防排队): 绝不让多线在全局锁上排长队。"""
    import subprocess, time
    with _HELPERS_FAST_SCAN_LOCK:
        mono = time.monotonic()
        cached_ts = _HELPERS_FAST_SCAN_CACHE.get("ts")
        cached_rows = _HELPERS_FAST_SCAN_CACHE.get("rows")
        if cached_ts is not None and cached_rows is not None and (mono - cached_ts) < _HELPERS_FAST_SCAN_TTL:
            return cached_rows
        if _HELPERS_FAST_SCAN_CACHE.get("refreshing"):
            if (cached_ts is not None and cached_rows is not None
                    and _HELPERS_FAST_SCAN_STALE_TTL > 0
                    and (mono - cached_ts) <= _HELPERS_FAST_SCAN_STALE_TTL):
                return cached_rows
            wait_s = min(float(timeout), _HELPERS_FAST_SCAN_WAIT_MAX) if timeout is not None else _HELPERS_FAST_SCAN_WAIT_MAX
            wait_s = max(0.05, wait_s)
            t_wait = time.monotonic()
            _HELPERS_FAST_SCAN_COND.wait(timeout=wait_s)
            waited_ms = (time.monotonic() - t_wait) * 1000.0
            mono2 = time.monotonic()
            cur_ts = _HELPERS_FAST_SCAN_CACHE.get("ts")
            cur_rows = _HELPERS_FAST_SCAN_CACHE.get("rows")
            if (cur_ts is not None and cur_rows is not None
                    and (mono2 - cur_ts) <= max(_HELPERS_FAST_SCAN_TTL, _HELPERS_FAST_SCAN_STALE_TTL)):
                if waited_ms >= 100.0:
                    _latency_log("fast_scan_wait", ms=int(waited_ms), reused=1)
                return cur_rows
            _latency_log("fast_scan_wait_timeout", ms=int(waited_ms), timeout_s=round(wait_s, 3))
            raise subprocess.TimeoutExpired("fast_scan", wait_s)
        _HELPERS_FAST_SCAN_CACHE["refreshing"] = True

    t0 = time.monotonic()
    try:
        rows, stats = _harness_fast_scan_collect(now=now)
        dt_ms = (time.monotonic() - t0) * 1000.0
        with _HELPERS_FAST_SCAN_LOCK:
            _HELPERS_FAST_SCAN_CACHE["ts"] = time.monotonic()
            _HELPERS_FAST_SCAN_CACHE["rows"] = rows
            _HELPERS_FAST_SCAN_CACHE["last_error"] = None
            _HELPERS_FAST_SCAN_CACHE["refreshing"] = False
            _HELPERS_FAST_SCAN_COND.notify_all()
        if dt_ms >= _LATENCY_LOG_SLOW_MS:
            _latency_log("fast_scan_slow", ms=int(dt_ms), scanned=stats["scanned"], skipped_old=stats["skipped_old"], rows=len(rows))
        return rows
    except Exception as exc:
        with _HELPERS_FAST_SCAN_LOCK:
            _HELPERS_FAST_SCAN_CACHE["last_error"] = exc
            _HELPERS_FAST_SCAN_CACHE["refreshing"] = False
            _HELPERS_FAST_SCAN_COND.notify_all()
        raise


def _harness_run_ps(timeout, line=_HARNESS_HELPERS_LINE):
    import json, subprocess
    if (_HARNESS_PS_SCRIPT == _DEFAULT_HARNESS_PS_SCRIPT
            and os.environ.get("BOARDS_HELPERS_USE_PS_SCRIPT") != "1"
            and os.path.isdir(_HELPERS_RUNS_ROOT)):
        return _harness_fast_scan_rows(timeout=timeout)
    proc = subprocess.run(
        [_HARNESS_PS_SCRIPT, "ps", "--json", "--line", line],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        raise RuntimeError("ps failed")
    return json.loads(proc.stdout)


def _helpers_prune_expired_tasks(tasks, finished_epochs, now):
    """在输出缓存或短暂旧缓存时实时剔除已超 180s 的完成/失败项, 绝不把已完成任务永久挂起。"""
    if not tasks:
        return []
    if not finished_epochs or len(finished_epochs) != len(tasks):
        return list(tasks)
    kept = []
    for task, fin in zip(tasks, finished_epochs):
        if task.get("state") in ("done", "failed") and fin is not None:
            age = now - fin
            if not (0 <= age <= _HARNESS_HELPERS_DONE_TTL):
                continue
        kept.append(task)
    return kept


def _helpers_encode_response(line, tasks, include_line, updated_epoch, stale=False, stale_age=0, retrying=False):
    import json
    if not include_line:
        return json.dumps({"tasks": tasks}, ensure_ascii=False).encode("utf-8")
    payload = {
        "line": line,
        "tasks": tasks,
        "status": "stale" if stale else "ok",
        "stale": bool(stale),
        "updated_at": _helpers_iso_ts(updated_epoch),
        "retrying": bool(retrying),
    }
    if stale:
        payload["stale_age"] = max(0, int(stale_age))
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def _helpers_do_line_refresh(line, board_name, lock, cond, cache, is_background=False):
    import subprocess, time
    t0 = time.monotonic()
    try:
        rows = _harness_run_ps(_HARNESS_HELPERS_TIMEOUT, line=line)
        wall_now = time.time()
        meta_out = {}
        payload = _harness_sanitize_rows(rows, wall_now, line=line, board_name=board_name, _meta_out=meta_out)
        tasks = payload["tasks"]
        fin_epochs = meta_out.get("finished_epochs")
        mono_now = time.monotonic()
        dt_ms = (mono_now - t0) * 1000.0
        with lock:
            prev_err = cache.get("last_error")
            prev_retries = int(cache.get("retry_count") or 0)
            cache["ts"] = mono_now
            cache["updated_epoch"] = wall_now
            cache["tasks"] = tasks
            cache["finished_epochs"] = fin_epochs
            cache["line"] = line
            cache["board_name"] = board_name
            cache["body"] = _helpers_encode_response(line, tasks, False, wall_now, stale=False, retrying=False)
            cache["body_with_line"] = _helpers_encode_response(line, tasks, True, wall_now, stale=False, retrying=False)
            cache["retry_count"] = 0
            cache["next_retry_ts"] = 0.0
            cache["last_error"] = None
            cache["ever_succeeded"] = True
            cache["refreshing"] = False
            cond.notify_all()
        if prev_err is not None or prev_retries > 0:
            _latency_log("helpers_recovered", line=line, prev_err=prev_err, prev_retries=prev_retries, ms=int(dt_ms))
        elif dt_ms >= _LATENCY_LOG_SLOW_MS:
            _latency_log("helpers_refresh_slow", line=line, ms=int(dt_ms), bg=int(bool(is_background)), tasks=len(tasks))
        return True, None
    except subprocess.TimeoutExpired:
        err_kind = "timeout"
    except (OSError, ValueError, RuntimeError):
        err_kind = "unavailable"
    except Exception:
        err_kind = "unavailable"

    dt_ms = (time.monotonic() - t0) * 1000.0
    with lock:
        cache["last_error"] = err_kind
        cache["retry_count"] = int(cache.get("retry_count") or 0) + 1
        retry_n = cache["retry_count"]
        backoff = min(_HARNESS_HELPERS_RETRY_MAX, _HARNESS_HELPERS_RETRY_BASE * (2 ** min(retry_n - 1, 6)))
        cache["next_retry_ts"] = time.monotonic() + backoff
        cache["refreshing"] = False
        cond.notify_all()
    _latency_log("helpers_refresh_fail", line=line, err=err_kind, ms=int(dt_ms), retries=retry_n, backoff_s=round(backoff, 2))
    return False, err_kind


def _helpers_spawn_bg_refresh(line, board_name, lock, cond, cache):
    t = threading.Thread(
        target=_helpers_do_line_refresh,
        args=(line, board_name, lock, cond, cache, True),
        daemon=True,
    )
    t.start()


def _helpers_do_cold_refresh_bg(line, board_name, lock, cond, cache):
    import time
    attempts = 1 + max(0, int(_HARNESS_HELPERS_COLD_RETRIES))
    for attempt in range(attempts):
        ok, err_kind = _helpers_do_line_refresh(line, board_name, lock, cond, cache, is_background=True)
        if ok or err_kind == "timeout" or attempt + 1 >= attempts:
            return
        if _HARNESS_HELPERS_COLD_RETRY_DELAY > 0:
            time.sleep(_HARNESS_HELPERS_COLD_RETRY_DELAY)
        with lock:
            if cache.get("refreshing"):
                return
            cache["refreshing"] = True


def _helpers_spawn_cold_refresh(line, board_name, lock, cond, cache):
    t = threading.Thread(
        target=_helpers_do_cold_refresh_bg,
        args=(line, board_name, lock, cond, cache),
        daemon=True,
    )
    t.start()


def _helpers_log_stale_throttled(line, age, reason, refreshing):
    import time
    mono = time.monotonic()
    last = _HELPERS_STALE_LOG_LAST.get(line, 0.0)
    if mono - last >= 10.0:
        _HELPERS_STALE_LOG_LAST[line] = mono
        _latency_log("helpers_stale", line=line, stale_age=int(age), reason=reason, refreshing=int(bool(refreshing)))


def _harness_helpers_snapshot(line=_HARNESS_HELPERS_LINE, include_line=False, board_name=None):
    import time
    lock, cond, cache = _helpers_line_slot(line)
    with lock:
        mono = time.monotonic()
        wall_now = time.time()
        cached_ts = cache.get("ts")
        cached_tasks = cache.get("tasks")
        cached_board = cache.get("board_name")
        has_cache = (
            cached_ts is not None
            and cached_tasks is not None
            and (board_name is None or cached_board == board_name)
        )
        if has_cache:
            age = mono - cached_ts
            if age < _HARNESS_HELPERS_TTL:
                soft_ttl = (
                    min(_HARNESS_HELPERS_SOFT_TTL, _HARNESS_HELPERS_TTL * 0.5)
                    if _HARNESS_HELPERS_SOFT_TTL > 0 else 0.0
                )
                if soft_ttl > 0 and age >= soft_ttl:
                    should_pre = (
                        not cache.get("refreshing")
                        and mono >= float(cache.get("next_retry_ts") or 0.0)
                    )
                    if should_pre:
                        cache["refreshing"] = True
                        _helpers_spawn_bg_refresh(line, board_name, lock, cond, cache)
                pruned = _helpers_prune_expired_tasks(cached_tasks, cache.get("finished_epochs"), wall_now)
                return _helpers_encode_response(
                    line, pruned, include_line, cache.get("updated_epoch"),
                    stale=False, retrying=False,
                )
            if _HARNESS_HELPERS_STALE_TTL > 0 and age <= _HARNESS_HELPERS_STALE_TTL:
                healthy_before = (cache.get("last_error") is None and int(cache.get("retry_count") or 0) == 0)
                should_refresh = (
                    not cache.get("refreshing")
                    and mono >= float(cache.get("next_retry_ts") or 0.0)
                )
                if should_refresh:
                    cache["refreshing"] = True
                    _helpers_spawn_bg_refresh(line, board_name, lock, cond, cache)
                if healthy_before and _HARNESS_HELPERS_SWR_WAIT > 0 and cache.get("refreshing"):
                    cond.wait(timeout=_HARNESS_HELPERS_SWR_WAIT)
                    mono2 = time.monotonic()
                    wall2 = time.time()
                    cur_ts = cache.get("ts")
                    cur_tasks = cache.get("tasks")
                    if (cur_ts is not None and cur_tasks is not None
                            and (mono2 - cur_ts) < _HARNESS_HELPERS_TTL
                            and (board_name is None or cache.get("board_name") == board_name)):
                        pruned = _helpers_prune_expired_tasks(cur_tasks, cache.get("finished_epochs"), wall2)
                        return _helpers_encode_response(
                            line, pruned, include_line, cache.get("updated_epoch"),
                            stale=False, retrying=False,
                        )
                    if cur_ts is not None:
                        age = mono2 - cur_ts
                    wall_now = wall2
                    if cur_tasks is not None:
                        cached_tasks = cur_tasks
                _helpers_log_stale_throttled(line, age, cache.get("last_error") or "slow_refresh", cache.get("refreshing"))
                pruned = _helpers_prune_expired_tasks(cached_tasks, cache.get("finished_epochs"), wall_now)
                return _helpers_encode_response(
                    line, pruned, include_line, cache.get("updated_epoch"),
                    stale=True, stale_age=age, retrying=True,
                )

        # 冷启动、换板或短暂旧缓存已过期: 统一后台单飞 + 有界短等, 绝不让多请求阻塞占满浏览器同源 6 连接
        if cache.get("refreshing"):
            wait_s = min(_HARNESS_HELPERS_HTTP_WAIT, float(_HARNESS_HELPERS_TIMEOUT) + 0.15)
            deadline = time.monotonic() + max(0.05, wait_s)
            while cache.get("refreshing"):
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                cond.wait(timeout=rem)
            mono2 = time.monotonic()
            wall2 = time.time()
            if (cache.get("ts") is not None and cache.get("tasks") is not None
                    and (mono2 - cache["ts"]) < _HARNESS_HELPERS_TTL
                    and (board_name is None or cache.get("board_name") == board_name)):
                pruned = _helpers_prune_expired_tasks(cache["tasks"], cache.get("finished_epochs"), wall2)
                return _helpers_encode_response(
                    line, pruned, include_line, cache.get("updated_epoch"),
                    stale=False, retrying=False,
                )
            still_running = bool(cache.get("refreshing"))
            err_kind = ("loading" if still_running and not cache.get("ever_succeeded")
                        else ("timeout" if still_running else (cache.get("last_error") or "unavailable")))
            _latency_log("helpers_degraded_503", line=line, reason="coalesce_wait_timeout" if still_running else err_kind, initial=int(not cache.get("ever_succeeded")))
            raise _HelpersUnavailableError(
                kind=err_kind,
                initial_load=not cache.get("ever_succeeded"),
                last_updated_at=_helpers_iso_ts(cache.get("updated_epoch")),
                retrying=True,
            )

        ever_ok = bool(cache.get("ever_succeeded"))
        cache["refreshing"] = True
        if ever_ok:
            _helpers_spawn_bg_refresh(line, board_name, lock, cond, cache)
            wait_s = min(_HARNESS_HELPERS_EXPIRED_WAIT, float(_HARNESS_HELPERS_TIMEOUT) + 0.15)
        else:
            _helpers_spawn_cold_refresh(line, board_name, lock, cond, cache)
            wait_s = min(_HARNESS_HELPERS_COLD_WAIT, float(_HARNESS_HELPERS_TIMEOUT) + 0.15)

        deadline = time.monotonic() + max(0.05, wait_s)
        while cache.get("refreshing"):
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            cond.wait(timeout=rem)

        mono2 = time.monotonic()
        wall2 = time.time()
        if (cache.get("ts") is not None and cache.get("tasks") is not None
                and (mono2 - cache["ts"]) < _HARNESS_HELPERS_TTL
                and (board_name is None or cache.get("board_name") == board_name)):
            pruned = _helpers_prune_expired_tasks(cache["tasks"], cache.get("finished_epochs"), wall2)
            return _helpers_encode_response(
                line, pruned, include_line, cache.get("updated_epoch"),
                stale=False, retrying=False,
            )

        still_running = bool(cache.get("refreshing"))
        err_kind = "timeout" if still_running else (cache.get("last_error") or "unavailable")
        reason = ("expired_wait_timeout" if ever_ok else "cold_wait_timeout") if still_running else err_kind
        _latency_log("helpers_degraded_503", line=line, reason=reason, initial=int(not cache.get("ever_succeeded")))
        raise _HelpersUnavailableError(
            kind=err_kind,
            initial_load=not cache.get("ever_succeeded"),
            last_updated_at=_helpers_iso_ts(cache.get("updated_epoch")),
            retrying=True,
        )


def _board_registry_fetch_once():
    import json, shlex, subprocess
    override = (os.environ.get("BOARD_LINE_REGISTRY_CMD") or "").strip()
    cmd = shlex.split(override) + ["list", "--json"] if override else ["node", _BOARD_LINE_REGISTRY_SCRIPT, "list", "--json"]
    proc = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=_BOARD_HELPERS_REGISTRY_TIMEOUT,
    )
    if proc.returncode != 0:
        raise RuntimeError("line-registry failed")
    raw = json.loads(proc.stdout)
    if not isinstance(raw, dict) or not isinstance(raw.get("lines"), list):
        raise ValueError("invalid line-registry payload")
    reg_lines = {}
    sid_to_line = {}
    for item in raw["lines"]:
        if not isinstance(item, dict):
            continue
        canonical = str(item.get("line") or "").strip()
        if not canonical or canonical.startswith("【"):
            continue
        norm_key = _harness_norm_line(canonical).lower()
        if not norm_key:
            continue
        reg_lines.setdefault(norm_key, canonical)
        sids = []
        if item.get("sessionId"):
            sids.append(item["sessionId"])
        for ae in (item.get("activeEngines") or []):
            if isinstance(ae, dict) and ae.get("sessionId"):
                sids.append(ae["sessionId"])
        cands = item.get("candidates")
        if isinstance(cands, dict):
            for group in cands.values():
                if isinstance(group, list):
                    for cand in group:
                        if isinstance(cand, dict) and cand.get("sessionId"):
                            sids.append(cand["sessionId"])
        for sid in sids:
            s = str(sid or "").strip()
            if s:
                sid_to_line.setdefault(s, canonical)
    return (reg_lines, sid_to_line)


def _board_registry_do_refresh():
    import subprocess, time
    t0 = time.monotonic()
    try:
        parsed = _board_registry_fetch_once()
        dt_ms = (time.monotonic() - t0) * 1000.0
        with _BOARD_REGISTRY_LOCK:
            prev_err = _BOARD_REGISTRY_CACHE.get("last_error")
            prev_retries = int(_BOARD_REGISTRY_CACHE.get("retry_count") or 0)
            _BOARD_REGISTRY_CACHE["ts"] = time.monotonic()
            _BOARD_REGISTRY_CACHE["data"] = parsed
            _BOARD_REGISTRY_CACHE["retry_count"] = 0
            _BOARD_REGISTRY_CACHE["next_retry_ts"] = 0.0
            _BOARD_REGISTRY_CACHE["last_error"] = None
            _BOARD_REGISTRY_CACHE["refreshing"] = False
            _BOARD_REGISTRY_COND.notify_all()
        if prev_err is not None or prev_retries > 0:
            _latency_log("registry_recovered", prev_retries=prev_retries, ms=int(dt_ms))
        elif dt_ms >= _LATENCY_LOG_SLOW_MS:
            _latency_log("registry_slow", ms=int(dt_ms))
        return parsed, None
    except subprocess.TimeoutExpired as exc:
        err = exc
    except Exception as exc:
        err = exc
    dt_ms = (time.monotonic() - t0) * 1000.0
    with _BOARD_REGISTRY_LOCK:
        _BOARD_REGISTRY_CACHE["retry_count"] = int(_BOARD_REGISTRY_CACHE.get("retry_count") or 0) + 1
        retry_n = _BOARD_REGISTRY_CACHE["retry_count"]
        backoff = min(30.0, 2.0 * (2 ** min(retry_n - 1, 5)))
        _BOARD_REGISTRY_CACHE["next_retry_ts"] = time.monotonic() + backoff
        _BOARD_REGISTRY_CACHE["last_error"] = err
        _BOARD_REGISTRY_CACHE["refreshing"] = False
        _BOARD_REGISTRY_COND.notify_all()
    _latency_log("registry_fail", err=type(err).__name__, ms=int(dt_ms), retries=retry_n, backoff_s=round(backoff, 2))
    return None, err


def _board_registry_load():
    import subprocess, time
    with _BOARD_REGISTRY_LOCK:
        mono = time.monotonic()
        cached_ts = _BOARD_REGISTRY_CACHE.get("ts")
        cached_data = _BOARD_REGISTRY_CACHE.get("data")
        if cached_ts is not None and cached_data is not None:
            age = mono - cached_ts
            if age < _BOARD_HELPERS_REGISTRY_TTL:
                soft_ttl = (
                    min(_BOARD_HELPERS_REGISTRY_SOFT_TTL, _BOARD_HELPERS_REGISTRY_TTL * 0.5)
                    if _BOARD_HELPERS_REGISTRY_SOFT_TTL > 0 else 0.0
                )
                if (soft_ttl > 0 and age >= soft_ttl
                        and not _BOARD_REGISTRY_CACHE.get("refreshing")
                        and mono >= float(_BOARD_REGISTRY_CACHE.get("next_retry_ts") or 0.0)):
                    _BOARD_REGISTRY_CACHE["refreshing"] = True
                    threading.Thread(target=_board_registry_do_refresh, daemon=True).start()
                return cached_data
            if _BOARD_HELPERS_REGISTRY_STALE_TTL > 0 and age <= _BOARD_HELPERS_REGISTRY_STALE_TTL:
                if (not _BOARD_REGISTRY_CACHE.get("refreshing")
                        and mono >= float(_BOARD_REGISTRY_CACHE.get("next_retry_ts") or 0.0)):
                    _BOARD_REGISTRY_CACHE["refreshing"] = True
                    threading.Thread(target=_board_registry_do_refresh, daemon=True).start()
                return cached_data
        if _BOARD_REGISTRY_CACHE.get("refreshing"):
            wait_s = min(_BOARD_HELPERS_REGISTRY_HTTP_WAIT, float(_BOARD_HELPERS_REGISTRY_TIMEOUT) + 0.15)
            _BOARD_REGISTRY_COND.wait(timeout=max(0.05, wait_s))
            if _BOARD_REGISTRY_CACHE.get("ts") is not None and _BOARD_REGISTRY_CACHE.get("data") is not None:
                return _BOARD_REGISTRY_CACHE["data"]
            if _BOARD_REGISTRY_CACHE.get("refreshing"):
                _latency_log("registry_wait_timeout", wait_s=round(wait_s, 3))
                raise subprocess.TimeoutExpired("line-registry", wait_s)
            err = _BOARD_REGISTRY_CACHE.get("last_error")
            raise err if isinstance(err, Exception) else RuntimeError("line-registry unavailable")
        _BOARD_REGISTRY_CACHE["refreshing"] = True
        threading.Thread(target=_board_registry_do_refresh, daemon=True).start()
        wait_s = min(_HARNESS_HELPERS_COLD_WAIT, float(_BOARD_HELPERS_REGISTRY_TIMEOUT) + 0.15)
        deadline = time.monotonic() + max(0.05, wait_s)
        while _BOARD_REGISTRY_CACHE.get("refreshing"):
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            _BOARD_REGISTRY_COND.wait(timeout=rem)
        if _BOARD_REGISTRY_CACHE.get("ts") is not None and _BOARD_REGISTRY_CACHE.get("data") is not None:
            return _BOARD_REGISTRY_CACHE["data"]
        if _BOARD_REGISTRY_CACHE.get("refreshing"):
            _latency_log("registry_cold_wait_timeout", wait_s=round(wait_s, 3))
            raise subprocess.TimeoutExpired("line-registry", wait_s)
        err = _BOARD_REGISTRY_CACHE.get("last_error")
        raise err if isinstance(err, Exception) else RuntimeError("line-registry unavailable")


def _board_load_json_file(path):
    import json
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def _board_read_cached_file(path, parser):
    try:
        st = os.stat(path)
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        with _BOARD_MAP_FILE_LOCK:
            _BOARD_MAP_FILE_CACHE.pop(path, None)
        return None
    with _BOARD_MAP_FILE_LOCK:
        hit = _BOARD_MAP_FILE_CACHE.get(path)
        if hit is not None and hit[0] == sig:
            return hit[1]
    try:
        val = parser(path)
    except (OSError, ValueError):
        return None
    with _BOARD_MAP_FILE_LOCK:
        _BOARD_MAP_FILE_CACHE[path] = (sig, val)
    return val


def _board_helpers_referer_board(referer, root=None):
    from urllib.parse import unquote, urlsplit
    if not referer:
        return None, 400
    try:
        parts = urlsplit(str(referer).strip())
    except ValueError:
        return None, 400
    raw_path = parts.path or ""
    if not raw_path.startswith("/"):
        return None, 400
    low = raw_path.lower()
    if "%2f" in low or "%5c" in low or "%00" in low or "\\" in raw_path or "\x00" in raw_path:
        return None, 400
    raw_rel = raw_path[1:]
    if not raw_rel or "/" in raw_rel:
        return None, 400
    name = unquote(raw_rel)
    if (not name or len(name) > 200 or "/" in name or "\\" in name or ".." in name
            or any(ord(c) < 32 or ord(c) == 127 for c in name)
            or name.startswith((".", "_")) or name == "index.html" or not name.endswith(".html")):
        return None, 400
    base_root = root or ROOT
    cand = os.path.join(base_root, name)
    if os.path.islink(cand):
        return None, 400
    real_root = os.path.realpath(base_root)
    real_cand = os.path.realpath(cand)
    if os.path.dirname(real_cand) != real_root:
        return None, 400
    if not os.path.isfile(cand):
        return None, 404
    return name, 200


def _board_helpers_resolve_line(board_name):
    import json
    reg_lines, sid_to_line = _board_registry_load()
    if not board_name or not board_name.endswith(".html"):
        return None

    # 1. launch-titles.json: 权威标题/线名 -> 板文件名映射(多线撞同一块板时保守拒映射)
    titles = _board_read_cached_file(BP.state("launch-titles.json"), _board_load_json_file)
    if isinstance(titles, dict):
        matched = set()
        for k, v in titles.items():
            if os.path.basename(str(v or "")) == board_name:
                canon = reg_lines.get(_harness_norm_line(k).lower())
                if canon:
                    matched.add(canon)
        if len(matched) == 1:
            return next(iter(matched))
        if len(matched) > 1:
            return None

    # 2. 精确板文件名(去 .html) 命中已登记工作线(不做显示名或模糊猜测)
    stem_canon = reg_lines.get(_harness_norm_line(board_name[:-5]).lower())
    if stem_canon:
        return stem_canon

    # 3. launch-sessions.json 关联 line-registry sessionId -> line
    sessions = _board_read_cached_file(BP.state("launch-sessions.json"), _board_load_json_file)
    if isinstance(sessions, dict):
        matched = set()
        for sid, val in sessions.items():
            b = val.get("board") if isinstance(val, dict) else val
            if os.path.basename(str(b or "")) == board_name:
                canon = sid_to_line.get(str(sid or "").strip())
                if canon:
                    matched.add(canon)
        if len(matched) == 1:
            return next(iter(matched))
        if len(matched) > 1:
            return None

    # 4. board-stop-hook/writes.jsonl 最近一次合法写板会话关联 line-registry
    def _parse_writes_map(p):
        latest = {}
        with open(p, encoding="utf-8") as fh:
            for raw in fh:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                b = os.path.basename(str(rec.get("board") or rec.get("file") or rec.get("path") or ""))
                sid = str(rec.get("session_id") or rec.get("sid") or rec.get("sessionId") or "").strip()
                if b and sid:
                    latest.setdefault(b, []).append(sid)
        return latest

    writes_map = _board_read_cached_file(BP.state("board-stop-hook", "writes.jsonl"), _parse_writes_map)
    if isinstance(writes_map, dict):
        for sid in reversed(writes_map.get(board_name) or ()):
            canon = sid_to_line.get(sid)
            if canon:
                return canon

    return None


# ⭐ 1029 负责人(经示例-选品 v2.9,retro-1029.html):「方案板上我回答了一轮,然后你进行了第二轮以后,方案板没有任何动静……我记得原来已经出过这个问题了」
#   题号按题目文字算 ⇒ 页面重出、题目没改,题号不变;他上一轮的回答一直挂在那个题号下 ⇒ 新版一打开就按「已答」摆出旧回答、新内容被压住。
#   ⇒ 回答时间早于这一页最后改动(/proposals/ 下的文件 mtime)的,算「上一版的回答」:/_answers 把它挪进 prev,不再当已答;
#     页面上由 /_page-prev.js 顶上写「这一页 X 改过」、旧回答灰着放在原题下。板(不在 /proposals/ 下)不受影响。
def _ans_ts_sec(v):
    import datetime as _dt
    if not isinstance(v, str):
        return None
    s = v.strip()
    if not s:
        return None
    try:
        return _dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


# ⭐ 1105(AI Harness v3.0 转,负责人 11-05 21:16「我相当于变成我成了这个最大的卡点」,要判断哪些事能下放):量他 862 张已答卡,831 张查不到当时建议的是哪项,
#   「他多常照建议选」量不出来 ⇒ 收到回答时从页面现读建议项,存进记录的 sug。放伺服不放 kit / plan.js:老方案页的脚本是内联的,改不到,这样老页也生效。
#   板上的卡:第一个 .opt.pick(ask 的 --opt 第一项)→ 没选项的卡:「我的建议」那句;方案页:data-sug="1" 或旧版 class="sug" 那一项。都没有 ⇒ ""(不知道就不写)。纯读,不抛。
def _ans_suggestion(page, ans_id, root=None):
    import html as _h, re as _re, urllib.parse
    pg = os.path.basename(urllib.parse.unquote(str(page or ""))).strip()
    k = str(ans_id or "")
    if not pg or pg.startswith(".") or not k:
        return ""
    src = None
    for f in (os.path.join(root or ROOT, pg), os.path.join(root or ROOT, "proposals", pg)):
        try:
            src = BP.read_board_snapshot(f)
            break
        except OSError:
            continue
    if not src:
        return ""
    plain = lambda t: _re.sub(r"\s+", " ", _h.unescape(_re.sub(r"<[^>]+>", "", t))).strip()[:600]
    qk = _re.escape(_h.escape(k, quote=True))
    m = _re.search(r'<div class="decision" id="%s"(.*?)(?=<div class="decision" id=|\Z)' % qk, src, _re.S)
    if m:
        radios = r'<input\b(?=[^>]*\stype="radio")(?=[^>]*\svalue="([^"]*)")[^>]*'
        explicit = _re.search(radios + r'\sdata-sug="1"[^>]*>', m.group(1))
        if explicit:
            return plain(explicit[1])
        # 老方案页把建议标在同一个选项的 label 里。
        for label in _re.finditer(r'<label\b[^>]*>(.*?)</label>', m.group(1), _re.S):
            if not _re.search(r'<span\b[^>]*\sclass="(?:[^"]*\s)?sug(?:\s[^"]*)?"', label[1]):
                continue
            choice = _re.search(radios + '>', label[1])
            if choice:
                return plain(choice[1])
        return ""
    m = _re.search(r'<article\b[^>]*\bdata-ack="%s"[^>]*>(.*?)</article>' % qk, src, _re.S)
    if not m:
        return ""
    _v = _re.search(r'<div class="opt pick"[^>]*\bdata-val="([^"]*)"', m.group(1))   # 1117 回答卡:按钮写「看过了」、记的值是「通过」⇒ 建议项按值记
    if _v:
        return plain(_v.group(1))
    o = _re.search(r'<div class="opt pick"[^>]*>\s*<b>(.*?)</b>', m.group(1), _re.S) or \
        _re.search(r'<b>我的建议</b>\s*<span class="res">(.*?)</span>', m.group(1), _re.S) or \
        _re.search(r'我的建议[::]\s*<b>(.*?)</b>', m.group(1), _re.S)
    return plain(o.group(1)) if o else ""


def _proposal_image_urls(body, page_path):
    """给已独立发布图片的页面改写 img 地址，保留硬链和旧页的 URL。"""
    import html
    from html.parser import HTMLParser
    from urllib.parse import quote, unquote, urlsplit, urlunsplit

    page = os.path.basename(page_path)
    folder = os.path.join(os.path.dirname(page_path), "_images", page)
    if not os.path.isdir(folder):
        return body
    src = body.decode("utf-8", errors="surrogateescape")
    line_starts = [0] + [m.end() for m in re.finditer("\n", src)]
    edits = []
    real_folder = os.path.realpath(folder)

    class Images(HTMLParser):
        def handle_starttag(self, tag, attrs):
            if tag != "img":
                return
            raw = dict(attrs).get("src")
            if not raw or raw.startswith(("/", "#")):
                return
            try:
                url = urlsplit(raw)
                rel = unquote(url.path)
                if url.scheme or url.netloc or not rel or "\\" in rel or "\x00" in rel or ".." in rel.split("/"):
                    return
                target = os.path.realpath(os.path.join(real_folder, rel))
                if os.path.commonpath([real_folder, target]) != real_folder or not os.path.isfile(target):
                    return
                path = "/proposals/_images/" + quote(page + "/" + rel, safe="/")
                rewritten = urlunsplit(("", "", path, url.query, url.fragment))
            except (ValueError, UnicodeError):
                return
            line, column = self.getpos()
            start = line_starts[line - 1] + column
            end = start + len(self.get_starttag_text())
            escaped = " ".join(
                name if value is None else '%s="%s"' % (name, html.escape(rewritten if name == "src" else value, quote=True))
                for name, value in attrs)
            edits.append((start, end, "<img " + escaped + ">"))

    Images().feed(src)
    result = []
    start = 0
    for left, right, tag in edits:
        result.extend((src[start:left], tag))
        start = right
    result.append(src[start:])
    return "".join(result).encode("utf-8", errors="surrogateescape")


def _page_mtime(page):
    import urllib.parse
    pg = os.path.basename(urllib.parse.unquote(str(page or ""))).strip()
    if not pg or pg.startswith("."):
        return None
    # ⭐ 1212 负责人原话「回复全部刷掉了…这些session又是能看到」:4 块状态板被 publish 硬链进了 proposals/,
    #   这里只认文件名 ⇒ 板一改(touch / 写板)mtime 跟着变,之前的回答全被挪进 prev,面板上空了,线读磁盘照样看得到。
    #   板(根目录有同名文件)一律不按方案页拆旧回答;只有纯方案页才拆。
    # 否过什么、为什么:按 Referer / 路径区分 —— /_answers 的请求不带页路径,kit 与 plan 都只传 page=文件名,区分不了。
    if os.path.isfile(os.path.join(ROOT, pg)):
        return None
    try:
        return os.path.getmtime(os.path.join(ROOT, "proposals", pg))
    except OSError:
        return None


def _ans_is_prev(rec, pm):
    """这条回答是不是答的上一版:页面在它之后改过(留 2 秒余量,同一次出页不算)。没有页面时间 / 读不出回答时间 ⇒ 不算。"""
    t = _ans_ts_sec(rec.get("ts")) if isinstance(rec, dict) else None
    return pm is not None and t is not None and t < pm - 2   # 依据: 出页与写回答同一秒内常见,2 秒余量只防这一种;实测 retro-1029 回答 14:48、改页 14:55


_VALID_INTENTS = frozenset(("draft", "queue", "send", "discard"))


def _now_iso_utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _ts_compare(ts_a, ts_b):
    a = str(ts_a or "").strip()
    b = str(ts_b or "").strip()
    if not a or not b:
        return 0
    ta = _ans_ts_sec(a)
    tb = _ans_ts_sec(b)
    if ta is not None and tb is not None:
        if ta < tb:
            return -1
        if ta > tb:
            return 1
        return 0
    if a < b:
        return -1
    if a > b:
        return 1
    return 0


def _ans_content_key(rec):
    if not isinstance(rec, dict):
        return ("", "", (), ())
    exc = tuple(str(x).strip() for x in rec.get("except", []) if str(x).strip()) if isinstance(rec.get("except"), list) else ()
    att = tuple(str(x).strip() for x in rec.get("attachments", []) if str(x).strip()) if isinstance(rec.get("attachments"), list) else ()
    return (str(rec.get("choice") or "").strip(), str(rec.get("note") or ""), exc, att)


def _ans_conflict_entry(rec, *, source="draft"):
    r = rec if isinstance(rec, dict) else {}
    return {
        "source": str(source),
        "ts": str(r.get("ts") or ""),
        "sub": str(r.get("sub") or ""),
        "base_ts": str(r.get("base_ts") or ""),
        "choice": str(r.get("choice") or ""),
        "note": str(r.get("note") or ""),
        "except": list(r.get("except")) if isinstance(r.get("except"), list) else [],
    }


def _merge_conflict_version(holder_rec, entry):
    if not isinstance(holder_rec, dict) or not isinstance(entry, dict):
        return
    existing = holder_rec.get("conflicts")
    if not isinstance(existing, list):
        existing = []
        holder_rec["conflicts"] = existing
    sig = (
        entry.get("source"),
        entry.get("ts"),
        entry.get("choice"),
        entry.get("note"),
        tuple(entry.get("except") or ()),
    )
    for item in existing:
        if isinstance(item, dict) and (
            item.get("source"),
            item.get("ts"),
            item.get("choice"),
            item.get("note"),
            tuple(item.get("except") or ()),
        ) == sig:
            return
    existing.append(entry)


# send37: isolate handled_in_chat old drafts
def _is_handled_old_draft(rec):
    return (
        isinstance(rec, dict)
        and bool(rec.get("handled_in_chat"))
        and not rec.get("queued")
        and not rec.get("sub")
    )


def _should_isolate_handled_draft(existing_d, req_q, req_ts, old_official):
    """已核销(handled_in_chat)旧稿在无新正式答复时，不得挡住同卡新问题(不同 q 且非更旧时间戳)的自动保存或发送。"""
    if old_official or not _is_handled_old_draft(existing_d):
        return False
    ex_ts = str(existing_d.get("ts") or "").strip()
    new_ts = str(req_ts or "").strip()
    if not _ans_ts_sec(new_ts) or (ex_ts and _ts_compare(new_ts, ex_ts) <= 0):
        return False
    try:
        reviewed = float(existing_d.get("reviewed_at") or 0)
        if reviewed > 1e11:
            reviewed /= 1000
    except (ValueError, TypeError):
        return False
    if _ans_ts_sec(new_ts) <= reviewed or any(
            (_ans_ts_sec(entry.get("ts")) or 0) > reviewed
            for entry in existing_d.get("conflicts") or [] if isinstance(entry, dict)):
        # Previously persisted UI flags must not hide edits made after review.
        return False
    ex_q = str(existing_d.get("q") or "").strip()
    new_q = str(req_q or "").strip()
    if not new_q:
        return False
    return new_q != ex_q


def _ans_split(ans, pm):
    fresh, prev = {}, {}
    for k, v in (ans or {}).items():
        (prev if _ans_is_prev(v, pm) else fresh)[k] = v
    return fresh, prev


def _ans_is_submitted(rec, pm=None):
    """记录是否已明确提交(有效 sub >= 有效 ts)且不是方案页上一版旧答复。"""
    if not isinstance(rec, dict) or _ans_is_prev(rec, pm):
        return False
    raw_sub = rec.get("sub")
    if not isinstance(raw_sub, str) or not raw_sub.strip():
        return False
    sub = _ans_ts_sec(raw_sub)
    if sub is None:
        return False
    raw_ts = rec.get("ts")
    if raw_ts is not None and str(raw_ts).strip():
        if not isinstance(raw_ts, str):
            return False
        ts = _ans_ts_sec(raw_ts)
        if ts is None:
            return False
        return sub >= ts
    return True


def _official_board_answers(ans, pm):
    """方案页(pm is not None)保持原有 fresh/prev 拆分；状态板页(pm is None)仅返回正式已提交记录。"""
    if pm is not None:
        return _ans_split(ans, pm)
    official = {}
    for k, v in (ans or {}).items():
        if not isinstance(v, dict):
            continue
        if ANNO_ID.fullmatch(str(k)) or _ans_is_submitted(v, None) or bool(v.get("copied")):
            official[k] = v
    return official, {}


_LEGACY_MACHINE_CARD_RE = re.compile(
    r"^(?:stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)"
)


def _extract_html_attr(tag, name):
    import html as _h
    m = re.search(rf'\b{re.escape(name)}\s*=\s*"([^"]*)"', tag)
    if not m:
        m = re.search(rf"\b{re.escape(name)}\s*=\s*'([^']*)'", tag)
    return _h.unescape(m.group(1)).strip() if m else ""


def _inspect_board_live_cards(page_name, web_root=None):
    """只读解析单块状态板当前在板卡集合（含可选 data-since），返回 (has_board_file, {card_id: {since}})。"""
    import urllib.parse
    pg = os.path.basename(urllib.parse.unquote(str(page_name or ""))).strip()
    if not pg or pg.startswith(".") or "/" in pg or "\\" in pg or ".." in pg:
        return False, {}
    wroot = web_root or ROOT
    cand = os.path.join(wroot, pg)
    try:
        if os.path.islink(cand):
            return False, {}
        real_base = os.path.realpath(wroot)
        real_cand = os.path.realpath(cand)
        if os.path.commonpath([real_base, real_cand]) != real_base or not os.path.isfile(real_cand):
            return False, {}
        src = BP.read_board_snapshot(real_cand, errors="replace")
    except (OSError, ValueError):
        return False, {}

    live = {}
    # 1) 标准状态板：解析「要你的」区在板卡（同时兼容单/双引号 class）
    has_yours_zone = False
    if _orphan_drafts is not None:
        try:
            parsed = _orphan_drafts._parse_live_yours_cards(src)
            if parsed:
                has_yours_zone = True
                for cid in parsed:
                    live[cid] = {"since": None}
        except Exception:
            pass

    if not has_yours_zone:
        zone_re = re.compile(
            r'<(?:section|div|header)\b[^>]*\bclass=["\'][^"\']*\b(?:zone|sec|b-zone)\b[^"\']*["\'][^>]*>[\s\S]*?</(?:section|div|header)>'
        )
        zones = list(zone_re.finditer(src))
        yours_span = None
        for idx, zm in enumerate(zones):
            h2m = re.search(r"<h2\b[^>]*>([\s\S]*?)</h2>", zm.group(0))
            if h2m and "要你的" in re.sub(r"<[^>]+>", " ", h2m.group(1)):
                has_yours_zone = True
                start = zm.end()
                end = zones[idx + 1].start() if idx + 1 < len(zones) else len(src)
                yours_span = src[start:end]
                break
        if yours_span:
            for cm in re.finditer(r'(<article\b[^>]*\bclass=["\'][^"\']*\bcard\b[^"\']*["\'][^>]*>)([\s\S]*?)</article>', yours_span):
                tag, body = cm.group(1), cm.group(2)
                ack = _extract_html_attr(tag, "data-ack")
                if not ack or _LEGACY_MACHINE_CARD_RE.match(ack):
                    continue
                if _extract_html_attr(tag, "data-proj-page") or _extract_html_attr(tag, "data-proj-from"):
                    continue
                qm = re.search(r'<h2\b[^>]*\bclass=["\'][^"\']*\bq\b[^"\']*["\'][^>]*>([\s\S]*?)</h2>', body)
                q_text = re.sub(r"<[^>]+>", " ", qm.group(1)).strip() if qm else ""
                if re.search(r"没有(?:要|需要)你的|此刻没有", q_text):
                    continue
                live[ack] = {"since": _ans_ts_sec(_extract_html_attr(tag, "data-since"))}

    # 补充提取在板 <article class="card"> 的 data-since
    for cm in re.finditer(r'<article\b[^>]*\bclass=["\'][^"\']*\bcard\b[^"\']*["\'][^>]*>', src):
        tag = cm.group(0)
        ack = _extract_html_attr(tag, "data-ack")
        if not ack or _LEGACY_MACHINE_CARD_RE.match(ack):
            continue
        if _extract_html_attr(tag, "data-proj-page") or _extract_html_attr(tag, "data-proj-from"):
            continue
        if ack in live and live[ack].get("since") is None:
            since_val = _ans_ts_sec(_extract_html_attr(tag, "data-since"))
            if since_val is not None:
                live[ack]["since"] = since_val

    # 2) 兼容简化测试 HTML：<section class="yours">...</section> 内的 data-ack / data-id
    if not has_yours_zone:
        ym = re.search(r'<section\b[^>]*\bclass=["\'][^"\']*\byours\b[^"\']*["\'][^>]*>([\s\S]*?)</section>', src)
        if ym:
            yours_body = ym.group(1)
            for tm in re.finditer(r"<[A-Za-z][A-Za-z0-9_-]*\b[^>]*>", yours_body):
                tag = tm.group(0)
                cid = _extract_html_attr(tag, "data-ack") or _extract_html_attr(tag, "data-id")
                if not cid or _LEGACY_MACHINE_CARD_RE.match(cid):
                    continue
                if _extract_html_attr(tag, "data-proj-page") or _extract_html_attr(tag, "data-proj-from"):
                    continue
                since_val = _ans_ts_sec(_extract_html_attr(tag, "data-since"))
                live[cid] = {"since": since_val}

    return True, live


def _load_board_settled_info(page_name, ans_dir):
    """只读加载本板已消费/已结案/已确认补交记录，严格单板作用域，用于拦截过时或已核销旧稿回灌。"""
    import json, urllib.parse
    pg = os.path.basename(urllib.parse.unquote(str(page_name or ""))).strip()
    if not pg:
        return {}
    sdir = os.path.dirname(os.path.abspath(ans_dir))
    info = {}

    def _record(cid, rec, ts_candidates):
        if not cid:
            return
        slot = info.setdefault(cid, {"recs": [], "latest_ts": None})
        if isinstance(rec, dict):
            slot["recs"].append(rec)
        for raw_t in ts_candidates:
            t_sec = _ans_ts_sec(raw_t)
            if t_sec is not None and (slot["latest_ts"] is None or t_sec > slot["latest_ts"]):
                slot["latest_ts"] = t_sec

    def _iter_jsonl(path):
        try:
            with open(path, encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(entry, dict) and str(entry.get("page") or "") == pg:
                        yield entry
        except OSError:
            return

    for e in _iter_jsonl(os.path.join(sdir, "answers-consumed.jsonl")):
        cid = str(e.get("id") or "").strip()
        rec = e.get("rec") if isinstance(e.get("rec"), dict) else None
        _record(cid, rec, (e.get("dropped"), (rec or {}).get("ts"), (rec or {}).get("sub")))

    for e in _iter_jsonl(os.path.join(sdir, "answer-settlements.jsonl")):
        cid = str(e.get("id") or "").strip()
        rec = e.get("rec") if isinstance(e.get("rec"), dict) else None
        _record(cid, rec, (e.get("closed_at"), (rec or {}).get("ts"), (rec or {}).get("sub")))

    recov_raw = list(_iter_jsonl(os.path.join(sdir, "orphan-recoveries.jsonl")))
    if recov_raw:
        if _orphan_drafts is not None:
            collapsed = _orphan_drafts._collapse_recovery_entries(recov_raw)
            confirmed = [e for e in collapsed if _orphan_drafts._is_confirmed_recovery(e)]
        else:
            confirmed = [e for e in recov_raw if str(e.get("delivery_status") or "") in ("delivered", "")]
        for e in confirmed:
            cid = str(e.get("id") or "").strip()
            rec = e.get("rec") if isinstance(e.get("rec"), dict) else None
            _record(cid, rec, (e.get("recovered_at"), (rec or {}).get("ts"), (rec or {}).get("sub")))

    return info


_PRIOR_JSONL_CACHE = {}


def _read_jsonl_by_page_cached(path):
    """只读缓存 jsonl 按规范化单板名分组，文件 mtime/size 变动即刷新。"""
    import json, urllib.parse
    try:
        st = os.stat(path)
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        _PRIOR_JSONL_CACHE.pop(path, None)
        return {}
    cached = _PRIOR_JSONL_CACHE.get(path)
    if cached is not None and cached[0] == sig:
        return cached[1]
    by_page = {}
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                epg = os.path.basename(urllib.parse.unquote(str(entry.get("page") or ""))).strip()
                if epg:
                    by_page.setdefault(epg, []).append(entry)
    except OSError:
        _PRIOR_JSONL_CACHE.pop(path, None)
        return {}
    _PRIOR_JSONL_CACHE[path] = (sig, by_page)
    return by_page


def _load_board_prior_replies(page_name, ans_dir):
    """只读加载本板已消费/已结案的正式用户回复与同板换卡关系，严格单板作用域、无证据不猜接手。"""
    import urllib.parse
    pg = os.path.basename(urllib.parse.unquote(str(page_name or ""))).strip()
    if not pg or not ans_dir:
        return {}, {}
    # 每次轮询只返回当前板有明确引用的答复，不把整本历史发给浏览器。
    import html, re
    if pg in (".", "..") or not pg.endswith(".html"):
        return {}, {}
    try:
        with open(os.path.join(ROOT, pg), encoding="utf-8") as fh:
            markup = fh.read()
    except (OSError, UnicodeError):
        return {}, {}
    active = set(re.findall(r'<article\b[^>]*?\bdata-ack="([^"]+)"', markup))
    wanted = set(re.findall(r'\bdata-replaces="([^"]+)"', markup))
    for source in re.findall(r'\bdata-work-source="([^"]+)"', markup):
        board, sep, cid = html.unescape(source).rpartition("#")
        if sep and urllib.parse.unquote(board) in ("", pg):
            wanted.add(cid)
    if not active and not wanted:
        return {}, {}
    sdir = os.path.dirname(os.path.abspath(ans_dir))
    consumed_entries = _read_jsonl_by_page_cached(os.path.join(sdir, "answers-consumed.jsonl")).get(pg, ())
    settled_entries = _read_jsonl_by_page_cached(os.path.join(sdir, "answer-settlements.jsonl")).get(pg, ())

    def _clean_official(cid, rec):
        if not isinstance(rec, dict) or rec.get("source") == "test":
            return None
        if not _ans_is_submitted(rec, None):
            return None
        choice = str(rec.get("choice") or "").strip()
        if str(cid).startswith("row.") and choice == "没选":
            choice = ""
        note = str(rec.get("note") or "").strip()
        raw_exc = rec.get("except")
        exc = [str(x).strip() for x in raw_exc if str(x).strip()] if isinstance(raw_exc, list) else []
        if not (choice or note or exc):
            return None
        ts_str = str(rec.get("ts") or "").strip()
        sub_str = str(rec.get("sub") or "").strip()
        copied_str = str(rec.get("copied") or "").strip()
        reply_raw = rec.get("reply_at") or rec.get("replied") or ""
        if not reply_raw and isinstance(rec.get("reply"), str) and rec.get("reply").strip():
            reply_raw = "1"
        reply_str = str(reply_raw or "").strip()
        order_sec = _ans_ts_sec(sub_str) or _ans_ts_sec(ts_str) or _ans_ts_sec(copied_str) or 0.0
        return {
            "choice": choice,
            "note": note,
            "except": exc,
            "ts": ts_str,
            "sub": sub_str,
            "copied": copied_str,
            "reply_str": reply_str,
            "order_sec": order_sec,
            "sig": (choice, note, tuple(exc)),
        }

    replacements = {}
    for entry in consumed_entries:
        rep = entry.get("replaced_by")
        cid = str(entry.get("id") or "").strip()
        if isinstance(rep, str) and rep in active and cid and cid != rep:
            replacements[rep] = cid if replacements.get(rep, cid) == cid else None
    replacements = {k: v for k, v in replacements.items() if v}
    wanted.update(replacements.values())
    if not wanted:
        return {}, {}
    settled_entries = [e for e in settled_entries if str(e.get("id")) in wanted]
    consumed_entries = [e for e in consumed_entries if str(e.get("id")) in wanted]
    # 先索引同板结案证据（仅当与该回复同版本或同内容时才认已收口，避免拿旧结案冒充新回复已接手）
    settled_by_id = {}
    for e in settled_entries:
        cid = str(e.get("id") or "").strip()
        if not cid:
            continue
        rec = e.get("rec") if isinstance(e.get("rec"), dict) else None
        closed_at = str(e.get("closed_at") or "").strip()
        ev = e.get("evidence")
        has_ev = bool(closed_at or (isinstance(ev, dict) and any(ev.values())))
        if not has_ev:
            continue
        settled_by_id.setdefault(cid, []).append((rec, closed_at))

    def _find_settlement_at(cid, clean):
        for srec, closed_at in reversed(settled_by_id.get(cid, ())):
            if not isinstance(srec, dict):
                continue
            sc = _clean_official(cid, srec)
            if not sc:
                continue
            if sc["sub"] == clean["sub"] and sc["sig"] == clean["sig"]:
                return closed_at
        return None

    prior = {}
    def _consider(cid, rec, source, settled_at=None):
        clean = _clean_official(cid, rec)
        if not clean:
            return
        sat = settled_at if settled_at is not None else _find_settlement_at(cid, clean)
        if clean["reply_str"]:
            handoff = "replied"
            handoff_at = clean["reply_str"] if clean["reply_str"] != "1" else ""
        elif sat is not None:
            handoff = "settled"
            handoff_at = sat
        elif clean["copied"]:
            handoff = "copied"
            handoff_at = clean["copied"]
        else:
            handoff = "unknown"
            handoff_at = ""
        rank = {"replied": 3, "settled": 2, "copied": 1, "unknown": 0}[handoff]
        cand = {
            "choice": clean["choice"],
            "note": clean["note"],
            "except": clean["except"],
            "ts": clean["ts"],
            "sub": clean["sub"],
            "copied": clean["copied"],
            "handoff": handoff,
            "handoff_at": handoff_at,
            "source": source,
            "_order": clean["order_sec"],
            "_rank": rank,
        }
        cur = prior.get(cid)
        if cur is None or (cand["_order"], cand["_rank"]) >= (cur["_order"], cur["_rank"]):
            prior[cid] = cand

    for e in consumed_entries:
        cid = str(e.get("id") or "").strip()
        if not cid:
            continue
        rec = e.get("rec")
        if isinstance(rec, dict):
            _consider(cid, rec, "consumed")

    for e in settled_entries:
        cid = str(e.get("id") or "").strip()
        if not cid:
            continue
        rec = e.get("rec") if isinstance(e.get("rec"), dict) else None
        closed_at = str(e.get("closed_at") or "").strip()
        ev = e.get("evidence")
        has_ev = bool(closed_at or (isinstance(ev, dict) and any(ev.values())))
        if rec is not None and has_ev:
            _consider(cid, rec, "settlement", settled_at=closed_at)

    out_prior = {}
    for cid, item in prior.items():
        clean_item = {k: v for k, v in item.items() if not k.startswith("_")}
        if not clean_item["except"]:
            clean_item.pop("except", None)
        out_prior[cid] = clean_item
    return out_prior, replacements


def _merge_legacy_board_drafts(page_name, cur, drafts, pm, *, ans_dir=None, web_root=None):
    """状态板页(pm is None)将旧版 answers 中仍有效的未发在板答复/keep 回灌为未发草稿视图。

    护栏：
    - 独立方案页(pm is not None)直接原样返回 drafts；
    - 绝不假提交（不加 sub、queued=False）；
    - 无效时间、空内容、已离板、早于 data-since 或已核销/过时记录绝不回灌；
    - 若隔离 drafts 已有不同内容的新稿，保留新稿为主稿并将旧稿记入 conflicts 保全两版。
    """
    merged = {k: (dict(v) if isinstance(v, dict) else v) for k, v in (drafts or {}).items()}
    for item in merged.values():
        if isinstance(item, dict) and item.get("handled_in_chat"):
            # A former conflict response persisted the read-only review flag.
            try:
                cutoff = float(item.get("reviewed_at") or 0)
                if cutoff > 1e11:
                    cutoff /= 1000
                if any((_ans_ts_sec(v.get("ts")) or 0) > cutoff for v in [item] + (item.get("conflicts") or [])):
                    item.pop("handled_in_chat", None)
                    item.pop("reviewed_at", None)
            except (TypeError, ValueError, AttributeError):
                item.pop("handled_in_chat", None)
    # An owner can acknowledge an exact draft snapshot handled in chat. Keep
    # the full history on disk. A single edit invalidates this presentation flag.
    if pm is None and ans_dir and merged:
        import hashlib, json
        try:
            with open(os.path.join(os.path.dirname(ans_dir), "draft-review-index.json"), encoding="utf-8") as stream:
                reviews = json.load(stream).get(page_name, {})
            for cid, proof in reviews.items():
                item = merged.get(cid)
                if (isinstance(item, dict) and not item.get("queued") and not item.get("sub")
                        and proof.get("proof") and proof.get("sha256") == hashlib.sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()):
                    item["handled_in_chat"] = True
                    item["reviewed_at"] = proof.get("reviewed_at", 0)
        except (OSError, ValueError, AttributeError, TypeError):
            pass
    legacy_only_ids = set()
    if pm is not None or not isinstance(cur, dict) or not cur:
        return merged, legacy_only_ids

    candidates = []
    for k, v in cur.items():
        sk = str(k)
        if not isinstance(v, dict):
            continue
        if ANNO_ID.fullmatch(sk) or _ans_is_submitted(v, None) or bool(v.get("copied")):
            continue
        if _LEGACY_MACHINE_CARD_RE.match(sk):
            continue
        candidates.append((sk, v))

    if not candidates:
        return merged, legacy_only_ids

    has_board_file, live_cards = _inspect_board_live_cards(page_name, web_root=web_root)
    settled_info = _load_board_settled_info(page_name, ans_dir) if ans_dir else {}

    for sk, v in candidates:
        choice = str(v.get("choice") or "")
        note = str(v.get("note") or "")
        exc = [str(x).strip() for x in v["except"] if str(x).strip()] if isinstance(v.get("except"), list) else []
        if not choice.strip() and not note.strip() and not exc:
            continue

        raw_ts = v.get("ts")
        ts_str = raw_ts.strip() if isinstance(raw_ts, str) else ""
        ts_sec = _ans_ts_sec(ts_str) if ts_str else None
        # 非空但无效的时间戳绝不回灌/不授权
        if raw_ts is not None and str(raw_ts).strip() and ts_sec is None:
            continue

        # 离板答复不回灌
        if has_board_file and sk not in live_cards:
            continue

        # 在板卡若带 data-since 且旧稿早于建卡时间（过时），不回灌
        if has_board_file and sk in live_cards:
            card_since = live_cards[sk].get("since")
            if card_since is not None and ts_sec is not None and ts_sec < card_since - 2:
                continue

        # 已核销/过时答复不回灌
        s_slot = settled_info.get(sk)
        if s_slot is not None:
            if not has_board_file:
                continue
            cand_key = _ans_content_key(v)
            if any(_ans_content_key(sr) == cand_key for sr in s_slot["recs"]):
                continue
            if ts_sec is not None and s_slot["latest_ts"] is not None and ts_sec <= s_slot["latest_ts"]:
                continue

        # 构造标准未发草稿（绝不带 sub/keep，queued 固定 False）
        base_ts = ""
        if isinstance(v.get("history"), list) and v["history"]:
            last_h = v["history"][-1]
            if isinstance(last_h, dict) and _ans_is_submitted(last_h, None):
                base_ts = str(last_h.get("ts") or "").strip()
        legacy_d = {
            "q": str(v.get("q") or ""),
            "choice": choice,
            "note": note,
            "ts": ts_str,
            "base_ts": base_ts,
            "queued": False,
        }
        if exc:
            legacy_d["except"] = exc
        if isinstance(v.get("attachments"), list):
            atts = [str(x).strip() for x in v["attachments"] if str(x).strip()]
            if atts:
                legacy_d["attachments"] = atts
        if v.get("sug"):
            legacy_d["sug"] = str(v["sug"])
        if v.get("source"):
            legacy_d["source"] = str(v["source"])

        existing = merged.get(sk)
        if not isinstance(existing, dict):
            merged[sk] = legacy_d
            legacy_only_ids.add(sk)
        elif _ans_content_key(existing) != _ans_content_key(legacy_d):
            # 旧稿与新稿不同：保留新稿为主稿，并将旧稿记入 conflicts 保全两版
            ex_copy = dict(existing)
            if isinstance(existing.get("conflicts"), list):
                ex_copy["conflicts"] = list(existing["conflicts"])
            _merge_conflict_version(ex_copy, _ans_conflict_entry(legacy_d, source="legacy"))
            merged[sk] = ex_copy

    return merged, legacy_only_ids


def _ans_history_entry(rec, *, raw_note=None, append=False):
    """构造单次实际提交的可追溯历史项（仅存本次实际提交，不存嵌套全文快照）。"""
    entry = {
        "choice": str(rec.get("choice") or ""),
        "note": str(rec.get("note") or "") if raw_note is None else str(raw_note),
        "ts": str(rec.get("ts") or ""),
        "sub": str(rec.get("sub") or ""),
    }
    if append:
        entry["append"] = True
    if isinstance(rec.get("except"), list):
        entry["except"] = list(rec["except"])
    if rec.get("source"):
        entry["source"] = str(rec["source"])
    return entry


def _ans_clean_history_item(item):
    """清洗历史项，确保不含嵌套 history 或全文快照字段。"""
    entry = {
        "choice": str(item.get("choice") or ""),
        "note": str(item.get("note") or ""),
        "ts": str(item.get("ts") or ""),
        "sub": str(item.get("sub") or ""),
    }
    if item.get("append") is True:
        entry["append"] = True
    if isinstance(item.get("except"), list):
        entry["except"] = list(item["except"])
    if item.get("source"):
        entry["source"] = str(item["source"])
    return entry


def _ans_prior_history(old, pm=None):
    """取出旧记录中有效的已提交历史（方案页换版后的旧答复不继承；不设截断上限）。"""
    if not isinstance(old, dict) or _ans_is_prev(old, pm):
        return []
    raw = old.get("history")
    hist = [
        _ans_clean_history_item(item)
        for item in raw
        if isinstance(item, dict) and not _ans_is_prev(item, pm)
    ] if isinstance(raw, list) else []
    if not hist and (_ans_is_submitted(old, pm) or bool(old.get("copied"))):
        hist = [_ans_history_entry(old)]
    return hist


def _ans_effective_note_from_history(hist):
    """由去重提交历史重建当前有效正文，不依赖嵌套全文快照。"""
    eff = ""
    prev_slot = None
    for item in hist:
        slot = (
            str(item.get("choice") or "").strip(),
            item.get("except") if isinstance(item.get("except"), list) else None,
        )
        note = str(item.get("note") or "")
        if item.get("append") is True and prev_slot == slot:
            if note.strip():
                eff = (eff.strip() + "\n" + note.strip()) if eff.strip() else note.strip()
        else:
            eff = note
        prev_slot = slot
    return eff


def _ans_commit_submission(rec, prior_hist, *, append=False):
    """在明确提交时维护去重提交历史；仅当显式 append=True 时按换行追加，绝不凭猜测拼接更正。"""
    raw_note = str(rec.get("note") or "")
    choice = str(rec.get("choice") or "")
    exc = rec.get("except") if isinstance(rec.get("except"), list) else None
    ts = str(rec.get("ts") or "")
    hist = [_ans_clean_history_item(item) for item in (prior_hist or []) if isinstance(item, dict)]

    if hist:
        last = hist[-1]
        last_choice = str(last.get("choice") or "")
        last_exc = last.get("except") if isinstance(last.get("except"), list) else None
        last_note = str(last.get("note") or "")
        prev_eff = _ans_effective_note_from_history(hist)
        same_slot = (choice.strip() == last_choice.strip() and exc == last_exc)

        matched_exact = bool(ts) and any(
            str(h.get("ts") or "") == ts
            and str(h.get("choice") or "").strip() == choice.strip()
            and (h.get("except") if isinstance(h.get("except"), list) else None) == exc
            and str(h.get("note") or "").strip() == raw_note.strip()
            and (h.get("append") is True) == bool(append)
            for h in hist
        )
        dup_last = same_slot and (
            (append and (not raw_note.strip() or raw_note.strip() == last_note.strip()))
            or (not append and raw_note.strip() == prev_eff.strip())
        )
        if matched_exact or dup_last:
            rec["note"] = prev_eff
            if last.get("ts") and last.get("sub"):
                rec["ts"] = str(last["ts"])
                rec["sub"] = str(last["sub"])
            rec["history"] = hist
            return

        if append and same_slot:
            delta = raw_note.strip()
            rec["note"] = (prev_eff.strip() + "\n" + delta) if prev_eff.strip() else delta
            hist.append(_ans_history_entry(rec, raw_note=delta, append=True))
            rec["history"] = hist
            return

    hist.append(_ans_history_entry(rec, raw_note=raw_note, append=False))
    rec["history"] = hist


_STATIC_IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico", ".bmp",
})



def _static_image_etag(st):
    """Strong ETag combining nanosecond mtime, byte size, and inode so same-second overwrites never hit stale 304."""
    return f'"{st.st_mtime_ns:x}-{st.st_size:x}-{st.st_ino:x}-{st.st_ctime_ns:x}"'


def _if_none_match_matches(header_val, etag):
    if not header_val:
        return False
    for raw_tok in header_val.split(","):
        tok = raw_tok.strip()
        if not tok:
            continue
        if tok == "*":
            return True
        if tok.startswith("W/") or tok.startswith("w/"):
            tok = tok[2:].strip()
        if tok == etag:
            return True
    return False


class Handler(http.server.SimpleHTTPRequestHandler):
    # 实测: e7a632106 本线复现修复后5个半开连接不妨碍200响应，约11秒被主动断开；超时设10秒。
    timeout = 10   # 秒;半开连接 10 s 内不发完请求行就断,不占线程也不占别人

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def guess_type(self, path):
        t = super().guess_type(path)
        # 文本类一律显式声明 utf-8;二进制原样
        if isinstance(t, str) and t.startswith(("text/", "application/javascript")) \
           and "charset" not in t:
            return t + "; charset=utf-8"
        return t

    def end_headers(self):
        # 板与动态接口不许缓存(no-store);仅静态图片通过 _cache_control_once="no-cache"+强 ETag 协商复用
        cc = getattr(self, "_cache_control_once", None)
        self._cache_control_once = None
        self.send_header("Cache-Control", cc or "no-store, must-revalidate")
        super().end_headers()

    def _safe_static_path(self, raw_url_path):
        """校验静态文件路径无穿越/空字节/反斜杠且 realpath 不越出 self.directory。"""
        import urllib.parse
        raw_only = urllib.parse.urlsplit(raw_url_path or "").path
        unquoted = urllib.parse.unquote(raw_only)
        if "\x00" in raw_only or "\x00" in unquoted or "\\" in unquoted:
            return None
        if any(seg == ".." for seg in unquoted.split("/")):
            return None
        path = self.translate_path(raw_url_path)
        real_root = os.path.realpath(self.directory)
        real_path = os.path.realpath(path)
        try:
            if os.path.commonpath([real_root, real_path]) != real_root:
                return None
        except ValueError:
            return None
        return real_path

    def _send_image_head(self, real_path, ctype, *, missing_json=False):
        """静态图片统一协商头: Cache-Control: no-cache + 强 ETag(mtime_ns+size+ino) + 304 零正文复用。"""
        import stat
        try:
            f = open(real_path, "rb")
        except OSError:
            if missing_json:
                self._send_bytes(404, b'{"error":"not found"}')
            else:
                self.send_error(404, "File not found")
            return None
        try:
            fs = os.fstat(f.fileno())
            if not stat.S_ISREG(fs.st_mode):
                f.close()
                if missing_json:
                    self._send_bytes(404, b'{"error":"not found"}')
                else:
                    self.send_error(404, "File not found")
                return None
            etag = _static_image_etag(fs)
            last_mod = self.date_time_string(fs.st_mtime)
            inm = self.headers.get("If-None-Match")
            if inm is not None:
                not_modified = _if_none_match_matches(inm, etag)
            else:
                not_modified = False
            if not_modified:
                f.close()
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Last-Modified", last_mod)
                self.send_header("X-Content-Type-Options", "nosniff")
                self._cache_control_once = "private, no-cache"
                self.end_headers()
                return None
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(fs.st_size))
            self.send_header("ETag", etag)
            self.send_header("Last-Modified", last_mod)
            self.send_header("X-Content-Type-Options", "nosniff")
            self._cache_control_once = "private, no-cache"
            self.end_headers()
            return f
        except Exception:
            f.close()
            raise

    def send_head(self):
        import urllib.parse
        raw_only = urllib.parse.urlsplit(self.path or "").path
        if not raw_only.startswith("/proposals/_images/"):
            return super().send_head()
        real_path = self._safe_static_path(self.path)
        if real_path is None:
            self.send_error(403, "Forbidden")
            return None
        if not raw_only.endswith("/") and not os.path.isdir(real_path):
            ext = os.path.splitext(real_path)[1].lower()
            if ext in _STATIC_IMAGE_EXTS:
                return self._send_image_head(real_path, self.guess_type(real_path))
        return super().send_head()

    def log_message(self, *a):
        pass          # 别把访问日志刷满

    # ⭐ 0907(负责人:「一休眠回来板就没了,你得彻底解决」):记下**每块板最近一次被面板拉取的时间**。
    #   面板里的板每 15–60 秒会自己回来拉一次(kit.js 的 reloadIfChanged / _peers.json)⇒
    #   「某块板超过 3 分钟没被拉过」= 没有任何面板在显示它。这是机器能判「面板死了」的唯一抓手,
    #   下游 `~/.claude/hooks/board-pane-check.js` 靠它在每轮开头逼 session 先送板,不再靠「记得重开」那条提醒。
    #   ⚠ 零行为改变:只写一个小 json,写失败静默;不影响响应。
    # ⭐ 0907 负责人:「我明确点了已读的事项,为什么你更新完以后又蹦出来了?…每次都重新刷新出来,会越攒越多,
    #   长到彻底腐烂。」实测:面板里 7 块板的 localStorage rack **全是 {}**(含他点过已读的那块)。
    #   来源没抓死(桌面端回收面板 / 换 webview),但结论是一样的:**已读的真相不能只活在浏览器里**。
    #   ⇒ 伺服端存一份:GET /_ack?board=<slug> 读,POST 同 URL 整份替换。只绑回环,文件在 ~/.status-board/board-server/acks/。
    ACK_DIR = BP.state("board-server", "acks")   # ⛔ 0918 起不写死绝对路径(#4949)

    def _ack_path(self):
        import re, urllib.parse
        q = urllib.parse.urlparse(self.path)
        if q.path != "/_ack":
            return None
        slug = (urllib.parse.parse_qs(q.query).get("board") or [""])[0]
        if not re.fullmatch(r"[A-Za-z0-9%._~-]{1,240}", slug):
            return ""            # 有 /_ack 但 slug 不合法 ⇒ 400,不当成普通文件去找
        return os.path.join(self.ACK_DIR, slug + ".json")

    # ⭐ 1006 负责人:「点了当场记到板上,这个我觉得是 OK 的」。周检 398 条里头号毛病是「他答了,板还挂着」(13 条),
    #   而 0930 把 AI 改板降成一行命令之后比例没变 ⇒ 板得不靠 AI 也能跟上他的回答:他在卡 / 方案页上一点,这里当场记下。
    #   GET  /_answers?page=<页面文件名>   → {"answers": {<题 id>: {q, choice, note, ts[, copied]}}}
    #   POST /_answer  {page, id, q, choice, note, ts}  记一条(同 id 覆盖);{page, id, clear:true} 撤回;
    #                  {page, copied:[id…], ts}          标「这几条他已复制去粘给那条线」。
    #   ⛔ 只记,不发任何消息:把答复交给那条线必须是他手动粘、能攒着一批一起回(负责人同日原话:「自动去发肯定是有问题的」)。
    ANS_DIR = BP.state("board-server", "answers")

    def _drafts_dir(self):
        # 草稿严格隔离在非 answers 目录，避免任何消费者把草稿误当正式 answers。
        return os.path.join(os.path.dirname(os.path.abspath(self.ANS_DIR)), "drafts")

    def _ans_file(self, page):
        n = BP.answers_file_name(page)        # 1115 大扫除 C4:算法只在 board_paths 一份(board.py _answers_file 用同一个)
        return os.path.join(self.ANS_DIR, n) if n else None

    def _drafts_file(self, page):
        n = BP.answers_file_name(page)
        return os.path.join(self._drafts_dir(), n) if n else None

    def _handled_drafts_archive_dir(self):
        return os.path.join(os.path.dirname(os.path.abspath(self.ANS_DIR)), "drafts-handled-archive")

    def _handled_drafts_archive_file(self, page):
        n = BP.answers_file_name(page)
        return os.path.join(self._handled_drafts_archive_dir(), n) if n else None

    def _archive_handled_draft(self, page, k, existing_d, json):
        af = self._handled_drafts_archive_file(page)
        if not af or not isinstance(existing_d, dict):
            return
        import copy
        arch = self._drafts_load(af, json)
        bucket = arch.get(k)
        if not isinstance(bucket, list):
            bucket = []
            arch[k] = bucket
        snap = copy.deepcopy(existing_d)
        if snap in bucket:
            return
        bucket.append(snap)
        self._atomic_save_json(af, arch, json)

    @contextlib.contextmanager
    def _state_lock(self):
        lock_dir = os.path.dirname(os.path.abspath(self.ANS_DIR))
        os.makedirs(lock_dir, exist_ok=True)
        lock_path = os.path.join(lock_dir, ".answers-drafts.lock")
        with _ACK_LOCK:
            fh = open(lock_path, "a+", encoding="utf-8")
            try:
                if fcntl is not None:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
                yield
            finally:
                try:
                    if fcntl is not None:
                        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                finally:
                    fh.close()

    def _atomic_save_json(self, path, payload, json):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, path)
        except Exception:
            try:
                if os.path.exists(tmp):
                    os.unlink(tmp)
            except OSError:
                pass
            raise

    def _ans_load(self, f, json):
        try:
            with open(f, encoding="utf-8") as fh:
                d = json.load(fh)
        except FileNotFoundError:
            return {}
        if not isinstance(d, dict):
            raise ValueError("答案文件应为 JSON 对象")
        return d

    def _drafts_load(self, df, json):
        if not df:
            return {}
        try:
            with open(df, encoding="utf-8") as fh:
                d = json.load(fh)
        except FileNotFoundError:
            return {}
        if not isinstance(d, dict):
            raise ValueError("草稿文件应为 JSON 对象")
        return d

    def _ans_error(self, f, exc):
        import errno as _errno
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)) or (
            getattr(exc, "errno", None) in (_errno.EPIPE, _errno.ECONNRESET, _errno.ECONNABORTED)
        ):
            return
        name = os.path.basename(f)
        _server_log("答案文件操作失败 %s: %s" % (name, exc))
        _ANSWER_ERRORS.add(name)
        try:
            return self._send_bytes(500, '{"error":"这次回答没存上，请稍后再点一次"}'.encode("utf-8"))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return

    def _ans_get(self):
        import json, urllib.parse
        q = urllib.parse.urlparse(self.path)
        raw_page = (urllib.parse.parse_qs(q.query).get("page") or [""])[0]
        f = self._ans_file(raw_page)
        df = self._drafts_file(raw_page)
        if f is None:
            return self._send_bytes(400, b'{"error":"bad page"}')
        pm = _page_mtime(raw_page)
        try:
            with self._state_lock():
                cur = self._ans_load(f, json)
                drafts = self._drafts_load(df, json)
            fresh, prev = _official_board_answers(cur, pm)
            eff_drafts, _ = _merge_legacy_board_drafts(raw_page, cur, drafts, pm, ans_dir=self.ANS_DIR, web_root=ROOT)
        except (OSError, ValueError) as exc:
            return self._ans_error(f, exc)
        out = {"answers": fresh, "drafts": eff_drafts}
        if pm is not None:
            out["mtime"] = int(pm * 1000)
        if prev:
            out["prev"] = prev
        if pm is None:
            prior_replies, card_replacements = _load_board_prior_replies(raw_page, self.ANS_DIR)
            if prior_replies:
                out["prior_replies"] = prior_replies
            if card_replacements:
                out["card_replacements"] = card_replacements
        return self._send_bytes(200, json.dumps(out, ensure_ascii=False).encode("utf-8"))

    def _pane_handoff_get(self):
        import json, urllib.parse
        q = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(q.query)
        board = (qs.get("board") or qs.get("page") or [""])[0]
        mark = (qs.get("s") or [""])[0]
        if not _head_board_ok(board):
            return self._send_bytes(400, b'{"error":"bad board"}')
        info = _pane_handoff_info(BP.state("board-server", HEAD_SESSIONS_FILE), board, mark)
        return self._send_bytes(200, json.dumps(info, ensure_ascii=False).encode("utf-8"))


    def _ans_post(self, data, json):
        f = self._ans_file(data.get("page"))
        if f is None:
            return self._send_bytes(400, b'{"error":"bad page"}')
        if "orphan_check" in data or "orphan_recover" in data or "orphan_discard_unpicked" in data or "orphan_lookup" in data:
            if _orphan_drafts is None:
                return self._send_bytes(503, b'{"error":"orphan draft module unavailable"}')
            raw_page = data.get("page")
            if _orphan_drafts.canonical_page(raw_page) is None:
                return self._send_bytes(400, b'{"error":"bad page"}')
            if "orphan_lookup" in data:
                lk = data.get("orphan_lookup")
                if not isinstance(lk, dict):
                    return self._send_bytes(400, b'{"error":"bad orphan_lookup"}')
            elif "orphan_check" in data:
                if not isinstance(data.get("orphan_check"), list):
                    return self._send_bytes(400, b'{"error":"bad orphan_check"}')
            else:
                rec_items = data.get("orphan_recover")
                disc_ids = data.get("orphan_discard_unpicked")
                if rec_items is not None and not isinstance(rec_items, list):
                    return self._send_bytes(400, b'{"error":"bad orphan_recover"}')
                if disc_ids is not None and not isinstance(disc_ids, list):
                    return self._send_bytes(400, b'{"error":"bad orphan_discard_unpicked"}')
            try:
                if "orphan_lookup" in data:
                    res = _orphan_drafts.lookup_page_recoveries(
                        raw_page,
                        recovery_id=lk.get("recovery_id") or None,
                        card_id=lk.get("id") or None,
                        ans_dir=self.ANS_DIR,
                        include_unconfirmed=bool(lk.get("include_unconfirmed")),
                    )
                    status_code = 200
                elif "orphan_check" in data:
                    res = _orphan_drafts.reconcile_page_drafts(
                        raw_page,
                        data["orphan_check"],
                        ans_dir=self.ANS_DIR,
                        web_root=ROOT,
                        include_server_unpicked=bool(data.get("include_server_unpicked", True)),
                    )
                    status_code = 200
                else:
                    res = _orphan_drafts.recover_page_drafts(
                        raw_page,
                        rec_items or [],
                        ans_dir=self.ANS_DIR,
                        web_root=ROOT,
                        discard_unpicked_ids=disc_ids,
                    )
                    any_ok = (
                        bool(res.get("ok"))
                        or any(isinstance(r, dict) and r.get("ok") for r in (res.get("results") or []))
                        or bool(res.get("discarded"))
                    )
                    status_code = 200 if any_ok else 503
            except ValueError as exc:
                return self._send_bytes(400, json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8"))
            except OSError as exc:
                return self._ans_error(f, exc)
            return self._send_bytes(status_code, json.dumps(res, ensure_ascii=False).encode("utf-8"))
        def as_text(value):
            return str(value) if value is not None else ""

        def cut(value, size):
            return as_text(value)[:size]

        for field in ("ts", "sub", "keep", "base_ts", "draft_ts"):
            # 依据: 答案历史时间戳接口沿用 40 字符边界，足够带小数秒和偏移量的 ISO 时间。
            if len(as_text(data.get(field))) > 40:
                return self._send_bytes(400, json.dumps({"error": f"时间戳 {field} 超过 40 字符，本次未保存"},
                                                       ensure_ascii=False).encode("utf-8"))
        raw_intent = data.get("intent")
        if raw_intent is not None:
            if not isinstance(raw_intent, str) or raw_intent not in _VALID_INTENTS:
                return self._send_bytes(400, b'{"error":"bad intent"}')
        intent = raw_intent

        raw_page = data.get("page")
        df = self._drafts_file(raw_page)
        # 生产叫醒按单条答案的 source 排除测试，与 board.py _answers_save 一致。
        test_source = data.get("test_source") is True
        pm = _page_mtime(raw_page)

        # ── 分支 A: 独立方案页(/proposals/*.html, pm is not None)且未传 intent → 保留原逻辑不变 ──
        if pm is not None and intent is None:
            with self._state_lock():
                try:
                    cur = self._ans_load(f, json)
                    drafts = self._drafts_load(df, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
                if isinstance(data.get("submit"), list):
                    now = _now_iso_utc()
                    n_sub = 0
                    for k in data["submit"]:
                        if isinstance(cur.get(str(k)), dict):
                            if not ANNO_ID.fullmatch(str(k)):
                                if _ans_is_submitted(cur[str(k)], pm):
                                    cur[str(k)].pop("append", None)
                                    if not cur[str(k)].get("history"):
                                        cur[str(k)]["history"] = _ans_prior_history(cur[str(k)], pm)
                                    if test_source:
                                        cur[str(k)]["source"] = "test"
                                else:
                                    prior_hist = _ans_prior_history(cur[str(k)], pm)
                                    rec_append = cur[str(k)].pop("append", False) is True
                                    cur[str(k)]["sub"] = now
                                    if test_source:
                                        cur[str(k)]["source"] = "test"
                                    _ans_commit_submission(cur[str(k)], prior_hist, append=rec_append)
                            n_sub += 1
                elif isinstance(data.get("copied"), list):
                    for k in data["copied"]:
                        if isinstance(cur.get(str(k)), dict):
                            cur[str(k)]["copied"] = as_text(data.get("ts"))
                            if test_source:
                                cur[str(k)]["source"] = "test"
                else:
                    k = as_text(data.get("id")).strip()
                    if not k:
                        return self._send_bytes(400, b'{"error":"no id"}')
                    if data.get("clear"):
                        cur.pop(k, None)
                    else:
                        old = cur.get(k)
                        annotation = ANNO_ID.fullmatch(k)
                        is_append = (not annotation) and (data.get("append") is True)
                        if annotation:
                            quote = as_text(data.get("quote")).strip()
                            if not quote or not as_text(data.get("note")).strip():
                                return self._send_bytes(400, b'{"error":"missing quote or note"}')
                        prior_hist = [] if annotation else _ans_prior_history(old, pm)
                        cur[k] = {"q": as_text(data.get("q")), "choice": as_text(data.get("choice")),
                                  "note": as_text(data.get("note")), "ts": as_text(data.get("ts"))}
                        if test_source:
                            cur[k]["source"] = "test"
                        if annotation:
                            cur[k].update(quote=quote, section=as_text(data.get("section")).strip())
                        if isinstance(data.get("except"), list):
                            cur[k]["except"] = [value for x in data["except"] if (value := as_text(x).strip())]
                        elif isinstance(old, dict) and isinstance(old.get("except"), list):
                            cur[k]["except"] = old["except"]
                        _sug = _ans_suggestion(raw_page, k) or (old.get("sug") if isinstance(old, dict) else "")
                        if _sug:
                            cur[k]["sug"] = _sug
                        if data.get("sub"):
                            cur[k]["sub"] = cut(data.get("sub"), 40)
                        if data.get("keep"):
                            cur[k]["keep"] = cut(data.get("keep"), 40)
                        elif (not is_append and isinstance(old, dict) and old.get("sub") and old.get("choice") == cur[k]["choice"]
                              and old.get("note") == cur[k]["note"] and old.get("except") == cur[k].get("except") and not _ans_is_prev(old, pm)):
                            cur[k]["ts"], cur[k]["sub"] = old.get("ts") or cur[k]["ts"], old["sub"]
                        if (not is_append and isinstance(old, dict) and old.get("keep") and not data.get("keep") and old.get("choice") == cur[k]["choice"]
                                and old.get("note") == cur[k]["note"] and old.get("except") == cur[k].get("except") and not _ans_is_prev(old, pm)):
                            cur[k]["ts"], cur[k]["keep"] = old.get("ts") or cur[k]["ts"], old["keep"]
                        if not annotation:
                            if _ans_is_submitted(cur[k], pm):
                                _ans_commit_submission(cur[k], prior_hist, append=is_append)
                            else:
                                if is_append:
                                    cur[k]["append"] = True
                                if prior_hist:
                                    cur[k]["history"] = prior_hist
                try:
                    self._atomic_save_json(f, cur, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
            if (isinstance(data.get("submit"), list) or data.get("clear") or data.get("sub")
                    or (data.get("id") and isinstance(cur.get(cut(data.get("id"), 80)), dict)
                        and cur[cut(data.get("id"), 80)].get("sub"))):
                _WAKE_EVENT.set()
            out = {"answers": _ans_split(cur, pm)[0], "drafts": drafts}
            if isinstance(data.get("submit"), list):
                out["submitted"] = n_sub
            return self._send_bytes(200, json.dumps(out, ensure_ascii=False).encode("utf-8"))

        # ── 分支 B: 状态板显式 intent (draft / queue / send / discard) 及旧页兼容护栏 ──
        # 严格校验状态板分支时间字段：非空但非有效 ISO 时间一律拒绝（绝不授权、绝不写入、绝不唤醒）
        for field in ("ts", "base_ts", "draft_ts"):
            raw_val = data.get(field)
            if raw_val is not None and raw_val != "":
                if not isinstance(raw_val, str) or _ans_ts_sec(raw_val) is None:
                    return self._send_bytes(400, json.dumps({
                        "ok": False,
                        "error": f"时间戳 {field} 无效，未保存",
                    }, ensure_ascii=False).encode("utf-8"))

        def _eff_drafts(cur_map, drafts_map):
            return _merge_legacy_board_drafts(raw_page, cur_map, drafts_map, pm, ans_dir=self.ANS_DIR, web_root=ROOT)

        def _drop_legacy_unsubmitted(cur_map, key):
            old_rec = cur_map.get(key)
            if not isinstance(old_rec, dict):
                return False
            if ANNO_ID.fullmatch(str(key)) or _ans_is_submitted(old_rec, pm) or bool(old_rec.get("copied")):
                return False
            cur_map.pop(key, None)
            return True

        def _build_draft_record(k, existing_d, official_old, queued_flag):
            rec_ts = cut(data.get("ts"), 40).strip() or _now_iso_utc()
            if "base_ts" in data:
                rec_base = cut(data.get("base_ts"), 40).strip()
            elif isinstance(official_old, dict) and _ans_is_submitted(official_old, pm):
                rec_base = as_text(official_old.get("ts")).strip()
            elif isinstance(existing_d, dict):
                rec_base = as_text(existing_d.get("base_ts")).strip()
            else:
                rec_base = ""
            rec = {
                "q": as_text(data.get("q")),
                "choice": as_text(data.get("choice")),
                "note": as_text(data.get("note")),
                "ts": rec_ts,
                "base_ts": rec_base,
                "queued": bool(queued_flag),
            }
            if test_source:
                rec["source"] = "test"
            if data.get("append") is True:
                rec["append"] = True
            if isinstance(data.get("except"), list):
                rec["except"] = [v for x in data["except"] if (v := as_text(x).strip())]
            elif isinstance(existing_d, dict) and isinstance(existing_d.get("except"), list):
                rec["except"] = list(existing_d["except"])
            elif isinstance(official_old, dict) and isinstance(official_old.get("except"), list):
                rec["except"] = list(official_old["except"])
            if isinstance(data.get("attachments"), list):
                rec["attachments"] = [v for x in data["attachments"] if (v := as_text(x).strip())]
            elif isinstance(existing_d, dict) and isinstance(existing_d.get("attachments"), list):
                rec["attachments"] = list(existing_d["attachments"])
            _sug = _ans_suggestion(raw_page, k) or (
                existing_d.get("sug") if isinstance(existing_d, dict) else ""
            ) or (official_old.get("sug") if isinstance(official_old, dict) else "")
            if _sug:
                rec["sug"] = _sug
            return rec

        # B1: 旧状态板页面未传 intent — 严禁自动提交/授权 keep/sub/submit/queued，兼容显式撤回 clear 与 copied
        if intent is None:
            with self._state_lock():
                try:
                    cur = self._ans_load(f, json)
                    drafts = self._drafts_load(df, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
                official = _official_board_answers(cur, pm)[0]
                eff_drafts, legacy_only_ids = _eff_drafts(cur, drafts)
                if isinstance(data.get("submit"), list):
                    return self._send_bytes(403, json.dumps({
                        "ok": False,
                        "unauthorized": True,
                        "error": "状态板旧页 submit 列表未授权，需显式 intent=send",
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                if isinstance(data.get("copied"), list):
                    changed = False
                    for k in data["copied"]:
                        sk = str(k)
                        if isinstance(cur.get(sk), dict) and _ans_is_submitted(cur[sk], pm):
                            cur[sk]["copied"] = as_text(data.get("ts"))
                            if test_source:
                                cur[sk]["source"] = "test"
                            changed = True
                    if changed:
                        try:
                            self._atomic_save_json(f, cur, json)
                        except (OSError, ValueError) as exc:
                            return self._ans_error(f, exc)
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "answers": _official_board_answers(cur, pm)[0],
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))
                k = as_text(data.get("id")).strip()
                if not k:
                    return self._send_bytes(400, b'{"error":"no id"}')
                if data.get("clear"):
                    had_official = k in cur and (ANNO_ID.fullmatch(k) or _ans_is_submitted(cur[k], pm))
                    ans_changed = cur.pop(k, None) is not None
                    draft_changed = drafts.pop(k, None) is not None
                    try:
                        if ans_changed:
                            self._atomic_save_json(f, cur, json)
                        if draft_changed:
                            self._atomic_save_json(df, drafts, json)
                    except (OSError, ValueError) as exc:
                        return self._ans_error(f, exc)
                    if had_official:
                        _WAKE_EVENT.set()
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "answers": _official_board_answers(cur, pm)[0],
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))
                if data.get("sub") or data.get("keep") or data.get("queued"):
                    return self._send_bytes(403, json.dumps({
                        "ok": False,
                        "unauthorized": True,
                        "error": "状态板旧页 keep/sub/queued 未授权，需显式 intent=send/queue",
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                if ANNO_ID.fullmatch(k):
                    quote = as_text(data.get("quote")).strip()
                    if not quote or not as_text(data.get("note")).strip():
                        return self._send_bytes(400, b'{"error":"missing quote or note"}')
                    cur[k] = {
                        "q": as_text(data.get("q")),
                        "choice": as_text(data.get("choice")),
                        "note": as_text(data.get("note")),
                        "ts": as_text(data.get("ts")),
                        "quote": quote,
                        "section": as_text(data.get("section")).strip(),
                    }
                    if test_source:
                        cur[k]["source"] = "test"
                    try:
                        self._atomic_save_json(f, cur, json)
                    except (OSError, ValueError) as exc:
                        return self._ans_error(f, exc)
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "answers": _official_board_answers(cur, pm)[0],
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))
                # 旧页普通保存：只落隔离草稿(queued=False)，绝不写正式 answers、绝不叫醒、绝不误清已有草稿
                existing_d = eff_drafts.get(k)
                cand_d = _build_draft_record(k, existing_d, cur.get(k), False)
                if not cand_d["choice"].strip() and not cand_d["note"].strip() and not cand_d.get("except"):
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "preserved": True,
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                if isinstance(existing_d, dict):
                    ex_ts = as_text(existing_d.get("ts")).strip()
                    if cand_d["ts"] == ex_ts and _ans_content_key(cand_d) == _ans_content_key(existing_d):
                        return self._send_bytes(200, json.dumps({
                            "ok": True,
                            "idempotent": True,
                            "answers": official,
                            "drafts": eff_drafts,
                        }, ensure_ascii=False).encode("utf-8"))
                    if ex_ts and _ts_compare(cand_d["ts"], ex_ts) < 0:
                        _merge_conflict_version(existing_d, _ans_conflict_entry(cand_d, source="legacy"))
                        drafts[k] = existing_d
                        try:
                            self._atomic_save_json(df, drafts, json)
                            if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                                self._atomic_save_json(f, cur, json)
                        except (OSError, ValueError) as exc:
                            return self._ans_error(df, exc)
                        eff_out, _ = _eff_drafts(cur, drafts)
                        return self._send_bytes(409, json.dumps({
                            "ok": False,
                            "conflict": True,
                            "stale_rejected": True,
                            "reason": "draft_conflict",
                            "preserved_ts": ex_ts,
                            "conflict_versions": [
                                _ans_conflict_entry(existing_d, source="draft"),
                                _ans_conflict_entry(cand_d, source="legacy"),
                            ],
                            "answers": official,
                            "drafts": eff_out,
                        }, ensure_ascii=False).encode("utf-8"))
                if isinstance(existing_d, dict) and isinstance(existing_d.get("conflicts"), list):
                    cand_d["conflicts"] = list(existing_d["conflicts"])
                drafts[k] = cand_d
                try:
                    self._atomic_save_json(df, drafts, json)
                    if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                        self._atomic_save_json(f, cur, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(df, exc)
                eff_out, _ = _eff_drafts(cur, drafts)
                return self._send_bytes(200, json.dumps({
                    "ok": True,
                    "answers": official,
                    "drafts": eff_out,
                }, ensure_ascii=False).encode("utf-8"))

        # B2-B4: 显式 intent 必须带单卡 id
        k = as_text(data.get("id")).strip()
        if not k:
            return self._send_bytes(400, b'{"error":"no id"}')

        # B2: intent == "draft" 或 "queue" — 仅写隔离草稿目录，绝不碰 answers、绝不触发通知
        if intent in ("draft", "queue"):
            with self._state_lock():
                try:
                    cur = self._ans_load(f, json)
                    drafts = self._drafts_load(df, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
                official = _official_board_answers(cur, pm)[0]
                eff_drafts, legacy_only_ids = _eff_drafts(cur, drafts)
                if data.get("sub") or data.get("keep") or isinstance(data.get("submit"), list):
                    return self._send_bytes(403, json.dumps({
                        "ok": False,
                        "unauthorized": True,
                        "error": "仅 intent=send 可授权提交，非 send 不得携带 sub/keep/submit",
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                existing_d = eff_drafts.get(k)
                old_official_b2 = isinstance(cur.get(k), dict) and _ans_is_submitted(cur.get(k), pm)
                req_ts_b2 = cut(data.get("ts"), 40).strip() or _now_iso_utc()
                if _should_isolate_handled_draft(existing_d, data.get("q"), req_ts_b2, old_official_b2):
                    try:
                        self._archive_handled_draft(raw_page, k, existing_d, json)
                    except (OSError, ValueError) as exc:
                        return self._ans_error(df, exc)
                    existing_d = None
                cand_d = _build_draft_record(k, existing_d, cur.get(k), intent == "queue")
                has_draft_ts = "draft_ts" in data
                req_draft_ts = cut(data.get("draft_ts"), 40).strip()
                if isinstance(existing_d, dict):
                    ex_ts = as_text(existing_d.get("ts")).strip()
                    same_content = (_ans_content_key(cand_d) == _ans_content_key(existing_d))
                    same_ts = (cand_d["ts"] == ex_ts)
                    if same_ts and same_content:
                        if bool(existing_d.get("queued")) == cand_d["queued"]:
                            return self._send_bytes(200, json.dumps({
                                "ok": True,
                                "idempotent": True,
                                "answers": official,
                                "drafts": eff_drafts,
                            }, ensure_ascii=False).encode("utf-8"))
                        if (not has_draft_ts) or req_draft_ts == ex_ts or req_draft_ts == "":
                            existing_d["queued"] = cand_d["queued"]
                            drafts[k] = existing_d
                            try:
                                self._atomic_save_json(df, drafts, json)
                                if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                                    self._atomic_save_json(f, cur, json)
                            except (OSError, ValueError) as exc:
                                return self._ans_error(df, exc)
                            eff_out, _ = _eff_drafts(cur, drafts)
                            return self._send_bytes(200, json.dumps({
                                "ok": True,
                                "answers": official,
                                "drafts": eff_out,
                            }, ensure_ascii=False).encode("utf-8"))
                    ts_older = bool(ex_ts and _ts_compare(cand_d["ts"], ex_ts) < 0)
                    draft_ts_mismatch = bool(has_draft_ts and req_draft_ts != ex_ts)
                    if ts_older or draft_ts_mismatch:
                        _merge_conflict_version(existing_d, _ans_conflict_entry(cand_d, source=intent))
                        drafts[k] = existing_d
                        try:
                            self._atomic_save_json(df, drafts, json)
                            if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                                self._atomic_save_json(f, cur, json)
                        except (OSError, ValueError) as exc:
                            return self._ans_error(df, exc)
                        eff_out, _ = _eff_drafts(cur, drafts)
                        return self._send_bytes(409, json.dumps({
                            "ok": False,
                            "conflict": True,
                            "stale_rejected": True,
                            "reason": "draft_conflict",
                            "preserved_ts": ex_ts,
                            "conflict_versions": [
                                _ans_conflict_entry(existing_d, source="draft"),
                                _ans_conflict_entry(cand_d, source=intent),
                            ],
                            "answers": official,
                            "drafts": eff_out,
                        }, ensure_ascii=False).encode("utf-8"))
                if isinstance(existing_d, dict) and isinstance(existing_d.get("conflicts"), list):
                    cand_d["conflicts"] = list(existing_d["conflicts"])
                drafts[k] = cand_d
                try:
                    self._atomic_save_json(df, drafts, json)
                    if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                        self._atomic_save_json(f, cur, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(df, exc)
                eff_out, _ = _eff_drafts(cur, drafts)
                return self._send_bytes(200, json.dumps({
                    "ok": True,
                    "answers": official,
                    "drafts": eff_out,
                }, ensure_ascii=False).encode("utf-8"))

        # B3: intent == "discard" — 仅清草稿(核对 draft_ts/ts 防旧页误清)，绝不碰正式 answers、绝不触发通知
        if intent == "discard":
            with self._state_lock():
                try:
                    cur = self._ans_load(f, json)
                    drafts = self._drafts_load(df, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
                official = _official_board_answers(cur, pm)[0]
                eff_drafts, legacy_only_ids = _eff_drafts(cur, drafts)
                if data.get("sub") or data.get("keep") or isinstance(data.get("submit"), list):
                    return self._send_bytes(403, json.dumps({
                        "ok": False,
                        "unauthorized": True,
                        "error": "仅 intent=send 可授权提交，discard 不得携带 sub/keep/submit",
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                existing_d = eff_drafts.get(k)
                if not isinstance(existing_d, dict):
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "discarded": False,
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                ex_ts = as_text(existing_d.get("ts")).strip()
                has_draft_ts = "draft_ts" in data
                req_draft_ts = cut(data.get("draft_ts"), 40).strip()
                req_ts = cut(data.get("ts"), 40).strip()
                ts_older = bool(ex_ts and req_ts and _ts_compare(req_ts, ex_ts) < 0)
                draft_ts_mismatch = bool(has_draft_ts and req_draft_ts != ex_ts)
                if ts_older or draft_ts_mismatch:
                    return self._send_bytes(409, json.dumps({
                        "ok": False,
                        "conflict": True,
                        "stale_rejected": True,
                        "reason": "draft_conflict",
                        "preserved_ts": ex_ts,
                        "answers": official,
                        "drafts": eff_drafts,
                    }, ensure_ascii=False).encode("utf-8"))
                draft_changed = drafts.pop(k, None) is not None
                cur_changed = _drop_legacy_unsubmitted(cur, k)
                try:
                    if draft_changed:
                        self._atomic_save_json(df, drafts, json)
                    if cur_changed:
                        self._atomic_save_json(f, cur, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(df, exc)
                eff_out, _ = _eff_drafts(cur, drafts)
                return self._send_bytes(200, json.dumps({
                    "ok": True,
                    "discarded": True,
                    "answers": official,
                    "drafts": eff_out,
                }, ensure_ascii=False).encode("utf-8"))

        # B4: intent == "send" — 唯一可加 sub=ts 入正式 answers 或追补已收卡的入口
        send_ts = cut(data.get("ts"), 40).strip() or _now_iso_utc()
        cand = {
            "q": as_text(data.get("q")),
            "choice": as_text(data.get("choice")),
            "note": as_text(data.get("note")),
            "ts": send_ts,
            "sub": send_ts,
        }
        if test_source:
            cand["source"] = "test"
        if isinstance(data.get("except"), list):
            cand["except"] = [v for x in data["except"] if (v := as_text(x).strip())]
        if isinstance(data.get("attachments"), list):
            cand["attachments"] = [v for x in data["attachments"] if (v := as_text(x).strip())]

        if not cand["choice"].strip() and not cand["note"].strip() and not cand.get("except"):
            return self._send_bytes(400, json.dumps({
                "ok": False,
                "error": "发送内容为空，未提交且草稿未清除",
            }, ensure_ascii=False).encode("utf-8"))

        is_collected = False
        with self._state_lock():
            try:
                cur = self._ans_load(f, json)
                drafts = self._drafts_load(df, json)
            except (OSError, ValueError) as exc:
                return self._ans_error(f, exc)
            official = _official_board_answers(cur, pm)[0]
            eff_drafts, legacy_only_ids = _eff_drafts(cur, drafts)
            old = cur.get(k)
            old_official = isinstance(old, dict) and _ans_is_submitted(old, pm)
            existing_d = eff_drafts.get(k)
            if _should_isolate_handled_draft(existing_d, cand.get("q"), send_ts, old_official):
                try:
                    self._archive_handled_draft(raw_page, k, existing_d, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(df, exc)
                existing_d = None
            if "except" not in cand:
                if isinstance(existing_d, dict) and isinstance(existing_d.get("except"), list):
                    cand["except"] = list(existing_d["except"])
                elif isinstance(old, dict) and isinstance(old.get("except"), list):
                    cand["except"] = list(old["except"])
            if "attachments" not in cand and isinstance(existing_d, dict) and isinstance(existing_d.get("attachments"), list):
                cand["attachments"] = list(existing_d["attachments"])
            _sug = _ans_suggestion(raw_page, k) or (
                existing_d.get("sug") if isinstance(existing_d, dict) else ""
            ) or (old.get("sug") if isinstance(old, dict) else "")
            if _sug:
                cand["sug"] = _sug
            # 1) 同版重试幂等：不重复写历史、不重复唤醒
            if old_official:
                cand_key = _ans_content_key(cand)
                matched_old = (as_text(old.get("ts")).strip() == send_ts and _ans_content_key(old) == cand_key)
                if not matched_old and isinstance(old.get("history"), list):
                    matched_old = any(
                        isinstance(h, dict) and as_text(h.get("ts")).strip() == send_ts and _ans_content_key(h) == cand_key
                        for h in old["history"]
                    )
                if matched_old:
                    if isinstance(existing_d, dict) and as_text(existing_d.get("ts")).strip() == send_ts and _ans_content_key(existing_d) == cand_key:
                        drafts.pop(k, None)
                        try:
                            self._atomic_save_json(df, drafts, json)
                        except (OSError, ValueError):
                            pass
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(200, json.dumps({
                        "ok": True,
                        "idempotent": True,
                        "answers": official,
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))

            # 2) base_ts / ts 校验正式 answers：真冲突留两版，绝不覆盖正式也不清草稿
            has_base_ts = "base_ts" in data
            req_base_ts = cut(data.get("base_ts"), 40).strip()
            if old_official:
                old_ts = as_text(old.get("ts")).strip()
                base_mismatch = bool(has_base_ts and req_base_ts != old_ts)
                ts_older = bool(old_ts and _ts_compare(send_ts, old_ts) < 0)
                if base_mismatch or ts_older:
                    if not isinstance(existing_d, dict):
                        drafts[k] = _build_draft_record(k, None, old, False)
                        drafts[k]["base_ts"] = req_base_ts
                        existing_d = drafts[k]
                    else:
                        drafts[k] = existing_d
                    _merge_conflict_version(existing_d, _ans_conflict_entry(old, source="official"))
                    _merge_conflict_version(existing_d, _ans_conflict_entry(cand, source="send"))
                    try:
                        self._atomic_save_json(df, drafts, json)
                    except (OSError, ValueError) as exc:
                        return self._ans_error(df, exc)
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(409, json.dumps({
                        "ok": False,
                        "conflict": True,
                        "stale_rejected": True,
                        "reason": "base_ts_conflict",
                        "preserved_ts": old_ts,
                        "conflict_versions": [
                            _ans_conflict_entry(old, source="official"),
                            _ans_conflict_entry(cand, source="send"),
                        ],
                        "answers": official,
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))

            # 3) draft_ts / ts 校验隔离草稿：旧页不能发掉或清掉新草稿
            if isinstance(existing_d, dict):
                ex_ts = as_text(existing_d.get("ts")).strip()
                has_draft_ts = "draft_ts" in data
                req_draft_ts = cut(data.get("draft_ts"), 40).strip()
                same_as_draft = (send_ts == ex_ts and _ans_content_key(cand) == _ans_content_key(existing_d))
                ts_older = bool(ex_ts and _ts_compare(send_ts, ex_ts) < 0)
                draft_ts_mismatch = bool(has_draft_ts and req_draft_ts != ex_ts and not same_as_draft)
                if ts_older or draft_ts_mismatch:
                    _merge_conflict_version(existing_d, _ans_conflict_entry(cand, source="send"))
                    drafts[k] = existing_d
                    try:
                        self._atomic_save_json(df, drafts, json)
                        if k in legacy_only_ids and _drop_legacy_unsubmitted(cur, k):
                            self._atomic_save_json(f, cur, json)
                    except (OSError, ValueError) as exc:
                        return self._ans_error(df, exc)
                    eff_out, _ = _eff_drafts(cur, drafts)
                    return self._send_bytes(409, json.dumps({
                        "ok": False,
                        "conflict": True,
                        "stale_rejected": True,
                        "reason": "draft_conflict",
                        "preserved_ts": ex_ts,
                        "conflict_versions": [
                            _ans_conflict_entry(existing_d, source="draft"),
                            _ans_conflict_entry(cand, source="send"),
                        ],
                        "answers": official,
                        "drafts": eff_out,
                    }, ensure_ascii=False).encode("utf-8"))

            # 4) 检查是否已收卡离板（若是，锁外走 submit_late_followup 送到原行仅一次）
            is_collected = bool(
                pm is None
                and _orphan_drafts is not None
                and _orphan_drafts.is_card_collected_offboard(raw_page, k, ans_dir=self.ANS_DIR, web_root=ROOT)
            )
            if not is_collected:
                prior_hist = _ans_prior_history(old, pm)
                is_append = (data.get("append") is True)
                _ans_commit_submission(cand, prior_hist, append=is_append)
                cur[k] = cand
                try:
                    self._atomic_save_json(f, cur, json)
                except (OSError, ValueError) as exc:
                    return self._ans_error(f, exc)
                if k in drafts:
                    drafts.pop(k, None)
                    try:
                        self._atomic_save_json(df, drafts, json)
                    except (OSError, ValueError):
                        pass
                _WAKE_EVENT.set()
                eff_out, _ = _eff_drafts(cur, drafts)
                return self._send_bytes(200, json.dumps({
                    "ok": True,
                    "answers": _official_board_answers(cur, pm)[0],
                    "drafts": eff_out,
                }, ensure_ascii=False).encode("utf-8"))

        # 5) 已收卡离板显式 send：追加送到原行仅一次（绝不自动投草稿，失败保留草稿）
        lf = _orphan_drafts.submit_late_followup(
            raw_page,
            k,
            cand,
            ans_dir=self.ANS_DIR,
            web_root=ROOT,
            force_retry=bool(data.get("force_retry")),
        )
        with self._state_lock():
            try:
                cur = self._ans_load(f, json)
                drafts = self._drafts_load(df, json)
            except (OSError, ValueError) as exc:
                return self._ans_error(f, exc)
            official = _official_board_answers(cur, pm)[0]
            if lf.get("stale_rejected"):
                existing_d = drafts.get(k)
                if isinstance(existing_d, dict):
                    _merge_conflict_version(existing_d, _ans_conflict_entry(cand, source="send"))
                    try:
                        self._atomic_save_json(df, drafts, json)
                    except (OSError, ValueError):
                        pass
                eff_out, _ = _eff_drafts(cur, drafts)
                return self._send_bytes(409, json.dumps({
                    "ok": False,
                    "conflict": True,
                    "stale_rejected": True,
                    "reason": "late_followup_stale",
                    "late_followup": lf,
                    "conflict_versions": lf.get("conflict_versions") or [],
                    "answers": official,
                    "drafts": eff_out,
                }, ensure_ascii=False).encode("utf-8"))
            if lf.get("ok"):
                existing_d = drafts.get(k)
                if isinstance(existing_d, dict) and _ts_compare(existing_d.get("ts"), send_ts) <= 0:
                    drafts.pop(k, None)
                    try:
                        self._atomic_save_json(df, drafts, json)
                    except (OSError, ValueError):
                        pass
                if _drop_legacy_unsubmitted(cur, k):
                    try:
                        self._atomic_save_json(f, cur, json)
                    except (OSError, ValueError):
                        pass
                eff_out, _ = _eff_drafts(cur, drafts)
                out = {
                    "ok": True,
                    "late_followup": lf,
                    "duplicate": bool(lf.get("duplicate")),
                    "answers": official,
                    "drafts": eff_out,
                }
                if lf.get("conflict"):
                    out["conflict"] = True
                    out["conflict_versions"] = lf.get("conflict_versions") or []
                return self._send_bytes(200, json.dumps(out, ensure_ascii=False).encode("utf-8"))
            # 投递失败/超时未知：绝不清草稿，若尚未落草稿则保底存一份未发草稿
            if k not in drafts:
                drafts[k] = _build_draft_record(k, None, cur.get(k), False)
                try:
                    self._atomic_save_json(df, drafts, json)
                except (OSError, ValueError):
                    pass
            eff_out, _ = _eff_drafts(cur, drafts)
            return self._send_bytes(503, json.dumps({
                "ok": False,
                "error": lf.get("error") or "收卡后追补投递失败，草稿已保留",
                "late_followup": lf,
                "answers": official,
                "drafts": eff_out,
            }, ensure_ascii=False).encode("utf-8"))

    # ⭐ 1022(示例-选品 v2.2 转,负责人 15:55:「你这两个证据图我根本没有办法保存啊……我右键只有复制啊」):
    #   publish 出来的页面图是 base64 内嵌的,桌面版内置浏览器右键没有「另存为」,下载也不一定走得通;他要把图传到 示例平台 后台申诉。
    #   ⇒ 伺服发出的每个 HTML 末尾挂一小段脚本:鼠标停在图上,右上角浮出「⬇ 存到下载」(全页只有一个浮动按钮,
    #     几千张缩略图的页也不加一堆 DOM);点了由伺服把图写进 ~/Downloads(不靠浏览器的下载)。磁盘上的页面一个字不动。
    #   接口只收 data:image/... 或本伺服自己目录下的图片路径;只写 ~/Downloads,文件名清洗过、不覆盖已有文件。
    IMG_SAVE_JS = (
        "(function(){if(window.__qsave)return;window.__qsave=1;"
        "var b=document.createElement('button'),cur=null,t=null;b.type='button';b.textContent='⬇ 存到下载';"
        "b.setAttribute('style','position:fixed;z-index:2147483647;display:none;font:600 12px/1.3 -apple-system,sans-serif;padding:5px 10px;"
        "border-radius:999px;border:1px solid rgba(0,0,0,.25);background:rgba(255,255,255,.95);color:#161C24;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.2)');"
        "function ok(i){var s=i.currentSrc||i.src||'';if(!(s.indexOf('data:image/')===0||s.indexOf(location.origin+'/')===0))return false;"
        "var r=i.getBoundingClientRect();return r.width>=96&&r.height>=64;}"
        "function show(i){cur=i;var r=i.getBoundingClientRect();b.style.top=Math.max(4,r.top+6)+'px';"
        "b.style.left=Math.max(4,Math.min(innerWidth-150,r.right-140))+'px';if(b.dataset.done!==(i.currentSrc||i.src).slice(-64)){b.textContent='⬇ 存到下载';}b.style.display='block';}"
        "function hide(){clearTimeout(t);t=setTimeout(function(){b.style.display='none';cur=null;},400);}"
        "document.addEventListener('mouseover',function(e){var i=e.target;if(i===b){clearTimeout(t);return;}"
        "if(i&&i.tagName==='IMG'&&ok(i)){clearTimeout(t);show(i);}else if(cur)hide();},true);"
        "addEventListener('scroll',function(){if(cur)hide();},true);"
        "b.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();if(!cur)return;var i=cur,src=i.currentSrc||i.src;"
        "b.textContent='存…';fetch('/_save-image',{method:'POST',headers:{'Content-Type':'application/json'},"
        "body:JSON.stringify({src:src,name:(i.alt||i.title||'').trim(),page:decodeURIComponent(location.pathname)})})"
        ".then(function(r){return r.json();}).then(function(j){b.dataset.done=src.slice(-64);"
        "b.textContent=j.ok?'✓ 已存到 下载/'+j.file:'没存成:'+(j.error||'');})"
        ".catch(function(){b.textContent='没存成(伺服没回)';});});"
        "(document.body||document.documentElement).appendChild(b);})();"
    )
    IMG_EXT = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}

    def _img_save(self, data, json):
        import base64, re, urllib.parse
        src = str(data.get("src") or "")
        blob, ext = None, None
        m = re.match(r"data:(image/(?:png|jpeg|webp|gif));base64,", src)
        if m:
            try:
                blob = base64.b64decode(src[m.end():], validate=False)
            except (ValueError, TypeError):
                return self._send_bytes(400, json.dumps({"ok": False, "error": "图片数据坏了"}, ensure_ascii=False).encode("utf-8"))
            ext = self.IMG_EXT[m.group(1)]
        else:
            u = urllib.parse.urlparse(src)
            if u.scheme not in ("http", "") or (u.hostname or "127.0.0.1") not in ("127.0.0.1", "localhost") and not str(u.hostname).endswith(".localhost"):
                return self._send_bytes(400, json.dumps({"ok": False, "error": "只存本机页面里的图"}, ensure_ascii=False).encode("utf-8"))
            f = os.path.realpath(self.translate_path(urllib.parse.unquote(u.path)))
            ext = os.path.splitext(f)[1].lower()
            if not f.startswith(os.path.realpath(ROOT) + os.sep) or ext not in (".png", ".jpg", ".jpeg", ".webp", ".gif") or not os.path.isfile(f):
                return self._send_bytes(400, json.dumps({"ok": False, "error": "找不到这张图"}, ensure_ascii=False).encode("utf-8"))
            blob = open(f, "rb").read()
        if not blob:
            return self._send_bytes(400, json.dumps({"ok": False, "error": "空图"}, ensure_ascii=False).encode("utf-8"))
        page = os.path.splitext(os.path.basename(str(data.get("page") or "")))[0]
        stem = re.sub(r"[^\w一-鿿-]+", "-", str(data.get("name") or "").strip())[:40].strip("-") \
            or (re.sub(r"[^\w一-鿿-]+", "-", page)[:40].strip("-") or "图") + "-图"
        dl = os.path.expanduser(os.environ.get("BOARD_SAVE_DIR") or "~/Downloads")
        os.makedirs(dl, exist_ok=True)
        name, k = stem + ext, 2
        while os.path.exists(os.path.join(dl, name)):
            name, k = "%s-%d%s" % (stem, k, ext), k + 1
        with open(os.path.join(dl, name), "xb") as fh:
            fh.write(blob)
        return self._send_bytes(200, json.dumps({"ok": True, "file": name, "path": os.path.join(dl, name)}, ensure_ascii=False).encode("utf-8"))

    # ⭐ 1026(负责人:「有时候我想要图片回复,我一般我就只能回复到这个对话框里……让那个状态板也支持……Ctrl C、Ctrl V把图片复制进去做回复」;
    #   板上卡 ask-ef9b0c79 他选「按这个做」):板和方案页的每个回复框都能粘贴 / 拖进图片。
    #   做法挂在伺服这一层(和存图按钮同一处注入)⇒ 板、方案页一处覆盖,不改各块板的 kit、不用 sync --all:
    #   图 POST /_answer-image 存进本机 ~/.status-board/board-server/answer-media/,框里在光标处插一个标记「〔图:文件名〕」并触发 input
    #   ⇒ kit / 方案页原有的自动保存把标记连同文字一起记下;框下面按标记出缩略图(× 去掉 = 删标记);
    #   `board.py answers` 读到标记就列出图片在本机的完整路径,AI 用 Read 打开看。图只在本机,不传任何外部服务。
    ANS_IMG_JS = (
        "(function(){if(window.__qai)return;window.__qai=1;var RE=/〔图:([\\w.-]+)〕/g;"
        # 1113 晚负责人(经示例-选品 #a4e9):图点开回不去 ⇒ 每一页同一个当前页大图层(状态板 kit 的链接兜底、卡上的图、贴图缩略图都用它)
        "window.__qLightbox=function(src,alt){var o=document.createElement('div');o.className='q-lightbox';o.setAttribute('role','dialog');o.setAttribute('style','position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483000;background:rgba(15,18,24,.9);display:flex;align-items:center;justify-content:center;overflow:auto;cursor:zoom-out;padding:44px 16px 40px;box-sizing:border-box');var im=document.createElement('img');im.src=src;im.alt=alt||'';var fit='max-width:100%;max-height:100%;object-fit:contain;cursor:zoom-in;border-radius:6px;background:#fff;box-shadow:0 8px 40px rgba(0,0,0,.5);margin:auto';im.setAttribute('style',fit);var full=false;var x=document.createElement('button');x.type='button';x.textContent='× 关闭';x.className='q-lightbox-x';x.setAttribute('style','position:fixed;top:10px;right:12px;padding:6px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.5);background:rgba(255,255,255,.12);color:#fff;font:600 14px/18px -apple-system,sans-serif;cursor:pointer');var h=document.createElement('div');h.textContent='点图看原尺寸 · 点空白处或按 Esc 关闭';h.setAttribute('style','position:fixed;bottom:10px;left:0;right:0;text-align:center;color:#fff;opacity:.85;font:13px -apple-system,sans-serif;pointer-events:none');function kd(e){if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();}}function close(){document.removeEventListener('keydown',kd,true);if(o.parentNode)o.parentNode.removeChild(o);}im.addEventListener('click',function(e){e.stopPropagation();full=!full;im.setAttribute('style',full?'max-width:none;max-height:none;cursor:zoom-out;border-radius:6px;background:#fff;margin:auto':fit);o.style.alignItems=full?'flex-start':'center';o.style.justifyContent=full?'flex-start':'center';});o.addEventListener('click',close);x.addEventListener('click',function(e){e.stopPropagation();close();});document.addEventListener('keydown',kd,true);o.appendChild(im);o.appendChild(x);o.appendChild(h);document.body.appendChild(o);return o;};"
        "function strip(ta){var s=ta.__qs;if(!s){s=document.createElement('div');s.className='q-ans-imgs';"
        "s.setAttribute('style','display:flex;flex-wrap:wrap;gap:6px;margin:6px 0');ta.parentNode.insertBefore(s,ta.nextSibling);ta.__qs=s;}return s;}"
        "function paint(ta){var v=ta.value||'',ns=[],m;RE.lastIndex=0;while((m=RE.exec(v)))ns.push(m[1]);var key=ns.join('|')+(ta.readOnly?'r':'');"
        "if(ta.__qk===key)return;ta.__qk=key;if(!ns.length&&!ta.__qs)return;var s=strip(ta);s.innerHTML='';"
        "ns.forEach(function(n){var w=document.createElement('span');w.setAttribute('style','position:relative;display:inline-block');"
        "var i=document.createElement('img');i.src='/_answer-media/'+encodeURIComponent(n);i.alt=n;i.title='点开看大图';"
        "i.setAttribute('style','height:72px;max-width:160px;object-fit:cover;border-radius:6px;border:1px solid rgba(0,0,0,.15);cursor:zoom-in;display:block');"
        "i.onclick=function(){window.__qLightbox(i.src,n);};w.appendChild(i);"
        "if(!ta.readOnly){var x=document.createElement('button');x.type='button';x.textContent='×';x.title='去掉这张';"
        "x.setAttribute('style','position:absolute;top:-6px;right:-6px;width:20px;height:20px;border-radius:50%;border:1px solid rgba(0,0,0,.25);background:#fff;color:#161C24;font:600 13px/16px -apple-system,sans-serif;cursor:pointer;padding:0');"
        "x.onclick=function(e){e.preventDefault();ta.value=ta.value.split('〔图:'+n+'〕').join('');ta.dispatchEvent(new Event('input',{bubbles:true}));paint(ta);};w.appendChild(x);}"
        "s.appendChild(w);});}"
        "function insert(ta,t){var a=(ta.selectionStart==null)?ta.value.length:ta.selectionStart,b=(ta.selectionEnd==null)?a:ta.selectionEnd;"
        "ta.value=ta.value.slice(0,a)+t+ta.value.slice(b);try{ta.selectionStart=ta.selectionEnd=a+t.length;}catch(e){}"
        "ta.dispatchEvent(new Event('input',{bubbles:true}));paint(ta);}"
        "function tip(ta,msg){var s=strip(ta),d=document.createElement('span');d.textContent=msg;d.setAttribute('style','font:12px -apple-system,sans-serif;color:#B42318;align-self:center');s.appendChild(d);setTimeout(function(){d.remove();},6000);}"
        "function up(ta,f){if(!/^image\\/(png|jpeg|webp|gif)$/.test(f.type))return tip(ta,'只收 png / jpg / webp / gif');"
        "if(f.size>15*1024*1024)return tip(ta,'图太大(超过 15MB)');var r=new FileReader();"
        "r.onload=function(){fetch('/_answer-image',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:r.result})})"
        ".then(function(x){return x.json();}).then(function(j){if(j&&j.ok)insert(ta,'〔图:'+j.file+'〕');else tip(ta,'图没存上:'+((j&&j.error)||''));})"
        ".catch(function(){tip(ta,'图没存上(伺服没回)');});};r.readAsDataURL(f);}"
        "function files(dt){var o=[];if(!dt)return o;var it=dt.items||[];for(var k=0;k<it.length;k++){if(it[k].kind==='file'){var f=it[k].getAsFile();if(f&&/^image\\//.test(f.type))o.push(f);}}"
        "if(!o.length&&dt.files){for(var j=0;j<dt.files.length;j++)if(/^image\\//.test(dt.files[j].type))o.push(dt.files[j]);}return o;}"
        "function isTa(t){return t&&t.tagName==='TEXTAREA'&&!t.readOnly;}"
        "document.addEventListener('paste',function(e){if(!isTa(e.target))return;var fs=files(e.clipboardData);if(!fs.length)return;e.preventDefault();fs.forEach(function(f){up(e.target,f);});},true);"
        "document.addEventListener('dragover',function(e){if(isTa(e.target))e.preventDefault();},true);"
        "document.addEventListener('drop',function(e){if(!isTa(e.target))return;var fs=files(e.dataTransfer);if(!fs.length)return;e.preventDefault();fs.forEach(function(f){up(e.target,f);});},true);"
        "document.addEventListener('input',function(e){if(e.target&&e.target.tagName==='TEXTAREA')paint(e.target);},true);"
        "function scan(){document.querySelectorAll('textarea').forEach(paint);}scan();setInterval(scan,1500);})();"
    )
    # ⭐ 1026 晚(示例-选品 v2.6 转,负责人 21:5x):「我在方案板里面我已经写完了，但没有那个按钮，就说就是彻底要交给你，
    #   所以它会一直显示还在写没交，但实际上我这边根本就没有提交按钮。」—— 0db1ef7「写完才交」只给板上的回复框加了按钮,
    #   方案页只按停手时间算交(写了字 10 分钟),而 answers 让他点的「交给这条线」在方案页上不存在。
    #   ⇒ 方案页右下(「都定了」「生成回复」旁边)加「交给这条线」:先失焦让 plan.js 把手上的字存下,再把这页答过的题记成交了。
    #   伺服注入一处 ⇒ 历史方案页(plan.js 内联,改不到)也一起有;不是方案页(没有 .decision / .float / #resp)什么都不做。
    # 12-02(示例-选品 #c4d1,负责人 18:06 卡 ask-eaf98f58 不通过:「进去我右下角都没有……那个反馈按钮了」):
    #   review.py 生成的审稿页没有 .float,两段注入脚本找不到角落就什么都不挂。改成有 .decision 没 .float 时自己建右下角(和 #resp),
    #   不再靠各生成器各自写对。
    PLAN_SUB_JS = (
        "(function(){if(window.__qps)return;window.__qps=1;"
        "var ds=[].slice.call(document.querySelectorAll('.decision')),fl=(document.querySelector('.float')||(document.querySelector('.decision')&&document.body?(function(){var f=document.createElement('div');f.className='float';f.setAttribute('style','position:fixed;right:22px;bottom:22px;z-index:9;display:flex;gap:8px;align-items:center');document.body.appendChild(f);return f;})():null)),R=document.getElementById('resp');"
        "if(fl&&!R){R=document.createElement('span');R.id='resp';R.hidden=true;fl.appendChild(R);}"
        "if(!ds.length||!fl||!R||!window.fetch)return;var page;try{page=decodeURIComponent(location.pathname.split('/').pop()||'')||'index.html';}catch(e){page='index.html';}"
        "var b=document.createElement('button'),submitted=false,wakeBad=false,wakeState=null;b.type='button';b.className='q-plan-sub';b.hidden=true;fl.insertBefore(b,R);"
        "function submittedText(){if(wakeState){var note=(wakeBad&&wakeState==='ran')?'叫醒状态过期':{unknown:'叫醒状态未知',partial:'本轮部分投递失败',failed:'叫醒本轮失败',queued:'仍有待投事项',ran:'本轮叫醒已运行'}[wakeState];if(note)return '已交 '+b.__ks.length+' 件 · '+note+'，尚未确认此回答送达';}return wakeBad?'已交 '+b.__ks.length+' 件 · 叫醒暂时故障，线可能还没接到，已自动报给状态板线':'已发给 AI ✓ 约 1 分钟接手,不用再说';}"
        # 依据: 11-28 叫醒事故任务，连续失败 2 轮或上次成功距今超过 5 分钟即降级。
        "function loadWake(){fetch('/__wake_health',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;})"
        ".catch(function(){return null;}).then(function(j){wakeState=j&&j.status;wakeBad=!!(j&&(j.fails>=2||(j.ok_ts>0&&Date.now()/1000-j.ok_ts>420)));"
        "if(submitted)b.textContent=submittedText();});}"
        "function T(v){var t=Date.parse(v||'');return isNaN(t)?null:t;}"
        "function show(a){var ks=Object.keys(a||{}).filter(function(k){return a[k]&&typeof a[k]==='object'&&!a[k].quote&&(a[k].choice||a[k].note);});"
        "if(!ks.length){b.hidden=true;submitted=false;return;}b.hidden=false;submitted=ks.every(function(k){var s=T(a[k].sub),t=T(a[k].ts);return (s!==null&&(t===null||s>=t))||t===null||Date.now()-t>=(String(a[k].note||'').trim()?" + str(BP.ANS_SUB_NOTE_S * 1000) + ":" + str(BP.ANS_SUB_CHOICE_S * 1000) + ");});"   # 1115 大扫除 C3:交题时限取 board_paths 那一份
        "b.__ks=ks;b.textContent=submitted?submittedText():'全部发给 AI';b.setAttribute('style',submitted?'background:#e8eefc;color:#1d4ed8;box-shadow:none':'background:#1d4ed8;color:#fff');}"
        "function load(){loadWake();fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){show(j&&j.answers);}).catch(function(){});}"
        # ⭐ 1027 晚(示例-投流达人 v1.9 转,负责人 18:1x 答了 4 题、1 题交了 3 题没交,看不懂):离开这一页 / 收起「写回答」框 ⇒ 这页答过的全部发给 AI
        #   (伺服只给已有的记录盖 sub;写到一半又回来改 ⇒ ts 比 sub 新,又算没发,下次离开再发)
        "function subAll(keep){var ks=ds.map(function(d){return d.id;}).concat(['_overall']);try{fetch('/_answer',{method:'POST',headers:{'Content-Type':'application/json'},keepalive:!!keep,body:JSON.stringify({page:page,submit:ks})}).catch(function(){});}catch(x){}}"
        "window.__qpsSubAll=subAll;addEventListener('pagehide',function(){if(!b.hidden&&!submitted)subAll(true);});"
        "var tm=null;function later(){clearTimeout(tm);tm=setTimeout(load,1500);}window.__qpsLater=later;"
        "ds.forEach(function(d){d.addEventListener('input',function(){if(!b.hidden){submitted=false;b.textContent='交给这条线';b.setAttribute('style','background:#1d4ed8;color:#fff');}later();});d.addEventListener('change',later);});"
        "b.addEventListener('mousedown',function(e){e.preventDefault();});"
        # 他打字时输入框停靠在屏幕底部(plan.js dock),会盖住右下这排按钮 ⇒ 停靠期间把这排抬到输入框上方;失焦晚 0.4 秒放回(别让按钮在点下去那一刻挪走)
        "var rt=null;function lift(){var g=document.querySelector('.decision.docked .dock-tag');if(!g)return;fl.style.bottom=Math.max(22,innerHeight-g.getBoundingClientRect().top+10)+'px';}"
        "document.addEventListener('focusin',function(e){if(e.target&&e.target.classList&&e.target.classList.contains('note')){clearTimeout(rt);setTimeout(lift,60);}},true);"
        "document.addEventListener('input',function(e){if(e.target&&e.target.classList&&e.target.classList.contains('note'))lift();},true);"
        "document.addEventListener('focusout',function(e){if(e.target&&e.target.classList&&e.target.classList.contains('note')){clearTimeout(rt);rt=setTimeout(function(){if(!document.querySelector('.decision.docked'))fl.style.bottom='';},400);}},true);"
        "b.addEventListener('click',function(){var a=document.activeElement;if(a&&a.blur&&a!==document.body)try{a.blur();}catch(x){}b.textContent='正在发…';"
        "setTimeout(function(){fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){"
        "var ks=Object.keys((j&&j.answers)||{});return fetch('/_answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({page:page,submit:ks})});})"
        ".then(function(r){if(r.ok===false)throw new Error();return r.json();}).then(function(j){show(j&&j.answers);}).catch(function(){b.textContent='没发出去,再点一次';});},700);});"
        # 停手到点(只点选项 1 分钟 / 写了字 10 分钟)也算交,与 board.py _ans_submitted 同一条规则 ⇒ 每 30 秒重看一次;
        # 再点一下已经选中的「其他(我自己写)」⇒ 光标进输入框(plan.js 只在选项变了时才聚焦,旧页改不到)
        "setInterval(load,30000);"
        "document.addEventListener('click',function(e){var o=e.target&&e.target.closest?e.target.closest('.decision .opt'):null;if(!o)return;"
        "var r=o.querySelector('input[type=radio]');if(!r||!r.checked||!r.getAttribute('data-other'))return;var n=o.closest('.decision').querySelector('.note');"
        "if(n&&document.activeElement!==n)setTimeout(function(){try{n.focus();}catch(x){}},0);});"
        # ⭐ 1029 负责人(经示例-选品 v2.9):「在方案板里面我没有选任何事项,然后直接写回复……在方案板里它还是会默认选择第一个,这是一个bug」
        #   plan.py 出页时把「建议」那项预先勾上(data-sug),他没点任何选项直接写补充 ⇒ 带着建议项交了。板上的卡同样操作记「其他(我自己写)」。
        #   ⇒ 这一题还没答过(没 .done)、他也没亲手点过选项、勾着的只是预勾的建议(或什么都没勾)时,一开写就改勾「其他」,与板上一致。
        #   在 document 捕获阶段先跑,plan.js 记答案时读到的就是「其他」;伺服注入 ⇒ 历史方案页(plan.js 内联)一起修。
        "var pk={};document.addEventListener('change',function(e){var t=e.target,d=t&&t.type==='radio'&&t.closest?t.closest('.decision'):null;if(d)pk[d.id]=1;},true);"
        "document.addEventListener('input',function(e){var n=e.target;if(!n||!n.classList||!n.classList.contains('note'))return;var d=n.closest('.decision');"
        "if(!d||pk[d.id]||d.classList.contains('done'))return;var c=d.querySelector('input[type=radio]:checked');if(c&&!c.getAttribute('data-sug'))return;"
        "var o=d.querySelector('input[type=radio][data-other]');if(o){o.checked=true;pk[d.id]=1;}},true);"
        "load();})();"
    )
    # ⭐ 1027(示例-投流达人 v1.9 转,负责人原话:「我必须得翻到下面的问题页才能开写回复……我回复可能是基于整个方案去回复的」):
    #   方案页的回复框只长在页底每道题里 ⇒ 他边看正文边写,得先翻到底、再翻回来看。
    #   ⇒ 右下「交给这条线」旁边加「✍ 写回答」:点开一个浮在右下角的框(页面照常滚),上面选「答哪一题」,默认「整份方案(总的补充)」。
    #     选某一题 ⇒ 字直接写进那一题的补充框(触发 plan.js 原有的自动存,两边是同一份);选整份方案 ⇒ 记成这一页一条 id=_overall 的回答。
    #   伺服注入一处 ⇒ 历史方案页(plan.js 内联)也一起有;交仍是右下角「交给这条线」(_overall 一起交)。不是方案页什么都不做。
    # ⭐ 1028(内容助理转,负责人看图文审稿页:「六张图根本没有办法点开放大,有些小图根本看不清」):
    #   方案页(/proposals/ 下,plan.py 出的、各线手写的、老页都算)上点任一张图 ⇒ 全屏看原图;←/→ 翻同页别的图,Esc / 点一下关。
    #   ⛔ 只在 /proposals/ 下起作用:状态板自己的卡里有图、有点击(kit 管),别抢。链接里的图、按钮、右下浮框里的不接。
    # ⭐ 1029 负责人(经示例-选品 v2.9):「我没有办法在审图的方案板里面找到一个地方,我可以直接看着那些图,直接给你反馈。我必须得要退回原来的状态板上」
    # ⭐ 1216 负责人(dock45):「不要放个右下角这么一个小方框」「像对话框一样的，我可以在下面输入」「不要占太多，而且一定要可以收起来」;
    #   修复宿主全局 button{color:white} 导致选项白底白字、全局 keydown 翻页冲突、按钮缺 type="button" 及底部遮挡。
    #   /proposals/ 下没有 .decision 的页,底部居中固定一条小巧现代圆角横向聊天输入栏:选项(<meta name="reply-options" content="可以上|要改"> 可改,缺省 可以|要改)+ 状态同排 + 收起/展开 + 输入框 + 发送。
    #   答案记成这一页的题 id「page」,点「发送」才算答了(草稿不自动提交);板上用 --deep 连着这一页的卡照原样认它。
    PAGE_REPLY_JS = r"""(function(){if(window.__qpr)return;window.__qpr=1;
if(location.pathname.indexOf('/proposals/')<0||!window.fetch)return;
if(document.querySelector('.decision'))return;
if(document.querySelector('.q-page-reply'))return;
function isShowMode(){try{return new URLSearchParams(location.search||'').get('show')==='1';}catch(e){return /(?:^|[?&])show=1(?:&|$)/.test(location.search||'');}}
if(isShowMode())return;
var page;try{page=decodeURIComponent(location.pathname.split('/').pop()||'')||'index.html';}catch(e){page='index.html';}
var mt=document.querySelector('meta[name="reply-options"]');
var opts=((mt&&mt.getAttribute('content'))||'可以|要改').split('|').map(function(x){return x.trim();}).filter(Boolean);
if(!opts.length)opts=['可以','要改'];
var cur={choice:'',note:'',sub:''},tm=null,sending=false,dirty=false,serverMtime=null,lastSentKey='';
var storeKey='qpr-draft:'+page;
function isNarrow(){return (window.innerWidth||document.documentElement.clientWidth||950)<=560;}
function resolveBoardTarget(){
  var fallback={href:'/',label:'全部状态板',title:'在新标签打开全部状态板总览',known:false};
  var raw=document.referrer||'';
  if(!raw)return fallback;
  var u;
  try{u=new URL(raw);}catch(e){return fallback;}
  if((u.protocol!=='http:'&&u.protocol!=='https:')||u.origin!==location.origin)return fallback;
  var p=u.pathname||'';
  if(p.charAt(0)!=='/')return fallback;
  var low=p.toLowerCase();
  if(low.indexOf('%2f')>=0||low.indexOf('%5c')>=0||low.indexOf('%00')>=0||p.indexOf('\\')>=0||p.indexOf('\x00')>=0)return fallback;
  var rel=p.slice(1);
  if(!rel||rel.indexOf('/')>=0)return fallback;
  var name;
  try{name=decodeURIComponent(rel);}catch(e){return fallback;}
  if(!name||name.length>200||name.indexOf('/')>=0||name.indexOf('\\')>=0||name.indexOf('..')>=0)return fallback;
  for(var i=0;i<name.length;i++){var c=name.charCodeAt(i);if(c<32||c===127)return fallback;}
  if(name.charAt(0)==='.'||name.charAt(0)==='_'||name.toLowerCase()==='index.html'||!/\.html$/i.test(name))return fallback;
  var stem=name.replace(/\.html$/i,'');
  return {href:'/'+encodeURIComponent(name),label:'状态板',title:'在新标签打开原状态板：'+stem,known:true};
}
var boardTarget=resolveBoardTarget();
var narrow=isNarrow(),open=true,basePad=null;
if(!document.getElementById('q-page-reply-style')){
  var stEl=document.createElement('style');stEl.id='q-page-reply-style';
  stEl.textContent=
    '#q-page-reply,#q-page-reply *{box-sizing:border-box !important;font-family:system-ui,-apple-system,"PingFang SC","Segoe UI",sans-serif !important;letter-spacing:normal !important;text-transform:none !important;text-shadow:none !important;text-decoration:none !important;}'+
    '#q-page-reply{position:fixed !important;left:50% !important;right:auto !important;bottom:12px !important;transform:translateX(-50%) !important;z-index:2147482000 !important;margin:0 !important;color:#101828 !important;font-size:13px !important;line-height:1.4 !important;}'+
    '#q-page-reply[data-open="1"]{width:min(680px,calc(100vw - 24px)) !important;max-width:calc(100vw - 24px) !important;padding:8px 10px !important;background:rgba(255,255,255,.97) !important;border:1px solid #d0d5dd !important;border-radius:16px !important;box-shadow:0 8px 28px rgba(16,24,40,.14),0 1px 3px rgba(16,24,40,.08) !important;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);}'+
    '#q-page-reply[data-mode="narrow"][data-open="1"]{width:calc(100vw - 16px) !important;max-width:calc(100vw - 16px) !important;bottom:8px !important;padding:7px 8px !important;border-radius:14px !important;}'+
    '#q-page-reply[data-open="0"]{width:auto !important;max-width:calc(100vw - 24px) !important;padding:0 !important;background:#ffffff !important;border:1px solid #1d4ed8 !important;border-radius:999px !important;box-shadow:0 4px 16px rgba(16,24,40,.14) !important;overflow:hidden !important;}'+
    '#q-page-reply[data-mode="narrow"][data-open="0"]{bottom:8px !important;}'+
    '#q-page-reply .qpr-top{display:flex !important;align-items:center !important;gap:6px !important;margin:0 0 6px !important;padding:0 !important;min-height:24px !important;flex-wrap:wrap !important;}'+
    '#q-page-reply[data-open="0"] .qpr-top{margin:0 !important;gap:0 !important;min-height:0 !important;flex-wrap:nowrap !important;}'+
    '#q-page-reply .o{display:flex !important;align-items:center !important;gap:6px !important;flex-wrap:wrap !important;flex-shrink:0 !important;margin:0 !important;padding:0 !important;}'+
    '#q-page-reply[data-open="0"] .o,#q-page-reply[data-open="0"] .st,#q-page-reply[data-open="0"] .b{display:none !important;}'+
    '#q-page-reply .qpr-opt{appearance:none !important;-webkit-appearance:none !important;display:inline-flex !important;align-items:center !important;justify-content:center !important;height:24px !important;min-height:24px !important;margin:0 !important;padding:0 10px !important;border:1px solid #98a2b3 !important;border-radius:999px !important;background:#f8fafc !important;background-color:#f8fafc !important;color:#1e293b !important;font-size:12px !important;font-weight:500 !important;line-height:22px !important;cursor:pointer !important;white-space:nowrap !important;box-shadow:none !important;transition:background-color .12s,border-color .12s,color .12s !important;}'+
    '#q-page-reply .qpr-opt:hover{border-color:#1d4ed8 !important;background:#eff6ff !important;background-color:#eff6ff !important;color:#1d4ed8 !important;}'+
    '#q-page-reply .qpr-opt[data-selected="1"]{border-color:#1d4ed8 !important;background:#1d4ed8 !important;background-color:#1d4ed8 !important;color:#ffffff !important;font-weight:600 !important;}'+
    '#q-page-reply .st{flex:1 1 60px !important;min-width:0 !important;margin:0 !important;padding:0 2px !important;font-size:12px !important;line-height:18px !important;color:#475467 !important;background:transparent !important;overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important;text-align:right !important;}'+
    '#q-page-reply .st[data-tone="ok"]{color:#027a48 !important;}'+
    '#q-page-reply .st[data-tone="err"]{color:#b42318 !important;}'+
    '#q-page-reply .qpr-acts{display:inline-flex !important;align-items:center !important;gap:6px !important;margin:0 0 0 auto !important;padding:0 !important;flex-shrink:0 !important;}'+
    '#q-page-reply[data-open="0"] .qpr-acts{gap:0 !important;margin:0 !important;}'+
    '#q-page-reply .qpr-board{appearance:none !important;-webkit-appearance:none !important;display:inline-flex !important;align-items:center !important;justify-content:center !important;gap:2px !important;height:24px !important;min-height:24px !important;margin:0 !important;padding:0 8px !important;border:1px solid #bfdbfe !important;border-radius:999px !important;background:#eff6ff !important;background-color:#eff6ff !important;color:#1d4ed8 !important;font-size:12px !important;font-weight:500 !important;line-height:22px !important;cursor:pointer !important;white-space:nowrap !important;flex-shrink:0 !important;box-shadow:none !important;text-decoration:none !important;}'+
    '#q-page-reply .qpr-board:hover{border-color:#1d4ed8 !important;background:#dbeafe !important;background-color:#dbeafe !important;color:#1e40af !important;}'+
    '#q-page-reply[data-open="0"] .qpr-board{height:32px !important;min-height:32px !important;padding:0 9px 0 11px !important;border:0 !important;border-right:1px solid #dbeafe !important;border-radius:0 !important;background:#ffffff !important;background-color:#ffffff !important;color:#1d4ed8 !important;font-size:12px !important;font-weight:600 !important;line-height:32px !important;}'+
    '#q-page-reply[data-open="0"] .qpr-board:hover{background:#eff6ff !important;background-color:#eff6ff !important;color:#1e40af !important;}'+
    '#q-page-reply .h{appearance:none !important;-webkit-appearance:none !important;display:inline-flex !important;align-items:center !important;justify-content:center !important;gap:3px !important;height:24px !important;min-height:24px !important;margin:0 !important;padding:0 9px !important;border:1px solid #d0d5dd !important;border-radius:999px !important;background:#f2f4f7 !important;background-color:#f2f4f7 !important;color:#344054 !important;font-size:12px !important;font-weight:500 !important;line-height:22px !important;cursor:pointer !important;white-space:nowrap !important;flex-shrink:0 !important;box-shadow:none !important;}'+
    '#q-page-reply .h:hover{background:#e4e7ec !important;background-color:#e4e7ec !important;color:#101828 !important;}'+
    '#q-page-reply[data-open="0"] .h{height:32px !important;min-height:32px !important;padding:0 11px 0 9px !important;border:0 !important;border-radius:0 !important;background:#ffffff !important;background-color:#ffffff !important;color:#1d4ed8 !important;font-size:12px !important;font-weight:600 !important;line-height:32px !important;}'+
    '#q-page-reply[data-open="0"] .h:hover{background:#eff6ff !important;background-color:#eff6ff !important;color:#1e40af !important;}'+
    '#q-page-reply .b{display:flex !important;align-items:flex-end !important;gap:8px !important;margin:0 !important;padding:0 !important;}'+
    '#q-page-reply .qpr-ta-wrap{flex:1 1 auto !important;min-width:0 !important;display:flex !important;flex-direction:column !important;margin:0 !important;padding:0 !important;}'+
    '#q-page-reply textarea{display:block !important;width:100% !important;min-width:0 !important;height:34px;min-height:34px !important;max-height:96px !important;margin:0 !important;padding:6px 10px !important;border:1px solid #d0d5dd !important;border-radius:10px !important;background:#ffffff !important;background-color:#ffffff !important;color:#101828 !important;font-size:13px !important;font-weight:400 !important;line-height:20px !important;resize:none !important;overflow-y:auto !important;box-shadow:none !important;outline:none !important;}'+
    '#q-page-reply textarea::placeholder{color:#667085 !important;opacity:1 !important;}'+
    '#q-page-reply textarea:focus{border-color:#1d4ed8 !important;box-shadow:0 0 0 2px rgba(29,78,216,.16) !important;}'+
    '#q-page-reply .sb{appearance:none !important;-webkit-appearance:none !important;display:inline-flex !important;align-items:center !important;justify-content:center !important;flex-shrink:0 !important;height:34px !important;min-height:34px !important;margin:0 !important;padding:0 14px !important;border:0 !important;border-radius:10px !important;background:#1d4ed8 !important;background-color:#1d4ed8 !important;color:#ffffff !important;font-size:13px !important;font-weight:600 !important;line-height:34px !important;cursor:pointer !important;white-space:nowrap !important;box-shadow:none !important;}'+
    '#q-page-reply .sb:hover{background:#1e40af !important;background-color:#1e40af !important;}'+
    '#q-page-reply .sb:disabled{opacity:.65 !important;cursor:wait !important;}'+
    '#q-page-reply button:focus-visible,#q-page-reply a:focus-visible{outline:2px solid #1d4ed8 !important;outline-offset:2px !important;}'+
    '@media print{#q-page-reply{display:none !important;}}';
  (document.head||document.documentElement).appendChild(stEl);
}
var box=document.createElement('div');box.className='q-page-reply';box.id='q-page-reply';box.setAttribute('role','region');box.setAttribute('aria-label','方案页反馈');
box.innerHTML=
  '<div class="qpr-top">'+
    '<div class="o" role="group" aria-label="快捷选项"></div>'+
    '<span class="st" role="status" aria-live="polite"></span>'+
    '<div class="qpr-acts">'+
      '<a class="qpr-board" target="_blank" rel="noopener noreferrer"></a>'+
      '<button type="button" class="h" aria-expanded="true"><span class="tt">收起</span><span class="tg" aria-hidden="true">▾</span></button>'+
    '</div>'+
  '</div>'+
  '<div class="b">'+
    '<div class="qpr-ta-wrap"><textarea rows="1" placeholder="边看边写反馈，点发送才提交（Ctrl/⌘+Enter）"></textarea></div>'+
    '<button type="button" class="sb">发送</button>'+
  '</div>';
document.body.appendChild(box);
var hd=box.querySelector('.h'),tt=box.querySelector('.tt'),tg=box.querySelector('.tg'),ob=box.querySelector('.o'),ta=box.querySelector('textarea'),st=box.querySelector('.st'),sb=box.querySelector('.sb'),bl=box.querySelector('.qpr-board');
bl.href=boardTarget.href;
bl.textContent=boardTarget.label;
bl.title=boardTarget.title;
bl.setAttribute('aria-label',boardTarget.title);
bl.setAttribute('data-board-known',boardTarget.known?'1':'0');
bl.addEventListener('mousedown',function(e){e.preventDefault();});
function hasDraft(){return !!(cur.choice||(ta.value||'').trim());}
function setStatus(msg,tone){st.textContent=msg||'';st.title=msg||'';if(tone)st.setAttribute('data-tone',tone);else st.removeAttribute('data-tone');}
function saveLocal(isDirty){try{if(!cur.choice&&!(ta.value||'').trim()&&!isDirty){sessionStorage.removeItem(storeKey);return;}sessionStorage.setItem(storeKey,JSON.stringify({choice:cur.choice,note:ta.value,dirty:!!isDirty,mtime:serverMtime}));}catch(e){}}
function readLocal(){try{var raw=sessionStorage.getItem(storeKey);return raw?JSON.parse(raw):null;}catch(e){return null;}}
function autoSize(){ta.style.height='34px';var h=Math.min(96,Math.max(34,ta.scrollHeight||34));ta.style.height=h+'px';syncPad();}
function syncPad(){
  if(basePad===null)basePad=parseFloat(getComputedStyle(document.body).paddingBottom)||0;
  var barH=Math.ceil(box.getBoundingClientRect().height||(open?84:34));
  var need=barH+(narrow?8:12)+20;
  document.body.style.paddingBottom=Math.max(basePad,need)+'px';
}
function syncLayout(){
  box.setAttribute('data-mode',narrow?'narrow':'wide');
  box.setAttribute('data-open',open?'1':'0');
  hd.setAttribute('aria-expanded',open?'true':'false');
  if(open){
    tt.textContent='收起';tg.textContent='▾';hd.setAttribute('aria-label','收起反馈栏');
  }else{
    tt.textContent=hasDraft()?(cur.sub&&!dirty?'反馈·已发':'反馈·草稿'):'反馈';
    tg.textContent='▴';hd.setAttribute('aria-label','展开反馈栏');
  }
  syncPad();
}
function setOpen(next,focusToggle){open=!!next;syncLayout();if(focusToggle){try{hd.focus();}catch(e){}}else if(open){try{ta.focus();}catch(e){}}}
hd.onclick=function(){setOpen(!open,false);};
window.addEventListener('resize',function(){narrow=isNarrow();syncLayout();});
box.addEventListener('keydown',function(e){
  e.stopPropagation();
  if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();submitNow();return;}
  if(e.key==='Escape'&&open){e.preventDefault();setOpen(false,true);}
});
box.addEventListener('keyup',function(e){e.stopPropagation();});
box.addEventListener('keypress',function(e){e.stopPropagation();});
function paint(){
  [].forEach.call(ob.children,function(b){
    var on=b.textContent===cur.choice;
    b.setAttribute('data-selected',on?'1':'0');
    b.setAttribute('aria-pressed',on?'true':'false');
    b.style.setProperty('background-color',on?'#1d4ed8':'#f8fafc','important');
    b.style.setProperty('color',on?'#ffffff':'#1e293b','important');
    b.style.setProperty('border-color',on?'#1d4ed8':'#98a2b3','important');
  });
}
opts.forEach(function(o){
  var b=document.createElement('button');b.type='button';b.className='qpr-opt';b.textContent=o;
  b.onclick=function(){cur.choice=(cur.choice===o?'':o);edited();paint();save();syncLayout();};
  ob.appendChild(b);
});
paint();
function hm(){var d=new Date();return ('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2);}
function post(o){return fetch('/_answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});}
// Serialize draft and submit requests. A late response may not mark newer input as sent.
var revision=0, pending=Promise.resolve(), savedRevision=0;
function edited(){
  revision++; dirty=true; cur.note=ta.value; cur.sub=''; lastSentKey='';
  saveLocal(true);setStatus('草稿未发','');
}
function persist(send){
  clearTimeout(tm);tm=null;
  var rev=revision, note=ta.value, choice=cur.choice, key=choice+'\u0000'+note;
  if(!choice&&!note.trim()){
    if(send)setStatus('先选一项或写一句','err');
    return;
  }
  if(send){
    if(sending)return;
    if(cur.sub&&!dirty&&lastSentKey===key){setStatus('已发送，改了再点发送','ok');return;}
    sending=true;sb.disabled=true;sb.textContent='发送中…';
  }else if(!dirty||sending&&rev===sendingRevision)return;
  if(send)sendingRevision=rev;
  pending=pending.then(async function(){
    if(!send&&(revision!==rev||savedRevision===rev))return;
    var now=new Date().toISOString();
    try{
      var r=await post({page:page,id:'page',q:'这一页',choice:choice,note:note,ts:now});
      if(!r.ok)throw new Error('save');
      if(send){
        r=await post({page:page,submit:['page'],ts:now});
        if(!r.ok)throw new Error('submit');
      }
      if(revision!==rev)return;
      savedRevision=rev;dirty=false;
      if(send){cur.sub=now;lastSentKey=key;}
      saveLocal(false);setStatus(send?'已发送 '+hm()+' · 板上会同步':'已记下 '+hm()+' · 点发送才提交',send?'ok':'');
      syncLayout();
    }catch(e){
      if(revision===rev){
        dirty=true;saveLocal(true);
        setStatus(send?'没发出去(服务没回应)，内容已保留':'没记下(服务没回应)，内容已保留','err');
      }
    }finally{
      if(send){sending=false;sb.disabled=false;sb.textContent='发送';}
    }
  });
}
var sendingRevision=-1;
function save(){persist(false);}
function submitNow(){persist(true);}
ta.addEventListener('input',function(){edited();autoSize();clearTimeout(tm);tm=setTimeout(save,1500);});
ta.addEventListener('blur',save);
sb.onclick=submitNow;
syncLayout();
fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){return r.ok?r.json():Promise.reject(new Error('http'));}).then(function(j){
  serverMtime=(j&&j.mtime!=null)?j.mtime:null;
  if(revision||sending)return;
  var a=j&&j.answers&&j.answers.page;
  var loc=readLocal();
  if(loc&&loc.mtime!=null&&serverMtime!=null&&loc.mtime!==serverMtime){try{sessionStorage.removeItem(storeKey);}catch(e){}loc=null;}
  if(loc&&loc.dirty&&(loc.choice||(loc.note||'').trim())){
    cur.choice=loc.choice||'';ta.value=cur.note=loc.note||'';cur.sub='';dirty=true;
    paint();autoSize();setStatus('本地草稿已保留(上次未存上)，点发送重试','err');syncLayout();return;
  }
  if(!a)return;
  cur.choice=a.choice||'';ta.value=cur.note=a.note||'';cur.sub=a.sub||'';dirty=false;lastSentKey=a.sub?(cur.choice+'\u0000'+cur.note):'';
  paint();autoSize();saveLocal(false);
  setStatus(a.sub?'已交过，改了再点发送':'上次草稿已恢复，点发送才提交',a.sub?'ok':'');
  syncLayout();
}).catch(function(){
  if(revision||sending)return;
  var loc=readLocal();
  if(loc&&(loc.choice||(loc.note||'').trim())){
    cur.choice=loc.choice||'';ta.value=cur.note=loc.note||'';cur.sub='';dirty=true;
    paint();autoSize();setStatus('离线草稿已保留，恢复后点发送','err');syncLayout();
  }
});
})();"""

    PAGE_PREV_JS = r"""(function(){if(window.__qpv)return;window.__qpv=1;
if(location.pathname.indexOf('/proposals/')<0||!window.fetch)return;
var page;try{page=decodeURIComponent(location.pathname.split('/').pop()||'')||'index.html';}catch(e){page='index.html';}
function z(n){return (n<10?'0':'')+n;}
function fm(ms){var d=new Date(ms);return isNaN(d.getTime())?'':z(d.getMonth()+1)+'-'+z(d.getDate())+' '+z(d.getHours())+':'+z(d.getMinutes());}
function isNarrow(){return (window.innerWidth||document.documentElement.clientWidth||950)<=640;}
fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(j){
var p=j&&j.prev,ks=p?Object.keys(p):[];if(!ks.length||document.querySelector('.q-prev-banner'))return;
var bn=document.createElement('div');bn.className='q-prev-banner';
var head=document.createElement('div');head.className='q-prev-head';
head.setAttribute('style','display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap');
var sum=document.createElement('div');sum.className='q-prev-summary';
head.appendChild(sum);bn.appendChild(head);
var host=document.getElementById('plan')||document.body;host.insertBefore(bn,host.firstChild);
var orphans=[],list=null,btn=null;
ks.forEach(function(k){var a=p[k]||{},el=document.createElement('div');el.className='q-prev';
el.setAttribute('style','margin:6px 0 10px;padding:6px 10px;border-left:3px solid #c0c4cc;background:#f4f5f7;color:#667085;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word');
var note=String(a.note||'').trim();
el.textContent='上一版你答的('+fm(Date.parse(a.ts))+'):'+(a.choice||'(没选)')+(note?'　补充:'+note:'');
var d=null;[].forEach.call(document.querySelectorAll('.decision'),function(x){if(x.id===k)d=x;});
if(d){var t=d.querySelector('h3');if(t&&t.nextSibling)d.insertBefore(el,t.nextSibling);else d.appendChild(el);}else orphans.push(el);});
var mtimeStr=fm(j.mtime),narrow=isNarrow(),expanded=!narrow,userToggled=false;
if(orphans.length){
  btn=document.createElement('button');btn.type='button';btn.className='q-prev-toggle';
  btn.setAttribute('style','border:1px solid #d4a448;background:#fff;color:#5c3d00;border-radius:6px;padding:2px 8px;font:12px/1.5 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap');
  head.appendChild(btn);
  list=document.createElement('div');list.className='q-prev-list';
  orphans.forEach(function(el){list.appendChild(el);});
  bn.appendChild(list);
  btn.onclick=function(){expanded=!expanded;userToggled=true;syncPrev();};
}
function syncPrev(){
  bn.setAttribute('data-mode',narrow?'narrow':'wide');
  bn.setAttribute('data-expanded',expanded?'1':'0');
  if(narrow){
    bn.setAttribute('style','margin:0 0 12px;padding:8px 10px;border-radius:8px;background:#fff7e0;border:1px solid #f0c36d;color:#5c3d00;font:13px/1.45 system-ui,-apple-system,sans-serif');
    sum.innerHTML='';
    var hb=document.createElement('b');hb.textContent='新版('+mtimeStr+' 改过)';sum.appendChild(hb);
    sum.appendChild(document.createTextNode(orphans.length?' · 需重答':' · 上一轮回答在原题下'));
  }else{
    bn.setAttribute('style','margin:0 0 16px;padding:10px 14px;border-radius:10px;background:#fff7e0;border:1px solid #f0c36d;color:#5c3d00;font:14px/1.6 system-ui,-apple-system,sans-serif');
    sum.innerHTML='';
    var hb2=document.createElement('b');hb2.textContent='这一页 '+mtimeStr+' 改过,是新版。';sum.appendChild(hb2);
    sum.appendChild(document.createTextNode('你上一轮的回答灰着放在原题下面,这一版的题要重新答。'));
  }
  if(list&&btn){
    list.style.display=expanded?'':'none';
    btn.setAttribute('aria-expanded',expanded?'true':'false');
    btn.textContent=expanded?'收起旧答复 ▾':('看旧答复'+(orphans.length>1?'('+orphans.length+')':'')+' ▸');
  }
}
syncPrev();
window.addEventListener('resize',function(){
  var nw=isNarrow();
  if(nw!==narrow){narrow=nw;if(!userToggled)expanded=!narrow;}
  syncPrev();
});
}).catch(function(){});
})();"""

    # ⭐ 1212 负责人开着旧方案页(内联的旧 plan.js 无自动换新)时,那条线重出页后也要自动换新:
    #   只在 /proposals/ 下且页面字节不含 plan-update-hint 时注入;无 .decision/.float/#resp 什么都不做。
    # 和新页共用轮询、编辑保护及滚动还原。老页前台还须失焦且 60 秒无交互。
    with open(os.path.join(os.path.dirname(__file__), "plan-kit", "plan.js"), encoding="utf-8") as _plan:
        _refresh = _plan.read().split("// BEGIN shared plan refresh", 1)[1].split("// END shared plan refresh", 1)[0]
    PLAN_REFRESH_JS = r"""(function(){if(window.__qprf)return;window.__qprf=1;
if(location.pathname.indexOf('/proposals/')<0||!window.fetch)return;
if(!document.querySelector('.decision,.float,#resp'))return;
var page;try{page=decodeURIComponent(location.pathname.split('/').pop()||'')||'index.html';}catch(e){page='index.html';}
""" + _refresh + r"""
var receipts={};
function fetchAnswers(){
  return fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){
    return r.ok?r.json():null;
  }).then(function(j){
    if(j)receipts=j;
    return j;
  });
}
function busy(){
  if(document.querySelector('main[inert],#anno-editor[open],.answer-retry:not([hidden]),.decision:not(.done) .ans:not([hidden]):not(:empty)'))return true;
  return Array.prototype.some.call(document.querySelectorAll('textarea,input[type=text],.decision input[type=radio],.decision input[type=checkbox]'),function(el){
    var d=el.closest('.decision');
    var saved=d&&((receipts.answers||{})[d.id]||(receipts.prev||{})[d.id]);
    // 默认推荐和默认复选项都是页面初始内容，取消勾选也可能是编辑。
    if(el.type==='radio'){
      if(el.checked===el.defaultChecked)return false;
      var selected=Array.prototype.find.call(d.querySelectorAll('input[type=radio]:checked'),function(r){return r.name===el.name;});
      return !saved||!selected||selected.value!==saved.choice;
    }
    if(el.type==='checkbox'){
      if(el.checked===el.defaultChecked)return false;
      if(saved&&el.classList.contains('batch-exc-c')){
        return el.checked!==(Array.isArray(saved.except)&&saved.except.map(String).indexOf(el.value)>=0);
      }
      return true;
    }
    return saved?el.value.trim()!==(saved.note||''):el.value!==el.defaultValue;
  });
}
planRefresh(page,true,fetchAnswers,busy,true);
})();"""

    # ⭐ 1210 #d41c(负责人 18:39 在审稿页点图:「我点开只能是这个小的，然后再按加号也放大不了」):
    #   原先只有一档「max-width:96vw」⇒ 小图点开还是小图,也没有任何放大手段。
    #   改成:点开默认按屏幕铺满(小图也放大到铺满);点图 / 滚轮 / 触控板捏合 / 双指 / + 键放大(至少到原图 1:1,
    #   原图本就比屏幕小时放到铺满的 3 倍),放大后拖动看;- / 0 / 再点一下回到铺满;点黑底、× 或 Esc 关;←/→ 翻页。
    #   否过什么、为什么:⛔ 不靠浏览器自带缩放(手机上 fixed 层里双指缩的是整页,图不跟着放大;他按加号没反应就是这个)。
    IMG_ZOOM_JS = r"""(function(){if(window.__qiz)return;window.__qiz=1;if(location.pathname.indexOf('/proposals/')<0)return;
var ov=null,im=null,cap=null,list=[],at=0,s=1,s0=1,tx=0,ty=0,nw=0,nh=0,pts={},drag=null,pinch=null,moved=false;
function ok(t){return t&&t.tagName==='IMG'&&!t.closest('a,button,.float,.q-img-zoom')&&!(t.naturalWidth&&t.naturalWidth<48);}
function W(){return ov.clientWidth;}function H(){return ov.clientHeight;}
function smax(){return Math.max(1,s0*3);}
function paint(){var w=nw*s,h=nh*s;
if(w<=W())tx=(W()-w)/2;else tx=Math.min(0,Math.max(W()-w,tx));
if(h<=H())ty=(H()-h)/2;else ty=Math.min(0,Math.max(H()-h,ty));
im.style.transform='translate('+tx+'px,'+ty+'px) scale('+s+')';im.style.cursor=s>s0*1.01?'grab':'zoom-in';}
function fit(){if(!nw)return;s0=Math.min((W()-24)/nw,(H()-56)/nh);s=s0;paint();}
function zoomAt(ns,cx,cy){ns=Math.max(s0,Math.min(smax(),ns));tx=cx-(cx-tx)*ns/s;ty=cy-(cy-ty)*ns/s;s=ns;paint();}
function show(i){at=(i+list.length)%list.length;var t=list[at];nw=0;im.style.transform='scale(0)';
im.onload=function(){nw=im.naturalWidth||1;nh=im.naturalHeight||1;im.style.width=nw+'px';im.style.height=nh+'px';fit();};
im.src=t.currentSrc||t.src;im.alt=t.alt||'';
cap.textContent=(t.alt?t.alt+'  ':'')+(list.length>1?(at+1)+' / '+list.length+'  ':'')+'点图放大 · 滚轮或双指缩放 · 拖动看 · '+(list.length>1?'←/→ 翻页 · ':'')+'Esc 关';}
function close(){if(ov){ov.remove();ov=null;}}
function other(){return [].some.call(document.body.children,function(x){if(x===ov)return false;var c=getComputedStyle(x);
return c.position==='fixed'&&c.display!=='none'&&c.visibility!=='hidden'&&x.offsetWidth>innerWidth*.8&&x.offsetHeight>innerHeight*.8;});}
document.addEventListener('click',function(e){var t=e.target;if(ov)return;if(!ok(t)||e.defaultPrevented)return;
setTimeout(function(){if(ov||other())return;open(t);},0);},false);
function btn(txt,css,fn){var b=document.createElement('button');b.type='button';b.textContent=txt;
b.setAttribute('style','padding:6px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.5);background:rgba(30,30,30,.7);color:#fff;font:600 15px/18px system-ui,-apple-system,sans-serif;cursor:pointer;'+(css||''));
b.addEventListener('click',function(e){e.stopPropagation();fn();});b.addEventListener('pointerdown',function(e){e.stopPropagation();});return b;}
function open(t){list=[].filter.call(document.images,ok);
ov=document.createElement('div');ov.className='q-img-zoom';ov.setAttribute('role','dialog');
ov.setAttribute('style','position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.92);overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none');
im=document.createElement('img');im.draggable=false;im.setAttribute('style','position:absolute;left:0;top:0;transform-origin:0 0;max-width:none;max-height:none;border-radius:4px;will-change:transform');
cap=document.createElement('div');cap.setAttribute('style','position:absolute;left:0;right:0;bottom:12px;text-align:center;color:#ddd;font:13px system-ui;pointer-events:none;text-shadow:0 1px 2px #000');
var bar=document.createElement('div');bar.setAttribute('style','position:absolute;top:10px;left:12px;display:flex;gap:8px');
bar.appendChild(btn('－','',function(){zoomAt(s/1.6,W()/2,H()/2);}));
bar.appendChild(btn('＋','',function(){zoomAt(s*1.6,W()/2,H()/2);}));
bar.appendChild(btn('铺满','',fit));
bar.appendChild(btn('× 关闭','',close));
ov.appendChild(im);ov.appendChild(cap);ov.appendChild(bar);document.body.appendChild(ov);
ov.addEventListener('wheel',function(e){e.preventDefault();var r=ov.getBoundingClientRect();zoomAt(s*Math.exp(-e.deltaY*(e.ctrlKey?0.01:0.002)),e.clientX-r.left,e.clientY-r.top);},{passive:false});
ov.addEventListener('pointerdown',function(e){ov.setPointerCapture&&ov.setPointerCapture(e.pointerId);pts[e.pointerId]={x:e.clientX,y:e.clientY};moved=false;var k=Object.keys(pts);
if(k.length===1)drag={x:e.clientX,y:e.clientY,tx:tx,ty:ty};
else if(k.length===2){var a=pts[k[0]],b=pts[k[1]];pinch={d:Math.hypot(a.x-b.x,a.y-b.y)||1,s:s};drag=null;}});
ov.addEventListener('pointermove',function(e){if(!pts[e.pointerId])return;pts[e.pointerId]={x:e.clientX,y:e.clientY};var k=Object.keys(pts),r=ov.getBoundingClientRect();
if(pinch&&k.length>=2){var a=pts[k[0]],b=pts[k[1]];moved=true;zoomAt(pinch.s*Math.hypot(a.x-b.x,a.y-b.y)/pinch.d,(a.x+b.x)/2-r.left,(a.y+b.y)/2-r.top);}
else if(drag){var dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(Math.abs(dx)+Math.abs(dy)>5)moved=true;if(moved){tx=drag.tx+dx;ty=drag.ty+dy;paint();}}});
function up(e){delete pts[e.pointerId];if(Object.keys(pts).length<2)pinch=null;if(!Object.keys(pts).length)drag=null;}
ov.addEventListener('pointerup',up);ov.addEventListener('pointercancel',up);
ov.addEventListener('click',function(e){if(moved){moved=false;return;}var r=ov.getBoundingClientRect(),cx=e.clientX-r.left,cy=e.clientY-r.top;
var onImg=cx>=tx&&cx<=tx+nw*s&&cy>=ty&&cy<=ty+nh*s;
if(!onImg){close();return;}if(s>s0*1.01)fit();else zoomAt(Math.max(1,s0*2.5),cx,cy);});
show(Math.max(0,list.indexOf(t)));}
addEventListener('resize',function(){if(ov&&nw){var f=s<=s0*1.01;s0=Math.min((W()-24)/nw,(H()-56)/nh);if(f)s=s0;s=Math.max(s,s0);paint();}});
document.addEventListener('keydown',function(e){if(!ov)return;var k=e.key;
if(k==='Escape')close();else if(e.key==='ArrowRight')show(at+1);else if(e.key==='ArrowLeft')show(at-1);
else if(k==='+'||k==='=')zoomAt(s*1.6,W()/2,H()/2);else if(k==='-'||k==='_')zoomAt(s/1.6,W()/2,H()/2);else if(k==='0')fit();else return;e.preventDefault();e.stopPropagation();},true);
var st=document.createElement('style');st.textContent='img{cursor:zoom-in}a img,.float img{cursor:pointer}';document.head.appendChild(st);})();"""

    PLAN_NOTE_JS = (
        "(function(){if(window.__qpn)return;window.__qpn=1;"
        "var ds=[].slice.call(document.querySelectorAll('.decision')),fl=(document.querySelector('.float')||(document.querySelector('.decision')&&document.body?(function(){var f=document.createElement('div');f.className='float';f.setAttribute('style','position:fixed;right:22px;bottom:22px;z-index:9;display:flex;gap:8px;align-items:center');document.body.appendChild(f);return f;})():null));"
        "if(!ds.length||!fl||!window.fetch)return;var page;try{page=decodeURIComponent(location.pathname.split('/').pop()||'')||'index.html';}catch(e){page='index.html';}"
        "var K='_overall',Q='整份方案的补充(不针对哪一题)',ov='',tm=null;"
        "function el(t,css,txt){var e=document.createElement(t);if(css)e.setAttribute('style',css);if(txt!=null)e.textContent=txt;return e;}"
        "var btn=el('button','background:#fff;color:#1d4ed8;box-shadow:0 0 0 1px #1d4ed8 inset,0 4px 14px rgba(0,0,0,.18)','✍ 写回答');btn.type='button';btn.className='q-plan-note-btn';"
        "btn.title='边看正文边写:选答哪一题,或写整份方案的补充';fl.insertBefore(btn,fl.firstChild);"
        "var P=el('div','position:fixed;right:22px;z-index:10;width:min(460px,calc(100vw - 44px));background:#fff;border:1px solid rgba(0,0,0,.18);"
        "border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.22);padding:10px 12px;font:14px/1.5 -apple-system,system-ui,sans-serif;color:#161C24');"
        "P.className='q-plan-note';P.hidden=true;"
        "var top=el('div','display:flex;gap:8px;align-items:center;margin-bottom:6px');top.appendChild(el('span','font-weight:600;white-space:nowrap','答哪一题'));"
        "var sel=el('select','flex:1;min-width:0;font:inherit;padding:3px 4px');var o0=el('option',null,'整份方案(总的补充)');o0.value=K;sel.appendChild(o0);"
        "ds.forEach(function(d,i){var o=el('option',null,(i+1)+'. '+(d.getAttribute('data-q')||d.id));o.value=d.id;sel.appendChild(o);});"
        "var x=el('button','border:0;background:none;color:#555;cursor:pointer;font:inherit;white-space:nowrap','收起');x.type='button';top.appendChild(sel);top.appendChild(x);"
        "var ta=el('textarea','width:100%;box-sizing:border-box;font:inherit;padding:6px 8px;border:1px solid rgba(0,0,0,.2);border-radius:8px;resize:vertical;max-height:40vh');"
        "ta.rows=6;ta.maxLength=8000;ta.placeholder='边看边写,页面照常滚;字自动存。收起这个框或离开这页,就自动发给 AI';"
        "var st=el('div','font-size:12px;color:#667;margin-top:4px;min-height:1em','');P.appendChild(top);P.appendChild(ta);P.appendChild(st);document.body.appendChild(P);"
        "function place(){P.style.bottom=Math.max(70,innerHeight-fl.getBoundingClientRect().top+10)+'px';}"
        "function dn(id){for(var i=0;i<ds.length;i++)if(ds[i].id===id)return ds[i];return null;}"
        "function nt(d){return d&&d.querySelector('.note');}"
        "function again(){try{if(window.__qpsLater)window.__qpsLater();}catch(e){}}"
        "function load(cb){fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'}).then(function(r){return r.json();})"
        ".then(function(j){var a=j&&j.answers&&j.answers[K];ov=(a&&a.note)||'';cb();}).catch(function(){cb();});}"
        "function fill(){var n=nt(dn(sel.value));ta.value=n?n.value:ov;st.textContent=n?'写进这一题的补充(和页上那一题是同一份)':'';}"
        "function saveOv(){clearTimeout(tm);tm=null;ov=ta.value;var v=ta.value.trim();"
        "fetch('/_answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(v?{page:page,id:K,q:Q,choice:'',note:v,ts:new Date().toISOString()}:{page:page,id:K,clear:true})})"
        ".then(function(r){if(!r.ok)throw 0;st.textContent=v?'已存(还没发给 AI;收起这个框或离开这页就自动发)':'';again();}).catch(function(){st.textContent='没存上(伺服没回),字还在框里';});}"
        "ta.addEventListener('input',function(){var n=nt(dn(sel.value));"
        "if(n){n.value=ta.value;n.dispatchEvent(new Event('input',{bubbles:true}));again();}else{st.textContent='…';clearTimeout(tm);tm=setTimeout(saveOv,900);}});"
        "ta.addEventListener('blur',function(){var n=nt(dn(sel.value));if(n)n.dispatchEvent(new Event('blur'));else if(tm)saveOv();});"
        "sel.addEventListener('change',function(){if(tm)saveOv();fill();try{ta.focus();}catch(e){}});"
        "btn.addEventListener('mousedown',function(e){e.preventDefault();});"
        "btn.addEventListener('click',function(){if(!P.hidden){closeSend();return;}load(function(){fill();P.hidden=false;place();try{ta.focus();}catch(e){}});});"
        "function closeSend(){var n=nt(dn(sel.value));if(n)n.dispatchEvent(new Event('blur'));if(tm)saveOv();P.hidden=true;setTimeout(function(){try{if(window.__qpsSubAll)window.__qpsSubAll(false);}catch(e){}again();},1200);}"
        "x.addEventListener('click',closeSend);"
        "addEventListener('resize',function(){if(!P.hidden)place();});"
        "addEventListener('pagehide',function(){if(tm)saveOv();});})();"
    )
    # 1027(同一件 ①):板上的卡只出方案页的一题(ask --deep-q 只连一题),他看不出这页还有几题没答 ⇒ kit 按页取题目清单画在卡上。
    #   GET /_plan-qs?page=<方案页文件名> → {"qs":[{id, q}]}(按页面上的 .decision 元素读;按修改时间缓存;读不到 ⇒ 空表)
    PLAN_QS_CACHE = {}

    def _plan_qs(self):
        import html as _h, json, re, urllib.parse
        q = urllib.parse.urlparse(self.path)
        page = os.path.basename(urllib.parse.unquote((urllib.parse.parse_qs(q.query).get("page") or [""])[0])).strip()
        if not page or len(page) > 200 or page.startswith(".") or not re.search(r"\.html?$", page):
            return self._send_bytes(400, b'{"error":"bad page"}')
        f = os.path.join(ROOT, "proposals", page)
        try:
            mt = os.path.getmtime(f)
        except OSError:
            return self._send_bytes(200, b'{"qs":[]}')
        hit = self.PLAN_QS_CACHE.get(f)
        if not hit or hit[0] != mt:
            body = BP.read_board_snapshot(f, errors="replace")
            qs = []
            for m in re.finditer(r'<[a-z]+\b[^>]*\bclass="decision\b[^"]*"[^>]*>', body):
                i = re.search(r'\bid="([^"]+)"', m.group(0))
                dq = re.search(r'\bdata-q="([^"]*)"', m.group(0))
                if i:
                    qs.append({"id": _h.unescape(i.group(1)), "q": _h.unescape(dq.group(1)) if dq else _h.unescape(i.group(1))})
            hit = self.PLAN_QS_CACHE[f] = (mt, qs)
        return self._send_bytes(200, json.dumps({"qs": hit[1]}, ensure_ascii=False).encode("utf-8"))

    ANS_IMG_DIR = os.path.join(os.path.expanduser(os.environ.get("BOARD_ANSWER_MEDIA") or BP.state("board-server", "answer-media")))

    def _ans_img_save(self, data, json):
        """POST /_answer-image {data: data:image/...;base64,…} ⇒ 存进 ANS_IMG_DIR,回 {ok, file}。只收四种图,单张 ≤ 15MB。"""
        import base64, re, secrets, time
        src = str(data.get("data") or "")
        m = re.match(r"data:(image/(?:png|jpeg|webp|gif));base64,", src)
        if not m:
            return self._send_bytes(400, json.dumps({"ok": False, "error": "只收 png / jpg / webp / gif"}, ensure_ascii=False).encode("utf-8"))
        try:
            blob = base64.b64decode(src[m.end():], validate=False)
        except (ValueError, TypeError):
            return self._send_bytes(400, json.dumps({"ok": False, "error": "图片数据坏了"}, ensure_ascii=False).encode("utf-8"))
        if not blob or len(blob) > 15 * 1024 * 1024:
            return self._send_bytes(400, json.dumps({"ok": False, "error": "空图或超过 15MB"}, ensure_ascii=False).encode("utf-8"))
        os.makedirs(self.ANS_IMG_DIR, exist_ok=True)
        name = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3) + self.IMG_EXT[m.group(1)]
        with open(os.path.join(self.ANS_IMG_DIR, name), "xb") as fh:
            fh.write(blob)
        return self._send_bytes(200, json.dumps({"ok": True, "file": name}, ensure_ascii=False).encode("utf-8"))

    def _ans_img_get(self):
        """GET /_answer-media/<文件名> ⇒ 发那张图;文件名只认 [\\w.-],不出目录。"""
        import re, urllib.parse
        n = urllib.parse.unquote(urllib.parse.urlparse(self.path).path[len("/_answer-media/"):])
        ext = os.path.splitext(n)[1].lower()
        f = os.path.join(self.ANS_IMG_DIR, n)
        if not re.match(r"^[\w.-]+$", n) or ext not in (".png", ".jpg", ".webp", ".gif") or not os.path.isfile(f):
            return self._send_bytes(404, b'{"error":"not found"}')
        ct = {".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif"}[ext]
        return self._send_bytes(200, open(f, "rb").read(), ct)

    @staticmethod
    def _csp_source_allows_local_script(tok):
        if tok in ("'self'", "*", "http:"):
            return True
        if tok.startswith("'") or tok.endswith(":"):
            return False
        return bool(re.fullmatch(
            r"(?:http://)?(?:127\.0\.0\.1|\[::1\]|(?:[a-z0-9-]+\.)*localhost)(?::(?:\d+|\*))?/?",
            tok,
        ))

    @classmethod
    def _csp_blocks_external_scripts(cls, body):
        """检测 HTML 是否通过 <meta http-equiv="Content-Security-Policy"> 禁止加载同源外链脚本。"""
        if not body or b"http-equiv" not in body.lower():
            return False
        from html.parser import HTMLParser
        policies = []

        class _MetaCSP(HTMLParser):
            def handle_starttag(self, tag, attrs):
                if tag != "meta":
                    return
                seen = {}
                for k, v in attrs:
                    kl = (k or "").lower()
                    if kl not in seen:
                        seen[kl] = v
                if (seen.get("http-equiv") or "").strip().lower() == "content-security-policy":
                    content = seen.get("content")
                    if content is not None:
                        policies.extend(content.split(","))

        _MetaCSP().feed(body.decode("utf-8", errors="ignore"))
        for policy in policies:
            directives = {}
            for raw in policy.split(";"):
                parts = raw.strip().split()
                if not parts:
                    continue
                name = parts[0].lower()
                if name not in directives:
                    directives[name] = [p.lower() for p in parts[1:]]
            if "script-src-elem" in directives:
                sources = directives["script-src-elem"]
            elif "script-src" in directives:
                sources = directives["script-src"]
            elif "default-src" in directives:
                sources = directives["default-src"]
            else:
                continue
            if not sources or "'strict-dynamic'" in sources:
                return True
            if not any(cls._csp_source_allows_local_script(tok) for tok in sources):
                return True
        return False

    def _html_with_saver(self):
        """GET 一个 .html ⇒ 原样加上存图脚本的 <script> 再发;不是 html ⇒ None(交给父类照常发)。"""
        import urllib.parse
        f = self.translate_path(urllib.parse.urlparse(self.path).path)
        if os.path.isdir(f):
            f = os.path.join(f, "index.html")
            if not os.path.isfile(f):
                return None
        if not f.endswith(".html"):
            return None
        try:
            body = BP.read_board_bytes(f)
        except FileNotFoundError:
            self.send_error(404)
            return True
        except OSError:
            self.send_error(503)
            return True
        if self._csp_blocks_external_scripts(body):
            self._send_bytes(200, body, "text/html; charset=utf-8")
            return True
        if os.path.dirname(f) == os.path.join(ROOT, "proposals"):
            try:
                body = _proposal_image_urls(body, f)
            except Exception:
                self._send_bytes(200, body, "text/html; charset=utf-8")
                return True
        tag = (b'<script src="/_img-save.js" defer></script><script src="/_ans-img.js" defer></script>'
               b'<script src="/_plan-sub.js" defer></script><script src="/_plan-note.js" defer></script>'
               b'<script src="/_img-zoom.js" defer></script>'
               b'<script src="/_page-reply.js" defer></script>'
               b'<script src="/_page-prev.js" defer></script>')
        if urllib.parse.urlparse(self.path).path.startswith("/proposals/") and b"plan-update-hint" not in body:
            tag += b'<script src="/_plan-refresh.js" defer></script>'
        i = body.lower().rfind(b"</body>")
        body = body[:i] + tag + body[i:] if i >= 0 else body + tag
        self._send_bytes(200, body, "text/html; charset=utf-8")
        return True

    def _send_bytes(self, code, body, ctype="application/json; charset=utf-8", extra_headers=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra_headers or ()):
            self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _harness_helpers_local_ok(self):
        import ipaddress
        from urllib.parse import urlsplit
        try:
            peer = ipaddress.ip_address(self.client_address[0])
            raw_host = (self.headers.get("Host") or "").strip()
            if not raw_host:
                return False
            host = urlsplit("http://" + raw_host)
            hname = (host.hostname or "").lower()
            local_host = bool(hname and re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*localhost|127\.0\.0\.1|::1", hname))
            if (not peer.is_loopback or not local_host
                    or host.username or host.password or host.path or host.query or host.fragment):
                return False
            expected_netloc = host.netloc.lower()
            origin = self.headers.get("Origin")
            if origin is not None:
                o = urlsplit(origin.strip())
                if (o.scheme.lower() != "http" or o.netloc.lower() != expected_netloc
                        or o.path or o.query or o.fragment or o.username or o.password):
                    return False
            referer = self.headers.get("Referer")
            if referer is not None:
                r = urlsplit(referer.strip())
                if r.scheme.lower() != "http" or r.netloc.lower() != expected_netloc:
                    return False
            sfs = self.headers.get("Sec-Fetch-Site")
            if sfs not in (None, "same-origin", "none"):
                return False
            if sfs == "none" and (origin is not None or referer is not None):
                return False
            return True
        except ValueError:
            return False

    def _helpers_error_body(self, prefix, err):
        import json
        payload = {
            "error": f"{prefix} {err.kind}",
            "status": "loading" if err.kind == "loading" else "error",
            "initial_load": err.initial_load,
            "retrying": err.retrying,
        }
        if err.last_updated_at and not err.initial_load:
            payload["last_updated_at"] = err.last_updated_at
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def _harness_helpers_get(self):
        import subprocess
        if not self._harness_helpers_local_ok():
            return self._send_bytes(403, b'{"error":"local same-origin request required"}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS)
        if "?" in self.path:
            return self._send_bytes(400, b'{"error":"query parameters not allowed"}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS)
        try:
            body = _harness_helpers_snapshot()
        except _HelpersUnavailableError as err:
            return self._send_bytes(503, self._helpers_error_body("harness helpers", err),
                                    extra_headers=_HARNESS_HELPERS_HEADERS)
        except subprocess.TimeoutExpired:
            return self._send_bytes(503, b'{"error":"harness helpers timeout","status":"error","retrying":true}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS)
        except (OSError, ValueError, RuntimeError):
            return self._send_bytes(503, b'{"error":"harness helpers unavailable","status":"error","retrying":true}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS)
        return self._send_bytes(200, body, extra_headers=_HARNESS_HELPERS_HEADERS)

    def _board_helpers_get(self):
        import subprocess
        if not self._harness_helpers_local_ok():
            return self._send_bytes(403, b'{"error":"local same-origin request required"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        if "?" in self.path:
            return self._send_bytes(400, b'{"error":"query parameters not allowed"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        board_name, ref_code = _board_helpers_referer_board(self.headers.get("Referer"), root=ROOT)
        if ref_code == 400:
            return self._send_bytes(400, b'{"error":"invalid board referer"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        if ref_code == 404 or not board_name:
            return self._send_bytes(404, b'{"error":"board not found"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        try:
            line = _board_helpers_resolve_line(board_name)
        except subprocess.TimeoutExpired:
            return self._send_bytes(503, b'{"error":"board line registry timeout","status":"error","retrying":true}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        except (OSError, ValueError, RuntimeError):
            return self._send_bytes(503, b'{"error":"board line registry unavailable","status":"error","retrying":true}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        if not line:
            return self._send_bytes(404, b'{"error":"unmapped board"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        try:
            body = _harness_helpers_snapshot(line=line, include_line=True, board_name=board_name)
        except _HelpersUnavailableError as err:
            return self._send_bytes(503, self._helpers_error_body("board helpers", err),
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        except subprocess.TimeoutExpired:
            return self._send_bytes(503, b'{"error":"board helpers timeout","status":"error","retrying":true}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        except (OSError, ValueError, RuntimeError):
            return self._send_bytes(503, b'{"error":"board helpers unavailable","status":"error","retrying":true}',
                                    extra_headers=_BOARD_HELPERS_HEADERS)
        return self._send_bytes(200, body, extra_headers=_BOARD_HELPERS_HEADERS)

    # ⭐ 0908 负责人:面板被拆后右侧会留一个 launch.json 的「▶ 状态板」按钮,点了却进总览 —— 桌面端只接受 origin 不接受路径。
    #   ⇒ 用 Host 区分:`http://<alias>.localhost:8777`(Chromium 把 *.localhost 全解析到回环)。alias = 板顶 eyebrow 的
    #   workline slug,表由 boards-index.py 写在 webroot/_hosts.json;命中就 302 到那块板。各线在自己 worktree 的
    #   .claude/launch.json 里写 {"name":"状态板","url":"http://<alias>.localhost:8777","port":8777} 即可一键回到自己的板。
    def _host_redirect(self):
        import json, re, urllib.parse
        if self.path.split("?", 1)[0] not in ("/", "/index.html"):
            return False
        host = (self.headers.get("Host") or "").lower()
        m = re.fullmatch(r"([a-z0-9][a-z0-9-]*)\.localhost(?::\d+)?", host)
        if not m:
            return False
        try:
            table = json.load(open(os.path.join(ROOT, "_hosts.json"), encoding="utf-8"))
        except (OSError, ValueError):
            return False
        target = table.get(m.group(1))
        if not target:
            return False
        self.send_response(302)
        self.send_header("Location", "/" + urllib.parse.quote(target))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        return True

    @staticmethod
    def _load_board_directory():
        import importlib
        try:
            return importlib.import_module("board_directory")
        except ImportError:
            return None

    def _line_directory_get(self):
        import json, subprocess
        from urllib.parse import parse_qs, urlsplit
        if not self._harness_helpers_local_ok():
            return self._send_bytes(
                403,
                b'{"error":"local same-origin request required"}',
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )
        qs = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        if any(k != "refresh" for k in qs):
            return self._send_bytes(
                400,
                b'{"error":"unsupported query parameter"}',
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )
        BD = self._load_board_directory()
        if BD is None:
            return self._send_bytes(
                404,
                b'{"error":"line directory not available"}',
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )
        try:
            payload = BD.build_directory_payload(web_root=ROOT, use_cache=False, strict_sources=True)
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            return self._send_bytes(200, body, extra_headers=_HARNESS_HELPERS_HEADERS)
        except (subprocess.TimeoutExpired, OSError, ValueError, RuntimeError):
            return self._send_bytes(
                503,
                b'{"error":"line directory unavailable"}',
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )

    def _line_directory_html_get(self):
        if not self._harness_helpers_local_ok():
            return self._send_bytes(
                403,
                b"local same-origin request required",
                "text/plain; charset=utf-8",
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )
        BD = self._load_board_directory()
        if BD is None:
            return self._send_bytes(
                404,
                b"line directory not available",
                "text/plain; charset=utf-8",
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )
        try:
            body = BD.render_html().encode("utf-8")
            return self._send_bytes(
                200,
                body,
                "text/html; charset=utf-8",
                extra_headers=(
                    ("X-Content-Type-Options", "nosniff"),
                    ("Cache-Control", "no-store"),
                    ("Cross-Origin-Resource-Policy", "same-origin"),
                ),
            )
        except Exception:
            return self._send_bytes(
                503,
                b"directory unavailable",
                "text/plain; charset=utf-8",
                extra_headers=_HARNESS_HELPERS_HEADERS,
            )

    def do_GET(self):
        import time as _time
        t0 = _time.monotonic()
        path_only = self.path.split("?", 1)[0]
        try:
            return self._do_get_inner(path_only)
        finally:
            dt_ms = (_time.monotonic() - t0) * 1000.0
            if dt_ms >= _LATENCY_LOG_SLOW_MS:
                _latency_log("http_slow", path=path_only, ms=int(dt_ms))

    def _do_get_inner(self, path_only):
        if self._host_redirect():
            return
        if path_only == "/__wake_health":
            import json
            return self._send_bytes(200, json.dumps(_wake_health_load()).encode("utf-8"))
        if path_only == "/_harness_helpers.json":
            return self._harness_helpers_get()
        if path_only == "/_board_helpers.json":
            return self._board_helpers_get()
        if path_only == "/_line_directory.json":
            return self._line_directory_get()
        if path_only == "/directory" or path_only.startswith("/directory/"):
            if not self._harness_helpers_local_ok():
                return self._send_bytes(
                    403,
                    b"local same-origin request required",
                    "text/plain; charset=utf-8",
                    extra_headers=_HARNESS_HELPERS_HEADERS,
                )
            if path_only in ("/directory", "/directory/", "/directory/index.html"):
                return self._line_directory_html_get()
        if self.path.split("?", 1)[0] == "/_answers":
            return self._ans_get()
        if self.path.split("?", 1)[0] == "/_pane-handoff":
            return self._pane_handoff_get()
        ap = self._ack_path()
        if ap is not None:
            if ap == "":
                return self._send_bytes(400, b'{"error":"bad board"}')
            try:
                body = open(ap, "rb").read() if os.path.exists(ap) else b"{}"
            except OSError:
                body = b"{}"
            return self._send_bytes(200, body)
        if self.path.split("?", 1)[0] == "/_img-save.js":
            return self._send_bytes(200, self.IMG_SAVE_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_ans-img.js":
            return self._send_bytes(200, self.ANS_IMG_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_plan-sub.js":
            return self._send_bytes(200, self.PLAN_SUB_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_plan-note.js":
            return self._send_bytes(200, self.PLAN_NOTE_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_page-prev.js":
            return self._send_bytes(200, self.PAGE_PREV_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_plan-refresh.js":
            return self._send_bytes(200, self.PLAN_REFRESH_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_page-reply.js":
            return self._send_bytes(200, self.PAGE_REPLY_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_img-zoom.js":
            return self._send_bytes(200, self.IMG_ZOOM_JS.encode("utf-8"), "application/javascript; charset=utf-8")
        if self.path.split("?", 1)[0] == "/_plan-qs":
            return self._plan_qs()
        if self.path.startswith("/_answer-media/"):
            return self._ans_img_get()
        try:
            self._note_fetch()
        except Exception:
            pass
        if self._html_with_saver():
            return
        return super().do_GET()

    def _open_external(self, json):
        """⭐ 1113 负责人(经示例-基建 #a7f3):外部网站(主站 example.invalid 等)在 App 内置面板里打开卡很久、加载不出来 ⇒
        板上点外部链接时,kit 发 POST /_open,这里用系统默认浏览器(他的是 ego)打开。
        只认本机页面发来的(Origin / Referer 是 127.0.0.1 / localhost / *.localhost),只认 http / https,别的一律拒。"""
        import subprocess
        from urllib.parse import urlsplit
        src = self.headers.get("Origin") or self.headers.get("Referer") or ""
        host = (urlsplit(src).hostname or "").lower()
        if not (host in ("127.0.0.1", "localhost") or host.endswith(".localhost")):
            return self._send_bytes(403, b'{"ok":false,"error":"origin"}')
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 4096:      # 依据: 网址上限按 4 KB,足够任何正常入口
                raise ValueError("size")
            data = json.loads(self.rfile.read(n).decode("utf-8"))
            url = str((data or {}).get("url") or "")
            u = urlsplit(url)
            if u.scheme not in ("http", "https") or not u.hostname or any(ord(c) < 32 for c in url):
                raise ValueError("url")
            subprocess.Popen(["/usr/bin/open", url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (ValueError, OSError) as e:
            return self._send_bytes(400, json.dumps({"ok": False, "error": str(e)[:60]}).encode("utf-8"))
        return self._send_bytes(200, b'{"ok":true}')

    def _projection_issue(self, json):
        """把实际页面对账差异投到现有板报警队列。"""
        import datetime, ipaddress, subprocess
        from urllib.parse import urlsplit

        def reject(code, message):
            return self._send_bytes(code, json.dumps({"error": message}).encode("utf-8"))

        try:
            peer = ipaddress.ip_address(self.client_address[0])
            host = urlsplit("http://" + self.headers.get("Host", ""))
            origin = self.headers.get("Origin")
            local_host = host.hostname and re.fullmatch(r"(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|::1", host.hostname)
            if (not peer.is_loopback or not local_host or host.username or host.path or host.query or host.fragment
                    or (origin and origin != "http://" + host.netloc)
                    or self.headers.get("Sec-Fetch-Site") not in (None, "same-origin")):
                return reject(403, "local same-origin request required")
        except ValueError:
            return reject(403, "invalid origin")
        if self.headers.get_content_type() != "application/json":
            return reject(415, "JSON required")

        try:
            size = int(self.headers.get("Content-Length") or 0)
            # 沿用答案接口的 64 KiB 请求体边界；超限整次拒绝，页面保留未送达提示。
            if not 0 < size <= 65536:
                return reject(413, "invalid projection issue size")
            data = json.loads(self.rfile.read(size).decode("utf-8"))
            if not isinstance(data, dict) or set(data) != {"parent", "child", "missing", "extra"}:
                raise ValueError("invalid projection fields")
            parent, child = data["parent"], data["child"]
            if (not all(isinstance(name, str) and re.fullmatch(r"[^.\s/\\][^/\\\x00-\x1f\x7f]*\.html", name)
                        for name in (parent, child)) or parent == child):
                raise ValueError("invalid board names")
            missing, extra = data["missing"], data["extra"]
            for ids in (missing, extra):
                if not isinstance(ids, list) or not all(isinstance(key, str) and re.fullmatch(r"[^\s\x00-\x1f\x7f]+", key) for key in ids):
                    raise ValueError("invalid card IDs")
            missing, extra = sorted(set(missing)), sorted(set(extra))
            if not (missing or extra) or set(missing).intersection(extra):
                raise ValueError("invalid card difference")
        except (OSError, ValueError):
            return reject(400, "invalid projection issue")

        title = "子卡投影对账不一致"
        detail = f"{parent} → {child}，缺：{'、'.join(missing) or '无'}；多：{'、'.join(extra) or '无'}"
        evidence = [datetime.date.today().isoformat(), parent, child, missing, extra]
        hook = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", "own-board.js")
        # 否过什么、为什么：另写队列或重算行号会使两端漂移。沿用 plan.py 的 Node 调用，
        # 格式、行号、去重和排空全部由 reportBoardIssue 负责。
        env = dict(os.environ)
        env.setdefault("BOARD_HOOK_ALARM_DIR", BP.state("board-server", "hook-alarms"))
        env.setdefault("BOARD_HOOK_WAKE_LOG", BP.state("board-wake.log"))
        try:
            subprocess.run(
                ["node", "-e",
                 "const [title, detail, dailyKey] = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
                 "if (!require(process.argv[1]).reportBoardIssue('board-projection', title, detail,"
                 "{ failed: false, dailyKey })) process.exitCode = 1;", hook],
                input=json.dumps([title, detail, evidence], ensure_ascii=True),
                text=True, env=env, timeout=10, check=True,  # 与 plan.py 的报警入队预算相同
            )
        except (OSError, subprocess.SubprocessError) as exc:
            print(f"子卡投影报警入队失败：{exc}", file=sys.stderr)
            return reject(503, "projection issue queue unavailable")
        return self._send_bytes(200, b'{"ok":true}')

    def do_POST(self):
        import json
        if self.path.split("?", 1)[0] == "/_harness_helpers.json":
            return self._send_bytes(405, b'{"error":"method not allowed"}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS + (("Allow", "GET"),))
        if self.path.split("?", 1)[0] == "/_board_helpers.json":
            return self._send_bytes(405, b'{"error":"method not allowed"}',
                                    extra_headers=_BOARD_HELPERS_HEADERS + (("Allow", "GET"),))
        if self.path.split("?", 1)[0] == "/_line_directory.json":
            return self._send_bytes(405, b'{"error":"method not allowed"}',
                                    extra_headers=_HARNESS_HELPERS_HEADERS + (("Allow", "GET"),))
        if self.path.split("?", 1)[0] == "/_projection-issue":
            return self._projection_issue(json)
        if self.path.split("?", 1)[0] == "/_save-image":
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if n <= 0 or n > 64 * 1024 * 1024:
                return self._send_bytes(413, b'{"ok":false,"error":"size"}')
            try:
                data = json.loads(self.rfile.read(n).decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("not an object")
                return self._img_save(data, json)
            except (ValueError, OSError) as e:
                return self._send_bytes(400, json.dumps({"ok": False, "error": str(e)[:80]}, ensure_ascii=False).encode("utf-8"))
        if self.path.split("?", 1)[0] == "/_answer-image":
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if n <= 0 or n > 24 * 1024 * 1024:
                return self._send_bytes(413, b'{"ok":false,"error":"size"}')
            try:
                data = json.loads(self.rfile.read(n).decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("not an object")
                return self._ans_img_save(data, json)
            except (ValueError, OSError) as e:
                return self._send_bytes(400, json.dumps({"ok": False, "error": str(e)[:80]}, ensure_ascii=False).encode("utf-8"))
        if self.path.split("?", 1)[0] == "/_open":
            return self._open_external(json)
        if self.path.split("?", 1)[0] == "/_answer":
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            # 依据: 答案接口现有 64 KiB 请求体边界；超限整次拒绝并告诉调用方未保存。
            if n <= 0 or n > 65536:
                return self._send_bytes(413, '{"error":"答案请求体需为 1 到 65536 字节，本次未保存"}'.encode("utf-8"))
            try:
                data = json.loads(self.rfile.read(n).decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("not an object")
            except ValueError:
                return self._send_bytes(400, b'{"error":"bad json"}')
            return self._ans_post(data, json)
        ap = self._ack_path()
        if ap is None:
            return self._send_bytes(404, b'{"error":"not found"}')
        if ap == "":
            return self._send_bytes(400, b'{"error":"bad board"}')
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0 or n > 262144:
            return self._send_bytes(413, b'{"error":"size"}')
        raw = self.rfile.read(n)
        try:
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("not an object")
        except ValueError:
            return self._send_bytes(400, b'{"error":"bad json"}')
        # ⭐ 0907 22:3x 记忆助手实测:整份替换 + 连点 = 后到的盖掉先到的(33 条只剩 16)。⇒ 伺服端**逐 key 合并**,永远不整份替换:
        #   v2 增量 {set:{k:rec} 硬写, soft:{k:rec} 只在现有那条没被他点过(无 t / 无 popped)时写, del:[k]};
        #   旧格式(整份)也按「并集覆盖」合并,不删缺席的 key。⚠ 0910 起伺服是多线程,串行靠 _ACK_LOCK(见顶部),⛔ 别拿掉。回整份给客户端采纳。
        with _ACK_LOCK:
            return self._ack_merge(ap, data, json)

    def _ack_merge(self, ap, data, json):
        try:
            cur = json.load(open(ap, encoding="utf-8")) if os.path.exists(ap) else {}
            if not isinstance(cur, dict):
                cur = {}
        except (OSError, ValueError):
            cur = {}
        if data.get("v") == 2:
            for k, rec in (data.get("set") or {}).items():
                if isinstance(rec, dict):
                    cur[k] = rec
            for k, rec in (data.get("soft") or {}).items():
                old = cur.get(k)
                if isinstance(rec, dict) and not (isinstance(old, dict) and (old.get("t") or old.get("popped"))):
                    cur[k] = rec
            for k in (data.get("del") or []):
                cur.pop(str(k), None)
        else:
            for k, rec in data.items():
                if isinstance(rec, dict):
                    cur[k] = rec
        os.makedirs(self.ACK_DIR, exist_ok=True)
        tmp = ap + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(cur, fh, ensure_ascii=False)
        os.replace(tmp, ap)
        return self._send_bytes(200, json.dumps(cur, ensure_ascii=False).encode("utf-8"))

    def _note_fetch(self):
        import json, os, time
        # 只算浏览器(面板)的拉取:curl / python 之类脚本拉一下不代表有人在看;同侪条的拉取带 Referer=板本身 ⇒ 归到那块板名下。
        #   1110:判法抽成模块级纯函数 _fetch_target(逐字同原判法),顺带取出面板标记
        name, mark = _fetch_target(self.path, self.headers.get("User-Agent"), self.headers.get("Referer"))
        if not name:
            return
        d = BP.state("board-server")
        os.makedirs(d, exist_ok=True)
        f = os.path.join(d, "last-fetch.json")
        try:
            data = json.load(open(f, encoding="utf-8"))
        except Exception:
            data = {}
        data[name] = int(time.time())
        tmp = f + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False)
        os.replace(tmp, f)
        try:                                   # 1117 打开历史:写不进去静默,不影响响应
            _note_open(os.path.join(d, "open-history.jsonl"), name, mark, time.time())
        except Exception:
            pass
        # ⭐ 1110 面板归属:带了合格标记的再记一份「哪个面板此刻在拉哪块板」;写不进去静默,不影响响应
        if mark:
            try:
                _note_pane(os.path.join(d, "pane-fetch.json"), mark, name, time.time())
            except Exception:
                pass


# ⭐ 1110 面板归属(状态板线):last-fetch.json 只记「这块板最近一次被拉」,不分是哪个会话的面板拉的 ⇒
#   别的会话的面板开着它,本会话也被判成开着(负责人 11-09:「挂到板上了」他在这个会话右边找不到)。
#   ⇒ kit.js 的定时拉取带 ?s=<面板标记>(AI navigate 时带进地址、页面记进 sessionStorage),这里另记一份
#   pane-fetch.json = {标记: {"board": 板文件名, "t": 秒}};board.py _pane_tail 与面板检查钩子据此核「本会话的面板此刻指向哪块板」。
#   last-fetch.json 照旧写(别处在读),一个字不改它的判法。
PANE_MARK_LEN = 10          # 依据: 与 board.py PANE_MARK_LEN 同长(sha1 前 10 位十六进制,1110 面板归属)
PANE_KEEP_S = 7 * 86400     # 依据: 会话很少活过一周;清掉的标记只会让那个面板下次拉取时重新记上,不丢判断,只防文件无限长


def _pane_s(q):
    """query 串 → 合格的面板标记(10 位小写十六进制);没有 / 不合格 ⇒ None。"""
    import urllib.parse
    m = (urllib.parse.parse_qs((q or "").split("#", 1)[0], keep_blank_values=True).get("s") or [""])[0]
    return m if len(m) == PANE_MARK_LEN and all(c in "0123456789abcdef" for c in m) else None


def _fetch_target(path, ua, referer):
    """纯函数(1110 抽出,不依赖 handler):一次 GET → (板文件名, 面板标记)。不算面板拉取 ⇒ (None, None);没带合格标记 ⇒ (板, None)。
    板名判法与原 _note_fetch 逐字相同:只算浏览器;_peers.json 归到 Referer 那块板;不是 .html / 以 _ 开头 / index.html 不算。
    标记:板页面本身看自己的 query;_peers.json 先看自己的 query,没有再看 Referer 的 query。"""
    import urllib.parse
    ua = (ua or "").lower()
    if not ua or ua.startswith(("curl", "python", "wget", "httpie")):
        return None, None
    path = path or ""
    name = os.path.basename(urllib.parse.unquote(path.split("?", 1)[0]))
    q = path.split("?", 1)[1] if "?" in path else ""
    if (urllib.parse.parse_qs(q.split("#", 1)[0]).get("proj") or [""])[0] == "1":
        return None, None             # 1110 子线投影:父板页面取子板内容(?proj=1)不是有人开着子板 ⇒ 不记账
    if name == "_peers.json":
        ref = referer or ""
        name = os.path.basename(urllib.parse.unquote(ref).split("?", 1)[0])
        rq = ref.split("?", 1)[1] if "?" in ref else ""
        q = q if _pane_s(q) else rq
    if not name.endswith(".html") or name.startswith("_") or name == "index.html":
        return None, None
    return name, _pane_s(q)


# ⭐ 1117 打开历史(负责人 11-17 12:13 方案页第 4 条):面板真拉一块板(上面写 last-fetch / pane-fetch 那一刻;?proj=1 投影取数、curl 之类不算)
#   ⇒ 往状态目录下的打开历史(open-history,一行一条 JSON)追加一行 {ts, board, sid(带了面板标记才有)}。只追加,本机没有谁读它(留给以后量「他多久打开哪块板」)。
OPEN_HIST_DEDUP_S = 60   # 依据: kit 面板开着时每 15 秒看一次、真去拉页面最快 60 秒一次(reloadIfChanged 60000),同侪条 60 秒一次(paintPeers)⇒ 同一块板 60 秒内只记一次,开着不动约一分钟一行
OPEN_HIST_MAX = 5 * 1024 * 1024   # 依据: 一行约 80 字节,一个面板一直开着一天约 1440 行 ≈ 115 KB ⇒ 5 MB ≈ 常开 40 多天;超了砍掉前一半(只追加没人读,旧的丢了不影响任何判断)
_OPEN_LAST = {}
_OPEN_LOCK = threading.Lock()


def _note_open(f, board, sid, now):
    """追加一行打开记录 ⇒ 记了 True / 60 秒内同板记过 False。文件超过 OPEN_HIST_MAX 先砍掉前一半(从中点后第一个换行起留,每行都完整)。"""
    import json, time
    with _OPEN_LOCK:
        t0 = _OPEN_LAST.get(board)
        if t0 is not None and 0 <= now - t0 < OPEN_HIST_DEDUP_S:
            return False
        _OPEN_LAST[board] = now
        os.makedirs(os.path.dirname(f), exist_ok=True)
        try:
            if os.path.getsize(f) > OPEN_HIST_MAX:
                with open(f, "rb") as fh:
                    data = fh.read()
                cut = data.find(b"\n", len(data) // 2)
                tmp = "%s.%d.%d.tmp" % (f, os.getpid(), threading.get_ident())
                with open(tmp, "wb") as fh:
                    fh.write(data[cut + 1:] if cut >= 0 else b"")
                os.replace(tmp, f)
        except OSError:
            pass
        rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now)), "board": board}
        if sid:
            rec["sid"] = sid
        with open(f, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return True


def _note_pane(f, mark, board, now):
    """把「标记 mark 的面板此刻在拉 board」写进 pane-fetch.json(原子写);顺手清掉 PANE_KEEP_S 没更新的标记。"""
    import json
    try:
        data = json.load(open(f, encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    data = {k: v for k, v in data.items()
            if isinstance(v, dict) and isinstance(v.get("t"), (int, float)) and now - v["t"] < PANE_KEEP_S}
    data[mark] = {"board": board, "t": int(now)}
    os.makedirs(os.path.dirname(f), exist_ok=True)
    tmp = "%s.%d.%d.tmp" % (f, os.getpid(), threading.get_ident())     # 伺服是多线程的:临时文件按线程分开,免得两次拉取写进同一个 tmp
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(tmp, f)


# ⭐ 1212 #a3f0(旧会话面板提示接班):board.py head 认领这块板时把接班会话标记与标题记到 head-sessions.json。
#   伺服 /_pane-handoff 只在「该板有明确的 head 记录且 head 标记 ≠ 当前面板 ?s= 标记」时返回 handed_off=True。
#   否过什么、为什么:⛔ 否过靠 HTML 的 data-head-ok 或 pane-fetch.json 猜测接班会话 —— data-head-ok 不含会话标记,
#     pane-fetch.json 里新旧两个面板都会同时出现,猜测会在接班面板或未换棒面板上误报;没记过 head 或缺 ?s= 一律不提示。
HEAD_SESSIONS_FILE = "head-sessions.json"


def _head_board_ok(board):
    import re
    if not isinstance(board, str):
        return False
    if not board or len(board) > 200 or board.startswith(".") or "/" in board or "\\" in board or ".." in board:
        return False
    return bool(re.search(r"\.html?$", board))


def _pane_mark_ok(mark):
    import re
    s = str(mark or "")
    return s if re.fullmatch(r"[0-9a-f]{%d}" % PANE_MARK_LEN, s) else ""


def _record_board_head(f, board, mark, title, baton="", now=None):
    """把「板 board 最近一次由标记 mark(标题 title) 的会话 head 认领」原子写入 head-sessions.json。"""
    import json, time
    mk = _pane_mark_ok(mark)
    ttl = str(title or "").strip()
    if not _head_board_ok(board) or not mk or not ttl:
        return False
    try:
        data = json.load(open(f, encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    data[board] = {
        "mark": mk,
        "title": ttl,
        "baton": str(baton or "").strip(),
        "ts": int(time.time() if now is None else now),
    }
    os.makedirs(os.path.dirname(f), exist_ok=True)
    tmp = "%s.%d.%d.tmp" % (f, os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(tmp, f)
    return True


def _pane_handoff_info(f, board, mark):
    """纯函数:判断面板 mark 打开 board 时是否已交给别的接班会话。判不出或未 head 过一律返回 handed_off=False。"""
    import json
    mk = _pane_mark_ok(mark)
    if not _head_board_ok(board) or not mk:
        return {"handed_off": False}
    try:
        data = json.load(open(f, encoding="utf-8"))
    except Exception:
        return {"handed_off": False}
    if not isinstance(data, dict):
        return {"handed_off": False}
    rec = data.get(board)
    if not isinstance(rec, dict):
        return {"handed_off": False}
    head_mark = _pane_mark_ok(rec.get("mark"))
    title = str(rec.get("title") or "").strip()
    if not head_mark or not title or head_mark == mk:
        return {"handed_off": False}
    return {
        "handed_off": True,
        "to_title": title,
        "to_baton": str(rec.get("baton") or "").strip(),
        "to_mark": head_mark,
        "board": board,
        "ts": rec.get("ts"),
    }


def _server_log(message):
    import time
    try:
        with open(BP.state("board-wake.log"), "a", encoding="utf-8") as fh:
            fh.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), message))
    except OSError as exc:
        print("%s（日志写入失败：%s）" % (message, exc), file=sys.stderr)


def _weekly_review_problem(now, task_root, session_root):
    """只在本机安装了周检桌面任务时，核对已过去的那个周一是否实跑。"""
    import datetime as dt
    import glob, json
    task = "status-board-weekly-review-reminder"
    if not os.path.isfile(os.path.join(task_root, task, "SKILL.md")):
        return None
    monday = now.date() - dt.timedelta(days=now.weekday())
    if now.date() == monday:
        # 周一还在运行窗口内，从周二起对账。
        monday -= dt.timedelta(weeks=1)
    due = dt.datetime.combine(monday, dt.time(9, 47), tzinfo=now.tzinfo)  # 依据: 已登记 cron 47 9 * * 1
    last_run = None
    problems = []
    files = glob.glob(os.path.join(session_root, "*", "*", "scheduled-tasks.json"))
    for path in files:
        try:
            with open(path, encoding="utf-8") as fh:
                tasks = json.load(fh)["scheduledTasks"]
            for item in tasks:
                if item.get("id") != task or not item.get("lastRunAt"):
                    continue
                run = dt.datetime.fromisoformat(item["lastRunAt"])
                scheduled = dt.datetime.fromisoformat(item.get("lastScheduledFor") or item["lastRunAt"])
                if run >= due and scheduled >= due:
                    return None
                last_run = max(last_run, run) if last_run is not None else run
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            problems.append("%s: %s" % (path, exc))
    if problems:
        _server_log("周检定时登记有 %d 份未能读完: %s" % (len(problems), " · ".join(problems)))
    recorded = last_run.astimezone(now.tzinfo).isoformat(timespec="minutes") if last_run else "无"
    return monday.isoformat(), "应跑 %s，最后实跑登记 %s，查了 %d 份定时登记，未能读完 %d 份" % (
        due.isoformat(timespec="minutes"), recorded, len(files), len(problems))


def _launch_heal_loop():
    """⭐ 0928(cc控制 v2.6【要你做】):▶ 按钮原来只在各线自己 touch 时补 —— 线停手时 `.claude/launch.json` 没了没人发现,
    他在那条线的右侧面板上找不到 ▶,也就开不了板、没法反馈。伺服是常驻的 ⇒ 由它每分钟跑一次 `board.py launch-heal`
    (0928 由 5 分钟改:桌面端恢复会话那一刻会清掉 launch.json,他正是那时要点 ▶;一轮实测约 0.5 秒 CPU)。
    子进程跑:崩了不连累伺服;补不补、补成什么只在 board.py 一处定(每补一次记在 ~/.status-board/launch-heal.log)。"""
    import time
    exe = os.path.join(os.path.dirname(os.path.abspath(__file__)), "board_run.py")
    time.sleep(20)
    fails = 0
    pending = None
    last_weekly_check = None
    weekly_alarm = None
    while True:
        err = _launch_heal_once(exe, BP.state("launch-heal.log"))
        fails = fails + 1 if err else 0
        if fails >= WAKE_ALARM_N:
            pending = (fails, err)
        if pending and _wake_alarm(exe, *pending, kind="launch-heal"):
            pending = None
        now = time.monotonic()
        # 依据: 周检沿用已有报警去重周期读取桌面登记；已发现的漏跑随现有循环补投。
        if last_weekly_check is None or now - last_weekly_check >= WAKE_ALARM_GAP_S:
            import datetime as dt
            last_weekly_check = now
            weekly_alarm = _weekly_review_problem(
                dt.datetime.now().astimezone(),
                os.path.expanduser("~/.claude/scheduled-tasks"),
                os.path.expanduser("~/Library/Application Support/Claude/claude-code-sessions"))
        if weekly_alarm:
            period, reason = weekly_alarm
            if _wake_alarm(exe, 1, reason, kind="weekly-review", period=period):
                weekly_alarm = None
        time.sleep(60)


def _child_python():
    """起子进程用的解释器。⚠ 1113 AI Harness 实测:伺服 10:09 由 Python 3.14 起,brew 当天升到 3.15 删掉旧解释器 ⇒
    sys.executable 指向的文件没了,每 30 秒起 wake-lines 都失败、被 except 吞掉,升级后到 16:44 他交的回答一条都没叫醒线。
    ⇒ 旧解释器还在就用它;没了 ⇒ 伺服自己退出(launchd KeepAlive 会用 plist 里的 /opt/homebrew/bin/python3 重新拉起)。"""
    if os.path.exists(sys.executable):
        return sys.executable
    try:
        with open(os.path.join(os.path.expanduser("~"), ".status-board", "board-wake.log"), "a", encoding="utf-8") as fh:
            import time
            fh.write("%s ✗ 伺服的解释器 %s 已不在(多半 brew 升级删了),伺服自退让 launchd 重新拉起\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), sys.executable))
    except Exception:
        pass
    os._exit(75)


def _launch_heal_once(exe, log):
    """跑一轮 `board.py launch-heal`。没跑成(非零退出 / 超时 / 起不来)就往自愈日志记一行,返回那句原因;跑成了返回空串。
    ⚠ 0928 v1.4:原先结果整个吞掉 —— 自愈自己坏了不留任何痕迹,「右侧没 ▶ 先看日志」那条路也看不出来。"""
    import subprocess, time
    err = ""
    try:
        # 依据: 自愈子进程沿用现有 watchdog，防止服务永久卡住。
        r = subprocess.run([_child_python(), exe, "launch-heal", "--quiet"], capture_output=True, text=True, timeout=120)
        if r.returncode != 0 or "⚠ launch-heal" in r.stderr:
            tail = (r.stderr or r.stdout or "").strip().splitlines()
            err = "退出码 %d:%s" % (r.returncode, tail[-1] if tail else "没有输出")
    except Exception as e:
        err = "%s: %s" % (type(e).__name__, e)
    if err:
        try:
            os.makedirs(os.path.dirname(log), exist_ok=True)
            with open(log, "a", encoding="utf-8") as fh:
                fh.write("%s ✗ launch-heal 没跑成(%s)—— 这一轮一个 ▶ 都没补\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), err))
        except OSError as exc:
            _server_log("自愈日志写入失败: %s · %s" % (exc, err))
    return err



# 依据: 11-28 本机负载 130–330 时到点该追单步 51–67 秒,60 秒被掐 ⇒ 放宽到 180 秒;转回答排在最前,回答不受影响。
WAKE_CHILD_TIMEOUT_S = 180
# 依据: 11-28 AI Harness【急】要「连续 2 轮失败就报警」;一轮约 90 秒,2 轮 = 3 分钟内发现。
WAKE_ALARM_N = 2
# 依据: 同一次故障只记一行,6 小时内不重复记(恢复后再坏会重新计数,到 6 小时才再记)。
WAKE_ALARM_GAP_S = 6 * 3600
# 依据: 页面以 7 分钟(420 秒)判过期;空闲 3 分钟实跑一轮 + 子进程最长 180 秒,健康时最旧约 6 分钟,不误报。
WAKE_IDLE_TICK_S = 3 * 60


def _wake_health_load():
    import json, math
    try:
        with open(BP.state("board-server", "wake-health.json"), encoding="utf-8") as fh:
            state = json.load(fh)
        ok_ts, fails = float(state["ok_ts"]), int(state["fails"])
        if not math.isfinite(ok_ts) or ok_ts < 0 or fails < 0:
            raise ValueError("无效叫醒健康计数")
        return dict(state, ok_ts=ok_ts, fails=fails, status=state.get("status") or
                    ("failed" if fails else "ran" if ok_ts else "unknown"))
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return {"ok_ts": 0, "fails": 0, "status": "unknown"}


def _write_state(path, data):
    import json
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(tmp, path)


def _wake_health_save(ok_ts, fails, status, **details):
    path = BP.state("board-server", "wake-health.json")
    try:
        _write_state(path, dict(details, ok_ts=ok_ts, fails=fails, status=status))
    except OSError as exc:
        _server_log("✗ 没能记录叫醒健康: %s" % exc)


def _pending_count(name):
    import json
    try:
        with open(BP.state("board-server", name), encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return 0
    if not isinstance(data, dict):
        raise ValueError("%s 不是 JSON 对象" % name)
    return len(data)


def _wake_log_cursor():
    try:
        st = os.stat(BP.state("board-wake.log"))
        return (st.st_dev, st.st_ino), st.st_size
    except FileNotFoundError:
        return None, 0


def _wake_log_delta(cursor):
    identity, offset = cursor
    try:
        with open(BP.state("board-wake.log"), "rb") as fh:
            st = os.fstat(fh.fileno())
            if identity == (st.st_dev, st.st_ino) and offset <= st.st_size:
                fh.seek(offset)
            return [line.partition(b" ")[2].partition(b" ")[2].decode("utf-8", "replace").rstrip()
                    for line in fh]
    except FileNotFoundError:
        return []


def _wake_notices(result):
    import json
    notices = {}
    for line in result.stderr.splitlines():
        if line.startswith("WAKE_NOTICE "):
            notices.update(json.loads(line.removeprefix("WAKE_NOTICE ")))
    return notices


def _wake_defer_s(result):
    best = None
    for line in (result.stderr or "").splitlines():
        if line.startswith("WAKE_DEFER "):
            try:
                val = max(1.0, float(line.removeprefix("WAKE_DEFER ").strip()))
            except ValueError:
                continue
            best = val if best is None else min(best, val)
    return best


def _wake_result(result, wake_logs=()):
    """用子进程实际报告和未清的队列核对本轮。空队列也只代表本轮跑完。"""
    output = (result.stdout + "\n" + result.stderr).splitlines()
    if result.returncode:
        detail = next((line for line in reversed(output) if line.strip()), "没有输出")
        raise RuntimeError("wake-lines 退出码 %d:%s" % (result.returncode, detail))
    lines = set(output).union(wake_logs)
    errors = sorted(line for line in lines if line.startswith("✗") and
                    (any(mark in line for mark in ("投知会失败", "没投成", "刷新板失败", "补刷新失败"))
                     or (line.startswith("✗ 没叫(") and "没有开着的会话" not in line)))
    delivered = sum(line.startswith("✓ 叫了 ") for line in wake_logs)
    notices_sent = sum(line.startswith("✓") and "已投" in line for line in output)
    not_connected = sum(line.startswith("✗ 没叫(没有开着的会话") for line in wake_logs)
    budget_deferred = any(line.startswith("⚠ wake-lines 已用 ") for line in wake_logs)
    queued = _pending_count("accept-pending.json")
    refresh_queued = _pending_count("wake-touch-pending.json")
    return {"errors": errors, "delivered": delivered, "notices_sent": notices_sent,
            "not_connected": not_connected, "budget_deferred": budget_deferred,
            "queued": queued, "refresh_queued": refresh_queued}


_WAKE_NOTICE_KINDS = {"answer-expired", "chase-reconcile", "recovery-not-reconciled", "owe-reconcile"}


# ⭐ 1208 报警行要负责人一眼看懂(负责人 12-08 截状态板线自己的板:四行标红,正文全是同一句「收到一条待核对的报警」,
#   标题是「恢复事项等待核实」「到期行仍待处置」这类机器词,说「这都是什么东西」)。
#   ⇒ 标题写出了什么事(他听得懂的事名);现状(--now)写一句结论:出了什么事、影响到谁(有没有他点的回答丢);具体报错进 --say。
#   否过什么、为什么:
#     ⛔ 现状固定写「收到一条待核对的报警」、细节让人「查 board-wake.log」—— 他读不到日志,四行一模一样,分不出哪件要紧;
#     ⛔ 把原始报错直接当现状 —— 一串路径和元组,同样看不懂,且常超 40 字被拒写;
#     ⛔ 等状态板线核完再写结论 —— 夜里写的报警要到第二天才核,这期间板上就是一行空话。机器先写它知道的影响(回答对账、到期行清单),线核完再改。
_ALARM_TITLES = {
    "wake": "板上回答转给各线时连续出错",
    "answer-expired": "你点的回答没按时送到那条线",
    "chase-reconcile": "到期的事催过还没人接",
    "owe-reconcile": "欠他新稿的账,板上和账上对不上",   # 1208 欠账第一步:流水是正本,板上 data-owe 是显示;对不上归状态板线查
    "recovery-not-reconciled": "故障已恢复,自动收尾没跟上",
    "launch-heal": "桌面 ▶ 入口坏了没修好",
    "answers": "你点的回答存盘出错",
    "weekly-review": "桌面周检提醒没按时跑",
}
# 依据: board.py ROW_COL_MAX —— 现状一栏 ≤40 字。
ALARM_NOW_MAX = 40
# 依据: 报警细节只作 --say 存档,留够一条报错与几个行号;更长的原文在服务日志。
ALARM_SAY_MAX = 600
# 依据: 负责人晚上不看板;18 点后写的报警当天核不了,预计日给到第二天,免得第二天一早就标「过了预计」。
ALARM_LATE_HOUR = 18


def _alarm_eta(now=None):
    """报警行的预计日:18 点后写的给第二天。"""
    import time
    now = time.time() if now is None else now
    lt = time.localtime(now)
    return time.strftime("%m-%d", time.localtime(now + 86400) if lt.tm_hour >= ALARM_LATE_HOUR else lt)


def _alarm_lines_of(paths):
    """板路径 / 文件名 → 去重后的线名(板文件名去掉 .html)。"""
    out = []
    for p in paths:
        name = os.path.basename(str(p))
        name = name[:-5] if name.endswith(".html") else name
        if name and name not in out:
            out.append(name)
    return out


def _alarm_join(names, limit=2):
    return "、".join(names[:limit]) + ("等 %d 条线" % len(names) if len(names) > limit else "")


def _alarm_clip(text, limit):
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


# ⭐ 1208 二轮(统筹冷读):报警行现状必须说出是哪件事 —— 「哪块板『行标题』」;不写「那一行 / 行没收 / 待核对」这类板内部词,
#   也说清不用他管(行上 要你:不用,首屏头部写「没有等你的」,现状读着像要他管就对不上)。
#   否过什么、为什么:⛔ 只写件数和线名(「1 件到期的事催过还没人接(示例业务-财务)」)—— 冷读答不出是哪件事;
#     ⛔ 照抄行号 —— 他看不懂;⛔ 写「几分钟内会自动收掉」—— 报出来就是因为过了 15 分钟还没自动收,这句话会是假的。
ALARM_NAME_MAX = 14     # 依据: 现状 ≤40 字,扣掉「示例-基建『』已恢复,自动收尾没跟上,不用你管」约 26 字


def _alarm_row_name(board_path, ack, limit=ALARM_NAME_MAX):
    """报警说到的那一行 ⇒ 事名(有 data-name 用它,否则行标题去掉出处与括号);读不到 ⇒ ''。过长截在标点 / 空格处。"""
    try:
        import board
        src = BP.read_board_snapshot(board_path)
        a, b, z = board._row_span(src, ack)
        f = board._row_facts(src[a:b], src[b:z])
        t = board._html_unescape_attr(f.get("name") or "").strip()
        if not t:
            t = board._accept_row_name(board._html_unescape_attr(f.get("title") or ""))
            m = board._ROW_TITLE_SRC.match(t)
            t = (t[m.end():].strip() if m and t[m.end():].strip() else t)
    except (OSError, ValueError, KeyError, AttributeError, ImportError):
        return ""
    t = " ".join(t.split()).strip("「」『』\"' ")
    if len(t) <= limit:
        return t
    cut = max((t.rfind(c, 0, limit) for c in " ,，、;；:：(（"), default=-1)
    return (t[:cut] if cut >= 4 else t[:limit]).strip(" ,，、;；:：(（")   # 截在第一句 / 词边界;前 4 个字里没边界才硬截


def _alarm_where(board_path, ack):
    """「示例业务-财务『PayKKa 到账结果回填』」;取不到事名 ⇒ 「示例业务-财务一件事」。"""
    line = _alarm_lines_of([board_path])
    name = _alarm_row_name(board_path, ack)
    return "%s『%s』" % (line[0] if line else "", name) if name else "%s一件事" % (line[0] if line else "")


def _alarm_answer_gap():
    """读 board.py 回答对账(answer-reconcile.json):逐条按(页,id,ts)核实 answers-shown.json 与 woken.json，
    仅统计既未展示也未唤醒的真实超时未送达回答 → (条数, 线名)。读不到 ⇒ None。"""
    import json
    try:
        with open(BP.state("board-server", "answer-reconcile.json"), encoding="utf-8") as fh:
            data = json.load(fh)
        waiting = data.get("manual") or []
        routes = data.get("routes") or []
    except (OSError, ValueError, AttributeError):
        return None
    if not waiting:
        return 0, []

    def _load_ver_map(filename):
        try:
            with open(BP.state("board-server", filename), encoding="utf-8") as fh:
                obj = json.load(fh)
            return obj if isinstance(obj, dict) else {}
        except (OSError, ValueError):
            return {}

    shown = _load_ver_map("answers-shown.json")
    woken = _load_ver_map("woken.json")
    route_by_ver = {}
    for r in routes:
        if isinstance(r, dict):
            route_by_ver[(r.get("page"), r.get("id"), r.get("ts"))] = r

    missing = []
    lines = []
    for w in waiting:
        if not isinstance(w, (list, tuple)) or len(w) < 4:
            missing.append(w)
            if isinstance(w, (list, tuple)) and len(w) > 1:
                lines.extend(_alarm_lines_of([w[1]]))
            continue
        page, key, ts = w[1], w[2], w[3]
        s_page = shown.get(page)
        w_page = woken.get(page)
        is_shown = isinstance(s_page, dict) and ts is not None and s_page.get(key) == ts
        is_woken = isinstance(w_page, dict) and ts is not None and w_page.get(key) == ts
        if is_shown or is_woken:
            continue
        missing.append(w)
        route = route_by_ver.get((page, key, ts))
        line = route.get("line") if isinstance(route, dict) else None
        if line:
            lines.append(line)
        else:
            lines.extend(_alarm_lines_of([page]))
    if not missing:
        return 0, []
    return len(missing), [x for i, x in enumerate(lines) if x not in lines[:i]]


def _alarm_summary(kind, fails, err):
    """报警行现状一句:出了什么事、影响到谁。只用机器手上已有的事实,推不出影响就照实说「还没核」。"""
    import ast
    if kind in ("wake", "answer-expired"):
        gap = _alarm_answer_gap()
        if gap is None:
            text = "叫醒连出错 %d 轮,回答送没送到还没核" % fails if kind == "wake" else "有回答超时没送到,哪条线还没核"
        elif gap[0]:
            text = "有 %d 条你点的回答超时没送到%s" % (gap[0], _alarm_join(gap[1]) or "那条线")
        else:
            text = "叫醒连出错 %d 轮,没有回答丢" % fails if kind == "wake" else "超时回答已核,没有回答丢"
    elif kind == "chase-reconcile":
        try:
            gaps = [g for g in ast.literal_eval(str(err).partition(":")[2].strip()) if len(g) >= 2]
        except (ValueError, SyntaxError, TypeError):
            gaps = []
        if gaps:
            where = _alarm_where(gaps[0][0], gaps[0][1])
            text = ("%s催过还没人接,不用你管" % where if len(gaps) == 1
                    else "%s等 %d 件催过还没人接,不用你管" % (where, len(gaps)))
        else:
            text = "有到期的事催过还没人接,不用你管"
    elif kind == "owe-reconcile":
        # board.py _owe_daily 报 "欠账两边对不上: [(板路径, 行号, 原因), ...]"
        try:
            gaps = [g for g in ast.literal_eval(str(err).partition(":")[2].strip()) if len(g) >= 2]
        except (ValueError, SyntaxError, TypeError):
            gaps = []
        if gaps:
            where = _alarm_where(gaps[0][0], gaps[0][1])
            text = ("%s欠账板上账上对不上,不用你管" % where if len(gaps) == 1
                    else "%s等 %d 件欠账对不上,不用你管" % (where, len(gaps)))
        else:
            text = "欠账板上账上对不上,不用你管"
    elif kind == "recovery-not-reconciled":
        head = str(err).split(" 恢复 ", 1)[0]
        page, _, ack = head.rpartition("/")
        where = _alarm_where(os.path.join(ROOT, page), ack) if page and ack else "一件故障"
        text = "%s已恢复,自动收尾没跟上,不用你管" % where
    elif kind == "launch-heal":
        text = "桌面 ▶ 入口连续 %d 轮没修好" % max(fails, 1)
    elif kind == "answers":
        text = "%d 个回答文件存取出错,回答可能没存上" % max(fails, 1)
    elif kind == "weekly-review":
        text = "这周的周检提醒没跑,周检可能漏了"
    else:
        text = _ALARM_TITLES.get(kind, kind)
    return _alarm_clip(text, ALARM_NOW_MAX)


def _wake_alarm(exe, fails, err, *, kind="wake", period=None):
    """优先记板行，写板失败时投状态板信箱；仅确认的通道更新时间。"""
    import json, subprocess, time
    stamp = BP.state("board-server", "%s-alarm.json" % kind)
    try:
        with open(stamp, encoding="utf-8") as fh:
            marks = json.load(fh)
        last = float(marks.get("ts") or 0)
        fallback = float(marks.get("fallback_ts") or 0)
    except (OSError, ValueError, AttributeError, TypeError):
        marks, last, fallback = {}, 0, 0
    now = time.time()
    if period is None:
        if now - last < WAKE_ALARM_GAP_S:
            return True
    elif marks.get("period") == period and (last or (kind in _WAKE_NOTICE_KINDS and fallback)):
        return True
    elif marks.get("period") != period:
        marks, fallback = {"period": period}, 0
    title = _ALARM_TITLES[kind]
    msg = "%s · %s" % (title, err) if period else "%s · %d 轮或文件受影响 · %s" % (title, fails, err)
    env = dict(os.environ, BOARD_SKILL_UPDATE="0")
    cfg = BP._load()
    board = os.path.expanduser(cfg.get("alarm_board") or cfg.get("public_board") or "")
    try:
        if not os.path.isfile(board):
            raise OSError("未找到报警板 %s" % board)
        ack = marks.get("ack") or ("ntc-%s-%x" % (kind, time.time_ns()))
        if marks.get("ack") != ack:
            # 跨超时重试同一个行号，避免命令写进板后才超时导致重复新增。
            marks["ack"] = ack
            _write_state(stamp, marks)
        tag = 'data-ack="%s"' % ack
        archive = os.path.splitext(board)[0] + "-留档.html"

        def landed():
            for path in (board, archive):
                try:
                    if tag in BP.read_board_snapshot(path):
                        return True
                except FileNotFoundError:
                    continue
            return False

        duplicate = landed()
        if not duplicate:
            # 依据: 原报警写板 watchdog；超时后下一轮先核同一行号。
            # 1208:现状写结论(见 _ALARM_TITLES 上方),报错原文进 --say;18 点后写的预计日给第二天。
            eta = _alarm_eta(now)
            handoff = "交报警核对结论"
            result = subprocess.run([_child_python(), exe, "row", board, "--new", "--ack", ack,
                                     "--title", title, "--status", "todo",
                                     "--now", _alarm_summary(kind, fails, err),
                                     "--next", f"状态板线 {eta} {handoff}", "--need-you", "不用",
                                     "--say", _alarm_clip(err, ALARM_SAY_MAX) or title,
                                     "--eta", eta, "--eta-what", handoff],
                                    capture_output=True, text=True, timeout=120, env=env)
            # 12-04 03:26，row 退出 3 时行已落盘，报错的是 touch 对旧行的 lint。
            # 否过什么、为什么：只信退出码或回执会分别误投兜底和漏掉写后消失。
            if not landed():
                raise RuntimeError("退出 %d，未读回报警行 %s: %s" %
                                   (result.returncode, ack, (result.stderr or result.stdout).strip()))
            if result.returncode:
                log = (result.stdout + "\n" + result.stderr).splitlines()
                problem = next((line.strip() for line in log if line.lstrip().startswith(("✗", "⛔"))), "")
                _server_log("%s · 报警行已落盘，row 退出 %d · %s" % (title, result.returncode, problem))
        _write_state(stamp, {"ts": now, "period": period})
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        _server_log("%s · 记行没成: %s" % (msg, exc))
    else:
        _server_log(msg + (" · 行号已存在，视为已投递" if duplicate else " · 已在板上记行"))
        return True

    if now - fallback >= WAKE_ALARM_GAP_S and not (period and fallback):
        try:
            inbox = os.path.join(os.path.dirname(exe), "inbox.js")
            # 依据: board.py 现有本机知会 watchdog，避免信箱卡住服务。
            result = subprocess.run(["node", inbox, "send", "--to", "状态板", "--tag", "知会",
                                     "--fyi", "--from", "状态板伺服", "--text",
                                     "【知会】发给 状态板:%s(%s)。报警行没写上板,原文:%s" % (
                                         title, _alarm_summary(kind, fails, err), _alarm_clip(err, ALARM_SAY_MAX))],
                                    capture_output=True, text=True, timeout=10, env=env)
            if result.returncode:
                raise RuntimeError("退出 %d: %s" % (result.returncode, (result.stderr or result.stdout).strip()))
            marks["fallback_ts"] = now
            _write_state(stamp, marks)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            _server_log("%s · 兜底信箱没投成: %s" % (title, exc))
        else:
            _server_log(title + " · 已投状态板兜底信箱，板行待补")
            return kind in _WAKE_NOTICE_KINDS
    return False


def _wake_answer_changes(adir, now):
    """只把尚未扫过的近期提交作为快扫触发，同一批答案保留定期复扫。"""
    changes = {}
    try:
        names = os.listdir(adir)
    except FileNotFoundError:
        return changes
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            st = os.stat(os.path.join(adir, name))
        except FileNotFoundError:
            continue
        if now - st.st_mtime < 15 * 60:
            changes[name] = (st.st_ino, st.st_mtime_ns, st.st_size)
    return changes


# 12-05 方案页收答只给原卡标注，答案仍留在方案页。恢复只认源头对完整行号的确认。
_AUTOCLOSE_HISTORY_S = 7 * 24 * 60 * 60
_PROPOSAL_MARK = re.compile(r'<span class="deep-why" data-proposal-answer="[a-f0-9]+">[^<]*</span>')


def _autoclose_hint(page, ack, reason, seen, reported):
    import json, time
    key = (page, ack, reason)
    seen.add(key)
    if key not in reported:
        with open(BP.state("board-hints.log"), "a", encoding="utf-8") as stream:
            stream.write(json.dumps({"ts": int(time.time()), "board": page, "row": ack,
                                     "keys": [reason], "checked": False}, ensure_ascii=False) + "\n")


def _proposal_notice(board, owner, text):
    import subprocess
    if board._inbox_has(owner, text):
        return True
    try:
        result = subprocess.run([board._node_bin(), os.path.join(os.path.dirname(__file__), "inbox.js"),
                                 "send", "--to", owner, "--tag", "知会", "--fyi",
                                 "--from", "状态板伺服", "--text", text],
                                capture_output=True, text=True, timeout=board.ACCEPT_NOTIFY_TIMEOUT)
        if result.returncode == 0:
            return True
    except subprocess.TimeoutExpired:
        pass
    return board._inbox_has(owner, text)


def _proposal_mark(board, path, src, page, ack, card, answers):
    import hashlib, html, json, urllib.parse
    if not answers:
        return src.replace(card, _PROPOSAL_MARK.sub("", card, count=1), 1), None
    version = hashlib.sha256(json.dumps([page, answers], ensure_ascii=False).encode()).hexdigest()[:16]
    mark = _PROPOSAL_MARK.search(card)
    if mark and f'data-proposal-answer="{version}"' in mark[0]:
        return src, None
    owner = board._accept_owner(path, src)
    if not owner:
        return src, "proposal-answer-owner-unknown"
    url = "http://127.0.0.1:%d/proposals/%s" % (PORT, urllib.parse.quote(page))
    text = f"【知会】{os.path.basename(path)} 的旧卡 {ack} 已有方案页答复。原文 {url}，接手后核答复并收卡。答复版本 {version}"
    if not _proposal_notice(board, owner, text):
        return src, "proposal-answer-notice-failed"
    selected = " / ".join(dict.fromkeys(choice or ("补充「" + " ".join(note.split())[:80] + "」")
                                        for _, _, choice, note in answers))
    marked = _PROPOSAL_MARK.sub("", card, count=1)
    # 入口内的机器标注沿用 .deep 样式，也沿用 _card_body_sig 对入口的排除规则。
    deep = re.search(r'<a class="deep"[^>]*>.*?(?=</a>)', marked, re.S)
    heading = re.search(r'<h2 class="q"[^>]*>.*?</h2>', marked, re.S)
    anchor = deep or heading
    index = anchor.end() if anchor else marked.find(">") + 1
    message = f'<span class="deep-why" data-proposal-answer="{version}">已在方案页答:{html.escape(selected)}</span>'
    return src.replace(card, marked[:index] + message + marked[index:], 1), None


def _recovery_records(board, failed):
    """沿用 notice 的正式恢复账和它已登记的探针，报警节流时间没有行级证据。"""
    import json
    from pathlib import Path
    records = list(board._notice_recovery_sources())
    for file in sorted(Path(BP.state("board-server", "recovery-events")).glob("*.json")):
        try:
            rec = json.loads(file.read_text(encoding="utf-8"))
            if isinstance(rec, dict) and all(isinstance(rec.get(key), str) for key in ("path", "row")):
                records.append(rec)
        except (OSError, ValueError) as exc:
            failed(f"读取恢复事件失败 {file.name}", exc)
    return records


def _recovery_close(board, src, ack, at, now, answers):
    """否过拿板上「恢复了」和报警节流戳当事后证明。缺源头、日期或关联卡有人工答复都留给线核。"""
    import datetime
    if not re.fullmatch(r"ntc-[A-Za-z0-9][\w-]*", ack) or not at:
        return src
    try:
        a, b, z = board._row_span(src, ack)
    except ValueError:
        return src
    tag = src[a:b]
    fact = board._row_facts(tag, src[b:z])
    if not fact["open"]:
        return src
    recovered = _ans_ts_sec(at)
    prior = board._card_attr(tag, "data-recovered-at")
    linked = board._row_linked_cards(src, ack)
    stamp = datetime.datetime.fromtimestamp(recovered) if recovered is not None and recovered <= now else None
    if stamp is None:
        return src
    reconciled_at = stamp.isoformat(timespec="minutes")
    already_stamped = prior == reconciled_at
    created = board._card_attr(tag, "data-created")
    updated = board._card_attr(tag, "data-upd") or created
    opened = _ans_ts_sec(created if already_stamped else updated)
    prior_ts = _ans_ts_sec(prior)
    # notice 事件精确到分钟，新行可能精确到秒。旧恢复戳不能压住一次有新源证据的恢复。
    if opened is None or recovered < int(opened // 60) * 60 or (prior_ts is not None and recovered < prior_ts):
        return src
    if linked:
        if len(linked) != 1 or not already_stamped or linked[0] in answers:
            return src
        card = next((c for c in board._small_cards(src) if c[1] == linked[0]), None)
        if card is None:
            return src
        raw, cid, day, nth, since = card
        items = board._small_items(raw)
        if (not items or sum(item[0] == ack for item in items) != 1
                or raw.strip() != board._small_card_html(cid, since, day, items, nth).strip()):
            return src
        keep = [item for item in items if item[0] != ack]
        src = (src.replace(raw, board._small_card_html(cid, since, day, keep, nth).strip("\n"), 1)
               if keep else board._strip_collected_card(src, cid))
    say = stamp.strftime("%Y-%m-%d %H:%M") + " 源头已恢复,机器自动收"
    title = board._accept_row_name(board._html_unescape_attr(fact["title"]))
    out, _ = board._row_apply(src, ack, say=say, status="done", no_you=True,
                              summary=board._clause("源头已恢复 " + title, 60),
                              now_dt=datetime.datetime.fromtimestamp(now))
    return board._board_text_attr(out, ack, recovered_at=reconciled_at, eta_what=None)


def _autoclose_tick(now, reported):
    """与现有叫醒快扫同批跑。锁内比较原板，方案页回答不进入板卡的收答账。"""
    from pathlib import Path
    import time
    import board

    errors = []

    def failed(action, exc):
        detail = f"{action}: {type(exc).__name__}: {exc}"
        errors.append(detail)
        _server_log(detail)

    boards = {}
    for path in sorted(Path(ROOT).glob("*.html")):
        if path.name.startswith((".", "_")) or path.name.endswith("-留档.html"):
            continue
        try:
            boards[path] = BP.read_board_snapshot(path)
        except (OSError, ValueError) as exc:
            failed(f"自动收尾读板失败 {path.name}", exc)

    pending = {}
    seen = set()
    entries = board._proposal_answer_candidates(boards)
    for proposal in sorted(Path(ROOT, "proposals").glob("*.html")):
        page = proposal.name
        try:
            records = board._answers_raw(page)
        except (OSError, ValueError) as exc:
            failed(f"自动收尾读答复失败 {page}", exc)
            continue
        candidates = entries.get(page, [])
        mtime = _page_mtime(page)
        matches, ambiguous, live = board._proposal_match_answers(candidates, records, now, mtime)
        recent = {qid for qid, ts in live.items() if ts >= now - _AUTOCLOSE_HISTORY_S}
        if recent and not candidates:
            _autoclose_hint(page, "", "proposal-answer-no-card", seen, reported)
        for index, (path, ack, card, _, _) in enumerate(candidates):
            if not re.fullmatch(r"ask-[a-f0-9]{8}", ack):
                continue
            matched = matches.get(index, {})
            answers = [(qid, str(rec["ts"]), str(rec.get("choice") or "").strip(),
                        str(rec.get("note") or "").strip()) for qid, rec in matched.items() if qid in recent]
            marked = _PROPOSAL_MARK.search(card)
            if index in ambiguous:
                _autoclose_hint(path.name, ack, "proposal-answer-ambiguous", seen, reported)
            elif recent and not matched and not marked:
                _autoclose_hint(path.name, ack, "proposal-answer-no-confirmed-match", seen, reported)
            if answers or (marked and not matched and index not in ambiguous):
                pending.setdefault(path, []).append((page, ack, card, answers, records, mtime))

    recoveries = {}
    resolved_cache = {}
    moved_logged = set()
    for rec in _recovery_records(board, failed):
        path = Path(ROOT, Path(rec["path"]).name)
        target = board._resolve_stored_board_path(rec["path"], cache=resolved_cache, logged=moved_logged)
        try:
            if path in boards and path.samefile(target):
                at = rec.get("recovered_at")
                if isinstance(at, str) and at.strip():
                    recoveries.setdefault(path, {}).setdefault(rec["row"], set()).add(at)
        except (OSError, ValueError):
            continue
    # 全站索引须完整才能判唯一。写回阶段单独计预算，避免每轮索引后无板可处理。
    # 否过什么、为什么（12-06 大扫除，e14bfe2e）：固定从头写会饿死后面的板。
    progress_path = BP.state("board-server", "autoclose-sweep-progress.json")
    progress = board._launch_json_load(progress_path)
    entry = progress.get("autoclose")
    previous = entry.get("after") if isinstance(entry, dict) else None
    if not isinstance(previous, str):
        previous = None
    progress = {"autoclose": {"after": previous}}
    paths = {path.name: path for path in (*recoveries, *pending)}
    progress_ctx = board._SWEEP_PROGRESS.set(progress)
    try:
        order = board._sweep_order("autoclose", paths)
    finally:
        board._SWEEP_PROGRESS.reset(progress_ctx)

    deadline = time.monotonic() + board.WAKE_BUDGET_S
    deferred = []
    after = previous
    for index, name in enumerate(order):
        if time.monotonic() >= deadline:
            deferred.extend(paths[key] for key in order[index:])
            break
        path = paths[name]
        after = name
        before = boards[path]
        if board._board_pause_mark(before):
            continue
        out = before
        try:
            snapshots = {path.name: board._answers_raw(path.name)}
            versions = {}
            for ack, times in recoveries.get(path, {}).items():
                if time.monotonic() >= deadline:
                    deferred.append(path)
                    break
                if len(times) == 1:
                    out = _recovery_close(board, out, ack, next(iter(times)), now, snapshots[path.name] or {})
            for page, ack, card, answers, records, mtime in pending.get(path, []):
                if time.monotonic() >= deadline:
                    if path not in deferred:
                        deferred.append(path)
                    break
                if ack in (snapshots[path.name] or {}):
                    _autoclose_hint(path.name, ack, "proposal-answer-board-answer-present", seen, reported)
                    continue
                if board._answers_raw(page) != records:
                    continue
                snapshots[page] = records
                versions[page] = mtime
                out, reason = _proposal_mark(board, str(path), out, page, ack, card, answers)
                if reason:
                    _autoclose_hint(path.name, ack, reason, seen, reported)
                    if reason == "proposal-answer-notice-failed":
                        errors.append(f"自动收尾知会失败 {path.name}/{ack}")
            if out != before:
                def validate():
                    if any(board._answers_raw(page) != records for page, records in snapshots.items()):
                        raise ValueError("答复在写板前变化")
                    if any(_page_mtime(page) != mtime for page, mtime in versions.items()):
                        raise ValueError("方案页在写板前换版")

                with _ACK_LOCK:
                    board._write_back(str(path), before, out, pending=False, blocking=False,
                                      retry=True, validate=validate, maintenance=True)
                board._wake_touch(board._web_twin(str(path)) or str(path), "自动收尾", deadline)
        except Exception as exc:
            failed(f"自动收尾留到下轮 {path.name}", exc)
    if after != previous:
        board._launch_json_save(progress_path, {"autoclose": {"after": after}})
    if not deferred and not errors:
        reported.intersection_update(seen)
    reported.update(seen)

    dates = [(ts, path.name) for path in deferred
             for _, _, _, answers, _, _ in pending.get(path, []) for _, ts, _, _ in answers]
    dates.extend((ts, path.name) for path in deferred
                 for times in recoveries.get(path, {}).values() for ts in times)
    oldest = min(dates, key=lambda item: _ans_ts_sec(item[0]) or float("inf"), default=None)
    return {"autoclose_pending": len(deferred), "autoclose_oldest": oldest, "autoclose_errors": errors}


_WAKE_EVENT = threading.Event()


def _wake_loop():
    """⭐ 1026(负责人 18:43 批「先试」):他在板上交了回答 ⇒ 1 分钟内叫醒那条线开着的会话。判谁该叫、怎么叫全在
    `board.py wake-lines`(一条回答只叫一次,记 ~/.status-board/board-wake.log);这里只每 30 秒看一眼答案目录,
    近期未扫过的提交走快扫，另外每三分钟实跑一轮。"""
    import time
    exe_dir = os.path.dirname(os.path.abspath(__file__))
    exe = os.path.join(exe_dir, "board_run.py")
    if os.path.islink(exe) and not os.path.islink(os.path.join(exe_dir, "board.py")):
        exe = os.path.join(exe_dir, "board.py")
    adir = Handler.ANS_DIR
    # ⭐ 1113 等外部计时(负责人 11-13 18:17 卡 ask-ee1ae1b3):到点该追的叫醒不能等他刚在板上答过题 ⇒ 另外每 CHASE_TICK_S 无条件起一次 wake-lines
    #   (它一进来先跑 _wake_chase:一条线一天最多叫一次;没有到点的、没有回答的,子进程几百毫秒就退)。
    # 依据: 负责人 11-13 18:17 卡 ask-ee1ae1b3(每 10 分钟无条件一次;与 board.py CHASE_TICK_S 同一个数)
    CHASE_TICK_S = BP.CHASE_TICK_S   # 1115 大扫除 C3:与 board.py 共用 board_paths 那一份
    last_chase = 0.0
    scanned_answers = {}
    next_defer_at = 0.0
    autoclose_hints = set()
    state = _wake_health_load()   # 11-28:连续失败轮数与最后成功时间落盘,页面据此决定写「约 1 分钟接手」还是如实说叫醒故障
    ok_ts, fails = state["ok_ts"], state["fails"]
    pending_alarm = None
    status = state["status"]
    try:
        start_delay = max(0.0, float(os.environ.get("BOARDS_WAKE_START_DELAY", "25")))
    except ValueError:
        start_delay = 25.0
    try:
        poll_s = max(0.1, float(os.environ.get("BOARDS_WAKE_POLL_S", "30")))
    except ValueError:
        poll_s = 30.0
    if start_delay > 0:
        _WAKE_EVENT.wait(start_delay)
    while True:
        _WAKE_EVENT.clear()
        notices = {}
        autoclose = {}
        try:
            now = time.time()
            changes = _wake_answer_changes(adir, now)
            due = now - last_chase >= WAKE_IDLE_TICK_S
            defer_due = bool(next_defer_at and now >= next_defer_at)
            refresh_pending = _pending_count("wake-touch-pending.json")
            if due or defer_due or any(scanned_answers.get(name) != version for name, version in changes.items()) or refresh_pending:
                if due:
                    last_chase = now
                import subprocess
                if due:
                    try:
                        autoclose = _autoclose_tick(now, autoclose_hints)
                    except Exception as exc:
                        detail = f"自动收尾轮次失败({type(exc).__name__}: {exc})"
                        _server_log(detail)
                        autoclose = {"autoclose_errors": [detail]}
                cursor = _wake_log_cursor()
                wake_cmd = [_child_python(), exe, "wake-lines"] if due else [_child_python(), exe, "wake-lines", "--answers-only"]
                r = subprocess.run(wake_cmd, capture_output=True, text=True, timeout=WAKE_CHILD_TIMEOUT_S)
                notices = _wake_notices(r)
                defer_s = _wake_defer_s(r)
                next_defer_at = (time.time() + defer_s) if defer_s is not None else 0.0
                # 12-07：让到点和回答先跑完原有预算，再沿独立刷新游标补队列。
                # 否过复用 wake-lines 的剩余秒数，忙时会反复开工再被掐掉。
                refresh_errors = []
                if _pending_count("wake-touch-pending.json"):
                    refresh = subprocess.run([_child_python(), exe, "wake-refresh"],
                                             capture_output=True, text=True, timeout=WAKE_CHILD_TIMEOUT_S)
                    if refresh.returncode:
                        refresh_errors = [line for line in refresh.stderr.splitlines()
                                          if line.startswith("⚠ wake-refresh:")]
                        if not refresh_errors:
                            refresh_errors = ["刷新轮退出码 %d" % refresh.returncode]
                details = _wake_result(r, _wake_log_delta(cursor))
                details["errors"].extend(refresh_errors)
                details.update(autoclose)
                details["errors"].extend(autoclose.get("autoclose_errors", ()))
                autoclose_pending = autoclose.get("autoclose_pending", 0)
                wake_outstanding = any(details[key] for key in ("queued", "not_connected", "budget_deferred"))
                outstanding = wake_outstanding or details["refresh_queued"]
                if details["errors"] or (status == "partial" and wake_outstanding):
                    status = "partial"
                    fails += 1
                    _wake_health_save(ok_ts, fails, status, **details)
                    if details["errors"]:
                        _server_log("✗ 叫醒轮次部分失败: " + " · ".join(details["errors"]))
                    if fails >= WAKE_ALARM_N:
                        pending_alarm = (fails, " · ".join(details["errors"]) or "仍有叫醒工作待补")
                elif autoclose_pending:
                    status = "queued"
                    _wake_health_save(ok_ts, fails, status, **details)
                else:
                    ok_ts, fails = time.time(), 0
                    status = "queued" if outstanding else "ran"
                    scanned_answers = changes
                    pending_alarm = None
                    _wake_health_save(ok_ts, fails, status, **details)
        except Exception as exc:
            fails += 1
            status = "failed"
            _wake_health_save(ok_ts, fails, status, **autoclose)
            _server_log("✗ 伺服起 wake-lines 没成(%s: %s)" % (type(exc).__name__, exc))
            if fails >= WAKE_ALARM_N:
                pending_alarm = (fails, str(exc))
        if pending_alarm and _wake_alarm(exe, *pending_alarm):
            pending_alarm = None
        for kind, reasons in notices.items():
            _wake_alarm(exe, 0, "；".join(reasons), kind=kind, period=time.strftime("%Y-%m-%d"))
        if _ANSWER_ERRORS:
            names = _ANSWER_ERRORS.copy()
            if _wake_alarm(exe, len(names), "、".join(sorted(names)), kind="answers"):
                _ANSWER_ERRORS.difference_update(names)
        wait_s = poll_s
        if next_defer_at:
            wait_s = min(poll_s, max(0.2, next_defer_at - time.time()))
        _WAKE_EVENT.wait(wait_s)


if __name__ == "__main__":
    # 1113 AI Harness 实测:launchd 给的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin ⇒ 伺服起的子进程里裸写的 node / gh 全找不到
    #   (验收通过的知会一条没投,失败又只 print)。⇒ 起服务时把 brew 和 /usr/local 的 bin 补到 PATH 前面,子进程都继承。
    os.environ["PATH"] = os.pathsep.join([p for p in ("/opt/homebrew/bin", "/usr/local/bin") if os.path.isdir(p)] + [os.environ.get("PATH", "/usr/bin:/bin")])
    BP.ensure_utf8_mode()        # 1023:Windows 下不在 UTF-8 模式 ⇒ 带 -X utf8 重跑自己(macOS / Linux 什么都不做,见 board_paths)
    class _Server(socketserver.ThreadingTCPServer):
        # 1023:Windows 上 SO_REUSEADDR 的意思是「别人占着也照样绑」⇒ 装两次就有两个伺服抢同一个端口、谁回请求看运气。
        #   ⇒ Windows 不开它(macOS / Linux 原样 True:它在那边只是允许 TIME_WAIT 里的端口立刻重绑)。
        allow_reuse_address = os.name != "nt"
        daemon_threads = True   # 卡住的线程不拦进程退出
        # 1021 晚(个人助理线报:选片墙 3,473 张缩略图滚动时大片坏图,ERR_CONNECTION_RESET;curl 60 并发全 200 所以只在浏览器里出现):
        #   监听队列默认只有 5 ⇒ 同一刻到的连接一多,系统直接回 RST。实测 50 个同时到的连接 36 个被重置。
        #   ⇒ 放到 128(= 本机 kern.ipc.somaxconn 上限)。⚠ 改它要重启伺服才生效(launchctl kickstart -k gui/$UID/com.status-board.boards-web)。
        request_queue_size = 128
    # 1021 晚:launchd 起的进程同时能开的文件默认只有 256 ⇒ 300 个连接同时到时开文件失败,SimpleHTTPRequestHandler 把它回成 404、
    #   accept 也失败(实测 300 并发:约一半 404 / 重置)。抬到 4096(不超过硬上限);抬不上就照旧跑。
    try:
        import resource
        _soft, _hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        _want = 4096 if _hard == resource.RLIM_INFINITY else min(4096, _hard)
        if _soft < _want:
            resource.setrlimit(resource.RLIMIT_NOFILE, (_want, _hard))
    except Exception:
        pass
    threading.Thread(target=_launch_heal_loop, daemon=True).start()
    threading.Thread(target=_wake_loop, daemon=True).start()
    with _Server(("127.0.0.1", PORT), Handler) as httpd:
        httpd.serve_forever()
