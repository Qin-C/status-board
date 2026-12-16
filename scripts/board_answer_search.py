#!/usr/bin/env python3
"""历史回答结构化存储与跨状态全文检索独立模块。

复用现有状态板 HTML 行属性(data-answer-record)、在挂回答/验收卡、留档页与回答记录，
不新增外部服务端点，不改动 boards-server.py。
"""

import html as _html
import json
import re
from urllib.parse import unquote as _unquote, urlsplit as _urlsplit

RECORD_ATTR = "data-answer-record"
SCHEMA_VERSION = 1
MAX_HISTORY_ITEMS = 20

# 内部路径与机器标识脱敏（写盘与检索展示双重清洗，绝不外露本机目录或内部提交号）
_INTERNAL_PATH_RE = re.compile(
    r"(?:~|/(?:Users|private|var|tmp|opt|etc|Volumes)|[A-Za-z]:\\)"
    r"[^\s，,。;；:：、（）()「」『』“”\"'<>]+"
    r"|(?<![A-Za-z0-9_.-])(?:\.claude|\.status-board|\.gemini-task|worktrees)/"
    r"[^\s，,。;；:：、（）()「」『』“”\"'<>]+"
)
_HEX_HASH_RE = re.compile(
    r"(^|[^0-9A-Za-z_-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9A-Za-z_-])(?:\s*在远端)?"
)
_MAILBOX_ID_RE = re.compile(
    r"\s*#(?=[0-9]*[a-f])[0-9a-f]{4}(?![0-9A-Za-z])(?:\s*[（(]在它信箱[）)])?"
)
_SEEN_SUM_RE = re.compile(r"^(?:\d{1,2}-\d{1,2}\s*)?看过了回答\s*[:：]")
_ACC_SUM_RE = re.compile(r"^(?:验收通过|都通过)\s*[:：]")
_MECH_RES_RE = re.compile(
    r"^(?:你\s*(?:\d{1,2}-\d{1,2}\s*)?(?:\d{1,2}:\d{2}\s*)?(?:看过了回答|验收通过)(?:$|[\s；;，,。])"
    r"|不用再验\s*[:：])"
)
_RAW_QUOTE_WHY_RE = re.compile(
    r"^(?:你(?:说|问)\s*[·・]\s*\d{1,2}:\d{2}\s*[·・]\s*)?你的原话\s*[:：]"
)
_TITLE_PREFIX_RE = re.compile(
    r"^(?:(?:\d{1,2}-\d{1,2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?(?:你(?:问|说|交代|让|要求)(?:的)?\s*[:：]\s*)"
    r"|你\s+(?:\d{1,2}-\d{1,2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?(?:问|说|交代)\s*[:：]?\s*)"
)
_TITLE_DATE_TAIL_RE = re.compile(r"\s*[（(]\d{1,2}-\d{1,2}(?:\s+[^）)]{0,16})?[）)]\s*$")
_QUESTION_HINT_RE = re.compile(r"[?？]|(?:为什么|怎么|何时|什么时候|多少|够不够|能不能|是否|是不是|到哪了|什么情况)")
_TAG_RE = re.compile(r"<[^>]+>")


def scrub_internal_paths(text):
    """剥离本机内部路径、长哈希与跨线信箱内部编号，保留可读正文。"""
    if not text:
        return ""
    s = str(text)
    s = _INTERNAL_PATH_RE.sub("", s)
    s = _MAILBOX_ID_RE.sub("", s)
    s = _HEX_HASH_RE.sub(r"\1", s)
    s = re.sub(r"[（(]\s*[、,，;；·\s]*[）)]", "", s)
    s = re.sub(r"([（(])\s*[、,，;；·\s]+", r"\1", s)
    s = re.sub(r"[、,，;；·\s]+([）)])", r"\1", s)
    s = re.sub(r"[ \t]{2,}", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip(" \t、,，;；·")


def _strip_tags(fragment, preserve_br=False):
    if not fragment:
        return ""
    s = str(fragment)
    if preserve_br:
        s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = _TAG_RE.sub("", s)
    s = _html.unescape(s)
    if preserve_br:
        lines = [" ".join(ln.split()) for ln in s.splitlines()]
        return "\n".join(ln for ln in lines if ln).strip()
    return " ".join(s.split()).strip()


def _attr_get(tag, name):
    if not tag:
        return ""
    m = re.search(r'\b%s\s*=\s*"([^"]*)"' % re.escape(name), tag)
    return _html.unescape(m.group(1)).strip() if m else ""


def _attr_set_raw(tag, name, value):
    pat = re.compile(r'\s+\b%s\s*=\s*"[^"]*"' % re.escape(name))
    cleaned = pat.sub("", tag)
    if value is None:
        return cleaned
    escaped = _html.escape(str(value), quote=True)
    if cleaned.endswith("/>"):
        return cleaned[:-2] + (' %s="%s"/>' % (name, escaped))
    if cleaned.endswith(">"):
        return cleaned[:-1] + (' %s="%s">' % (name, escaped))
    return cleaned + (' %s="%s"' % (name, escaped))


def derive_short_title(name_attr, question_or_title, max_len=28):
    """提取首屏展示用的问题短标题：优先作者写的 data-name，否则清洗原问前缀与尾部日期。"""
    nm = scrub_internal_paths(name_attr or "")
    if nm:
        return nm[:max_len] + ("…" if len(nm) > max_len else "")
    raw = scrub_internal_paths(question_or_title or "")
    raw = _TITLE_DATE_TAIL_RE.sub("", raw).strip()
    raw = _TITLE_PREFIX_RE.sub("", raw).strip()
    if not raw:
        return "历史问题"
    if len(raw) <= max_len:
        return raw
    # 优先按首句或逗号边界收短，避免生硬截半词
    clauses = [c.strip() for c in re.split(r"[。！？!?；;，,]", raw) if c.strip()]
    if clauses and 4 <= len(clauses[0]) <= max_len:
        return clauses[0]
    return raw[:max_len] + "…"


def _split_why_columns(why_text):
    """从行 .why 文本中拆分现状(结论/已做)与下一步(剩余)。"""
    s = scrub_internal_paths(why_text or "")
    if not s or _RAW_QUOTE_WHY_RE.match(s):
        return "", "", ""
    s = re.sub(r"^\d{1,2}-\d{1,2}\s+\d{1,2}:\d[\dx]\s*", "", s).strip()
    # 去掉末尾「要你:不用」类状态尾注
    s = re.sub(r"(?:[。；;，,\s]|^)(?:要(?:不要)?你|球在谁)\s*[:：][^。；;]*$", "", s).strip()
    now_part = s
    next_part = ""
    m_next = re.search(r"(?:^|[。；;\s])下一步\s*[:：]\s*(.+)$", s)
    if m_next:
        now_part = s[:m_next.start()].strip(" 。；;，,·")
        next_part = m_next.group(1).strip(" 。；;，,·")
    now_part = re.sub(r"^现状\s*[:：]\s*", "", now_part).strip()
    # 拆分首句结论与后续已做细节
    sentences = [p.strip() for p in re.split(r"(?<=[。！？!?；;])\s*", now_part) if p.strip()]
    if not sentences:
        return "", "", next_part
    conclusion = sentences[0].rstrip("。；;")
    done_detail = " ".join(sentences[1:]).strip()
    return conclusion, done_detail, next_part


def is_mechanical_summary(text):
    """判断是否为自动生成的机械回执句（「看过了回答:…」「你 12-14 看过了回答」等），禁止覆盖真实回答结论。"""
    t = (text or "").strip()
    if not t:
        return True
    return bool(_SEEN_SUM_RE.match(t) or _ACC_SUM_RE.match(t) or _MECH_RES_RE.match(t))


def classify_answer_state(row_tag, row_body="", open_card_tag=""):
    """判定事项的真实回答状态：
    - 'doing': 行仍未做完(open)，或挂着部分完成/回答待看卡（已读非完成）
    - 'seen': 仅点过「看过了回答」/ data-answer-seen="1" 且无真实交付验收或自收（已读非完成）
    - 'done': 真实已完成（验收通过 / 自收 / 明确交付结论）
    """
    st = _attr_get(row_tag, "data-status") or "doing"
    if st in ("todo", "doing", "blocked", "watch", "waiting-you"):
        return "doing"
    if open_card_tag and _attr_get(open_card_tag, "data-done-state") == "partial":
        return "doing"
    if _attr_get(row_tag, "data-accept-at") or _attr_get(row_tag, "data-selfclosed"):
        return "done"
    if _attr_get(row_tag, "data-answer-seen") == "1":
        return "seen"
    s0 = _attr_get(row_tag, "data-sum")
    if _SEEN_SUM_RE.match(s0):
        return "seen"
    res_m = re.search(r'<span\s+class="res"[^>]*>(.*?)</span>', row_body or "", re.S)
    res_t = _strip_tags(res_m.group(1)) if res_m else ""
    if _MECH_RES_RE.match(res_t) and "看过了" in res_t:
        return "seen"
    return "done"


def normalize_proposal_url(raw_url):
    """规范化方案页链接为相对路径 proposals/<slug>.html，拒绝外域、路径穿越与留档页。"""
    s = _html.unescape(str(raw_url or "")).strip()
    if not s or any(ord(c) < 32 or ord(c) == 127 for c in s):
        return ""
    try:
        parts = _urlsplit(s)
    except ValueError:
        return ""
    if parts.netloc and not parts.scheme:
        return ""
    scheme = (parts.scheme or "").lower()
    if scheme:
        if scheme not in ("http", "https"):
            return ""
        host = (parts.hostname or "").lower()
        if not (host in ("127.0.0.1", "localhost", "::1") or host.endswith(".localhost")):
            return ""
    path = (parts.path or "").strip()
    if path.startswith("./"):
        path = path[2:]
    elif path.startswith("/"):
        path = path[1:]
    if not path.startswith("proposals/"):
        return ""
    rel = path[len("proposals/"):]
    dec = _unquote(rel)
    if not rel or "/" in dec or "\\" in dec or ".." in dec or "\x00" in dec:
        return ""
    if not re.search(r"\.html?$", dec, re.I):
        return ""
    if re.search(r"-留档\.html?$", dec, re.I):
        return ""
    frag = ("#" + parts.fragment) if parts.fragment and re.fullmatch(r"[A-Za-z0-9._:-]{1,80}", parts.fragment) else ""
    return "proposals/" + rel + frag


def _extract_card_proposals(card_html, ctag, card_ack="", since=""):
    """从卡片属性与正文链接提取所属方案页列表，按规范化 URL 去重。"""
    by_url = {}
    order = []

    def _put(raw_url, label=""):
        norm = normalize_proposal_url(raw_url)
        if not norm:
            return
        lbl = scrub_internal_paths(re.sub(r"[↗→\s]+$", "", str(label or "")).strip())[:24]
        if norm not in by_url:
            by_url[norm] = {"url": norm, "label": lbl or "打开原方案"}
            if card_ack:
                by_url[norm]["card_ack"] = card_ack
            if since:
                by_url[norm]["ts"] = since
            order.append(norm)
        elif lbl and by_url[norm].get("label") in ("", "打开原方案"):
            by_url[norm]["label"] = lbl

    acc_url = _attr_get(ctag, "data-accept-url")
    if acc_url:
        _put(acc_url, "")
    for am in re.finditer(r'<a\b([^>]*)>(.*?)</a>', card_html or "", re.S):
        href = _attr_get(am.group(1), "href")
        if not href:
            continue
        inner = am.group(2)
        bm = re.search(r'<span\b[^>]*\bclass="[^"]*\bdeep-b\b[^"]*"[^>]*>(.*?)</span>', inner, re.S)
        lbl = _strip_tags(bm.group(1)) if bm else _strip_tags(inner)
        _put(href, lbl)
    return [by_url[u] for u in order]


def _merge_proposals(existing_list, incoming_list):
    """合并同一行关联的方案页入口，按 URL 去重、保留最新标签与时间戳。"""
    by_url = {}
    order = []
    for src_list in (existing_list or [], incoming_list or []):
        if not isinstance(src_list, list):
            continue
        for item in src_list:
            if not isinstance(item, dict):
                continue
            norm = normalize_proposal_url(item.get("url"))
            if not norm:
                continue
            lbl = scrub_internal_paths(str(item.get("label") or "").strip())[:24]
            cack = str(item.get("card_ack") or "").strip()
            ts = scrub_internal_paths(str(item.get("ts") or "").strip())
            if norm not in by_url:
                rec = {"url": norm, "label": lbl or "打开原方案"}
                if cack:
                    rec["card_ack"] = cack
                if ts:
                    rec["ts"] = ts
                by_url[norm] = rec
                order.append(norm)
            else:
                cur = by_url[norm]
                if lbl and (cur.get("label") in ("", "打开原方案") or lbl != "打开原方案"):
                    cur["label"] = lbl
                if cack:
                    cur["card_ack"] = cack
                if ts:
                    cur["ts"] = ts
    return [by_url[u] for u in order]


def extract_card_answer_payload(card_html):
    """从一张在挂或即将收掉的 <article class="card"> 提取完整结构化回答分段。"""
    if not card_html:
        return None
    tag_end = card_html.find(">")
    if tag_end < 0:
        return None
    ctag = card_html[:tag_end + 1]
    card_ack = _attr_get(ctag, "data-ack")
    is_asked = _attr_get(ctag, "data-asked") == "1"
    is_accept = _attr_get(ctag, "data-accept") == "1"
    is_drop = _attr_get(ctag, "data-drop") == "1"
    done_state = _attr_get(ctag, "data-done-state")
    left_attr = scrub_internal_paths(_attr_get(ctag, "data-left"))
    since = _attr_get(ctag, "data-since")

    linked_rows = [r for r in (_attr_get(ctag, "data-accept-rows") or "").split() if r]
    for rk in re.findall(r'href="#row-([^"]+)"', card_html):
        rk_u = _html.unescape(rk).strip()
        if rk_u and rk_u not in linked_rows:
            linked_rows.append(rk_u)

    q_m = re.search(r'<h2\s+class="q"[^>]*>(.*?)</h2>', card_html, re.S)
    headline = scrub_internal_paths(_strip_tags(q_m.group(1))) if q_m else ""
    headline = re.sub(r"^部分完成\s*[·・:：]\s*", "", headline).strip()

    orig_q = ""
    oq_m = re.search(r"<small>\s*你问\s*[:：]\s*(.*?)</small>", card_html, re.S)
    if oq_m:
        orig_q = scrub_internal_paths(_strip_tags(oq_m.group(1)))

    live_text = ""
    lv_m = re.search(r'<small\s+class="live-proof"[^>]*>(.*?)</small>', card_html, re.S)
    if lv_m:
        live_text = scrub_internal_paths(_strip_tags(lv_m.group(1)))

    basis = []
    conclusion = headline
    done_text = ""
    left_text = left_attr

    # 1. 回答卡正文 (.accept-ans)
    ans_m = re.search(r'<div\s+class="accept-ans"[^>]*>(.*?)</div>(?=\s*<(?:div|ul|a)\b|$)', card_html, re.S)
    if not ans_m and 'class="accept-ans"' in card_html:
        # 含内嵌表格的 .accept-ans：匹配到外层闭合
        start = card_html.find('<div class="accept-ans"')
        if start >= 0:
            depth = 0
            pos = start
            for tok in re.finditer(r"</?div\b[^>]*>", card_html[start:]):
                if tok.group(0).startswith("</"):
                    depth -= 1
                    if depth == 0:
                        pos = start + tok.end()
                        break
                else:
                    depth += 1
            ans_body = card_html[start:pos]
        else:
            ans_body = ""
    else:
        ans_body = ans_m.group(0) if ans_m else ""

    if ans_body:
        # 提取标题与段落：回答 / 理由
        paragraphs = list(re.finditer(
            r'(?:<div\s+class="accept-got-h"[^>]*>(.*?)</div>\s*)?<p\s+class="accept-ans-p"[^>]*>(.*?)</p>',
            ans_body, re.S
        ))
        for idx, pm in enumerate(paragraphs):
            lbl = _strip_tags(pm.group(1)) or ("回答" if idx == 0 else "说明")
            ptxt = scrub_internal_paths(_strip_tags(pm.group(2), preserve_br=True))
            if ptxt:
                basis.append({"label": lbl, "text": ptxt})
                if idx == 0:
                    bold_m = re.search(r"<b\b[^>]*>(.*?)</b>", pm.group(2), re.S)
                    first_s = scrub_internal_paths(_strip_tags(bold_m.group(1))) if bold_m else ""
                    if first_s:
                        conclusion = first_s.rstrip("。；;")
                        rest = ptxt[len(first_s):].lstrip(" 。；;\n") if ptxt.startswith(first_s) else ""
                        if rest and not done_text:
                            done_text = rest.replace("\n", " ")

    # 2. 对比表格 (.accept-ans-tbl)
    for tm in re.finditer(r'<table\s+class="accept-ans-t"[^>]*>(.*?)</table>', card_html, re.S):
        rows = []
        for tr in re.finditer(r"<tr\b[^>]*>(.*?)</tr>", tm.group(1), re.S):
            cells = [
                scrub_internal_paths(_strip_tags(c.group(1)))
                for c in re.finditer(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", tr.group(1), re.S)
            ]
            if any(cells):
                rows.append(cells)
        if rows:
            basis.append({"label": "对比表", "rows": rows})

    # 3. 三格分段 (.accept-parts)
    parts_m = re.search(r'<div\s+class="accept-parts"[^>]*>(.*?)</div>', card_html, re.S)
    if parts_m:
        for dm in re.finditer(r"<div\b[^>]*>\s*<b\b[^>]*>(.*?)</b>\s*(.*?)</div>", parts_m.group(1), re.S):
            lbl = _strip_tags(dm.group(1)).rstrip(":：").strip()
            val = scrub_internal_paths(_strip_tags(dm.group(2)))
            if not val:
                continue
            basis.append({"label": lbl or "依据", "text": val})
            if lbl in ("已做", "结论", "结果") and not conclusion:
                conclusion = val
            elif lbl in ("已核", "核实") and not done_text:
                done_text = val
            elif lbl in ("下一步", "还差", "剩余") and not left_text:
                left_text = val

    # 4. 核对结果列表 (.accept-got-i)
    gots = [
        scrub_internal_paths(_strip_tags(gm.group(1)))
        for gm in re.finditer(r'<li\s+class="accept-got-i"[^>]*>(.*?)</li>', card_html, re.S)
    ]
    gots = [g for g in gots if g]
    if gots:
        joined_got = "；".join(gots)
        basis.append({"label": "已做核对", "text": joined_got})
        if not done_text:
            done_text = joined_got

    # 5. 去哪看 (.accept-see)
    see_m = re.search(r'<div\s+class="accept-see"[^>]*>(.*?)</div>', card_html, re.S)
    if see_m:
        see_txt = scrub_internal_paths(_strip_tags(see_m.group(1)))
        see_txt = re.sub(r"^去哪看\s*[:：]?\s*", "", see_txt).strip()
        if see_txt:
            basis.append({"label": "去哪看", "text": see_txt})

    # 6. 怎么来的 (.accept-how)
    how_m = re.search(r'<div\s+class="accept-how"[^>]*>(.*?)</div>', card_html, re.S)
    if how_m:
        how_items = [
            scrub_internal_paths(_strip_tags(hm.group(1)))
            for hm in re.finditer(r"<li\b[^>]*>(.*?)</li>", how_m.group(1), re.S)
        ]
        how_txt = " · ".join(x for x in how_items if x) or scrub_internal_paths(_strip_tags(how_m.group(1)))
        how_txt = re.sub(r"^怎么来的\s*[:：]?\s*", "", how_txt).strip()
        if how_txt:
            basis.append({"label": "怎么来的", "text": how_txt})

    # 7. 线上读回依据 (.live-proof)
    if live_text:
        basis.append({"label": "线上验证", "text": live_text})

    # 8. 普通提问/拍板卡背景说明 (.otext:not(.ocopy)) —— 只摘录进回答索引，绝不改原卡 DOM
    if not basis:
        for om in re.finditer(r'<div\s+class="otext(?:\s+[^"]*)?"[^>]*>(.*?)</div>\s*</div>', card_html, re.S):
            if "ocopy" in om.group(0).split(">", 1)[0]:
                continue
            ot = scrub_internal_paths(_strip_tags(om.group(0), preserve_br=True))
            if ot:
                basis.append({"label": "说明", "text": ot})

    time_parts = [p for p in (since.replace("T", " ")[:16] if since else "", live_text) if p]
    data_time = " · ".join(time_parts)

    proposals = _extract_card_proposals(card_html, ctag, card_ack=card_ack, since=since)

    return {
        "card_ack": card_ack,
        "linked_rows": linked_rows,
        "asked": is_asked,
        "accept": is_accept,
        "drop": is_drop,
        "done_state": done_state,
        "conclusion": conclusion,
        "done": done_text,
        "left": left_text,
        "data_time": data_time,
        "question": orig_q,
        "basis": basis,
        "proposals": proposals,
        "ts": since,
    }


def load_row_record(row_tag):
    """读取行上的 data-answer-record JSON；损坏或缺失时安全返回 None。"""
    raw = _attr_get(row_tag, RECORD_ATTR)
    if not raw:
        return None
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except (ValueError, TypeError):
        return None


def _basis_signature(basis):
    try:
        return json.dumps(basis or [], ensure_ascii=False, sort_keys=True)
    except TypeError:
        return ""


def _append_history(history, entry):
    """按内容去重追加历史轮次，保留最新 MAX_HISTORY_ITEMS 轮。"""
    out = [h for h in (history or []) if isinstance(h, dict)]
    if not isinstance(entry, dict):
        return out[-MAX_HISTORY_ITEMS:]
    cleaned = {
        "ts": scrub_internal_paths(entry.get("ts") or ""),
        "kind": str(entry.get("kind") or "update"),
        "conclusion": scrub_internal_paths(entry.get("conclusion") or ""),
        "done": scrub_internal_paths(entry.get("done") or ""),
        "left": scrub_internal_paths(entry.get("left") or ""),
        "data_time": scrub_internal_paths(entry.get("data_time") or ""),
    }
    if entry.get("basis"):
        cleaned["basis"] = _sanitize_basis(entry["basis"])
    if isinstance(entry.get("user_reply"), dict):
        ur = entry["user_reply"]
        choice = scrub_internal_paths(ur.get("choice") or "")
        note = scrub_internal_paths(ur.get("note") or "")
        uts = scrub_internal_paths(ur.get("ts") or "")
        if choice or note:
            cleaned["user_reply"] = {"choice": choice, "note": note, "ts": uts}
    if not (cleaned["conclusion"] or cleaned["done"] or cleaned.get("basis") or cleaned.get("user_reply")):
        return out[-MAX_HISTORY_ITEMS:]
    # 若与上一条核心内容相同，则合并补齐 user_reply / ts，不重复堆叠
    if out:
        prev = out[-1]
        same_core = (
            prev.get("conclusion") == cleaned["conclusion"]
            and prev.get("done") == cleaned["done"]
            and prev.get("left") == cleaned["left"]
            and _basis_signature(prev.get("basis")) == _basis_signature(cleaned.get("basis"))
        )
        if same_core:
            if cleaned.get("user_reply") and not prev.get("user_reply"):
                prev["user_reply"] = cleaned["user_reply"]
            if cleaned.get("data_time") and not prev.get("data_time"):
                prev["data_time"] = cleaned["data_time"]
            if cleaned.get("ts") and not prev.get("ts"):
                prev["ts"] = cleaned["ts"]
            return out[-MAX_HISTORY_ITEMS:]
    out.append(cleaned)
    return out[-MAX_HISTORY_ITEMS:]


def _sanitize_basis(basis):
    clean = []
    for item in (basis or []):
        if not isinstance(item, dict):
            continue
        lbl = scrub_internal_paths(item.get("label") or "依据")
        if isinstance(item.get("rows"), list):
            rows = [
                [scrub_internal_paths(c) for c in r if isinstance(c, (str, int, float))]
                for r in item["rows"] if isinstance(r, list)
            ]
            rows = [r for r in rows if any(r)]
            if rows:
                clean.append({"label": lbl, "rows": rows})
        else:
            txt = scrub_internal_paths(item.get("text") or "")
            if txt:
                clean.append({"label": lbl, "text": txt})
    return clean


def extract_row_dom_fields(row_tag, row_body):
    """从 <div class="crow"> 标签与内容提取基础问答字段（兼容无 data-answer-record 的存量行）。"""
    ack = _attr_get(row_tag, "data-ack")
    name = _attr_get(row_tag, "data-name")
    asked = _attr_get(row_tag, "data-asked") == "1"
    seen = _attr_get(row_tag, "data-answer-seen") == "1"
    live = scrub_internal_paths(_attr_get(row_tag, "data-live"))
    eta_what = scrub_internal_paths(_attr_get(row_tag, "data-eta-what"))
    wait_for = scrub_internal_paths(_attr_get(row_tag, "data-wait-for"))
    data_sum = scrub_internal_paths(_attr_get(row_tag, "data-sum"))
    ts = (
        _attr_get(row_tag, "data-txt-at")
        or _attr_get(row_tag, "data-upd")
        or _attr_get(row_tag, "data-created")
        or _attr_get(row_tag, "data-fp0")
    )

    # 剥离机器回填临时条
    body_clean = re.sub(r'<span\s+class="machine-note"[^>]*>[^<]*</span>', "", row_body or "")
    b_m = re.search(r"<b\b[^>]*>(.*?)</b>", body_clean, re.S)
    raw_title = scrub_internal_paths(_strip_tags(b_m.group(1))) if b_m else ""

    why_m = re.search(r'<span\s+class="why"[^>]*>(.*?)</span>', body_clean, re.S)
    res_m = re.search(r'<span\s+class="res"[^>]*>(.*?)</span>', body_clean, re.S)
    why_raw = _strip_tags(why_m.group(1)) if why_m else ""
    res_raw = _strip_tags(res_m.group(1)) if res_m else ""
    # 剥离「 · 并进了 N 件:...」机器尾注，并入题作为补充原问
    why_raw = re.sub(r"\s*·\s*并进了\s*\d+\s*件\s*[:：][\s\S]*$", "", why_raw).strip()

    merged_questions = []
    for mm in re.finditer(r'data-merge-items="([^"]*)"', row_body or ""):
        try:
            items = json.loads(_html.unescape(mm.group(1)))
            if isinstance(items, list):
                for pair in items:
                    if isinstance(pair, (list, tuple)) and len(pair) >= 2:
                        mt = scrub_internal_paths(str(pair[1]))
                        if mt and not mt.startswith("【信箱"):
                            merged_questions.append(mt)
        except (ValueError, TypeError):
            pass

    why_conc, why_done, why_next = _split_why_columns(why_raw)
    res_clean = scrub_internal_paths(res_raw)
    state = classify_answer_state(row_tag, row_body)

    conclusion = ""
    done_text = ""
    left_text = ""

    if state == "doing":
        conclusion = why_conc
        done_text = why_done
        left_text = why_next or eta_what or (re.sub(r"^日子\s*[:：]\s*", "", wait_for) if wait_for else "")
    else:
        if not is_mechanical_summary(data_sum):
            conclusion = data_sum
        if res_clean and not is_mechanical_summary(res_clean):
            if not conclusion:
                conclusion = res_clean
            elif res_clean != conclusion:
                done_text = res_clean
        if not conclusion and why_conc:
            conclusion = why_conc
        if not done_text and why_done:
            done_text = why_done
        if state == "seen":
            # 已看回答非完成：若行上写有下一步 eta_what 且非机械「交回答卡」，保留剩余说明
            if eta_what and not re.search(r"交回答卡|挂卡", eta_what):
                left_text = eta_what

    time_parts = [p for p in (ts.replace("T", " ")[:16] if ts else "", ("线上读回 · " + live) if live else "") if p]
    data_time = " · ".join(time_parts)

    basis = []
    full_why = scrub_internal_paths(why_raw)
    if full_why and not _RAW_QUOTE_WHY_RE.match(full_why):
        basis.append({"label": "现状依据", "text": full_why})
    if res_clean and not is_mechanical_summary(res_clean):
        basis.append({"label": "结论记录", "text": res_clean})
    if live:
        basis.append({"label": "线上验证", "text": live})

    is_question_row = bool(
        asked
        or seen
        or _SEEN_SUM_RE.match(data_sum)
        or (_TITLE_PREFIX_RE.search(raw_title) and "问" in raw_title[:16])
        or (_attr_get(row_tag, "data-origin") == "you" and _QUESTION_HINT_RE.search(raw_title))
    )

    full_q = raw_title
    if merged_questions:
        extra_q = [q for q in merged_questions if q not in full_q]
        if extra_q:
            full_q = full_q + "（追问：" + "；".join(extra_q) + "）"

    return {
        "ack": ack,
        "asked": asked,
        "is_question_row": is_question_row,
        "short_title": derive_short_title(name, raw_title),
        "question": full_q,
        "state": state,
        "seen": seen or state == "seen",
        "conclusion": conclusion,
        "done": done_text,
        "left": left_text,
        "data_time": data_time,
        "basis": basis,
        "ts": ts,
    }


def merge_answer_record(existing, dom_fields, card_payload=None, user_reply=None, event_ts=""):
    """合并既有 data-answer-record、当前行 DOM 字段、回答卡分段与负责人点击回复。

    关键保证：
    1. 不被摘要覆盖：机械摘要（「看过了回答:…」「你 12-14 看过了回答」）或短 data-sum 绝不覆盖既有回答结论与分段依据；
    2. 已读非完成：点「看过了」保留 seen 状态与未完 left，不伪装成已交付完成；
    3. 原问与多轮历史完整保留，内部路径全部剥离。
    """
    prev = dict(existing) if isinstance(existing, dict) else {}
    dom = dom_fields or {}
    card = card_payload or {}
    now_ts = scrub_internal_paths(
        event_ts or card.get("ts") or dom.get("ts") or prev.get("ts") or ""
    )

    question = (
        prev.get("question")
        or card.get("question")
        or dom.get("question")
        or ""
    )
    # 若新合并进来了追问，补齐到原问展示但不丢首问
    dom_q = dom.get("question") or ""
    if "（追问：" in dom_q and "（追问：" not in question and question:
        question = question + dom_q[dom_q.index("（追问："):]
    question = scrub_internal_paths(question)

    short_title = derive_short_title(
        _strip_tags(dom.get("name_override") or "") or "",
        dom.get("short_title") or prev.get("short_title") or question,
    )
    if dom.get("short_title") and dom.get("short_title") != "历史问题":
        short_title = scrub_internal_paths(dom["short_title"])

    # 最新结论优先级：本次新回答卡结论 > 本次非机械行结论 > 历史已存回答结论（防摘要覆盖！）
    card_conc = scrub_internal_paths(card.get("conclusion") or "")
    dom_conc = scrub_internal_paths(dom.get("conclusion") or "")
    prev_conc = scrub_internal_paths(prev.get("conclusion") or "")
    if card_conc:
        conclusion = card_conc
    elif dom_conc and not is_mechanical_summary(dom_conc):
        # 若行变为 done 且只剩短 data-sum，不覆盖更详尽的原回答结论（但仍把新总结记入历史）
        if dom.get("state") in ("seen", "done") and prev_conc and prev.get("has_card_basis"):
            conclusion = prev_conc if dom.get("state") == "seen" else dom_conc
        else:
            conclusion = dom_conc
    else:
        conclusion = prev_conc

    # 已做（done）与剩余（left）
    card_done = scrub_internal_paths(card.get("done") or "")
    dom_done = scrub_internal_paths(dom.get("done") or "")
    prev_done = scrub_internal_paths(prev.get("done") or "")
    done_text = card_done or (dom_done if not is_mechanical_summary(dom_done) else "") or prev_done

    state = dom.get("state") or prev.get("state") or "doing"
    card_left = scrub_internal_paths(card.get("left") or "")
    dom_left = scrub_internal_paths(dom.get("left") or "")
    prev_left = scrub_internal_paths(prev.get("left") or "")
    if state == "done":
        left_text = "无"
    elif card and card.get("done_state") in ("done", "na") and not card_left:
        left_text = "无"
    elif card_left:
        left_text = card_left
    elif dom_left and not re.search(r"^(?:[^，,。；;]{0,16})?(?:交回答卡|挂回答卡|挂卡)$", dom_left):
        left_text = dom_left
    elif state == "seen" and prev_left and prev_left != "无" and not re.search(r"^(?:[^，,。；;]{0,16})?(?:交回答卡|挂回答卡|挂卡)$", prev_left):
        left_text = prev_left
    else:
        left_text = (prev_left if (state == "doing" and not re.search(r"^(?:[^，,。；;]{0,16})?(?:交回答卡|挂回答卡|挂卡)$", prev_left)) else "无")

    # 完整分段依据：有回答卡结构化分段时优先保留完整分段，不被收卡后简短 .res 冲掉
    card_basis = _sanitize_basis(card.get("basis"))
    prev_basis = _sanitize_basis(prev.get("basis"))
    dom_basis = _sanitize_basis(dom.get("basis"))
    has_card_basis = bool(card_basis) or bool(prev.get("has_card_basis"))
    if card_basis:
        basis = card_basis
        # 若行本身还有额外现状依据且不在卡分段内，附在末尾供展开核对
        existing_texts = " ".join(b.get("text", "") for b in basis)
        for db in dom_basis:
            if db.get("text") and db["text"] not in existing_texts:
                basis.append(db)
    elif prev_basis:
        basis = list(prev_basis)
        existing_texts = " ".join(b.get("text", "") for b in basis)
        for db in dom_basis:
            if db.get("text") and db["text"] not in existing_texts:
                basis.append(db)
    else:
        basis = dom_basis

    data_time = scrub_internal_paths(
        card.get("data_time") or dom.get("data_time") or prev.get("data_time") or now_ts
    )

    history = list(prev.get("history") or [])
    hist_kind = "answer_card" if card else ("user_reply" if user_reply else "row_update")
    history = _append_history(
        history,
        {
            "ts": now_ts,
            "kind": hist_kind,
            "conclusion": card_conc or (dom_conc if not is_mechanical_summary(dom_conc) else prev_conc),
            "done": card_done or dom_done,
            "left": left_text,
            "data_time": data_time,
            "basis": card_basis or dom_basis,
            "user_reply": user_reply,
        },
    )

    proposals = _merge_proposals(prev.get("proposals"), card.get("proposals"))
    result = {
        "v": SCHEMA_VERSION,
        "ack": dom.get("ack") or prev.get("ack") or "",
        "short_title": short_title,
        "question": question,
        "state": state,
        "seen": bool(dom.get("seen") or prev.get("seen") or state == "seen"),
        "has_card_basis": has_card_basis,
        "conclusion": conclusion,
        "done": done_text,
        "left": left_text,
        "data_time": data_time,
        "basis": basis,
        "ts": now_ts,
        "history": history,
    }
    if proposals:
        result["proposals"] = proposals
    return result


def _find_crow_span(src, ack):
    """在板 HTML 中定位 data-ack="<ack>" 的台账 .crow 行，返回 (tag_start, tag_end, body_end) 或 None。"""
    if not src or not ack:
        return None
    pat = re.compile(
        r'<div\b([^>]*\bclass\s*=\s*"[^"]*\bcrow\b[^"]*"[^>]*\bdata-ack\s*=\s*"%s"[^>]*'
        r'|\bdata-ack\s*=\s*"%s"[^>]*\bclass\s*=\s*"[^"]*\bcrow\b[^"]*"[^>]*)>'
        % (re.escape(ack), re.escape(ack))
    )
    for m in pat.finditer(src):
        tag_start, tag_end = m.start(), m.end()
        depth = 1
        pos = tag_end
        for dm in re.finditer(r"</?div\b[^>]*>", src[tag_end:]):
            tok = dm.group(0)
            if tok.startswith("</"):
                depth -= 1
                if depth == 0:
                    pos = tag_end + dm.end()
                    return tag_start, tag_end, pos
            elif not tok.endswith("/>"):
                depth += 1
    return None


def record_answer_on_row(src, row_ack, card_html="", user_reply=None, event_ts=""):
    """将回答卡/行进展/负责人点击写入或合并到目标 .crow 的 data-answer-record 属性上。"""
    span = _find_crow_span(src, row_ack)
    if not span:
        return src
    a, b, z = span
    tag, body = src[a:b], src[b:z - 6] if src[b:z].endswith("</div>") else src[b:z]
    existing = load_row_record(tag)
    dom_fields = extract_row_dom_fields(tag, body)
    card_payload = extract_card_answer_payload(card_html) if card_html else None
    should_store = bool(
        existing
        or (card_payload and (card_payload.get("asked") or card_payload.get("basis") or card_payload.get("proposals")))
        or dom_fields.get("is_question_row")
    )
    if not should_store:
        return src
    merged = merge_answer_record(
        existing,
        dom_fields,
        card_payload=card_payload,
        user_reply=user_reply,
        event_ts=event_ts,
    )
    encoded = json.dumps(merged, ensure_ascii=False, separators=(",", ":"))
    new_tag = _attr_set_raw(tag, RECORD_ATTR, encoded)
    return src[:a] + new_tag + src[b:]


def sync_board_answer_records(src):
    """扫描整板在挂回答卡与提问行，幂等补齐/刷新行上的 data-answer-record（不改动指纹属性）。"""
    if not src:
        return src
    cards_by_row = {}
    for cm in re.finditer(r'<article\b[^>]*\bclass="[^"]*\bcard\b[^"]*"[^>]*>.*?</article>', src, re.S):
        card_html = cm.group(0)
        ctag = card_html.split(">", 1)[0] + ">"
        if _attr_get(ctag, "data-proj-from"):
            continue
        cid = _attr_get(ctag, "data-ack")
        if not cid or re.match(r"^(?:stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)", cid):
            continue
        payload = extract_card_answer_payload(card_html)
        if not payload:
            continue
        for rk in payload.get("linked_rows") or []:
            if rk not in cards_by_row or payload.get("asked"):
                cards_by_row[rk] = card_html

    # 扫描所有台账提问行或在挂回答卡关联行
    acks = []
    for rm in re.finditer(r'<div\b([^>]*\bclass\s*=\s*"[^"]*\bcrow\b[^"]*"[^>]*)>', src):
        rtag = rm.group(0)
        if not _attr_get(rtag, "data-status"):
            continue
        rk = _attr_get(rtag, "data-ack")
        if not rk or rk in acks:
            continue
        if (
            _attr_get(rtag, "data-asked") == "1"
            or _attr_get(rtag, "data-answer-seen") == "1"
            or _attr_get(rtag, RECORD_ATTR)
            or rk in cards_by_row
        ):
            acks.append(rk)

    out = src
    for rk in acks:
        out = record_answer_on_row(out, rk, card_html=cards_by_row.get(rk, ""))
    return out


def _flatten_searchable_text(item):
    parts = [
        item.get("ack") or "",
        item.get("short_title") or "",
        item.get("question") or "",
        item.get("conclusion") or "",
        item.get("done") or "",
        item.get("left") or "",
        item.get("data_time") or "",
    ]
    for b in item.get("basis") or []:
        if not isinstance(b, dict):
            continue
        parts.append(b.get("label") or "")
        if isinstance(b.get("rows"), list):
            for r in b["rows"]:
                if isinstance(r, list):
                    parts.extend(str(c) for c in r)
        else:
            parts.append(b.get("text") or "")
    for h in item.get("history") or []:
        if not isinstance(h, dict):
            continue
        parts.extend([
            h.get("conclusion") or "",
            h.get("done") or "",
            h.get("left") or "",
            h.get("data_time") or "",
        ])
        for b in h.get("basis") or []:
            if isinstance(b, dict):
                if isinstance(b.get("rows"), list):
                    for r in b["rows"]:
                        if isinstance(r, list):
                            parts.extend(str(c) for c in r)
                else:
                    parts.append(b.get("text") or "")
        ur = h.get("user_reply")
        if isinstance(ur, dict):
            parts.extend([ur.get("choice") or "", ur.get("note") or ""])
    return "\n".join(p for p in parts if p)


def collect_board_answer_items(board_html, archive_html="", answers_map=None):
    """汇总本板（含在挂卡片、台账行、留档页与当前未收回答映射）的全部可检索回答项，按行号严格去重。"""
    answers_map = answers_map if isinstance(answers_map, dict) else {}
    open_cards_by_row = {}
    orphan_cards = []

    for cm in re.finditer(r'<article\b[^>]*\bclass="[^"]*\bcard\b[^"]*"[^>]*>.*?</article>', board_html or "", re.S):
        card_html = cm.group(0)
        ctag = card_html.split(">", 1)[0] + ">"
        if _attr_get(ctag, "data-proj-from"):
            continue
        cid = _attr_get(ctag, "data-ack")
        if not cid or re.match(r"^(?:stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)", cid):
            continue
        payload = extract_card_answer_payload(card_html)
        if not payload:
            continue
        ans_rec = answers_map.get(cid) if isinstance(answers_map.get(cid), dict) else None
        payload["_raw_html"] = card_html
        payload["_raw_tag"] = ctag
        payload["_user_reply"] = ans_rec
        if payload["linked_rows"]:
            for rk in payload["linked_rows"]:
                if rk not in open_cards_by_row or payload.get("asked"):
                    open_cards_by_row[rk] = payload
        elif payload.get("asked") or payload.get("basis"):
            orphan_cards.append(payload)

    # 提取留档页中的合并原问映射 (data-merged-into) 与留档历史行
    merged_orig_by_target = {}
    archived_rows = []
    if archive_html:
        for rm in re.finditer(r'<div\b([^>]*\bclass\s*=\s*"[^"]*\bcrow\b[^"]*"[^>]*)>', archive_html):
            rtag = rm.group(0)
            rk = _attr_get(rtag, "data-ack")
            into = _attr_get(rtag, "data-merged-into")
            span = _find_crow_span(archive_html[rm.start():], rk) if rk else None
            rbody = archive_html[rm.end():rm.start() + span[2] - 6] if span else ""
            if into:
                orig_raw = _attr_get(rtag, "data-merge-original")
                orig_txt = _strip_tags(orig_raw) or _strip_tags(rbody)
                orig_txt = scrub_internal_paths(orig_txt)
                if orig_txt:
                    merged_orig_by_target.setdefault(into, []).append(orig_txt)
            elif _attr_get(rtag, "data-status"):
                archived_rows.append((rtag, rbody, True))

    live_rows = []
    for rm in re.finditer(r'<div\b([^>]*\bclass\s*=\s*"[^"]*\bcrow\b[^"]*"[^>]*)>', board_html or ""):
        rtag = rm.group(0)
        if not _attr_get(rtag, "data-status"):
            continue
        rk = _attr_get(rtag, "data-ack")
        if not rk:
            continue
        span = _find_crow_span((board_html or "")[rm.start():], rk)
        rbody = (board_html or "")[rm.end():rm.start() + span[2] - 6] if span else ""
        live_rows.append((rtag, rbody, False))

    items_by_key = {}
    for idx, (rtag, rbody, is_archived) in enumerate(live_rows + archived_rows):
        rk = _attr_get(rtag, "data-ack")
        if not rk or rk in items_by_key:
            continue
        existing = load_row_record(rtag)
        dom_fields = extract_row_dom_fields(rtag, rbody)
        card_p = open_cards_by_row.get(rk)
        if card_p:
            dom_fields["state"] = classify_answer_state(rtag, rbody, card_p.get("_raw_tag", ""))
        extra_merged = merged_orig_by_target.get(rk) or []
        if extra_merged:
            q_base = dom_fields.get("question") or ""
            add_qs = [q for q in extra_merged if q and q not in q_base]
            if add_qs:
                dom_fields["question"] = (q_base + " " + " ".join(add_qs)).strip()

        has_answer_substance = bool(
            existing
            or card_p
            or dom_fields.get("is_question_row")
            or dom_fields.get("conclusion")
            or dom_fields.get("basis")
        )
        if not has_answer_substance:
            continue

        merged = merge_answer_record(
            existing,
            dom_fields,
            card_payload=card_p,
            user_reply=card_p.get("_user_reply") if card_p else None,
        )
        merged["archived"] = is_archived
        merged["card_ack"] = card_p.get("card_ack", "") if card_p else ""
        merged["is_question"] = bool(
            existing
            or (card_p and card_p.get("asked"))
            or dom_fields.get("is_question_row")
        )
        merged["_order"] = idx
        items_by_key[rk] = merged

    for oidx, card_p in enumerate(orphan_cards):
        cid = card_p.get("card_ack") or ("card-%d" % oidx)
        if cid in items_by_key:
            continue
        rec = merge_answer_record(
            None,
            {
                "ack": cid,
                "short_title": derive_short_title("", card_p.get("question") or card_p.get("conclusion")),
                "question": card_p.get("question") or card_p.get("conclusion"),
                "state": "doing",
                "seen": False,
            },
            card_payload=card_p,
            user_reply=card_p.get("_user_reply"),
        )
        rec["archived"] = False
        rec["card_ack"] = cid
        rec["is_question"] = True
        rec["_order"] = len(items_by_key) + oidx
        items_by_key[cid] = rec

    return list(items_by_key.values())


def search_board_answers(board_html, query="", archive_html="", answers_map=None, states=None):
    """按关键词全文检索本板已看(seen)、已完成(done)、在做(doing)的回答正文、依据、原问与历史。

    - query 为空时：默认返回问答类条目（按时间倒序、去重，不淹没普通工程行）；
    - query 非空时：字面量分词（空格切多词 AND 匹配，不做未转义正则），跨状态检索全部字段，
      按命中权重（短标题/结论 > 分段依据/已做/剩余 > 原问/历史）与时间倒序返回。
    """
    items = collect_board_answer_items(board_html, archive_html=archive_html, answers_map=answers_map)
    allowed_states = set(states) if states else {"doing", "seen", "done"}
    items = [it for it in items if it.get("state") in allowed_states]

    q_norm = " ".join(str(query or "").strip().lower().split())
    tokens = [t for t in q_norm.split(" ") if t]

    scored = []
    for it in items:
        if not tokens:
            if not it.get("is_question"):
                continue
            score = 1
        else:
            hay = _flatten_searchable_text(it).lower()
            if not all(tok in hay for tok in tokens):
                continue
            title_l = (it.get("short_title") or "").lower()
            conc_l = (it.get("conclusion") or "").lower()
            done_l = ((it.get("done") or "") + " " + (it.get("left") or "")).lower()
            basis_l = " ".join(
                (b.get("text") or "") + " " + " ".join(" ".join(r) for r in (b.get("rows") or []))
                for b in (it.get("basis") or []) if isinstance(b, dict)
            ).lower()
            score = 10 if it.get("is_question") else 0
            for tok in tokens:
                if tok in title_l:
                    score += 30
                if tok in conc_l:
                    score += 24
                if tok in basis_l or tok in done_l:
                    score += 18
                else:
                    score += 10
        ts = it.get("ts") or ""
        scored.append((score, ts, -int(it.get("_order", 0)), it))

    scored.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)
    results = []
    for _sc, _ts, _ord, it in scored:
        out_it = {k: v for k, v in it.items() if not k.startswith("_")}
        results.append(out_it)
    return results
