(function () {
  // 写板与渲染共用这组判词。否过删原文（收卡后板顶残字），有卡回来时原句要能恢复。
  var ROW_DROP_DECIDED = "(?:^|[。；;·])\\s*(?:现状\\s*[:：]\\s*)?(?:[^，,。；;!?！？:：]{1,16}\\s+)?(?:已定|拍板|决定|定)\\s*[:：]?\\s*(?:收掉|不做了)(?=$|[\\s，,。；;·])";
  var ROW_USER_ACTION = "(?:^|[：:。；;，,·\\s])(?:在等|等|需要|请)\\s*(?:用户|负责人|你)\\s*(?:(?:亲自|重新|先|最后)\\s*)*(?:授权|登录|点击|确认|开通|上传|安装|签字|打开|扫码|操作|拍板|定试不试)";
  var HEAD_CLAIM_RULES = {"claim": "(?:等你(?:拍|定|审|决定|选|批|答|过目)|「?要你的」?(?:只剩|还剩|里还有))", "other": "(?:它|别的线|对方|[\\u4e00-\\u9fffA-Za-z]{1,6}线)(?:的)?板上|ask-[0-9a-f]{8}[^。;；]{0,6}$", "negative": "(?:没有|没|不|无|零|0\\s*[张件])[^。;；,，]{0,4}$"};
  // ⚠ 存储键必须**按板派生**,不能写死 —— 写死会让所有板共用一份「已看过」状态,
  //   A 板点过的勾选会让 B 板的卡莫名折叠。派生自文件名,天然唯一。
  var SLUG = (location.pathname.split('/').pop() || 'board').replace(/\.html?$/i, '');
  var KEY = 'status-board-board:' + SLUG, ACK = KEY + ':ack';
  var PAUSE_D = 14;
  var loadedRows = rowSnapshot(document);
  var loadedCardsSig = rawCardsSnapshot(document, true);
  Array.from(document.querySelectorAll('[data-codex-owner]')).forEach(function (hint) {
    hint.style.color = 'var(--red,#b42318)';
    hint.style.fontWeight = '700';
  });

  // ⭐ 1110 面板归属(状态板线;负责人 11-09 一天问了 4 次「我根本找不到」):board.py 和面板检查钩子要核「**本会话**的面板此刻指向这块板」,
  //   而页面自己分不出属于哪个会话(userAgent 不带会话信息;localStorage 全机所有会话的面板共用一份)。
  //   ⇒ AI navigate 时地址带 ?s=<本会话标记>,这里记进 sessionStorage(每个标签页自己一份,同源跳转、reload 都还在),
  //   之后回伺服的定时拉取(reloadIfChanged 拉本页、paintPeers 拉 _peers.json)都带上;伺服据此记「哪个标记的面板此刻在拉哪块板」
  //   (boards-server.py 的 _fetch_target / _note_pane)。
  //   ⛔ 不许改用 localStorage:全机共用,会把别的会话的标记串进这个面板。sessionStorage 抛异常(隐私模式等)⇒ 只用地址里的。
  //   依据: 标记长 10 位十六进制,与 board.py PANE_MARK_LEN、boards-server.py PANE_MARK_LEN 同长
  var PANE_S_KEY = 'status-board-pane-s';
  function paneMark(search, store) {
    var m = /(?:^\?|&)s=([0-9a-f]{10})(?:&|$)/.exec(search || '');
    if (m) { try { if (store) store.setItem(PANE_S_KEY, m[1]); } catch (e) {} return m[1]; }
    var v = null;
    try { v = store ? store.getItem(PANE_S_KEY) : null; } catch (e) { v = null; }
    return (typeof v === 'string' && /^[0-9a-f]{10}$/.test(v)) ? v : '';
  }
  function paneUrl(u, s) {
    if (!s) return u;
    u = String(u).split('#')[0];
    var q = u.indexOf('?'), base = q < 0 ? u : u.slice(0, q);
    var kept = (q < 0 ? '' : u.slice(q + 1)).split('&').filter(function (x) { return x && x.split('=')[0] !== 's'; });
    kept.push('s=' + s);
    return base + '?' + kept.join('&');
  }
  var PANE_S = (function () { var st = null; try { st = window.sessionStorage; } catch (e) { st = null; } return paneMark(location.search, st); })();

  function paintAge() {
    var el = document.getElementById('freshness'), out = document.getElementById('age');
    if (!el || !out) return;
    var generated = new Date(parseInt(el.getAttribute('data-gen'), 10) * 1000);
    var min = Math.round((Date.now() - generated.getTime()) / 60000), t, c;
    var source = el.querySelector('code');
    var date = source && /^(\d{4})-(\d{2})-(\d{2})(?=\s|$)/.exec(source.textContent.trim());
    // 来源日期只作备注；把它算成整块板的年龄，会和最近进展的钟点打架。
    if (date && !el.querySelector('.data-through')) {
      var day = Date.UTC(+date[1], +date[2] - 1, +date[3]);
      var dataDate = new Date(day);
      var genDay = Date.UTC(generated.getFullYear(), generated.getMonth(), generated.getDate());
      if (dataDate.getUTCMonth() + 1 === +date[2] && dataDate.getUTCDate() === +date[3] && genDay - day >= 7 * 864e5) {
        var note = document.createElement('span');
        note.className = 'data-through';
        note.textContent = ' (数据到 ' + date[2] + '-' + date[3] + ')';
        el.appendChild(note);
      }
    }
    if (min < 1)        { t='刚刚';                 c='var(--good)'; }
    else if (min < 60)  { t=min+' 分钟前';           c='var(--good)'; }
    else if (min < 180) { t=Math.round(min/60)+' 小时前'; c='var(--warn)'; }
    else                { t=(min >= 1440 ? Math.floor(min / 1440) + ' 天前' : Math.round(min / 60) + ' 小时前'); c='var(--crit)'; }
    out.textContent=t; out.style.color=c; out.style.fontWeight = min>=60?'600':'400';
  }
  paintAge(); setInterval(paintAge, 30000);

  // ⭐ 死活条:HTML 里默认可见,JS 跑到这里就摘掉 —— 于是「JS 没跑」和「JS 跑了」在屏幕上不同。
  //   ⚠ 别改成「由 JS 创建再显示」:那样 JS 没跑就连警告都没有,正是这条要治的病。
  var failStreak = 0;
  var liveEl = document.getElementById('board-liveness');
  if (liveEl) liveEl.remove();
  function showDead(msg) {
    var el = document.getElementById('board-liveness');
    if (!el) {
      el = document.createElement('div');
      el.id = 'board-liveness';
      el.setAttribute('style', 'position:sticky;top:0;z-index:99;background:#b3261e;color:#fff;'
        + 'font:600 13px/1.5 -apple-system,system-ui,sans-serif;padding:9px 14px');
      document.body.insertBefore(el, document.body.firstChild);
    }
    el.innerHTML = msg;
  }
  function clearDead() {
    var el = document.getElementById('board-liveness');
    if (el) el.remove();
  }

  // ── 勾选:你点过「已看过」的卡默认折叠;**内容变了(data-ack 版本号变了)会自动重新展开**
  var acked = {};
  try { acked = JSON.parse(localStorage.getItem(ACK) || '{}'); } catch (e) {}
  document.querySelectorAll('.card[data-ack]').forEach(function (card) {
    var id = card.getAttribute('data-ack');
    var btn = document.createElement('div');
    btn.className = 'ack';
    function paint() { btn.innerHTML = (acked[id] ? '✓ 已看过 · 点开' : '○ 标为已看过'); }
    if (acked[id]) card.classList.add('acked');
    paint();
    btn.addEventListener('click', function () {
      if (acked[id]) { delete acked[id]; card.classList.remove('acked'); }
      else { acked[id] = 1; card.classList.add('acked'); }
      try { localStorage.setItem(ACK, JSON.stringify(acked)); } catch (e) {}
      paint();
    });
    card.appendChild(btn);
  });

  // ── ⭐ 行级状态(负责人 2026-09-07 拍:「一行一行点掉」「已办结默认折叠留档」「用脚本做,别加规则」)
  //   数据源只有一个:`.crow[data-status]`(契约 → reference/board-crow-contract.md)。
  //   没标状态的行**什么都不发生** —— 采用与否一眼可见,不静默(「瞎区」那条判据)。
  //   ① 每张卡的清单顶上算一条汇总条:等你拍 / 卡住 / 在做 / 做完(+ 未标)—— 他要的「老领导汇报」那一行;
  //   ② done 行**先露面**,他点了已读才进「做完、你已读过的 N 件」抽屉(0907 改口,原 A 案的「默认折叠」作废);
  //   ③ 其余行一个 ○ 点掉 → 收进「你点掉的 N 件」抽屉;**状态一变就自动弹回**并打「有新进展」(B)。
  //      触发 = data-status 变了,⛔ 不是内容变了 —— 改错别字不该把它顶回来。
  //   ⚠ 类名一律 classList.add,别拼字符串 —— lint 的孤儿类检查只认得这种写法。
  //   ⚠ 行的身份 = 卡的 data-ack + 行的 data-ack;行上没写就退到首个粗体标题的哈希 —— 改标题会当成新行弹回,可接受。
  var RACK = KEY + ':rack', racked = {};
  try { racked = JSON.parse(localStorage.getItem(RACK) || '{}'); } catch (e) {}
  // ⭐⭐ 0907 负责人:「我明确点了已读的事项,为什么你更新完以后又蹦出来了?…会越攒越多,长到彻底腐烂。」
  //   实测:面板里 7 块板的 rack **全是 {}**(含他点过已读的那块)。两个原因叠在一起:
  //   ① 已读只存在浏览器 localStorage,面板被桌面端回收重建后拿不回来;
  //   ② 行的身份原来 = 卡的 data-ack + 行的 data-ack,而这块板今天重写时卡的 data-ack 换了 ⇒ 所有旧已读全部失联。
  //   ⇒ ① 真相搬到伺服端(boards-server `/_ack`,只绑回环),localStorage 只做缓存;fetch 不到才退回缓存;
  //     ② 行上写了 data-ack 就只认它(板内唯一),卡怎么重写都不影响。
  var ACK_URL = '/_ack?board=' + encodeURIComponent(SLUG);
  var HTTP = location.protocol.indexOf('http') === 0 && typeof fetch === 'function';
  var RACK_READY = !HTTP;   // 1110:伺服端的已读记录取回来了没有。原给首屏知会那一块用(1115 已撤);现在只是取回后重画一次首屏(paintFirstScreen:「要你的」「待你验收」)
  // ⭐ 0907 22:3x 记忆助手实测的真 bug:连点 33 行「已读」,伺服端只剩 16 条 —— 每次 POST 整份替换,请求乱序 / 页面刷新时
  //   用旧内存态回写,后到的那份把先到的盖掉。⇒ 改成**只发增量**(set 硬写 · soft 只在伺服端那条没被他点过时写 · del),
  //   伺服端逐 key 合并并回整份,客户端**串行发**并采纳回来的那份。整份替换的路不再走。
  var pending = { set: {}, soft: {}, del: [] }, chain = Promise.resolve();
  function mark(kind, key, rec) { if (kind === 'del') { pending.del.push(key); delete pending.set[key]; delete pending.soft[key]; } else { pending[kind][key] = rec; } }
  function pushRack() {
    try { localStorage.setItem(RACK, JSON.stringify(racked)); } catch (e) {}
    if (!HTTP) return;
    var body = pending; pending = { set: {}, soft: {}, del: [] };
    if (!Object.keys(body.set).length && !Object.keys(body.soft).length && !body.del.length) return;
    body.v = 2;
    chain = chain.then(function () {
      return fetch(ACK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (j && typeof j === 'object' && !Array.isArray(j)) { racked = j; try { localStorage.setItem(RACK, JSON.stringify(racked)); } catch (e) {} } })
        .catch(function () {});
    });
  }
  function pullRack() {
    if (!HTTP) return Promise.resolve(false);
    return fetch(ACK_URL, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && typeof j === 'object' && !Array.isArray(j)) { racked = j; RACK_READY = true; setTimeout(function () { try { paintFirstScreen(); } catch (e) {} }, 0); return true; } return false; })
      .catch(function () { return false; });
  }
  function rowKey(cid, row) {
    if (row.getAttribute('data-ack')) return 'r|' + row.getAttribute('data-ack');
    var b = row.querySelector('.txt b');
    var t = ((b && b.textContent) || row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    var h = 5381; for (var k = 0; k < t.length; k++) h = ((h << 5) + h + t.charCodeAt(k)) | 0;
    return cid + '|' + (h >>> 0).toString(36);
  }
  function mkDrawer(id, cls) {
    var d = document.createElement('details');
    d.classList.add('rdrawer'); d.classList.add(cls);
    d.setAttribute('data-fold-id', id);
    d.appendChild(document.createElement('summary'));
    return d;
  }
  // ⚠ 只作用于「你交代的」这一区(0903 与记忆助手线定的口径;0907 实测扩到全板会把结果区的
  //   「做完」全折进抽屉 —— 而结果区讲的就是做完了什么,折起来等于把重点藏了)。
  //   区的归属按文档顺序算:一张卡属于它前面最近的那个区标题。
  var zoneOf = new Map(), curZone = '';
  document.querySelectorAll('.zone h2, .sec h2, .b-zone h2, .card, div.empty').forEach(function (el) {
    if (el.tagName === 'H2') curZone = el.textContent || ''; else zoneOf.set(el, curZone);
  });
  // 符号在**全板**统一画(任何 .crow[data-status]),折叠 / 已读 / 弹回只在「你交代的」区。
  var GLYPH_ALL = { done: '✓', doing: '●', blocked: '●', todo: '○', watch: '◎', 'waiting-you': '❗' };
  // ⚠ 类名整名查表,⛔ 别拼字符串('mk-' + st):lint 的孤儿类检查会把字面量 'mk-' 当成一个没定义的类(0907 实撞,两块别线的板当场红)
  var MKCLS = { done: 'mk-done', doing: 'mk-doing', todo: 'mk-todo', watch: 'mk-watch', 'waiting-you': 'mk-you' };
  document.querySelectorAll('.crow[data-status] > .mk').forEach(function (mk) {
    var st = mk.parentNode.getAttribute('data-status'); if (st === 'blocked') st = 'doing';
    if (!GLYPH_ALL[st]) return;
    mk.textContent = GLYPH_ALL[st]; mk.classList.add(MKCLS[st]);
  });
  // 锚点:每张卡 id=ack-<data-ack>,每个区 id=zone-<区名>(去 emoji/空格),给行上的跳转用
  document.querySelectorAll('.card[data-ack]').forEach(function (c) { if (!c.id) c.id = 'ack-' + c.getAttribute('data-ack'); });
  // ⭐ 1117 晚 H(负责人 14:40 打回回答卡,卡头那枚黑块「无卡号」对他没有意义):没卡号的那枚全卡不出;有 #N 的照显。
  //   只在渲染层藏(加 noid,kit.css 不显示),板文件不动 —— 卡号块在数据里还在,别的机器读法(按 chip id 找行)照旧。
  function hideNoIdChips() { try { document.querySelectorAll('.chip.id').forEach(function (c) { if ((c.textContent || '').trim() === '无卡号') c.classList.add('noid'); }); } catch (e) {} }
  hideNoIdChips();
  document.querySelectorAll('.zone h2, .sec h2, .b-zone h2').forEach(function (h) {
    var z = h.parentNode, name = (h.textContent || '').replace(/[^\u4e00-\u9fff\w]/g, '');
    if (z && !z.id && name) z.id = 'zone-' + name;
  });
  // ⭐⭐ 0914 负责人(状态板线 ㊴):每一行一眼答两问 ——「我在什么状态」「我要干什么」;没做完的必须挂着,写清为什么没做完、何时完、卡在哪、他要做什么。
  //   他的担心:「规则越多,遵守率反而可能下降…能用脚本解决我完全不担心」⇒ 作者只写 .why / data-eta(卡住或要他动手再加 data-you / .act),
  //   其余全在这里算:排序、挂了几天、过期标红、已读不收没做完的、分项进度、标题截短、结论分行。
  //   ⚠ 与 board.py 的 _row_facts / _md_to_date 同一规则 —— 改一边必须改另一边(0911 守与写各算一遍把 CI 钉死在红的教训)。
  var OPEN_ST = { 'waiting-you': 1, doing: 1, blocked: 1, todo: 1, watch: 1 };
  var YOU_DEF = { 'waiting-you': 'decide', doing: 'wait', todo: 'wait', watch: 'wait' };
  var YOU_LABEL = { decide: '要你拍', 'do': '要你动手', nudge: '要你去催', wait: '不用你做', stuck: '卡住了' };   // ⚠ 0914 负责人:「什么叫『你等着』?我现在要干什么?」
  var YOU_CLS = { decide: 'ry-decide', 'do': 'ry-do', nudge: 'ry-nudge', wait: 'ry-wait', stuck: 'ry-stuck' };
  var GLYPH_TO_ST = { '✓': 'done', '●': 'doing', '○': 'todo', '◎': 'watch', '❗': 'waiting-you' };
  // 依据: 2647a505e 按天计算事项年龄；864e5 毫秒等于24小时的单位换算。
  var DAY_MS = 864e5;
  function today0() { var d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function mdDate(mm, dd, kind) {
    var t0 = today0(), m = parseInt(mm, 10) - 1, dy = parseInt(dd, 10), d = new Date(t0);
    d.setMonth(m, dy); if (d.getMonth() !== m) return null;
    // ⚠ 0928 对齐 board.py `_md_to_date`(它 0916 就改了,这边一直没跟):行里写的日期可能是将来的(到期日 / 计划日)——
    //   晚于今天不到半年 = 将来的日子,返回 null 让调用方去找下一个;晚半年以上才是跨年写的去年。
    //   原来「晚于今天一律算去年」⇒「(10-05 到期」会被当成挂了 358 天(0928 全机 64 行没做完的里 0 处,潜伏着)。
    if (kind === 'past') { if (d.getTime() > t0) { if (Math.round((d.getTime() - t0) / DAY_MS) > 183) d.setFullYear(d.getFullYear() - 1); else return null; } }
    else { var diff = Math.round((t0 - d.getTime()) / DAY_MS); if (diff > 183) d.setFullYear(d.getFullYear() + 1); else if (diff < -183) d.setFullYear(d.getFullYear() - 1); }
    return d.getTime();
  }
  // 行里第一个「(MM-DD」里**已经过去**的那个 —— 与 board.py `_row_facts` 取 td 同一规则(跳过将来的日子)
  function firstPastMD(text) {
    var re = /[（(](\d{2})-(\d{2})/g, m, t;
    while ((m = re.exec(text || ''))) { t = mdDate(m[1], m[2], 'past'); if (t !== null) return t; }
    return null;
  }
  // ⭐⭐ 1208 没在真入口试过 / 答应的钟点(board.py _tried_gate / _tried_row_apply 记在行上,客户项目甲-总控 12-08 两件事):
  //   data-untried ⇒ 行上和链着这一行的卡顶一枚「没在真入口试过」(补 --tried 后 board.py 摘掉 data-untried,牌子跟着没);
  //   首屏「最近的进展」那一行也挂同一枚(扫一眼最容易把「原因找到并改了」读成已修好 —— 负责人 12-08 吃过的亏)。
  //   data-eta-at(+ data-eta-at-new)⇒ 行上「答应 HH:MM」;钟点过了、球不在他身上:
  //     没改过 ⇒ 红「过了答应的时刻 HH:MM」;说过赶不上、新钟点还没到 ⇒ 橙「原定 HH:MM 已过,改到 HH:MM」;新钟点也过了 ⇒ 红「过了答应的时刻 新(原定 旧)」。
  //   首屏头部:过了答应时刻的单独说一句、不算进「等你」/「标红」的件数 —— 那是别的线没做到,机器已经去追,不要他动手。
  //   否过什么、为什么:
  //     ⛔ 牌子由 board.py 写死进卡的 HTML —— 补 --tried 时要回头改每张链着的卡,漏一张就留一块假牌子;读行上现成的属性现画,摘掉自然一致。
  //     ⛔ 改了钟点、新钟点没到也标红(第一版)—— 冷读读成又一次失约;原钟点照样留着,换橙色写「已过,改到」。
  //     ⛔ 过了答应时刻和「等你」合成一个「标红的共 N 件」(第一版)—— 冷读以为几件都要他做。
  function promiseOf(r) {
    var m = /^(\d{1,2}):(\d{2})$/.exec((r.getAttribute('data-eta-at') || '').trim());
    var em = /^(\d{1,2})-(\d{1,2})$/.exec((r.getAttribute('data-eta') || '').trim()), day = (m && em) ? mdDate(em[1], em[2], 'near') : null;
    if (day === null) return null;
    var origRaw = (r.getAttribute('data-eta-at-day') || '').trim();
    var om = /^(\d{1,2})-(\d{1,2})$/.exec(origRaw), origDay = om ? mdDate(om[1], om[2], 'near') : day;
    if (origDay === null) origDay = day;
    var neu = (r.getAttribute('data-eta-at-new') || '').trim();
    var nm = /^(\d{1,2}):(\d{2})$/.exec(neu), pad = function (h, mi) { return (h.length < 2 ? '0' + h : h) + ':' + mi; };
    var due = new Date(origDay).setHours(+m[1], +m[2], 0, 0);
    var newDue = null, hasNewDue = false;
    if (nm) {
      // 新承诺的日期以改口当时为准。旧行只有赶不上记录时，沿用那个时间戳。
      newDue = stampMs(r.getAttribute('data-eta-at-new-due'));
      hasNewDue = newDue !== null;
      if (newDue === null) {
        var amended = r.getAttribute('data-ontime') === 'miss' ? stampMs(r.getAttribute('data-ontime-at')) : null;
        var anchor = new Date(amended === null ? day : amended);
        newDue = anchor.setHours(+nm[1], +nm[2], 0, 0);
        if (amended !== null && newDue < amended) newDue = anchor.setDate(anchor.getDate() + 1);
      }
    }
    var origMd = fmtMD(origDay), newMd = newDue !== null ? fmtMD(newDue) : '';
    var crossDay = !!(nm && hasNewDue && newMd && origMd !== newMd);
    return { at: pad(m[1], m[2]), neu: nm ? pad(nm[1], nm[2]) : '', due: due, neuDue: newDue, origMd: origMd, newMd: newMd, crossDay: crossDay };
  }
  // 答应的钟点现在算哪一种:null(没答应 / 球在他身上 / 已收)· ok · moved(说过赶不上、新钟点没到)· late(过了,改过的按新钟点)
  function promiseState(r, f, now) {
    f = f || rowFacts(r); now = now || Date.now(); var p = promiseOf(r);
    if (!p || !f.open || BALL_HIS[f.you || '']) return null;
    if (p.neu && now < p.neuDue) {
      if (p.crossDay) return { kind: 'moved', p: p, label: '改到 ' + p.newMd + ' ' + p.neu };
      return { kind: 'moved', p: p, label: '原定 ' + p.at + (now >= p.due ? ' 已过' : '') + ',改到 ' + p.neu };
    }
    if (p.neu) {
      if (p.crossDay) return { kind: 'late', p: p, label: '过了答应的时刻 ' + p.newMd + ' ' + p.neu };
      return { kind: 'late', p: p, label: '过了答应的时刻 ' + p.neu + '(原定 ' + p.at + ')' };
    }
    if (now >= p.due) return { kind: 'late', p: p, label: '过了答应的时刻 ' + p.at };
    return { kind: 'ok', p: p, label: '答应 ' + p.at };
  }
  function promiseLate(r, f, now) {
    var ps = promiseState(r, f, now);
    return ps && ps.kind === 'late' ? { late: 1, promise: 1, label: ps.label } : null;
  }
  function paintTried() { try {
    var now = Date.now(), untried = {};
    document.querySelectorAll('.crow[data-ack]').forEach(function (r) {
      Array.prototype.forEach.call(r.querySelectorAll('.tried-mark, .promise-mark'), function (x) { x.remove(); });
      var b = r.querySelector('.txt > b'), at = b ? b.nextSibling : null, host = b ? b.parentNode : (r.querySelector('.txt') || r);
      var un = r.getAttribute('data-untried');
      if (un !== null) {
        untried[r.getAttribute('data-ack')] = un;
        var s = document.createElement('span'); s.classList.add('tried-mark'); s.textContent = '没在真入口试过';
        s.title = '改了,还没在真入口用过一遍' + (un ? '。为什么:' + un : ''); host.insertBefore(s, at);
      }
      var p = promiseOf(r), ps = p ? promiseState(r, null, now) : null;
      if (p) {
        var c = document.createElement('span'); c.classList.add('promise-mark');
        if (ps && ps.kind === 'late') c.classList.add('promise-late');
        if (ps && ps.kind === 'moved') c.classList.add('promise-moved');
        c.textContent = ps ? ps.label : (p.crossDay ? '改到 ' + p.newMd + ' ' + p.neu : '答应 ' + p.at + (p.neu ? ',改到 ' + p.neu : ''));
        var ow = r.getAttribute('data-ontime-why'), tips = [];
        if (p.crossDay) tips.push('原定 ' + p.origMd + ' ' + p.at);
        if (ow) tips.push('赶不上:' + ow);
        if (tips.length) c.title = tips.join(' · ');
        host.insertBefore(c, at);
      }
    });
    document.querySelectorAll('.card').forEach(function (cd) {
      var old = cd.querySelector('.tried-card-mark'); if (old) old.remove();
      if (cd.querySelector('.crow')) return;                                    // 台账卡本身(行上已经有牌子)
      var acks = [];
      Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) { acks.push(a.getAttribute('href').slice(5)); });
      (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (k) { if (k) acks.push(k); });
      var hit = acks.filter(function (k) { return Object.prototype.hasOwnProperty.call(untried, k); });
      if (!hit.length) return;
      var q = cd.querySelector('h2.q') || cd.querySelector('h2') || cd.querySelector('.body');
      if (!q || !q.parentNode) return;
      var s = document.createElement('span'); s.classList.add('tried-card-mark'); s.textContent = '没在真入口试过';
      s.title = '这张卡说的那一行改了,还没在真入口用过一遍' + (untried[hit[0]] ? '。为什么:' + untried[hit[0]] : '');
      if (q.matches && q.matches('.body')) q.insertBefore(s, q.firstChild); else q.parentNode.insertBefore(s, q);
    });
  } catch (e) {} }
  function fmtMD(ms) { var d = new Date(ms); return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function liState(li) {
    var s = li.getAttribute('data-st'); if (s) return s;
    var w = document.createTreeWalker(li, NodeFilter.SHOW_TEXT, null), tn;
    while ((tn = w.nextNode())) { var v = tn.nodeValue.replace(/^\s+/, ''); if (!v) continue; return GLYPH_TO_ST[v.charAt(0)] || null; }
    return null;
  }
  function rowFacts(r) {
    var st = r.getAttribute('data-status') || '', open = !!OPEN_ST[st];
    var ys = r.getAttribute('data-you-src'), yr = ys === null ? r.getAttribute('data-you') : (ys === '' ? null : ys);   // kit 渲染后会把默认类别写回 data-you(给 CSS 用),作者原值存在 data-you-src
    var you = (yr && YOU_LABEL[yr]) ? yr : null;
    if (!you && yr === null && open) you = YOU_DEF[st] || null;
    var er = (r.getAttribute('data-eta') || '').trim(), em = /^(\d{1,2})-(\d{1,2})$/.exec(er), eta = em ? mdDate(em[1], em[2], 'near') : null;
    if (r.getAttribute('data-eta-at-new') && typeof promiseOf === 'function') {
      var promise = promiseOf(r);
      if (promise && promise.neuDue !== null) eta = new Date(promise.neuDue).setHours(0, 0, 0, 0);
    }
    var why = r.querySelector('.txt .why'), act = r.querySelector('.txt .act:not(.act-gen)'), waitFor = (r.getAttribute('data-wait-for') || '').trim();
    var after = (r.getAttribute('data-after') || '').trim();   // 1008:排在哪一行后面(那一行的 data-ack),作者用 `board.py row --after` 写的
    var hasWhy = !!(why && (why.textContent || '').trim()), hasAct = !!(act && (act.textContent || '').trim());
    var td = firstPastMD(r.getAttribute('data-src-text') || r.textContent || '');
    var t0 = today0(), late = (open && eta !== null && eta < t0) ? Math.round((t0 - eta) / DAY_MS) : 0;
    var age = (open && td !== null) ? Math.round((t0 - td) / DAY_MS) : null;
    var subs = []; Array.prototype.forEach.call(r.querySelectorAll('.txt li'), function (li) { var s2 = liState(li); if (s2) subs.push(s2); });
    var missing = [];
    if (open) {
      if (!hasWhy) missing.push('没写为什么没做完');
      // 1008:排在别的行后面的(data-after),哪天开工由前面那件定 ⇒ 预计日可以先不写(与 board.py `_row_facts` 同一条)
      if (!er) { if (!after) missing.push('没写预计哪天'); } else if (eta === null) missing.push('预计要写成 MM-DD');
      if (!you) missing.push('没写你要做哪一类'); else if ((you === 'do' || you === 'nudge' || you === 'stuck') && !hasAct) missing.push('没写你要做什么');
      else if (st === 'blocked' && you === 'wait' && !waitFor) missing.push('没写在等什么');   // #4812
    }
    return { st: st, open: open, you: you, eta: eta, er: er, late: late, age: age, subs: subs, waitFor: waitFor, after: after,
      openSubs: st === 'done' ? subs.filter(function (x) { return x !== 'done'; }).length : 0, missing: missing, why: hasWhy ? why : null, act: hasAct ? act : null };
  }
  function renderYours() {
    var linePaused = typeof boardPaused === 'function' && !!boardPaused();
    document.querySelectorAll('.card').forEach(function (card, ci) {
    if ((zoneOf.get(card) || '').indexOf('你交代的') < 0) return;
    var checks = card.querySelector('.checks');
    if (!checks) return;
    // ⛔⛔ 0914 Harness 报(kit 回归):已读身份(rowKey)必须在**任何改 DOM 的动作之前**取 ——
    //   没 data-ack 的行按标题 / 行文字算身份;下面的「结论分行」会删掉「;」、
    //   「提上来」会追加标签 ⇒ 身份一变,伺服端的已读 / 首次看见记录全对不上,做完的行重新冒出来(0907「已读又蹦回来」同一个形状)。
    //   ⇒ 进卡第一件事给每一行钉 data-rkey,之后一律读它。
    var cid0 = card.getAttribute('data-ack') || ('card' + ci);
    Array.prototype.forEach.call(card.querySelectorAll('.crow[data-status]'), function (r) { if (!r.hasAttribute('data-rkey')) r.setAttribute('data-rkey', rowKey(cid0, r)); });
    // ⭐ 0914 负责人(总控板):roadmap 那行 ● 折在「昨天」底下,他没点开就以为没进展。
    //   ⇒ 「你交代的」里 data-status 不是 done 的行,不管作者写在哪一天的折叠块里,一律提到折叠区上面;折叠区只装 ✓(lint 同时报错)。
    //   只动作者自己的 <details>(kit 的 .rdrawer 不算;行内 details.more 是结论不是折叠区,里面没有 crow)。
    var firstFold = null;
    // ⚠ 折叠块可能包着整个 .checks(CI 板:card > details > .checks > .crow),所以从 card 找,提到**这个** checks(第一块、折叠外)里
    Array.prototype.forEach.call(card.querySelectorAll('details:not(.rdrawer) .crow[data-status]'), function (r) {
      var st = r.getAttribute('data-status'); if (!st) return;
      if (st === 'done' && !rowFacts(r).openSubs) return;   // 0914 ㊴:标了 ✓ 但分项里还有没做完的,也算没做完,一样提上来
      var det = r.closest('details'); if (!det || det.closest('.crow')) return;
      if (checks.closest('details')) return;             // 本轮跑的是折叠块里面那个 .checks,不是外面那块;由外面那块来接
      if (!firstFold) firstFold = Array.prototype.slice.call(checks.children).filter(function (x) { return x.tagName === 'DETAILS'; })[0] || null;
      checks.insertBefore(r, firstFold);
      var tag = document.createElement('span'); tag.classList.add('rhoist'); tag.textContent = '从折叠里提上来的';
      tag.title = '没做完的行不许折起来(按你 0914 定的);作者下次落板请直接写在折叠区外面'; (r.querySelector('.txt') || r).appendChild(tag);
    });
    var rows = Array.prototype.slice.call(checks.children).filter(function (x) { return x.classList.contains('crow'); });
    if (!rows.some(function (r) { return r.hasAttribute('data-status'); })) return;
    // ⭐ 0907 负责人:「排列的时候按状态排序一下,不要第一个是怎么处理、第二个是什么事情」
    //   顺序:❗等你 → ✓做完 → ●进行中 → ○还没开始 → ◎长期观察 → 没标的;同状态内保持作者顺序(稳定排序)。
    // ⭐ 0914(㊴ 第 1 条):没做完的永远在做完前面;先排要他动的(拍板 / 动手 → 去催 → 卡住),再排过期的、挂得久的 —— 新事挤不下旧事。
    //   做完的保持作者顺序。行一律放在作者折叠块(昨天 / 前天)上面。
    var RANKY = { decide: 0, 'do': 0, nudge: 1, stuck: 2, wait: 4 };
    rows.forEach(function (r) { if (!r.hasAttribute('data-src-text')) r.setAttribute('data-src-text', ((r.querySelector('.txt') || r).textContent || '').slice(0, 400)); });
    rows = rows.map(function (r, i) {
      var f = rowFacts(r), st = r.getAttribute('data-status');
      var k = !st ? 8 : st === 'done' ? 9 : st === 'watch' ? 5 : (f.you ? RANKY[f.you] : 3);
      if (k === 4 && f.late) k = 3;
      return { r: r, i: i, k: k, late: f.late, age: f.age === null ? -1 : f.age };
    }).sort(function (a, b) { return (a.k - b.k) || (b.late - a.late) || (b.age - a.age) || (a.i - b.i); })
      .map(function (x) { return x.r; });
    var foldAnchor = Array.prototype.slice.call(checks.children).filter(function (x) { return x.tagName === 'DETAILS' && !x.classList.contains('rdrawer'); })[0] || null;
    rows.forEach(function (r) { checks.insertBefore(r, foldAnchor); });
    var cid = card.getAttribute('data-ack') || ('card' + ci);
    // ⭐ 0907 负责人:「标识太多了,简化:做完 / 进行中 / 还没开始 / 长期观察」⇒ 四桶 + 「等你」(指向他的那一种)。
    //   符号由 kit 按 data-status 统一画,作者写的 .mk 字形一律被覆盖 —— 各线不用自己发明,他在哪块板上看到的都一样。
    //   blocked 归进行中(没做完就是没做完);todo / watch 是 0907 新增的两个值。
    var GLYPH = { done: '✓', doing: '●', blocked: '●', todo: '○', watch: '◎', 'waiting-you': '❗' };
    var n = { 'waiting-you': 0, doing: 0, todo: 0, watch: 0, done: 0, none: 0 }, fresh = 0, nores = 0, slip = 0;
    // ⛔ 0914(㊴ 第 3 条):没做完的点「已读」不再收进抽屉 —— 负责人:「任何没有做完的事项,都一定要给我挂在那里」。原地变淡(.r-seen),照样挂着。
    var dDone = mkDrawer(cid + ':done', 'rdrawer-done');
    // ⭐ 0907 19:2x 负责人(记忆助手板 47 行 ✓ 没点):「我根本没有办法扫完…我其实想找某一个事项,要翻到我想找的那一个很费劲。」
    //   「等他点了已读再留档」在 47 这个量级上撞了「他扫得完」。⇒ 两手:
    //   ① 做完、他没点、**且不是最近一天才做完的**(首次见到 > 24h,或行里写的日期早于今天)⇒ 收进「更早」抽屉。
    //      ⚠ 那不是留档:抽屉标题写着件数,里面每行照样能点「已读」;今天做完的照旧露在外面。
    //   ② 汇总条一个搜索框:卡号 / 关键词,连抽屉里的一起搜,命中的抽屉自动打开 —— 他要的是「找某一件」,不是「扫全部」。
    // 依据: d6a37493c 将做完未读且非最近一天的行收入更早抽屉，以24小时判定。
    var dOld = mkDrawer(cid + ':old', 'rdrawer-old'), old = 0, OLD_MS = 24 * 3600 * 1000;
    var find = document.createElement('input'); find.type = 'search'; find.classList.add('rfind');
    find.placeholder = '找某一件:卡号 / 关键词'; find.setAttribute('aria-label', '在你交代的里找');
    find.addEventListener('input', function () {      // 一块板上有几张卡就有几个框,联动成一个:他在哪个里打字都是搜全板
      Array.prototype.forEach.call(document.querySelectorAll('.rfind'), function (o) {
        if (o !== find && o.value !== find.value) { o.value = find.value; o.dispatchEvent(new Event('input')); }
      });
      applyFilter();
    });
    find.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { find.value = ''; applyFilter(); } });
    function textDate(row) {                            // 行里第一个**过去的**「（MM-DD」当它的日期;解析不到返回 null
      // ⛔ 0916(Handoff 报):原来「晚于今天一律算去年」—— 行里常写到期日(「(09-17 到期」)⇒ 首次见到时把 first 回填成去年,
      //   做完当天就被收进「更早」、被 prune 当成 364 天前搬走。⇒ 晚不到半年的是将来的日子,跳过去找下一个。与 board.py _md_to_date 同一规则。
      var re = /[（(](\d{2})-(\d{2})/g, m, now = Date.now(), t = row.textContent || '';
      while ((m = re.exec(t))) {
        var d = new Date(); d.setMonth(parseInt(m[1], 10) - 1, parseInt(m[2], 10)); d.setHours(0, 0, 0, 0);
        if (d.getTime() <= now) return d.getTime();
        if (d.getTime() - now > 183 * 86400000) { d.setFullYear(d.getFullYear() - 1); return d.getTime(); }
      }
      return null;
    }
    var strip = document.createElement('div'); strip.classList.add('rstrip');
    var filterSt = null;                               // 0907 负责人:「我点了等我的,它就只筛选等我的」
    function applyFilter() {
      rows.forEach(function (r) {
        var st = r.getAttribute('data-status'); if (st === 'blocked') st = 'doing';
        var inDrawer = !!r.closest('.rdrawer');       // ⚠ 抽屉里的行永远不藏 —— 0907 负责人:「点了新进展筛选再点已读,折叠栏根本点不开」
        var fx = rowFacts(r);
        var hit = inDrawer || !filterSt || (filterSt === 'new' ? !!r.querySelector('.rnew')
          : filterSt === 'slip' ? r.hasAttribute('data-slip') : filterSt === 'miss' ? !!r.querySelector('.rmiss, .rn-miss')
          : filterSt.indexOf('y:') === 0 ? (fx.open && fx.you === filterSt.slice(2))
          : filterSt === 'late' ? fx.late > 0 : filterSt === 'aged' ? (fx.st !== 'watch' && fx.you !== 'wait' && fx.age !== null && fx.age >= 3)
          : filterSt === 'opensub' ? fx.openSubs > 0 : st === filterSt);
        var q = (find.value || '').trim().toLowerCase();
        if (q) {                                       // 搜索:抽屉里的也搜,命中就把那个抽屉打开
          var ok = (r.textContent || '').toLowerCase().indexOf(q) >= 0;
          hit = ok; if (ok && inDrawer) r.closest('.rdrawer').open = true;
        }
        r.classList.toggle('r-hide', !hit);
      });
      // 搜索也要搜到作者自己折起来的行(「顺手做的」那种 <details>):不受状态筛选管,只受搜索管;命中就把那层 details 打开
      var q2 = (find.value || '').trim().toLowerCase();
      Array.prototype.forEach.call(card.querySelectorAll('details:not(.rdrawer) .crow'), function (r) {
        if (rows.indexOf(r) >= 0) return;
        var ok = !q2 || (r.textContent || '').toLowerCase().indexOf(q2) >= 0;
        r.classList.toggle('r-hide', !ok);
        if (q2 && ok) { var d = r.closest('details'); while (d) { d.open = true; d = d.parentNode && d.parentNode.closest ? d.parentNode.closest('details') : null; } }
      });
      Array.prototype.forEach.call(strip.children, function (c) { c.classList.toggle('rc-on', !!filterSt && c.getAttribute('data-st') === filterSt); });
    }
    function chip(cls, label, v, st) {
      var c = document.createElement('span'); c.classList.add('rchip'); c.classList.add(cls);
      if (!v) c.classList.add('rc-zero');
      var num = document.createElement('b'); num.textContent = String(v); c.appendChild(num);
      c.appendChild(document.createTextNode(label)); strip.appendChild(c);
      if (st) {
        c.setAttribute('data-st', st); c.title = '只看这一类(再点一次取消)';
        c.addEventListener('click', function () {
          if (st === 'old') { filterSt = null; applyFilter(); dOld.open = true; scrollPin(dOld, 'nearest'); return; }   // 1114:跳转一律走 scrollPin(抽屉刚展开、上面变高也对得上)
          if (st === 'done' || st === 'nores') {     // 0921:做完的都收起来了 ⇒ 点它 = 展开收起的那两个抽屉,不做筛选(筛了也是空的);1208 待补结论的也是做完的行
            filterSt = null; applyFilter();
            [dOld, dDone].forEach(function (d) { if (!d.classList.contains('rdrawer-empty')) d.open = true; });
            scrollPin(dOld, 'nearest'); return;
          }
          if (st === 'seen') {                       // 0907 负责人:「点了已读以后想再回去看一眼,看不了」⇒ 点它 = 打开抽屉
            filterSt = null; applyFilter();
            if (!dDone.classList.contains('rdrawer-empty')) { dDone.open = true; scrollPin(dDone, 'nearest'); }
            return;
          }
          filterSt = (filterSt === st) ? null : st; applyFilter();
        });
      }
    }
    function paintStrip() {
      strip.textContent = '';
      var dc = dDone.querySelectorAll('.crow').length;
      // ⭐ 0914(㊴ 第 5 条):最前面直接答他第二问 —— 要你拍 / 动手 / 去催 / 卡住 / 过期 / 挂久 / 缺说明,各几件;0 的不占位(要你拍除外)。
      var yc = { decide: 0, 'do': 0, nudge: 0, stuck: 0 }, lateN = 0, agedN = 0, missN = 0, osN = 0;
      rows.forEach(function (r) { var f = rowFacts(r); if (f.openSubs) osN++; if (!f.open) return; if (yc[f.you] !== undefined) yc[f.you]++; if (f.late) lateN++; if (f.st !== 'watch' && f.you !== 'wait' && f.age !== null && f.age >= 3) agedN++; if (f.missing.length) missN++; });
      chip('rc-you', '要你拍', yc.decide, 'y:decide');
      if (yc['do']) chip('rc-you', '要你动手', yc['do'], 'y:do');
      if (yc.nudge) chip('rc-warn', '要你去催', yc.nudge, 'y:nudge');
      if (yc.stuck) chip('rc-warn', '卡住了', yc.stuck, 'y:stuck');
      if (lateN) chip('rc-you', '过了预计', lateN, 'late');
      if (agedN) chip('rc-warn', '要你动的挂了 3 天以上', agedN, 'aged');
      if (missN) chip('rc-miss', '没做完但没写清', missN, 'miss');
      if (osN) chip('rc-miss', '标了做完却还有没做完的', osN, 'opensub');
      if (n.done) chip('rc-done', '✓ 做完(已收起)', n.done, 'done');
      if (n.doing) chip('rc-do', '● 进行中', n.doing, 'doing');
      if (n.todo) chip('rc-todo', '○ 还没开始', n.todo, 'todo');
      if (n.watch) chip('rc-watch', '◎ 长期观察', n.watch, 'watch');
      if (n.none) chip('rc-none', '未标状态', n.none);
      var oc = dOld.querySelectorAll('.crow').length;
      // ⛔ 0921(#4820):原来这里还有「最近做完 13」「已读·做完 1」两格 —— 它们已经包含在上面的「✓ 做完 14」里,重复计数。
      //   去掉;点「✓ 做完」直接把收起的展开(见 chip 的 'done' 分支)。
      if (fresh) chip('rc-new', '有新进展', fresh, 'new');
      if (slip) chip('rc-slip', '做错过·已补', slip, 'slip');     // 0907 负责人拍(Harness 板 case):不加分组不加符号,一个小标 + 一格
      if (nores) chip('rc-quiet', '件待这条线补结论 · 不用你', nores, 'nores');   // 1208 冷读:不用红、写明谁补(见下面行上的灰标)      // 0907 负责人拍:✓ 行没写「我做了什么」= 不合格的汇报,板上自己亮出来   // 0907 负责人:「有新进展也应该有个单独的 tab」—— 做完又有进展的两边都出现
      dDone.classList.toggle('rdrawer-empty', !dc);
      dDone.firstChild.textContent = '已读、做完的 ' + dc + ' 件 —— 已收起';   // 0916:「留档」专指 prune 搬进留档页(负责人原话),这里别再用这个词
      dOld.classList.toggle('rdrawer-empty', !oc);
      dOld.firstChild.textContent = '做完的 ' + oc + ' 件 —— 已收起(超过 7 天的会自动搬进留档页);要找哪件用上面的搜索';
      if (oc) {                                        // 0907 记忆助手提、负责人「批量集中处理掉」:一键把这一抽屉全标已读,免得一条条点
        var all = document.createElement('span'); all.classList.add('rackall'); all.textContent = '这 ' + oc + ' 件全部标已读';
        all.title = '等于逐条点「已读」:收进「已读、做完的」抽屉;要弹回单条点 ↺';
        all.addEventListener('click', function (ev) {
          ev.preventDefault(); ev.stopPropagation();
          Array.prototype.slice.call(dOld.querySelectorAll('.crow')).forEach(function (r) {
            var k = r.getAttribute('data-rkey'); if (!k) return;
            racked[k] = { s: 'done', t: Date.now(), first: (racked[k] || {}).first }; mark('set', k, racked[k]);
            var nb = r.querySelector('.rnew'); if (nb) nb.remove();
            var b = r.querySelector('.rack'); if (b) { b.textContent = '↺'; b.title = '弹回来'; }
            dDone.appendChild(r);
          });
          pushRack(); paintStrip(); dDone.open = true;
        });
        dOld.firstChild.appendChild(all);
      }
      strip.appendChild(find);
      applyFilter();
    }
    rows.forEach(function (row) {
      var st = row.getAttribute('data-status');
      if (!st) { n.none++; return; }
      if (st === 'blocked') st = 'doing';
      if (!(st in n) || st === 'none') st = 'doing';   // 未知值当「进行中」桶(契约:只有 waiting-you 指向他)
      n[st]++;
      var mk = row.querySelector('.mk');                // 统一字形:覆盖作者写的
      if (mk) { mk.textContent = GLYPH[st] || '●'; mk.classList.add(MKCLS[st] || 'mk-doing'); }
      var txtEl = row.querySelector('.txt') || row;
      var f = rowFacts(row);
      if (row.getAttribute('data-ack') && !row.id) row.id = 'row-' + row.getAttribute('data-ack');   // 提醒卡(STALE)的行跳到这里
      if (!row.hasAttribute('data-you-src')) row.setAttribute('data-you-src', row.getAttribute('data-you') === null ? '' : row.getAttribute('data-you'));
      if (f.you) row.setAttribute('data-you', f.you);                   // CSS 按它换「进度 / 卡在」标签
      var tb1 = txtEl.firstElementChild && txtEl.firstElementChild.tagName === 'B' ? txtEl.firstElementChild : null;
      // #4794 第 5 条:标题和结论之间残留的「——」去掉(kit 已经在结论前画了 →)
      Array.prototype.forEach.call(txtEl.childNodes, function (nd) {
        if (nd.nodeType === 3 && nd.nextSibling && nd.nextSibling.classList && nd.nextSibling.classList.contains('res')) nd.nodeValue = nd.nodeValue.replace(/\s*[—–]+\s*$/, ' ');
      });
      // 12-10 bad-1210b1:负责人拍板行标题全文直接显示，不再按首句折叠。
      // 原需求:露在外面的结论也分行 —— 结论里有「;」或 ①② 且较长 ⇒ 每段一行(只改显示,只在标签深度 0 处切)
      var resEl = txtEl.querySelector('.res');
      if (resEl && !resEl.querySelector('.rline')) {
        var rp = (resEl.textContent || '').trim(), circ = (rp.match(/[①-⑳]/g) || []).length;
        if (rp.length > 60 && (rp.indexOf('；') >= 0 || rp.indexOf(';') >= 0 || circ >= 2)) {
          var html0 = resEl.innerHTML, out = [], cur = '', depth0 = 0, qd = 0, okSplit = true, mt, reTok = /(<[^>]+>)|([^<]+)/g;
          while ((mt = reTok.exec(html0))) {
            if (mt[1]) { var tg = mt[1]; if (/^<\//.test(tg)) depth0--; else if (!/\/>$/.test(tg) && !/^<(br|img|hr|wbr)\b/i.test(tg)) depth0++; if (depth0 < 0) okSplit = false; cur += tg; continue; }
            var tx = mt[2];
            if (depth0 !== 0) { cur += tx; continue; }
            for (var ci2 = 0; ci2 < tx.length; ci2++) {
              var ch = tx.charAt(ci2);
              // ⚠ 0914 Harness:引号 / 括号里的「;」不切 —— 负责人原话「让我手动管理;我有时候…」被切成了两行
              if ('「『（(“'.indexOf(ch) >= 0) qd++; else if ('」』）)”'.indexOf(ch) >= 0 && qd > 0) qd--;
              if (qd === 0 && (ch === '；' || ch === ';')) { if (cur.trim()) out.push(cur); cur = ''; continue; }
              if (qd === 0 && /[①-⑳]/.test(ch) && cur.replace(/<[^>]+>/g, '').trim()) { out.push(cur); cur = ''; }
              cur += ch;
            }
          }
          if (cur.trim()) out.push(cur);
          if (okSplit && depth0 === 0 && out.length >= 2) resEl.innerHTML = out.map(function (x) { return '<span class="rline">' + x.trim() + '</span>'; }).join('');
        }
      }
      // ㊴ 原需求:没做完的行,标题下固定一行「你要做哪一类 · 预计 / 过了预计 · 挂了几天」,再一行卡在哪,再一行你要做什么
      var live = row.getAttribute('data-live');
      if (live) {
        var proof = document.createElement('small'); proof.classList.add('live-proof');
        proof.textContent = '线上读回 · ' + live; txtEl.appendChild(proof);
      }
      if (f.open && !row.querySelector('.rnow')) {
        var rnow = document.createElement('span'); rnow.classList.add('rnow');
        var nchip = function (cls, text) { var c = document.createElement('span'); c.classList.add('rn'); c.classList.add(cls); c.textContent = text; rnow.appendChild(c); };
        // ⭐ 0914 #4812(负责人:「『你:等着』…是等我?还是等定版?还是等什么?」)⇒ 不用他做的行,标里直接带宾语:在等什么 / 我在做 / 还没开始
        if (f.you === 'wait' && linePaused) nchip(YOU_CLS.wait, '这条线已停,不用你管');
        else if (f.you) nchip(YOU_CLS[f.you], YOU_LABEL[f.you] + (f.you === 'wait' ? (f.waitFor ? ' · 在等 ' + f.waitFor : f.st === 'doing' ? ' · 我在做' : f.st === 'todo' ? ' · 还没开始' : f.st === 'watch' ? ' · 长期看' : '') : ''));
        // ⭐⭐ 0922 负责人拍可视化①(「用两根条代替一串小字」):有预计日期的行画一根时间条 —— 从开始到预计,今天走到哪、过没过期,
        //   一眼看出;「预计 09-24 · 挂了 6 天 · 过了预计 N 天」这三片灰字全由这根条替掉(悬停看原数)。没写预计的行照旧出字,不画条(画不准就不画)。
        //   数全是现成的:开始 = 行里的「(09-16」,预计 = data-eta,今天 —— 作者不多写一个字。
        var tbar = null;
        if (f.eta !== null && f.st !== 'watch') {
          var t0b = today0();
          var sd = firstPastMD(row.getAttribute('data-src-text') || row.textContent || '');
          if (sd === null || sd >= f.eta) sd = Math.min(f.eta, t0b) - 7 * DAY_MS;
          var ed = Math.max(f.eta, t0b), span = Math.max(DAY_MS, ed - sd), left = Math.round((f.eta - t0b) / DAY_MS);
          tbar = document.createElement('span'); tbar.classList.add('rtime');
          var trk = document.createElement('span'); trk.classList.add('rt-track');
          var fl = document.createElement('span'); fl.classList.add('rt-fill'); if (left < 0) fl.classList.add('late'); else if (left === 0) fl.classList.add('due');
          fl.style.width = Math.min(100, Math.max(4, (t0b - sd) / span * 100)) + '%';
          var ek = document.createElement('span'); ek.classList.add('rt-eta'); ek.style.left = Math.min(100, (f.eta - sd) / span * 100) + '%';
          trk.appendChild(fl); trk.appendChild(ek); tbar.appendChild(trk);
          var tl = document.createElement('span'); tl.classList.add('rt-l'); if (left < 0) tl.classList.add('late'); else if (left === 0) tl.classList.add('due');
          tl.textContent = f.st === 'watch' || isObserving(row, f) ? observationUntil(f)
            : left < 0 ? '过期 ' + (-left) + ' 天' : left === 0 ? todayDelivery(row, f) : '还剩 ' + left + ' 天';
          tbar.appendChild(tl);
          tbar.title = '开始 ' + fmtMD(sd) + ' · 预计 ' + fmtMD(f.eta) + (f.age !== null ? ' · 挂了 ' + f.age + ' 天' : '');
          rnow.appendChild(tbar);
        } else {
        if (f.st === 'watch' || isObserving(row, f)) nchip('rn-eta', observationUntil(f));
        else if (f.late) nchip('rn-late', '过了预计 ' + f.late + ' 天');
        else if (f.eta !== null) nchip('rn-eta', f.eta === today0() ? todayDelivery(row, f) : '预计 ' + fmtMD(f.eta));
        // 挂了几天:◎ 长期观察不标;排在别的事后面(写了在等什么)且没过预计的不标 —— 那是排队,不是被忘了(#4812);不用他做的一律灰,要他动的 ≥3 天才橙
        if (f.st !== 'watch' && f.age !== null && f.age >= 1 && !((f.waitFor || f.after) && !f.late)) nchip((f.you !== 'wait' && f.age >= 3) ? 'rn-aged' : 'rn-age', '挂了 ' + f.age + ' 天');
        }
        f.missing.forEach(function (m) { nchip('rn-miss', m); });
        var after = tb1; while (after && after.nextElementSibling && (after.nextElementSibling.classList.contains('rslip') || after.nextElementSibling.classList.contains('rprog'))) after = after.nextElementSibling;
        // 标题后面那个「（09-08）」日期并进状态行打头,不单独占一行
        var dn = after ? after.nextSibling : null;
        if (dn && dn.nodeType === 3 && /^\s*[（(]\d{2}-\d{2}[^）)]{0,12}[）)]\s*$/.test(dn.nodeValue)) {
          if (!tbar) { var ds = document.createElement('span'); ds.classList.add('rn'); ds.classList.add('rn-date'); ds.textContent = dn.nodeValue.trim(); rnow.insertBefore(ds, rnow.firstChild); }
          dn.parentNode.removeChild(dn);   // 画了时间条 ⇒ 开始日期在条的悬停里,不再单独出字
        }
        if (after) after.insertAdjacentElement('afterend', rnow); else txtEl.insertBefore(rnow, txtEl.firstChild);
        var postponed = postponeLabel(row);
        if (postponed) nchip('rn-eta', postponed);
        var tail = rnow;
        if (f.why) { tail.insertAdjacentElement('afterend', f.why); tail = f.why; }
        if (f.act) { tail.insertAdjacentElement('afterend', f.act); tail = f.act; }
        else if (f.you === 'decide' || f.you === 'do') {
          var ag = document.createElement('span'); ag.classList.add('act'); ag.classList.add('act-gen'); ag.textContent = f.you === 'decide' ? '去「要你的」拍板 ' : '去「要你的」看怎么做 ';
          tail.insertAdjacentElement('afterend', ag);
        }
      }
      if (f.openSubs && !row.querySelector('.ropen')) {
        var ro = document.createElement('span'); ro.classList.add('rmiss'); ro.classList.add('ropen'); ro.textContent = '标了做完,还有 ' + f.openSubs + ' 项没做完';
        ro.title = '这行不算做完:要么改成没做完(写为什么没做完、预计哪天),要么把剩下的单独挂一行';
        if (tb1) tb1.insertAdjacentElement('afterend', ro); else txtEl.appendChild(ro);
      }
      // 0907 负责人(Harness 板):「只有一句我说的话,没有任何具体你是怎么落地的…这是完全不合格的汇报」
      //   ⇒ ✓ 行必须有 <span class="res">我做了什么 / 结果在哪</span>;没有就当场亮红标(lint 同时报错)。
      // ⭐ 1208 冷读(没看过改动的人只看截图):红色「没写结论」不说该谁补、要不要他管 ⇒ 写明是这条线缺结论、不用他管,灰虚线不用红;
      //   这行的 .why 改标「结果：」(见 kit.css .r-nores),不再是「卡在：」。lint 照旧对这条线报错(board.py _NORES_TAG 同一句)。
      //   否过什么、为什么:⛔ 照旧红色 —— 红在板上只给「等你」(1207 定),这件不要他动手;⛔ 直接不标 —— 缺结论是真缺,板上要看得出是谁欠的。
      if (st === 'done' && !row.querySelector('.res')) {
        var miss = document.createElement('span'); miss.classList.add('rlinemiss'); miss.textContent = noresTag();
        miss.title = '这件做完了,但这条线没写做了什么 / 结果在哪;由这条线补(检查会催它),不用你动手';
        row.classList.add('r-nores');
        txtEl.appendChild(miss); nores++;
      }
      // ⭐ 0914 负责人(记忆助手板):「进行中的事项…一大团堆在一起的文字…是不是也该做点可视化」
      //   ⇒ details.more 里写 <ul class="sub"><li data-st="done|doing|blocked|todo|watch">一句</li></ul>,kit 画 ✓●○◎ 并在行首 .mk 旁加「n/N」进度小片;
      //   .res 只装最新一句结论(lint 对 >200 字且没折叠的 .res 警告)。
      // ⚠ 0914 cc控制 #4794 第 2 条:没 data-st(也不以 ✓●○◎❗ 开头)的 li 只是普通圆点 —— 事实清单不许被画成「已做 0/3」。
      var subs = Array.prototype.filter.call(row.querySelectorAll('.txt li'), function (li) { return !!liState(li); });
      if (subs.length) {
        var doneN = 0;
        subs.forEach(function (li) {
          var s2 = liState(li);
          if (!li.getAttribute('data-st')) {                // 手写「● 还超的两条」:把开头那个符号换成 kit 画的
            var w2 = document.createTreeWalker(li, NodeFilter.SHOW_TEXT, null), t2;
            while ((t2 = w2.nextNode())) { if (t2.nodeValue.replace(/^\s+/, '')) { t2.nodeValue = t2.nodeValue.replace(/^\s*[✓●○◎❗]\s*/, ''); break; } }
            li.setAttribute('data-st', s2);
          }
          if (s2 === 'blocked') s2 = 'doing'; if (s2 === 'done') doneN++;
          if (!li.querySelector('.smk')) { var g = document.createElement('span'); g.classList.add('smk'); g.classList.add(MKCLS[s2] || 'mk-doing'); g.textContent = GLYPH[s2] || '○'; li.insertBefore(g, li.firstChild); }
        });
        // ⛔ 0914 iOS #4789:第一版把 .rprog 插成 .mk 的兄弟 ⇒ 成了 grid 第二列、吃掉 1fr,整行标题被挤到右半边(负责人:「中间还有 bug…排版是不是有很大的问题」)。
        //   ⇒ 放进 .txt 的标题 <b> 后面(和 .rslip 同一个位置),不碰 .crow 的三列 grid。
        // ⭐ 0922 可视化①:「已做 1/4」换成一根分段条(绿 = 做完、蓝 = 在做、灰 = 没开始),后面留个小数字
        if (subs.length >= 2 && !row.querySelector('.rprog')) { var pg = document.createElement('span'); pg.classList.add('rprog');
          var sg = document.createElement('span'); sg.classList.add('rp-seg');
          subs.forEach(function (li) { var ss = li.getAttribute('data-st'), i2 = document.createElement('i'); if (ss === 'done') i2.classList.add('ok'); else if (ss === 'doing' || ss === 'blocked') i2.classList.add('go'); sg.appendChild(i2); });
          pg.appendChild(sg); var pn = document.createElement('span'); pn.classList.add('rp-n'); pn.textContent = doneN + '/' + subs.length; pg.appendChild(pn); pg.title = '分项进度:做完 ' + doneN + ' / 共 ' + subs.length + '(点展开看每一项)';
          var tb0 = txtEl.querySelector('b'); if (tb0) tb0.insertAdjacentElement('afterend', pg); else txtEl.insertBefore(pg, txtEl.firstChild); }
      }
      var rnowEl = row.querySelector('.rnow'), rprogEl = row.querySelector('.rprog');
      if (rnowEl && rprogEl && rprogEl.parentNode !== rnowEl) rnowEl.appendChild(rprogEl);   // 没做完的行:分项进度放进状态行
      if (row.hasAttribute('data-slip')) {                 // 「做错过、已补上」:还是 ✓,多一个小标;结论里写错在哪、怎么补
        var sl = document.createElement('span'); sl.classList.add('rslip'); sl.textContent = '做错过 · 已补';
        var tb = txtEl.querySelector('b'); if (tb) tb.insertAdjacentElement('afterend', sl); else txtEl.appendChild(sl);
        slip++;
      }
      // ⭐ 1208 欠账(方案 sink-rootfix-1207 第一步):他打回 / 补充 / 追问过、这条线还欠新稿的行,board.py 在行上写 data-owe(约定交的时刻)和 data-owe-kind。
      //   灰色小标「你打回了 · 在改,MM-DD HH:MM 前交」;过了约定时间换琥珀色「…已过约定时间」。账以 board.py 的流水为准,这里只照行上的显示画。
      //   否过什么、为什么:⛔ 标红 / 进「要你的」—— 改稿中是线欠他、不是等他;方案页定只有逾期才首屏标出,那是第二、三步的事;
      //     ⛔ 页面自己判欠没欠 —— 两处判就会两处不一样,流水才是正本。
      if (row.hasAttribute('data-owe') && !row.querySelector('.rowe')) {
        var owAt = row.getAttribute('data-owe') || '', owK = row.getAttribute('data-owe-kind') || '打回';
        var owM = /^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d)/.exec(owAt), owT = Date.parse(owAt);
        var owWhen = owM ? owM[1] + '-' + owM[2] + ' ' + owM[3] : '';
        // 1208 盲读 ⑤:行上已有预计日(data-eta,行尾「还剩 N 天 / 超了」按它算)⇒ 小标不另写时刻、逾期也按它算,一行只有一个时间;没有预计日才用欠账约定的时刻。
        var owEta = /^(\d\d)-(\d\d)$/.exec(row.getAttribute('data-eta') || ''), owEnd = NaN;
        if (owEta) { var owN = new Date(), owD = new Date(owN.getFullYear(), +owEta[1] - 1, +owEta[2], 23, 59, 59);
          if (owD - owN > 180 * 864e5) owD.setFullYear(owD.getFullYear() - 1); else if (owN - owD > 180 * 864e5) owD.setFullYear(owD.getFullYear() + 1);
          owEnd = owD.getTime(); owWhen = ''; }
        var ow = document.createElement('span'); ow.classList.add('rowe');
        // 盲读 ④:新稿已交时,只有行上标着要他拍 / 要他动手(data-you=decide|do)才写「等你看」,免得和「不用你做」打架
        var owSent = row.hasAttribute('data-owe-sent'), owDue = owEta ? owEnd : owT, owLate = !owSent && !isNaN(owDue) && Date.now() > owDue;
        if (owLate) ow.classList.add('rowe-late');
        ow.textContent = '你' + owK + '了 · ' + (owSent ? '新稿已交' + (/^(decide|do)$/.test(row.getAttribute('data-you') || '') ? ',等你看' : '') : owLate ? '已过约定时间' + (owWhen ? '(' + owWhen + ')' : '') : '在改' + (owWhen ? ',' + owWhen + ' 前交' : ''));
        ow.title = '这条线欠你一版新稿:你对新稿点通过、或明说不要了,这件事才算了结';
        var tbo = txtEl.querySelector('b'); if (tbo) tbo.insertAdjacentElement('afterend', ow); else txtEl.appendChild(ow);
      }
      // ⭐ 1208 验收按「谁提的谁验」(负责人卡 ask-bd176fa0):线之间的内部事 / 机器派生的,验收不进「要你的」,交给提的那条线或负责线自己带证据收。
      //   board.py 在行上写 data-accept-by(哪条线)、data-accept-wait(=1 还等那条线核)、data-accept-note(那条线核了什么)。
      //   这里画一个小标「等 X 线验收 · 不用你 / 已由 X 线验收」+「我不认,打回」:他点打回写一句 ⇒ 记成回答 acc-<行号>(不通过),
      //   board.py 叫醒循环把这一行重新打开、以后的验收归他。
      //   否过什么、为什么:⛔ 只画小标不给打回 —— 他要随时能推翻;⛔ 打回不写原因也照收 —— 跟验收卡的「不通过」一样,写不写由他。
      if (row.hasAttribute('data-accept-by') && row.getAttribute('data-status') === 'done' && row.getAttribute('data-accept-his') !== '1' && !row.querySelector('.racc')) {
        var acBy = row.getAttribute('data-accept-by') || '', acWait = row.getAttribute('data-accept-wait') === '1';
        var ac = document.createElement('span'); ac.classList.add('racc');
        // 12-08 冷读:「交给 X 线验收」配绿勾读不出验完没有、光写「打回」不知道是谁的按钮 ⇒ 没验完写「等 X 线验收 · 不用你」、行首换成空心圈;
        //   按钮写成他的口吻「我不认,打回」,悬停说清点了会怎样。否过:保留绿勾只改字 —— 绿勾在全板都表示「做完了、不用管」,和「还在等线验」打架。
        ac.textContent = acWait ? '等 ' + acBy + ' 线验收 · 不用你' : '已由 ' + acBy + ' 线验收';
        var acNote = row.getAttribute('data-accept-note') || '';
        ac.title = (acWait ? '这件事是 ' + acBy + ' 线提的、结果不落在你眼前,由它来验,还没验完;' : (acNote ? acBy + ' 线核了:' + acNote + ';' : '')) + '你觉得不对可以点「我不认,打回」';
        if (acWait) { var acMk = row.querySelector('.mk'); if (acMk) { acMk.textContent = '○'; acMk.classList.remove('mk-done'); acMk.classList.add('mk-todo'); acMk.title = '还没验完'; } }
        else if (acBy) {
          // 12-16 #bf19: 旧板在 accept-line 后 span.res 可能仍残留「等 X 线验收」;展示层直接按已验属性归一,不必重验收改板。
          var acRes = row.querySelector('.res');
          if (acRes) {
            var acOld = String(acRes.textContent || '').replace(/\s+/g, ' ').trim();
            if (acOld.indexOf('等 ' + acBy + ' 线验收') === 0) {
              var acAt = (row.getAttribute('data-accept-at') || '').trim();
              var acNoteS = String(acNote || '').replace(/\s+/g, ' ').trim();
              var acGotM = /[;；]\s*做到\s*[:：]\s*(.+)$/.exec(acOld);
              var acGot = acGotM ? acGotM[1].trim() : '';
              var acTxt = '已由 ' + acBy + ' 线验收' + (acAt ? '(' + acAt + ')' : '') + (acNoteS ? ':' + acNoteS : '');
              if (acGot) acTxt += ';做到:' + acGot;
              acRes.textContent = acTxt;
            }
          }
        }
        var acBtn = document.createElement('button'); acBtn.type = 'button'; acBtn.classList.add('racc-back'); acBtn.textContent = '我不认,打回';
        acBtn.title = '点了这件重新打开,以后验收归你';
        var acBox = document.createElement('span'); acBox.classList.add('racc-box'); acBox.hidden = true;
        var acIn = document.createElement('input'); acIn.type = 'text'; acIn.placeholder = '哪里不对(可不写)';
        var acGo = document.createElement('button'); acGo.type = 'button'; acGo.textContent = '确认打回';
        acBox.appendChild(acIn); acBox.appendChild(acGo);
        (function (rowEl, btn, box, inp, go, chip) {
          btn.addEventListener('click', function (ev) { ev.preventDefault(); ev.stopPropagation(); box.hidden = !box.hidden; if (!box.hidden) { try { inp.focus(); } catch (e) {} } });
          box.addEventListener('click', function (ev) { ev.stopPropagation(); });
          go.addEventListener('click', function (ev) {
            ev.preventDefault(); ev.stopPropagation();
            var ack = rowEl.getAttribute('data-ack') || '', tb = rowEl.querySelector('.txt b'), ts = new Date().toISOString();
            if (!ack) return;
            go.disabled = true;
            ansPost({ id: 'acc-' + ack, q: tb ? tb.textContent : ack, choice: '不通过', note: inp.value || '', ts: ts, sub: ts }).then(function (map) {
              if (map && map['acc-' + ack]) { box.hidden = true; btn.hidden = true; chip.textContent = '你打回了 · 这一行会重新打开,以后验收归你'; chip.classList.add('racc-back-done'); }
              else { go.disabled = false; chip.title = '没存上(伺服没开?),再点一次'; }
            });
          });
        })(row, acBtn, acBox, acIn, acGo, ac);
        var tba = txtEl.querySelector('b');
        if (tba) { tba.insertAdjacentElement('afterend', ac); ac.insertAdjacentElement('afterend', acBtn); acBtn.insertAdjacentElement('afterend', acBox); }
        else { txtEl.appendChild(ac); txtEl.appendChild(acBtn); txtEl.appendChild(acBox); }
      }
      // 0907 负责人:「我交代过的事项里面,最好能直接跳出来,比如等我的事情,点一下直接跳到等你拍」
      // ⚠ 可选的 id 别用字面量直接传给 getElementById —— lint 扫到字面量就会要求页面里必须有它(三块旧板 0907 当场红)
      // ⛔ 0908(#4495):五区形态的 zone-等你拍 回退已删 —— 只认三块形态的「要你的」区。
      var ZY = ['zone-', '要你的'].join('');
      var jump = row.getAttribute('data-jump') || (st === 'waiting-you' && document.getElementById(ZY) ? ZY : null);
      if (jump && !row.querySelector('.rjump')) {
        var tgt = document.getElementById(jump) || document.getElementById('ack-' + jump) || document.getElementById('zone-' + jump);
        if (tgt) {
          var a = document.createElement('a'); a.classList.add('rjump'); a.href = '#' + tgt.id;
          a.textContent = st === 'waiting-you' ? '→ 去拍' : '→ 去看';
          a.addEventListener('click', function (ev) { ev.preventDefault(); scrollPin(tgt, 'start'); });   // 1114:走 scrollPin
          (row.querySelector('.txt .act') || row.querySelector('.txt') || row).appendChild(a);
        }
      }
      // ⛔ 0907 负责人改口:done 行**不再默认折叠** —— 「你最好等我看过一眼,然后我点了已读再留档…
      //   我是愿意去看你每一轮都做完了哪些事项的,做完之后我就会知道每个事情可以有结果」。
      //   ⇒ done 行和别的行一样:先露面、带 ○,他点掉才进「做完的 N 件」抽屉。
      var key = row.getAttribute('data-rkey') || rowKey(cid, row), prev = racked[key];   // ⚠ 用进卡时钉好的身份(见上),别在这里现算
      // 记录三种:{s, first} 见过没点 · {s, t, first?} 他点了(t = 点的时间)· {s, popped, t} 弹回来等他再点。
      // 旧记录只有 {s, t}(点过)/{s, popped, t},照旧能认:有 t 且没 popped = 已读。
      // 状态变了 ⇒ 弹回并打标。⚠ 标要**持久到他再点已读**:第一版是「删记录」,标只在弹回那一次刷新里出现,
      //   下一次刷新就不知道它是弹回来的了(0907 实测:⑦ 弹回了但标没了)。⇒ 记录改成 {s: 新状态, popped: 1}。
      if (prev && prev.t && (prev.popped || prev.s !== st)) {
        racked[key] = { s: st, popped: 1, t: prev.t || Date.now(), first: prev.first }; mark('set', key, racked[key]); prev = null; fresh++;
        var tag = document.createElement('span'); tag.classList.add('rnew'); tag.textContent = '有新进展';
        (row.querySelector('.txt') || row).appendChild(tag);
      } else if (prev && !prev.t) {
        if (prev.s !== st) { prev.s = st; prev.first = Date.now(); mark('soft', key, prev); }   // 没点过、状态变了:当成今天新达成的,别直接进「更早」
        prev = null;
      } else if (!prev) {
        var td = textDate(row);
        racked[key] = { s: st, first: (td && td < Date.now()) ? td : Date.now() }; mark('soft', key, racked[key]);
      }
      var btn = document.createElement('span'); btn.classList.add('rack');
      function isAcked() { return !!(racked[key] && racked[key].t && !racked[key].popped); }
      function paintBtn() { var on = isAcked(); btn.textContent = on ? '↺' : '已读'; btn.title = on ? '弹回来' : '看过了,点掉'; }
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (isAcked()) { racked[key] = { s: st, first: Date.now() }; mark('set', key, racked[key]); if (st === 'done') checks.insertBefore(row, dOld); else { row.classList.remove('r-seen'); row.classList.remove('r-open'); } }
        else { racked[key] = { s: st, t: Date.now(), first: (racked[key] || {}).first }; mark('set', key, racked[key]); var nb = row.querySelector('.rnew'); if (nb) nb.remove(); if (st === 'done') dDone.appendChild(row); else row.classList.add('r-seen'); }
        pushRack();
        paintBtn(); paintStrip();
      });
      // ⭐ 0916:已读的没做完行收成一行(见 kit.css),点行本身展开 / 收起;点按钮、链接、折叠标题不算
      row.addEventListener('click', function (ev) {
        if (!row.classList.contains('r-seen')) return;
        if (ev.target.closest && ev.target.closest('a, button, summary, .rack, input')) return;
        row.classList.toggle('r-open');
      });
      row.setAttribute('data-rkey', key);
      row.classList.add('has-rack'); row.appendChild(btn); paintBtn();
      if (prev) { if (st === 'done') dDone.appendChild(row); else row.classList.add('r-seen'); }
      // ⭐⭐ 0918 负责人:「**交代过的事项里面信息和内容太多了…我根本都懒得去看**。不看以后,我就不会去点已读,
      //   那就又溢出,变成恶性循环。」⇒ **做完的一律收起,不等他点已读** —— 那个「点」正是死循环的入口。
      //   ⛔ 旧逻辑是「做完超过 24 小时【且他没点过】才收」:今天做完的仍露在外面,而板上 45 行里绝大多数是 ✓,
      //     于是他每次打开都先撞上一堆已经做完的事。收起来之后顶上那条汇总仍写着「做完 N 件」,一点就开。
      //   ⚠ **没做完的一行都不收**(0914 他原话:「任何没有做完的事项,都一定要给我挂在那里」)—— 这里只碰 done。
      else if (st === 'done') { dOld.appendChild(row); old++; }
    });
    pushRack();
    checks.appendChild(dOld); checks.appendChild(dDone);
    checks.insertBefore(strip, checks.firstChild);
    paintStrip();
  }); if (typeof paintToc === 'function') paintToc(); }
  // ⭐ 0915(负责人拍状态板 v1.1 自查第 1 条):正文里拿行号互指(「见 ㉛」「由 ㊴ 做了」)⇒ 他得回头翻那是哪件。
  //   kit 显示时在这种圈号后面补上那一行标题的第一句,点它跳过去(折着的先打开);作者什么都不用改。只改显示,已读身份早在 renderYours 里钉死。
  //   ⚠ 圈号大半是在列举(「真因 ① … ②」「探针③」)。0915 全机实测:「本板有同号的行就补」⇒ 55 处里 37 处补错。
  //   ⇒ 五条都满足才补(同一批数据:补 18 处、错 0):
  //     ① 本板恰好一行的标题以这个圈号开头(重号不补)· ② 不是那一行自己 · ③ 这一行正文里只出现这一个圈号(两个以上 = 在列举)
  //     ④ 同一段文字里圈号前一个字不是汉字 / 字母 / 数字(「探针③」「断言②」是名字的一部分)。
  //     ⑤ 前一个字不是开引号 ——「㉛」这样写是在举例,不是指那一行(0915 当天我自己写的分项就被补错)。
  //   第一句超过 24 字就不内联,只留可点的圈号 + 悬停看全句 —— ⛔ 不截半句、不加「…」。
  function linkRowRefs() { try {
    var CS = '[⓪①-⑳㉑-㉟㊱-㊿]', C1 = new RegExp(CS), lab = {}, seq = 0;
    Array.prototype.forEach.call(document.querySelectorAll('.crow[data-status] .txt > b'), function (b) {
      var ch = (b.textContent || '').replace(/^\s+/, '').charAt(0);
      if (C1.test(ch)) (lab[ch] = lab[ch] || []).push({ row: b.closest('.crow'), b: b });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.crow[data-status] .txt'), function (txt) {
      if (txt.parentNode && txt.parentNode.closest && txt.parentNode.closest('.txt')) return;
      var row = txt.closest('.crow'), tb = txt.querySelector(':scope > b'), own = [], nd;
      var tw = document.createTreeWalker(txt, NodeFilter.SHOW_TEXT, null);
      while ((nd = tw.nextNode())) { if ((tb && tb.contains(nd)) || nd.parentNode.closest('.xref')) continue; own.push(nd); }
      var seen = {}; own.forEach(function (x) { (x.nodeValue.match(new RegExp(CS, 'g')) || []).forEach(function (c) { seen[c] = 1; }); });
      if (Object.keys(seen).length !== 1) return;
      own.forEach(function (node) {
        var v = node.nodeValue, parts = [], last = 0, m, re = new RegExp(CS, 'g');
        while ((m = re.exec(v))) {
          var L = lab[m[0]];
          if (!L || L.length !== 1 || L[0].row === row) continue;
          var pc = m.index > 0 ? v.charAt(m.index - 1) : '';
          if (pc && (/[一-鿿A-Za-z0-9]/.test(pc) || '「『“‘'.indexOf(pc) >= 0)) continue;
          parts.push(v.slice(last, m.index)); parts.push({ ch: m[0], L: L[0] }); last = m.index + 1;
        }
        if (!parts.length) return;
        parts.push(v.slice(last));
        var frag = document.createDocumentFragment();
        parts.forEach(function (p) {
          if (typeof p === 'string') { if (p) frag.appendChild(document.createTextNode(p)); return; }
          var tgt = p.L.row; if (!tgt.id) tgt.id = 'xrow-' + (++seq);
          var cl = p.L.b.cloneNode(true); Array.prototype.forEach.call(cl.querySelectorAll('.rtl-more'), function (x) { x.remove(); });
          var t = (cl.textContent || '').replace(/^\s*[⓪①-⑳㉑-㉟㊱-㊿]\s*/, '').trim();
          var k = t.search(/[，,；;。：:—！？!?（(]/), gist = (k >= 2 ? t.slice(0, k) : t).trim();
          var a = document.createElement('a'); a.classList.add('xref'); a.href = '#' + tgt.id; a.title = t;
          a.appendChild(document.createTextNode(p.ch));
          if (gist && gist.length <= 24) { var g = document.createElement('span'); g.classList.add('xref-t'); g.textContent = '「' + gist + '」'; a.appendChild(g); }
          a.addEventListener('click', function (ev) {
            ev.preventDefault();
            for (var d = tgt.parentNode; d; d = d.parentNode) { if (d.tagName === 'DETAILS') d.open = true; }
            scrollPin(tgt, 'center');   // 1114:走 scrollPin
            tgt.classList.add('xref-hit'); setTimeout(function () { tgt.classList.remove('xref-hit'); }, 1600);
          });
          frag.appendChild(a);
        });
        // ⚠ 包成一个 span 再换:分项 li 是「符号 + 一段文字」两栏,直接插几个兄弟节点会被排成好几栏(0915 当天在自己板上撞到)
        var wrap = document.createElement('span'); wrap.classList.add('xref-in'); wrap.appendChild(frag);
        node.parentNode.replaceChild(wrap, node);
      });
    });
  } catch (e) {} }
  // ⭐ 0915(状态板 v1.1 验收时撞到):分项 li 是 flex 两栏(符号 + 文字),li 里一旦夹着 <b> / <a> / 补上的名字,
  //   每个行内元素各成一栏 —— 一句话被排成好几列。全机实测 CI 板 60 多行、记忆助手 4 行早就是这样,DOM 检查看不出,截图才看出来。
  //   ⇒ 显示时把符号之外的内容包进一个 span,li 永远只有「符号 + 一段文字」两栏;作者什么都不用改。
  function wrapFlexLi() { try {
    Array.prototype.forEach.call(document.querySelectorAll('.crow li'), function (li) {
      if (li.querySelector(':scope > .sli')) return;
      var isSmk = function (n) { return n.nodeType === 1 && n.classList.contains('smk'); };
      var kids = Array.prototype.filter.call(li.childNodes, function (n) { return !isSmk(n) && !(n.nodeType === 3 && !n.nodeValue.trim()); });
      if (kids.length < 2 || String(getComputedStyle(li).display).indexOf('flex') < 0) return;
      var sw = document.createElement('span'); sw.classList.add('sli');
      li.insertBefore(sw, kids[0]);
      Array.prototype.slice.call(li.childNodes).forEach(function (n) { if (n !== sw && !isSmk(n)) sw.appendChild(n); });
    });
  } catch (e) {} }
  // 先问伺服端他点过什么,再渲染;伺服端不在(file:// / 没起)就用本地缓存 —— 两条路都渲,只是真相来源不同
  // ⭐⭐ 0922 负责人拍可视化③:「要你的」卡先亮出动作,再讲道理。只搬卡上已有的东西,⛔ 不要作者多写字:
  //   形状一(queue 生成的「这 N 件卡在你身上」):每行「要你拍 / 要你动手 …· 挡着 #x」⇒ 一块动作砖,类别一眼看出,挡着谁变成小标;
  //   形状二(board.py ask 出的卡):「选一个」的选项和「起点 / 怎么做 / 结果」步骤挪到卡最上面一块红底里,「不决定会卡住什么」缩成一个小标。
  //   原行只是藏起来(display:none),搜索照样搜得到;lint 读的是源文件,不受影响。
  var VZ_STEP = /^(起始界面|起点|怎么做|等多久|结果怎么给我|结果)/;
  // 12-09 #b7e3：保留旧卡原文和复制按钮，移动现有节点；重新生成文字会丢段落和复制内容。
  function vzAskText(checks) {
    var top = checks.parentElement;
    var texts = top.querySelectorAll(':scope > .otext:not(.ocopy)');
    if (!texts.length) return;
    var images = top.querySelector(':scope > .cimgs');
    if (images) top.insertBefore(images, checks);
    // 选项和建议都在 checks 里。正文超过约六行时整块后移，保留多块原文的顺序。
    var last = checks;
    Array.prototype.forEach.call(texts, function (text) {
      top.insertBefore(text, checks);
      var height = 0;
      text.querySelectorAll('.otext-b').forEach(function (body) { height += body.offsetHeight; });
      if (height > 162) {
        top.insertBefore(text, last.nextSibling);
        last = text;
      }
    });
  }
  function vzAskStep(text, i) {
    var tile = document.createElement('div'); tile.classList.add('vz-step');
    var number = document.createElement('em'); number.textContent = String(i + 1); tile.appendChild(number);
    var how = text.match(/^(怎么做[：:]?)([\s\S]*)$/);
    if (!how) {
      tile.appendChild(document.createTextNode(text));
      return tile;
    }
    tile.classList.add('vz-step-how');
    tile.appendChild(document.createElement('b')).textContent = how[1];
    var items = how[2].split(/(?=[①-⑳]|(?:^|[\s；;。])\s*\d{1,2}[、)）．]|(?:^|[\s；;。])\s*\d{1,2}\.(?!\d))/)
      .map(function (part) { return part.trim(); }).filter(Boolean);
    items.forEach(function (item) {
      tile.appendChild(document.createElement('div')).textContent = item;
    });
    return tile;
  }
  function vzAsks() { try {
    Array.prototype.forEach.call(document.querySelectorAll('article.card'), function (card) {
      if ((zoneOf.get(card) || '').indexOf('要你的') < 0 || card.hasAttribute('data-vz')) return;
      card.setAttribute('data-vz', '1');
      var checks = card.querySelector('.checks'); if (!checks) return;   // ⚠ ask 卡的 .checks 在 .top 里,queue 卡的在 .body 下 —— 别写死层级(0922 第一版实撞)
      vzAskText(checks);
      var rows = Array.prototype.slice.call(checks.querySelectorAll(':scope > .crow'));
      var lab = function (r) { return ((r.querySelector('.txt > b') || {}).textContent || '').trim(); };
      var acts = rows.filter(function (r) { return /^(要你拍|要你动手)$/.test(lab(r)); });
      if (acts.length) {
        var grid = document.createElement('div'); grid.classList.add('vz-acts');
        acts.forEach(function (r) {
          var kind = lab(r), id = r.querySelector('.txt > a'), body = r.querySelector('.txt .tame-loose, .txt .res') || r.querySelector('.txt');
          var tile = document.createElement('div'); tile.classList.add('vz-act');
          var hd = document.createElement('div'); hd.classList.add('vz-act-h');
          var k = document.createElement('span'); k.classList.add('vz-kind'); k.classList.add(kind === '要你拍' ? 'k-decide' : 'k-do'); k.textContent = kind === '要你拍' ? '☑ 要你拍' : '✋ 要你动手'; hd.appendChild(k);
          if (id) hd.appendChild(id.cloneNode(true)); tile.appendChild(hd);
          var bl = null; Array.prototype.forEach.call(body.querySelectorAll('b'), function (x) { if (!bl && /挡着/.test(x.textContent)) bl = x; });
          var txt = body.cloneNode(true); Array.prototype.forEach.call(txt.querySelectorAll('b'), function (x) { if (/挡着/.test(x.textContent)) x.remove(); });
          Array.prototype.forEach.call(txt.querySelectorAll('.tame-sum, .tame-more'), function (x) { x.remove(); });   // 被收起的长段:只取全文,别把摘要 +「展开(还有 N 字)」+ 全文拼成一串(0923)
          var t = document.createElement('div'); t.classList.add('vz-act-t'); t.textContent = (txt.textContent || '').replace(/^\s*[:：]\s*/, '').replace(/[\s·]+$/, ''); tile.appendChild(t);
          var tag = r.querySelector('.tag'), meta = document.createElement('div'); meta.classList.add('vz-meta');
          if (bl) { var c1 = bl.cloneNode(true); c1.classList.add('vz-chip'); meta.appendChild(c1); }
          if (tag) { var c2 = document.createElement('span'); c2.classList.add('vz-chip'); c2.classList.add('grey'); c2.textContent = tag.textContent; meta.appendChild(c2); tile.classList.add('parked'); }
          if (meta.childNodes.length) tile.appendChild(meta);
          grid.appendChild(tile); r.style.display = 'none';
        });
        checks.insertBefore(grid, checks.firstChild);
        return;
      }
      var opts = card.querySelector('.opts'), steps = rows.filter(function (r) { return VZ_STEP.test(lab(r)); });
      // ⭐ 1208 客户项目甲(负责人点名 ask-1701190d:「你这个话在哪啊？……让我能复制粘贴吗？」):
      //   ① board.py 出的动手卡把四段步骤写成一行「要你做的步骤」+ 列表,上面那条 VZ_STEP 只认老写法(一段一行)⇒ 动手卡一直没出「✋ 要你动手」那块;
      //   ② 复制块(--copy)排在卡底、答题框下面,长卡要往下翻才看到;
      //   ③ 动手卡没有选项 ⇒ 只剩一个「直接写你的答复」框,他得自己打字说做完了。
      //   ⇒ 认出「要你做的步骤」;复制块挪进卡顶那块(步骤后面、选项前面);没选项的动手卡给一个「做完了」,点一下就记下。
      //   否过什么、为什么:不改 board.py 出的卡面(自检有逐字哈希、老卡也要一样显示)⇒ 只在显示时挪;
      //     「做完了」不带「我的建议」标记(pick):一个选项谈不上建议,标了反而像在替他选。
      var stepRow = rows.filter(function (r) { return lab(r) === '要你做的步骤' && r.querySelector('ul.sub > li'); })[0];
      var copies = Array.prototype.slice.call(card.querySelectorAll('.otext.ocopy'));
      var isDo = !opts && card.getAttribute('data-accept') !== '1' && !!(steps.length || stepRow);
      if (!opts && !steps.length && !stepRow && !copies.length) return;
      var box = document.createElement('div'); box.classList.add('vz-action');
      var h = document.createElement('div'); h.classList.add('vz-a-h'); h.textContent = opts ? '☑ 要你选一个' : (isDo ? '✋ 要你动手 · 做完点「做完了」' : '✋ 要你复制下面这段'); box.appendChild(h);
      var meta2 = document.createElement('div'); meta2.classList.add('vz-meta');
      // ⛔ 0922 第一版从全卡文字里抠「约 N 分钟」当耗时,抠到了正文里一句无关的话 —— 靠文字猜必错;要花多久在「等多久」那一步里
      rows.forEach(function (r) { if (lab(r) === '不决定会卡住什么') { var c4 = document.createElement('span'); c4.classList.add('vz-chip'); c4.classList.add('warn'); var whyNode = r.querySelector('.res') || r.querySelector('.txt'); var whyTxt = (whyNode.textContent || '').replace(/^不决定会卡住什么[:：\s]*/, '').replace(/\s+/g, ' ').trim(); c4.textContent = '不定会卡住：' + whyTxt; meta2.appendChild(c4); r.style.display = 'none'; } });
      if (meta2.childNodes.length) box.appendChild(meta2);
      // ca3b:负责人先读建议再选 —— 把「我的建议」行挪到选项与记下按钮前面(只动 DOM 顺序，不改文字，新旧卡通用)
      rows.forEach(function (r) { if (/^我的建议[:：]?$/.test(lab(r))) box.appendChild(r); });
      // ca3b 冷读:挪走建议后，原位置剩下的最后一个看得见的行不再画底线(否则卡底多一条线)
      var vis = rows.filter(function (r) { return r.parentNode !== box && r.style.display !== 'none'; }); if (vis.length) vis[vis.length - 1].classList.add('crow-last');
      if (steps.length) {
        var sw = document.createElement('div'); sw.classList.add('vz-steps');
        steps.forEach(function (r, i) { var st = document.createElement('div'); st.classList.add('vz-step'); var em = document.createElement('em'); em.textContent = String(i + 1); st.appendChild(em);
          st.appendChild(document.createTextNode(r.querySelector('.txt').textContent.replace(VZ_STEP, '').replace(/^[:：\s]+/, '').replace(/\s+/g, ' ').trim())); st.title = r.querySelector('.txt').textContent.trim(); sw.appendChild(st); r.style.display = 'none'; });
        box.appendChild(sw);
      }
      if (stepRow) {
        var sw2 = document.createElement('div'); sw2.classList.add('vz-steps', 'vz-do-steps');
        Array.prototype.forEach.call(stepRow.querySelectorAll('ul.sub > li'), function (li, i) {
          sw2.appendChild(vzAskStep((li.textContent || '').trim(), i));
        });
        box.appendChild(sw2); stepRow.style.display = 'none';
      }
      copies.forEach(function (c) { box.appendChild(c); });
      if (isDo) {
        opts = document.createElement('div'); opts.classList.add('opts'); opts.setAttribute('data-vz-do', '1');
        var dn = document.createElement('div'); dn.classList.add('opt'); dn.setAttribute('data-vz-do', 'done'); dn.appendChild(document.createElement('b')).textContent = '做完了';
        opts.appendChild(dn); card.setAttribute('data-do-card', '1');
      }
      if (opts) { var sel = opts.closest('.crow'); box.appendChild(opts); if (sel && !sel.querySelector('.opts')) sel.style.display = 'none'; }
      checks.insertBefore(box, checks.firstChild);
    });
  } catch (e) {} }
  // 画了时间条的行:开始日期已在条里,tameAll 收到行尾的那个孤零零「(09-16)」再出一次就是重复
  function vzDropDates() { try { Array.prototype.forEach.call(document.querySelectorAll('.crow .rtime'), function (tb) {
    var row = tb.closest('.crow'); Array.prototype.forEach.call(row.querySelectorAll('.tame-loose'), function (x) {
      if (/^\s*[（(]\d{1,2}-\d{1,2}[^)）]{0,12}[)）]\s*$/.test(x.textContent || '')) x.style.display = 'none'; });
  }); } catch (e) {} }
  // ⭐⭐ 1006 负责人两句抱怨(状态板 v1.5):① 行很多,看不出今天哪几行动过;② 新一任接手后旧行原样挂着,分不清哪些是新一任确认过的。
  //   数全是 board.py touch 记在行上的(_rows_track_apply),作者一个字不填,这里只管画:
  //     data-upd   这一行内容上次变的时间(本地「YYYY-MM-DDTHH:MM」)⇒ 「你交代的」区头下面一条「今天动过 N 行」,点一项滚到那行并闪一下;
  //                N = 0 整条不建。「今天」按浏览器本地日期比。
  //     data-baton 这一行上次内容变 / 被 `board.py row` 动过时板顶是第几棒 ⇒ 没做完的行,它和板顶现在的棒次不一样 ⇒ 行尾一枚灰标「这一棒还没核过」。
  //   ⛔ 没有 data-baton 的行(这块板还没被新版 touch 记过)不标;板顶读不到第几棒 ⇒ 全都不标 —— 不知道就不说话。
  //   ⚠ 取板顶棒次的规则与 board.py `_board_baton` 同一条(eyebrow 里的「第 vX.Y 棒」),改一边必须改另一边。
  //   ⚠ 必须排在 renderYours 之后:行的已读身份(data-rkey)那时已经钉死,往行里加标签不会让已读失联。
  var BATON_RE = /第\s*(v\d+(?:\.\d+)*)\s*棒/, TODAY_SHOW = 10, TODAY_CUT = 14;
  function boardBaton() { var eb = document.querySelector('.eyebrow'), m = eb && BATON_RE.exec(eb.textContent || ''); return m ? m[1] : null; }
  function localYMD() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function rowTitleText(row) {   // 那一行的标题原文:被收成「第一句 + 展开」的取全文,不计 kit 添加的按钮文字
    var b = row.querySelector('.txt > b') || row.querySelector('.txt') || row;
    var c = (b.querySelector('.tame-full') || b).cloneNode(true);
    Array.prototype.forEach.call(c.querySelectorAll('.rtl-more, .tame-more, .tame-sum, .xref-t, .rbaton, .rafter, .rchat, .rack'), function (x) { x.remove(); });
    return (c.textContent || '').replace(/\s+/g, ' ').trim();
  }
  // ⭐ 1114(第 3 步真浏览器实测,协调线报):首屏点一行跳卡,落在上一张带大图的卡上,目标卡在视口下面 —— 旧 kit 同样会(同一个 goCard,本机注入 514px 复现:新旧都停在目标上方 530px)。
  //   根因:平滑 scrollIntoView 只在起步时算一次落点;滚的路上目标上面的东西变高(图后到、首屏重画、卡重排)⇒ 停在旧坐标,目标被挤下去。
  //   ⇒ 跳完盯 PIN_MS:页面停住(连续两拍 scrollY 不动)就瞬时 scrollIntoView 再对一次(已经对齐时是空操作);
  //     他自己滚轮 / 触摸 / 按键 / 按下鼠标就撤,不跟他抢;新跳一次先撤上一次。goCard(卡)和 jumpToRow(台账行)都走这里。
  //   未验证: PIN_MS 4 秒是估的(本机图 2 秒内到齐;慢网下更晚到的图仍会偏)—— 有「跳了还偏」的反馈再调。
  var PIN_MS = 4000, PIN_TICK = 100, PIN_STOP = null;   // 依据: PIN_TICK 100ms = 两拍不动约 0.2 秒才补一次,不打断还在走的平滑滚动
  function scrollPin(el, block) {
    if (PIN_STOP) PIN_STOP();
    var t0 = Date.now(), last = null, still = 0, iv = null, evs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
    var stop = function () {
      if (iv !== null) clearInterval(iv); iv = null;
      evs.forEach(function (e) { window.removeEventListener(e, stop, true); });
      if (PIN_STOP === stop) PIN_STOP = null;
    };
    PIN_STOP = stop;
    // 1114(协调线:目录条点「排队中的活」完全不滚):目标在关着的折叠(details,比如 board.py 生成的 fold1、台账折叠)里 ⇒ 浏览器滚不过去。
    //   ⇒ 一层层往上,关着的 details 全打开再滚;所有跳转都经这里,不用各处自己记得开。
    for (var dt = el.parentNode; dt; dt = dt.parentNode) { if (dt.tagName === 'DETAILS' && !dt.open) dt.open = true; }
    // 1208:折进 fold1 / 台账的区头不显示(没有框)⇒ 滚到装着它的那个折叠
    if (el.getClientRects && !el.getClientRects().length && el.parentNode && el.parentNode.tagName === 'DETAILS') el = el.parentNode;
    el.scrollIntoView({ behavior: 'smooth', block: block });
    evs.forEach(function (e) { window.addEventListener(e, stop, true); });
    iv = setInterval(function () {
      if (Date.now() - t0 > PIN_MS || el.isConnected === false) { stop(); return; }
      var y = window.scrollY;
      still = (last !== null && Math.abs(y - last) < 1) ? still + 1 : 0; last = y;
      if (still >= 2) el.scrollIntoView({ block: block });
    }, PIN_TICK);
    return stop;
  }
  function jumpToRow(row) {
    for (var d = row.parentNode; d; d = d.parentNode) { if (d.tagName === 'DETAILS') d.open = true; }   // 做完的行收在抽屉里:先打开
    row.classList.remove('r-hide');                                                                      // 被上面的筛选藏着的:露出来
    // ⭐ 1020 负责人:「我点进去…跳转到下方以后…那个字还是收起的,我还要再点一次展开。那我这样跳下来的意义是什么?」
    //   ⇒ 跳到哪一行,就把那一行收起的段(标题 / 进展 / 结论)全部展开;抽屉刚打开时还没收折的,先收折再展开(收折在 tameAll 里,幂等)
    try { tameAll(); } catch (e) {}
    Array.prototype.forEach.call(row.querySelectorAll('.tame-more'), function (m) {
      var f = m.parentNode && m.parentNode.querySelector('.tame-full'); if (f && f.hidden) m.click();
    });
    scrollPin(row, 'center');   // 1114:路上上面变高也对得上(见 scrollPin)
    row.classList.add('xref-hit'); setTimeout(function () { row.classList.remove('xref-hit'); }, 1600);
  }
  // ⭐ 1008 负责人(示例-基建):「先把 X 做完再说」的那件 Y,答完就从板上消失,X 做完时也没人把它推回来。
  //   ⇒ 行上可以写 data-after(值 = X 那一行的 data-ack;`board.py row --after X` 写的,作者的内容);这里只管画:
  //     没做完、带 data-after 的行,行尾一枚小标「排在「<X 标题前 12 字>」后面」,点了滚到 X 那一行(X 在收起的抽屉里先打开,同「今天动过」的跳法);
  //     X 在板上找不到(删了 / 做完超过 7 天搬进了留档页)⇒ 「排在一件已经不在板上的事后面」,不可点。
  //   X 做完之后的事不归这里:board.py lint 报错(`_after_done_error`),那条线刷板时就得处理。
  //   ⚠ 文字只走 textContent;类名 classList.add 写全名(lint 的孤儿类检查只认这种写法)。
  var AFTER_CUT = 12;
  function paintRowAfter(rows) {
    var byAck = {};
    rows.forEach(function (r) { var k = r.getAttribute('data-ack'); if (k && !byAck[k]) byAck[k] = r; });
    rows.forEach(function (r) {
      var x = (r.getAttribute('data-after') || '').trim();
      if (!x || r.getAttribute('data-status') === 'done' || r.querySelector('.rafter')) return;
      var tgt = byAck[x] || null, tg;
      if (tgt && tgt !== r) {
        var t = rowTitleText(tgt) || x;
        tg = document.createElement('a'); tg.classList.add('rafter'); tg.href = '#' + (tgt.id || '');
        tg.textContent = '排在「' + t + '」后面';
        tg.title = '这一件排在「' + t + '」后面:那一件做完之前先不开工(点了跳到那一行)';
        tg.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(tgt); });
      } else {
        tg = document.createElement('span'); tg.classList.add('rafter'); tg.classList.add('rafter-gone');
        tg.textContent = '排在一件已经不在板上的事后面';
        tg.title = '它排在编号 ' + x + ' 的那一行后面,而那一行现在不在板上(删了,或做完超过 7 天搬进了留档页)';
      }
      (r.querySelector('.txt') || r).appendChild(tg);
    });
  }
  // ⭐ 1023 晚 示例-基建转负责人:「我这个事情我要还要回复那个示例群成员,这事情怎么就直接被淹没掉了?也没放在状态板上」
  //   行上登记了对方群(`board.py row --chat oc_…`),群里别人在这一行上次重判之后说了新的 ⇒ board.py chat-watch(本机每 10 分钟)
  //   在行上记 data-chat-new(时间)/ -who / -say / -n。这里只管画:行尾一枚红标;首屏「卡着的」排最前、标红(见 paintFirstScreen)。
  //   那条线 `row --ack <行>` 重判过 ⇒ 机器把这几个属性拿掉,红标就没了。⚠ 文字只走 textContent;类名 classList.add 写全名。
  function chatChip(r) {
    var at = (r.getAttribute('data-chat-new') || '').replace('T', ' ').slice(5, 16), who = r.getAttribute('data-chat-who') || '对方';
    var n = parseInt(r.getAttribute('data-chat-n') || '1', 10) || 1;
    return '群里 ' + at + ' ' + who + ' 说了新的' + (n > 1 ? '(共 ' + n + ' 条)' : '') + ' · 这一行还没跟上';
  }
  function paintRowChat(rows) {
    rows.forEach(function (r) {
      if (!r.getAttribute('data-chat-new') || r.getAttribute('data-status') === 'done' || r.querySelector('.rchat')) return;
      var tg = document.createElement('span'); tg.classList.add('rchat');
      tg.textContent = chatChip(r);
      tg.title = '「' + (r.getAttribute('data-chat-say') || '') + '」—— 负责这块板的线还没按它重判这一行';
      (r.querySelector('.txt') || r).appendChild(tg);
    });
  }
  // 12-13 看不出变化的后台改动自收汇总:锚点同「刚通过 N 件」(paintRecentPasses):放在「要你的」区最后一张不在 details 里的卡后面,
  // 页面上已有 details.passed-sum 时紧跟在它后面;首屏折叠开 / 关都不会落进 .fsx-ledger 或默认关着的 details。
  // 点开逐条列 事名 · 一句做了什么 · 测试证据 · 时间;每条旁「重开」复用 POST /_answer(selfclose-<行号>)投知会。
  // 只算当天;没有就不显示。这里折叠的是汇总清单,不是卡,卡和验收卡的样子一点不动。
  function paintSelfClose(rows) {
    Array.prototype.forEach.call(document.querySelectorAll('.rselfclose'), function (x) { x.remove(); });
    var ymd = localYMD();
    var hit = rows.filter(function (r) {
      return r.getAttribute('data-status') === 'done' && (r.getAttribute('data-selfclosed') || '').slice(0, 10) === ymd;
    });
    if (!hit.length) return;
    var ps = document.querySelector('details.passed-sum');
    var psParent = ps && ps.parentElement;
    var anchor = (ps && ps.parentNode && !(psParent && (psParent.closest('.fsx-ledger') || psParent.closest('details')))) ? ps : null;
    if (!anchor) {
      anchor = document.getElementById(['zone-', '要你的'].join(''));
      document.querySelectorAll('.card').forEach(function (cd) {
        if (inYours(cd) && !cd.closest('details') && !(typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))) anchor = cd;
      });
      var ppSec = document.getElementById(['partial', 'prog'].join('-'));
      if (ppSec && ppSec.parentNode && anchor && ppSec.parentNode === anchor.parentNode) anchor = ppSec;
    }
    var insertBeforeLed = null;
    var anc = anchor && anchor.parentElement;
    if (!anchor || !anchor.parentNode || (anc && anc.closest && (anc.closest('.fsx-ledger') || anc.closest('details')))) {
      var led = document.querySelector('.fsx-ledger');
      if (led && led.parentNode) {
        insertBeforeLed = led;
      } else {
        var zc = document.getElementById(['zone-', '你交代的'].join(''));
        if (!zc || !zc.parentNode || (zc.closest && (zc.closest('.fsx-ledger') || zc.closest('details')))) return;
        anchor = zc;
      }
    }
    hit = hit.map(function (r, i) { return { r: r, i: i, t: r.getAttribute('data-selfclosed') || '' }; })
      .sort(function (a, b) { return a.t < b.t ? 1 : a.t > b.t ? -1 : a.i - b.i; });
    var det = document.createElement('details'); det.classList.add('rselfclose');
    var sum = document.createElement('summary'); sum.classList.add('rselfclose-sum');
    sum.textContent = '今天线自己收了 ' + hit.length + ' 件后台改动';
    det.appendChild(sum);
    var list = document.createElement('div'); list.classList.add('rselfclose-list');
    hit.forEach(function (x) {
      var r = x.r, ack = r.getAttribute('data-ack') || '';
      var name = (r.getAttribute('data-name') || rowTitleText(r) || ack || '(未命名)').trim();
      var resEl = r.querySelector('.res');
      var what = (r.getAttribute('data-sum') || (resEl ? resEl.textContent : '') || '').replace(/\s+/g, ' ').trim();
      var tested = (r.getAttribute('data-selfclose-tested') || '').replace(/\s+/g, ' ').trim();
      var hhmm = String(x.t).slice(11, 16);
      var item = document.createElement('div'); item.classList.add('rselfclose-item');
      var meta = document.createElement('span'); meta.classList.add('rselfclose-meta');
      var sName = document.createElement('strong'); sName.classList.add('rselfclose-name'); sName.textContent = name;
      meta.appendChild(sName);
      if (what) {
        var sWhat = document.createElement('span'); sWhat.classList.add('rselfclose-what'); sWhat.textContent = ' · ' + what;
        meta.appendChild(sWhat);
      }
      if (tested) {
        var sTest = document.createElement('span'); sTest.classList.add('rselfclose-tested'); sTest.textContent = ' · ' + tested;
        meta.appendChild(sTest);
      }
      if (hhmm) {
        var sTime = document.createElement('span'); sTime.classList.add('rselfclose-time'); sTime.textContent = ' · ' + hhmm;
        meta.appendChild(sTime);
      }
      item.appendChild(meta);
      var btn = document.createElement('button'); btn.type = 'button'; btn.classList.add('rselfclose-reopen');
      var ansKey = 'selfclose-' + ack;
      var existing = ANS && ANS[ansKey];
      if (existing && !existing.copied && existing.choice === '重开') {
        btn.textContent = '已重开 · 已通知这条线'; btn.disabled = true; btn.classList.add('rselfclose-reopened');
      } else {
        btn.textContent = '重开';
        btn.title = '点了把这一行退回在做，并通知这条线';
      }
      (function (b, k, qTitle) {
        b.addEventListener('click', function (ev) {
          ev.preventDefault(); ev.stopPropagation();
          if (!ack) return;
          b.disabled = true;
          var ts = ansNow();
          ansPost({ id: k, q: qTitle, choice: '重开', note: '', ts: ts, sub: ts }).then(function (map) {
            if (map && map[k]) {
              if (ANS) ANS[k] = map[k];
              b.textContent = '已重开 · 已通知这条线';
              b.classList.add('rselfclose-reopened');
            } else {
              b.disabled = false;
              b.title = ANS_FAIL;
            }
          });
        });
      })(btn, ansKey, name);
      item.appendChild(btn);
      list.appendChild(item);
    });
    det.appendChild(list);
    if (insertBeforeLed) {
      insertBeforeLed.parentNode.insertBefore(det, insertBeforeLed);
    } else {
      anchor.parentNode.insertBefore(det, anchor.nextSibling);
    }
  }
  function paintRowTrack() { try {
    var rows = [];
    Array.prototype.forEach.call(document.querySelectorAll('.crow[data-status]'), function (r) {
      var cd = r.closest('.card'); if (cd && (zoneOf.get(cd) || '').indexOf('你交代的') >= 0) rows.push(r);
    });
    var cur = boardBaton();
    if (cur) rows.forEach(function (r) {
      var was = r.getAttribute('data-baton');
      if (!was || was === cur || r.getAttribute('data-status') === 'done' || r.querySelector('.rbaton')) return;
      var tg = document.createElement('span'); tg.classList.add('rbaton'); tg.textContent = '这一棒还没核过';
      tg.title = '这一行上次动是第 ' + was + ' 棒,现在是第 ' + cur + ' 棒:接手之后内容没变过,也没被重新确认过';
      (r.querySelector('.txt') || r).appendChild(tg);
    });
    paintRowAfter(rows);
    paintRowChat(rows);
    paintSelfClose(rows);
    Array.prototype.forEach.call(document.querySelectorAll('.rtoday'), function (x) { x.remove(); });
    var zc = document.getElementById(['zone-', '你交代的'].join('')), ymd = localYMD();
    var hit = rows.filter(function (r) { return (r.getAttribute('data-upd') || '').slice(0, 10) === ymd; });
    if (!zc || !zc.parentNode || !hit.length) return;
    hit = hit.map(function (r, i) { return { r: r, i: i, t: r.getAttribute('data-upd') }; })
      .sort(function (a, b) { return a.t < b.t ? 1 : a.t > b.t ? -1 : a.i - b.i; });      // 刚动的在前;同一分钟的按板上顺序
    var bar = document.createElement('div'); bar.classList.add('rtoday');
    var hd = document.createElement('span'); hd.classList.add('rtoday-h'); hd.textContent = '今天动过 ' + hit.length + ' 行:'; bar.appendChild(hd);
    hit.forEach(function (x, i) {
      var t = rowTitleText(x.r) || '(没写标题的行)', a = document.createElement('a'); a.classList.add('rtoday-i');
      a.href = '#' + (x.r.id || '');
      a.textContent = t;
      a.title = t + '(今天 ' + String(x.t).slice(11, 16) + ' 动的,点了跳到这一行)';
      a.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(x.r); });
      if (i >= TODAY_SHOW) a.hidden = true;
      bar.appendChild(a);
    });
    if (hit.length > TODAY_SHOW) {
      var more = document.createElement('a'); more.classList.add('rtoday-more'); more.href = '#';
      more.textContent = '还有 ' + (hit.length - TODAY_SHOW) + ' 行';
      more.addEventListener('click', function (ev) {
        ev.preventDefault();
        Array.prototype.forEach.call(bar.querySelectorAll('.rtoday-i'), function (y) { y.hidden = false; });
        more.remove();
      });
      bar.appendChild(more);
    }
    zc.parentNode.insertBefore(bar, zc.nextSibling);
  } catch (e) {} }
  pullRack().then(renderYours, renderYours).then(wrapFlexLi).then(linkRowRefs).then(vzAsks).then(vzDropDates)
    .then(initAnswers, initAnswers)   // 1006:卡上直接答 —— 必须排在 vzAsks 之后(它会把 .opts 搬进卡顶那块红底里);前面哪步抛了也照样接上
    .then(paintRowTrack, paintRowTrack).then(projStart, projStart);   // 1006:「今天动过」那一条 + 「这一棒还没核过」—— 排最后,前面哪步抛了也照样画

  // ⭐⭐ 2026-08-31:负责人第三次撞到「一往下拉,上方一个白色区域把内容全挡住」。
  //   前两次(8/28、8/30)都当成 `location.reload()` 的时机问题修,各加了一道闸 ——
  //   **而这次实测:那两道闸都没坏,reload 在他那个场景里根本没被调用过。**
  //
  //   真根因是**布局本身是假的**。in-app 面板 hidden 时,标签页以**零宽度**布局:
  //       面板正常  clientWidth=1000 → 整块板 5,907px
  //       面板 hidden clientWidth=0   → 整块板 52,956px(**9 倍**)
  //   零宽度让每一行都折成极窄的一竖条,文档被撑到 9 倍高。
  //   ⇒ 这一刻读到的 `scrollY` / `scrollHeight` **描述的是另一个世界**:
  //     他在 52,956px 那版里的位置,换算到 5,907px 那版毫无意义。
  //   ⇒ 他一展开面板、一往下拉,浏览器才真正回流:文档从 52,956 塌回 5,907,
  //     滚动位置被夹断、整页重排 —— 那个「白色区域」就是这次重排的中间态。
  //
  //   ⚠⚠ 最该记的一条:**这条判据本机规则里早就写着**
  //     (`status-board.md`:「后台标签 `clientWidth===0` ⇒ 整次读数作废」),
  //     **而 kit 一处都没实现。** 判据写下来只防传播,不防产生 —— 要防产生只能落成代码。
  //
  //   ⇒ 修法是 fail-closed,和本仓到处在用的那条一样:**读不到就什么都别做。**
  //     量不准的时候,既不 reload、也不存滚动位置、也不恢复滚动位置。
  // ⭐ #白屏探针(总控 2026-09-01 记账:装好之前任何一方不许写「已修」)。
  //   我们修了三个已证实存在的失效模式,但**没有证据它们就是负责人撞到的那个** ——
  //   三条线都没亲眼见过白块。这个探针的用途只有一个:**他下次撞到时,那一刻前后的
  //   布局与决策留在盘上**,可以查数据而不是再猜一轮。
  //   ⚠ 纪律:零 UI、零网络、零行为改变;localStorage 每一步 try/catch(某些上下文连
  //   访问器都会抛);环形缓冲封顶,绝不无限涨。读法:出事后在那个标签页里读
  //   localStorage 的 `status-board-board-probe:<板名>`,或直接 `window.__boardProbe()`。
  var PROBE_KEY = 'status-board-board-probe:' + SLUG;
  function probeSnap() {
    var d = document.documentElement;
    return { w: d.clientWidth, h: d.clientHeight, dh: d.scrollHeight,
             y: Math.round(window.scrollY), hid: document.hidden ? 1 : 0 };
  }
  function probe(ev, extra) {
    try {
      var log = [];
      try { log = JSON.parse(localStorage.getItem(PROBE_KEY) || '[]'); } catch (e) {}
      if (!Array.isArray(log)) log = [];
      var rec = { t: Date.now(), ev: ev, s: probeSnap() };
      if (extra) rec.x = extra;
      log.push(rec);
      if (log.length > 80) log = log.slice(log.length - 80);   // 环形封顶
      localStorage.setItem(PROBE_KEY, JSON.stringify(log));
    } catch (e) { /* 探针绝不打穿板 */ }
  }
  try { window.__boardProbe = function () {
    try { return JSON.parse(localStorage.getItem(PROBE_KEY) || '[]'); } catch (e) { return []; }
  }; } catch (e) {}
  probe('load', { gen: (document.querySelector('[data-gen]') || { getAttribute: function(){return null;} }).getAttribute('data-gen') });
  document.addEventListener('visibilitychange', function () { probe(document.hidden ? 'hide' : 'show'); });

  function layoutUsable() {
    var d = document.documentElement;
    // 零宽度 ⇒ 此刻任何基于布局的判断都是错的(scrollY / scrollHeight 全部作废)。
    // ⚠⚠ 2026-08-31 订正:这里原本写「零宽度 = 面板收起/标签在后台」——**「面板收起」那半已被证伪**。
    //   记忆助手 v2.4 与 设计系统 v2.6 各自独立实测:面板 hidden 时 clientWidth = 908,scrollHeight 一点没涨。
    //   量到 0 的那个标签页是 `tabs_create` 出来、**从没 front 过的后台标签** —— 那是**另一个态**。
    //   ⇒ **零宽度确实会发生(后台标签),但它不等于「面板收起」。** 别照旧口径排查。
    //   (status-board.md:688 早就写着「0 和 非 0 两个方向都判不了 hidden」。)
    return d.clientWidth > 0 && d.clientHeight > 0;
  }

  function foldKey(x, i) {
    if (x.dataset && x.dataset.foldId) return 'id:' + x.dataset.foldId;
    var sm = x.querySelector('summary');
    var t = sm ? (sm.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
    return t ? 'sum:' + t : 'idx:' + i;
  }
  function save() {
    // ⛔ 布局退化时存下来的 y 属于「9 倍高那一版」,回到正常布局就是个错的位置。
    //    宁可保留上一次的可信值,也不要用一个假值覆盖它。
    if (!layoutUsable()) return;
    var anc = null;   // 1020 晚:视口顶上第一张卡 / 第一行(带 data-ack 的)和它离视口顶的距离 —— 换上新内容后按它对回去
    try { var cs = document.querySelectorAll('.crow[data-ack], .card[data-ack]');
      for (var ci = 0; ci < cs.length; ci++) { var rc = cs[ci].getBoundingClientRect(); if (rc.height && rc.bottom > 0) { anc = { k: cs[ci].getAttribute('data-ack'), t: Math.round(rc.top) }; break; } } } catch (e) {}
    try { sessionStorage.setItem(KEY, JSON.stringify({
      y: window.scrollY, a: anc,
      // ⛔ 2026-09-02 总控 v6.0 实撞:原来按**序号**存开合;生成块(queue/done)一变 details 的数量或顺序,
      //    「第 0 个是开的」这份记忆就套到别的块上 —— 「做完」块 59 行全展开而 summary 写着「展开看」。
      //    改成按稳定 key:data-fold-id > summary 文字 > 序号兜底(只有前两者都没有才退到序号)。
      d: (function(){ var o = {}; document.querySelectorAll('details').forEach(function (x,i){
            o[foldKey(x,i)] = !!x.open; }); return o; })()
    })); } catch (e) {}
  }
  try {
    var st = JSON.parse(sessionStorage.getItem(KEY) || '{}');
    // 旧格式(数组)直接丢弃 —— 按序号恢复正是那个 bug;宁可这一次不恢复,也不要恢复错的。
    if (st.d && !Array.isArray(st.d)) document.querySelectorAll('details').forEach(function (x,i){ if (st.d[foldKey(x,i)]) x.open = true; });
    if (st.y && layoutUsable()) window.scrollTo(0, st.y);  // ⛔ 零宽度布局里恢复 = 跳到一个不存在的位置
    if (st.a && st.a.k) {
      // ⚠ 浏览器 reload 后会自己把滚动高度还原成旧值,而且是在 load 之后 —— 不关掉它,下面对好的位置会被它盖回去(1020 晚实测:卡往下错了 356px)
      try { history.scrollRestoration = 'manual'; } catch (e) {}
      var reAnchor = function () { try {     // 等本脚本把首屏 / 折叠都画完再对(它们会挪动下面的内容)
        if (!layoutUsable()) return;
        var el = null; document.querySelectorAll('[data-ack]').forEach(function (x) { if (!el && x.getAttribute('data-ack') === st.a.k && x.getBoundingClientRect().height) el = x; });
        if (el) window.scrollBy(0, Math.round(el.getBoundingClientRect().top - st.a.t));
      } catch (e) {} };
      setTimeout(reAnchor, 0); window.addEventListener('load', function () { requestAnimationFrame(reAnchor); });
    }
  } catch (e) {}
  // ⭐ 1029 负责人(经示例-选品 v2.9):「我从 100 瓦磁吸充电线这个口子进去的方案板,我回来的时候我应该也回到我从哪里进去的地方,但是结果它会回到状态板的最上面」
  //   原来只在自动刷新前存位置;他点卡上的入口离开板时没存 ⇒ 回来落在板顶。⇒ 点进方案页那一刻存下,锚点就是他点的那张卡;离开页面时也存一次。
  document.addEventListener('click', function (e) { try {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || !/\/proposals\//.test(a.getAttribute('href') || '')) return;
    save();
    var cd = a.closest('[data-ack]');
    if (!cd) return;
    var st2 = JSON.parse(sessionStorage.getItem(KEY) || '{}');
    st2.a = { k: cd.getAttribute('data-ack'), t: Math.round(cd.getBoundingClientRect().top) };
    sessionStorage.setItem(KEY, JSON.stringify(st2));
  } catch (err) {} }, true);
  window.addEventListener('pagehide', function () { try { save(); } catch (e) {} });

  var loadedAt = Date.now(), lastAct = Date.now(), lastInputAt = 0, composingNow = false;
  ['mousemove','scroll','keydown','click','touchstart'].forEach(function (e) {
    window.addEventListener(e, function(){ lastAct = Date.now(); }, { passive:true });
  });
  ['input','beforeinput','change'].forEach(function (e) {
    document.addEventListener(e, function(){ var n = Date.now(); lastAct = n; lastInputAt = n; }, { capture:true, passive:true });
  });
  document.addEventListener('compositionstart', function(){ var n = Date.now(); composingNow = true; lastAct = n; lastInputAt = n; }, true);
  document.addEventListener('compositionupdate', function(){ var n = Date.now(); composingNow = true; lastAct = n; lastInputAt = n; }, true);
  document.addEventListener('compositionend', function(){ var n = Date.now(); composingNow = false; lastAct = n; lastInputAt = n; }, true);
  // ⛔⛔ 2026-08-28:这里原来是**无条件 `location.reload()`**,负责人亲自撞到并定性「比较严重」。
  //   他的原话:「我在状态板里**上下滑动**的时候,它会把上方的一个白色区域**拉下来挡住所有内容**……
  //   它根本没有往下滑,它直接拉下来一个东西遮住了一半。」
  //
  //   根因(CI 线定位到行,iOS 线复核确认):`visibilitychange` 那条**没有活动保护**。
  //   他切回板那个标签页的瞬间,只要加载超过 15 秒就**立刻 reload**;
  //   而他切回来的第一个动作正是滚动 ⇒ reload 撞上滚动 ⇒ 屏幕上是「旧内容还在、新内容在画」的中间态。
  //   上面第 47 行的滚动位置恢复(`scrollTo`)会让它再跳一下,观感更糟。
  //   ⚠ 定时那条**本来就是安全的** —— `lastAct` 把 `scroll` 算了进去,滚动会把闲置计时清零。
  //   **只有 visibilitychange 这条漏了同一层保护。**
  //
  // ⭐ 修法不是「加个延迟」,是**先问它到底变没变**:板绝大多数时候没变,
  //   他切回来就不该有任何抖动。`data-gen` 是机器在每次 touch 时更新的,正好当指纹,
  //   而且 lint 已经强制它必须跟着内容走。
  function headSnapshot(doc) {
    if (!doc || !doc.querySelector) return '';
    var parts = [];
    var eye = doc.querySelector('header.head .eyebrow');
    if (eye) parts.push('eye:' + (eye.getAttribute('data-head-ok') || '') + ':' + eye.innerHTML);
    var h1 = doc.querySelector('header.head h1');
    if (h1) parts.push('h1:' + h1.innerHTML);
    var fr = doc.querySelector('#freshness') || doc.querySelector('[data-gen]');
    if (fr) {
      var fc = fr.cloneNode(true);
      var ag = fc.querySelector('#age'); if (ag) ag.textContent = '';
      Array.prototype.forEach.call(fc.querySelectorAll('.data-through'), function (n) { n.remove(); });
      parts.push('fr:' + (fr.getAttribute('data-gen') || '') + ':' + (fr.getAttribute('data-note-gen') || '') + ':' + (fr.getAttribute('data-genhash') || '') + ':' + fc.innerHTML);
    }
    var ns = doc.querySelector('.northstar') || doc.querySelector('.north');
    if (ns) {
      var nc = ns.cloneNode(true);
      Array.prototype.forEach.call(nc.querySelectorAll('.stale-head-badge'), function (n) { n.remove(); });
      parts.push('ns:' + (ns.getAttribute('data-dir-fp') || '') + ':' + (ns.getAttribute('data-dir-at') || '') + ':' + nc.innerHTML);
    }
    var say = doc.querySelector('.wrap > p.say');
    if (say) parts.push('say:' + say.innerHTML);
    return parts.join('\n');
  }
  function currentKitHash(doc) {
    var sc = (doc || document).querySelector('script[data-board-kit]');
    return sc ? String(sc.getAttribute('data-board-kit') || '') : '';
  }
  function findYoursZone(doc) {
    if (!doc || !doc.querySelector) return null;
    var z = doc.getElementById(['zone-', '要你的'].join(''));
    if (z) return z;
    var zones = doc.querySelectorAll('.zone');
    for (var i = 0; i < zones.length; i++) {
      var h = zones[i].querySelector('h2');
      if (h && (h.textContent || '').indexOf('要你的') >= 0) return zones[i];
    }
    return null;
  }
  function isYoursSourceCard(cd) {
    if (!cd || !cd.getAttribute) return false;
    var ack = cd.getAttribute('data-ack') || '';
    if (!ack) return false;
    if (cd.parentNode && cd.parentNode.closest && cd.parentNode.closest('.card')) return false;
    if (cd.hasAttribute('data-proj-from') || cd.hasAttribute('data-proj-page')) return false;
    if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(ack)) return false;
    if (/^(yours-empty|queue-generated)/.test(ack)) return false;
    var machine = false;
    Array.prototype.forEach.call(cd.querySelectorAll('.chips .chip'), function (c) {
      if (/机器生成/.test(c.textContent || '')) machine = true;
    });
    if (machine) return false;
    if (typeof isYoursPlaceholder === 'function' && isYoursPlaceholder(cd)) return false;
    return true;
  }
  function collectYoursSourceCards(doc) {
    var zy = findYoursZone(doc);
    if (!zy || !zy.parentNode) return [];
    var out = [];
    for (var el = zy.nextElementSibling; el; el = el.nextElementSibling) {
      if (el.classList && (el.classList.contains('zone') || el.classList.contains('foot') || el.classList.contains('northstar'))) break;
      if (el.id === 'peers' || el.id === 'refresh-badge' || el.id === 'board-toc' || el.id === 'doing-top') break;
      if (el.tagName === 'ARTICLE' && el.classList.contains('card')) {
        if (isYoursSourceCard(el)) out.push(el);
      } else if (el.classList && (el.classList.contains('acc-grp') || el.classList.contains('chase-grp'))) {
        Array.prototype.forEach.call(el.querySelectorAll('article.card[data-ack]'), function (cd) {
          if (isYoursSourceCard(cd)) out.push(cd);
        });
      }
    }
    return out;
  }
  function cardRawFp(cd) {
    if (!cd) return '';
    var attrs = ['data-ack', 'data-since', 'data-accept', 'data-done-state', 'data-left', 'data-asked', 'data-drop', 'data-small', 'data-accept-rows', 'data-accept-url', 'data-accept-check', 'data-accept-fmt']
      .map(function (k) { return k + '=' + (cd.getAttribute(k) || ''); }).join('|');
    return attrs + '::' + (cd.innerHTML || '').replace(/\s+/g, ' ').trim();
  }
  function rawCardsSnapshot(doc, markEl) {
    if (!doc || !doc.querySelector) return '';
    var parts = collectYoursSourceCards(doc).map(function (cd) {
      var fp = cardRawFp(cd);
      if (markEl && !cd.hasAttribute('data-live-raw-fp')) cd.setAttribute('data-live-raw-fp', fp);
      return (cd.getAttribute('data-ack') || '') + ':' + fp;
    });
    var passed = Array.prototype.map.call(doc.querySelectorAll('[data-passed-at]'), function (el) {
      return 'p:' + (el.getAttribute('data-passed-at') || '') + ':' + (el.textContent || '').replace(/\s+/g, ' ').trim();
    });
    return parts.concat(passed).join('\n');
  }
  function rowSnapshot(doc) {
    var rows = Array.from(doc.querySelectorAll('.crow[data-status], [data-row-alerts], [data-codex-owner], [data-first-screen-waits], [data-chat-watch-health]'), function (r) { return r.outerHTML; }).join('\n');
    var head = headSnapshot(doc);
    return head ? rows + '\n' + head : rows;
  }
  function currentGen(){
    var e = document.querySelector('[data-gen]');
    return e ? e.getAttribute('data-gen') + ':' + (e.getAttribute('data-note-gen') || '') : null;
  }
  // 有更新但此刻不宜换 ⇒ 记一笔,停手后自动换上(1020 晚起不再摆按钮)。
  // ⚠ 幂等:重复调用不会长出第二条。
  // ⭐⭐ 1020 晚 负责人:「既然每次都自动刷新中,那这玩意不就是白费吗?假设我有自动刷新,我就不应该要去点」
  //   ⇒ 不再摆刷新按钮等他点:记一笔「有更新」,通过下面的活动、布局和答卡检查后自己换上,
  //     换上前存滚动位置 + 视口顶上那张卡 / 那一行,换上后对回去(不是只回到同一个像素高度 —— 内容变了,像素会错位)。
  //   ⚠ 8/28 那块「白色区域拉下来挡住内容」是 reload 撞上他正在滚 —— 停手 4 秒这道闸就是为它留的,比原来的 1.5 秒宽。
  // 依据: 0c6ad940e 将闲置判定改为4秒，停手且未编辑输入框时自动换上更新。
  var updPending = false, kitUpdatePending = false, kitPendingHash = '', UPD_IDLE = 4000;
  var KIT_IDLE_MS = 60000, KIT_INPUT_GUARD_MS = 10000;
  var KIT_RELOAD_KEY = KEY + ':kit-reload', KIT_RELOAD_COOLDOWN_MS = 300000;
  var kitReloadMem = null, kitNewWin = null, kitOpenAt = 0, KIT_OPEN_COOLDOWN_MS = 1500;
  // ⭐ 1212 负责人原话「这个状态板老是不刷新…你那个自动刷新到底在干什么」:
  //   原设计靠「面板收起 ⇒ document.hidden」走后台换新;12-12 21:4x 在真面板上量到:面板收起时 visibilityState 仍是 visible、
  //   宽 674 照常 ⇒ 后台那条不走;他滚过 120px 后收起面板 ⇒ 前台那条只出提示 ⇒ 板一直冻着。
  //   页面没焦点(他在聊天框 / 别的程序)且一分钟没有任何鼠标、键盘、滚动 ⇒ 没人在看,当后台换新(换前照存位置、换后对回那张卡)。
  // 否过什么、为什么:只放宽 scrollY 阈值 —— 他正滚着读时照样会被打断;只看 hasFocus —— 滚轮读板不拿焦点,会在他读时换页。
  var AWAY_MS = 60000;
  function awayNow(now) {
    var t = now || Date.now();
    return !document.hidden && !document.hasFocus() && t - lastAct > AWAY_MS;
  }
  function editingNow() {
    var a = document.activeElement;
    return !!(a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !/^(button|checkbox|radio|submit)$/i.test(a.type || '')) || a.isContentEditable));
  }
  function voiceOrInputBusy(now) {
    var t = now || Date.now();
    return !!(composingNow || editingNow() || (lastInputAt && t - lastInputAt < KIT_INPUT_GUARD_MS));
  }
  // 否过什么、为什么：只看焦点或停手时长会漏掉跨卡选项和已离焦的草稿。
  // 12-05 示例业务基建 22:24:40 / 22:26:56 的 pending 探针还显示滚动位置 5180 / 9316，
  // 提示后的重试也得检查滚动位置。面板隐藏仍可能留着草稿，后台路径也共用答卡闸。
  function answeringNow() {
    return (ANS_CARDS || []).some(function (rec) {
      if (rec.saving || rec.clearDraft || rec.submitting || rec.submitError || rec.linkDraft || rec.linkSaving || rec.conflict || rec.draftStorageFailure || rec.lastSaveFailed || rec.retryInput || rec.queued || rec.draftNeedsClick || rec.dirtyAt || rec.tm) return true;
      var choice = rec.pick || '', note = (rec.note && rec.note.value ? rec.note.value : '').trim();
      if (rec.small && typeof smallExcept === 'function' && smallExcept(rec).length) {
        var efS = ansEff(rec), aS = efS && efS.a;
        if (!aS || !ansCounted(aS)) return true;
      }
      if (ansSig(choice, note) === rec.skip) return false;
      // ⭐ 1212 负责人原话「这个状态板老是不刷新…你那个自动刷新到底在干什么」:原来判 !ansSubbed —— 只点选项、靠停手到点自动交的卡
      //   (近 7 天 37.7% 的回答这样交)永远算「还在答」,整块板前后台都不再自动刷新,直到那条线读走或他手动刷。到点就算交了(ansCounted),不再挡刷新。
      var ef = ansEff(rec), a = ef && ef.a, pending = a && !ansCounted(a) && !a.copied;
      if (!choice && !note) return !!(rec.localEdit && pending);
      return !a || pending || choice !== (a.choice || '') || note !== String(a.note || '').trim();
    });
  }
  function kitOffboardUnsafe() {
    try {
      if (document.querySelector('[data-offboard-drafts][data-offboard-pending="1"]')) return true;
      var ob = document.querySelector('[data-offboard-drafts]');
      if (ob && document.activeElement && ob.contains(document.activeElement)) return true;
    } catch (e) {}
    return false;
  }
  function kitReadReloadAttempt() {
    try {
      var raw = sessionStorage.getItem(KIT_RELOAD_KEY);
      if (raw) { var p = JSON.parse(raw); if (p && typeof p === 'object') return p; }
    } catch (e) {}
    return kitReloadMem;
  }
  function kitRecordReloadAttempt(curKit, nextKit, now) {
    var rec = { from: curKit || '', to: nextKit || '', at: now || Date.now() };
    kitReloadMem = rec;
    try { sessionStorage.setItem(KIT_RELOAD_KEY, JSON.stringify(rec)); } catch (e) {}
  }
  function kitReloadLoopBlocked(curKit, nextKit, now) {
    var t = now || Date.now(), rec = kitReadReloadAttempt();
    if (!rec || !curKit) return false;
    return rec.from === curKit && (!nextKit || !rec.to || rec.to === nextKit) && (t - (+rec.at || 0)) < KIT_RELOAD_COOLDOWN_MS;
  }
  function kitBlockReason(now) {
    var t = now || Date.now();
    if (!layoutUsable()) return 'layout';
    if (voiceOrInputBusy(t)) return 'input';
    var cards = ANS_CARDS || [];
    for (var i = 0; i < cards.length; i++) {
      var rec = cards[i];
      if (rec.draftStorageFailure || rec.lastSaveFailed || rec.dirtyAt || rec.tm) return 'storage';
      if (rec.saving || rec.submitting || rec.submitError || rec.linkSaving || rec.linkDraft || rec.clearDraft || rec.retryInput || rec.conflict) return 'pending-send';
    }
    if (answeringNow() || kitOffboardUnsafe()) return 'draft';
    if (kitReloadLoopBlocked(currentKitHash(document), kitPendingHash, t)) return 'loop';
    return '';
  }
  function openNewVersionTab() {
    var now = Date.now();
    if (kitNewWin && !kitNewWin.closed) {
      try { kitNewWin.focus(); } catch (e) {}
      return { ok: true, reused: true };
    }
    if (now - kitOpenAt < KIT_OPEN_COOLDOWN_MS) return { ok: false, throttled: true };
    kitOpenAt = now;
    var targetName = 'status-board-board-latest-' + String(SLUG || 'board').replace(/[^a-zA-Z0-9_-]/g, '_');
    var url = paneUrl(location.href, PANE_S);
    var w = null;
    try { w = window.open(url, targetName); } catch (e) { w = null; }
    if (w) {
      kitNewWin = w;
      try { w.focus(); } catch (e) {}
      return { ok: true, reused: false, url: url, target: targetName };
    }
    var rt = document.getElementById('refresh-text');
    if (rt) rt.title = '弹窗被拦截，已保留原页未刷新；请手动新开标签访问本页';
    return { ok: false, blocked: true, url: url, target: targetName };
  }
  function paintKitUpgradeBadge() {
    var rt = document.getElementById('refresh-text');
    var rb = rt && rt.closest ? rt.closest('#refresh-badge') : null;
    if (!rb) return;
    var btn = rb.querySelector ? rb.querySelector('.kit-open-new') : null;
    if (!kitUpdatePending) {
      rb.classList.remove('kit-upgrade-ready');
      if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
      return;
    }
    rb.classList.add('kit-upgrade-ready');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.classList.add('kit-open-new');
      btn.textContent = '打开新版';
      btn.title = '保留当前页不丢草稿，在新标签打开新版';
      btn.setAttribute('aria-label', '保留当前页并在新标签打开新版');
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var res = openNewVersionTab();
        if (res && res.blocked) btn.textContent = '弹窗被拦·请手动新开';
      });
      rb.appendChild(btn);
    }
  }
  function canAutoSwitchKit(now) {
    var t = now || Date.now();
    if (!kitUpdatePending) return '';
    if (kitBlockReason(t)) return '';
    if (document.hidden) return 'kit-bg';
    if (awayNow(t)) return 'kit-away';
    if (!document.hidden && (t - lastAct >= KIT_IDLE_MS)) return 'kit-idle';
    return '';
  }
  function tryAutoSwitchKit(now) {
    var t = now || Date.now();
    var m = canAutoSwitchKit(t);
    if (!m) { paintKitUpgradeBadge(); return false; }
    kitRecordReloadAttempt(currentKitHash(document), kitPendingHash, t);
    kitUpdatePending = false;
    probe('reload', { m: m });
    save();
    location.reload();
    return true;
  }
  setInterval(function () {
    if (!updPending || document.hidden) return;
    showUpdateHint();
    if (answeringNow() || !layoutUsable() || voiceOrInputBusy() || (!awayNow() && (window.scrollY > 120 || Date.now() - lastAct < UPD_IDLE))) return;
    updPending = false; probe('reload', { m: 'pending' }); save(); location.reload();
  }, 1000);
  function showUpdateHint(){
    updPending = true;
    var rt = document.getElementById('refresh-text');
    var label = answeringNow() ? '有更新 · 你答完这张就换上'
      : window.scrollY > 120 ? '有更新 · 回到顶部就自动换上' : '有更新 · 你停手几秒就自动换上';
    if (rt && rt.textContent !== label) rt.textContent = label;
    var rb = rt && rt.closest ? rt.closest('#refresh-badge') : null; if (rb) rb.classList.add('upd-pending');   // 从已有的 refresh-text 往上找,不新增按 id 找的元素(selftest「kit 按 id 找的元素」清单)   // 1203:窄屏平时只露一个点,有更新才露字(见 kit.css #refresh-badge)
  }

  // ⭐⭐ 2026-08-31 第二版修法(第一版的根因被两条线各自实测推翻,见下)。
  //
  // ⛔ 被推翻的那版:我说「面板 hidden ⇒ clientWidth=0 ⇒ 板被撑成 9 倍高」。
  //   记忆助手 v2.4 与 设计系统 v2.6 **各自独立**在确实 hidden 时量到 `clientWidth = 908`、
  //   `scrollHeight` 一点没涨。⇒ 那句是**过度断言**。我量到 0 的那个标签页是
  //   `tabs_create` 出来、**从没 front 过的后台标签** —— 那是另一个态,不是「面板 hidden」。
  //   ⚠ 而 `status-board.md` 就写着「`0` 和非 `0` 两个方向都判不了 hidden」,我读过却没拿它对结论。
  //   (`layoutUsable()` 那道闸**留着** —— 真为 0 时读数确实该作废;但它**不是**白屏的根因。)
  //
  // ⭐ 站得住的那个假设,它不需要任何退化布局:
  //   他**刚展开面板**那一刻 ⇒ `visibilitychange` 触发 ⇒ 页面加载于一小时前、他也很久没碰
  //   ⇒ 前两道闸全过 ⇒ 指纹**确实变了**(写板那一棒一轮 touch 好几次)
  //   ⇒ 于是走到最后一道:`scrollY > 120`?**他刚打开,当然在顶部** ⇒ 判成「这一刻打断不了什么」
  //   ⇒ **整页 reload** ⇒ 而他打开面板后的第一个动作正是**往下拉** ⇒ 撞上重排中间态 = 那个白块。
  //
  // 🔑 **错的是那个假设本身**:8/30 写的是「在顶部 = 他还没开始读 = 打断不了什么」。
  //   **可「在顶部」同时也意味着「他刚到、正要开始拉」** —— 而那恰恰是最不能打断的一刻。
  //   ⇒ 修法不是再调阈值,是**把「他刚回到这一页」这条路上的自动 reload 整个去掉**:
  //     他人就在屏幕前,提示条就在他眼前,**什么时候刷新交给他**。新鲜度一点没丢。
  //   ⚠ 定时那条(可见 + 连续 60 秒没动)**保留** —— 那是「他确实在、确实闲着」,与本场景不同。
  // ⭐⭐ 2026-08-31 第三版。**第二版把「白闪」换成了「板是旧的」,而那个更糟。**
  //   设计系统 v2.6 交接前捞出来的:负责人同日仍说过「感觉状态板腐烂了」,
  //   经查是**面板收起期间自动刷新整条不跑** —— 他打开看到的是冻结画面。
  //   ⇒ 而我的第二版让它更严重:定时那条本来就要求 `!document.hidden`(收起时零刷新),
  //     我又把「刚展开面板」那条改成了「绝不 reload,只亮提示」
  //     ⇒ **收起时不更新、打开时也不更新**,只剩一个要他点的按钮。
  //   ⛔ 而「让他多点一下」正是本文件明令的反模式(「多一步就等于没有」),
  //     并且直接违反地基那条:「**腐烂的板比聊天更糟:它看起来是最新的、实际是旧的**」。
  //
  // 🔑 正解不是在「闪」和「旧」之间选,是**换一个刷新的时机**:
  //   **在他看不见的时候刷。** 看不见就不可能看到闪;而他打开时已经是新的,
  //   于是「刚展开面板」那条路**根本不需要 reload** —— 两个病同时没了。
  //
  // mode: 'auto'       定时 + 页面可见 + 他闲着 —— 照旧,按位置分流
  //       'hint-only'  他刚展开面板 —— 绝不打断,只亮提示(理论上已无内容可提示)
  //       'background' 面板收起,**他看不见** —— 直接换掉,没有观众就没有打断
  function syncYoursCards(newDoc, activeEl) {
    var zyLive = findYoursZone(document);
    var zyNew = findYoursZone(newDoc);
    if (!zyLive || !zyLive.parentNode || !zyNew) return { ok: false, changed: false, restoreFocus: null };
    var zh = zyLive.querySelector('h2');
    var zoneName = (zh && zh.textContent) || '要你的';
    var newCards = collectYoursSourceCards(newDoc);
    var curCards = collectYoursSourceCards(document);
    var newMap = Object.create(null);
    newCards.forEach(function (nc) {
      var ack = nc.getAttribute('data-ack');
      if (ack) newMap[ack] = nc;
    });
    var curMap = Object.create(null);
    curCards.forEach(function (cc) {
      var ack = cc.getAttribute('data-ack');
      if (ack) curMap[ack] = cc;
    });
    var recByCard = new Map();
    (ANS_CARDS || []).forEach(function (r) { if (r && r.cd) recByCard.set(r.cd, r); });

    var changed = false;
    var addedRecs = [];
    var restoreInputs = [];
    var restoreFocus = null;

    var initStatusGlyphs = function (cd) {
      cd.querySelectorAll('.crow[data-status] > .mk').forEach(function (mk) {
        var st = mk.parentNode.getAttribute('data-status');
        if (st === 'blocked') st = 'doing';
        if (typeof GLYPH_ALL === 'object' && GLYPH_ALL[st]) {
          mk.textContent = GLYPH_ALL[st];
          if (typeof MKCLS === 'object' && MKCLS[st]) mk.classList.add(MKCLS[st]);
        }
      });
    };

    // 1. 撤卡：当前有但新版已撤走/处理完的卡
    curCards.forEach(function (cc) {
      var ack = cc.getAttribute('data-ack');
      if (!ack || newMap[ack]) return;
      var rec = recByCard.get(cc);
      if (rec) {
        try { if (rec.tm) clearTimeout(rec.tm); } catch (_) {}
        try {
          var savedHere = typeof ANS_DRAFTS === 'object' && ANS_DRAFTS && ANS_DRAFTS[rec.id];
          var verifiedRemoved = savedHere && rec.note && draftVersionsMatch({choice:rec.pick || '', note:rec.note.value}, savedHere, false);
          var canSaveRemoved = (typeof ansCardIdentityOk !== 'function' || ansCardIdentityOk(rec))
            && (verifiedRemoved || rec.localEdit || (rec.localRev || 0) > 0);
          if (canSaveRemoved && !ansConfirmedOnServer(rec) && ((rec.note && rec.note.value.trim()) || rec.pick)) draftSet(rec);
        } catch (_) {}
        var idx = ANS_CARDS.indexOf(rec);
        if (idx >= 0) ANS_CARDS.splice(idx, 1);
      }
      zoneOf.delete(cc);
      cc.remove();
      changed = true;
    });

    // 2. 既有卡更新 / 换内容 / partial 升级 + 新增卡插入
    var insertAnchor = zyLive;
    newCards.forEach(function (nc) {
      var ack = nc.getAttribute('data-ack');
      if (!ack) return;
      var newFp = cardRawFp(nc);
      var cc = curMap[ack];
      if (cc) {
        var oldFp = cc.getAttribute('data-live-raw-fp') || '';
        if (oldFp && oldFp === newFp) {
          if (cc.parentNode === zyLive.parentNode) insertAnchor = cc;
          return;
        }
        // 新旧均为 partial 卡：原位更新属性和正文
        if (isPartialProgressInDoc(nc) && cc.classList.contains('partial-src-card')) {
          Array.prototype.slice.call(cc.attributes).forEach(function (a) {
            if (/^data-/.test(a.name) && a.name !== 'data-partial-moved' && a.name !== 'data-live-raw-fp' && !nc.hasAttribute(a.name)) cc.removeAttribute(a.name);
          });
          Array.prototype.slice.call(nc.attributes).forEach(function (a) {
            if (/^data-/.test(a.name)) cc.setAttribute(a.name, a.value);
          });
          var nb = nc.querySelector('.body'), cb = cc.querySelector('.body');
          if (nb && cb && cb.innerHTML !== nb.innerHTML) cb.innerHTML = nb.innerHTML;
          cc.setAttribute('data-live-raw-fp', newFp);
          if (cc.parentNode === zyLive.parentNode) insertAnchor = cc;
          changed = true;
          return;
        }
        // 卡结构/类型/正文有实质变化（含 partial 升级为正式验收卡或同 ack 卡更新）
        var oldRec = recByCard.get(cc);
        var saved = null;
        if (oldRec) {
          var noteEl = oldRec.note;
          var wasFocused = !!(noteEl && activeEl === noteEl);
          var sStart = null, sEnd = null;
          if (wasFocused) {
            try { sStart = noteEl.selectionStart; sEnd = noteEl.selectionEnd; } catch (_) {}
          }
          var oldIdOk = typeof ansCardIdentityOk !== 'function' || ansCardIdentityOk(oldRec);
          var oldTouched = !!(oldRec.localEdit || wasFocused || (oldRec.localRev || 0) > 0);
          if (oldIdOk && oldTouched && ((noteEl && noteEl.value.trim()) || oldRec.pick !== undefined || oldRec.localEdit || wasFocused)) {
            saved = {
              id: oldRec.id,
              q: oldRec.q || '',
              pick: oldRec.pick,
              autoOther: !!oldRec.autoOther,
              note: noteEl ? noteEl.value : '',
              localEdit: !!oldRec.localEdit,
              localRev: oldRec.localRev || 0,
              focused: wasFocused,
              selStart: sStart,
              selEnd: sEnd,
            };
          }
          try { if (oldRec.tm) clearTimeout(oldRec.tm); } catch (_) {}
          var rIdx = ANS_CARDS.indexOf(oldRec);
          if (rIdx >= 0) ANS_CARDS.splice(rIdx, 1);
        }
        var replaced = document.importNode(nc, true);
        if (!replaced.id) replaced.id = 'ack-' + ack;
        replaced.setAttribute('data-live-raw-fp', newFp);
        if (cc.parentNode === zyLive.parentNode) {
          zyLive.parentNode.replaceChild(replaced, cc);
          insertAnchor = replaced;
        } else {
          cc.remove();
          zyLive.parentNode.insertBefore(replaced, insertAnchor.nextSibling);
          insertAnchor = replaced;
        }
        zoneOf.delete(cc);
        zoneOf.set(replaced, zoneName);
        initStatusGlyphs(replaced);
        if (saved) restoreInputs.push({ cd: replaced, saved: saved });
        changed = true;
      } else {
        // 新增卡（空->3、2->3、换卡中的新卡、新增 partial 卡）
        var imported = document.importNode(nc, true);
        if (!imported.id) imported.id = 'ack-' + ack;
        imported.setAttribute('data-live-raw-fp', newFp);
        if (typeof LIVE_ARRIVAL_SEQ !== 'undefined' && LIVE_ARRIVAL_SEQ) LIVE_ARRIVAL_SEQ.set(imported, ++LIVE_CARD_SEQ);
        zyLive.parentNode.insertBefore(imported, insertAnchor.nextSibling);
        insertAnchor = imported;
        zoneOf.set(imported, zoneName);
        initStatusGlyphs(imported);
        changed = true;
      }
    });

    // 3. 同步「刚通过」痕迹节点 [data-passed-at]
    var curPassed = Array.prototype.slice.call(document.querySelectorAll('[data-passed-at]'));
    var newPassed = Array.prototype.slice.call(newDoc.querySelectorAll('[data-passed-at]'));
    var passedSig = function (list) {
      return list.map(function (el) { return (el.getAttribute('data-passed-at') || '') + ':' + (el.textContent || '').trim(); }).join('\n');
    };
    if (passedSig(curPassed) !== passedSig(newPassed)) {
      curPassed.forEach(function (el) { el.remove(); });
      newPassed.forEach(function (el) {
        zyLive.parentNode.insertBefore(document.importNode(el, true), insertAnchor.nextSibling);
      });
      changed = true;
    }

    if (changed) {
      // 4. 新插/替换卡走完整幂等增强与事件绑定管线
      try { wrapLongFirstCells(); } catch (_) {}
      try { vzAsks(); } catch (_) {}
      try { vzDropDates(); } catch (_) {}
      try { tameAll(); } catch (_) {}
      try { wireOtextCopy(); } catch (_) {}

      collectYoursSourceCards(document).forEach(function (cd) {
        if (!cd.hasAttribute('data-ans') && ansIsAuthorCard(cd)) {
          cd.setAttribute('data-ans', '1');
          var rec = ansBuild(cd);
          ANS_CARDS.push(rec);
          addedRecs.push(rec);
          for (var i = 0; i < restoreInputs.length; i++) {
            if (restoreInputs[i].cd === cd) {
              var sv = restoreInputs[i].saved;
              if (sv.id && sv.id !== rec.id) break;
              if (sv.q && typeof ansDraftQuestionMatches === 'function' && !ansDraftQuestionMatches(sv.q, rec.q)) {
                if (typeof ansPaintMismatchNotice === 'function') {
                  ansPaintMismatchNotice(rec, { kind: 'sync_question_mismatch', draftQ: sv.q, cardQ: rec.q, choice: sv.pick || '', note: sv.note || '' });
                }
                break;
              }
              if (sv.pick !== undefined) rec.pick = sv.pick;
              rec.autoOther = !!sv.autoOther;
              if (rec.note && sv.note !== undefined) { rec.note.value = sv.note; rec.lastNoteVal = sv.note; }
              rec.localEdit = sv.localEdit;
              rec.localRev = Math.max(rec.localRev || 0, sv.localRev || (sv.localEdit ? 1 : 0));
              ansPaintOpts(rec);
              if (sv.focused && rec.note) {
                restoreFocus = { el: rec.note, selStart: sv.selStart, selEnd: sv.selEnd };
              }
              break;
            }
          }
        }
      });

      // 5. 机器生成的 rows-on-you 随正式卡变化重算，避免已覆盖行残留计数
      try { paintRowYou(true); } catch (_) {}
      try { orderYours(); } catch (_) {}
      try { paintRecentPasses(); } catch (_) {}
      try { paintBlocked(); } catch (_) {}

      if (addedRecs.length) {
        addedRecs.forEach(function (rec) {
          try { ansPaintCard(rec, !!rec.localEdit); } catch (_) {}
        });
        try { ensureAnswerRuntime(); } catch (_) {}
      }
      try { ansDraftRestore(); } catch (_) {}
      try { ansRefresh(); } catch (_) {}

      if (HTTP) {
        ansFetchRemote(ANS_PAGE, function (res) {
          if (!res || res.stale) return;
          if (!res.j || !res.j.answers || typeof res.j.answers !== 'object' || Array.isArray(res.j.answers)) {
            try { ansDraftRestore(undefined, true); } catch (_) {}
            ansRefresh();
            return;
          }
          if (res.j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(res.j.late_followups, ANS_PAGE);
          ansApplyRemoteMap(res.j.answers, undefined, res.j.drafts);
          try { ansDraftRestore(); } catch (_) {}
          ansRefresh();
        });
      }
    }
    return { ok: true, changed: changed, restoreFocus: restoreFocus };
  }
  function applyLiveUpdate(newDoc, newGen, newNoteGen) {
    try {
      if (!newDoc || !document.body) return false;
      var active = document.activeElement;
      var selStart = null, selEnd = null;
      if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
        try { selStart = active.selectionStart; selEnd = active.selectionEnd; } catch (e) {}
      }
      var prevY = window.scrollY;
      var anchorCard = active && active.closest ? active.closest('article.card') : null;
      var prevAnchorTop = (prevY > 2 && anchorCard && anchorCard.getBoundingClientRect) ? anchorCard.getBoundingClientRect().top : null;
      var syncAttrs = function (dst, src) {
        Array.prototype.slice.call(dst.attributes).forEach(function (a) {
          if (/^data-/.test(a.name) && !src.hasAttribute(a.name)) dst.removeAttribute(a.name);
        });
        Array.prototype.slice.call(src.attributes).forEach(function (a) {
          if (/^data-/.test(a.name)) dst.setAttribute(a.name, a.value);
        });
      };
      // 先同步「要你的」卡片区：若结构异常无法安全挂载，提前返回 false，绝不覆写 data-gen
      var cardSync = syncYoursCards(newDoc, active);
      if (!cardSync.ok) return false;
      var newFresh = newDoc.querySelector('#freshness') || newDoc.querySelector('[data-gen]');
      var genEl = document.querySelector('#freshness') || document.querySelector('[data-gen]');
      if (genEl) {
        if (newFresh) {
          syncAttrs(genEl, newFresh);
          if (genEl.innerHTML !== newFresh.innerHTML) genEl.innerHTML = newFresh.innerHTML;
        }
        if (newGen) {
          genEl.setAttribute('data-gen', newGen);
          if (newNoteGen) genEl.setAttribute('data-note-gen', newNoteGen);
          else genEl.removeAttribute('data-note-gen');
        }
      }
      var newEye = newDoc.querySelector('header.head .eyebrow'), curEye = document.querySelector('header.head .eyebrow');
      if (newEye && curEye) {
        syncAttrs(curEye, newEye);
        if (curEye.innerHTML !== newEye.innerHTML) curEye.innerHTML = newEye.innerHTML;
      }
      var newH1 = newDoc.querySelector('header.head h1'), curH1 = document.querySelector('header.head h1');
      if (newH1 && curH1 && curH1.innerHTML !== newH1.innerHTML) curH1.innerHTML = newH1.innerHTML;
      var newNs = newDoc.querySelector('.northstar') || newDoc.querySelector('.north');
      var curNs = document.querySelector('.northstar') || document.querySelector('.north');
      if (newNs && curNs) {
        syncAttrs(curNs, newNs);
        if (curNs.innerHTML !== newNs.innerHTML) curNs.innerHTML = newNs.innerHTML;
      } else if (newNs && !curNs) {
        var curHead = document.querySelector('header.head');
        if (curHead && curHead.parentNode) curHead.parentNode.insertBefore(document.importNode(newNs, true), curHead.nextSibling);
      }
      var newSay = newDoc.querySelector('.wrap > p.say'), curSay = document.querySelector('.wrap > p.say');
      if (newSay && curSay && curSay.innerHTML !== newSay.innerHTML) curSay.innerHTML = newSay.innerHTML;
      ['data-first-screen-waits', 'data-row-alerts', 'data-codex-owner', 'data-chat-watch-health'].forEach(function (attr) {
        var src = newDoc.querySelector('[' + attr + ']'), dst = document.querySelector('[' + attr + ']');
        if (src && dst) dst.setAttribute(attr, src.getAttribute(attr) || '');
      });
      var isLedgerRow = function (r) {
        if (!r || !r.getAttribute) return false;
        if (r.closest && (r.closest('.fsx-blk') || r.closest('.fsx-dg-keep') || r.closest('.fsx-dg-rest'))) return false;
        var cd = r.closest && r.closest('article.card');
        if (cd && cd.querySelector && cd.querySelector('.ans-note, .opts')) return false;
        return true;
      };
      var curMap = Object.create(null), lastHost = null;
      Array.prototype.forEach.call(document.querySelectorAll('.crow[data-ack]'), function (r) {
        if (!isLedgerRow(r)) return;
        var ack = r.getAttribute('data-ack');
        if (ack) { curMap[ack] = r; lastHost = r.parentNode; }
      });
      Array.prototype.forEach.call(newDoc.querySelectorAll('.crow[data-ack]'), function (nr) {
        if (!isLedgerRow(nr)) return;
        var ack = nr.getAttribute('data-ack');
        if (!ack) return;
        var cur = curMap[ack];
        if (cur) {
          Array.prototype.slice.call(cur.attributes).forEach(function (a) {
            if (/^data-/.test(a.name) && !nr.hasAttribute(a.name)) cur.removeAttribute(a.name);
          });
          Array.prototype.slice.call(nr.attributes).forEach(function (a) {
            if (/^data-/.test(a.name) || a.name === 'class') cur.setAttribute(a.name, a.value);
          });
          var ntxt = nr.querySelector('.txt'), ctxt = cur.querySelector('.txt');
          if (ntxt && ctxt && ctxt.innerHTML !== ntxt.innerHTML) ctxt.innerHTML = ntxt.innerHTML;
        } else if (lastHost) {
          lastHost.appendChild(document.importNode(nr, true));
        }
      });
      loadedRows = rowSnapshot(document);
      loadedCardsSig = rawCardsSnapshot(newDoc);
      loadedAt = Date.now();
      updPending = false;
      var rt = document.getElementById('refresh-text');
      if (rt) {
        rt.textContent = kitUpdatePending ? '自动刷新中 · 刚刚更新(新脚本待闲时切换)' : '自动刷新中 · 刚刚更新';
        var rb = rt.closest ? rt.closest('#refresh-badge') : null;
        if (rb) rb.classList.remove('upd-pending');
        paintKitUpgradeBadge();
      }
      clearDead();
      paintAge();
      if (typeof orderYours === 'function') { try { orderYours(); } catch (_) {} }
      if (typeof ansZoneHead === 'function') { try { ansZoneHead(); } catch (_) {} }
      if (typeof paintFirstScreen === 'function') paintFirstScreen();
      if (typeof window.__formatNumberedLists === 'function') window.__formatNumberedLists(document);
      if (typeof window.__hbarRefresh === 'function') { try { window.__hbarRefresh(); } catch (_) {} }
      var focusTarget = cardSync.restoreFocus ? cardSync.restoreFocus.el : active;
      var focusStart = cardSync.restoreFocus ? cardSync.restoreFocus.selStart : selStart;
      var focusEnd = cardSync.restoreFocus ? cardSync.restoreFocus.selEnd : selEnd;
      if (focusTarget && document.contains(focusTarget) && document.activeElement !== focusTarget) {
        try { focusTarget.focus({ preventScroll: true }); } catch (e) { try { focusTarget.focus(); } catch (_) {} }
        if (focusStart !== null && typeof focusTarget.setSelectionRange === 'function') {
          try { focusTarget.setSelectionRange(focusStart, focusEnd); } catch (e) {}
        }
      }
      if (prevY > 2) {
        if (prevAnchorTop !== null && anchorCard && document.contains(anchorCard)) {
          var newTop = anchorCard.getBoundingClientRect().top;
          var delta = newTop - prevAnchorTop;
          if (Math.abs(delta) > 2) {
            try { window.scrollTo(0, Math.max(0, window.scrollY + delta)); } catch (e) {}
          }
        } else if (Math.abs(window.scrollY - prevY) > 2) {
          try { window.scrollTo(0, prevY); } catch (e) {}
        }
      } else if (window.scrollY > 2) {
        try { window.scrollTo(0, 0); } catch (e) {}
      }
      return true;
    } catch (e) {
      return false;
    }
  }
  function reloadIfChanged(ms, mode){
    if (Date.now() - loadedAt < ms) return;
    if (ms > 0 && Date.now() - lastAct < 1500) return;   // 他正在动 —— 再新的内容也不值得在这一刻打断他
    fetch(paneUrl(location.href, PANE_S), { cache: 'no-store' })   // 1110 面板归属:带上本面板的标记,伺服才记得到是哪个会话的面板在看
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (t) {
        var m = t.match(/data-gen="([^"]+)"/);
        if (!m) return;                        // 读不出指纹 ⇒ 什么都不做,别猜
        failStreak = 0;                        // 取到了 ⇒ 服务活着,清掉死活计数
        clearDead();
        // 机器回填有自己的版本，同一秒写两份也能即时看到。
        var notes = t.match(/data-gen="[^"]+" data-note-gen="([0-9a-f]+)"/);
        var curKit = currentKitHash(document);
        var km = t.match(/data-board-kit="([^"]+)"/);
        var newKit = km ? km[1] : '';
        var kitChanged = !!(curKit && newKit && curKit !== newKit);
        var newDoc = new DOMParser().parseFromString(t, 'text/html');
        if (m[1] + ':' + (notes ? notes[1] : '') === currentGen() &&
            rowSnapshot(newDoc) === loadedRows &&
            rawCardsSnapshot(newDoc) === loadedCardsSig && !kitChanged) return;     // ⭐ 没变 ⇒ 不 reload,这是绝大多数情况
        // ⭐ 1214 #cbea / #41ce / #b192:已打开的可见页原位刷新板顶、台账行与「要你的」正式/部分卡片,保留未提交输入、焦点与阅读位置,绝不因没焦点或滚动全量重载
        if (!document.hidden && applyLiveUpdate(newDoc, m[1], notes ? notes[1] : '')) {
          if (kitChanged) {
            kitUpdatePending = true;
            kitPendingHash = newKit;
            var rtKit = document.getElementById('refresh-text');
            if (rtKit) rtKit.textContent = '自动刷新中 · 刚刚更新(新脚本待闲时切换)';
            paintKitUpgradeBadge();
          }
          probe('live', { m: mode });
          return;
        }
        if (Date.now() - lastAct < 1500) return;  // 取回来的这段时间里他动了 ⇒ 让给他
        // ⛔⛔ 2026-08-30:负责人**又**撞到白块(同一句原话:「把上方的一个白色区域拉下来挡住所有内容」)。
        //   ⚠ 上面那道 1500ms 活动保护**没坏** —— 坏的是它守的那个前提。
        //   8/28 的修法基于「板绝大多数时候没变」,而那是一个**关于改板频率的假设,不是不变量**:
        //   总控 v5.6 那一轮 `touch` 跑了 20+ 次(我这一轮也是)⇒ 指纹每次都真的变了
        //   ⇒ 「没变就不 reload」这条捷径**恒不成立**,每次都走到真 reload。
        //   ⚠ 而 1500ms 也不够:**人读板时随时会停超过 1.5 秒**,一停就 reload,
        //     他一恢复滚动就撞上那个中间态。
        //
        // ⭐ 修法按「他在页面的什么位置」分流,而不是再调一个阈值:
        //   · **在顶部**(刚切回来 / 还没开始读)⇒ 照常 reload。**这一刻打断不了什么**,
        //     而它恰好是绝大多数情况 ⇒ 新鲜度一点没丢。
        //   · **已经滚下去了**(正在读)⇒ ⛔ 不 reload,只记一笔、停手后自动换上(1020 晚前是摆一个刷新按钮),
        //     把「什么时候被打断」交回给他。
        //   ⚠ 这样不牺牲新鲜度:提示就在他眼前,而他**正看着这一页**(否则不会滚)。
        //   与「腐烂的板比聊天更糟」不冲突 —— 那条治的是**他不知道板旧了**;这里他知道。
        // ⛔ fail-closed:布局不可信(clientWidth=0,例如从没 front 过的后台标签)时**绝不 reload**。
        //   这一刻 `scrollY` 描述的不是他眼前那一版,拿它判「他在不在顶部」必然判错。⇒ 亮提示,把时机交回给他。
        // ⚠⚠ 订正:这道闸最初是当作「负责人白块 bug 的修复」加的,**那个因果没有证据**。
        //   提出它的那一棒自己收回了:他们「钩住 reload、静置 60 秒、0 次调用」的实验里,
        //   **两个调用点都被 `!document.hidden` 挡着,而他们的标签页全程 hidden**
        //   ⇒ **被测条件根本没成立,那个「0 次」什么都没证明。**(= 「检查总数 0 不是绿」。)
        //   ⇒ **这道闸守的是一个已证实存在的失效模式(clientWidth===0 时读数作废),留着是对的;
        //      但它【不是】「白屏已修」。** 白块的真根因仍未知。
        // 否过什么、为什么：只在 pending 检查草稿会漏掉顶部的直接换页和面板收起后的后台换页。
        var layout = layoutUsable();
        var background = (mode === 'background' && document.hidden) || (mode !== 'hint-only' && awayNow());
        if (kitChanged) {
          kitUpdatePending = true;
          kitPendingHash = newKit;
          if (kitBlockReason(Date.now()) || (!background && (mode === 'hint-only' || window.scrollY > 120))) {
            probe('hint', { m: mode, lu: layout ? 1 : 0, kit: 1 });
            paintKitUpgradeBadge();
            if (!document.hidden) showUpdateHint();
            return;
          }
          kitRecordReloadAttempt(curKit, newKit, Date.now());
          kitUpdatePending = false;
        } else if (answeringNow() || !layout || voiceOrInputBusy() || (!background && (mode === 'hint-only' || window.scrollY > 120))) {
          probe('hint', { m: mode, lu: layout ? 1 : 0 }); showUpdateHint(); return;
        }
        probe('reload', { m: mode });
        save(); location.reload();
      })
      .catch(function () {
        // ⛔ 2026-09-02 改:这里原来是「什么都不做」,理由是「宁可板旧一会,也不要在他滚动时闪一下」。
        //   那条理由只对**偶发一次**成立;连续取不到 = 服务真的没了,而**静默恰好制造了
        //   规则里最怕的那种板:看起来是最新的、实际是旧的**。负责人为此反复报「板崩了」而我们查不到根因。
        //   ⇒ 分流:偶发照旧忍;连续 3 次(≈3 分钟)才亮红条,且**只亮条不 reload**,不打断他。
        failStreak++;
        if (failStreak >= 3) {
          showDead('⚠ 这个板<b>连不上服务</b>了(已连续 ' + failStreak + ' 次取不到)—— 你看到的是旧画面。'
            + '让这条线重新打开它,或直接刷新本页。');
        }
      });
  }
  // ⚠ 面板刚展开时**布局还没回流** —— 立刻读 `scrollY` 拿到的仍是零宽度那版的值。
  //   (同族坑本仓已记两次:`innerWidth` 要等回流、`document.hidden` 的更新有延迟。)
  //   ⇒ 等两帧、且确认布局可用了再判;等不到就这一轮不做,下一轮 60s 定时闸还会来。
  function afterReflow(fn) {
    requestAnimationFrame(function(){ requestAnimationFrame(function(){
      if (layoutUsable()) fn();
    }); });
  }
  document.addEventListener('visibilitychange', function(){
    // ⛔ 第二个参数 = **绝不 reload**。他刚回到这一页,下一个动作就是往下拉;
    //   1214 #b192: 已支持无打断原位同步(含卡区/板顶/台账),切回前台立即同步(ms=0)不跳过。
    if (!document.hidden) afterReflow(function(){ reloadIfChanged(0, 'hint-only'); });
  });
  setInterval(function(){
    if (kitUpdatePending && tryAutoSwitchKit(Date.now())) return;
    if (document.hidden) {
      // ⭐ 面板收起 / 标签在后台 —— **没有观众**,直接刷新。
      //   这一条是整个第三版的关键:他打开面板时看到的就已经是新的。
      //   ⚠ `reloadIfChanged` 里那道「指纹没变就什么都不做」仍在 ⇒ 板没改时零开销,不会空转。
      reloadIfChanged(60000, 'background');
      return;
    }
    if (Date.now() - lastAct > UPD_IDLE) reloadIfChanged(14000, 'auto');   // 1214 #41ce:可见页已改为无打断原位刷新,15s 定时同步板顶与台账(14s 阈值避免定时器毫秒抖动跳过首轮)
  }, 15000);
  try {
    window.__reloadIfChanged = reloadIfChanged;
    window.__kitUpgrade = {
      state: function () {
        return {
          pending: kitUpdatePending,
          pendingHash: kitPendingHash,
          currentHash: currentKitHash(document),
          composingNow: composingNow,
          lastAct: lastAct,
          lastInputAt: lastInputAt,
          blockReason: kitBlockReason(Date.now())
        };
      },
      blockReason: kitBlockReason,
      canAutoSwitch: canAutoSwitchKit,
      tryAutoSwitch: tryAutoSwitchKit,
      openNewVersion: openNewVersionTab,
      paintBadge: paintKitUpgradeBadge
    };
  } catch (e) {}

  // ⭐⭐⭐ 0918 负责人两句原话,这一段同时回答它们:
  //   「**开板第一屏给我看什么?肯定是给我看当前还有什么事项要做。你先告诉我我要做什么,
  //     这样我可以快速给你回复。**」
  //   「**尤其是那些被卡住的事情,不管是被我卡住,还是被别的线或者其他事情卡住…这种事情一定要
  //     前置放在最前面告诉我:这个事情现在被卡住了,需要我做什么。这件事一定要放最前面。**」
  //
  //   ⇒ 两件事:① 区顺序固定成「要你的 → 主线任务 → 你交代的 → 排队中的活」;
  //           ② 板顶合成一块「卡着的」,一行一句,卡在他的排最前。
  //   ⛔ **做在 kit 里,不写进规则文档**(负责人同日:「最重要的事情还是不要让规则腐烂」)——
  //     各线不需要知道,也不可能不遵守。
  var ZONE_ORDER = ['要你的', '主线任务', '你交代的', '排队中的活'];
  function zoneGroups() {
    var wrap = document.querySelector('.wrap'); if (!wrap) return [];
    var groups = [], cur = null;
    Array.prototype.forEach.call(wrap.children, function (el) {
      if (el.classList && el.classList.contains('zone')) { cur = { zone: el, nodes: [el] }; groups.push(cur); return; }
      // kit 自己的尾巴不属于任何区 —— 搬区的时候别把它们一起卷走
      if (!cur || el.id === 'peers' || el.id === 'refresh-badge' || el.id === 'board-toc' || el.id === 'doing-top'
          || (el.classList && (el.classList.contains('foot') || el.classList.contains('northstar')))) { cur = null; return; }
      cur.nodes.push(el);
    });
    return groups;
  }
  function orderZones() {
    var gs = zoneGroups(); if (gs.length < 2) return;
    function rank(g) {
      var h = g.zone.querySelector('h2'), t = (h && h.textContent) || '';
      for (var i = 0; i < ZONE_ORDER.length; i++) if (t.indexOf(ZONE_ORDER[i]) >= 0) return i;
      return ZONE_ORDER.length;                 // ⛔ 不认识的排最后,**别丢** —— 丢一个区他不会发现
    }
    var sorted = gs.slice().sort(function (a, b) { return rank(a) - rank(b); });
    var same = true;
    for (var i = 0; i < gs.length; i++) if (sorted[i] !== gs[i]) { same = false; break; }
    if (same) return;                           // 已经对了就别动 DOM(每 60 秒搬一遍会打断他的滚动位置)
    var first = gs[0].nodes[0], parent = first.parentNode, before = first.previousSibling;
    var frag = document.createDocumentFragment();
    // appendChild 到 fragment 会把节点从原位摘下来 ⇒ 顺序天然正确;
    // ⛔ 别用 insertBefore(n, anchor):anchor 自己也在待搬名单里,搬到它自己前面是空操作,顺序会错开一位
    sorted.forEach(function (g) { g.nodes.forEach(function (n) { frag.appendChild(n); }); });
    parent.insertBefore(frag, before ? before.nextSibling : parent.firstChild);
  }

  // ⭐⭐ 0928(状态板 v1.3,⑰「todo 不许干等」周复查撞到):「要你的」那张过期提醒卡(stale-generated)原来只在 touch 时生成 ——
  //   线一停手,预计日期照样一天天过去,卡却停在那条线最后一次 touch 的那一刻。当天现量:3 块板 15 件过期没做完的
  //   不在「要你的」里(AI平台-总控 6 · 总控 3 · 示例-基建 6),而同一屏的目录条已经红着「过期 N」—— 板自相矛盾,
  //   而且偏偏在「那条线停手了」这个最该提醒他的时候失声。
  //   ⇒ 打开板时按 board.py `_stale_pick` / `_stale_render` 同一规则现算、重画这张卡;touch 写进文件的那份只当没有 JS 时的底。
  //   ⛔ 只增不减:现算出 0 件而文件里那份还在 ⇒ 原样留着(现算万一写错,宁可多挂一张旧的,也不静默吞掉提醒)。
  //   ⚠ 规则改一边必须改另一边;STALE_AGE_DAYS 与 board.py 同一个数(selftest 核)。
  //   1119:这张卡撤了(见 paintStale),STALE_AGE_DAYS / STALE_YOU_SHORT 随之拿掉。
  function clauseOf(s, limit) {   // 与 board.py `_clause` 同一规则:不超过 limit 原样;超了在 limit 之前最后一个分句标点处断,不加「…」;URL 里的冒号不算
    s = String(s || '').replace(/\s+/g, ' ').trim();
    if (s.length <= limit) return s;
    var probe = s.replace(/https?:\/\/\S+/g, function (u) { return new Array(u.length + 1).join('\u0000'); });
    var re = /[;；。，,：:!?！？]|——/g, m, cuts = [];
    while ((m = re.exec(probe))) cuts.push(m.index);
    var before = cuts.filter(function (k) { return k >= 6 && k <= limit; });
    if (before.length) return s.slice(0, before[before.length - 1]);
    var after = cuts.filter(function (k) { return k > limit; });
    return after.length ? s.slice(0, after[0]) : s;
  }
  function inYours(cd) { return (zoneOf.get(cd) || '').indexOf('要你的') >= 0 && !(cd.parentNode && cd.parentNode.closest && cd.parentNode.closest('.card')); }
  // ⭐ 1105 负责人(卡 ask-536129fc):一段时间没动的线算暂停,哪天重开再拉回来。与 board.py `_board_paused` 同一规则,现算不存状态。→ null 或 { days: 几天(没有任何时间 = null), open: 还挂着几件 }
  function boardPaused() {
    var lastMs = null, lastTxt = null, nOpen = 0;
    document.querySelectorAll('.crow[data-status]').forEach(function (r) {
      var cd = r.closest('.card');
      if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0 || cd.hasAttribute('data-sub')) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
      if (rowFacts(r).open) nOpen++;
      ['data-txt-at', 'data-chk-at', 'data-upd', 'data-fp0'].forEach(function (k) { var t = stampMs(r.getAttribute(k)); if (t !== null && (lastMs === null || t > lastMs)) lastMs = t; });
      var tt = stampMs(r.getAttribute('data-txt-at')); if (tt !== null && (lastTxt === null || tt > lastTxt)) lastTxt = tt;
    });
    if (!nOpen) return null;
    // 1115 大扫除 D3b:板上明示标了暂停(board.py pause)、标之后没有哪一行改过字 ⇒ 也算(与 board.py _board_paused 同一规则)
    var pw = document.querySelector('.wrap[data-paused-since]'), pm = pw ? stampMs(pw.getAttribute('data-paused-since')) : null;
    if (pm !== null && (lastTxt === null || lastTxt <= pm)) return { days: lastMs === null ? null : Math.floor((Date.now() - lastMs) / 864e5), open: nOpen, marked: pw.getAttribute('data-paused-since') };
    if (lastMs === null) return { days: null, open: nOpen };
    var d = Math.floor((Date.now() - lastMs) / 864e5);
    return d >= PAUSE_D ? { days: d, open: nOpen } : null;
  }
  // ⭐⭐ 1119 负责人(示例-基建「要你的」里这张卡,bad case「可读性为0」):挤字被白块切开、每件贴几百字现状、「你要做:问我为什么拖了」把他推去催 AI、
  //   还被挂上「这张卡没写要你答什么」。过了预计、球在 AI 这边的事不是他要做的 ⇒ 卡撤掉,改走「到点该追」叫醒本线(board.py `_chase_due` 的 late),
  //   次日没处理他首屏「卡着的」标一行红(lateRow / chaseOverdue)。这里只剩一件事:文件里还留着旧卡(那块板还没被新版 touch 过)⇒ 打开时就撤掉。
  //   否过什么:⛔ 不改成短版卡留在「要你的」—— 再短也是叫他去催 AI;⛔ 不另造提醒类型 / 信箱标签 —— 到点该追那条路现成。
  function paintStale() {
    document.querySelectorAll('.card[data-ack="stale-generated"]').forEach(function (cd) { if (inYours(cd)) cd.remove(); });
  }

  // ⭐⭐ 0928 负责人(经示例-基建 v1.3 转来的 bad case):「在你交代的里面,有一个要你拍,但是在要你的这个里面就没有这个事项了,这是一个很大的问题」。
  //   原来「你交代的」里标着要你拍 / 动手 / 去催的行,只有过了预计或挂满 3 天才被提醒卡带进「要你的」;当天标的一件都进不去,
  //   可行上写着「去『要你的』拍板」,目录格「要你 N」和板顶「卡在你这儿」也都算上了它 —— 只有他视线所在的「要你的」没有。
  //   ⇒ 与 board.py `_rowyou_pick` / `_rowyou_render` 同一规则:这些行一行不落进「要你的」的一张机器卡(rows-on-you);
  //     「要你的」里已经在讲的不重复列(链到那一行 / 指着那行 data-ref 的卡号)。挑不挑跟日子无关 ⇒ touch 写进文件的那份在就用它;
  //     没有(板还没被新版 touch 过)才现画。⚠ 规则改一边必须改另一边(selftest 核)。
  var ROW_YOU_MINE = { decide: '要你拍', 'do': '要你动手', nudge: '要你去催' };
  function paintRowYou(forceRefresh) {
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy || !zy.parentNode) return;
    if (forceRefresh) {
      document.querySelectorAll('.card[data-ack="rows-on-you"][data-row-you-gen="1"]').forEach(function (cd) {
        if (inYours(cd)) { zoneOf.delete(cd); cd.remove(); }
      });
    }
    var have = false;
    document.querySelectorAll('.card[data-ack="rows-on-you"]').forEach(function (cd) { if (inYours(cd)) have = true; });
    if (have) return;
    // 「要你的」里已经在讲的不重复列:链到那一行的卡 · 指着那行 data-ref 卡号的卡(queue 生成的「卡在你身上」那张算,它就是那张卡的一句话版本)
    var linked = {}, linkedCard = {};
    document.querySelectorAll('.card').forEach(function (cd) {
      if (!inYours(cd) || /^(stale-generated|nudge-generated|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
      cd.querySelectorAll('a[href^="#row-"]').forEach(function (a) { linked[(a.getAttribute('href') || '').slice(5)] = 1; });
      (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (k) { if (k) linked[k] = 1; });   // 1114:批量验收卡只链第一行
      cd.querySelectorAll('a[href*="/issues/"]').forEach(function (a) { var m = /\/issues\/(\d+)/.exec(a.getAttribute('href') || ''); if (m) linkedCard[m[1]] = 1; });
    });
    var picked = [];
    document.querySelectorAll('.crow[data-status]').forEach(function (r) {
      var cd = r.closest('.card');
      if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
      var f = rowFacts(r);
      if (!f.open || !ROW_YOU_MINE[f.you]) return;
      var ack = r.getAttribute('data-ack'), ref = r.getAttribute('data-ref');
      if (ack && linked[ack]) return;
      if (ref && linkedCard[ref]) return;
      picked.push({ r: r, f: f });
    });
    if (!picked.length) return;
    picked.sort(function (a, b) { return (b.f.late - a.f.late) || ((b.f.age || 0) - (a.f.age || 0)); });
    // ⚠ 结构与 `_rowyou_render` 一致(类名逐个写全:lint 从脚本里扫类名,拼出来的认不出)
    var body = document.createElement('div'); body.classList.add('body');
    var top = document.createElement('div'); top.classList.add('top');
    var chips = document.createElement('div'); chips.classList.add('chips');
    var c1 = document.createElement('span'); c1.classList.add('chip'); c1.classList.add('id'); c1.textContent = '无卡号'; c1.classList.add('noid'); chips.appendChild(c1);
    var c2 = document.createElement('span'); c2.classList.add('chip'); c2.textContent = '机器生成 · 打开板时现算'; chips.appendChild(c2);
    top.appendChild(chips);
    var q = document.createElement('h2'); q.classList.add('q');
    q.textContent = '「你交代的」里这 ' + picked.length + ' 件在等你拍板或动手'; top.appendChild(q);
    var lede = document.createElement('p'); lede.classList.add('lede');
    lede.appendChild(document.createTextNode('我的建议:'));
    var lb = document.createElement('b'); lb.textContent = '一件件看一眼,当场拍或动手'; lede.appendChild(lb);
    lede.appendChild(document.createTextNode('。点标题跳到原行看全文;你拍了、做了,那行不再标着等你,就从这里消失。'));
    top.appendChild(lede); body.appendChild(top);
    var checks = document.createElement('div'); checks.classList.add('checks');
    picked.slice(0, 12).forEach(function (p) {
      var f = p.f, r = p.r, ack = r.getAttribute('data-ack');
      var b0 = r.querySelector('b');
      var t = clauseOf(((b0 && b0.textContent) || (r.textContent || '').trim().slice(0, 40)).trim().replace(/^[「“"]|[」”"]$/g, ''), 40);
      var row = document.createElement('div'); row.classList.add('crow');
      var mk = document.createElement('span'); mk.classList.add('mk'); mk.classList.add('half'); mk.textContent = '!'; row.appendChild(mk);
      var tx = document.createElement('span'); tx.classList.add('txt');
      var a = document.createElement('a'); if (ack) a.href = '#row-' + ack;
      var ab = document.createElement('b'); ab.textContent = t; a.appendChild(ab); tx.appendChild(a);
      tx.appendChild(document.createTextNode(' '));
      var kb = document.createElement('b'); kb.textContent = ROW_YOU_MINE[f.you]; tx.appendChild(kb);
      var whyT = f.why ? (f.why.textContent || '').replace(/\s+/g, ' ').trim() : '';
      var say = f.act ? (f.act.textContent || '').replace(/\s+/g, ' ').trim() : (clauseOf(whyT, 56) || '点标题看原行');
      tx.appendChild(document.createTextNode(':' + say));
      row.appendChild(tx); checks.appendChild(row);
    });
    if (picked.length > 12) {
      var more = document.createElement('div'); more.classList.add('crow');
      var mm = document.createElement('span'); mm.classList.add('mk'); mm.textContent = '·'; more.appendChild(mm);
      var mt = document.createElement('span'); mt.classList.add('txt'); mt.textContent = '还有 ' + (picked.length - 12) + ' 件,在「你交代的」里标着要你'; more.appendChild(mt);
      checks.appendChild(more);
    }
    body.appendChild(checks);
    var card = document.createElement('article'); card.classList.add('card');
    card.setAttribute('data-ack', 'rows-on-you'); card.setAttribute('data-row-you-gen', '1'); card.id = 'ack-rows-on-you';
    var sp = document.createElement('div'); sp.classList.add('stripe'); sp.classList.add('s-warn'); card.appendChild(sp); card.appendChild(body);
    var firstYours = null;
    document.querySelectorAll('.card').forEach(function (cd) { if (!firstYours && inYours(cd)) firstYours = cd; });
    if (firstYours) firstYours.parentNode.insertBefore(card, firstYours); else zy.parentNode.insertBefore(card, zy.nextSibling);
    var zh = zy.querySelector('h2'); zoneOf.set(card, (zh && zh.textContent) || '要你的');
  }

  // ⭐⭐ 0926(状态板 v1.3):「要你的」先看哪件由机器排 —— 替掉规则 R2.8「超过 3 张必须写死先看哪件」。
  //   根因是**插入顺序在决定优先级**:`board.py ask` 把新卡插在最顶上(0828 总控:聊天里说「最要紧的是 X」时它排第一,他来看时排第四)。
  //   顺序:卡在你身上、挡着别的活的(blocked-on-you)→ 过期提醒(stale-generated)→ 其余按挂的时间从久到新 → 去催别的线的(nudge-generated)。
  //   「挂的时间」= touch 记下的 data-since(第一次出现);还没记的当最新,同样新的按原来的先后。
  //   ⚠ 只挪位置、不改内容;方言板(卡不在同一层)不挪,只让板顶索引按这个顺序排。
  var YOURS_RANK = { 'blocked-on-you': 0, 'rows-on-you': 0, 'stale-generated': 1, 'nudge-generated': 3 };
  function isYoursPlaceholder(cd) {
    //   ⛔ 判据必须和 lint 的 `_is_placeholder_card` 一字不差(先按编号,认不出再看标题)—— 见 paintBlocked 里 0921 那条
    var ack0 = cd.getAttribute('data-ack') || '';
    if (/^(yours-empty|queue-generated)/.test(ack0)) return true;
    var q = cd.querySelector('h2.q');
    return !!(q && /没有(要|需要)你的|此刻没有/.test(q.textContent || ''));
  }
  function yoursSince(cd) {
    var v = cd.getAttribute('data-since') || '';
    var t = v ? Date.parse(v) : NaN;
    return isNaN(t) ? null : t;
  }
  var YOURS_ORDER = [];
  var LIVE_CARD_SEQ = 0, LIVE_ARRIVAL_SEQ = typeof WeakMap === 'function' ? new WeakMap() : null;
  function yoursUrgent(cd) {
    if (!cd || !cd.getAttribute) return false;
    if (cd.getAttribute('data-urgent') === '1' || cd.getAttribute('data-fault') === '1') return true;
    var pri = (cd.getAttribute('data-priority') || '').trim();
    if (/^(?:urgent|p0|crit|critical|high|emergency)$/i.test(pri)) return true;
    var sev = (cd.getAttribute('data-severity') || '').trim();
    if (/^(?:crit|critical|urgent|fault|error|sev0|sev1)$/i.test(sev)) return true;
    if (cd.querySelector && cd.querySelector('.stripe.s-crit, .chip.crit, .chip.urgent, .chip.fault')) return true;
    var q = cd.querySelector ? cd.querySelector('h2.q') : null;
    var chips = cd.querySelector ? cd.querySelector('.chips') : null;
    var headText = ((q ? q.textContent : '') + ' ' + (chips ? chips.textContent : '')).trim();
    return /(?:【\s*急\s*】|\[急\]|紧急|故障|失败|告警|报错|崩溃|宕机|中断|红牌|\bP0\b|\bSEV[01]\b)/i.test(headText);
  }
  function yoursTime(cd) {
    if (!cd || !cd.getAttribute) return null;
    var attrs = ['data-since', 'data-updated', 'data-upd', 'data-created', 'data-ts', 'data-at'];
    for (var i = 0; i < attrs.length; i++) {
      var v = (cd.getAttribute(attrs[i]) || '').trim();
      if (!v) continue;
      var t = (typeof stampMs === 'function') ? stampMs(v) : Date.parse(v);
      if (t !== null && !isNaN(t)) return t;
    }
    return yoursSince(cd);
  }
  // ⭐ 1214 负责人(ask-3ad69bf6 19:02):「不是应该都是彻底完成了以后让我验收吗」「就类似中间的这个进度汇报给我一下」
  //   只把真正的部分完成验收卡（data-accept=1 且 partial，排除问答/停做/小修/需动手）放到「要你的」附近独立无按钮进展区，不算待处理。
  /* count33:#6bc2 */
  function hasRealChoiceOpts(cd) {
    if (!cd || !cd.querySelectorAll) return false;
    var opts = cd.querySelectorAll('.opt');
    if (!opts || !opts.length) return false;
    var labels = [];
    Array.prototype.forEach.call(opts, function (o) {
      if (o && o.classList && o.classList.contains('ans-other')) return;
      var b = o.querySelector && o.querySelector('b');
      var t = ((b ? b.textContent : o.textContent) || '').replace(/\s+/g, ' ').trim();
      var v = (o.getAttribute && o.getAttribute('data-val') || '').trim();
      if (t) labels.push(t);
      else if (v) labels.push(v);
    });
    if (!labels.length) return false;
    var stdAccept = /^(?:(?:直接|验收)?通过|暂?不通过|打回|退回|重做|继续改)(?:[（(][^）)]*[）)])?$/;
    for (var i = 0; i < labels.length; i++) {
      if (!stdAccept.test(labels[i])) return true;
    }
    return false;
  }

  function isPartialProgressInDoc(cd) {
    if (!cd || !cd.getAttribute) return false;
    if (cd.getAttribute('data-accept') !== '1') return false;
    if (cd.getAttribute('data-asked') === '1' || cd.getAttribute('data-drop') === '1' || cd.getAttribute('data-small')) return false;
    if (cd.querySelector && cd.querySelector('.accept-todo')) return false;
    if (hasRealChoiceOpts(cd)) return false;
    var ds = (cd.getAttribute('data-done-state') || '').trim();
    if (ds === 'partial') return true;
    if (ds === 'done' || ds === 'na') return false;
    if (cd.querySelector && cd.querySelector('.done-state.ds-partial')) return true;
    return !!((cd.getAttribute('data-left') || '').trim());
  }

  function isPartialProgressCard(cd) {
    if (!cd || !cd.getAttribute) return false;
    if (!inYours(cd) || isYoursPlaceholder(cd)) return false;
    if (cd.parentNode && cd.parentNode.closest && cd.parentNode.closest('.card')) return false;
    return isPartialProgressInDoc(cd);
  }

  var DIGEST_MACHINE_CARD_RE = /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/;
  function isRealYoursCard(cd) {
    if (!cd || !cd.getAttribute) return false;
    if (!inYours(cd) || isYoursPlaceholder(cd)) return false;
    if (typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd)) return false;
    return true;
  }
  function isPendingYoursCard(cd) {
    return isRealYoursCard(cd) && !(cd.classList && cd.classList.contains('ans-done'));
  }
  function isPendingAuthorYoursCard(cd) {
    return isPendingYoursCard(cd) && !DIGEST_MACHINE_CARD_RE.test(cd.getAttribute('data-ack') || '');
  }

  /* r1215-e7ba progress35 */
  var PARTIAL_OPEN = new Set();
  var PARTIAL_OUTER_OPEN = false;
  var PARTIAL_STATE_LOADED = false;

  function ppStateKey() {
    var base = (typeof KEY === 'string' && KEY) ? KEY : 'status-board-board';
    return base + ':pp-open';
  }

  function ppLoadState() {
    if (PARTIAL_STATE_LOADED) return;
    PARTIAL_STATE_LOADED = true;
    try {
      var raw = sessionStorage.getItem(ppStateKey());
      if (!raw) return;
      var st = JSON.parse(raw);
      if (st && typeof st === 'object') {
        PARTIAL_OUTER_OPEN = !!st.outer;
        if (Array.isArray(st.items)) {
          st.items.forEach(function (k) { if (k) PARTIAL_OPEN.add(String(k)); });
        }
      }
    } catch (_) {}
  }

  function ppSaveState() {
    try {
      sessionStorage.setItem(ppStateKey(), JSON.stringify({
        outer: !!PARTIAL_OUTER_OPEN,
        items: Array.from(PARTIAL_OPEN)
      }));
    } catch (_) {}
  }

  function ppFirstSentence(s) {
    var t = String(s || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    var m = /^(.{6,95}?[。！？!?])/.exec(t);
    if (m) return m[1];
    if (t.length > 96) {
      var cut = t.lastIndexOf('；', 92);
      if (cut < 12) cut = t.lastIndexOf(';', 92);
      if (cut < 12) cut = t.lastIndexOf('，', 92);
      return (cut >= 12 ? t.slice(0, cut) : t.slice(0, 90)) + '…';
    }
    return t;
  }

  function ppCleanQ(raw) {
    return String(raw || '').replace(/\s+/g, ' ').trim()
      .replace(/^部分完成\s*[·:：]\s*/, '')
      .replace(/[，,。 ]*请验收[。！! ]*$/, '')
      .trim();
  }

  function ppShortTime(since) {
    var m = /(\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(since || ''));
    return m ? (m[1] + ' ' + m[2]) : '';
  }

  function ppNormText(s) {
    return String(s || '')
      .replace(/\s+/g, '')
      .replace(/[，,。．.！!？?：:；;、（）()「」『』【】\[\]"'“”‘’·\-—_]/g, '')
      .toLowerCase();
  }

  function ppIsGenericComplaint(s) {
    var t = String(s || '').replace(/\s+/g, ' ').trim();
    if (!t) return true;
    var core = t.replace(/^[「『"“]+|[」』"”]+$/g, '').trim();
    if (!core) return true;
    if (/(?:你到底在干啥|你在干啥|到底在干嘛|你在干嘛|在干什么呢|到底搞什么|搞什么呢|到底怎么了|怎么回事|什么情况|进度怎么样|进展怎么样|进展如何|怎么还没好|到底好没好|好了没有|好了没|弄完了吗|做完了吗|啥时候好|什么时候好|到底行不行|为啥还没|为什么还没)/.test(core)) {
      return core.length <= 28;
    }
    if (core.length <= 14 && /[？?！!]+$/.test(core) && /^(?:你|这|那|咋|怎|啥|什|为啥|为什么|到底)/.test(core)) {
      return true;
    }
    return false;
  }

  function ppExtractFollowup(cd, primaryRowEl, projFrom) {
    var parts = [];
    var seen = Object.create(null);
    function addPart(txt) {
      var v = String(txt || '').replace(/\s+/g, ' ').trim();
      if (!v) return;
      var k = ppNormText(v);
      if (!k || seen[k]) return;
      seen[k] = 1;
      parts.push(v);
    }

    var cardOwner = (cd.getAttribute('data-owner') || cd.getAttribute('data-who') || cd.getAttribute('data-follow') || '').trim();
    var cardNext = (cd.getAttribute('data-next') || cd.getAttribute('data-wait-for') || '').trim();
    if (cardOwner) addPart('跟进：' + cardOwner);
    if (cardNext) addPart(cardNext);

    if (primaryRowEl) {
      var rowOwner = (primaryRowEl.getAttribute('data-owner') || primaryRowEl.getAttribute('data-who') || primaryRowEl.getAttribute('data-follow') || '').trim();
      var rowWait = (primaryRowEl.getAttribute('data-wait-for') || '').trim();
      var rowEtaWhat = (primaryRowEl.getAttribute('data-eta-what') || '').trim();
      if (rowOwner) addPart('跟进：' + rowOwner);
      if (rowWait) addPart(rowWait);
      if (rowEtaWhat) addPart(rowEtaWhat);
      var whyEl = primaryRowEl.querySelector('.why');
      var whyTxt = whyEl ? (whyEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (whyTxt) {
        var mNext = /(?:下一步|待办|跟进|负责(?:人|线)?)\s*[:：]\s*([^。\n;；]{2,90})/.exec(whyTxt);
        if (mNext && mNext[1]) addPart(mNext[0].trim());
      }
    }

    var howEl = cd.querySelector('.accept-how');
    if (howEl) {
      var howTxt = (howEl.textContent || '').replace(/\s+/g, ' ').trim();
      var mHow = /(?:下一步|跟进|负责(?:人|线)?|后续)\s*[:：]\s*([^。\n;；]{2,90})/.exec(howTxt);
      if (mHow && mHow[1]) addPart(mHow[0].trim());
    }

    if (!parts.length && projFrom) {
      addPart('所属线：' + projFrom + '（未记录具体下一步）');
    }
    return parts.join(' · ');
  }

  function ppCollectFullAcceptMap() {
    var map = Object.create(null);
    document.querySelectorAll('.card').forEach(function (cd) {
      if (!inYours(cd) || isYoursPlaceholder(cd)) return;
      if (cd.parentNode && cd.parentNode.closest && cd.parentNode.closest('.card')) return;
      if (cd.getAttribute('data-accept') !== '1') return;
      if (cd.getAttribute('data-drop') === '1') return;
      if (isPartialProgressCard(cd)) return;
      var projPage = cd.getAttribute('data-proj-page') || '';
      var prefix = projPage ? (projPage + '#') : '';
      var sinceMs = stampMs(cd.getAttribute('data-since') || '');
      if (sinceMs === null || cd.getAttribute('data-done-state') !== 'done' || cd.getAttribute('data-asked') === '1') return;
      var effMs = sinceMs;
      var seen = Object.create(null);
      function markRow(id) {
        var v = String(id || '').replace(/^#?row-/, '').trim();
        if (!v || seen[v]) return;
        seen[v] = 1;
        var k = prefix + 'row:' + v;
        if (map[k] === undefined || effMs > map[k]) map[k] = effMs;
      }
      (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(markRow);
      Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) {
        markRow(a.getAttribute('href').slice(5));
      });
    });
    return map;
  }

  function ppIsSuperseded(entry, fullAcceptMap) {
    if (!entry.rowIds.length) return false;
    var prefix = entry.projPage ? (entry.projPage + '#') : '';
    // 1) 同行已在台账标为 done（多行引用时需全部已 done 才移出）
    if (!entry.projPage) {
      var allDone = true;
      var foundAnyRow = false;
      for (var i = 0; i < entry.rowIds.length; i++) {
        var tr = document.getElementById('row-' + entry.rowIds[i]);
        if (!tr) { allDone = false; break; }
        foundAnyRow = true;
        var st = (tr.getAttribute('data-status') || '').trim().toLowerCase();
        if (st !== 'done') { allDone = false; break; }
      }
      if (foundAnyRow && allDone) return true;
    }
    // 2) 同行已有更新的完整验收卡
    for (var j = 0; j < entry.rowIds.length; j++) {
      var rk = prefix + 'row:' + entry.rowIds[j];
      if (!entry.sinceMs || !(fullAcceptMap[rk] >= entry.sinceMs)) return false;
    }
    return true;
  }

  function ppExtract(cd, idx) {
    var ack = cd.getAttribute('data-ack') || '';
    var since = cd.getAttribute('data-since') || '';
    var sinceMs = stampMs(since);
    var projFrom = cd.getAttribute('data-proj-from') || '';
    var projPage = cd.getAttribute('data-proj-page') || '';
    var rowIds = [];
    var seenRows = Object.create(null);
    function addRow(id) {
      var v = String(id || '').replace(/^#?row-/, '').trim();
      if (v && !seenRows[v]) { seenRows[v] = 1; rowIds.push(v); }
    }
    (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(addRow);
    Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) {
      addRow(a.getAttribute('href').slice(5));
    });
    var primaryRowId = rowIds[0] || '';
    var primaryRowEl = (!projPage && primaryRowId) ? document.getElementById('row-' + primaryRowId) : null;
    var rawQ = (cd.querySelector('h2.q') ? cd.querySelector('h2.q').textContent : '').replace(/\s+/g, ' ').trim();
    var cleanQ = ppCleanQ(rawQ);
    var gotTitleEl = cd.querySelector('.accept-got-t');
    var gotTitle = gotTitleEl ? (gotTitleEl.textContent || '').replace(/\s+/g, ' ').replace(/^[🔴🟡🟢⚪️\s]+/, '').trim() : '';
    var gotVals = Array.prototype.map.call(cd.querySelectorAll('.accept-got-v'), function (el) {
      return (el.textContent || '').replace(/\s+/g, ' ').trim();
    }).filter(Boolean);
    var seeVals = Array.prototype.map.call(cd.querySelectorAll('.accept-see'), function (el) {
      return (el.textContent || '').replace(/\s+/g, ' ').trim();
    }).filter(Boolean);

    var rowName = primaryRowEl ? (primaryRowEl.getAttribute('data-name') || '').trim() : '';
    var rowBoldEl = primaryRowEl ? primaryRowEl.querySelector('.txt > b') : null;
    var rowTitle = rowBoldEl ? (rowBoldEl.textContent || '').replace(/\s+/g, ' ').trim() : '';

    var rawLeft = (cd.getAttribute('data-left') || '').replace(/\s+/g, ' ').trim();
    if (!rawLeft) {
      var dsEl = cd.querySelector('.done-state.ds-partial');
      if (dsEl) rawLeft = (dsEl.textContent || '').replace(/\s+/g, ' ').trim().replace(/^没做完\s*(?:·\s*)?(?:还差\s*[:：]\s*)?/, '').trim();
    }
    var left = rawLeft || '未写明缺口（待补齐证据）';

    var genericQ = ppIsGenericComplaint(cleanQ);
    var genericRowName = rowName ? ppIsGenericComplaint(rowName) : true;
    var genericGotTitle = gotTitle ? ppIsGenericComplaint(gotTitle) : true;
    var substantiveProgress = ppFirstSentence(gotVals[0] || seeVals[0] || '');

    var title = '';
    var progress = '';
    if (!genericRowName) {
      title = rowName;
      progress = (!genericQ && cleanQ && ppNormText(cleanQ) !== ppNormText(title)) ? cleanQ : substantiveProgress;
    } else if (!genericGotTitle && gotTitle.length <= 42) {
      title = gotTitle;
      progress = (!genericQ && cleanQ && ppNormText(cleanQ) !== ppNormText(title)) ? cleanQ : substantiveProgress;
    } else if (!genericQ && cleanQ) {
      title = cleanQ;
      progress = substantiveProgress;
    } else if (substantiveProgress) {
      title = substantiveProgress;
      progress = substantiveProgress;
    } else if (rawLeft) {
      title = '待补：' + ppFirstSentence(rawLeft);
      progress = '';
    } else {
      title = ack || '进行中事项';
      progress = '';
    }

    if (!progress && substantiveProgress) {
      progress = substantiveProgress;
    }

    var origTopic = '';
    if (rowTitle && !ppIsGenericComplaint(rowTitle)) {
      origTopic = rowTitle;
    } else if (rowName && !genericRowName) {
      origTopic = rowName;
    } else if (!genericQ && cleanQ) {
      origTopic = cleanQ;
    } else if (gotTitle && !genericGotTitle) {
      origTopic = gotTitle;
    } else {
      origTopic = title;
    }

    var origQuote = '';
    var quoteCandidate = rawQ || rowTitle || '';
    if (quoteCandidate && (genericQ || ppIsGenericComplaint(quoteCandidate) || ppNormText(quoteCandidate) !== ppNormText(origTopic))) {
      origQuote = quoteCandidate;
    }

    var followup = ppExtractFollowup(cd, primaryRowEl, projFrom);
    var keyPrefix = projPage ? (projPage + '#') : '';
    var normTitle = title.replace(/[\s，,。：:·、()（）「」【】\-_]+/g, '').slice(0, 40);
    var groupKey = primaryRowId ? (keyPrefix + 'row:' + primaryRowId) : (keyPrefix + 't:' + (normTitle || ack));
    return {
      cd: cd, idx: idx, ack: ack, since: since, sinceMs: sinceMs === null ? 0 : sinceMs,
      projFrom: projFrom, projPage: projPage, rowIds: rowIds, primaryRowId: primaryRowId,
      rawQ: rawQ, cleanQ: cleanQ, genericQ: genericQ,
      title: title, origTopic: origTopic, origQuote: origQuote,
      progress: progress, left: left, followup: followup, groupKey: groupKey
    };
  }

  function ppDedupeClone(clone, seenNorm) {
    Array.prototype.forEach.call(
      clone.querySelectorAll('button, input, textarea, select, .opts, .opt, .ans-box, .checks, .accept-act'),
      function (ctrl) { ctrl.remove(); }
    );
    var blocks = clone.querySelectorAll('p, li, .accept-got-i, .accept-see, .accept-how');
    if (blocks.length) {
      Array.prototype.forEach.call(blocks, function (b) {
        var nk = ppNormText(b.textContent || '');
        if (nk.length >= 12) {
          if (seenNorm[nk]) { b.remove(); return; }
          seenNorm[nk] = 1;
        }
      });
    }
    var fullText = (clone.textContent || '').replace(/\s+/g, ' ').trim();
    if (!fullText) return clone.querySelector('img, video, a[href]') ? clone : null;
    if (!blocks.length) {
      var fk = 'group:' + ppNormText(fullText);
      if (fk.length >= 18 && seenNorm[fk]) return null;
      if (fk.length >= 18) seenNorm[fk] = 1;
    }
    // Deduplicate identical repeated sentences/lines inside plain text nodes
    if (!clone.children.length && fullText.length > 24) {
      var segs = fullText.split(/(?<=[。！？!?\n])\s*/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (segs.length > 1) {
        var kept = [];
        var localSeen = Object.create(null);
        segs.forEach(function (seg) {
          var sk = ppNormText(seg);
          if (sk.length >= 10 && localSeen[sk]) return;
          if (sk.length >= 10) localSeen[sk] = 1;
          kept.push(seg);
        });
        if (kept.length < segs.length) clone.textContent = kept.join(' ');
      }
    }
    return clone;
  }

  function ppCloneDetails(entry, seenNorm) {
    var wrap = document.createElement('div');
    wrap.classList.add('pp-entry');
    var meta = document.createElement('div');
    meta.classList.add('pp-entry-meta');
    var parts = [];
    var tm = ppShortTime(entry.since);
    if (tm) parts.push(tm);
    if (entry.projFrom) parts.push('来自 ' + entry.projFrom);
    if (parts.length) {
      var sp = document.createElement('span');
      sp.classList.add('pp-time');
      sp.textContent = parts.join(' · ');
      meta.appendChild(sp);
    }
    if (entry.rawQ) {
      var qEl = document.createElement('div');
      qEl.classList.add('pp-entry-q');
      qEl.textContent = entry.rawQ;
      meta.appendChild(qEl);
    }
    wrap.appendChild(meta);

    var selectors = ['.live-proof', '.accept-see', '.accept-how', '.accept-got', '.accept-entry', '.cimgs'];
    selectors.forEach(function (sel) {
      Array.prototype.forEach.call(entry.cd.querySelectorAll(sel), function (node) {
        if (node.closest('.checks, .opts, .ans-box')) return;
        var clone = ppDedupeClone(node.cloneNode(true), seenNorm);
        if (!clone) return;
        Array.prototype.forEach.call(clone.querySelectorAll('a[href^="#row-"]'), function (a) {
          var rid = a.getAttribute('href').slice(5);
          if (entry.projPage) {
            a.setAttribute('href', entry.projPage + '#row-' + rid);
          } else {
            a.addEventListener('click', function (ev) {
              var tr = document.getElementById('row-' + rid);
              if (tr && typeof jumpToRow === 'function') { ev.preventDefault(); jumpToRow(tr); }
            });
          }
        });
        wrap.appendChild(clone);
      });
    });

    if (entry.rowIds.length) {
      var links = document.createElement('div');
      links.classList.add('pp-entry-links');
      entry.rowIds.forEach(function (rid) {
        var a = document.createElement('a');
        a.classList.add('pp-jump');
        if (entry.projPage) {
          a.href = entry.projPage + '#row-' + rid;
          a.textContent = '去原板看记录 →';
        } else {
          a.href = '#row-' + rid;
          a.textContent = '看原记录 →';
          a.addEventListener('click', function (ev) {
            var tr = document.getElementById('row-' + rid);
            if (tr && typeof jumpToRow === 'function') { ev.preventDefault(); jumpToRow(tr); }
          });
        }
        links.appendChild(a);
      });
      wrap.appendChild(links);
    }
    return wrap;
  }

  function ppAddField(box, label, text, extraQuote, linkNode) {
    var row = document.createElement('div');
    row.classList.add('pp-field');
    var k = document.createElement('span');
    k.classList.add('pp-fk');
    k.textContent = label;
    var v = document.createElement('div');
    v.classList.add('pp-fv');
    if (linkNode) {
      v.appendChild(linkNode);
    } else {
      v.textContent = text;
    }
    if (extraQuote) {
      var q = document.createElement('div');
      q.classList.add('pp-quote');
      q.textContent = '原话：' + extraQuote;
      v.appendChild(q);
    }
    row.appendChild(k);
    row.appendChild(v);
    box.appendChild(row);
  }

  function paintPartialProgress() { try {
    ppLoadState();
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy || !zy.parentNode) return;
    var oldSec = document.getElementById(['partial', 'prog'].join('-'));
    if (oldSec) {
      if (oldSec.tagName === 'DETAILS') PARTIAL_OUTER_OPEN = !!oldSec.open;
      Array.prototype.forEach.call(oldSec.querySelectorAll('details.pp-item'), function (det) {
        var k = det.getAttribute('data-pp-key');
        if (!k) return;
        if (det.open) PARTIAL_OPEN.add(k); else PARTIAL_OPEN.delete(k);
      });
    }

    var fullAcceptMap = ppCollectFullAcceptMap();
    var partials = [];
    var idx = 0;
    document.querySelectorAll('.card').forEach(function (cd) {
      if (isPartialProgressCard(cd)) {
        cd.classList.add('partial-src-card');
        cd.setAttribute('data-partial-moved', '1');
        var item = ppExtract(cd, idx++);
        if (!ppIsSuperseded(item, fullAcceptMap)) {
          partials.push(item);
        }
      } else if (cd.classList.contains('partial-src-card')) {
        cd.classList.remove('partial-src-card');
        cd.removeAttribute('data-partial-moved');
      }
    });

    if (!partials.length) {
      if (oldSec) oldSec.remove();
      return;
    }

    var groupsMap = new Map();
    var groups = [];
    partials.forEach(function (it) {
      var g = groupsMap.get(it.groupKey);
      if (!g) {
        g = { key: it.groupKey, entries: [] };
        groupsMap.set(it.groupKey, g);
        groups.push(g);
      }
      g.entries.push(it);
    });
    groups.forEach(function (g) {
      g.entries.sort(function (a, b) { return (b.sinceMs - a.sinceMs) || (b.idx - a.idx); });
      g.latest = g.entries[0];
    });
    groups.sort(function (a, b) { return (b.latest.sinceMs - a.latest.sinceMs) || (b.latest.idx - a.latest.idx); });

    var sec = document.createElement('details');
    sec.id = ['partial', 'prog'].join('-');
    sec.classList.add('partial-prog');
    sec.setAttribute('data-fold-id', ['partial', 'prog'].join('-'));
    sec.setAttribute('aria-label', '还在办进展（不用你验收）');
    if (PARTIAL_OUTER_OPEN) sec.open = true;
    sec.addEventListener('toggle', function () {
      PARTIAL_OUTER_OPEN = !!sec.open;
      ppSaveState();
    });

    var bar = document.createElement('summary');
    bar.classList.add('pp-sum-bar');
    var barText = document.createElement('span');
    barText.classList.add('pp-bar-text');
    barText.textContent = '还在办 ' + groups.length + ' 件 · 不用你验收';
    bar.appendChild(barText);
    sec.appendChild(bar);

    var list = document.createElement('div');
    list.classList.add('pp-list');
    groups.forEach(function (g) {
      var it = g.latest;
      var det = document.createElement('details');
      det.classList.add('pp-item');
      det.setAttribute('data-pp-key', g.key);
      if (PARTIAL_OPEN.has(g.key)) det.open = true;
      det.addEventListener('toggle', function () {
        if (det.open) PARTIAL_OPEN.add(g.key); else PARTIAL_OPEN.delete(g.key);
        ppSaveState();
      });

      var sum = document.createElement('summary');
      sum.classList.add('pp-sum');

      var top = document.createElement('div');
      top.classList.add('pp-row-top');
      var nm = document.createElement('span');
      nm.classList.add('pp-name');
      nm.textContent = it.title;
      top.appendChild(nm);

      if (g.entries.length > 1) {
        var mb = document.createElement('span');
        mb.classList.add('pp-badge');
        mb.textContent = '合并 ' + g.entries.length + ' 条';
        top.appendChild(mb);
      }
      if (it.projFrom) {
        var pb = document.createElement('span');
        pb.classList.add('pp-badge');
        pb.textContent = '来自 ' + it.projFrom;
        top.appendChild(pb);
      }
      var tm = ppShortTime(it.since);
      if (tm) {
        var ts = document.createElement('span');
        ts.classList.add('pp-time');
        ts.textContent = tm;
        top.appendChild(ts);
      }
      sum.appendChild(top);

      var lf = document.createElement('div');
      lf.classList.add('pp-left');
      var lTag = document.createElement('span');
      lTag.classList.add('pp-left-tag');
      lTag.textContent = '还差';
      var lTxt = document.createElement('span');
      lTxt.classList.add('pp-left-txt');
      if (/^还差/.test(it.left)) lTag.hidden = true; lTxt.textContent = it.left;
      lf.appendChild(lTag);
      lf.appendChild(lTxt);
      sum.appendChild(lf);

      det.appendChild(sum);

      var detail = document.createElement('div');
      detail.classList.add('pp-detail');

      var fields = document.createElement('div');
      fields.classList.add('pp-fields');
      ppAddField(fields, '原题', it.origTopic, it.origQuote, null);
      ppAddField(fields, '最近进展', it.progress || '未记录', '', null);
      ppAddField(fields, '还差什么', it.left, '', null);
      if (it.followup) ppAddField(fields, '下一步', it.followup, '', null);

      if (it.rowIds.length) {
        var locWrap = document.createElement('div');
        locWrap.classList.add('pp-entry-links');
        it.rowIds.forEach(function (rid) {
          var a = document.createElement('a');
          a.classList.add('pp-jump');
          if (it.projPage) {
            a.href = it.projPage + '#row-' + rid;
            a.textContent = '去原板看记录（' + rid + '） →';
          } else {
            a.href = '#row-' + rid;
            a.textContent = '看原记录（' + rid + '） →';
            a.addEventListener('click', function (ev) {
              var tr = document.getElementById('row-' + rid);
              if (tr && typeof jumpToRow === 'function') { ev.preventDefault(); jumpToRow(tr); }
            });
          }
          locWrap.appendChild(a);
        });
        ppAddField(fields, '原位置', '', '', locWrap);
      } else {
        ppAddField(fields, '原位置', '原卡在当前板（已收进进展区）', '', null);
      }
      detail.appendChild(fields);

      var hist = document.createElement('div');
      hist.classList.add('pp-history');
      var histHd = document.createElement('div');
      histHd.classList.add('pp-history-hd');
      histHd.textContent = g.entries.length > 1 ? ('历史实录（' + g.entries.length + ' 条）') : '原文详情';
      hist.appendChild(histHd);
      var seenNorm = Object.create(null);
      g.entries.forEach(function (entry) {
        hist.appendChild(ppCloneDetails(entry, seenNorm));
      });
      detail.appendChild(hist);

      det.appendChild(detail);
      list.appendChild(det);
    });
    sec.appendChild(list);

    if (oldSec) oldSec.remove();

    // 插入位置：位于「要你的」全部可见真卡（含决策/验收/追问卡）与可见空态之后，passed-sum / rselfclose / fsx-ledger 之前
    var anchor = zy;
    var parent = zy.parentNode;
    var kids = Array.prototype.slice.call(parent.children);
    var seenZy = false;
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      if (el === zy) { seenZy = true; continue; }
      if (!seenZy) continue;
      if (el.classList.contains('passed-sum') || el.classList.contains('rselfclose') || el.classList.contains('fsx-ledger') || el.classList.contains('zone')) break;
      if (el.classList.contains('acc-grp') || el.classList.contains('chase-grp')) { anchor = el; continue; }
      if (el.classList.contains('card') && inYours(el) && !el.classList.contains('partial-src-card')) {
        if (el.style.display !== 'none') anchor = el;
        continue;
      }
      if (el.classList.contains('empty') && inYours(el) && el.style.display !== 'none') {
        anchor = el;
        continue;
      }
    }
    parent.insertBefore(sec, anchor.nextSibling);
  } catch (e) { try { console.warn('paintPartialProgress', e); } catch (_) {} } }

  function orderYours() {
    var cards = [];
    document.querySelectorAll('.card').forEach(function (cd) {
      if ((zoneOf.get(cd) || '').indexOf('要你的') < 0) return;
      if (cd.parentNode && cd.parentNode.closest && cd.parentNode.closest('.card')) return;   // 卡里套的卡不算
      if (isYoursPlaceholder(cd) || (typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))) return;
      cards.push(cd);
    });
    // 1214 #b192:按明确紧急/故障优先,再按卡片现有真实时间新在前,无明确时间/新动态插入卡优先,避免最新/失败卡淹没在旧 6 张之后
    var key = cards.map(function (cd, i) {
      var r = YOURS_RANK[cd.getAttribute('data-ack') || ''];
      if (r === undefined) r = yoursUrgent(cd) ? 0 : 2;
      var t = yoursTime(cd);
      var seq = (typeof LIVE_ARRIVAL_SEQ !== 'undefined' && LIVE_ARRIVAL_SEQ) ? (LIVE_ARRIVAL_SEQ.get(cd) || 0) : 0;
      return { cd: cd, i: i, r: r, t: (t === null ? 9e15 : t), seq: seq, acc: cd.getAttribute('data-accept') === '1' ? 1 : 0 };
    });
    key.sort(function (a, b) { return (a.r - b.r) || (b.t - a.t) || (b.seq - a.seq) || (a.acc - b.acc) || (a.i - b.i); });
    YOURS_ORDER = key.map(function (k) { return k.cd; });
    if (cards.length < 2) return;
    var orderIdx = new Map();
    YOURS_ORDER.forEach(function (cd, idx) { orderIdx.set(cd, idx); });
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    var p = (zy && zy.parentNode) ? zy.parentNode : cards[0].parentNode;
    if (!p) return;
    var topUnits = [];
    var seenUnits = new Set();
    cards.forEach(function (cd) {
      var u = cd;
      if (cd.parentNode !== p) {
        var grp = cd.closest ? cd.closest('section.acc-grp, section.chase-grp') : null;
        if (grp && grp.parentNode === p) u = grp;
        else return;
      }
      if (!seenUnits.has(u)) { seenUnits.add(u); topUnits.push(u); }
    });
    if (topUnits.length < 2) return;
    var curTop = Array.prototype.filter.call(p.children, function (el) { return seenUnits.has(el); });
    if (curTop.length < 2) return;
    var desiredTop = curTop.slice().sort(function (a, b) {
      var rankOf = function (u) {
        if (orderIdx.has(u)) return orderIdx.get(u);
        var best = 9e15;
        if (u.querySelectorAll) {
          u.querySelectorAll('.card').forEach(function (c) {
            if (orderIdx.has(c) && orderIdx.get(c) < best) best = orderIdx.get(c);
          });
        }
        return best;
      };
      return rankOf(a) - rankOf(b);
    });
    var same = true;
    for (var j = 0; j < curTop.length; j++) if (desiredTop[j] !== curTop[j]) { same = false; break; }
    if (same) return;
    var active = document.activeElement, s0 = null, s1 = null, prevY = window.scrollY;
    var keepFocus = !!(active && curTop.some(function (u) { return u.contains && u.contains(active); }));
    if (keepFocus && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      try { s0 = active.selectionStart; s1 = active.selectionEnd; } catch (e) {}
    }
    // 每张卡/组卡原位留一个记号,再按排好顺序放回 —— 注释与生成区标记不动,同时保住焦点与滚动
    var slots = curTop.map(function (u) { var m = document.createComment('yours-slot'); p.insertBefore(m, u); return m; });
    desiredTop.forEach(function (u, k) { p.insertBefore(u, slots[k]); });
    slots.forEach(function (m) { p.removeChild(m); });
    if (keepFocus && document.contains(active) && document.activeElement !== active) {
      try { active.focus({ preventScroll: true }); } catch (e) { try { active.focus(); } catch (_) {} }
      if (s0 !== null && typeof active.setSelectionRange === 'function') {
        try { active.setSelectionRange(s0, s1); } catch (e) {}
      }
    }
    if (Math.abs(window.scrollY - prevY) > 2) {
      try { window.scrollTo(0, prevY); } catch (e) {}
    }
  }

  // ⭐⭐ 「卡着的」——板顶那一块,一行一句话。
  //   ⚠ 它是**索引不是第二真相源**:每行点过去就是原卡 / 原行,内容不在这里重复
  //     (同侪条那条老教训:「不放内容 —— 它是导航」)。
  //   ⛔ 一条都没有 ⇒ **整块不渲染**,连标题都不要(空标题会让他以为板坏了)。
  function paintBlocked() {
    var ID = ['blocked', 'first'].join('-');
    var host = document.getElementById(ID);
    var items = [];
    // ① 卡在他身上的 —— 「要你的」区里的每张卡,**排最前**,且按 orderYours 排好的顺序(0926:不再跟着插入顺序走)
    //   ⛔⛔ 占位卡「此刻没有要你的」不算 —— 0921 渲图抓到:我第一版查的是一个不存在的 .yours-empty 类,
    //   板顶于是写着「有 1 件卡在你这儿:此刻没有要你的」。判据在 isYoursPlaceholder,与 lint 的 `_is_placeholder_card` 一字不差
    //   —— 两处各写一套、一边算一边不算,正是 0911 #4737「要你的 1」点进去只有占位卡的那个形状。
    YOURS_ORDER.forEach(function (cd, ord) {
      if (cd.getAttribute('data-ack') === 'rows-on-you') return;   // 0928:它列的是「你交代的」里的行 —— 那些行在下面 ② 一行一条,别再算一遍
      var q = cd.querySelector('h2.q'); if (!q) return;
      if (!cd.id) cd.id = 'bk-' + (cd.getAttribute('data-ack') || Math.random().toString(36).slice(2));
      var t0 = yoursSince(cd), dd = t0 === null ? null : Math.floor((Date.now() - t0) / 86400000);
      var rk = YOURS_RANK[cd.getAttribute('data-ack') || ''];
      items.push({ mine: true, tier: (rk === undefined ? 2 : rk), ord: ord, target: cd, who: '你', text: (q.textContent || '').trim(),
                   days: dd && dd > 0 ? dd : null, act: '点进去拍一下' });
    });
    // ② 被别的线 / 别的事卡住的 —— 「你交代的」里 data-status="blocked" 的行;
    //   0928 起也收**没做完、标着要你拍 / 动手 / 去催**的行(不论状态)—— 目录格「要你 N」一直这么数,两处口径对齐
    document.querySelectorAll('.crow[data-status]').forEach(function (r) {
      var cd = r.closest('.card');
      if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0 || cd.hasAttribute('data-sub')) return;
      var fx = rowFacts(r);
      var youish = (fx.you === 'decide' || fx.you === 'do' || fx.you === 'nudge');
      if (r.getAttribute('data-status') !== 'blocked' && !(fx.open && youish)) return;
      if (!youish && isObserving(r, fx)) return;   // 1117 J6:观察中的不算卡着
      var b = r.querySelector('.txt > b'), title = ((b && b.textContent) || r.textContent || '').trim();
      if (!r.id) r.id = 'bk-' + (r.getAttribute('data-rkey') || r.getAttribute('data-ack') || Math.random().toString(36).slice(2));
      items.push({ mine: youish, tier: 2, ord: 1e6, target: r, who: youish ? '你' : (fx.waitFor || '别的线'),
                   text: title, days: fx.age,
                   act: (fx.act && (fx.act.textContent || '').trim()) || (youish ? '点进去看要你做什么' : '') });
    });
    if (!items.length) { if (host) { host.textContent = ''; host.style.display = 'none'; } return; }
    if (!host) {
      host = document.createElement('div'); host.id = ID;
      var an = document.querySelector('.northstar, .north') || document.getElementById('freshness');
      if (!an || !an.parentNode) return;
      an.parentNode.insertBefore(host, an.nextSibling);      // 大方向之后、目录条之前 = 第一屏最上面
    }
    host.style.display = '';
    host.textContent = '';
    // 卡在他的排最前;其中:挡着别的活的 → 过期提醒 → 其余(「要你的」的卡和「你交代的」里卡在他的行一起)按挂的时间从久到新
    //   → 去催别的线的;同样久的按 orderYours 的先后(「要你的」区里的顺序和这里一致)
    items.sort(function (a, b) {
      return (b.mine - a.mine) || (a.tier - b.tier) || ((b.days || 0) - (a.days || 0)) || (a.ord - b.ord);
    });
    var mine = items.filter(function (x) { return x.mine; }).length;
    var t = document.createElement('div'); t.classList.add('bk-t');
    var tb = document.createElement('b');
    tb.textContent = mine ? ('有 ' + mine + ' 件卡在你这儿') : ('有 ' + items.length + ' 件卡着');
    t.appendChild(tb);
    if (mine && items.length > mine) t.appendChild(document.createTextNode('，另有 ' + (items.length - mine) + ' 件卡在别处'));
    t.appendChild(document.createTextNode(' —— 点一行跳过去'));
    host.appendChild(t);
    items.forEach(function (it) {
      var a = document.createElement('a');
      a.classList.add('bk-row'); if (it.mine) a.classList.add('bk-mine');
      a.href = '#' + it.target.id;
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        scrollPin(it.target, 'center');   // 1114:走 scrollPin
        it.target.classList.add('bk-flash');
        setTimeout(function () { it.target.classList.remove('bk-flash'); }, 1600);
      });
      var w = document.createElement('span'); w.classList.add('bk-who');
      w.textContent = it.mine ? '等你' : ('等' + String(it.who));
      a.appendChild(w);
      var x = document.createElement('span'); x.classList.add('bk-text'); x.textContent = it.text; a.appendChild(x);
      if (it.days) { var d = document.createElement('span'); d.classList.add('bk-age'); d.textContent = '挂了 ' + it.days + ' 天'; a.appendChild(d); }
      if (it.act) { var ac = document.createElement('span'); ac.classList.add('bk-act'); ac.textContent = it.act; a.appendChild(ac); }
      host.appendChild(a);
    });
  }

  // ⭐⭐ 1009 负责人(状态板 v1.5):「这个标志在做,其实一天没动的活……现在只有我盯着的事情会有进展,我不盯的事情,哪怕他们只做了一半,
  //   第一不会跟我汇报,第二我都不知道,我如果不想起来的话,这个事情就当做没有。这是我当时状态板最需要解决的问题」。
  //   0918 首屏重排之后首屏只回答「要不要我」,在做的事一件名字都没有(示例-基建:要滚约三屏才看到在做的行,13 行在做里一天真动过的只有 5 行)。
  //   ⇒ 「卡着的」索引正下方、目录条之上加一块「在做的」:一行一件 —— 标题 · 上次动 · 预计;最久没动的在最前,超过一天没动的整行琥珀色。
  //   「上次动」= 这一行文字或状态上次变的时间,board.py touch 记在行上:data-txt-at → 没有就 data-upd → 再没有就 data-fp0(首次记账的时间)。
  //   ⚠ 规则的正本是 board.py `_doing_rows` / `_moved_label` / `_stale_flag`(超时的门槛 DOING_STALE_HOURS、球在他那边的不标),改一边必须改另一边;
  //     板这侧 lint 会对超时的行报错,这里只管给他看。
  //   ⛔ 它是一块【信息】,不是待办:不生成卡、不进「要你的」、不进「卡着的」索引、不改任何件数(负责人 08-17:每次触发都烧他一点注意力的机制必腐)。
  //   ⛔ 一件在做的都没有 ⇒ 整块不出现。只列「你交代的」区里 data-status="doing" 的行;机器卡里的不算(与 paintStale 同一条排除)。
  //   ⚠ 文字只走 textContent;类名 classList.add 写全名(lint 的孤儿类检查只认这种写法)。
  var DOING_STALE_HOURS = 24, DOING_SHOW = 8;
  var BALL_HIS = { decide: 1, 'do': 1, nudge: 1, stuck: 1 };
  // ⭐ 1117 挂了多久(负责人 11-17 12:13 方案页第 3 条):「要你的」每张卡、首屏「要你做的」每一行标挂出至今 ——
  //   今天挂的「今天 HH:MM」,昨天「昨天」,更早「N 天前」(按日历日,不按满 24 小时);用卡上的挂出时间 data-since,没有就不显示、不猜。kit 现算,不写进板文件。
  function cardAge(at, nowMs) {
    if (at === null || at === undefined || isNaN(at) || at > nowMs + 6e4) return '';   // 依据: 未验证 —— 留 1 分钟给钟差;挂出时间比现在晚 1 分钟以上当钟不准,不显示
    var d0 = new Date(at), d1 = new Date(nowMs);
    var days = Math.round((new Date(d1.getFullYear(), d1.getMonth(), d1.getDate()) - new Date(d0.getFullYear(), d0.getMonth(), d0.getDate())) / 864e5);
    if (days <= 0) return '今天 ' + ('0' + d0.getHours()).slice(-2) + ':' + ('0' + d0.getMinutes()).slice(-2);
    return days === 1 ? '昨天' : days + ' 天前';
  }
  function cardAgeMark(cd) {   // 卡的标签行(.chips)末尾一枚;已有就不再加(建卡可能跑两遍)
    if (!cd || cd.querySelector('.card-age')) return;
    var s = cardAge(stampMs(cd.getAttribute('data-since')), Date.now()), chips = cd.querySelector('.chips');
    // 1117 二轮(状态板线返工单第 2 条):今天挂的不加 —— 标签行本来就有那枚挂出时间(MM-DD HH:MM,与 data-since 同一刻),再写「今天 HH:MM」是重复;隔天起才加(昨天 / N 天前)
    if (!s || !chips || s.indexOf('今天') === 0) return;
    var sp = document.createElement('span'); sp.classList.add('chip'); sp.classList.add('card-age'); sp.textContent = s; chips.appendChild(sp);
  }
  function stampMs(v) {   // 行上的「YYYY-MM-DDTHH:MM」(本地时间)→ 毫秒;读不出 ⇒ null
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : null;
  }
  // ⭐ 1113 等外部计时(负责人 11-13 18:17 卡 ask-ee1ae1b3):到点那天 board.py 叫醒了这块板的主人线、给行记 data-chase-due=<那天 YYYY-MM-DD>;
  //   次日起它还没处理(还在等、data-wait-since 没被 --chase 重置到叫醒那天之后)⇒ 首屏「卡着的」标红「等了 N 天没人追」。
  //   → 等了几天(日历日,从 data-wait-since 起;没有就从叫醒那天起)或 null。⚠ 与 board.py `_chase_overdue` 同一规则,改一边必须改另一边。
  //   1119:过了预计、球在 AI 这边(lateRow)也算:叫过之后现状没改字(data-txt-at 早于叫醒那天)、预计日没挪过叫醒那天 ⇒ 过了预计几天。
  //   机器汇总卡:无手写卡链接、标上要他及最近改行或收卡均早于叫醒日 ⇒ 从标记日起算日历天数。
  function chaseOverdue(r, nowMs, doc) {
    var st = r.getAttribute('data-status') || '', wf = (r.getAttribute('data-wait-for') || '').trim();
    var ys = r.getAttribute('data-you-src'), yr = ys === null ? r.getAttribute('data-you') : (ys === '' ? null : ys);
    var waiting = !!wf && (st === 'watch' || st === 'blocked') && !(st === 'blocked' && yr && yr !== 'wait') && !(st === 'watch' && yr && BALL_HIS[yr]);
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(r.getAttribute('data-chase-due') || ''); if (!m) return null;
    var due = new Date(+m[1], +m[2] - 1, +m[3]).getTime(), t = new Date(nowMs === undefined ? Date.now() : nowMs); t.setHours(0, 0, 0, 0);
    if (due >= t.getTime()) return null;
    if (['decide', 'do', 'nudge'].includes(yr)) {
      if (!['waiting-you', 'doing', 'blocked', 'todo', 'watch'].includes(st)) return null;
      var ack = r.getAttribute('data-ack');
      if (doc && ack && Array.from(doc.querySelectorAll('article.card')).some(function (card) {
        if (card.getAttribute('data-proj-from') || /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(card.getAttribute('data-ack') || '')) return false;
        return (card.getAttribute('data-accept-rows') || '').split(/\s+/).includes(ack)
          || Array.from(card.querySelectorAll('a[href^="#row-"]')).some(function (a) { return a.getAttribute('href') === '#row-' + ack; });
      })) return null;
      var changes = ['data-txt-at', 'data-upd', 'data-card-at'].map(function (k) { return stampMs(r.getAttribute(k)); });
      var first = stampMs(r.getAttribute('data-you-since'));
      if (first === null) {
        var known = changes.concat(stampMs(r.getAttribute('data-fp0'))).filter(function (x) { return x !== null; });
        if (!known.length) return null;
        first = Math.max.apply(null, known);
      }
      var last = Math.max.apply(null, changes.filter(function (x) { return x !== null; }).concat(first));
      if (last >= due) return null;
      var startDay = new Date(first); startDay.setHours(0, 0, 0, 0);
      return Math.max(1, Math.round((t.getTime() - startDay.getTime()) / 864e5));
    }
    if (!waiting) {   // 1119 late(与 board.py `_chase_overdue` 的 late 分支同)
      if (!lateRow(r, nowMs)) return null;
      var lm = /^(\d{1,2})-(\d{1,2})$/.exec((r.getAttribute('data-eta') || '').trim()), le = lm ? mdDate(lm[1], lm[2], 'near') : null;
      if (le === null || le > due) return null;
      var ta = stampMs(r.getAttribute('data-txt-at'));
      if (ta !== null) { var tad = new Date(ta); tad.setHours(0, 0, 0, 0); if (tad.getTime() >= due) return null; }
      return Math.max(1, Math.round((t.getTime() - le) / 864e5));
    }
    if (/^\s*日子\s*[:：]/.test(wf)) {   // 1113 AI Harness 报:等日子的只按预计日判,不看 wait-since(与 board.py _chase_overdue 同)
      var em = /^(\d{1,2})-(\d{1,2})$/.exec((r.getAttribute('data-eta') || '').trim()), e = em ? mdDate(em[1], em[2], 'near') : null;
      if (e === null || e > due) return null;
      return Math.max(1, Math.round((t.getTime() - e) / 864e5));
    }
    var since = stampMs(r.getAttribute('data-wait-since')), start = due;
    if (since !== null) { var sd = new Date(since); sd.setHours(0, 0, 0, 0); if (sd.getTime() >= due) return null; start = sd.getTime(); }
    return Math.max(1, Math.round((t.getTime() - start) / 864e5));
  }
  // ⭐ 1116 板腐烂 7(示例-基建 #f2c6②):盯着 / 卡着的行现状第一句是完成语(「已上线…」),board.py touch 第一次看到时记 data-df-at=<YYYY-MM-DDTHH:MM>,
  //   改好了 touch 拿掉;连着挂满 DF_RED_H 小时 ⇒ 首屏「卡着的」标红(和「等了 N 天没人追」同一种红)。→ 挂了几个整小时或 null。
  //   ⚠ 与 board.py `_done_first_mark` / DONE_FIRST_RED_H 同一规则,改一边必须改另一边。
  var DF_RED_H = 24;
  function doneFirstHours(r, nowMs) {
    var st = r.getAttribute('data-status') || '';
    if (st !== 'watch' && st !== 'blocked') return null;
    var t = stampMs(r.getAttribute('data-df-at')); if (t === null) return null;
    var h = Math.floor(((nowMs === undefined ? Date.now() : nowMs) - t) / 36e5);
    return h >= DF_RED_H ? h : null;
  }
  // ⭐ 1117 J 共用判据 开始
  // ⭐ 1117 J6 rt-split(负责人 11-16 20:48 在复盘页选「拆成『真卡着 N · 观察中 M』,只有真卡着标红」):
  //   观察中 = 没做完、不用他做、卡着 / 没开工(blocked / todo)、--wait-for 写成「日子:…」、日子还没过(今天或以后)、群里没有新回复
  //   (修完了等定时跑一轮 / 试跑满一周这类,到点机器会叫醒去核)。日子过了 ⇒ 回到真卡着、标红「日子 MM-DD 过了 N 天没核」(obsLateDays)。
  //   首屏、目录条、旧的卡着条都只认这一个函数。⚠ 与 board.py `_obs_row` 同一规则,改一边必须改另一边。
  var OBS_HIS = { decide: 1, 'do': 1, nudge: 1, stuck: 1 };
  function obsBase(r, f) {
    return !!f && f.open && !OBS_HIS[f.you || ''] && (f.st === 'blocked' || f.st === 'todo')
      && /^\s*日子\s*[:：]/.test(f.waitFor || '') && !r.getAttribute('data-chat-new');
  }
  function isObserving(r, f) { f = f || rowFacts(r); return obsBase(r, f) && f.eta !== null && f.eta >= today0(); }
  function obsLateDays(r, f) { f = f || rowFacts(r); return (obsBase(r, f) && f.eta !== null && f.eta < today0()) ? Math.max(1, Math.round((today0() - f.eta) / 864e5)) : 0; }
  // ⭐ 1117 J4(复盘 11-16:两周里同一行同一种提醒被报 3 次以上 74 组,提醒加了行为没变):写行时的提醒同一行同一种只报一次,
  //   报出那一刻 board.py 在行上记 data-hinted="记号@时间 …";改好了(那句不再报)记号拿掉(row / touch 都会核)。
  //   记号挂满 HINT_RED_H 小时还在 ⇒ 首屏「卡着的」标红(照 1116 第一句完成语 data-df-at 那条)。⚠ 与 board.py `_hinted_old` / HINT_RED_H 同一规则。
  var HINT_RED_H = 24;
  var HINT_LABEL = { 'wait-no-chat': '在等别人回话,却没登记是哪个群', handed: '写着交给别的线做,却还标着在做', 'say-waiting': '标着在做,第一句却在说等别人',
    'doing-waits-date': '标着在做,其实只是在等一个日子', 'part-done-no-left': '报了做完一部分,没写还差什么', 'after-other': '在等另一件做完,没排到它后面',
    'self-check-no-timer': '说到日子回来核,却没定叫醒', 'ball-elsewhere': '标着在做,写的却是别的线在动', 'doing-date-later': '标着在做,写的是到某天再看',
    'done-first': '没做完,第一句却在说做完了', 'ask-in-row': '行里向你要东西,却没挂卡' };
  function hintedOld(r, nowMs) {
    var v = r.getAttribute('data-hinted') || '', re = /([a-z][a-z0-9-]*)@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/g, m, best = null;
    var now = nowMs === undefined ? Date.now() : nowMs;
    while ((m = re.exec(v)) !== null) {
      var t = stampMs(m[2]); if (t === null) continue;
      var h = Math.floor((now - t) / 36e5);
      if (h >= HINT_RED_H && (!best || h > best.h)) best = { k: m[1], h: h };
    }
    return best;
  }
  // ⭐⭐ 1119 过了预计、球在 AI 这边(负责人 11-19 撤「这 N 件还没做完」提醒卡后的去处):没做完(todo / doing / blocked)、不标着要他(decide / do / nudge)、
  //   不在等(blocked + 没写类别或 wait + 写了在等谁 = 等外部 / 等日子,归 1113 那套)、预计日早于今天 ⇒ 是。到点该追叫醒本线;
  //   次日没处理 chaseOverdue 给天数,首屏「卡着的」标一行红「卡在 <线> · 过了预计 N 天」(不贴现状)。
  //   ⚠ 与 board.py `_late_row` 同一规则,改一边必须改另一边(selftest 逐条核)。
  var LATE_ST = { todo: 1, doing: 1, blocked: 1 }, LATE_MINE = { decide: 1, 'do': 1, nudge: 1 }, LATE_YOU = { decide: 1, 'do': 1, nudge: 1, wait: 1, stuck: 1 };
  function lateRow(r, nowMs) {
    var st = r.getAttribute('data-status') || ''; if (!LATE_ST[st]) return false;
    var ys = r.getAttribute('data-you-src'), yr = ys === null ? r.getAttribute('data-you') : (ys === '' ? null : ys), you = (yr && LATE_YOU[yr]) ? yr : null;
    if (you && LATE_MINE[you]) return false;
    if (st === 'blocked' && (!you || you === 'wait') && (r.getAttribute('data-wait-for') || '').trim()) return false;
    var em = /^(\d{1,2})-(\d{1,2})$/.exec((r.getAttribute('data-eta') || '').trim()), e = em ? mdDate(em[1], em[2], 'near') : null;
    if (e === null) return false;
    var t = new Date(nowMs === undefined ? Date.now() : nowMs); t.setHours(0, 0, 0, 0);
    return e < t.getTime();
  }
  function boardLineName(fallback) { return String(document.title || '').replace(/\s*状态板[\s\S]*$/, '').trim() || (fallback === undefined ? '这条线' : fallback); }
  // 1208 做完却没写结论的行上那枚灰标:写明哪条线欠、不用他管(与 board.py _NORES_TAG 同一句)
  function noresTag() { var n = boardLineName(); return (n === '这条线' ? '这条线' : n + ' 线') + '还没写结论 · 不用你管'; }
  // ⭐ 1117 J 共用判据 结束
  function rowMovedAt(r) {   // → { t: 毫秒或 null, src: 'txt' | 'upd' | 'fp0' | null }
    var ks = [['data-txt-at', 'txt'], ['data-upd', 'upd'], ['data-fp0', 'fp0']];
    for (var i = 0; i < ks.length; i++) { var t = stampMs(r.getAttribute(ks[i][0])); if (t !== null) return { t: t, src: ks[i][1] }; }
    return { t: null, src: null };
  }
  // 1104:「上次核过」= data-txt-at 与 data-chk-at(`row --checked`)里晚的那个;都没有退回 data-upd → data-fp0(与 board.py `_row_checked_at` 同一规则)
  function rowCheckedAt(r) {
    var a = stampMs(r.getAttribute('data-txt-at')), b = stampMs(r.getAttribute('data-chk-at'));
    if (a !== null || b !== null) return (b !== null && (a === null || b > a)) ? { t: b, src: 'chk' } : { t: a, src: 'txt' };
    var mv = rowMovedAt(r); return mv;
  }
  function movedLabel(mv) {   // 与 board.py `_moved_label` 同一规则(按日历日数)
    if (mv.t === null) return '没记过';
    var d0 = new Date(mv.t); d0.setHours(0, 0, 0, 0);
    var days = Math.round((today0() - d0.getTime()) / DAY_MS), d = new Date(mv.t);
    if (mv.src === 'fp0') return days <= 0 ? '今天才开始记' : days + ' 天没动过';
    var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    if (days <= 0) return '今天 ' + hm;
    return days === 1 ? '昨天 ' + hm : days + ' 天前';   // 昨天带钟点(同 board.py)
  }
  function paintDoingTop() { try {
    var ID = ['doing', 'top'].join('-');             // ⚠ 别写字面量:它是 kit 自己建的,页面里本来就没有
    var host = document.getElementById(ID), items = [], now = Date.now();
    document.querySelectorAll('.crow[data-status="doing"]').forEach(function (r, i) {
      var cd = r.closest('.card');
      if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
      var f = rowFacts(r), mv = rowMovedAt(r), hours = mv.t === null ? null : (now - mv.t) / 36e5;
      items.push({ r: r, i: i, f: f, mv: mv, hours: hours, his: !!BALL_HIS[f.you || ''],
                   stale: hours !== null && hours > DOING_STALE_HOURS && !BALL_HIS[f.you || ''] });
    });
    if (!items.length) { if (host) { host.textContent = ''; host.style.display = 'none'; } return; }
    if (!host) {
      host = document.createElement('div'); host.id = ID;
      var bk = document.getElementById(['blocked', 'first'].join('-'));
      var an = bk || document.querySelector('.northstar, .north') || document.getElementById('freshness');
      if (!an || !an.parentNode) return;
      an.parentNode.insertBefore(host, an.nextSibling);      // 「卡着的」索引正下方;它不存在时 = 它本该在的位置(大方向之后、目录条之前)
    }
    host.style.display = ''; host.textContent = '';
    items.sort(function (a, b) {                              // 最久没动的在最前;没记过的排最后;同样久的按板上顺序
      if ((a.mv.t === null) !== (b.mv.t === null)) return a.mv.t === null ? 1 : -1;
      return ((a.mv.t || 0) - (b.mv.t || 0)) || (a.i - b.i);
    });
    var nStale = items.filter(function (x) { return x.stale; }).length;
    var t = document.createElement('div'); t.classList.add('dgt-t');
    var tb = document.createElement('b'); tb.textContent = '在做的 ' + items.length + ' 件'; t.appendChild(tb);
    var sub = document.createElement('span'); sub.classList.add('dgt-sub');
    sub.textContent = (nStale ? '其中 ' + nStale + ' 件超过一天没动 · ' : '') + '最久没动的在最前 —— 点一行跳到「你交代的」里那一行';
    t.appendChild(sub); host.appendChild(t);
    items.forEach(function (it, k) {
      var a = document.createElement('a'); a.classList.add('dgt-row'); if (it.stale) a.classList.add('dgt-stale');
      a.href = '#' + (it.r.id || '');
      a.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(it.r); });
      var full = rowTitleText(it.r) || '(没写标题的行)', when = movedLabel(it.mv);
      if (it.stale) {
        var fl = document.createElement('span'); fl.classList.add('dgt-flag');
        fl.textContent = it.hours < 48 ? '一天没动' : Math.floor(it.hours / 24) + ' 天没动'; a.appendChild(fl);
      }
      var x = document.createElement('span'); x.classList.add('dgt-text'); x.textContent = full; a.appendChild(x);
      var w = document.createElement('span'); w.classList.add('dgt-when');
      w.textContent = (it.mv.src === 'fp0' || it.mv.t === null ? when : '上次动 ' + when) + (it.his ? ' · 等你' : ''); a.appendChild(w);
      if (it.f.er && it.f.eta !== null) {
        var e = document.createElement('span'); e.classList.add('dgt-eta'); if (it.f.late) e.classList.add('dgt-late');
        e.textContent = '预计 ' + fmtMD(it.f.eta) + (it.f.late ? ' · 过了 ' + it.f.late + ' 天' : ''); a.appendChild(e);
      }
      a.title = full + '(' + (it.mv.t === null ? '这一行还没记过上次动的时间,下一次刷板会记上'
        : (it.mv.src === 'fp0' ? '从 ' : '上次动 ') + String(it.r.getAttribute(it.mv.src === 'txt' ? 'data-txt-at' : it.mv.src === 'upd' ? 'data-upd' : 'data-fp0')).replace('T', ' ') + (it.mv.src === 'fp0' ? ' 开始记,之后文字没变过' : ''))
        + ';点了跳到这一行)';
      if (k >= DOING_SHOW) a.hidden = true;
      host.appendChild(a);
    });
    if (items.length > DOING_SHOW) {
      var more = document.createElement('a'); more.classList.add('dgt-more'); more.href = '#';
      more.textContent = '还有 ' + (items.length - DOING_SHOW) + ' 件';
      more.addEventListener('click', function (ev) {
        ev.preventDefault();
        Array.prototype.forEach.call(host.querySelectorAll('.dgt-row'), function (y) { y.hidden = false; });
        more.remove();
      });
      host.appendChild(more);
    }
  } catch (e) {} }

  // ⭐ 目录条(0907 负责人拍「五区收成三块」):新形态的板(有「要你的」区)由 kit 按区生成板顶目录,
  //   每格 = 区名 + 件数,点哪个跳哪个;「你交代的」那格按行状态数 ✓●○◎❗。作者只写一句话(.say)。
  //   ⛔ 旧形态(五区手写一眼条)的板不动 —— 各线自己搬。
  function paintToc() {
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy) return;
    var TOC = ['board', 'toc'].join('-');            // ⚠ 别写字面量:它是 kit 自己建的,页面里本来就没有
    var host = document.getElementById(TOC);
    if (!host) { host = document.createElement('div'); host.id = TOC;
      var anchorEl = document.querySelector('.northstar') || document.getElementById('freshness');
      if (anchorEl && anchorEl.parentNode) anchorEl.parentNode.insertBefore(host, anchorEl.nextSibling); else return; }
    host.textContent = '';
    function cell(zone, label, parts, urgent, big) {
      var a = document.createElement('a'); a.classList.add('toc-cell'); if (urgent) a.classList.add('toc-urgent');
      a.href = '#' + zone.id;
      a.addEventListener('click', function (ev) { ev.preventDefault(); scrollPin(zone, 'start'); });   // 1114:走 scrollPin;连点别的格 = 新跳撤旧跳
      // ⭐ 0922 负责人拍可视化②:每格先一个大数字(没做完几件 / 要你几件 / 排队几张),扫一眼就够;小字留在下面
      if (big !== undefined && big !== null) { var bn = document.createElement('em'); bn.classList.add('toc-n'); bn.textContent = big; a.appendChild(bn); a.classList.add('toc-tile'); }
      var b = document.createElement('b'); b.textContent = label; a.appendChild(b);
      var sm = document.createElement('span'); sm.textContent = parts; a.appendChild(sm);
      host.appendChild(a);
    }
    var nText = function (z) { var n = z.querySelector('.n'); var m = n && (n.textContent || '').match(/\d+/); return m ? m[0] : '?'; };
    var zc = document.getElementById(['zone-', '你交代的'].join(''));
    if (zc) {
      // ⭐ 0914(㊴ 第 5 条):这一格直接答他的两问 —— 没做完几件、其中要你动的几件、过期几件;红 = 有要你的或有过期。
      //   没做完的不管折在哪都算(0914 #4760:折起来的 ● 不许消失);做完的照 0908 口径:已读留档的、作者折叠的不算。
      var c = { open: 0, you: 0, late: 0, done: 0, archived: 0, blk: 0, watch: 0, obs: 0 };
      document.querySelectorAll('.crow[data-status]').forEach(function (r) {
        var cd = r.closest('.card');
        if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0 || cd.hasAttribute('data-sub')) return;
        var fx = rowFacts(r), det = r.closest('details');
        // ⭐ 0916(#4898):这里原先写的是 `!det` —— 一刀切掉所有折叠,而**做完的行正是 kit 自己收进抽屉的**
        //   ⇒ 「做完」那个数恒为 0(本线实测:65 行里 62 行 done,62 行全在 details 里,格子显示「做完 0」)。
        //   🔑 上面那句注释写的口径本来就是对的:**已读留档的、作者折叠的不算** —— 它没说「所有折叠都不算」。
        //   · `.rdrawer-old`(「更早做完、你还没点的 N 件 —— **不是留档**」)是 kit 自己收的 ⇒ **要算**;
        //   · `.rdrawer-done`(「已读、做完的 N 件 —— 留档」)⇒ 不算(0908 口径);
        //   · 作者自己写的折叠(「顺手做的」)⇒ 不算(同 0908)。
        var kitOld = det && det.classList && det.classList.contains('rdrawer-old');
        var kitDrawer = det && det.classList && det.classList.contains('rdrawer');
        if (fx.open) { c.open++; if (fx.you === 'decide' || fx.you === 'do' || fx.you === 'nudge') c.you++; else if (isObserving(r, fx)) c.obs++; else if (fx.st === 'blocked') c.blk++; else if (fx.st === 'watch') c.watch++; if (fx.late) c.late++; }
        // ⭐ 0921 负责人拍(#4820):「一定减少手填…能用机器直接自动算的,就让机器自动去算掉」。
        //   原来三处三个口径:区头手填「47 件」(含顺手做的)· 目录条「+29 已读」(那 29 其实是顺手做的,**标签错了**)· 汇总条重复计数。
        //   ⇒ 只剩一套数:做完 = kit 自己收起的(抽屉里 + 露在外面的);作者自己的折叠(「顺手做的」)单列,按它自己的名字叫。
        else if (fx.st === 'done') { if (!det || kitOld || kitDrawer) c.done++; else { c.archived++; var sm0 = det.querySelector('summary'); if (sm0 && /顺手/.test(sm0.textContent || '')) c.aside = 'side'; } }
      });
      // ⭐ 0916(#4898)⛔ 这里【没有】上「该格算 0 就报错」那道闸 —— 它抓不到真发作的那个形态:
      //   出事时格子显示的是「没做完 3 · 做完 0」,open 不是 0;而且旧口径在机器看来是自洽的
      //   (done 全被算进「排除」,等式照样成立)⇒ 那种闸只会让人以为有保护。
      //   ✅ 改成**让被排除的数可见**:留档的件数直接写在格子上,数字再消失他一眼看得出。
      cell(zc, '你交代的', '没做完 ' + c.open + (c.you ? ' · 要你 ' + c.you : '') + (c.late ? ' · 过期 ' + c.late : '')
        + ' · 做完 ' + c.done + '(已收起)' + (c.archived ? ' · ' + (c.aside === 'side' ? '顺手做的 ' : '另折起来的 ') + c.archived : ''), c.you > 0 || c.late > 0, c.open);
      // ⭐ 0922 负责人拍可视化②:目录条最上面一根按颜色分段的条 —— 「你交代的」全部行:等你(红)· 卡在别处(橙)· 在做(蓝)· 长期看(灰)· 做完(绿)。
      //   数和上面格子同一次循环算出来,⛔ 不另数一遍(两处数不同 = 板自相矛盾)。
      var doing = c.open - c.you - c.blk - c.watch - c.obs, tot = c.open + c.done;   // 1117 J6:观察中单独一段(isObserving)
      if (tot > 0) {
        var stk = document.createElement('div'); stk.classList.add('toc-stack');
        var bar = document.createElement('div'); bar.classList.add('ts-bar'); var lg = document.createElement('div'); lg.classList.add('ts-lg');
        [['ts-you', c.you, '等你'], ['ts-blk', c.blk, '卡在别处'], ['ts-obs', c.obs, '观察中'], ['ts-doing', doing, '在做'], ['ts-watch', c.watch, '长期看着'], ['ts-done', c.done, '做完']].forEach(function (k) {
          if (!k[1]) return;   // ⚠ 类名写全:lint 从脚本里扫类名,拼出来的 'ts-' + x 会被当成一个没定义的 .ts-(0922 全机 13 块当场红)
          var sp = document.createElement('span'); sp.classList.add(k[0]); sp.style.flex = k[1]; sp.title = k[2] + ' ' + k[1]; bar.appendChild(sp);
          var li = document.createElement('span'); var sw = document.createElement('i'); sw.classList.add(k[0]); li.appendChild(sw); li.appendChild(document.createTextNode(k[2] + ' ' + k[1])); lg.appendChild(li);
        });
        var cap = document.createElement('div'); cap.classList.add('ts-cap'); cap.textContent = '你交代的 ' + tot + ' 件';
        stk.appendChild(cap); stk.appendChild(bar); stk.appendChild(lg); host.insertBefore(stk, host.firstChild);
      }
      // ⭐ 区头那个数也由这里写 —— ⛔ 不再手填(0921 手填的「47 件」和他看得见的 5 行对不上,读起来像丢了 42 件)
      var zn = zc.querySelector('.n');
      if (zn) { zn.textContent = '没做完 ' + c.open + ' 件'; zn.title = '机器按行的状态现算,不是手填的'; }
      // ⭐ 0922 状态板 v1.3:作者自己的折叠(「顺手做的(你没派、但做了)30 件」)标题里那个数也是手填的 ——
      //   上面目录格已按行现算成 28,标题还写 30(prune 搬走了几行、新加了一行,没人改它)⇒ 同一件事两个数,就在同一屏。
      //   ⇒ 「你交代的」里作者写的「顺手做的」折叠,标题里的「N 件」换成里面真有的行数;kit 自己的抽屉不碰(它们本来就现算)。
      document.querySelectorAll('details').forEach(function (det) {
        if (det.classList.contains('rdrawer') || det.classList.contains('rdrawer-old')) return;
        var cd = det.closest('.card'); if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0) return;
        var sm = det.querySelector(':scope > summary');
        //   0924 扩:「更早做完的 46 件」(cc控制,v2.2 交接时手填,做完的行搬去留档后实有 14)同一个病 ⇒ 也认「做完的 N 件」,
        //     ⚠ 排除「没做完的 / 未做完的 / 还没做完的 N 件」(总控那种标题,数的是浮出去的行)。全机 0924 扫过:只多命中这一处。
        if (!sm || !(/顺手|没派/.test(sm.textContent || '') || /(^|[^没未还])做完的\s*\d+\s*件/.test(sm.textContent || ''))) return;
        //   ⚠ 只认「顺手做的 / 没派但做了」:别的折叠标题里的数另有含义(总控「9/10 派的 11 件(没做完的 2 件浮在最上面)」——
        //     浮出去的行不在折叠里,按行数一换就成了 9),全机 0922 扫过 10 个带数的标题才收窄到这两种。
        var rows = det.querySelectorAll('.crow[data-status]').length; if (!rows) return;
        var tw = document.createTreeWalker(sm, NodeFilter.SHOW_TEXT, null), nd, done = false;
        while (!done && (nd = tw.nextNode())) {
          if (/\d+\s*件/.test(nd.nodeValue)) { nd.nodeValue = nd.nodeValue.replace(/\d+(\s*件)/, rows + '$1'); done = true; }
        }
      });
    }
    var ny = nText(zy);
    cell(zy, '要你的', ny + ' 件' + ansTocNote(), ny !== '0' && ny !== '?', ny);   // 1006:「· 已答 K」只追加在小字里,N 不动(它和服务端检查绑着)
    var zq = document.getElementById(['zone-', '排队中的活'].join(''));
    if (zq) cell(zq, '排队中的活', nText(zq) + ' 张', false, nText(zq));
    // 0907 负责人:「右边那一堆小字我大概会直接跳过,去掉」⇒ 目录条只放格子;.say 若还写着就藏掉,不渲染
    var say = document.querySelector('.say'); if (say) say.hidden = true;
  }
  // ⚠ 还有一种:作者直接散写在 .txt 里、不属于任何字段的文字(0921 iOS ㉓:「第一阶段已合进主干…而且比预想省…」)
  //   —— 连字段都没有,任何按字段查的闸都看不见它。⇒ 把第一个 <b>(标题)之后的散写文字 / 行内标签收成一块再处理。
  function wrapLoose(txt) {
    if (txt.hasAttribute('data-loose')) return; txt.setAttribute('data-loose', '1');
    var kids = Array.prototype.slice.call(txt.childNodes), group = [], seenTitle = false;
    function flush() {
      var t = group.map(function (n) { return n.textContent || ''; }).join('').trim();
      if (t.length > 0 && group.length) {
        var w = document.createElement('span'); w.classList.add('tame-loose');
        txt.insertBefore(w, group[0]); group.forEach(function (n) { w.appendChild(n); });
      }
      group = [];
    }
    kids.forEach(function (n) {
      var inline = n.nodeType === 3 || (n.nodeType === 1 && /^(B|STRONG|I|EM|CODE|A|U|SMALL|SUP|SUB|KBD)$/.test(n.tagName) && !n.className);
      if (!seenTitle && n.nodeType === 1 && n.tagName === 'B') { seenTitle = true; return; }
      if (seenTitle && inline) { group.push(n); return; }
      flush();
    });
    flush();
  }
  // ⭐ 1020(Harness v2.5 报,全机实查 26 张 ask 卡里 23 张):`board.py ask` 把问题同时写进标题 h2.q 和下面那行灰字 .lede,
  //   他每张卡读两遍同一句、白占一行。⇒ 灰字和标题一字不差就不显示(源文件不动,搜索照样搜得到)。
  function hideDupLede() {
    document.querySelectorAll('.card').forEach(function (cd) {
      var q = cd.querySelector('h2.q'), l = cd.querySelector('.lede');
      if (!q || !l || l.hasAttribute('data-dup')) return;
      var n = function (x) { return (x.textContent || '').replace(/\s+/g, ' ').trim(); };
      if (n(q) && n(q) === n(l)) { l.setAttribute('data-dup', '1'); l.hidden = true; }
    });
  }
  // ⭐ 1020 负责人:「你那个标题,那个大字那里,是不是应该先写结论,再写我当时的原话?…原话现在作为标题的话,我只能看到我的需求,但我不知道你做了什么」
  //   ⇒ 只在显示层:做完(data-status=done)且有结论(.res)的行,把结论挪到标题前面当大字,原话标题退成一行灰字「你当时说」。
  //   源文件不动(touch / lint / rows 照旧按原结构读);标题 <b> 还在,rowTitleText 照样取得到原话。
  function doneResFirst() {
    document.querySelectorAll('.crow[data-status="done"] > .txt').forEach(function (t) {
      if (t.hasAttribute('data-resfirst')) return;
      var r = t.querySelector(':scope > .res'), b = t.querySelector(':scope > b');
      if (!r || !b) return;
      t.setAttribute('data-resfirst', '1');
      // ⭐ 1020 晚 负责人:「单独看这个标题,其实我也看不懂…简单的说一下这个事情是什么,然后以及做了什么」
      //   ⇒ 行上有作者写的人话总结(data-sum,`answer --done --sum` / `row --covered-by --sum` 写的)就拿它当大字,结论退到原话下面当细节;没有的老行照旧结论在前。
      var sm = (t.parentNode.getAttribute('data-sum') || '').trim();
      if (sm) {
        var hd = document.createElement('span'); hd.classList.add('rsum'); hd.textContent = sm;
        t.classList.add('sum-first'); t.insertBefore(hd, t.firstChild);
      } else { t.classList.add('res-first'); t.insertBefore(r, t.firstChild); }
    });
  }
  function tameAll() {
    hideDupLede();
    doneResFirst();
    document.querySelectorAll('.crow .txt').forEach(function (t) {
      if (t.closest('details:not([open])')) return;
      wrapLoose(t);
    });
    linkifyBare();
    markPlanLinks();   // 1210 #d41d:要在 linkifyBare 之后,它新造的链接也要认
  }

  // ⭐ 1001 负责人(对总控线说):「你的状态板这个链接完全有问题,我没有办法点进方案板去看。」
  //   作者把网址写成了文字(`board.py ask --why "…http://…"` 会转义;手写的行里也有),板上印出来是一串点不动的字,lint 还 PASS。
  //   ⇒ 显示这一层直接保证:卡 / 行 / 说明段里写成文字的网址,打开时一律变成可点、新标签页。⛔ 不靠作者记得包 <a>。
  //   ⚠ 不改字(textContent 一个字不变,搜索与指纹照旧);已经在 <a> 里的不动;板顶「没在自动更新」那条里的地址不动。
  //   ⚠ 收折后露出来的那一句是按字数截的 ⇒ 网址可能被截掉一半:露出来的那半截照样可点,指向全文里以它开头的那个完整网址;
  //     全文里对不上的(截在了别处)不动 —— 半截网址点过去是 404,比点不动更糟。
  var URL_RE = /https?:\/\/[^\s<>"'，。；、）)】」』]+/g;
  // ⭐ 1210 #d41d(负责人 19:02 验收卡上:「这个打开方案页…老是藏在这个字里,我老是看不到,我都不知道原来这里有个按键」):
  //   「去哪看」里的方案页链接原来和正文同色同字号、只有下划线。凡是指向本机方案页(/proposals/)或文字就是「打开方案页」的链接,
  //   一律改成按钮样子(.plan-btn,文字补「↗」);其余网址链接改成蓝色加粗,一眼看得出能点。幂等。
  //   否过什么、为什么:⛔ 不改 board.py 写进板里的标记 —— 只改显示,已挂着的旧卡也立刻变。
  function markPlanLinks() { try {
    Array.prototype.forEach.call(document.querySelectorAll('a.autolink:not(.plan-btn)'), function (a) {
      var h = a.getAttribute('href') || '', t = (a.textContent || '').trim();
      if (t !== '打开方案页' && !/\/proposals\//.test(h)) return;
      a.classList.add('plan-btn');
      if (/^https?:\/\//.test(t)) a.textContent = '打开方案页';
      if ((a.textContent || '').indexOf('↗') < 0) a.textContent = a.textContent.trim() + ' ↗';
      a.target = '_blank'; a.rel = 'noopener';
    });
  } catch (e) {} }
  function linkifyBare() { try {
    var roots = document.querySelectorAll('.card, .crow, .lede, .northstar, .north');
    Array.prototype.forEach.call(roots, function (root) {
      var tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null), nd, todo = [];
      while ((nd = tw.nextNode())) {
        if (nd.nodeValue.indexOf('http') < 0) continue;
        var pe = nd.parentElement;
        if (!pe || pe.closest('a, script, style, textarea, #board-liveness')) continue;
        todo.push(nd);
      }
      todo.forEach(function (nd) {
        var t = nd.nodeValue, sum = nd.parentElement.closest('.tame-sum'), whole = null, out = [], last = 0, m;
        if (sum && sum.parentNode) {
          var fullEl = sum.parentNode.querySelector('.tame-full');
          whole = ((fullEl && fullEl.textContent) || '').match(URL_RE) || [];
        }
        URL_RE.lastIndex = 0;
        while ((m = URL_RE.exec(t))) {
          var u = m[0].replace(/[.,;:!?…]+$/, '');
          var href = u;
          if (whole) {
            href = null;
            for (var wi = 0; wi < whole.length; wi++) {
              var w = whole[wi].replace(/[.,;:!?…]+$/, '');
              if (w === u || (u.length >= 12 && w.indexOf(u) === 0)) { href = w; break; }
            }
          }
          if (u.length < 12 || !href) continue;
          if (m.index > last) out.push(document.createTextNode(t.slice(last, m.index)));
          var a = document.createElement('a');
          a.href = href; a.target = '_blank'; a.rel = 'noopener'; a.classList.add('autolink'); a.textContent = u;
          a.addEventListener('click', function (ev) { ev.stopPropagation(); });
          out.push(a); last = m.index + u.length;
        }
        if (!out.length) return;
        if (last < t.length) out.push(document.createTextNode(t.slice(last)));
        var par = nd.parentNode; out.forEach(function (x) { par.insertBefore(x, nd); }); par.removeChild(nd);
      });
    });
  } catch (e) {} }

  // ⭐ 0928(示例-基建 v1.3 转负责人:「完全没有办法读」):卡里表格第一列在外壳里是「短标签」列 —— 不换行、只占最窄。
  //   作者一旦在第一列放了一整段话,整行被撑出卡外、其余列被挤到看不见(面板宽 760 时实测:第一列 714px、另两列 34/37px),lint 照样 PASS。
  //   ⇒ 第一列超过 16 个字的格子放开换行、占三分之一宽;短标签照旧紧凑。⛔ 不靠作者记得「第一列只放短标签」,也不加闸逼他改。
  function wrapLongFirstCells() { try {
    document.querySelectorAll('.card td:first-child, .body td:first-child, details td:first-child').forEach(function (td) {
      if ((td.textContent || '').replace(/\s+/g, '').length > 16) td.classList.add('td-wrap');
    });
  } catch (e) {} }

  orderZones();
  wrapLongFirstCells();   // 0928:表格第一列一整段话时放开换行(见函数注释)
  paintStale();      // 0928:过期提醒卡现算 —— 必须在 orderYours 之前(新插的卡要参与排序)、paintToc 之前
  paintRowYou();     // 0928:「你交代的」里标着要你拍 / 动手 / 去催的行 —— 文件里没有那张卡(还没被新版 touch 过)才现画;同样要在排序与目录条之前
  orderYours();
  ansZoneHead();     // 1110:区头「要你的 N 件」按此刻真有的卡现算 —— 机器卡画完 / 撤完之后、目录条读它之前
  paintToc();
  paintBlocked();
  paintDoingTop();   // 1009:首屏「在做的」—— 必须在 paintBlocked 之后(它要贴在「卡着的」索引正下方)
  paintTried();      // 1208:没在真入口试过 / 答应的钟点(见 promiseOf 上方)
  tameAll();

  // ⭐⭐⭐ 2026-10-06 负责人拍(状态板 v1.5):「要你的」卡上直接答 —— 点选项 / 自己写一段,点完当场记到本机,不靠 AI 回来改板。
  //   他的原话(需求正本):
  //     「点了当场记到板上,这个我觉得是 OK 的」
  //     「自动去发肯定是有问题的,因为我很多时候我喜欢攒着一大波事项统一回复」
  //     「有些事项我没有办法简单的用 A 选项、B 选项、C 选项来解决…可能是 A 选项加一些我的补充内容,或者说…可能是我自己想到的 D 选项」
  //     「如果能复制 N 件的话,那我想什么时候复制什么时候复制…我可以和其他事情攒着一起发」
  //   ⚠ 这不是 0923 被他否掉的「板上就地回复」:那次否的是「通过状态板来发消息」。这里**只记、不发** ——
  //     ⛔ 绝不自动发送任何东西、不调任何会发消息的接口;把答复交给这条线 = 他点「复制这 N 件」再自己粘进对话,想攒到什么时候都行。
  //   接口(boards-server.py `_ans_get` / `_ans_post`,只绑回环):
  //     GET  /_answers?page=<板文件名>  → {"answers": {<卡的 data-ack>: {q, choice, note, ts[, copied]}}}
  //     POST /_answer {page, id, q, choice, note, ts} 记一条(同 id 覆盖)· {page, id, clear:true} 撤回 · {page, copied:[id…], ts} 标「这几条他已复制」
  //   只管**作者写的卡**:机器生成的卡(等你的行 / 过期提醒 / 去催 / 卡在你身上 / 排队 / 主线 / 占位卡)不加 —— 那些卡没有一个「答案」可记,答的是它列的每一行。
  //   否过用 localStorage 当回答真相：它只兜还没收到存档确认的输入，交付状态从伺服端取。
  //   ⚠ 类名一律 classList.add 写全名(lint 的孤儿类检查只认这种写法);他输入的字只走 textContent / value,⛔ 不拼 innerHTML。
  //   ⚠ 「要你的 N 件」那个数不碰(和服务端检查绑着);已答的只在目录格小字里追加「· 已答 K」,并在 orderYours 排好的顺序上把已答的挪到最后。
  // ⭐ 1020 负责人:「我在状态板外面点了拆,然后在方案板里面点了其他…根本不同步…我在外面点的和里面点的一定应该是一样的」
  //   ⇒ 卡带 data-deep-q / data-deep-page(`ask --deep-q`)= 它和方案页那一题是**同一道题**:卡上点 ⇒ 同时记到方案页那一题;
  //     方案页上点 ⇒ 卡上显示那一项;两边不一样以最后点的为准;撤回两边一起撤。
  var ANS_LINK = {};   // 卡的 data-ack → {choice, note, ts}:方案页那一题上他的答案(choice 已换成卡的写法:「其他」= '')
  var LINK_OTHER = '其他(我自己写)';   // = plan.py 的 OTHER
  function ansEff(rec) {
    var a = ANS[rec.id], b = ANS_LINK[rec.id];
    if (!b) return a ? { a: a, via: '' } : null;
    if (!a) return { a: b, via: '方案页' };
    return (Date.parse(b.ts) || 0) > (Date.parse(a.ts) || 0) ? { a: b, via: '方案页' } : { a: a, via: '' };
  }
  var ANS_PROP = {};   // 卡的 data-ack → {ts, n}:这张卡挂着的方案页上他答过(1014,见 ansPaintCard)
  var ANS_PROP_PEND = {};   // 卡的 data-ack → {方案页: [没交的题 id]}(1026 晚:这些没交 ⇒ 卡不算已答,右下角按钮一起交)
  function ansPropPend(id) { var m = ANS_PROP_PEND[id] || {}, n = 0; Object.keys(m).forEach(function (pg) { n += m[pg].length; }); return n; }
  var ANS = {}, ANS_CARDS = [], ANS_CHAIN = Promise.resolve(), ANS_JUST = null;
  // 1110 子线投影:ANS = 本板那份(ANS_OWN)+ 投影卡各自子板那份(ANS_P[子板])合起来的视图,只经 ansAdopt 改
  var ANS_OWN = {}, ANS_P = {}, ANS_DRAFTS = {}, ANS_DRAFTS_OWN = {}, ANS_DRAFTS_P = {}, ANS_LAST_RESP = Object.create(null);
  var ANS_PRIOR_OWN = {}, ANS_PRIOR_P = {}, ANS_REPL_OWN = {}, ANS_REPL_P = {};
  var PROJ_IDS = {}, PROJ_ROWS = {}, PROJ_GEN = {}, PROJ_SIG = null, PROJ_VIS = false, LINK_TICK = false, DRAFT_LEFT = {};
  var PROJ_TICK = 60000;   // 依据: 与同侪条 paintPeers 同一 60 秒节奏(名单 / 子板变了只提示换页,不必更勤)
  var ANS_MACHINE = /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/;
  var ANS_PAGE = (function () { var p = location.pathname.split('/').pop() || ''; try { return decodeURIComponent(p); } catch (e) { return p; } })();
  var ANS_FAIL = '没记上,本机看板服务没开';
  function ansEl(tag, text) {   // ⚠ 类名不从这里传:每处自己调 classList 的 add、写类的全名,lint 才扫得到(⛔ 注释里也别写出那个调用的样子 —— lint 连注释一起扫)
    var el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function ansFlat(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function ansNow(minMs) {   // 本地时间 + 时区,例 2026-10-06T15:20:31+08:00(给 AI 读的那份里时间不该要人换算)
    var ms = Date.now();
    if (typeof minMs === 'number' && !isNaN(minMs) && minMs > ms) ms = minMs;
    var d = new Date(ms), p = function (n) { return ('0' + n).slice(-2); }, o = -d.getTimezoneOffset(), a = Math.abs(o);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
      + (o >= 0 ? '+' : '-') + p(Math.floor(a / 60)) + ':' + p(a % 60);
  }
  function ansWhen(ts, timeOnly) {
    var t = Date.parse(ts);
    if (isNaN(t)) return String(ts || '').slice(0, 16);
    var d = new Date(t), hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    return timeOnly ? hm : fmtMD(t) + ' ' + hm;
  }
  function ansIsAuthorCard(cd) {
    var id = cd.getAttribute('data-ack') || '';
    if (!id || !inYours(cd)) return false;                        // 没编号的卡记不了(答案按 data-ack 存);卡里套的卡不算
    if (ANS_MACHINE.test(id) || isYoursPlaceholder(cd) || (typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))) return false;
    var machine = false;
    cd.querySelectorAll('.chips .chip').forEach(function (c) { if (/机器生成/.test(c.textContent || '')) machine = true; });
    return !machine;
  }
  var ANS_FETCH_SEQ = Object.create(null), ANS_WRITE_EPOCH = Object.create(null), ANS_LATE_FOLLOWUPS = Object.create(null);
  function ansAdoptLateFollowups(lf, page) {
    if (!lf || typeof lf !== 'object' || Array.isArray(lf)) return;
    var pg = page || ANS_PAGE;
    ANS_LATE_FOLLOWUPS[pg] = lf;
  }
  function ansGetLateFollowup(id, page) {
    var pg = page || ANS_PAGE;
    var map = ANS_LATE_FOLLOWUPS[pg];
    if (!map || !Object.prototype.hasOwnProperty.call(map, id)) return null;
    var v = map[id];
    if (Array.isArray(v)) return v.length ? v[v.length - 1] : null;
    return (v && typeof v === 'object') ? v : null;
  }
  function ansAdoptSingleLateFollowup(id, lf, page) {
    if (!id || !lf || typeof lf !== 'object' || Array.isArray(lf)) return;
    var pg = page || ANS_PAGE;
    var map = ANS_LATE_FOLLOWUPS[pg];
    if (!map || typeof map !== 'object' || Array.isArray(map)) map = ANS_LATE_FOLLOWUPS[pg] = {};
    map[id] = lf;
  }
  function ansLateFollowupReceipt(resp) {
    if (!resp || typeof resp !== 'object') return null;
    if (resp._httpStatus && (resp._httpStatus < 200 || resp._httpStatus >= 300)) return null;
    if (resp.ok !== true) return null;
    var lf = resp.late_followup;
    if (!lf || typeof lf !== 'object' || Array.isArray(lf)) return null;
    if (lf.ok !== true) return null;
    if (lf.handled === false) return null;
    if (lf.stale_rejected) return null;
    var ds = String(lf.delivery_status || '').toLowerCase();
    var st = String(lf.status || '').toLowerCase();
    if (ds === 'unknown' || ds === 'failed' || ds === 'no_owner' || ds === 'stale_rejected' || ds === 'staged') return null;
    if (ds !== 'delivered' && ds !== 'already_received') return null;
    if (st && st !== 'submitted_followup' && st !== 'confirmed_same') return null;
    return lf;
  }
  function ansBumpWriteEpoch(page) {
    var pg = page || ANS_PAGE;
    ANS_WRITE_EPOCH[pg] = (ANS_WRITE_EPOCH[pg] || 0) + 1;
    return ANS_WRITE_EPOCH[pg];
  }
  function ansNormPageName(page) {
    var raw = String(page || '').trim();
    if (!raw) return '';
    try { raw = decodeURIComponent(raw); } catch (e) {}
    var idx = raw.lastIndexOf('/');
    return (idx >= 0 ? raw.slice(idx + 1) : raw).trim();
  }
  function ansAdoptPriorEvidence(j, page) {
    if (!j || typeof j !== 'object' || Array.isArray(j)) return;
    var isChild = !!(page && ansNormPageName(page) !== ansNormPageName(ANS_PAGE));
    var pr = (j.prior_replies && typeof j.prior_replies === 'object' && !Array.isArray(j.prior_replies)) ? j.prior_replies : null;
    var rp = (j.card_replacements && typeof j.card_replacements === 'object' && !Array.isArray(j.card_replacements)) ? j.card_replacements : null;
    if (isChild) {
      ANS_PRIOR_P[page] = pr || {};
      ANS_REPL_P[page] = rp || {};
    } else {
      ANS_PRIOR_OWN = pr || {};
      ANS_REPL_OWN = rp || {};
    }
  }
  function ansFetchRemote(page, onDone) {
    if (!HTTP) return Promise.resolve({ stale: false, j: null });
    var pg = page || ANS_PAGE;
    var seq = (ANS_FETCH_SEQ[pg] = (ANS_FETCH_SEQ[pg] || 0) + 1);
    var writeEpoch = ANS_WRITE_EPOCH[pg] || 0;
    return fetch('/_answers?page=' + encodeURIComponent(pg), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; }, function () { return null; })
      .then(function (j) {
        var stale = (seq !== ANS_FETCH_SEQ[pg]) || (writeEpoch !== (ANS_WRITE_EPOCH[pg] || 0));
        if (!stale && j && typeof j === 'object') ansAdoptPriorEvidence(j, pg);
        var res = { stale: stale, j: stale ? null : j };
        if (onDone) onDone(res);
        return res;
      })
      .catch(function () {
        var res = { stale: false, j: null };
        if (onDone) onDone(res);
        return res;
      });
  }
  var CHAT_DRAFTS = Object.create(null);
  function reviewedDraftMatch(page,id,d) {
    var items=CHAT_DRAFTS[page || ANS_PAGE], old=items && items[id];
    return !!(old && d && !d.queued && !d.sub && [old].concat(old.conflicts || []).some(function(v) {
      return v && draftVersionsMatch(d,v,false);
    }));
  }
  function ansAdoptDrafts(map, page) {
    if (map && typeof map === 'object' && !Array.isArray(map) && typeof CHAT_DRAFTS === 'object') {
      var history=Object.create(null);
      map=Object.assign({},map);
      Object.keys(map).forEach(function(id){
        if (map[id] && map[id].handled_in_chat === true) {history[id]=map[id];delete map[id];}
      });
      CHAT_DRAFTS[page || ANS_PAGE]=history;
    }
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    if (typeof ANS_DRAFTS_OWN !== 'object' || !ANS_DRAFTS_OWN) ANS_DRAFTS_OWN = {};
    if (typeof ANS_DRAFTS_P !== 'object' || !ANS_DRAFTS_P) ANS_DRAFTS_P = {};
    if (page && page !== ANS_PAGE) ANS_DRAFTS_P[page] = map; else ANS_DRAFTS_OWN = map;
    var m = {};
    Object.keys(ANS_DRAFTS_OWN).forEach(function (k) { m[k] = ANS_DRAFTS_OWN[k]; });
    if (typeof PROJ_IDS === 'object' && PROJ_IDS) {
      Object.keys(PROJ_IDS).forEach(function (id) {
        var d = (ANS_DRAFTS_P[PROJ_IDS[id]] || {})[id];
        if (d) m[id] = d; else delete m[id];
      });
    }
    ANS_DRAFTS = m;
  }
  function ansPost(body, page, beforeSend, onResp) {   // 串行发(同 /_ack 那条教训:乱序会让后到的盖掉先到的);成了回整份 answers(并同步 drafts),没成一律回 null,⛔ 不抛
    if (!HTTP) {
      if (typeof onResp === 'function') { try { onResp(null); } catch (e) {} }
      return Promise.resolve(null);
    }
    body.page = page || ANS_PAGE;   // 1020:连着方案页的卡顺带写那一页(同一条串行链)
    if (typeof ansBumpWriteEpoch === 'function') ansBumpWriteEpoch(body.page);
    var run = function () {
      if (typeof beforeSend === 'function') {
        try { beforeSend(body); } catch (e) {}
      }
      return fetch('/_answer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
        .then(function (r) {
          var st = r && typeof r.status === 'number' ? r.status : (r && r.ok ? 200 : 0);
          if (r && r.ok) {
            return r.json().then(function (j) {
              return j && typeof j === 'object' ? Object.assign({ _httpStatus: st || 200 }, j) : null;
            }).catch(function () { return null; });
          }
          if (r && typeof r.json === 'function') {
            return r.json().then(function (j) {
              return j && typeof j === 'object' ? Object.assign({ _httpStatus: st }, j) : { _httpStatus: st };
            }).catch(function () { return st ? { _httpStatus: st } : null; });
          }
          return st ? { _httpStatus: st } : null;
        })
        .then(function (j) {
          if (typeof ansBumpWriteEpoch === 'function') ansBumpWriteEpoch(body.page);
          if (typeof ANS_LAST_RESP === 'object' && ANS_LAST_RESP) ANS_LAST_RESP[body.page] = j || null;
          if (typeof onResp === 'function') { try { onResp(j || null); } catch (e) {} }
          if (!j || (j._httpStatus && (j._httpStatus < 200 || j._httpStatus >= 300))) {
            if (j && j._httpStatus === 409) {
              if (j.answers && typeof j.answers === 'object' && !Array.isArray(j.answers) && typeof ansAdopt === 'function') ansAdopt(j.answers, body.page);
              if (j.drafts && typeof j.drafts === 'object' && !Array.isArray(j.drafts) && typeof ansAdoptDrafts === 'function') ansAdoptDrafts(j.drafts, body.page);
            }
            return null;
          }
          if (j.ok === false) return null;
          if (j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(j.late_followups, body.page);
          if (j.late_followup && body && body.id && typeof ansLateFollowupReceipt === 'function' && ansLateFollowupReceipt(j)) {
            if (typeof ansAdoptSingleLateFollowup === 'function') ansAdoptSingleLateFollowup(body.id, j.late_followup, body.page);
          }
          if (j.drafts && typeof j.drafts === 'object' && !Array.isArray(j.drafts) && typeof ansAdoptDrafts === 'function') ansAdoptDrafts(j.drafts, body.page);
          if (j.answers && typeof j.answers === 'object' && !Array.isArray(j.answers)) return j.answers;
          return (j && j.ok) ? {} : null;
        })
        .catch(function () {
          if (typeof ANS_LAST_RESP === 'object' && ANS_LAST_RESP) ANS_LAST_RESP[body.page] = null;
          if (typeof onResp === 'function') { try { onResp(null); } catch (e) {} }
          return null;
        });
    };
    ANS_CHAIN = ANS_CHAIN.then(run, run);
    return ANS_CHAIN;
  }
  function ansSig(choice, note) { return String(choice || '') + '\u0001' + String(note || ''); }
  // ⭐⭐ 1021 晚(示例-选品转【急】,负责人:「我刚刚在状态板上写了很大一串回复,那个回复都没了吗……它一会弹上来一会弹下去的……这个好严重的问题」)
  //   伺服端只记到他点「批准」那一下,打的字一个都没记上,浏览器里也没有草稿 ⇒ 找不回。
  //   原来只靠「停手 5 秒 / 失焦 / 收起面板」往伺服端记 —— 每一条都要页面还活着时走完一次网络来回;页面一跳
  //   (点进方案页、自动刷新、卡被这条线收走)就可能落空,而落空时什么都不剩。
  //   ⇒ 每打一个字先存进浏览器本地(一块板一份);重载只回填,等他点「记下」或选项;卡已经不在板上的(被收走 / 撤了),
  //     在「要你的」区头下单列「你写了还没交出去的字」,能复制、能丢掉。伺服端记上同一段字之后,本地那份才删。
  var DRAFT_KEY = 'status-board-ans-draft:' + ANS_PAGE, DRAFT_DAYS = 14;
  var DRAFT_WATCH_PREFIX = 'status-board-ans-watch:', DRAFT_SETTLED_PREFIX = 'status-board-ans-settled:';
  var ORPHAN_STATE = Object.create(null), ORPHAN_RECHECK_TM = null, ORPHAN_EVENTS_BOUND = false;
  function draftPageId(page) { return page || ANS_PAGE; }
  function draftKey(page) {   // 1110 子线投影:投影卡的草稿记在子板名下(和子板自己那页同一个键)
    return (!page || page === ANS_PAGE) ? DRAFT_KEY : 'status-board-ans-draft:' + page;
  }
  function draftWatchKey(page) { return DRAFT_WATCH_PREFIX + draftPageId(page); }
  function draftSettledKey(page) { return DRAFT_SETTLED_PREFIX + draftPageId(page); }
  function draftReadJsonMap(key) {
    try { var o = JSON.parse(localStorage.getItem(key) || '{}'); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; } catch (e) { return {}; }
  }
  function draftWriteJsonMap(key, o) {
    try {
      if (o && Object.keys(o).length) localStorage.setItem(key, JSON.stringify(o));
      else localStorage.removeItem(key);
      return true;
    } catch (e) { return false; }
  }
  function draftParseLegacySig(sig) {
    if (typeof sig !== 'string' || !sig) return null;
    if (sig.charAt(0) === '[') {
      try {
        var arr = JSON.parse(sig);
        if (Array.isArray(arr) && arr.length >= 2) return { choice: String(arr[0] || ''), note: String(arr[1] || ''), exc: Array.isArray(arr[2]) ? arr[2] : null };
      } catch (e) {}
    }
    var p2 = sig.indexOf('\u0002'), main = p2 >= 0 ? sig.slice(0, p2) : sig, tail = p2 >= 0 ? sig.slice(p2 + 1) : '';
    var p1 = main.indexOf('\u0001');
    var ch = p1 >= 0 ? main.slice(0, p1) : '', nt = p1 >= 0 ? main.slice(p1 + 1) : main;
    var exc = null;
    if (tail) {
      exc = tail.split('\u0002').map(function (seg) {
        var c = seg.indexOf(':');
        return c >= 0 ? { row: seg.slice(0, c), note: seg.slice(c + 1) } : { row: seg, note: '' };
      }).filter(function (x) { return x.row; });
    }
    return { choice: ch, note: nt, exc: exc };
  }
  function draftNormalizeEntry(raw) {
    if (typeof raw === 'string') return raw.trim() ? { note: raw, choice: '', q: '', t: 0 } : null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var note = typeof raw.note === 'string' ? raw.note : '';
    var choice = raw.choice !== undefined && raw.choice !== null ? String(raw.choice) : undefined;
    var exc = Array.isArray(raw.except) ? raw.except : (Array.isArray(raw.exc) ? raw.exc : undefined);
    if (!note.trim() && !choice && typeof raw.sig === 'string') {
      var parsed = draftParseLegacySig(raw.sig);
      if (parsed) { note = parsed.note; choice = parsed.choice; if (!exc && parsed.exc) exc = parsed.exc; }
    }
    if (note.indexOf('\u0001') >= 0 && !choice) {
      var sp = draftParseLegacySig(note);
      if (sp && (sp.choice || sp.note)) { choice = sp.choice; note = sp.note; if (!exc && sp.exc) exc = sp.exc; }
    }
    var hasExc = Array.isArray(exc) && exc.length > 0;
    if (!note.trim() && !(choice && choice.trim()) && !hasExc) return null;
    var out = { note: note, q: String(raw.q || ''), t: +raw.t || 0 };
    if (choice !== undefined) out.choice = choice;
    if (raw.autoOther) out.autoOther = 1;
    if (raw.queued) out.queued = 1;
    if (typeof raw.draftTsRaw === 'string' && raw.draftTsRaw) out.draftTsRaw = raw.draftTsRaw;
    if (typeof raw.baseTsRaw === 'string' && raw.baseTsRaw) out.baseTsRaw = raw.baseTsRaw;
    if (hasExc) out.except = exc;
    if (raw.ctx) out.ctx = String(raw.ctx);
    if (raw.owner) out.owner = String(raw.owner);
    if (Array.isArray(raw.opts) && raw.opts.length) {
      var normOpts = raw.opts.map(function (o) { return String(o || '').trim(); }).filter(Boolean);
      if (normOpts.length) out.opts = normOpts;
    }
    if (raw.hasOther) out.hasOther = 1;
    if (raw.baseTs) out.baseTs = +raw.baseTs || 0;
    if (typeof raw.baseSig === 'string' && raw.baseSig) out.baseSig = raw.baseSig;
    if (Array.isArray(raw.attachments) && raw.attachments.length) out.attachments = raw.attachments;
    return out;
  }
  function draftNormText(s) { return String(s === undefined || s === null ? '' : s).replace(/\r\n?/g, '\n').trim(); }
  function draftExtractAtts(note, extra) {
    var out = [], seen = Object.create(null);
    var re = /〔图:[^〕\n]+〕/g, m, txt = String(note || '');
    while ((m = re.exec(txt))) { if (!seen[m[0]]) { seen[m[0]] = 1; out.push(m[0]); } }
    if (Array.isArray(extra)) extra.forEach(function (a) { var s = String(a || '').trim(); if (s && !seen[s]) { seen[s] = 1; out.push(s); } });
    out.sort();
    return out;
  }
  function draftNormExc(exc) {
    if (!Array.isArray(exc) || !exc.length) return '';
    return exc.map(function (it) {
      if (!it || typeof it !== 'object') return '';
      var r = draftNormText(it.row || it.k || ''), n = draftNormText(it.note || '');
      return r ? (r + ':' + n) : '';
    }).filter(Boolean).sort().join('\u0002');
  }
  function draftVersionsMatch(d, srv, ignoreUndefinedChoice) {
    if (!d || !srv) return false;
    var dn = draftNormText(d.note), sn = draftNormText(srv.note);
    if (dn !== sn) return false;
    if (!(ignoreUndefinedChoice && d.choice === undefined)) {
      if (draftNormText(d.choice || '') !== draftNormText(srv.choice || '')) return false;
    }
    var da = draftExtractAtts(dn, d.attachments).join('\u0001'), sa = draftExtractAtts(sn, srv.attachments).join('\u0001');
    if (da !== sa) return false;
    var de = draftNormExc(d.except || d.exc), se = draftNormExc(srv.except || srv.exc);
    if (de !== se) return false;
    return true;
  }
  function draftCardContext(rec) {
    if (!rec || !rec.cd) return '';
    var parts = [];
    var from = rec.cd.getAttribute('data-proj-from') || '';
    if (from) parts.push('所属线：' + from);
    var chips = Array.prototype.map.call(rec.cd.querySelectorAll('.chips .chip'), function (c) { return (c.textContent || '').trim(); })
      .filter(function (t) { return t && !/^来自\s/.test(t); });
    if (chips.length) parts.push('标签：' + chips.slice(0, 3).join(' / '));
    var opts = (rec.opts || []).map(function (o) { return o && o.title; }).filter(Boolean);
    if (opts.length) parts.push('原卡选项：' + opts.slice(0, 5).join('｜'));
    var sub = Array.prototype.map.call(rec.cd.querySelectorAll('.checks .crow .txt > b, .why, .ctx'), function (el) {
      return (el.textContent || '').replace(/\s+/g, ' ').trim();
    }).filter(function (t) { return t && t !== '选一个' && t !== rec.q; });
    if (sub.length) parts.push('背景：' + sub.slice(0, 2).join('；').slice(0, 180));
    return parts.join(' · ').slice(0, 320);
  }
  function draftAll(page) {
    if (typeof draftReadJsonMap === 'function') return draftReadJsonMap(draftKey(page));
    try { var o = JSON.parse(localStorage.getItem(draftKey(page)) || '{}'); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; } catch (e) { return {}; }
  }
  function draftPut(o, page) {
    if (typeof draftWriteJsonMap === 'function') return draftWriteJsonMap(draftKey(page), o);
    try {
      if (o && Object.keys(o).length) localStorage.setItem(draftKey(page), JSON.stringify(o));
      else localStorage.removeItem(draftKey(page));
      return true;
    } catch (e) { return false; }
  }
  function draftSet(rec) {
    var o = draftAll(rec.page), v = rec.note ? rec.note.value : '';
    var exc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : null;
    var hasExc = Array.isArray(exc) && exc.length > 0;
    // 否过什么、为什么：只备份文字会漏掉尚在请求途中的选项与小修卡打回项，服务断连后也可能丢。
    if (v.trim() || rec.pick || hasExc) {
      var entry = { note: v, choice: rec.pick || '', q: rec.q, t: Date.now() };
      if (rec.autoOther && rec.pick === '') entry.autoOther = 1;
      if (rec.queued) entry.queued = 1;
      if (rec.draftTsRaw) entry.draftTsRaw = rec.draftTsRaw;
      if (rec.baseLoaded) {
        if (rec.baseTs > 0) entry.baseTs = rec.baseTs;
        if (rec.baseTsRaw) entry.baseTsRaw = rec.baseTsRaw;
        if (rec.baseSig) entry.baseSig = rec.baseSig;
      }
      if (hasExc) entry.except = exc;
      var optTitles = (rec.opts || []).map(function (it) { return it && it.title; }).filter(Boolean);
      if (optTitles.length) entry.opts = optTitles;
      if (rec.other) entry.hasOther = 1;
      var ctx = typeof draftCardContext === 'function' ? draftCardContext(rec) : '';
      if (ctx) entry.ctx = ctx;
      var from = rec.cd && rec.cd.getAttribute ? (rec.cd.getAttribute('data-proj-from') || '') : '';
      if (from) entry.owner = from;
      var atts = typeof draftExtractAtts === 'function' ? draftExtractAtts(v) : [];
      if (atts.length) entry.attachments = atts;
      o[rec.id] = entry;
    } else delete o[rec.id];
    // 否过静默吞掉写错：12-06 大扫除复核发现页面在网络回执前重载时会丢字。
    var failed = !draftPut(o, rec.page);
    if (failed !== !!rec.draftStorageFailure) {
      rec.draftStorageFailure = failed;
      ansHint(rec, '');
    }
  }
  function draftDrop(id, note, page, choice, exc) {   // 否过只比较文字：连续切换选项或小修打回时，旧回包会删掉新草稿。
    var o = draftAll(page), raw = o[id];
    if (!raw) return;
    if (typeof draftNormalizeEntry === 'function' && typeof draftVersionsMatch === 'function') {
      var d = draftNormalizeEntry(raw);
      if (!d) { delete o[id]; draftPut(o, page); return; }
      if (note === undefined || draftVersionsMatch(d, { note: note, choice: choice || '', except: exc || [] }, d.choice === undefined)) {
        delete o[id]; draftPut(o, page);
      }
      return;
    }
    if (note === undefined || (String(raw.note || '').trim() === note && (raw.choice === undefined || raw.choice === choice))) {
      delete o[id]; draftPut(o, page);
    }
  }
  function draftMarkSaved(rec, choice, note, exc, ts) {
    if (!rec || !rec.id) return;
    var pg = draftPageId(rec.page), w = draftReadJsonMap(draftWatchKey(pg));
    var keys = Object.keys(w);
    if (keys.length > 40) {
      keys.sort(function (a, b) { return (+w[a].t || 0) - (+w[b].t || 0); }).slice(0, keys.length - 40).forEach(function (k) { delete w[k]; });
    }
    var wOpts = (rec.opts || []).map(function (it) { return it && it.title; }).filter(Boolean);
    w[rec.id] = {
      id: rec.id,
      q: rec.q || rec.id,
      choice: choice || '',
      note: note || '',
      except: Array.isArray(exc) && exc.length ? exc : [],
      opts: wOpts,
      hasOther: rec.other ? 1 : 0,
      attachments: draftExtractAtts(note),
      ctx: draftCardContext(rec),
      owner: (rec.cd && rec.cd.getAttribute && rec.cd.getAttribute('data-proj-from')) || '',
      ts: ts || new Date().toISOString(),
      t: Date.now()
    };
    draftWriteJsonMap(draftWatchKey(pg), w);
  }
  function draftWatchDrop(id, page) {
    var pg = draftPageId(page), w = draftReadJsonMap(draftWatchKey(pg));
    if (w[id]) { delete w[id]; draftWriteJsonMap(draftWatchKey(pg), w); }
  }
  function draftSettledUpsert(page, item) {
    if (!item || !item.id) return;
    var pg = draftPageId(page), s = draftReadJsonMap(draftSettledKey(pg));
    var rawProg = String(item.progress || '').trim();
    var normProg = rawProg === 'completed' ? 'completed' : (rawProg === 'queued_inbox' ? 'queued_inbox' : (rawProg || 'received'));
    s[item.id] = {
      id: item.id,
      page: pg,
      status: item.status === 'submitted_followup' ? 'submitted_followup' : 'confirmed_same',
      row_ack: item.row_ack ? String(item.row_ack) : '',
      q: item.q || item.id,
      choice: item.choice || '',
      note: item.note || '',
      except: Array.isArray(item.except) ? item.except : [],
      attachments: Array.isArray(item.attachments) ? item.attachments : draftExtractAtts(item.note),
      owner_line: item.owner_line || item.target_line || '',
      board_label: item.board_label || '',
      progress: normProg,
      picked_at: item.picked_at || '',
      closed_at: item.closed_at || '',
      destination: item.destination || '',
      digest: item.digest || '',
      t: Date.now()
    };
    var keys = Object.keys(s);
    if (keys.length > 30) {
      keys.sort(function (a, b) { return (+s[a].t || 0) - (+s[b].t || 0); }).slice(0, keys.length - 30).forEach(function (k) { delete s[k]; });
    }
    draftWriteJsonMap(draftSettledKey(pg), s);
  }
  function ansConfirmedOnServer(rec) {
    if (!rec) return false;
    var curChoice = rec.pick || '', curNote = (rec.note && rec.note.value.trim()) || '';
    var curExc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : null;
    if (!curNote && !curChoice && !(curExc && curExc.length)) return true;
    if (rec.localEdit || rec.draftNeedsClick || rec.conflict || rec.saving || rec.submitting || rec.submitError || rec.retryInput || rec.linkSaving || rec.linkDraft || rec.clearDraft) return false;
    var pairSig = ansSig(curChoice, curNote);
    var curSig = pairSig + (rec.small ? smallSig(curExc) : '');
    if (!rec.sent || curSig !== rec.sent) return false;
    var srv = (typeof ANS === 'object' && ANS) ? ANS[rec.id] : null;
    var srvMatch = !!(srv && typeof srv === 'object' && draftVersionsMatch({ choice: curChoice, note: curNote, except: curExc || [] }, srv, false));
    var baseMatch = !!(rec.baseLoaded && rec.baseSig === pairSig && (!rec.small || !(curExc && curExc.length)));
    return srvMatch || baseMatch;
  }
  function ansMountInFlow(rec, el) {
    if (!rec || !rec.cd || !el) return;
    var box = rec.box || rec.cd.querySelector('.ans-box');
    var body = rec.cd.querySelector('.body');
    if (box && box.parentNode && box.parentNode !== rec.cd) {
      var ph = box.previousElementSibling;
      var target = (ph && ph.classList && ph.classList.contains('ans-dock-ph')) ? ph : box;
      box.parentNode.insertBefore(el, target);
      return;
    }
    if (box) {
      box.insertBefore(el, box.firstChild);
      return;
    }
    if (body) {
      body.appendChild(el);
      return;
    }
    rec.cd.appendChild(el);
  }
  function paintOnBoardDraftDiff(rec, d, page) {
    if (!rec || !rec.cd) return;
    var old = rec.cd.querySelector('.ans-draft-diff:not([data-conflict-panel]):not([data-conflict-recover])');
    if (old) old.remove();
    if (!d) return;
    if (d.q && typeof ansDraftQuestionMatches === 'function' && !ansDraftQuestionMatches(d.q, rec.q)) {
      if (typeof ansPaintMismatchNotice === 'function') {
        ansPaintMismatchNotice(rec, { kind: 'question_mismatch', draftQ: d.q, cardQ: rec.q, choice: d.choice || '', note: d.note || '' });
      }
      return;
    }
    var bar = ansEl('div'); bar.classList.add('ans-draft-diff'); bar.setAttribute('data-draft-diff', '1');
    var fullLocal = [d.choice ? '【选项】' + d.choice : '', draftNormText(d.note)].filter(Boolean).join('\n');
    var preview = fullLocal.replace(/\s+/g, ' ');
    if (preview.length > 72) preview = preview.slice(0, 72) + '…';
    var txt = ansEl('span', '本地另存有一份不同版本的草稿，未静默覆盖当前回答：' + preview);
    txt.classList.add('ans-draft-diff-t'); bar.appendChild(txt);
    var srv = ANS[rec.id];
    var fullSrv = srv ? [srv.choice ? '【选项】' + srv.choice : '', draftNormText(srv.note)].filter(Boolean).join('\n') : '';
    if (fullLocal) {
      var det = document.createElement('details'); det.classList.add('ans-settled-ans');
      var dsum = document.createElement('summary'); dsum.classList.add('ans-settled-ans-sum');
      dsum.textContent = '对比本地草稿与服务器版本（双版均已保留）';
      det.appendChild(dsum);
      var lPre = ansEl('pre', '【本地草稿】\n' + fullLocal); lPre.classList.add('ans-settled-ans-pre'); lPre.setAttribute('data-diff-local', '1');
      det.appendChild(lPre);
      if (fullSrv) {
        var sPre = ansEl('pre', '【服务器版本】\n' + fullSrv); sPre.classList.add('ans-settled-ans-pre'); sPre.setAttribute('data-diff-server', '1');
        det.appendChild(sPre);
      }
      bar.appendChild(det);
    }
    var foot = ansEl('div'); foot.classList.add('ans-foot');
    var useBtn = ansEl('button', '填入这份草稿'); useBtn.type = 'button'; useBtn.classList.add('ans-draft-diff-use');
    useBtn.addEventListener('click', function () {
      var liveNote = rec.note ? (typeof draftNormText === 'function' ? draftNormText(rec.note.value) : String(rec.note.value || '').trim()) : '';
      var liveChoice = String(rec.pick || '');
      var liveExc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [];
      var liveVer = { choice: liveChoice, note: liveNote, except: liveExc };
      if (rec.localEdit && (liveNote || liveChoice || liveExc.length) && !(typeof draftVersionsMatch === 'function' && draftVersionsMatch(d, liveVer, d.choice === undefined))) {
        ansHint(rec, '当前正在编辑中，未用本地草稿覆盖');
        return;
      }
      if (typeof ansSetStaleDraftLock === 'function') ansSetStaleDraftLock(rec, false);
      if (d.choice !== undefined) rec.pick = d.choice;
      rec.autoOther = !!(d.autoOther && rec.pick === '');
      if (rec.note) { rec.note.value = d.note || ''; rec.lastNoteVal = rec.note.value; }
      if (rec.small && Array.isArray(d.except) && rec.smallUi) {
        rec.back = {};
        d.except.forEach(function (it) { if (it && it.row) rec.back[it.row] = it.note || ''; });
        rec.smallUi.forEach(function (u) {
          var has = Object.prototype.hasOwnProperty.call(rec.back, u.k);
          u.box.hidden = !has; u.ta.value = has ? rec.back[u.k] : '';
          if (has) { u.btn.classList.add('on'); u.btn.textContent = '不打回了'; } else { u.btn.classList.remove('on'); u.btn.textContent = '打回'; }
        });
      }
      rec.localEdit = true;
      rec.localRev = (rec.localRev || 0) + 1;
      rec.draftNeedsClick = true;
      if (typeof ansSyncAutoOther === 'function') ansSyncAutoOther(rec);
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      bar.remove();
      ansHint(rec, '已存草稿，未发送 · 核对后点「保存并发送」');
    });
    var dropBtn = ansEl('button', '保留当前并清理旧草稿'); dropBtn.type = 'button'; dropBtn.classList.add('ans-draft-diff-drop');
    dropBtn.addEventListener('click', function () {
      var o = draftAll(page); delete o[rec.id]; draftPut(o, page);
      bar.remove();
    });
    foot.appendChild(useBtn); foot.appendChild(dropBtn);
    bar.appendChild(foot);
    ansMountInFlow(rec, bar);
  }
  function orphanEnsureState(page) {
    var pg = draftPageId(page);
    if (!ORPHAN_STATE[pg]) ORPHAN_STATE[pg] = { status: 'idle', items: {}, serverUnpicked: [], inFlight: false, sendBusy: {}, itemErrs: {}, seq: 0, lastErr: '' };
    return ORPHAN_STATE[pg];
  }
  function orphanBindAutoRecheck() {
    if (ORPHAN_EVENTS_BOUND || typeof window === 'undefined') return;
    ORPHAN_EVENTS_BOUND = true;
    var trigger = function () {
      Object.keys(ORPHAN_STATE).forEach(function (pg) {
        var st = ORPHAN_STATE[pg];
        if (!st) return;
        var hasRecv = Object.keys(draftReadJsonMap(draftSettledKey(pg))).some(function (id) {
          var pr = draftReadJsonMap(draftSettledKey(pg))[id].progress;
          return pr === 'received' || pr === 'queued_inbox';
        });
        if (st.status === 'unknown' || st.status === 'checking' || hasRecv) orphanRunCheck(pg, true);
      });
    };
    window.addEventListener('online', trigger);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) trigger(); });
  }
  function orphanScheduleRecheck() {
    if (ORPHAN_RECHECK_TM) return;
    ORPHAN_RECHECK_TM = setTimeout(function () {
      ORPHAN_RECHECK_TM = null;
      if (typeof document !== 'undefined' && document.hidden) return;
      Object.keys(ORPHAN_STATE).forEach(function (pg) {
        var st = ORPHAN_STATE[pg];
        if (st && st.status === 'unknown') orphanRunCheck(pg, true);
      });
    }, 6000);
  }
  function orphanCollectOffboard(page) {
    var pg = draftPageId(page), byId = Object.create(null);
    ANS_CARDS.forEach(function (rec) { if (draftPageId(rec.page) === pg) byId[rec.id] = rec; });
    var drafts = draftAll(pg), watch = draftReadJsonMap(draftWatchKey(pg)), settled = draftReadJsonMap(draftSettledKey(pg));
    var payload = [], seen = Object.create(null), sentEntries = Object.create(null), hasOffDraft = false;
    Object.keys(drafts).forEach(function (id) {
      if (byId[id]) return;
      var d = draftNormalizeEntry(drafts[id]);
      if (!d) return;
      seen[id] = 'draft';
      sentEntries[id] = d;
      hasOffDraft = true;
      payload.push({ id: id, q: d.q || id, choice: d.choice || '', note: d.note || '', except: d.except || [], attachments: d.attachments || [], context: d.ctx || '', t: d.t || 0, source: 'draft' });
    });
    Object.keys(watch).forEach(function (id) {
      if (byId[id] || seen[id]) return;
      var w = watch[id];
      if (!w || typeof w !== 'object') return;
      seen[id] = 'watch';
      sentEntries[id] = w;
      payload.push({ id: id, q: w.q || id, choice: w.choice || '', note: w.note || '', except: w.except || [], attachments: w.attachments || [], context: w.ctx || '', t: w.t || 0, source: 'watch' });
    });
    Object.keys(settled).forEach(function (id) {
      if (byId[id] || seen[id]) return;
      var s = settled[id];
      if (s && (s.progress === 'received' || s.progress === 'queued_inbox' || (s.status === 'submitted_followup' && s.progress !== 'completed'))) {
        seen[id] = 'settled';
        sentEntries[id] = s;
        payload.push({ id: id, q: s.q || id, choice: s.choice || '', note: s.note || '', except: s.except || [], attachments: s.attachments || [], t: s.t || 0, source: 'settled' });
      }
    });
    return { payload: payload, sources: seen, sentEntries: sentEntries, hasOffDraft: hasOffDraft, byId: byId };
  }
  function orphanRunCheck(page, silent) {
    var pg = draftPageId(page), st = orphanEnsureState(pg);
    orphanBindAutoRecheck();
    var col = orphanCollectOffboard(pg);
    if (!col.payload.length) {
      st.status = 'ready'; st.items = {}; st.serverUnpicked = [];
      orphanRenderAll();
      return Promise.resolve(null);
    }
    if (!HTTP || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      st.status = 'unknown';
      orphanScheduleRecheck();
      orphanRenderAll();
      return Promise.resolve(null);
    }
    var seq = ++st.seq;
    st.inFlight = true;
    if (!silent && st.status !== 'ready') { st.status = 'checking'; orphanRenderAll(); }
    return fetch('/_answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: pg, orphan_check: col.payload, include_server_unpicked: true })
    }).then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (j) {
        if (seq !== st.seq) return null;
        st.inFlight = false;
        if (!j || !j.ok || !j.orphan_support || !Array.isArray(j.items)) {
          st.status = 'unknown';
          orphanScheduleRecheck();
          orphanRenderAll();
          return null;
        }
        var curDrafts = draftAll(pg), draftsChanged = false, nextItems = Object.create(null);
        j.items.forEach(function (it) {
          if (!it || !it.id) return;
          var src = col.sources[it.id] || 'draft';
          if (it.status === 'confirmed_same') {
            if (src === 'draft' && curDrafts[it.id]) {
              var curNorm = draftNormalizeEntry(curDrafts[it.id]);
              if (!curNorm || draftVersionsMatch(curNorm, it, curNorm.choice === undefined)) {
                delete curDrafts[it.id]; draftsChanged = true;
              } else {
                nextItems[it.id] = { status: 'different_after_collect', q: it.q || curNorm.q || it.id, context: '核对期间本地草稿又有新改动，尚未送达', owner_line: it.owner_line || '', board_label: it.board_label || '', source: 'draft' };
                return;
              }
            }
            draftWatchDrop(it.id, pg);
            draftSettledUpsert(pg, it);
            if (DRAFT_LEFT[pg]) DRAFT_LEFT[pg] = DRAFT_LEFT[pg].filter(function (x) { return x.id !== it.id; });
            return;
          }
          if (it.status === 'submitted_followup') {
            var sentEnt = col.sentEntries && col.sentEntries[it.id];
            var curFuNorm = (src === 'draft' && curDrafts[it.id]) ? draftNormalizeEntry(curDrafts[it.id]) : null;
            var hasRemoteBody = (it.note !== undefined || it.choice !== undefined);
            var fuLocalChanged = false;
            if (curFuNorm) {
              if (sentEnt && !draftVersionsMatch(curFuNorm, sentEnt, curFuNorm.choice === undefined)) fuLocalChanged = true;
              else if (hasRemoteBody && !draftVersionsMatch(curFuNorm, it, curFuNorm.choice === undefined)) fuLocalChanged = true;
            }
            if (fuLocalChanged) {
              nextItems[it.id] = { status: 'different_after_collect', q: it.q || (curFuNorm && curFuNorm.q) || it.id, context: '已交补充后本地草稿又有新改动，尚未送达', owner_line: it.owner_line || '', board_label: it.board_label || '', source: 'draft' };
              return;
            }
            var baseEnt = curFuNorm || sentEnt || {};
            if (src === 'draft' && curDrafts[it.id]) {
              delete curDrafts[it.id]; draftsChanged = true;
            }
            draftWatchDrop(it.id, pg);
            draftSettledUpsert(pg, {
              id: it.id,
              status: 'submitted_followup',
              row_ack: it.row_ack || '',
              q: it.q || baseEnt.q || it.id,
              choice: it.choice !== undefined ? it.choice : (baseEnt.choice || ''),
              note: it.note !== undefined ? it.note : (baseEnt.note || ''),
              except: Array.isArray(it.except) ? it.except : (baseEnt.except || []),
              attachments: Array.isArray(it.attachments) ? it.attachments : (baseEnt.attachments || []),
              owner_line: it.owner_line || baseEnt.owner || '',
              board_label: it.board_label || '',
              progress: it.progress || 'received',
              picked_at: it.picked_at || it.ts || (baseEnt.t ? new Date(+baseEnt.t).toISOString() : ''),
              closed_at: it.closed_at || '',
              destination: it.destination || (it.row_ack ? ('已关联原行 ' + it.row_ack) : '')
            });
            if (DRAFT_LEFT[pg]) DRAFT_LEFT[pg] = DRAFT_LEFT[pg].filter(function (x) { return x.id !== it.id; });
            return;
          }
          if (it.card_on_board) return;
          if (src === 'settled') return;
          if (src === 'watch') {
            if (it.status === 'saved_unpicked' || it.status === 'different_after_collect' || it.status === 'unsubmitted_offboard') {
              var wMap = draftReadJsonMap(draftWatchKey(pg)), wEnt = wMap[it.id];
              if (wEnt && !curDrafts[it.id]) {
                curDrafts[it.id] = { note: wEnt.note || '', choice: wEnt.choice || '', except: wEnt.except || [], opts: Array.isArray(wEnt.opts) ? wEnt.opts : [], hasOther: wEnt.hasOther ? 1 : 0, attachments: wEnt.attachments || [], q: wEnt.q || it.q || it.id, ctx: wEnt.ctx || '', owner: wEnt.owner || '', t: wEnt.t || Date.now() };
                draftsChanged = true;
                if (!DRAFT_LEFT[pg]) DRAFT_LEFT[pg] = [];
                if (!DRAFT_LEFT[pg].some(function (x) { return x.id === it.id; })) DRAFT_LEFT[pg].push({ id: it.id, d: curDrafts[it.id], page: pg });
              }
              draftWatchDrop(it.id, pg);
              nextItems[it.id] = it;
            }
            return;
          }
          nextItems[it.id] = it;
        });
        if (draftsChanged) draftPut(curDrafts, pg);
        st.items = nextItems;
        st.serverUnpicked = Array.isArray(j.server_unpicked) ? j.server_unpicked.filter(function (u) {
          return u && u.id && !nextItems[u.id] && !col.byId[u.id];
        }) : [];
        st.status = 'ready';
        var settledMap = draftReadJsonMap(draftSettledKey(pg));
        var stillRecv = Object.keys(settledMap).some(function (id) {
          var itS = settledMap[id];
          return itS && (itS.progress === 'sent' || itS.progress === 'received' || itS.progress === 'queued_inbox' || (itS.status === 'submitted_followup' && itS.progress !== 'completed'));
        });
        if (stillRecv && !ORPHAN_RECHECK_TM) {
          ORPHAN_RECHECK_TM = setTimeout(function () {
            ORPHAN_RECHECK_TM = null;
            if (typeof document === 'undefined' || !document.hidden) orphanRunCheck(pg, true);
          }, 15000);
        }
        orphanRenderAll();
        return j;
      });
  }
  function draftExtractOpts(d) {
    var list = [], seen = Object.create(null);
    function pushOpt(v) {
      var s = String(v || '').trim();
      if (!s || seen[s]) return;
      seen[s] = 1; list.push(s);
    }
    if (d && Array.isArray(d.opts)) d.opts.forEach(pushOpt);
    if (!list.length && d && d.ctx) {
      var m = String(d.ctx).match(/原卡选项：([^·]+)/);
      if (m && m[1]) m[1].split(/[｜|]/).forEach(pushOpt);
    }
    if (d && typeof d.choice === 'string' && d.choice.trim()) pushOpt(d.choice);
    return list;
  }
  function offboardSrvAnswer(pg, id) {
    if (pg && pg !== ANS_PAGE && typeof ANS_P === 'object' && ANS_P && ANS_P[pg]) return ANS_P[pg][id] || null;
    return (typeof ANS === 'object' && ANS) ? (ANS[id] || null) : null;
  }
  function offboardIsConfirmedSame(srv, ver) {
    if (!srv || typeof srv !== 'object') return false;
    if (!(srv.copied || (typeof ansSubbed === 'function' && ansSubbed(srv)))) return false;
    return typeof draftVersionsMatch === 'function' && draftVersionsMatch(ver, srv, false);
  }
  function offboardSendDraft(page, entry, hintEl, btn) {
    if (!entry || !entry.id) return Promise.resolve(false);
    var pg = draftPageId(page), st = orphanEnsureState(pg), id = entry.id;
    if (st.sendBusy[id]) return Promise.resolve(false);
    var choice = String(entry.choice || '');
    var note = String(entry.note || '').trim();
    var exc = Array.isArray(entry.except) ? entry.except : [];
    if (!choice && !note && !exc.length) {
      if (hintEl) { hintEl.classList.add('ans-fail'); hintEl.textContent = '内容为空，未发送'; }
      return Promise.resolve(false);
    }
    if (!HTTP || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      var offMsg = '当前离线，草稿已保留（未自动发送），联网后可再点「保存并发送」';
      st.itemErrs[id] = offMsg;
      if (hintEl) { hintEl.classList.add('ans-fail'); hintEl.textContent = offMsg; }
      return Promise.resolve(false);
    }
    var localVer = { choice: choice, note: note, except: exc, attachments: draftExtractAtts(note) };
    function markConfirmedSame(srvInfo) {
      delete st.itemErrs[id];
      var curDrafts = draftAll(pg);
      if (curDrafts[id]) {
        var curNorm = draftNormalizeEntry(curDrafts[id]);
        if (!curNorm || draftVersionsMatch(curNorm, localVer, curNorm.choice === undefined)) {
          delete curDrafts[id]; draftPut(curDrafts, pg);
        }
      }
      draftWatchDrop(id, pg);
      delete st.items[id];
      st.serverUnpicked = (st.serverUnpicked || []).filter(function (u) { return u.id !== id; });
      if (DRAFT_LEFT[pg]) DRAFT_LEFT[pg] = DRAFT_LEFT[pg].filter(function (x) { return x.id !== id; });
      draftSettledUpsert(pg, {
        id: id,
        q: (srvInfo && srvInfo.q) || entry.q || id,
        choice: (srvInfo && srvInfo.choice !== undefined) ? srvInfo.choice : choice,
        note: (srvInfo && srvInfo.note !== undefined) ? srvInfo.note : note,
        except: (srvInfo && Array.isArray(srvInfo.except)) ? srvInfo.except : exc,
        attachments: draftExtractAtts(note),
        owner_line: entry.owner || '',
        progress: (srvInfo && srvInfo.progress) || ((srvInfo && srvInfo.copied) ? 'received' : 'sent'),
        picked_at: (srvInfo && (srvInfo.copied || srvInfo.sub || srvInfo.ts || srvInfo.picked_at)) || new Date().toISOString(),
        destination: (srvInfo && srvInfo.destination) || ((srvInfo && srvInfo.copied) ? '原行已接手（同版本不重复发送）' : '已发送给原行（尚未接手，同版本不重复发送）')
      });
      orphanRenderAll();
    }
    var knownSrv = offboardSrvAnswer(pg, id);
    if (offboardIsConfirmedSame(knownSrv, localVer)) {
      markConfirmedSame(knownSrv);
      return Promise.resolve(true);
    }
    var settledExisting = draftReadJsonMap(draftSettledKey(pg))[id];
    if (settledExisting && settledExisting.status === 'confirmed_same' && draftVersionsMatch(localVer, settledExisting, false)) {
      markConfirmedSame(settledExisting);
      return Promise.resolve(true);
    }
    st.sendBusy[id] = true;
    delete st.itemErrs[id];
    if (btn) btn.disabled = true;
    if (hintEl) { hintEl.classList.remove('ans-fail'); hintEl.textContent = '正在发送给原行…'; }
    var preflight = fetch('/_answers?page=' + encodeURIComponent(pg), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
    return preflight.then(function (pj) {
      var srv = (pj && pj.answers && typeof pj.answers === 'object' && !Array.isArray(pj.answers)) ? pj.answers[id] : offboardSrvAnswer(pg, id);
      if (pj && pj.answers && typeof ansAdopt === 'function') ansAdopt(pj.answers, pg);
      if (pj && pj.drafts && typeof ansAdoptDrafts === 'function') ansAdoptDrafts(pj.drafts, pg);
      if (offboardIsConfirmedSame(srv, localVer)) {
        delete st.sendBusy[id];
        if (btn) btn.disabled = false;
        markConfirmedSame(srv);
        return true;
      }
      var ts = typeof ansNow === 'function' ? ansNow(0) : new Date().toISOString();
      var body = {
        page: pg,
        id: id,
        q: entry.q || id,
        choice: choice,
        note: note,
        ts: ts,
        sub: ts,
        intent: 'send',
        explicit_submit: true,
        base_ts: entry.baseTsRaw || '',
        draft_ts: entry.draftTsRaw || ''
      };
      if (exc.length) body.except = exc;
      return fetch('/_answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true
      }).then(function (r) {
        return r.json().catch(function () { return null; }).then(function (j) { return { okHttp: r.ok, status: r.status, j: j }; });
      }).catch(function () { return { okHttp: false, status: 0, j: null }; }).then(function (out) {
        delete st.sendBusy[id];
        if (btn) btn.disabled = false;
        var j = out && out.j;
        if (out && out.status === 409) {
          if (j && j.answers && typeof ansAdopt === 'function') ansAdopt(j.answers, pg);
          if (j && j.drafts && typeof ansAdoptDrafts === 'function') ansAdoptDrafts(j.drafts, pg);
          var confMsg = '服务端已有更新版本，本地草稿已保留（未覆盖），核对后可再点「保存并发送」';
          st.itemErrs[id] = confMsg;
          if (hintEl) { hintEl.classList.add('ans-fail'); hintEl.textContent = confMsg; }
          return false;
        }
        if (j && j.answers && typeof ansAdopt === 'function') ansAdopt(j.answers, pg);
        if (j && j.drafts && typeof ansAdoptDrafts === 'function') ansAdoptDrafts(j.drafts, pg);
        if (j && j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(j.late_followups, pg);
        var ansRec = j && j.answers && typeof j.answers === 'object' ? j.answers[id] : null;
        var lateFu = typeof ansGetLateFollowup === 'function' ? ansGetLateFollowup(id, pg) : null;
        var lateOk = !!(ansRec && ansRec.copied && lateFu && typeof lateFu === 'object' && draftNormText(lateFu.note) === draftNormText(note));
        var ansOk = ansRec ? (lateOk || (typeof ansSubbed === 'function' ? ansSubbed(ansRec) : !!ansRec.sub) || !!ansRec.copied) : !!(j && j.ok);
        if (!out || !out.okHttp || !j || !ansOk) {
          var failMsg = '发送未确认成功，本地草稿已保留（未自动重发），可稍后再点「保存并发送」';
          st.itemErrs[id] = failMsg;
          if (hintEl) { hintEl.classList.add('ans-fail'); hintEl.textContent = failMsg; }
          return false;
        }
        delete st.itemErrs[id];
        var curDrafts = draftAll(pg);
        if (curDrafts[id]) {
          var curNorm = draftNormalizeEntry(curDrafts[id]);
          if (!curNorm || draftVersionsMatch(curNorm, localVer, curNorm.choice === undefined)) {
            delete curDrafts[id]; draftPut(curDrafts, pg);
          }
        }
        draftWatchDrop(id, pg);
        delete st.items[id];
        st.serverUnpicked = (st.serverUnpicked || []).filter(function (u) { return u.id !== id; });
        if (DRAFT_LEFT[pg]) DRAFT_LEFT[pg] = DRAFT_LEFT[pg].filter(function (x) { return x.id !== id; });
        var isCopiedNow = !!(ansRec && ansRec.copied);
        draftSettledUpsert(pg, {
          id: id,
          q: entry.q || id,
          choice: choice,
          note: note,
          except: exc,
          attachments: draftExtractAtts(note),
          owner_line: entry.owner || '',
          progress: isCopiedNow ? 'received' : 'sent',
          picked_at: isCopiedNow ? ansRec.copied : ts,
          destination: isCopiedNow ? '原行已接手' : '已发送给原行（尚未接手）'
        });
        orphanRenderAll();
        return true;
      });
    });
  }
  function settledProgressText(prog) {
    if (prog === 'completed') return '已办完';
    if (prog === 'sent') return '已发送·未接手';
    if (prog === 'queued_inbox') return '已投信箱·待接手';
    if (prog === 'received' || !prog) return '已接手·处理中';
    return String(prog);
  }
  function paintSettledDrafts() {
    var prev = document.querySelector('.ans-settled-fold');
    var wasOpen = !!(prev && prev.open);
    if (prev) prev.remove();
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy || !zy.parentNode) return;
    var pages = [ANS_PAGE];
    Object.keys(ORPHAN_STATE).forEach(function (k) { if (pages.indexOf(k) < 0) pages.push(k); });
    Object.keys(DRAFT_LEFT).forEach(function (k) { if (pages.indexOf(k) < 0) pages.push(k); });
    var list = [];
    pages.forEach(function (pg) {
      var map = draftReadJsonMap(draftSettledKey(pg));
      Object.keys(map).forEach(function (id) { if (map[id]) list.push(map[id]); });
    });
    if (!list.length) return;
    list.sort(function (a, b) { return String(b.picked_at || '').localeCompare(String(a.picked_at || '')) || ((+b.t || 0) - (+a.t || 0)); });
    var followupList = list.filter(function (x) { return x.status === 'submitted_followup'; });
    var normalList = list.filter(function (x) { return x.status !== 'submitted_followup'; });
    var doneCnt = normalList.filter(function (x) { return x.progress === 'completed'; }).length;
    var inboxCnt = normalList.filter(function (x) { return x.progress === 'queued_inbox'; }).length;
    var sentCnt = normalList.filter(function (x) { return x.progress === 'sent'; }).length;
    var recvCnt = normalList.length - doneCnt - inboxCnt - sentCnt;
    var statParts = [];
    if (followupList.length) statParts.push('已交补充 ' + followupList.length + ' 条');
    if (doneCnt) statParts.push('已办完 ' + doneCnt + ' 条');
    if (recvCnt) statParts.push('已接手 ' + recvCnt + ' 条');
    if (sentCnt) statParts.push('已发送未接手 ' + sentCnt + ' 条');
    if (inboxCnt) statParts.push('已投信箱·待接手 ' + inboxCnt + ' 条');
    var det = document.createElement('details'); det.classList.add('ans-settled-fold');
    if (wasOpen) det.open = true;
    var sum = document.createElement('summary'); sum.classList.add('ans-settled-sum');
    sum.textContent = '已核对 ' + list.length + ' 条（' + statParts.join('，') + '）· 展开查原题、原答、时间与去向';
    det.appendChild(sum);
    var wrap = ansEl('div'); wrap.classList.add('ans-settled-list');
    list.forEach(function (it) {
      var isFollowup = it.status === 'submitted_followup';
      var item = ansEl('div'); item.classList.add('ans-settled-item');
      item.setAttribute('data-settled-id', it.id);
      item.setAttribute('data-settled-status', isFollowup ? 'submitted_followup' : 'confirmed_same');
      var meta = ansEl('div'); meta.classList.add('ans-settled-meta');
      var isDone = it.progress === 'completed', isInbox = it.progress === 'queued_inbox', isSentOnly = it.progress === 'sent';
      var progLabel = settledProgressText(it.progress);
      var badge = ansEl('span', isFollowup ? ('已交补充 · ' + progLabel) : progLabel);
      badge.classList.add('ans-settled-badge');
      badge.classList.add(isDone ? 'ans-settled-done' : (isSentOnly ? 'ans-settled-sent' : (isInbox ? 'ans-settled-inbox' : 'ans-settled-recv')));
      meta.appendChild(badge);
      if (it.row_ack) {
        var rowTag = ansEl('span', '关联行：' + it.row_ack);
        rowTag.classList.add('ans-orphan-owner');
        rowTag.setAttribute('data-row-ack', it.row_ack);
        meta.appendChild(rowTag);
      }
      if (it.owner_line) {
        var ow = ansEl('span', it.owner_line); ow.classList.add('ans-orphan-owner'); meta.appendChild(ow);
      }
      var pickedStr = it.picked_at ? ansWhen(it.picked_at) : '已记录';
      var closedStr = (isDone && it.closed_at) ? (' · 办完 ' + ansWhen(it.closed_at)) : '';
      var tm = ansEl('span', (isFollowup ? '补充状态：' : (isSentOnly ? '发送时间：' : (isInbox ? '投递时间：' : '接手时间：'))) + pickedStr + closedStr); tm.classList.add('ans-settled-time');
      meta.appendChild(tm);
      item.appendChild(meta);
      var qEl = ansEl('div', '原题：〈' + (it.q || it.id) + '〉'); qEl.classList.add('ans-settled-q');
      item.appendChild(qEl);
      var destText = isFollowup
        ? ('已交补充，无需重复操作' + (it.row_ack ? ' · 原行 ' + it.row_ack : '') + ' · 进度：' + progLabel + (it.destination ? '（' + it.destination + '）' : ''))
        : ('去向：' + (it.destination || ((it.owner_line || '负责线') + (isDone ? ' 已办完' : (isSentOnly ? ' 已发送·未接手' : (isInbox ? ' 已投信箱·待接手' : ' 已接手处理中'))))));
      var destEl = ansEl('div', destText);
      destEl.classList.add('ans-settled-dest');
      item.appendChild(destEl);
      var fullAns = [it.choice ? '【选项】' + it.choice : '', it.note || ''].filter(Boolean).join('\n');
      if (Array.isArray(it.except) && it.except.length) {
        fullAns += (fullAns ? '\n' : '') + '【打回项】' + it.except.map(function (e) { return e.row + (e.note ? ':' + e.note : ''); }).join('；');
      }
      if (fullAns) {
        var ansDet = document.createElement('details'); ansDet.classList.add('ans-settled-ans');
        var ansSum = document.createElement('summary'); ansSum.classList.add('ans-settled-ans-sum');
        var flat = fullAns.replace(/\s+/g, ' ').trim();
        ansSum.textContent = (isFollowup ? '已交补充内容（共 ' : '原答（共 ') + (it.note || fullAns).length + ' 字）：' + (flat.length > 56 ? flat.slice(0, 56) + '…' : flat);
        ansDet.appendChild(ansSum);
        var pre = ansEl('pre', fullAns); pre.classList.add('ans-settled-ans-pre');
        ansDet.appendChild(pre);
        item.appendChild(ansDet);
      }
      wrap.appendChild(item);
    });
    det.appendChild(wrap);
    var offboardBox = document.querySelector('[data-offboard-drafts]');
    var anchor = offboardBox || zy;
    anchor.parentNode.insertBefore(det, anchor.nextSibling);
  }
  function orphanRenderAll() {
    var all = [];
    Object.keys(DRAFT_LEFT).forEach(function (k) { all = all.concat(DRAFT_LEFT[k] || []); });
    Object.keys(ORPHAN_STATE).forEach(function (pg) {
      var st = ORPHAN_STATE[pg];
      if (st && st.status === 'ready' && Array.isArray(st.serverUnpicked)) {
        st.serverUnpicked.forEach(function (u) {
          if (!all.some(function (x) { return (x.page || ANS_PAGE) === pg && x.id === u.id; })) {
            all.push({ id: u.id, page: pg, fromServerUnpicked: true, handledTopic: !!u.handled_topic, d: { q: u.q || u.id, choice: u.choice || '', note: u.note || '', except: u.except || [], attachments: u.attachments || [], ctx: u.context || '', t: u.ts ? Date.parse(u.ts) || 0 : 0 } });
          }
        });
      }
    });
    ansOrphans(all);
    paintSettledDrafts();
  }
  function ansDraftRestore(page, fetchFailed) {
    var pg = draftPageId(page), o = draftAll(pg), left = [], byId = {};
    ANS_CARDS.forEach(function (rec) { if (draftPageId(rec.page) === pg) byId[rec.id] = rec; });
    var srvDraftMap = (typeof ANS_DRAFTS_P === 'object' && ANS_DRAFTS_P && page && page !== ANS_PAGE)
      ? (ANS_DRAFTS_P[page] || {})
      : ((typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN) ? ANS_DRAFTS_OWN : ((typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS : {}));
    Object.keys(o).forEach(function (id) {
      var d = draftNormalizeEntry(o[id]);
      if (!d) { delete o[id]; return; }
      o[id] = d;
      var rec = byId[id];
      var histories = typeof CHAT_DRAFTS === 'object' && CHAT_DRAFTS[pg];
      if (rec && !rec.localEdit && histories && d.note && Object.keys(histories).some(function(other) {
        var old=histories[other];
        return d.t && +d.t <= old.reviewed_at && other !== id && old.q && rec.q && old.q !== rec.q && old.note === d.note && !d.queued && !d.sub && !d.choice && !d.except;
      })) return;
      var historic = histories && histories[id];
      if (historic && d.t && +d.t <= historic.reviewed_at && typeof reviewedDraftMatch === 'function' && reviewedDraftMatch(pg,id,d)) return;
      if (!rec) { left.push({ id: id, d: d, page: pg }); return; }
      if (typeof ansCardIdentityOk === 'function' && !ansCardIdentityOk(rec)) return;
      if (d.q && typeof ansDraftQuestionMatches === 'function' && !ansDraftQuestionMatches(d.q, rec.q)) {
        paintOnBoardDraftDiff(rec, null, pg);
        if (typeof ansPaintMismatchNotice === 'function') {
          ansPaintMismatchNotice(rec, { kind: 'question_mismatch', draftQ: d.q, cardQ: rec.q, choice: d.choice || '', note: d.note || '' });
        }
        return;
      }
      // 否过什么、为什么：按版本内容精确核对（选项、全文、换行、附件、小修打回），绝不因 14 天过期或服务端时间戳较新就直接删掉不同草稿，也不静默覆盖服务端已有不同答复。
      if (rec.localEdit) return;
      var ef = ansEff(rec), a = ef && ef.a;
      var priorRec = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
      var srvDraft = srvDraftMap[id];
      var curCardVer = {
        choice: (a && a.choice !== undefined) ? a.choice : (rec.pick || ''),
        note: (a && a.note !== undefined) ? a.note : (rec.note ? rec.note.value : ''),
        except: (a && Array.isArray(a.except)) ? a.except : (rec.small && typeof smallExcept === 'function' ? smallExcept(rec) : [])
      };
      if (!fetchFailed && a && (ansSubbed(a) || a.copied) && draftVersionsMatch(d, curCardVer, d.choice === undefined)) {
        paintOnBoardDraftDiff(rec, null, pg);
        delete o[id];
        return;
      }
      if (!fetchFailed && priorRec && draftVersionsMatch(d, priorRec, d.choice === undefined)) {
        paintOnBoardDraftDiff(rec, null, pg);
        delete o[id];
        return;
      }
      if (!fetchFailed && rec.lateFollowup && rec.lateFollowup.receipt && draftVersionsMatch(d, { choice: rec.lateFollowup.choice || '', note: rec.lateFollowup.note || '', except: [] }, d.choice === undefined)) {
        paintOnBoardDraftDiff(rec, null, pg);
        delete o[id];
        return;
      }
      if (!fetchFailed && srvDraft && typeof srvDraft === 'object') {
        if (draftVersionsMatch(d, srvDraft, d.choice === undefined)) {
          paintOnBoardDraftDiff(rec, null, pg);
          if (d.draftTsRaw && !rec.draftTsRaw) rec.draftTsRaw = d.draftTsRaw;
          if (!!d.queued && !srvDraft.queued) {
            rec.queued = true;
            rec.queuedSig = typeof ansCurSig === 'function' ? ansCurSig(rec) : null;
            if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
          } else {
            delete o[id];
          }
          return;
        }
        var recovItems = (typeof ansPickRecoverableConflicts === 'function') ? ansPickRecoverableConflicts(rec, srvDraft, a) : [];
        if (recovItems.length && typeof ansConflictLocalMatchesItems === 'function' && ansConflictLocalMatchesItems(d, recovItems)) {
          paintOnBoardDraftDiff(rec, null, pg);
          return;
        }
        var srvDraftHasBody = !!(String(srvDraft.choice || '') || String(srvDraft.note || '').trim() || (Array.isArray(srvDraft.except) && srvDraft.except.length));
        var sameDraftBase = !!(d.draftTsRaw && srvDraft.ts && String(d.draftTsRaw) === String(srvDraft.ts));
        if (srvDraftHasBody && !sameDraftBase) {
          paintOnBoardDraftDiff(rec, d, pg);
          return;
        }
        if (recovItems.length && typeof ansStaleDraftShouldLock === 'function' && ansStaleDraftShouldLock(rec, srvDraft, a, recovItems)) {
          paintOnBoardDraftDiff(rec, d, pg);
          return;
        }
      }
      if (a && (a.choice || (a.note && String(a.note).trim()) || (Array.isArray(a.except) && a.except.length))) {
        var srvSig = typeof ansSig === 'function' ? ansSig(String(a.choice || ''), String(a.note || '').trim()) : '';
        var srvTs = typeof ansStampMs === 'function' ? ansStampMs(a) : 0;
        var isNewerContinuation = !!(d.baseSig && srvSig && d.baseSig === srvSig && (!d.baseTs || !srvTs || d.baseTs === srvTs) && !a.copied);
        if (!isNewerContinuation) {
          paintOnBoardDraftDiff(rec, d, pg);
          return;
        }
      }
      paintOnBoardDraftDiff(rec, null, pg);
      if (d.choice !== undefined) rec.pick = d.choice;
      rec.autoOther = !!(d.autoOther && rec.pick === '');
      rec.note.value = d.note;
      rec.lastNoteVal = rec.note.value;
      if (d.draftTsRaw) rec.draftTsRaw = d.draftTsRaw;
      if (d.baseTsRaw && !rec.baseLoaded) rec.baseTsRaw = d.baseTsRaw;
      if (rec.small && Array.isArray(d.except) && rec.smallUi) {
        rec.back = {};
        d.except.forEach(function (it) { if (it && it.row) rec.back[it.row] = it.note || ''; });
        rec.smallUi.forEach(function (u) {
          var has = Object.prototype.hasOwnProperty.call(rec.back, u.k);
          u.box.hidden = !has; u.ta.value = has ? rec.back[u.k] : '';
          if (has) { u.btn.classList.add('on'); u.btn.textContent = '不打回了'; } else { u.btn.classList.remove('on'); u.btn.textContent = '打回'; }
        });
      }
      rec.localEdit = true;
      if (typeof ansSyncAutoOther === 'function') ansSyncAutoOther(rec);
      var restoredSig = typeof ansCurSig === 'function' ? ansCurSig(rec) : null;
      if (d.queued && restoredSig) {
        rec.queued = true;
        rec.queuedSig = restoredSig;
      } else {
        rec.queued = false;
        rec.queuedSig = null;
      }
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      // 否过恢复时沿用自动保存：恢复草稿绝不自动发送，需用户显式点击。
      rec.draftNeedsClick = true;
      ansHint(rec, rec.queued ? '已恢复旧待发条目 · 点右下角「交给这条线」一起发' : '已存草稿，未发送 · 核对后点「保存并发送」');
    });
    var isChildPage = !!(page && typeof ansNormPageName === 'function' && ansNormPageName(page) !== ansNormPageName(ANS_PAGE));
    var offPageAns = isChildPage ? ((typeof ANS_P === 'object' && ANS_P && ANS_P[page]) || {}) : ((typeof ANS_OWN === 'object' && ANS_OWN) || (typeof ANS === 'object' && ANS) || {});
    var offPagePrior = isChildPage ? ((typeof ANS_PRIOR_P === 'object' && ANS_PRIOR_P && ANS_PRIOR_P[page]) || {}) : ((typeof ANS_PRIOR_OWN === 'object' && ANS_PRIOR_OWN) || {});
    var offSettled = (typeof draftReadJsonMap === 'function' && typeof draftSettledKey === 'function') ? draftReadJsonMap(draftSettledKey(pg)) : {};
    Object.keys(srvDraftMap).forEach(function (id) {
      if (byId[id]) return;
      var sd = srvDraftMap[id];
      if (!sd || typeof sd !== 'object') return;
      if (left.some(function (x) { return x.id === id; })) return;
      var norm = draftNormalizeEntry({ q: sd.q || id, choice: sd.choice, note: sd.note || '', except: sd.except, t: sd.ts ? (Date.parse(sd.ts) || 0) : 0, queued: !!sd.queued, draftTsRaw: sd.ts || '' });
      if (!norm) return;
      var hasSdConflicts = Array.isArray(sd.conflicts) && sd.conflicts.length > 0;
      if (!fetchFailed && !hasSdConflicts && typeof draftVersionsMatch === 'function') {
        var oa = offPageAns[id];
        if (oa && typeof oa === 'object' && ((typeof ansSubbed === 'function' && ansSubbed(oa)) || oa.copied) && draftVersionsMatch(norm, oa, false)) return;
        var op = offPagePrior[id];
        if (op && typeof op === 'object' && ((typeof ansSubbed === 'function' && ansSubbed(op)) || op.copied) && draftVersionsMatch(norm, op, false)) return;
        var os = offSettled && offSettled[id];
        if (os && typeof os === 'object' && (os.status === 'confirmed_same' || os.status === 'submitted_followup') && draftVersionsMatch(norm, os, false)) return;
      }
      left.push({ id: id, d: norm, page: pg, fromServerDraft: true });
    });
    if (fetchFailed) {
      var watch = draftReadJsonMap(draftWatchKey(pg));
      ANS_CARDS.forEach(function (rec) {
        if (draftPageId(rec.page) !== pg) return;
        if (rec.localEdit || rec.clearDraft) return;
        var existingSrv = ANS[rec.id];
        if (existingSrv && (existingSrv.choice || (existingSrv.note && String(existingSrv.note).trim()) || (Array.isArray(existingSrv.except) && existingSrv.except.length))) return;
        if ((rec.note && rec.note.value.trim()) || rec.pick) return;
        if (typeof ansCardIdentityOk === 'function' && !ansCardIdentityOk(rec)) return;
        var w = watch[rec.id];
        if (!w || typeof w !== 'object') return;
        if (w.q && typeof ansDraftQuestionMatches === 'function' && !ansDraftQuestionMatches(w.q, rec.q)) {
          if (typeof ansPaintMismatchNotice === 'function') {
            ansPaintMismatchNotice(rec, { kind: 'watch_question_mismatch', draftQ: w.q, cardQ: rec.q, choice: w.choice || '', note: w.note || '' });
          }
          return;
        }
        var hasWNote = typeof w.note === 'string' && w.note.trim().length > 0;
        var hasWChoice = typeof w.choice === 'string' && w.choice.trim().length > 0;
        var hasWExc = Array.isArray(w.except) && w.except.length > 0;
        if (!hasWNote && !hasWChoice && !hasWExc) return;
        if (w.choice !== undefined) rec.pick = w.choice;
        rec.autoOther = !!(w.autoOther && rec.pick === '');
        if (rec.note) { rec.note.value = w.note || ''; rec.lastNoteVal = rec.note.value; }
        if (rec.small && hasWExc && rec.smallUi) {
          rec.back = {};
          w.except.forEach(function (it) { if (it && it.row) rec.back[it.row] = it.note || ''; });
          rec.smallUi.forEach(function (u) {
            var has = Object.prototype.hasOwnProperty.call(rec.back, u.k);
            u.box.hidden = !has; u.ta.value = has ? rec.back[u.k] : '';
            if (has) { u.btn.classList.add('on'); u.btn.textContent = '不打回了'; } else { u.btn.classList.remove('on'); u.btn.textContent = '打回'; }
          });
        }
        rec.localEdit = true;
        rec.draftNeedsClick = true;
        rec.watchRestored = true;
        rec.watchRestoredRev = rec.localRev || 0;
        if (typeof ansSyncAutoOther === 'function') ansSyncAutoOther(rec);
        ansPaintOpts(rec);
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        ansHint(rec, '暂时无法读取服务器，已按上次草稿恢复（待核对，未自动提交）', true);
      });
    }
    draftPut(o, pg);
    DRAFT_LEFT[pg] = left;                        // 1110 子线投影:本板和各子板的「没交出去的字」合在一处摆
    orphanRenderAll();
    orphanRunCheck(pg);
  }
  function ansOrphans(left) {
    // 取消补交全部、补交这条和大黄框；卡收起时未发草稿以中性卡片保留在原题下可继续编辑，显式发送直接走原行 POST /_answer。
    var oldYellow = document.querySelector('.ans-orphans');
    if (oldYellow) oldYellow.remove();
    var existing = document.querySelector('[data-offboard-drafts]');
    var visible = (left || []).filter(function (x) {
      if (!x || !x.id || !x.d) return false;
      var pg = draftPageId(x.page), st = ORPHAN_STATE[pg];
      var info = st && st.items && st.items[x.id];
      if (st && st.status === 'ready' && !x.fromServerUnpicked && !x.fromServerDraft) {
        if (!info || info.status === 'confirmed_same' || info.status === 'submitted_followup' || info.card_on_board) return false;
      }
      var srv = offboardSrvAnswer(pg, x.id);
      if (offboardIsConfirmedSame(srv, x.d)) return false;
      return true;
    });
    if (!visible.length) {
      if (existing) existing.remove();
      return;
    }
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy || !zy.parentNode) return;
    var anyUnknown = visible.some(function (x) {
      var st = ORPHAN_STATE[draftPageId(x.page)];
      return st && st.status === 'unknown';
    });
    var anyChecking = visible.some(function (x) {
      var st = ORPHAN_STATE[draftPageId(x.page)];
      return !st || st.status === 'idle' || st.status === 'checking';
    });
    var handled = visible.filter(function (x) {
      var st = ORPHAN_STATE[draftPageId(x.page)];
      return x.handledTopic || (st && st.items && st.items[x.id] && st.items[x.id].handled_topic);
    }).length;
    var failedIds = Object.create(null);
    var failed = visible.filter(function (x) {
      var pg = draftPageId(x.page);
      var meta = typeof offboardConflictInfo === 'function' ? offboardConflictInfo(x, pg) : null;
      if (meta && meta.hasSend) { failedIds[pg + '::' + x.id] = 1; return true; }
      return false;
    }).length;
    var headerText = '已收起问题的草稿（' + visible.length + '）' +
      (failed ? ' · 发送失败 ' + failed + ' 条' : '') + (handled ? ' · 原题已接手 ' + handled + ' 件' : '') +
      (anyUnknown ? ' · 暂未联网' : (anyChecking ? ' · 核对中' : ''));
    // 后台核对完成时若用户正在原题草稿内编辑，仅原地移除已核对同版项并更新标题，不打断焦点或覆盖输入。
    if (existing && document.activeElement && existing.contains(document.activeElement)) {
      var keepIds = Object.create(null);
      visible.forEach(function (x) { keepIds[x.id] = 1; });
      Array.prototype.forEach.call(existing.querySelectorAll('[data-offboard-id]'), function (el) {
        var rid = el.getAttribute('data-offboard-id');
        if (rid && !keepIds[rid] && !el.contains(document.activeElement)) el.remove();
      });
      var hExisting = existing.querySelector('.ans-orphan-h');
      if (hExisting) hExisting.textContent = headerText;
      return;
    }
    var expanded = !!(existing && existing.open);
    if (existing) existing.remove();
    var box = ansEl('details');
    box.open = expanded;
    box.classList.add('ans-archive-fold');
    box.setAttribute('data-offboard-drafts', '1');
    if (anyUnknown || anyChecking) box.setAttribute('data-offboard-pending', '1');
    var h = ansEl('summary', headerText);
    h.classList.add('ans-orphan-h');
    box.appendChild(h);
    visible.forEach(function (x) {
      var pg = draftPageId(x.page), st = ORPHAN_STATE[pg], info = (st && st.items && st.items[x.id]) || {};
      var status = x.fromServerUnpicked ? 'saved_unpicked' : (info.status || ((st && st.status === 'unknown') ? 'unknown' : 'unsubmitted_offboard'));
      var owner = info.owner_line || x.d.owner || '';
      var qText = info.q || x.d.q || x.id;
      var ctxText = [info.context || '', x.d.ctx || ''].filter(Boolean).join(' ｜ ');
      var curChoice = typeof x.d.choice === 'string' ? x.d.choice : '';
      var curNote = typeof x.d.note === 'string' ? x.d.note : '';
      var row = ansEl('div');
      row.classList.add('ans-orphan');
      row.setAttribute('data-offboard-id', x.id);
      row.setAttribute('data-offboard-status', status);
      var head = ansEl('div'); head.classList.add('ans-orphan-head');
      var rowHasSendFail = !!failedIds[pg + '::' + x.id];
      var isHandledTopic = !!(info.handled_topic || x.handledTopic);
      if (rowHasSendFail) {
        var failTag = ansEl('span', isHandledTopic ? '原题已接手 · 发送失败' : '发送失败');
        failTag.classList.add('ans-orphan-tag');
        failTag.setAttribute('data-offboard-send-fail', '1');
        head.appendChild(failTag);
      } else if (isHandledTopic) {
        head.appendChild(ansEl('span', '原题已接手 · 草稿未发'));
      } else if (status === 'different_after_collect') {
        var diffTag = ansEl('span', '与已收版本不同（保留本地版）');
        diffTag.classList.add('ans-orphan-tag'); diffTag.classList.add('ans-orphan-tag-diff');
        head.appendChild(diffTag);
      } else if (status === 'saved_unpicked') {
        var savedTag = ansEl('span', '未发送');
        savedTag.classList.add('ans-orphan-tag'); savedTag.classList.add('ans-orphan-tag-saved');
        head.appendChild(savedTag);
      } else {
        var normTag = ansEl('span', status === 'unknown' ? '待核对草稿' : '未发草稿');
        normTag.classList.add('ans-orphan-owner');
        head.appendChild(normTag);
      }
      if (owner && !isHandledTopic) {
        var ow = ansEl('span', '原负责人：' + owner); ow.classList.add('ans-orphan-owner'); head.appendChild(ow);
      }
      row.appendChild(head);
      var whenTxt = (+x.d.t > 0) ? (' · 写于 ' + ansWhen(new Date(+x.d.t).toISOString())) : '';
      var qEl = ansEl('div', '原题：〈' + qText + '〉' + whenTxt); qEl.classList.add('ans-orphan-q'); row.appendChild(qEl);
      if (ctxText) { var cEl = ansEl('div', ctxText); cEl.classList.add('ans-orphan-ctx'); row.appendChild(cEl); }
      var persistDraft = function () {
        x.d.choice = curChoice;
        x.d.note = curNote;
        x.d.t = Date.now();
        var allDrafts = draftAll(pg);
        var prev = (allDrafts[x.id] && typeof allDrafts[x.id] === 'object') ? allDrafts[x.id] : {};
        allDrafts[x.id] = Object.assign({}, prev, {
          q: qText,
          choice: curChoice,
          note: curNote,
          t: x.d.t
        });
        if (Array.isArray(x.d.opts) && x.d.opts.length) allDrafts[x.id].opts = x.d.opts;
        if (x.d.hasOther) allDrafts[x.id].hasOther = 1;
        if (Array.isArray(x.d.except) && x.d.except.length) allDrafts[x.id].except = x.d.except;
        if (x.d.ctx) allDrafts[x.id].ctx = x.d.ctx;
        if (owner) allDrafts[x.id].owner = owner;
        if (x.d.baseTsRaw) allDrafts[x.id].baseTsRaw = x.d.baseTsRaw;
        if (x.d.draftTsRaw) allDrafts[x.id].draftTsRaw = x.d.draftTsRaw;
        var atts = draftExtractAtts(curNote);
        if (atts.length) allDrafts[x.id].attachments = atts;
        draftPut(allDrafts, pg);
      };
      var optTitles = draftExtractOpts(x.d);
      var optEls = [], paintOffOpts = function () {};
      if (optTitles.length) {
        var optsWrap = ansEl('div'); optsWrap.classList.add('opts');
        paintOffOpts = function () {
          optEls.forEach(function (o) {
            var on = (o.title === curChoice);
            if (on) o.el.classList.add('ans-on'); else o.el.classList.remove('ans-on');
            o.el.setAttribute('aria-checked', on ? 'true' : 'false');
          });
        };
        optTitles.forEach(function (title) {
          var oEl = ansEl('div'); oEl.classList.add('opt'); oEl.classList.add('ans-opt');
          oEl.setAttribute('role', 'radio'); oEl.setAttribute('tabindex', '0');
          oEl.setAttribute('data-val', title);
          var bEl = ansEl('b', title); oEl.appendChild(bEl);
          var pickOpt = function () {
            curChoice = (curChoice === title) ? '' : title;
            paintOffOpts();
            persistDraft();
          };
          oEl.addEventListener('click', pickOpt);
          oEl.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pickOpt(); }
          });
          optsWrap.appendChild(oEl);
          optEls.push({ title: title, el: oEl });
        });
        if (x.d.hasOther) {
          var otherEl = ansEl('div'); otherEl.classList.add('opt'); otherEl.classList.add('ans-opt'); otherEl.classList.add('ans-other');
          otherEl.setAttribute('role', 'radio'); otherEl.setAttribute('tabindex', '0');
          var ob = ansEl('b', '其他（我自己写）'); otherEl.appendChild(ob);
          otherEl.addEventListener('click', function () { curChoice = ''; paintOffOpts(); persistDraft(); });
          optsWrap.appendChild(otherEl);
          optEls.push({ title: '', el: otherEl });
        }
        paintOffOpts();
        row.appendChild(optsWrap);
      }
      var ta = ansEl('textarea');
      ta.classList.add('ans-note');
      ta.rows = 3;
      ta.value = curNote;
      ta.placeholder = '原卡已收起，可在此继续编辑文字，确认后点「保存并发送」交给原行';
      ta.addEventListener('input', function () {
        curNote = ta.value;
        persistDraft();
      });
      row.appendChild(ta);
      var foot = ansEl('div'); foot.classList.add('ans-foot');
      var sendBtn = ansEl('button', '保存并发送');
      sendBtn.type = 'button';
      sendBtn.classList.add('ans-save');
      sendBtn.setAttribute('data-offboard-send', '1');
      var tip = ansEl('span'); tip.classList.add('ans-hint');
      if (st && st.itemErrs && st.itemErrs[x.id]) {
        tip.classList.add('ans-fail');
        tip.textContent = st.itemErrs[x.id];
      }
      sendBtn.addEventListener('click', function () {
        if (sendBtn.disabled || row.getAttribute('data-stale-draft-locked') === '1') return;
        curNote = ta.value;
        persistDraft();
        offboardSendDraft(pg, {
          id: x.id,
          q: qText,
          choice: curChoice,
          note: curNote,
          except: x.d.except || [],
          owner: owner,
          baseTsRaw: x.d.baseTsRaw || '',
          draftTsRaw: x.d.draftTsRaw || ''
        }, tip, sendBtn);
      });
      foot.appendChild(sendBtn); foot.appendChild(tip);
      row.appendChild(foot);
      if (typeof ansPaintOffboardConflictRecovery === 'function') ansPaintOffboardConflictRecovery(row, x, pg, { ta: ta, foot: foot, tip: tip, getChoice: function () { return curChoice; }, getExcept: function () { return Array.isArray(x.d.except) ? x.d.except : []; }, apply: function (ver) { curChoice = ver.choice || ''; curNote = ver.note || ''; ta.value = curNote; if (Array.isArray(ver.except)) x.d.except = ver.except.slice(); paintOffOpts(); persistDraft(); } });
      box.appendChild(row);
    });
    var end = zy.nextElementSibling;
    while (end && !end.classList.contains('zone')) end = end.nextElementSibling;
    zy.parentNode.insertBefore(box, end || null);
  }
  function ansSentStage(a) {
    if (!a || typeof a !== 'object') return 'none';
    if (a.replied || a.reply_at || (typeof a.reply === 'string' && a.reply.trim())) return 'replied';
    if (a.copied) return 'copied';
    if (typeof ansSubbed === 'function' && ansSubbed(a)) return 'sent';
    return 'none';
  }
  function ansPagePriorRec(rec) {
    if (!rec || !rec.id) return null;
    var isChild = !!(rec.page && typeof ansNormPageName === 'function' && ansNormPageName(rec.page) !== ansNormPageName(ANS_PAGE));
    var pagePrior = isChild
      ? ((typeof ANS_PRIOR_P === 'object' && ANS_PRIOR_P && ANS_PRIOR_P[rec.page]) || null)
      : ((typeof ANS_PRIOR_OWN === 'object' && ANS_PRIOR_OWN) || null);
    var p = pagePrior && pagePrior[rec.id];
    if (!p || typeof p !== 'object') return null;
    if ((typeof ansSubbed === 'function' && ansSubbed(p)) || p.copied) return p;
    return null;
  }
  function ansResolvedSentStage(rec, a) {
    var effA = a;
    if (!effA && rec) {
      var ef = (typeof ansEff === 'function') ? ansEff(rec) : null;
      effA = (ef && ef.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
    }
    var st = (typeof ansSentStage === 'function') ? ansSentStage(effA) : (effA && effA.copied ? 'copied' : (effA && typeof ansSubbed === 'function' && ansSubbed(effA) ? 'sent' : 'none'));
    if (st !== 'none') return st;
    if (rec && rec.lateFollowup && rec.lateFollowup.receipt) {
      if (!rec.lateFollowup.sig || (typeof ansCurSig === 'function' && ansCurSig(rec) === rec.lateFollowup.sig)) return 'sent';
    }
    var prior = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
    if (prior) {
      var pst = (typeof ansSentStage === 'function') ? ansSentStage(prior) : (prior.copied ? 'copied' : 'sent');
      return pst !== 'none' ? pst : 'copied';
    }
    return 'none';
  }
  function ansEffectiveSrvDraft(rec, a) {
    if (!rec) return null;
    var srvDraft = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
    if (!srvDraft || typeof srvDraft !== 'object') return null;
    var hasBody = !!(String(srvDraft.choice || '') || String(srvDraft.note || '').trim() || (Array.isArray(srvDraft.except) && srvDraft.except.length));
    if (!hasBody) return null;
    if (Array.isArray(srvDraft.conflicts) && srvDraft.conflicts.length) return srvDraft;
    if (typeof draftVersionsMatch === 'function') {
      var effA = a;
      if (!effA) {
        var ef = (typeof ansEff === 'function') ? ansEff(rec) : null;
        effA = (ef && ef.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
      }
      if (effA && typeof effA === 'object' && ((typeof ansSubbed === 'function' && ansSubbed(effA)) || effA.copied) && draftVersionsMatch(srvDraft, effA, false)) {
        return null;
      }
      if (rec.lateFollowup && rec.lateFollowup.receipt && draftVersionsMatch(srvDraft, { choice: rec.lateFollowup.choice || '', note: rec.lateFollowup.note || '', except: [] }, false)) {
        return null;
      }
      var prior = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
      if (prior && draftVersionsMatch(srvDraft, prior, false)) {
        return null;
      }
    }
    return srvDraft;
  }
  function ansRecFail(rec) {
    return !!(rec && (rec.submitError || rec.lastSaveFailed));
  }
  function ansCardDraftKind(rec) {
    if (!rec) return '';
    if (typeof ansIsQueuedReady === 'function' && ansIsQueuedReady(rec)) return 'queued';
    var srvDraft = (typeof ansEffectiveSrvDraft === 'function') ? ansEffectiveSrvDraft(rec) : ((typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null);
    var srvDraftHasBody = !!(srvDraft && typeof srvDraft === 'object' && (String(srvDraft.choice || '') || String(srvDraft.note || '').trim() || (Array.isArray(srvDraft.except) && srvDraft.except.length)));
    if (srvDraftHasBody) return 'draft';
    if (typeof ansHasContent === 'function' && ansHasContent(rec) && !(typeof ansIsExactSent === 'function' && ansIsExactSent(rec))) return 'draft';
    return '';
  }
  function ansPaintOpts(rec) {
    var ef = (typeof ansEff === 'function') ? ansEff(rec) : null;
    var a = (ef && ef.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
    var isFail = (typeof ansRecFail === 'function') ? ansRecFail(rec) : !!(rec && (rec.submitError || rec.lastSaveFailed));
    var exactSent = (typeof ansIsExactSent === 'function' && ansIsExactSent(rec)) && !isFail && !rec.conflict && !rec.queued;
    var stage = exactSent
      ? ((typeof ansResolvedSentStage === 'function') ? ansResolvedSentStage(rec, a) : ((typeof ansSentStage === 'function') ? ansSentStage(a) : (a && a.copied ? 'copied' : 'sent')))
      : 'none';
    if (exactSent && stage === 'none') stage = 'sent';
    function paintOne(el, on) {
      el.classList.remove('ans-on-sent', 'ans-on-copied', 'ans-on-replied', 'ans-on-fail');
      if (on) {
        el.classList.add('ans-on');
        if (exactSent) {
          if (stage === 'replied') el.classList.add('ans-on-replied');
          else if (stage === 'copied') el.classList.add('ans-on-copied');
          else el.classList.add('ans-on-sent');
        } else if (isFail) {
          el.classList.add('ans-on-fail');
        }
      } else {
        el.classList.remove('ans-on');
      }
      el.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    rec.opts.forEach(function (o) {
      var on = (rec.pick !== undefined && rec.pick !== null && rec.pick !== '' && o.title === rec.pick);
      paintOne(o.el, on);
    });
    if (rec.other) {
      var oo = (rec.pick === '');
      paintOne(rec.other, oo);
    }
    if (rec.cd && rec.cd.classList) {
      var dk = (typeof ansCardDraftKind === 'function') ? ansCardDraftKind(rec) : (rec.queued ? 'queued' : (rec.localEdit ? 'draft' : ''));
      if (typeof rec.cd.classList.toggle === 'function') {
        rec.cd.classList.toggle('ans-draft', dk === 'draft' || dk === 'queued');
        rec.cd.classList.toggle('ans-queued', dk === 'queued');
      } else {
        if (dk === 'draft' || dk === 'queued') rec.cd.classList.add('ans-draft'); else rec.cd.classList.remove('ans-draft');
        if (dk === 'queued') rec.cd.classList.add('ans-queued'); else rec.cd.classList.remove('ans-queued');
      }
    }
    if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec);
  }
  function ansHint(rec, text, fail) {
    if (rec.submitError) { text = rec.submitError; fail = true; }
    if (rec.submitStorageFailure) { text = (text || '没交完') + ' · 请在本页重交，换页无法保留'; fail = true; }
    if (rec.draftStorageFailure) { text = (text ? text + ' · ' : '') + '这台机器存不了草稿,请先交'; fail = true; }
    rec.hint.textContent = text || '';
    rec.hint.classList.remove('ans-hint-draft', 'ans-hint-sent');
    if (fail) {
      rec.hint.classList.add('ans-fail');
    } else {
      rec.hint.classList.remove('ans-fail');
      if (text && /未发|草稿|旧待发|保存并发送|点左钮/.test(text)) rec.hint.classList.add('ans-hint-draft');
      else if (text && /^(已发送|补充已送达|同版本已)/.test(text)) rec.hint.classList.add('ans-hint-sent');
    }
  }
  function ansCurSig(rec) {
    if (!rec) return '';
    var choice = rec.pick || '', note = (rec.note && rec.note.value) ? rec.note.value.trim() : '';
    var exc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : null;
    return (typeof ansSig === 'function' ? ansSig(choice, note) : (choice + '' + note)) + (exc && typeof smallSig === 'function' ? smallSig(exc) : '');
  }
  function ansHasContent(rec) {
    if (!rec) return false;
    var exc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : null;
    return !!(rec.pick || (rec.note && rec.note.value && rec.note.value.trim()) || (exc && exc.length));
  }
  function ansIsExactSent(rec) {
    if (!rec) return false;
    var choice = rec.pick || '', note = (rec.note && rec.note.value) ? rec.note.value.trim() : '';
    var exc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [];
    if (!choice && !note && !(exc && exc.length)) return false;
    if (rec.lateFollowup && rec.lateFollowup.receipt && rec.lateFollowup.sig && typeof ansCurSig === 'function' && ansCurSig(rec) === rec.lateFollowup.sig) return true;
    var ef = (typeof ansEff === 'function') ? ansEff(rec) : null;
    var a = (ef && ef.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
    if (a && typeof a === 'object' && ((typeof ansSubbed === 'function' && ansSubbed(a)) || a.copied)) {
      if (typeof draftVersionsMatch === 'function') {
        if (draftVersionsMatch({ choice: choice, note: note, except: exc }, a, false)) return true;
      } else if (String(a.choice || '') === choice && String(a.note || '').trim() === note) {
        return true;
      }
    }
    var prior = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
    if (prior) {
      if (typeof draftVersionsMatch === 'function') return draftVersionsMatch({ choice: choice, note: note, except: exc }, prior, false);
      return String(prior.choice || '') === choice && String(prior.note || '').trim() === note;
    }
    return false;
  }
  function ansIsQueuedReady(rec) {
    if (!rec || !rec.queued || rec.conflict) return false;
    if (!ansHasContent(rec)) return false;
    var cur = ansCurSig(rec);
    if (!rec.queuedSig || cur !== rec.queuedSig) return false;
    if (ansIsExactSent(rec)) return false;
    return true;
  }
  /* direct35:#1c67 + read37:asked-direct + confirm48:positive-direct */
  var ANS_DIRECT_BOOT = Object.create(null);
  var ANS_DIRECT_RISK_RE = /(?:付款|支付|打款|转账|扣款|充值|续费|结账|结算|下单|购买|买单|开票|报销|退款|提现|汇款|刷卡|冲销|改表|删除|清空|销毁|注销|永久移除|删库|删表|清理数据|卸载|强制覆盖|rm\s+-rf|对外发|外发|群发|发给[\u4e00-\u9fa5A-Za-z0-9]|发邮件|发送邮件|发飞书|发微信|发消息给|发布上线|正式发布|推送生产|推到生产|公开可见|特殊授权|需要授权|授权确认|授权给|权限审批|审批通过|批准业务|批准执行|同意执行|确认执行|授权执行|业务审批|高危|不可逆|签字确认|盖章)/i;
  var ANS_DIRECT_ASKED_REJECT_RE = /^(?:没答到点上|没看懂|还没答完|继续追问|再补一下|暂?不通过|打回|退回|重做|继续改)(?:[（(][^）)]*[）)])?$/;
  var ANS_DIRECT_STD_OPT_RE = /^(?:(?:直接|验收)?通过|暂?不通过|打回|退回|重做|继续改)(?:[（(][^）)]*[）)])?$/;
  var ANS_DIRECT_OPT_BLOCK_RE = /(?:^其他|^不|^没|^暂不|^先不|^别|^拒绝|^否定|^打回|^退回|^重做|^继续改|^维持|^保持现状|^延后|^搁置|^跳过|^取消|^放弃|^作废|补填|填写|在下面写|下面写|写一下|写明|注明|说明原因|附原因|备注|另写|自己写|待补|需补|仅标|先看|再看|待定|看情况|视情况|再议|待确认|需确认|再合并|再发|再说|再定|条件|前提|如果|除非|按[A-Za-z0-9一二三四甲乙丙丁]方案|方案[A-Za-z0-9一二三四甲乙丙丁]|只[选做续改发]|仅[选做续改发])/i;
  var ANS_DIRECT_POSITIVE_OPT_RE = /^(?:看过了|已看过|已阅|已读|知道了|了解了?|收到了?|明白了?|(?:直接|验收|全部)?通过|同意(?:分开|拆分|这么做|这样|此方案|该方案|按此)?|赞同|赞成|确认(?:无误|通过|可以|收到)?|已确认|可以|好的?|行|没问题|照做|准了|放行|ok|OK|Ok)$/;
  var ANS_UNSENT_HINT = null;
  var ANS_UNSENT_JUMP_IDX = 0;

  function ansDirectRiskText(cd, rec) {
    var parts = [];
    if (rec && rec.q) parts.push(String(rec.q));
    if (!cd) return parts.join(' ');
    try {
      if (typeof cd.cloneNode === 'function') {
        var clone = cd.cloneNode(true);
        if (clone && clone.querySelectorAll) {
          Array.prototype.forEach.call(clone.querySelectorAll('.opts, .ans-box, .ans-draft-diff'), function (n) {
            if (n && n.parentNode) n.parentNode.removeChild(n);
          });
        }
        if (clone && clone.textContent) parts.push(String(clone.textContent));
      } else if (cd.textContent) {
        parts.push(String(cd.textContent));
      }
    } catch (e) {
      if (cd.textContent) parts.push(String(cd.textContent));
    }
    return parts.join(' ');
  }

  function ansDirectOptOrigLabel(rec, opt) {
    if (!opt) return '';
    if (opt.origLabel !== undefined) return String(opt.origLabel || '').trim();
    var mapLab = (rec && rec.lab && opt.title && rec.lab[opt.title]) ? String(rec.lab[opt.title]).trim() : '';
    if (mapLab) return (mapLab === '直接通过' && opt.title === '通过') ? '通过' : mapLab;
    var el = opt.el;
    var b = (el && el.querySelector) ? el.querySelector('b') : null;
    var target = b || el;
    var raw = '';
    if (target) {
      if (typeof target.cloneNode === 'function') {
        try {
          var c = target.cloneNode(true);
          if (c && c.querySelectorAll) {
            Array.prototype.forEach.call(c.querySelectorAll('[data-direct-pass-badge="1"]'), function (n) {
              if (n && n.parentNode) n.parentNode.removeChild(n);
            });
          }
          raw = String(c.textContent || '').trim();
        } catch (e) {
          raw = String(target.textContent || '').trim();
        }
      } else {
        raw = String(target.textContent || '').trim();
      }
    }
    raw = raw.replace(/\s*(?:·\s*)?一点即发\s*$/, '').trim();
    if (!raw) raw = String(opt.title || '').trim();
    if (raw === '直接通过' && opt.title === '通过') return '通过';
    return raw;
  }

  function ansDirectCardSafe(rec, opt) {
    if (!rec || !rec.cd || !rec.cd.getAttribute) return false;
    var cd = rec.cd;
    var isAccept = cd.getAttribute('data-accept') === '1';
    var isAsked = cd.getAttribute('data-asked') === '1';
    if (cd.getAttribute('data-drop') === '1') return false;
    if (rec.small || cd.getAttribute('data-small')) return false;
    if (cd.getAttribute('data-do-card') === '1') return false;
    if (rec.lq || cd.getAttribute('data-deep-q')) return false;
    if (isAccept && !isAsked) {
      var ds = String(cd.getAttribute('data-done-state') || '').trim().toLowerCase();
      if (ds === 'partial') return false;
      if (String(cd.getAttribute('data-left') || '').trim()) return false;
      if (cd.querySelector && cd.querySelector('.done-state.ds-partial')) return false;
      if (typeof isPartialProgressInDoc === 'function' && isPartialProgressInDoc(cd)) return false;
    }
    // 标准阅读回执只表示回答够了。正文中提到付款等历史事实不改变回执语义。
    var detail = opt && opt.el && opt.el.querySelector && opt.el.querySelector('small');
    var readAck = isAccept && isAsked && detail && detail.textContent.trim() === '这个回答够了' &&
      opt.title === '通过' && ansDirectOptOrigLabel(rec, opt) === '看过了';
    if (!readAck && cd.querySelector && cd.querySelector('.accept-todo')) return false;
    if (cd.getAttribute('data-ask-to')) return false;
    if (cd.querySelector && cd.querySelector('.otext.ocopy, .ocopy')) return false;
    if (
      cd.getAttribute('data-auth') === '1' ||
      cd.getAttribute('data-special-auth') === '1' ||
      cd.getAttribute('data-confirm') === '1' ||
      cd.getAttribute('data-sensitive') === '1' ||
      cd.getAttribute('data-no-direct-pass') === '1'
    ) return false;
    if (!Array.isArray(rec.opts) || !rec.opts.length) return false;
    if (readAck) {
      if (/(?:是否|请批准|请确认|授权执行|请付款|请支付|请删除|请下单|可以.{0,10}吗|[?？])/.test(rec.q || '') && ANS_DIRECT_RISK_RE.test(rec.q || '')) return false;
    } else if (ANS_DIRECT_RISK_RE.test(ansDirectRiskText(cd, rec))) return false;
    return true;
  }

  function ansDirectOptKind(rec, opt) {
    if (!opt || !opt.title || !ansDirectCardSafe(rec, opt)) return '';
    var cd = rec.cd;
    var isAccept = cd.getAttribute('data-accept') === '1';
    var isAsked = cd.getAttribute('data-asked') === '1';
    var lab = ansDirectOptOrigLabel(rec, opt);
    var val = String(opt.title || '').trim();
    if (!lab || !val) return '';
    if (ANS_DIRECT_OPT_BLOCK_RE.test(lab) || ANS_DIRECT_RISK_RE.test(lab)) return '';
    if (ANS_DIRECT_OPT_BLOCK_RE.test(val) || ANS_DIRECT_RISK_RE.test(val)) return '';
    if (isAccept && isAsked && val === '通过' && lab === '看过了') return 'asked';
    if (isAccept && !isAsked && val === '通过' && (lab === '通过' || lab === '直接通过')) {
      var allStd = rec.opts.every(function (o) {
        if (!o || !o.title) return false;
        if (!ANS_DIRECT_STD_OPT_RE.test(o.title)) return false;
        var cl = ansDirectOptOrigLabel(rec, o);
        if (cl && !ANS_DIRECT_STD_OPT_RE.test(cl)) return false;
        return true;
      });
      if (allStd) return 'accept';
    }
    if (ANS_DIRECT_POSITIVE_OPT_RE.test(lab)) {
      return (lab === '看过了') ? 'asked' : 'confirm';
    }
    return '';
  }

  function ansDirectPassKind(rec) {
    if (!rec || !Array.isArray(rec.opts)) return '';
    for (var i = 0; i < rec.opts.length; i++) {
      var k = ansDirectOptKind(rec, rec.opts[i]);
      if (k) return k;
    }
    return '';
  }

  function ansIsDirectPassCard(rec) {
    return !!ansDirectPassKind(rec);
  }

  function ansDirectDraftState(rec) {
    var out = { hasDraft: false, hasHiddenDraft: false, hasConflict: false, hasAtt: false, uncertain: false };
    if (!rec) return out;
    var pg = (typeof draftPageId === 'function') ? draftPageId(rec.page) : (rec.page || (typeof ANS_PAGE === 'string' ? ANS_PAGE : ''));
    var domChoice = (rec.pick !== undefined && rec.pick !== null) ? String(rec.pick) : '';
    var domNote = (rec.note && rec.note.value !== undefined) ? String(rec.note.value).trim() : '';
    var domExc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [];
    var domAtts = (typeof draftExtractAtts === 'function') ? draftExtractAtts(domNote, rec.attachments) : (Array.isArray(rec.attachments) ? rec.attachments : []);
    var domVer = { choice: domChoice, note: domNote, except: domExc, attachments: domAtts };
    function matchesDom(d) {
      if (!d || typeof d !== 'object') return false;
      var dChoice = String(d.choice || '');
      var dNote = String(d.note || '').trim();
      var dExc = Array.isArray(d.except) ? d.except : [];
      var dAtts = (typeof draftExtractAtts === 'function') ? draftExtractAtts(dNote, d.attachments) : (Array.isArray(d.attachments) ? d.attachments : []);
      if (dChoice && dChoice !== domChoice) return false;
      if (dNote !== domNote) return false;
      if (dExc.length !== domExc.length) return false;
      if (dAtts.join('\u0001') !== domAtts.join('\u0001')) return false;
      return true;
    }
    var srvDraft = null;
    if (rec.page && typeof ANS_DRAFTS_P === 'object' && ANS_DRAFTS_P && ANS_DRAFTS_P[rec.page]) srvDraft = ANS_DRAFTS_P[rec.page][rec.id] || null;
    else if (typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN && ANS_DRAFTS_OWN[rec.id]) srvDraft = ANS_DRAFTS_OWN[rec.id];
    else if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS && ANS_DRAFTS[rec.id]) srvDraft = ANS_DRAFTS[rec.id];
    if (srvDraft && typeof srvDraft === 'object' && srvDraft.handled_in_chat !== true) {
      if (Array.isArray(srvDraft.conflicts) && srvDraft.conflicts.length) out.hasConflict = true;
      if (Array.isArray(srvDraft.attachments) && srvDraft.attachments.length) out.hasAtt = true;
      var srvBody = !!(
        String(srvDraft.choice || '') ||
        String(srvDraft.note || '').trim() ||
        (Array.isArray(srvDraft.except) && srvDraft.except.length) ||
        srvDraft.queued ||
        out.hasAtt
      );
      if (srvBody) {
        out.hasDraft = true;
        if (srvDraft.queued || !matchesDom(srvDraft)) out.hasHiddenDraft = true;
      }
    }
    try {
      if (typeof draftKey === 'function' && typeof localStorage !== 'undefined' && localStorage) {
        var rawStr = localStorage.getItem(draftKey(pg));
        if (rawStr) {
          var parsed = JSON.parse(rawStr);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            out.uncertain = true;
          } else if (Object.prototype.hasOwnProperty.call(parsed, rec.id)) {
            var ld = (typeof draftNormalizeEntry === 'function') ? draftNormalizeEntry(parsed[rec.id]) : parsed[rec.id];
            if (!ld) {
              out.uncertain = true;
            } else {
              var isReviewedLocal = false;
              if (ld.handled_in_chat === true) {
                isReviewedLocal = true;
              } else if (typeof CHAT_DRAFTS === 'object' && CHAT_DRAFTS && CHAT_DRAFTS[pg]) {
                var histories = CHAT_DRAFTS[pg];
                var historic = histories[rec.id];
                if (
                  historic &&
                  (!historic.reviewed_at || (ld.t && +ld.t <= +historic.reviewed_at)) &&
                  typeof reviewedDraftMatch === 'function' &&
                  reviewedDraftMatch(pg, rec.id, ld)
                ) {
                  isReviewedLocal = true;
                } else if (
                  !rec.localEdit &&
                  ld.note &&
                  Object.keys(histories).some(function (other) {
                    var old = histories[other];
                    return old && ld.t && old.reviewed_at && +ld.t <= +old.reviewed_at &&
                      other !== rec.id && old.q && rec.q && old.q !== rec.q &&
                      old.note === ld.note && !ld.queued && !ld.sub && !ld.choice && !ld.except;
                  })
                ) {
                  isReviewedLocal = true;
                }
              }
              if (!isReviewedLocal) {
                if (Array.isArray(ld.attachments) && ld.attachments.length) out.hasAtt = true;
                var localBody = !!(
                  String(ld.choice || '') ||
                  String(ld.note || '').trim() ||
                  (Array.isArray(ld.except) && ld.except.length) ||
                  ld.queued ||
                  out.hasAtt
                );
                if (localBody) {
                  out.hasDraft = true;
                  if (ld.queued || !matchesDom(ld)) out.hasHiddenDraft = true;
                }
              }
            }
          }
        }
      }
    } catch (e) {
      out.uncertain = true;
    }
    return out;
  }

  function ansCanDirectPass(rec, opt) {
    if (opt) {
      if (!ansDirectOptKind(rec, opt)) return false;
    } else {
      if (!ansIsDirectPassCard(rec)) return false;
    }
    if (typeof document !== 'undefined' && document.querySelector && document.querySelector('.pane-handoff-banner')) return false;
    if (typeof HTTP !== 'undefined' && !HTTP) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (typeof ansCardIdentityOk === 'function' && !ansCardIdentityOk(rec)) return false;
    var pg = (typeof draftPageId === 'function') ? draftPageId(rec.page) : (rec.page || (typeof ANS_PAGE === 'string' ? ANS_PAGE : ''));
    var bootState = ANS_DIRECT_BOOT[pg];
    if (bootState !== 'ready') return false;
    if (rec.draftNeedsClick || rec.watchRestored || rec.draftUncertain || rec.draftStorageFailure || rec.submitStorageFailure) return false;
    if (rec.staleDraftLocked) return false;
    var draftOnlySaving = !!(rec.saving && rec.savingIntent === 'draft');
    if ((rec.saving && !draftOnlySaving) || rec.submitting || rec.clearDraft || rec.linkSaving || rec.directPassing) return false;
    if (typeof ACC_PASS_INFLIGHT !== 'undefined' && ACC_PASS_INFLIGHT && ACC_PASS_INFLIGHT.has && ACC_PASS_INFLIGHT.has(rec.id)) return false;
    if (typeof composingNow !== 'undefined' && composingNow) return false;
    if (rec.composing || rec.voiceInputActive) return false;
    var now = Date.now();
    if (rec.compEndAt && (now - rec.compEndAt) < 400) return false;
    if (rec.pick !== undefined && rec.pick !== null && rec.pick !== '' && (!opt || rec.pick !== opt.title)) return false;
    if (rec.queued) return false;
    if (rec.uploading || rec.attUploading) return false;
    if (rec.cd && rec.cd.querySelector && rec.cd.querySelector('[data-uploading="1"], [aria-busy="true"]')) return false;
    if (rec.conflict) return false;
    if (rec.cd && rec.cd.querySelector && rec.cd.querySelector('.ans-draft-diff')) return false;
    if (rec.lastSaveFailed || rec.submitError || rec.retryInput) return false;
    if (rec.sent || rec.subSig || rec.cntd || rec.lateFollowup) return false;
    if (rec.cd && rec.cd.classList && (rec.cd.classList.contains('ans-done') || rec.cd.classList.contains('ans-viaprop'))) return false;
    if (typeof ANS_SESSION_SENT === 'object' && ANS_SESSION_SENT && ANS_SESSION_SENT[rec.id]) return false;
    var ef = (typeof ansEff === 'function') ? ansEff(rec) : null;
    var a = ef && ef.a;
    if (a && ((typeof ansSubbed === 'function' && ansSubbed(a)) || a.copied || (typeof ansCounted === 'function' && ansCounted(a)) || a.choice || String(a.note || '').trim())) return false;
    if (typeof ansPagePriorRec === 'function' && ansPagePriorRec(rec)) return false;
    var ds = ansDirectDraftState(rec);
    if (ds.hasConflict || ds.uncertain || ds.hasHiddenDraft) return false;
    return true;
  }

  function ansPaintDirectPass(rec) {
    if (!rec || !Array.isArray(rec.opts) || !rec.opts.length) return;
    for (var i = 0; i < rec.opts.length; i++) {
      var passOpt = rec.opts[i];
      if (!passOpt || !passOpt.el) continue;
      var b = passOpt.el.querySelector ? passOpt.el.querySelector('b') : null;
      var target = b || passOpt.el;
      if (passOpt.origLabel === undefined) {
        passOpt.origLabel = ansDirectOptOrigLabel(rec, passOpt);
      }
      var kind = ansDirectOptKind(rec, passOpt);
      if (kind) {
        if (passOpt.el.style) passOpt.el.style.minWidth = '160px';
        if (target.style) target.style.whiteSpace = 'nowrap';
      }
      var canDirect = kind ? ansCanDirectPass(rec, passOpt) : false;
      if (canDirect && (kind === 'asked' || kind === 'confirm')) {
        var origLab = passOpt.origLabel || passOpt.title || '通过';
        var existingBadge = target.querySelector ? target.querySelector('[data-direct-pass-badge="1"]') : null;
        if (!existingBadge) {
          target.textContent = origLab;
          var badge = (typeof ansEl === 'function')
            ? ansEl('span', '一点即发')
            : (typeof document !== 'undefined' && document.createElement ? document.createElement('span') : null);
          if (badge) {
            if (badge.textContent !== '一点即发') badge.textContent = '一点即发';
            if (badge.setAttribute) badge.setAttribute('data-direct-pass-badge', '1');
            if (badge.style) {
              badge.style.display = 'inline-block';
              badge.style.marginLeft = '6px';
              badge.style.padding = '0 6px';
              badge.style.borderRadius = '999px';
              badge.style.border = '1px solid var(--signal, #2563eb)';
              badge.style.background = 'var(--signal-soft, rgba(37,99,235,.08))';
              badge.style.color = 'var(--signal, #2563eb)';
              badge.style.fontSize = '11px';
              badge.style.lineHeight = '17px';
              badge.style.fontWeight = '600';
              badge.style.verticalAlign = '1px';
              badge.style.whiteSpace = 'nowrap';
            }
            if (target.appendChild) target.appendChild(badge);
          } else {
            target.textContent = origLab + ' · 一点即发';
          }
        }
        if (passOpt.el.setAttribute) {
          passOpt.el.setAttribute('data-direct-pass', '1');
          passOpt.el.setAttribute('data-direct-pass-kind', kind);
          passOpt.el.setAttribute('data-val', passOpt.title);
          passOpt.el.setAttribute('aria-label', origLab + '，一点即发');
        }
      } else if (canDirect && kind === 'accept') {
        if (target.textContent !== '直接通过') target.textContent = '直接通过';
        if (passOpt.el.setAttribute) {
          passOpt.el.setAttribute('data-direct-pass', '1');
          passOpt.el.setAttribute('data-direct-pass-kind', 'accept');
          passOpt.el.setAttribute('data-val', passOpt.title);
          passOpt.el.setAttribute('aria-label', '直接通过');
        }
      } else {
        var orig = passOpt.origLabel || (kind === 'asked' ? '看过了' : passOpt.title || '通过');
        var oldBadge = target.querySelector ? target.querySelector('[data-direct-pass-badge="1"]') : null;
        if (oldBadge || target.textContent !== orig) target.textContent = orig;
        if (passOpt.el.removeAttribute) {
          passOpt.el.removeAttribute('data-direct-pass');
          passOpt.el.removeAttribute('data-direct-pass-kind');
          passOpt.el.removeAttribute('aria-label');
        }
      }
    }
  }

  function ansDirectPass(rec, el, title) {
    if (!rec || rec.staleDraftLocked) return Promise.resolve(false);
    var choiceVal = (title !== undefined && title !== null && title !== '')
      ? String(title)
      : ((el && el.getAttribute && el.getAttribute('data-val')) || '通过');
    var draftOnlySaving = !!(rec.saving && rec.savingIntent === 'draft');
    if (rec.directPassing || (rec.saving && !draftOnlySaving)) return rec.saving || Promise.resolve(false);
    if (el && el.getAttribute && el.getAttribute('data-direct-pass') !== '1') return ansPick(rec, choiceVal);
    var matchedOpt = null;
    if (Array.isArray(rec.opts)) {
      for (var i = 0; i < rec.opts.length; i++) {
        if (rec.opts[i] && (rec.opts[i].el === el || rec.opts[i].title === choiceVal)) { matchedOpt = rec.opts[i]; break; }
      }
    }
    if (!ansCanDirectPass(rec, matchedOpt)) return ansPick(rec, choiceVal);
    clearTimeout(rec.tm);
    rec.tm = null;
    rec.dirtyAt = 0;
    rec.directPassing = true;
    rec.localEdit = true;
    rec.localRev = (rec.localRev || 0) + 1;
    var directRev = rec.localRev;
    rec.lastSaveFailed = false;
    rec.autoOther = false;
    rec.pick = choiceVal;
    rec.queued = false;
    rec.queuedSig = null;
    ansPaintOpts(rec);
    if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
    var p = ansSave(rec, true, 'send');
    return Promise.resolve(p).then(function (res) {
      rec.directPassing = false;
      if ((rec.localRev || 0) !== directRev) {
        ansPaintOpts(rec);
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        ansPaintUnsentHint();
        return res;
      }
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      ansPaintUnsentHint();
      return res;
    }, function () {
      rec.directPassing = false;
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      ansPaintUnsentHint();
      return false;
    });
  }

  function ansUnsentDraftCards() {
    return (ANS_CARDS || []).filter(function (rec) {
      if (!rec || !rec.cd) return false;
      if (typeof document !== 'undefined' && document.contains && !document.contains(rec.cd)) return false;
      if (typeof ansIsExactSent === 'function' && ansIsExactSent(rec)) return false;
      var dk = (typeof ansCardDraftKind === 'function') ? ansCardDraftKind(rec) : '';
      if (dk === 'draft' || dk === 'queued') return true;
      if ((rec.lastSaveFailed || rec.conflict) && typeof ansHasContent === 'function' && ansHasContent(rec)) return true;
      return false;
    });
  }

  function ansJumpToUnsent(rec) {
    if (!rec || !rec.cd) return;
    try {
      var p = rec.cd.parentNode;
      while (p && p !== document) {
        if (p.tagName === 'DETAILS' && !p.open) p.open = true;
        p = p.parentNode;
      }
    } catch (e) {}
    try {
      scrollPin(rec.cd, 'center');
    } catch (e) {}
    try {
      if (rec.cd.setAttribute) {
        rec.cd.setAttribute('data-ans-unsent-focus', '1');
        setTimeout(function () { try { rec.cd.removeAttribute('data-ans-unsent-focus'); } catch (e) {} }, 1800);
      }
    } catch (e) {}
    try {
      if (rec.note && !rec.staleDraftLocked && (!rec.note.style || rec.note.style.display !== 'none') && typeof rec.note.focus === 'function') {
        rec.note.focus({ preventScroll: true });
      }
    } catch (e) {}
  }

  function ansPaintUnsentHint() {
    if (typeof document === 'undefined' || !document.body) return;
    var list = ansUnsentDraftCards();
    if (!list.length) {
      if (ANS_UNSENT_HINT) {
        ANS_UNSENT_HINT.hidden = true;
        if (ANS_UNSENT_HINT.setAttribute) ANS_UNSENT_HINT.setAttribute('data-unsent-count', '0');
      }
      return;
    }
    if (!ANS_UNSENT_HINT) {
      ANS_UNSENT_HINT = ansEl('button');
      ANS_UNSENT_HINT.type = 'button';
      ANS_UNSENT_HINT.id = 'ans-unsent-hint';
      ANS_UNSENT_HINT.setAttribute('id', 'ans-unsent-hint');
      ANS_UNSENT_HINT.setAttribute('data-ans-unsent-hint', '1');
      if (ANS_UNSENT_HINT.style) {
        ANS_UNSENT_HINT.style.position = 'fixed';
        ANS_UNSENT_HINT.style.top = '10px';
        ANS_UNSENT_HINT.style.left = '12px';
        ANS_UNSENT_HINT.style.zIndex = '95';
        ANS_UNSENT_HINT.style.padding = '5px 12px';
        ANS_UNSENT_HINT.style.borderRadius = '999px';
        ANS_UNSENT_HINT.style.border = '1.5px solid var(--warn, #b45309)';
        ANS_UNSENT_HINT.style.background = 'var(--warn-soft, #fffbeb)';
        ANS_UNSENT_HINT.style.color = 'var(--warn, #b45309)';
        ANS_UNSENT_HINT.style.font = 'inherit';
        ANS_UNSENT_HINT.style.fontSize = '12.5px';
        ANS_UNSENT_HINT.style.fontWeight = '600';
        ANS_UNSENT_HINT.style.lineHeight = '1.35';
        ANS_UNSENT_HINT.style.cursor = 'pointer';
        ANS_UNSENT_HINT.style.boxShadow = '0 2px 8px rgba(0,0,0,.12)';
        ANS_UNSENT_HINT.style.maxWidth = 'min(45vw, 190px)';
        ANS_UNSENT_HINT.style.whiteSpace = 'nowrap';
        ANS_UNSENT_HINT.style.overflow = 'hidden';
        ANS_UNSENT_HINT.style.textOverflow = 'ellipsis';
      }
      ANS_UNSENT_HINT.addEventListener('mousedown', function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); });
      ANS_UNSENT_HINT.addEventListener('click', function () {
        var cur = ansUnsentDraftCards();
        if (!cur.length) { ansPaintUnsentHint(); return; }
        var target = cur[ANS_UNSENT_JUMP_IDX % cur.length];
        ANS_UNSENT_JUMP_IDX = (ANS_UNSENT_JUMP_IDX + 1) % cur.length;
        ansJumpToUnsent(target);
      });
      document.body.appendChild(ANS_UNSENT_HINT);
    }
    var first = list[0];
    ANS_UNSENT_HINT.hidden = false;
    ANS_UNSENT_HINT.textContent = '未发 ' + list.length + ' 条 · 回原题';
    ANS_UNSENT_HINT.title = '回到未发原题：' + (first.q || first.id);
    if (ANS_UNSENT_HINT.setAttribute) {
      ANS_UNSENT_HINT.setAttribute('data-unsent-count', String(list.length));
      ANS_UNSENT_HINT.setAttribute('data-unsent-target', String(first.id || ''));
    }
  }
  function ansParseWorkSource(raw, fallbackPage) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var hashIdx = s.lastIndexOf('#');
    if (hashIdx < 0) return null;
    var boardPart = s.slice(0, hashIdx).trim();
    var idPart = s.slice(hashIdx + 1).trim();
    if (!idPart) return null;
    var board = boardPart ? ansNormPageName(boardPart) : ansNormPageName(fallbackPage);
    if (!board) return null;
    return { board: board, id: idPart };
  }
  function ansResolveOriginCardId(rec) {
    if (!rec || !rec.cd) return null;
    var cardPage = ansNormPageName(rec.page || ANS_PAGE);
    if (!cardPage) return null;
    var rawWs = rec.cd.getAttribute ? (rec.cd.getAttribute('data-work-source') || '') : '';
    if (rawWs && rawWs.trim()) {
      var parsed = ansParseWorkSource(rawWs, cardPage);
      if (!parsed || parsed.board !== cardPage || parsed.id === rec.id) return null;
      return parsed.id;
    }
    var rawRep = rec.cd.getAttribute ? (rec.cd.getAttribute('data-replaces') || '').trim() : '';
    if (rawRep && rawRep !== rec.id) return rawRep;
    var isChild = !!(rec.page && ansNormPageName(rec.page) !== ansNormPageName(ANS_PAGE));
    var replMap = isChild ? (ANS_REPL_P[rec.page] || {}) : ANS_REPL_OWN;
    var srvRep = replMap && typeof replMap[rec.id] === 'string' ? replMap[rec.id].trim() : '';
    if (srvRep && srvRep !== rec.id) return srvRep;
    if (!isChild && typeof document !== 'undefined' && document.querySelectorAll && rec.cd.querySelectorAll) {
      var rowIds = [];
      Array.prototype.forEach.call(rec.cd.querySelectorAll('a[href^="#row-"]'), function (a) {
        var href = a.getAttribute('href') || '';
        var rid = href.slice(5).trim();
        if (rid && rowIds.indexOf(rid) < 0) rowIds.push(rid);
      });
      var accRows = (rec.cd.getAttribute('data-accept-rows') || '').trim();
      if (accRows) {
        accRows.split(/\s+/).forEach(function (rid) {
          if (rid && rowIds.indexOf(rid) < 0) rowIds.push(rid);
        });
      }
      if (rowIds.length === 1) {
        var found = [];
        rowIds.forEach(function (rid) {
          Array.prototype.forEach.call(document.querySelectorAll('.crow'), function (rowEl) {
            if (!rowEl || !rowEl.getAttribute) return;
            if (rowEl.getAttribute('data-ack') !== rid) return;
            if (rowEl.getAttribute('data-proj-page') || rowEl.getAttribute('data-proj-from')) return;
            var rws = ansParseWorkSource(rowEl.getAttribute('data-work-source') || '', cardPage);
            if (!rws) return;
            var key = rws.board + '#' + rws.id;
            if (found.indexOf(key) < 0) found.push(key);
          });
        });
        if (found.length === 1) {
          var only = ansParseWorkSource(found[0], cardPage);
          if (only && only.board === cardPage && only.id !== rec.id) return only.id;
        }
      }
    }
    return null;
  }
  function ansIsOfficialReplyRec(a) {
    if (!a || typeof a !== 'object') return false;
    if (a.source === 'test') return false;
    if (!ansSubbed(a)) return false;
    var c = String(a.choice || '').trim();
    var n = String(a.note || '').trim();
    var exc = Array.isArray(a.except) ? a.except.filter(function (x) { return String(x || '').trim(); }) : [];
    return !!(c || n || exc.length);
  }
  function ansFormatReplyText(a, lab) {
    var c = String((a && a.choice) || '').trim();
    var n = String((a && a.note) || '').trim();
    var exc = Array.isArray(a && a.except) ? a.except.map(function (x) { return String(x || '').trim(); }).filter(Boolean) : [];
    var choiceLab = c ? ((lab && lab[c]) || c) : '';
    var parts = [];
    if (choiceLab) parts.push('选了「' + choiceLab + '」');
    if (exc.length) parts.push('例外：' + exc.join('、'));
    if (n) parts.push(n);
    var full = parts.join('\n');
    var flat = ansFlat(parts.join(' · '));
    var maxSum = 48;
    var truncated = flat.length > maxSum || full.indexOf('\n') >= 0;
    var summary = flat.length > maxSum ? (flat.slice(0, maxSum) + '…') : flat;
    return { full: full, summary: summary, truncated: truncated };
  }
  function ansHandoffMeta(a, fromPrior) {
    if (fromPrior) {
      var st = String((a && a.handoff) || 'unknown');
      var at = (a && a.handoff_at) ? ansWhen(a.handoff_at) : '';
      if (st === 'replied') return { state: 'replied', label: '已有回复' + (at ? ' ' + at : ''), tone: 'ok' };
      if (st === 'settled') return { state: 'settled', label: '已接手' + (at ? ' ' + at : ''), tone: 'ok' };
      if (st === 'copied') return { state: 'copied', label: '已接手' + (at ? ' ' + at : ''), tone: 'ok' };
      return { state: 'unknown', label: '未见接手证据', tone: 'unknown' };
    }
    var stage = ansSentStage(a);
    if (stage === 'replied') return { state: 'replied', label: '已有回复', tone: 'ok' };
    if (stage === 'copied') return { state: 'copied', label: '已接手' + (a && a.copied ? ' ' + ansWhen(a.copied, true) : ''), tone: 'ok' };
    if (stage === 'sent') return { state: 'unclaimed', label: '未接手', tone: 'wait' };
    return { state: 'unknown', label: '未见接手证据', tone: 'unknown' };
  }
  function ansResolvePriorReply(rec) {
    if (!rec) return null;
    var isChild = !!(rec.page && ansNormPageName(rec.page) !== ansNormPageName(ANS_PAGE));
    var pageAns = isChild ? (ANS_P[rec.page] || {}) : ANS_OWN;
    var pagePrior = isChild ? (ANS_PRIOR_P[rec.page] || {}) : ANS_PRIOR_OWN;
    var sameA = pageAns && pageAns[rec.id];
    if (ansIsOfficialReplyRec(sameA)) {
      var srvDraft = (typeof ansEffectiveSrvDraft === 'function') ? ansEffectiveSrvDraft(rec, sameA) : ((typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null);
      var srvDraftHasBody = !!(srvDraft && typeof srvDraft === 'object' && (String(srvDraft.choice || '').trim() || String(srvDraft.note || '').trim() || (Array.isArray(srvDraft.except) && srvDraft.except.length)));
      var exactInInput = !srvDraftHasBody && !rec.queued && ansIsExactSent(rec);
      if (!exactInInput) {
        var fmtSame = ansFormatReplyText(sameA, rec.lab);
        return {
          kind: 'same',
          sourceId: rec.id,
          tag: '上次正式回复',
          when: ansWhen(sameA.sub || sameA.ts),
          handoff: ansHandoffMeta(sameA, false),
          full: fmtSame.full,
          summary: fmtSame.summary,
          truncated: fmtSame.truncated
        };
      }
    }
    var originId = ansResolveOriginCardId(rec);
    if (originId) {
      var origA = pageAns && pageAns[originId];
      if (ansIsOfficialReplyRec(origA)) {
        var fmtOrigA = ansFormatReplyText(origA, null);
        return {
          kind: 'origin',
          sourceId: originId,
          tag: '上次正式回复（原卡）',
          when: ansWhen(origA.sub || origA.ts),
          handoff: ansHandoffMeta(origA, false),
          full: fmtOrigA.full,
          summary: fmtOrigA.summary,
          truncated: fmtOrigA.truncated
        };
      }
      var origP = pagePrior && pagePrior[originId];
      if (ansIsOfficialReplyRec(origP)) {
        var fmtOrigP = ansFormatReplyText(origP, null);
        return {
          kind: 'origin',
          sourceId: originId,
          tag: '上次正式回复（原卡）',
          when: ansWhen(origP.sub || origP.ts),
          handoff: ansHandoffMeta(origP, true),
          full: fmtOrigP.full,
          summary: fmtOrigP.summary,
          truncated: fmtOrigP.truncated
        };
      }
    }
    return null;
  }
  function ansPaintPriorReply(rec) {
    if (!rec || !rec.box) return;
    var info = ansResolvePriorReply(rec);
    if (!info) {
      if (rec.priorBar) {
        rec.priorBar.hidden = true;
        rec.priorSig = '';
      }
      return;
    }
    if (!rec.priorBar) {
      var bar = ansEl('div');
      bar.classList.add('ans-prior-reply');
      bar.setAttribute('data-prior-reply', '1');
      var row = ansEl('div');
      row.classList.add('ans-prior-row');
      var tagEl = ansEl('span'); tagEl.classList.add('ans-prior-tag');
      var timeEl = ansEl('span'); timeEl.classList.add('ans-prior-time');
      var hoEl = ansEl('span'); hoEl.classList.add('ans-prior-handoff');
      var sumEl = ansEl('span'); sumEl.classList.add('ans-prior-sum');
      var togBtn = ansEl('button', '看完整'); togBtn.type = 'button'; togBtn.classList.add('ans-prior-toggle');
      togBtn.setAttribute('aria-expanded', 'false');
      var fullEl = ansEl('div'); fullEl.classList.add('ans-prior-full'); fullEl.hidden = true;
      togBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var nextOpen = !!fullEl.hidden;
        fullEl.hidden = !nextOpen;
        togBtn.textContent = nextOpen ? '收起' : '看完整';
        togBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
        rec.priorExpanded = nextOpen;
        rec.priorExpandedSig = rec.priorSig || '';
      });
      row.appendChild(tagEl);
      row.appendChild(timeEl);
      row.appendChild(hoEl);
      row.appendChild(sumEl);
      row.appendChild(togBtn);
      bar.appendChild(row);
      bar.appendChild(fullEl);
      rec.box.appendChild(bar);
      rec.priorBar = bar;
      rec.priorEls = { tag: tagEl, time: timeEl, handoff: hoEl, sum: sumEl, toggle: togBtn, full: fullEl };
    }
    var sig = JSON.stringify([info.kind, info.sourceId, info.when, info.handoff.state, info.handoff.label, info.full]);
    if (sig !== rec.priorSig) {
      rec.priorSig = sig;
      var els = rec.priorEls;
      rec.priorBar.setAttribute('data-prior-kind', info.kind);
      rec.priorBar.setAttribute('data-prior-source', info.sourceId);
      rec.priorBar.setAttribute('data-prior-handoff', info.handoff.state);
      els.tag.textContent = info.tag;
      els.time.textContent = info.when || '';
      els.handoff.textContent = info.handoff.label;
      els.handoff.classList.remove('ans-prior-handoff-ok', 'ans-prior-handoff-wait', 'ans-prior-handoff-unknown');
      if (info.handoff.tone === 'ok') els.handoff.classList.add('ans-prior-handoff-ok');
      else if (info.handoff.tone === 'wait') els.handoff.classList.add('ans-prior-handoff-wait');
      else els.handoff.classList.add('ans-prior-handoff-unknown');
      els.sum.textContent = info.summary;
      els.sum.title = info.full;
      els.full.textContent = info.full;
      var keepOpen = !!(rec.priorExpanded && rec.priorExpandedSig === sig);
      els.full.hidden = !keepOpen;
      els.toggle.textContent = keepOpen ? '收起' : '看完整';
      els.toggle.setAttribute('aria-expanded', keepOpen ? 'true' : 'false');
    }
    rec.priorBar.hidden = false;
  }
  function ansPaintButtons(rec) {
    if (!rec) return;
    if (rec.sendBtn) rec.sendBtn.textContent = '保存并发送';
    if (rec.discardBtn) {
      var srvDraft = (typeof ansEffectiveSrvDraft === 'function') ? ansEffectiveSrvDraft(rec) : ((typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null);
      var srvDraftHasBody = !!(srvDraft && typeof srvDraft === 'object' && (String(srvDraft.choice || '') || String(srvDraft.note || '').trim() || (Array.isArray(srvDraft.except) && srvDraft.except.length)));
      var exactSentNow = (typeof ansIsExactSent === 'function') ? ansIsExactSent(rec) : false;
      var hasUnsentDraft = !!(srvDraftHasBody || (rec.draftTsRaw && ansHasContent(rec) && !exactSentNow) || rec.queued || (rec.localEdit && ansHasContent(rec) && !exactSentNow));
      rec.discardBtn.hidden = !hasUnsentDraft;
    }
    if (typeof ansPaintPriorReply === 'function') ansPaintPriorReply(rec);
    if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec);
    if (typeof ansPaintUnsentHint === 'function') ansPaintUnsentHint();
  }
  // 按伺服端那份把一张卡画成已答 / 未答。keepInput = 别动框里的字(他正在打字 / 撤回后留着的草稿)
  function ansPaintCard(rec, keepInput) {
    // 否过什么、为什么：回包时只保护有焦点的文字，切卡后旧回包会覆盖还没发出的新文字或选项。
    var pick = rec.pick, localEdit = rec.localEdit;
    keepInput = keepInput || localEdit;
    var ef = ansEff(rec), a = ef && ef.a;
    var srvDraft = (typeof ansEffectiveSrvDraft === 'function') ? ansEffectiveSrvDraft(rec, a) : ((typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null);
    var priorRec = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
    if (a && typeof a === 'object') {
      var choice = String(a.choice || ''), note = String(a.note || '');
      var cnt = !!(ansCounted(a) || a.copied);
      if (cnt && !srvDraft && !rec.queued) rec.cd.classList.add('ans-done'); else rec.cd.classList.remove('ans-done');
      rec.cd.classList.remove('ans-viaprop'); if (rec.undo) rec.undo.hidden = false; rec.cntd = cnt;
      if (!keepInput && !rec.conflict) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, a);
        if (srvDraft && typeof srvDraft === 'object') {
          var dc = String(srvDraft.choice || ''), dn = String(srvDraft.note || '');
          rec.pick = dc || (rec.opts.length ? '' : undefined);
          if (dc) rec.autoOther = false;
          rec.note.value = dn;
          rec.lastNoteVal = dn;
          if (rec.small) smallPaint(rec, srvDraft, false);
          rec.draftTsRaw = String(srvDraft.ts || '');
          var dSig = ansCurSig(rec);
          rec.queued = !!srvDraft.queued;
          rec.queuedSig = rec.queued ? dSig : null;
        } else {
          rec.pick = choice || (rec.opts.length ? '' : undefined);
          if (cnt || choice) rec.autoOther = false;
          rec.note.value = note;
          rec.lastNoteVal = note;
          if (rec.small) smallPaint(rec, a, false);
          rec.draftTsRaw = '';
          rec.queued = false;
          rec.queuedSig = null;
        }
      } else if (!rec.baseLoaded) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, a);
      }
      rec.sent = ansSig(choice, note) + (rec.small ? smallPaint(rec, a, true) : ''); rec.skip = null; rec.subSig = (!ef.via && ansSubbed(a)) ? rec.sent : null;
      if (rec.lateFollowup && rec.lateFollowup.receipt && rec.lateFollowup.sig) {
        rec.sent = rec.lateFollowup.sig;
        rec.subSig = rec.lateFollowup.sig;
      }
      var said = choice ? ((rec.lab && rec.lab[choice]) || choice) + (note ? '(另有补充)' : '') : (note.length > 20 ? note.slice(0, 20) + '…' : note);
      var fullSent = [choice ? ((rec.lab && rec.lab[choice]) || choice) : '', note].filter(Boolean).join('\n');
      var hasNewDraft = !!(srvDraft || (rec.localEdit && ansHasContent(rec) && !ansIsExactSent(rec)) || rec.queued);
      var stage = cnt ? ((typeof ansSentStage === 'function') ? ansSentStage(a) : (a && a.copied ? 'copied' : 'sent')) : 'none';
      var whenShort = ansWhen(a.sub || a.ts, true);
      rec.mark.classList.remove('ans-mark-draft', 'ans-mark-sent', 'ans-mark-copied', 'ans-mark-fail');
      if (rec.lateFollowup && rec.lateFollowup.receipt) {
        var lfWhenA = ansWhen(rec.lateFollowup.ts, true);
        rec.mark.textContent = lfWhenA || '已送达';
        rec.mark.classList.add('ans-mark-sent');
      } else if (ef.via) {
        rec.mark.textContent = cnt ? ('已在' + ef.via + '发送 ' + whenShort) : ('在' + ef.via + '草稿未发');
        rec.mark.classList.add(cnt ? 'ans-mark-sent' : 'ans-mark-draft');
      } else if (stage === 'replied') {
        rec.mark.textContent = '已发 ' + whenShort + ' · 已有回复';
        rec.mark.classList.add('ans-mark-copied');
      } else if (stage === 'copied') {
        rec.mark.textContent = '已发 ' + whenShort + ' · 已接手';
        rec.mark.classList.add('ans-mark-copied');
      } else if (cnt) {
        rec.mark.textContent = '已发送 ' + whenShort + '（未接手）';
        rec.mark.classList.add('ans-mark-sent');
      } else {
        rec.mark.textContent = '草稿未发 ' + whenShort;
        rec.mark.classList.add('ans-mark-draft');
      }
      rec.mark.title = (fullSent ? (rec.mark.textContent + '：' + fullSent) : (rec.mark.textContent + (said ? '：' + said : '')));
      rec.head.setAttribute('data-sent-full', fullSent);
      var tail = [];
      if (a.copied && stage !== 'copied') tail.push('已接手 ' + ansWhen(a.copied, true));
      if (hasNewDraft) tail.push(ansIsQueuedReady(rec) ? '旧待发（未发送）' : '有未发新稿');
      rec.copied.textContent = tail.join(' · ');
      rec.copied.hidden = !tail.length;
      rec.head.hidden = false;
    } else if (srvDraft && typeof srvDraft === 'object') {
      rec.cd.classList.remove('ans-done'); rec.cd.classList.remove('ans-viaprop'); if (rec.undo) rec.undo.hidden = true; rec.cntd = false;
      var dc2 = String(srvDraft.choice || ''), dn2 = String(srvDraft.note || '');
      if (!keepInput && !rec.conflict) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, null);
        rec.pick = dc2 || (rec.opts.length ? '' : undefined);
        if (dc2) rec.autoOther = false;
        rec.note.value = dn2;
        rec.lastNoteVal = dn2;
        if (rec.small) smallPaint(rec, srvDraft, false);
        rec.draftTsRaw = String(srvDraft.ts || '');
        var dSig2 = ansCurSig(rec);
        rec.queued = !!srvDraft.queued;
        rec.queuedSig = rec.queued ? dSig2 : null;
      } else if (!rec.baseLoaded) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, null);
      }
      rec.sent = null; rec.subSig = null;
      // 草稿正文已在原框，不重复写到标题/状态条；仅在发送区固定状态位提示未发草稿
      rec.mark.textContent = ''; rec.mark.title = ''; rec.head.removeAttribute('data-sent-full');
      rec.copied.textContent = ''; rec.copied.hidden = true;
      rec.head.hidden = true;
      if (rec.hint && !rec.hint.textContent && !rec.submitError && !rec.conflict) {
        ansHint(rec, ansIsQueuedReady(rec) ? '旧待发（未发送）· 点右下角发' : ('草稿未发 ' + ansWhen(srvDraft.ts, true) + ' · 点左钮发送'));
      }
    } else if (ANS_PROP[rec.id]) {
      var pn = ansPropPend(rec.id);
      if (pn) rec.cd.classList.remove('ans-done'); else rec.cd.classList.add('ans-done');
      rec.cd.classList.add('ans-viaprop'); rec.cntd = !pn;
      rec.pick = undefined; rec.sent = null;
      var prop = ANS_PROP[rec.id];
      var summary = !rec.cd.querySelector('[data-proposal-answer]') && rec.planReplyText;
      rec.mark.textContent = '你 ' + ansWhen(prop.ts) + (summary ? ' · ' + summary : ' 已在方案页答了')
        + (pn ? '(' + pn + ' 题还没发给 AI —— 点右下角「交给这条线」)' : ',等这条线处理');
      rec.copied.textContent = ''; rec.copied.hidden = true;
      if (rec.undo) rec.undo.hidden = true;
      rec.head.hidden = false;
    } else if (rec.lateFollowup && rec.lateFollowup.receipt) {
      var lfRec = rec.lateFollowup, lfObj = lfRec.receipt;
      var lfHasNew = !!(srvDraft || (rec.localEdit && ansHasContent(rec) && ansCurSig(rec) !== lfRec.sig) || rec.queued);
      if (!lfHasNew && !rec.submitError) rec.cd.classList.add('ans-done'); else rec.cd.classList.remove('ans-done');
      rec.cd.classList.remove('ans-viaprop');
      if (rec.undo) rec.undo.hidden = true;
      rec.cntd = !lfHasNew && !rec.submitError;
      rec.sent = lfRec.sig;
      rec.subSig = lfRec.sig;
      rec.skip = null;
      var lfWhen = ansWhen(lfRec.ts, true);
      rec.mark.classList.remove('ans-mark-draft', 'ans-mark-sent', 'ans-mark-copied', 'ans-mark-fail');
      rec.mark.classList.add('ans-mark-sent');
      rec.mark.textContent = lfWhen || '已送达';
      rec.mark.title = rec.mark.textContent;
      rec.copied.textContent = lfHasNew ? '有未发新稿' : '';
      rec.copied.hidden = !lfHasNew;
      rec.head.hidden = false;
    } else if (priorRec) {
      var pChoice = String(priorRec.choice || ''), pNote = String(priorRec.note || '');
      if (!keepInput && !rec.conflict) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, priorRec);
        rec.pick = pChoice || (rec.opts.length ? '' : undefined);
        if (pChoice) rec.autoOther = false;
        rec.note.value = pNote;
        rec.lastNoteVal = pNote;
        if (rec.small) smallPaint(rec, priorRec, false);
        rec.draftTsRaw = '';
        rec.queued = false;
        rec.queuedSig = null;
      } else if (!rec.baseLoaded) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, priorRec);
      }
      var pSig = ansSig(pChoice, pNote) + (rec.small ? smallPaint(rec, priorRec, true) : '');
      rec.sent = pSig; rec.subSig = pSig; rec.skip = null;
      var pHasNew = !!(rec.localEdit && ansHasContent(rec) && !ansIsExactSent(rec)) || !!rec.queued;
      if (!pHasNew && !rec.submitError) rec.cd.classList.add('ans-done'); else rec.cd.classList.remove('ans-done');
      rec.cd.classList.remove('ans-viaprop');
      if (rec.undo) rec.undo.hidden = true;
      rec.cntd = !pHasNew && !rec.submitError;
      var pWhen = ansWhen(priorRec.sub || priorRec.ts, true);
      var pStage = (typeof ansSentStage === 'function') ? ansSentStage(priorRec) : (priorRec.copied ? 'copied' : 'sent');
      rec.mark.classList.remove('ans-mark-draft', 'ans-mark-sent', 'ans-mark-copied', 'ans-mark-fail');
      if (pStage === 'replied') {
        rec.mark.textContent = '已发 ' + pWhen + ' · 已有回复';
        rec.mark.classList.add('ans-mark-copied');
      } else if (pStage === 'copied' || priorRec.copied) {
        rec.mark.textContent = '已发 ' + pWhen + ' · 已接手';
        rec.mark.classList.add('ans-mark-copied');
      } else {
        rec.mark.textContent = '已发送 ' + pWhen + '（未接手）';
        rec.mark.classList.add('ans-mark-sent');
      }
      rec.mark.title = rec.mark.textContent;
      rec.copied.textContent = pHasNew ? '有未发新稿' : '';
      rec.copied.hidden = !pHasNew;
      rec.head.hidden = false;
    } else {
      rec.cd.classList.remove('ans-done'); rec.cd.classList.remove('ans-viaprop'); if (rec.undo) rec.undo.hidden = false;
      if (!keepInput && !rec.conflict) {
        rec.pick = undefined;
        rec.autoOther = false;
        rec.note.value = '';
        rec.lastNoteVal = '';
        rec.draftTsRaw = '';
        rec.queued = false;
        rec.queuedSig = null;
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, null);
      } else if (!rec.baseLoaded) {
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, null);
      }
      if (rec.small) smallPaint(rec, null, keepInput);
      rec.sent = null; rec.subSig = null;
      if (!localEdit) rec.skip = ansSig('', rec.note.value.trim());
      rec.mark.textContent = ''; rec.copied.textContent = ''; rec.copied.hidden = true; rec.head.hidden = true;
    }
    if (localEdit) rec.pick = pick;
    if (rec.retryInput && !keepInput) {
      rec.pick = rec.retryInput.pick; rec.note.value = rec.retryInput.note;
    }
    if (rec.submitError) {
      rec.cd.classList.remove('ans-done'); rec.cntd = false;
      rec.mark.classList.remove('ans-mark-draft', 'ans-mark-sent', 'ans-mark-copied', 'ans-mark-fail');
      rec.mark.classList.add('ans-mark-fail');
      rec.mark.textContent = '发送失败'; rec.head.hidden = false;
    }
    if (rec.conflict) {
      ansHint(rec, typeof ansConflictMsg === 'function' ? ansConflictMsg(rec, rec.conflict.srv) : '', true);
    }
    ansPaintOpts(rec);
    ansPaintButtons(rec);
    if (typeof ansPaintConflictRecovery === 'function') ansPaintConflictRecovery(rec);
  }
  // ⭐ 1109 负责人(经 AI Harness):「我不是已经回复了,你已经在处理了,为什么状态板上这个事情……还挂着,这是状态板的bug吗?」
  //   首屏早就不数交过的卡(yoursLive),区头「要你的 N 件」还在数 ⇒ 他读到的是还要他做。区头改成同一口径,并写明已交。
  //   只改显示:卡要等这条线 `board.py answer` 才真的收。
  // ⭐ 1110(方案页 fable-audit-plan-1110「照做」表第 10 条,负责人选「照做」:板上的数 = 列表长度):这个数只在这一处现算 ——
  //   数区里此刻真有的卡(占位卡不算),扣掉已交的。原来三处各改各的(过期提醒卡 / 等你的行那张机器卡现画时各 +1,这里再按
  //   「上次扣了几」加减),谁少加少减一次,区头就和下面的卡对不上:暂停的线撤掉过期提醒卡时就没减回去。
  //   ⛔ 别处不许再改这个数;新加会增减「要你的」里的卡的代码,改完调一次 ansZoneHead()。文件里那个数仍由 board.py touch 按真卡数写,数的是同一批卡。
  function yoursHeadCount() {
    var real = 0, done = 0, copied = 0, draft = 0, queued = 0;
    var recByCard = new Map();
    (ANS_CARDS || []).forEach(function (rec) { if (rec && rec.cd) recByCard.set(rec.cd, rec); });
    document.querySelectorAll('.card').forEach(function (cd) {
      if (!inYours(cd) || isYoursPlaceholder(cd) || (typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))) return;
      real++;
      var rec = recByCard.get(cd);
      if (cd.classList.contains('ans-done')) {
        done++;
        var a = rec && typeof ANS === 'object' && ANS ? ANS[rec.id] : null;
        if (a && a.copied) copied++;
      } else if (rec) {
        var dk = (typeof ansCardDraftKind === 'function') ? ansCardDraftKind(rec) : '';
        if (dk === 'queued') queued++;
        else if (dk === 'draft') draft++;
      }
    });
    return { real: real, done: done, copied: copied, draft: draft, queued: queued };
  }
  function paintStaleHead(live) {
    var firstZone = document.querySelector('.zone');
    if (!firstZone) return;
    var claim = new RegExp(HEAD_CLAIM_RULES.claim);
    var negative = new RegExp(HEAD_CLAIM_RULES.negative);
    var other = new RegExp(HEAD_CLAIM_RULES.other);
    [document.querySelector('.northstar, .north'), document.querySelector('p.say')].forEach(function (head) {
      if (!head || !(head.compareDocumentPosition(firstZone) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
      head.querySelectorAll('.stale-you').forEach(function (span) { span.toggleAttribute('data-stale-visible', live); });
      if (live) return;
      var walk = document.createTreeWalker(head, NodeFilter.SHOW_TEXT), nodes = [], node;
      while ((node = walk.nextNode())) {
        if (!node.parentElement.closest('.stale-you')) nodes.push(node);
      }
      nodes.forEach(function (text) {
        var fragment = document.createDocumentFragment(), changed = false;
        (text.nodeValue.match(/[^。;；!！?？]*[。;；!！?？]?/g) || []).filter(Boolean).forEach(function (sentence, i, sentences) {
          var prefix = sentences.slice(0, i).join('').slice(-30);
          var claims = sentence.matchAll(new RegExp(claim.source, 'g'));
          var stale = Array.from(claims).some(function (match) {
            var lead = (prefix + sentence.slice(0, match.index)).slice(-30);
            return !negative.test(lead.slice(-8)) && !other.test(lead);
          });
          if (stale) {
            var span = document.createElement('span');
            span.classList.add('stale-you');
            span.textContent = sentence;
            fragment.appendChild(span);
            changed = true;
          } else fragment.appendChild(document.createTextNode(sentence));
        });
        if (changed) text.replaceWith(fragment);
      });
    });
  }
  function ansZoneHead() {
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy) return;
    var c = yoursHeadCount();
    if (typeof paintStaleHead === 'function') paintStaleHead(c.real > c.done);
    // 空态与区头共用画完后的卡数。静态模板看不到页面补画的卡和子板投影。
    if (zy.parentNode) {
      var blocks = Array.from(zy.parentNode.querySelectorAll('div.empty')).filter(function (el) {
        return inYours(el) && /^\s*(?:✅\s*)?此刻没有(?:需要[他你]的|要你的)/.test(el.textContent || '');
      });
      // ⭐ 1208 冷读:上下文都在说「你」,这一块写「此刻没有需要他的」⇒ 显示成「你」;模板里写给 AI 的那句
      //   「⚠ 这一区每轮从零重建 —— 拍完 / 做完当轮拿掉…」(那个「你」是写板的 AI)不给他看。板文件不动,board.py 新板模板同步改成「你」。
      //   否过什么、为什么:⛔ 只改模板 —— 全机 4 块真板文件里已写着「他」,不重写板就一直是「他」;⛔ 整个 span 都藏 —— 有的板在那里写了真话(MTP-B段「正在自动出图」)。
      blocks.forEach(function (el) {
        Array.prototype.forEach.call(el.querySelectorAll('b'), function (b) {
          if (b.firstChild && b.firstChild.nodeType === 3) b.firstChild.nodeValue = b.firstChild.nodeValue.replace('此刻没有需要他的', '此刻没有需要你的');
        });
        Array.prototype.forEach.call(el.querySelectorAll('span'), function (sp) { if (/每轮从零重建/.test(sp.textContent || '')) sp.hidden = true; });
      });
      var cards = Array.from(zy.parentNode.querySelectorAll('.card')).filter(function (cd) {
        return inYours(cd) && isYoursPlaceholder(cd);
      });
      var empty = blocks[0] || cards[0];
      if (!empty && !c.real) {
        empty = document.createElement('div');
        empty.classList.add('empty');
        var label = document.createElement('b');
        label.textContent = '✅ 此刻没有需要你的';
        empty.appendChild(label);
        zy.parentNode.insertBefore(empty, zy.nextSibling);
        zoneOf.set(empty, '要你的');
        blocks.push(empty);
      }
      blocks.concat(cards).forEach(function (el) {
        el.style.display = !c.real && el === empty ? '' : 'none';
      });
    }
    var zt = zy.querySelector('.hint');
    if (zt) {
      if (/此刻没有/.test(zt.textContent || '') && c.real > 0 && typeof PROJ_IDS === 'object' && Object.keys(PROJ_IDS).length) {
        zt.textContent = '点开每张卡,做完或先搁置都在卡上说一句。';
      }
      zt.hidden = /卡标题|圆片|拍板\s*\+\s*动手|此刻没有/.test(zt.textContent || '');
    }
    try { paintPartialProgress(); } catch (e) {}
    var zn = zy.querySelector('.n');
    if (!zn) return;
    zn.hidden = c.real === c.done && !c.done && !c.draft && !c.queued;
    var raw = (zn.textContent || '').split(' · ')[0], m = /(\d+)/.exec(raw);
    if (!m) return;
    var text = raw.replace(m[1], String(c.real - c.done));
    var parts = [text];
    if (c.draft) parts.push('草稿未发 ' + c.draft + ' 件');
    if (c.queued) parts.push('旧待发 ' + c.queued + ' 件');
    if (c.done) {
      var donePart = c.copied === c.done ? ('已接手 ' + c.done + ' 件')
        : (c.copied ? ('已发 ' + c.done + ' 件（已接手 ' + c.copied + '）') : ('已发 ' + c.done + ' 件（待接手）'));
      if (wakeIsBad(WAKE_HEALTH)) donePart += ' · 叫醒暂时故障，线可能还没接到，已自动报给状态板线';
      parts.push(donePart);
    }
    zn.textContent = parts.join(' · ');
  }
  var WAKE_HEALTH;
  function wakeIsBad(health) {
    // 依据: 11-28 叫醒事故任务，连续失败 2 轮或上次成功距今超过 5 分钟即降级。
    return !!(health && (health.fails >= 2 || (health.ok_ts > 0 && Date.now() / 1000 - health.ok_ts > 420)));
  }
  function loadWakeHealth() {
    return fetch('/__wake_health', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (health) { WAKE_HEALTH = health; ansZoneHead(); });
  }
  function paintRecentPasses() {
    // 依据: 11-28 示例-运维 #c7e3，机器收卡后留痕 2 小时。
    // ⭐ 12-04 负责人截图「要你的 1 件」问「为什么会有这么多乱七八糟的事项?」—— 区里排了 12 行「刚通过:…」,真要他做的那 1 件被淹没。
    //   ⇒ 痕迹全部合成本区最底下一行灰字「刚通过 N 件(最早–最晚)」,点开才逐行列事名;最早那件满 2 小时就重排,最后一件满 2 小时整行消失。
    //   区头「要你的 N 件」只数真卡,不算痕迹(ansZoneHead 本来就只数 .card)。
    //   否过什么、为什么:⛔ 痕迹留在原位一件一行 —— 12-04 他判 bad case:收几张就多几行,每行占一整行高,把真卡挤出首屏。
    var ttl = 2 * 60 * 60 * 1000, now = Date.now(), live = [];
    document.querySelectorAll('[data-passed-at]').forEach(function (el) {
      el.hidden = true;
      var at = Number(el.getAttribute('data-passed-at')), age = now - at;
      if (!Number.isFinite(at) || age < 0 || age >= ttl) return;
      var title = (el.getAttribute('data-passed-title') || '').replace(/\s+/g, ' ').trim();
      live.push({ at: at, name: title || (el.textContent || '').replace(/\s+/g, ' ').trim(), el: el });
    });
    var old = document.querySelector('details.passed-sum');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    if (!live.length) return;
    live.sort(function (a, b) { return a.at - b.at; });
    var hm = function (t) { return ansWhen(new Date(t).toISOString(), true); };
    var lo = hm(live[0].at), hi = hm(live[live.length - 1].at);
    var box = document.createElement('details'), sm = document.createElement('summary');
    box.className = 'passed-sum';
    sm.textContent = '刚通过 ' + live.length + ' 件(' + (lo === hi ? lo : lo + '–' + hi) + ')';
    box.appendChild(sm);
    live.slice().reverse().forEach(function (x) { var p = document.createElement('p'); p.textContent = x.name; box.appendChild(p); });
    // 放在本区最底下:紧跟本区最后一张卡;没卡就跟在区头后面(kit 会把台账、排队区挪到这一区后面,不能按「走到下一个区头」找)
    var anchor = document.getElementById(['zone-', '要你的'].join('')) || live[live.length - 1].el;
    document.querySelectorAll('.card').forEach(function (cd) { if (inYours(cd) && !cd.closest('details') && !(typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))) anchor = cd; });
    var ppSec = document.getElementById(['partial', 'prog'].join('-'));
    if (ppSec && ppSec.parentNode && anchor && ppSec.parentNode === anchor.parentNode) anchor = ppSec;
    anchor.parentNode.insertBefore(box, anchor.nextSibling);
    setTimeout(paintRecentPasses, Math.max(1000, ttl - (now - live[0].at)));
  }
  function ansRefresh() { try { ansZoneHead(); } catch (e) {} try { paintToc(); } catch (e) {} try { ansBar(); } catch (e) {} try { (ANS_CARDS || []).forEach(function (r) { if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(r); }); } catch (e) {} try { if (typeof ansPaintUnsentHint === 'function') ansPaintUnsentHint(); } catch (e) {} try { paintFirstScreen(); } catch (e) {} try { ansFab(); } catch (e) {} }
  // ⭐ 1026 晚负责人:「我刚把一个事项回复完，我正准备回复下一个事项……点了一下那个交给这条线，它直接就去启动了。但实际上我希望的是
  //   我的状态板上把所有事情都回复完，我再点一下交给这条线，然后它自己一次性再交给这条线……是不是应该放在右下角之类的？」
  //   (个人助理板 21:46:16 / 21:46:26 两张卡各交一次 ⇒ 那条线被叫醒两次)
  //   ⇒ 每张卡只「记下」;右下角浮一个「交给这条线(N 条)」,点了先把框里没存的字存下(同一条串行链),再把整块板记下的一次交掉
  //   (伺服 /_answer {submit:[…]} 由伺服盖交的时间)。连着方案页的卡把那一题也一起交。没有没交的就不出这个按钮。
  var ANS_FAB = null;
  var ANS_SESSION_SENT = Object.create(null);
  function ansUnsub() {
    return (ANS_CARDS || []).filter(function (rec) {
      if (rec.staleDraftLocked) return false;
      if (rec.submitError || rec.linkDraft) return true;
      if (typeof ansIsQueuedReady === 'function' ? ansIsQueuedReady(rec) : !!rec.queued) return true;
      var b = (typeof ANS_LINK === 'object' && ANS_LINK) ? ANS_LINK[rec.id] : null;
      return (b && !ansCounted(b)) || (typeof ansPropPend === 'function' && ansPropPend(rec.id) > 0);
    });
  }
  function ansFab() {
    if (!HTTP || !ANS_CARDS || !ANS_CARDS.length) return;
    if (!ANS_FAB) {
      ANS_FAB = ansEl('button'); ANS_FAB.type = 'button'; ANS_FAB.classList.add('ans-subfab'); ANS_FAB.hidden = true;
      ANS_FAB.addEventListener('mousedown', function (e) { e.preventDefault(); });   // 别抢走框里的焦点(否则失焦重排,按钮在点下去那一刻可能挪走)
      ANS_FAB.addEventListener('click', ansSubmitAll);
      document.body.appendChild(ANS_FAB);
      setInterval(function () {   // 方案页那边刚交的 / 并发新回复 ⇒ 卡和按钮 30 秒内跟上(绝不因超时自动提交)
        try {
          ansPropFetch();
          ansFab();
          if (HTTP && !document.hidden) {
            ansFetchRemote(ANS_PAGE, function (res) {
              if (!res || res.stale || !res.j || !res.j.answers || typeof res.j.answers !== 'object' || Array.isArray(res.j.answers)) return;
              if (res.j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(res.j.late_followups, ANS_PAGE);
              ansApplyRemoteMap(res.j.answers, undefined, res.j.drafts);
              ansRefresh();
            });
          }
        } catch (e) {}
      }, 30000);
    }
    var n = ansUnsub().length;
    if (ANS_FAB.busy) {
      if (ANS_FAB.doneBanner && n > 0) {
        if (ANS_FAB.doneTm) { clearTimeout(ANS_FAB.doneTm); ANS_FAB.doneTm = null; }
        ANS_FAB.busy = false;
        ANS_FAB.doneBanner = false;
      } else {
        return;
      }
    }
    ANS_FAB.hidden = !n;
    ANS_FAB.textContent = (ANS_CARDS.some(function (rec) { return rec.submitError || rec.linkDraft; }) ? '重交给这条线' : '交给这条线')
      + (n > 1 ? '(' + n + ' 条)' : '');
  }
  function ansSubmitState(rec, restore) {
    var key = 'status-board-ans-submit:' + JSON.stringify([ANS_PAGE, rec.cd.getAttribute('data-proj-page'), rec.id,
      rec.cd.getAttribute('data-since'), rec.lpage, rec.lq]);
    try {
      rec.submitStorageFailure = false;
      var storage = window.sessionStorage;
      if (restore) {
        var state = JSON.parse(storage.getItem(key) || 'null');
        if (state) {
          rec.submitError = state.error; rec.submitRetry = state.retry;
          rec.linkDraft = state.link; rec.retryInput = state.input;
          ansHint(rec, rec.linkDraft ? '方案页 ' + rec.lpage + ' 没存上 · 点右下角重交' : '', !!rec.linkDraft);
        }
      } else if (rec.submitError || rec.linkDraft) {
        storage.setItem(key, JSON.stringify({ error: rec.submitError, retry: rec.submitRetry,
          link: rec.linkDraft, input: rec.retryInput }));
      } else storage.removeItem(key);
    } catch (e) {
      // 当前页仍可重交。浏览器拒绝写会话存储时，明确提示会随换页丢失。
      if (!restore && (rec.submitError || rec.linkDraft)) {
        rec.submitStorageFailure = true;
        ansHint(rec, rec.linkDraft ? '方案页 ' + rec.lpage + ' 没存上' : '', true);
      }
    }
  }
  // 否过什么、为什么：只看主板会漏掉子板和方案页；整批回滚会撤掉服务端已收的回答。
  // 按页核返回的交付戳，只重交失败的目标。一个目标失败时，其余目标仍照常交。
  function ansSubmitAll() {
    if (!ANS_FAB || ANS_FAB.busy) return;
    var targets = ansUnsub();
    if (!targets.length) { ansRefresh(); return Promise.resolve(); }
    ANS_FAB.busy = true; ANS_FAB.textContent = '正在交…';
    var planPages = new Map(), errors = new Map(), retries = new Map(), saveFailures = new Set(), snapRevs = new Map();
    function fail(rec, label) {
      if (!errors.has(rec)) errors.set(rec, new Set());
      errors.get(rec).add(label);
    }
    function retry(rec, target) {
      if (!retries.has(rec)) retries.set(rec, []);
      retries.get(rec).push(target);
    }
    function addPlan(rec, pg, id) {
      if (!planPages.has(pg)) planPages.set(pg, new Map());
      var ids = planPages.get(pg);
      if (!ids.has(id)) ids.set(id, new Set());
      ids.get(id).add(rec);
    }
    function boardLabel(rec) {
      return rec.page ? '子板 ' + (rec.cd.getAttribute('data-proj-from') || rec.page) : '主板';
    }
    // 右下角仅对已入批且未改的各条逐条 intent='send'（带 sub=ts），不碰未入批半句卡或已发送卡
    var sends = targets.map(function (rec) {
      clearTimeout(rec.tm);
      if (typeof ansBumpWriteEpoch === 'function') ansBumpWriteEpoch(rec.page);
      var snapRev = rec.localRev || 0;
      snapRevs.set(rec, snapRev);
      var wantCardSend = (typeof ansIsQueuedReady === 'function' ? ansIsQueuedReady(rec) : !!rec.queued)
        || (rec.submitRetry || []).some(function (t) { return !t.plan; });
      var snapSig = typeof ansCurSig === 'function' ? ansCurSig(rec) : '';
      rec.submitting = true;
      var waitPrev = rec.saving ? rec.saving.catch(function () { return null; }) : Promise.resolve(null);
      return waitPrev.then(function () {
        if (!wantCardSend) return 'skip_card';
        var lateEdit = ((rec.localRev || 0) !== snapRev) || (typeof ansCurSig === 'function' && ansCurSig(rec) !== snapSig);
        if (lateEdit || !rec.queued) return 'late_edit';
        if (typeof ansIsExactSent === 'function' && ansIsExactSent(rec)) {
          rec.queued = false; rec.queuedSig = null;
          return 'already_sent';
        }
        if (rec.staleDraftLocked) return 'stale_locked';
        if (rec.conflict) return 'conflict';
        return Promise.resolve(ansSave(rec, true, 'send'));
      }).then(function (sent) {
        if (sent === 'conflict') {
          saveFailures.add(rec);
          fail(rec, boardLabel(rec) + '（有并发新回复，未自动覆盖）');
        } else if (sent === false) {
          saveFailures.add(rec);
          fail(rec, boardLabel(rec));
          retry(rec, { pg: rec.page || ANS_PAGE, id: rec.id, plan: false });
        } else if (sent === true || sent === 'already_sent') {
          rec.retryInput = null;
          rec.queued = false;
          rec.queuedSig = null;
        }
        return Promise.resolve(rec.linkDraft ? ansSaveLink(rec) : true).then(function (linked) {
          if (!linked) fail(rec, '方案页 ' + rec.lpage + '（没存上新回答）');
          var b = (typeof ANS_LINK === 'object' && ANS_LINK) ? ANS_LINK[rec.id] : null;
          if (linked && b && rec.lq && rec.lpage && !ansSubbed(b)) addPlan(rec, rec.lpage, rec.lq);
          var pending = (typeof ANS_PROP_PEND === 'object' && ANS_PROP_PEND && ANS_PROP_PEND[rec.id]) || {};
          Object.keys(pending).forEach(function (page) {
            pending[page].forEach(function (id) { addPlan(rec, page, id); });
          });
          (rec.submitRetry || []).forEach(function (target) {
            if (!target.plan) return;
            if (linked || target.id !== rec.lq) addPlan(rec, target.pg, target.id);
            else retry(rec, target);
          });
        });
      });
    });
    return Promise.all(sends).then(function () {
      return Promise.all(Array.from(planPages, function (entry) {
        var pg = entry[0], idsMap = entry[1];
        var ids = Array.from(idsMap.keys());
        return ansPost({ submit: ids }, pg).then(function (map) {
          idsMap.forEach(function (refs, id) {
            var answer = map && map[id];
            refs.forEach(function (rec) {
              if (!ansSubbed(answer)) {
                fail(rec, '方案页 ' + pg);
                retry(rec, { pg: pg, id: id, plan: true });
              } else {
                if (rec.lq === id && rec.lpage === pg && ANS_LINK[rec.id]) ANS_LINK[rec.id].sub = answer.sub;
                var pending = ANS_PROP_PEND[rec.id] || {};
                if (pending[pg]) pending[pg] = pending[pg].filter(function (k) { return k !== id; });
              }
            });
          });
        });
      }));
    }).then(function () {
      ANS_JUST = null;
      targets.forEach(function (rec) {
        rec.submitting = false;
        rec.submitRetry = retries.get(rec);
        var missing = errors.get(rec);
        rec.submitError = missing ? '没交上：' + Array.from(missing).join('、') + ' · 点右下角重交' : '';
        var lateEdit = ((rec.localRev || 0) !== (snapRevs.get(rec) || 0));
        var keepCur = (document.activeElement === rec.note) || !!rec.localEdit || lateEdit;
        if (!saveFailures.has(rec)) ansPaintCard(rec, keepCur);
        var a = ANS[rec.id];
        if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') ansSubmitState(rec, false);
        if (lateEdit) {
          rec.localEdit = true;
          rec.queued = false; rec.queuedSig = null;
          if (typeof draftSet === 'function') draftSet(rec);
          ansHint(rec, '发送期间有新改动，已退出批次并留在框内（未发送）');
        } else if (missing) {
          ansHint(rec, '', true);
        } else if (!missing && ansSubbed(a)) {
          ansHint(rec, '');
        }
      });
      try { ansPropFetch(); } catch (e) {}
      ANS_FAB.busy = !errors.size;
      if (!errors.size) {
        ANS_FAB.hidden = false; ANS_FAB.doneBanner = true; ANS_FAB.textContent = '已发送（待接手）';
        if (ANS_FAB.doneTm) clearTimeout(ANS_FAB.doneTm);
        ANS_FAB.doneTm = setTimeout(function () { ANS_FAB.doneTm = null; ANS_FAB.doneBanner = false; ANS_FAB.busy = false; ansRefresh(); }, 6000);
      } else {
        ANS_FAB.doneBanner = false;
      }
      ansRefresh();
    }).catch(function (err) {
      ANS_FAB.busy = false;
      targets.forEach(function (rec) {
        rec.submitting = false;
        rec.submitError = '交付结果没核完：' + (err.message || String(err)) + ' · 点右下角重交';
        if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') ansSubmitState(rec, false);
        ansHint(rec, '', true);
      });
      ansRefresh();
    });
  }
  // 补充里那句话像不像「同意照原文发」(1023):像 ⇒ 提示他点「发出去」;带着改 / 别发 / 自己来 ⇒ 不像(那是他自己的答复)
  var ANS_SEND_NO = /别发|不发|先别|先不|不要|不用|再改|改一下|改改|改成|换成|重写|不行|不对|算了|取消|自己|等等|等一下|但是|不过/;
  var ANS_SEND_YES = /(直接|就|那就|可以|照原文|照这个)?发(吧|出去|了吧|过去)|没问题|就这样|照原文|^\s*(行|可以|好的?|ok|OK|同意)\s*[。.!！~]*\s*$/;
  function ansSaysSend(t) { t = String(t || ''); return !!t.trim() && ANS_SEND_YES.test(t) && !ANS_SEND_NO.test(t); }
  // ⭐ 1026 负责人:「我只有板上的回复写到一半，然后他就直接去读了……片面的一半的回复」(18:43 批「先试」)
  //   ⇒ 框下的按钮从「记下」改成「交给这条线」:点了 = 写完了(记录带 sub);不点照样每 5 秒 / 失焦自动存,但只算草稿 ——
  //   board.py answers 不列草稿内容、AI 不照办。没点的兜底(board.py _ans_submitted):只点了选项 1 分钟没再动 / 写了字 10 分钟没再改 = 交。
  //   交了之后又改 ⇒ 新的那份又是草稿,等再点一次或停手。
  function ansSubbed(a) { var t = Date.parse(a && a.ts), u = Date.parse(a && a.sub); return !isNaN(u) && (isNaN(t) || u >= t); }
  // 算不算已经交给这条线:点过「交给这条线」,或停手到点(只点选项 1 分钟 / 写了字 10 分钟)—— 与 board.py _ans_submitted 同一条规则;
  //   1026 晚:停手到点那些板上还写「记下了(还没交)」、右下角还催他交,而那条线早已照办
  // 依据: board_paths.py ANS_SUB_CHOICE_S / ANS_SUB_NOTE_S(×1000)。kit 读不到 Python,两边各写一份,board.py selftest「1115 大扫除 C3」比对相等
  var ANS_SUB_CHOICE_MS = 60e3, ANS_SUB_NOTE_MS = 600e3;
  function ansCounted(a) {
    return !!(a && (ansSubbed(a) || a.copied));
  }
  // ⭐ 1114 第 2 步(验收答题合一;负责人 11-13 14:40 定「单纯通过机器直接收、不叫醒」不变):
  //   验收卡点「通过」或「不通过」= 当场交,之后补的字并进同一题号、照样是交了的(每次存都带 sub = 这次的 ts,sub ≥ ts 才算交 —— kit ansSubbed 与 board.py _ans_submitted 同一条);
  //   不用再点右下角「交给这条线」。叫不叫、何时叫由 board.py cmd_wake_lines 定:纯通过满 ACCEPT_GRACE_S 机器收;不通过 / 带补充的等最后一次改动满 ACCEPT_GRACE_S 再叫。
  //   普通卡不走这里(记下 → 右下角「交给这条线」照旧)。
  function ansIsAccept(rec) {
    return !!(rec && rec.cd && rec.cd.getAttribute && rec.cd.getAttribute('data-accept') === '1');
  }
  // 「一分半」= board.py ACCEPT_GRACE_S(90 秒);改那边要改这里和下面「接着做 / 不通过」提示里的字,selftest「1115 大扫除 C3」比对
  // ⭐ 1115 大扫除 C8:原来每次输入都把 5 秒的定时器往后推 ⇒ 一直打字不停手就一次不存,伺服的答案 ts 停在第一次存的时刻,
  //   board.py 判「他还在写」(_accept_settled / _ans_submitted 看 ts)以为他早停手了,半截的话被叫醒办掉。
  //   ⇒ 停手 ANS_SAVE_IDLE_MS 存一次;一直不停手,离上次存满 ANS_SAVE_MAX_MS 也存一次。
  // 依据: 停手 5 秒存一次是 1021 的原值;不停手的上限取同一个数,ts 最多落后 5 秒(远小于 ACCEPT_GRACE_S 的 90 秒)
  var ANS_SAVE_IDLE_MS = 5000, ANS_SAVE_MAX_MS = 5000;
  function ansTypeTick(rec, now, save) {
    clearTimeout(rec.tm);
    if (!rec.dirtyAt) rec.dirtyAt = now;
    var max = rec.saveDelay || ANS_SAVE_MAX_MS, idle = rec.saveDelay || ANS_SAVE_IDLE_MS;
    var remaining = max - (now - rec.dirtyAt);
    // 否过只延长防抖：不停打字也按最长等待时间存。旧调用保留原有 5 秒节奏。
    if (remaining <= 0) { rec.dirtyAt = 0; rec.tm = null; save(rec); return true; }
    rec.tm = setTimeout(function () { rec.dirtyAt = 0; rec.tm = null; save(rec); }, rec.saveDelay ? Math.min(idle, remaining) : idle);
    return false;
  }
  function ansAcceptHint(choice, note, ts, asked) {   // asked = 提问行的回答卡(1117:按钮写「看过了」,值是「通过」)
    if (asked && choice === '通过' && !note) return '已交 ' + ansWhen(ts, true) + ' · 看过了;一分半内没再补字就机器收掉这张卡,不叫那条线';
    return '已交 ' + ansWhen(ts, true) + (choice === '通过' && !note ? ' · 验收通过;一分半内没再补字就机器收掉这件,不叫那条线'
      : choice === '同意不做' && !note ? ' · 同意不做;一分半内没再补字就机器收成「不做了」,不叫那条线'   // 1115 sw-drop
      : choice === '都通过' && !note ? ' · 一分半内没再改就机器收掉没打回的几件;打回的那几件交给那条线回去改'   // 1116 小修卡
      : ' · 停手一分半后叫那条线来办;这之前再补的字并进同一条');
  }
  function ansSaveLink(rec) {
    var body = rec.linkDraft;
    if (!body) return Promise.resolve(true);
    if (rec.linkSaving && rec.linkSaving.body === body) return rec.linkSaving.result;
    var choice = body.choice, note = body.note, ts = body.ts;
    var result = ansPost({ id: rec.lq, q: rec.q, choice: choice || LINK_OTHER, note: note, ts: ts }, rec.lpage).then(function (map) {
      var answer = map && map[body.id];
      if (!answer || answer.choice !== body.choice || answer.note !== body.note) return false;
      if (rec.linkDraft === body) {
        rec.linkDraft = null;
        ANS_LINK[rec.id] = { choice: body.choice === LINK_OTHER ? '' : body.choice, note: body.note, ts: answer.ts, sub: answer.sub };
      }
      return true;
    }).finally(function () {
      if (rec.linkSaving && rec.linkSaving.body === body) rec.linkSaving = null;
    });
    rec.linkSaving = { body: body, result: result };
    return result;
  }
  function ansStampMs(a) {
    if (!a || typeof a !== 'object') return 0;
    return Math.max(Date.parse(a.ts) || 0, Date.parse(a.sub) || 0, Date.parse(a.keep) || 0, 0);
  }
  function ansBaseSync(rec, a) {
    rec.baseLoaded = true;
    rec.baseTs = ansStampMs(a);
    rec.baseTsRaw = (a && typeof a === 'object') ? String(a.sub || a.ts || '') : '';
    rec.baseChoice = (a && typeof a === 'object') ? String(a.choice || '') : '';
    rec.baseNote = (a && typeof a === 'object') ? String(a.note || '').trim() : '';
    rec.baseCopied = !!(a && typeof a === 'object' && a.copied);
    rec.baseSig = (a && typeof a === 'object') ? ansSig(rec.baseChoice, rec.baseNote) : '';
  }
  function ansIsRemoteConflict(rec, srv) {
    if (!srv || typeof srv !== 'object') return false;
    var srvChoice = String(srv.choice || ''), srvNote = String(srv.note || '').trim();
    if (!srvChoice && !srvNote) return false;
    var srvSig = ansSig(srvChoice, srvNote);
    var curSig = ansSig(rec.pick || '', rec.note.value.trim());
    if (srvSig === curSig) return false;
    if (srvSig === (rec.baseSig || '')) return false;
    var srvTs = ansStampMs(srv);
    if (!rec.baseLoaded) return true;
    if (rec.baseTs > 0) return srvTs >= rec.baseTs || (!!srv.copied && !rec.baseCopied);
    return srvTs > 0;
  }
  function ansRecordOwnDraft(rec, ts, sig) {
    if (!rec) return;
    if (ts) {
      if (!rec.ownDraftTs) rec.ownDraftTs = Object.create(null);
      rec.ownDraftTs[String(ts)] = 1;
    }
    if (sig) {
      if (!rec.ownDraftSigs) rec.ownDraftSigs = Object.create(null);
      rec.ownDraftSigs[String(sig)] = Date.now();
    }
  }
  function ansSyncDraftTs(rec, ts) {
    if (!rec || !ts) return;
    var raw = String(ts);
    var nextMs = ansStampMs({ ts: raw });
    var curMs = rec.draftTsRaw ? ansStampMs({ ts: rec.draftTsRaw }) : 0;
    if (!rec.draftTsRaw || (nextMs > 0 ? nextMs >= curMs : curMs === 0)) {
      rec.draftTsRaw = raw;
    }
  }
  function ansIsOwnDraft(rec, srvDraft) {
    if (!rec || !srvDraft || typeof srvDraft !== 'object') return false;
    if (srvDraft.ts && rec.ownDraftTs && rec.ownDraftTs[String(srvDraft.ts)]) return true;
    if (rec.ownDraftSigs) {
      var sChoice = String(srvDraft.choice || ''), sNote = String(srvDraft.note || '').trim();
      var sExc = Array.isArray(srvDraft.except) ? srvDraft.except : null;
      var sSig = ansSig(sChoice, sNote) + (sExc && sExc.length && typeof smallSig === 'function' ? smallSig(sExc) : '');
      var seenAt = rec.ownDraftSigs[sSig];
      if (seenAt && (Date.now() - seenAt < 120000)) return true;
    }
    return false;
  }
  function ansIsDraftConflict(rec, srvDraft, domChoice, domNote) {
    if (!rec || !srvDraft || typeof srvDraft !== 'object') return false;
    var srvChoice = String(srvDraft.choice || ''), srvNote = String(srvDraft.note || '').trim();
    var srvExc = Array.isArray(srvDraft.except) ? srvDraft.except : [];
    if (!srvChoice && !srvNote && !srvExc.length) return false;
    var dSame = typeof draftVersionsMatch === 'function' && draftVersionsMatch({ choice: domChoice, note: domNote, except: (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [] }, srvDraft, false);
    if (dSame) return false;
    if (ansIsOwnDraft(rec, srvDraft)) return false;
    var srvTsRaw = srvDraft.ts ? String(srvDraft.ts) : '';
    if (!srvTsRaw) return false;
    if (rec.draftTsRaw && srvTsRaw === String(rec.draftTsRaw)) return false;
    var srvTs = ansStampMs(srvDraft);
    var localDraftTs = rec.draftTsRaw ? ansStampMs({ ts: rec.draftTsRaw }) : 0;
    if (localDraftTs > 0 && srvTs > 0 && srvTs < localDraftTs) return false;
    return true;
  }
  function ansConflictMsg(rec, srv) {
    var choice = String((srv && srv.choice) || ''), note = String((srv && srv.note) || '').trim();
    var preview = (choice ? ((rec.lab && rec.lab[choice]) || choice) + (note ? ' · ' : '') : '') + (note.length > 24 ? note.slice(0, 24) + '…' : note);
    var when = srv && (srv.sub || srv.ts) ? ansWhen(srv.sub || srv.ts, true) : '刚才';
    return '两份回复内容不同，本次未发送（' + when + (preview ? '：' + preview : '') + '），已保留双版，未自动覆盖。核对后点「发送本地版本」或「采用服务器这版」';
  }
  function ansCardFieldKey(page, id, suffix) {
    var raw = String(page || (typeof ANS_PAGE === 'string' ? ANS_PAGE : '') || 'board') + '::' + String(id || '') + (suffix ? ('::' + String(suffix)) : '');
    var enc;
    try { enc = encodeURIComponent(raw); } catch (e) { enc = raw; }
    return enc.replace(/%/g, '_p_').replace(/[^a-zA-Z0-9_-]/g, '_');
  }
  function ansCardIdentityOk(rec) {
    if (!rec || !rec.cd || !rec.id) return false;
    var ack = rec.cd.getAttribute ? rec.cd.getAttribute('data-ack') : null;
    if (ack && ack !== rec.id) return false;
    if (rec.note && rec.note.getAttribute) {
      var noteId = rec.note.getAttribute('data-ans-card-id');
      if (noteId && noteId !== rec.id) return false;
    }
    return true;
  }
  function ansNormQuestion(q) {
    return String(q || '')
      .replace(/^\s*(?:【[^】]{1,12}】|\[[^\]]{1,12}\])\s*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  function ansDraftQuestionMatches(draftQ, cardQ) {
    var dq = ansNormQuestion(draftQ);
    var cq = ansNormQuestion(cardQ);
    if (!dq || !cq) return true;
    if (dq === cq) return true;
    var shorter = dq.length <= cq.length ? dq : cq;
    var longer = dq.length <= cq.length ? cq : dq;
    if (shorter.length >= 8 && longer.indexOf(shorter) >= 0) return true;
    return false;
  }
  function ansPaintMismatchNotice(rec, info) {
    if (!rec || !rec.cd) return;
    var old = rec.cd.querySelector('.ans-draft-diff[data-draft-mismatch]');
    if (old) old.remove();
    if (!info) return;
    var preservedChoice = String(info.choice || '');
    var preservedNote = String(info.note || '').trim();
    if (!preservedChoice && !preservedNote) return;
    var panel = ansEl('details');
    panel.classList.add('ans-draft-diff');
    panel.setAttribute('data-draft-mismatch', '1');
    panel.appendChild(ansEl('summary', '有一份来源待核的文字，已单独保留，不会随本卡发送'));
    panel.setAttribute('data-draft-mismatch-kind', String(info.kind || 'question_mismatch'));
    var headText = info.kind === 'unverified_dom'
      ? '检测到未核对的输入框自动填充/跨卡残留内容，已禁止直接发送且未覆盖服务器版本，原内容已保留：'
      : '检测到旧草稿原题与当前卡不一致，已禁止直接填入或发送，原稿已保全（未删除）：';
    var head = ansEl('span', headText);
    head.classList.add('ans-draft-diff-t');
    panel.appendChild(head);
    var lines = [];
    if (info.draftQ) lines.push('【旧稿原题】' + String(info.draftQ));
    if (info.cardQ) lines.push('【当前卡题】' + String(info.cardQ));
    var bodyParts = [];
    if (preservedChoice) bodyParts.push('【选项】' + ((rec.lab && rec.lab[preservedChoice]) || preservedChoice));
    if (preservedNote) bodyParts.push(preservedNote);
    var copyText = bodyParts.join('\n');
    lines.push('【保留原稿】\n' + copyText);
    var pre = ansEl('pre', lines.join('\n'));
    pre.classList.add('ans-settled-ans-pre');
    pre.setAttribute('data-mismatch-preserved', '1');
    panel.appendChild(pre);
    var foot = ansEl('div');
    foot.classList.add('ans-foot');
    var copyBtn = ansEl('button', '复制原稿');
    copyBtn.type = 'button';
    copyBtn.classList.add('ans-draft-diff-drop');
    copyBtn.setAttribute('data-mismatch-copy', '1');
    copyBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    copyBtn.addEventListener('click', function () {
      var res = typeof ansClip === 'function' ? ansClip(copyText) : false;
      Promise.resolve(res).then(function (ok) {
        if (typeof ansHint === 'function') ansHint(rec, ok ? '已复制原稿，未改动当前卡' : '请直接选中上方保留原稿复制');
      });
    });
    var dismissBtn = ansEl('button', '暂先收起（保留原稿）');
    dismissBtn.type = 'button';
    dismissBtn.classList.add('ans-draft-diff-drop');
    dismissBtn.setAttribute('data-mismatch-dismiss', '1');
    dismissBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    dismissBtn.addEventListener('click', function () { panel.remove(); });
    foot.appendChild(copyBtn);
    foot.appendChild(dismissBtn);
    panel.appendChild(foot);
    if (typeof ansMountInFlow === 'function') ansMountInFlow(rec, panel);
    else rec.cd.appendChild(panel);
  }
  function ansPaintConflict(rec) {
    if (!rec || !rec.cd) return;
    var old = rec.cd.querySelector('.ans-draft-diff[data-conflict-panel]');
    if (old) old.remove();
    if (!rec.conflict || !rec.conflict.srv) return;
    var srv = rec.conflict.srv;
    var localChoice = rec.pick || '', localNote = rec.note ? rec.note.value.trim() : '';
    var srvChoice = String(srv.choice || ''), srvNote = String(srv.note || '').trim();
    var panel = ansEl('div'); panel.classList.add('ans-draft-diff'); panel.setAttribute('data-conflict-panel', '1');
    var head = ansEl('span', '检测到服务器有另一份更新，已保留双版，未自动覆盖：');
    head.classList.add('ans-draft-diff-t'); panel.appendChild(head);
    var localText = [localChoice ? '【选项】' + ((rec.lab && rec.lab[localChoice]) || localChoice) : '', localNote].filter(Boolean).join('\n') || '（空）';
    var srvStatus = srv.copied ? '已处理' : (ansSubbed(srv) ? '已提交' : '已存草稿');
    var srvWhen = (srv.sub || srv.ts) ? ansWhen(srv.sub || srv.ts, true) : '';
    var srvText = [srvChoice ? '【选项】' + ((rec.lab && rec.lab[srvChoice]) || srvChoice) : '', srvNote].filter(Boolean).join('\n') || '（空）';
    var lPre = ansEl('pre', '【本地版本】\n' + localText); lPre.classList.add('ans-settled-ans-pre'); lPre.setAttribute('data-conflict-local', '1');
    var sPre = ansEl('pre', '【服务器版本' + (srvWhen ? ' · ' + srvWhen : '') + ' · ' + srvStatus + '】\n' + srvText); sPre.classList.add('ans-settled-ans-pre'); sPre.setAttribute('data-conflict-server', '1');
    panel.appendChild(lPre); panel.appendChild(sPre);
    var qMismatch = !!(rec.conflict && rec.conflict.draftQ && typeof ansDraftQuestionMatches === 'function' && !ansDraftQuestionMatches(rec.conflict.draftQ, rec.q));
    var idMismatch = typeof ansCardIdentityOk === 'function' && !ansCardIdentityOk(rec);
    var blockDirectSend = !!(rec.conflict && (rec.conflict.blockDirectSend || qMismatch || idMismatch));
    if (blockDirectSend) {
      head.textContent = '检测到本地内容与当前卡原题不匹配或来源未核对，已禁止直接发送，双版原稿均已保留：';
      panel.setAttribute('data-conflict-send-blocked', '1');
    }
    var foot = ansEl('div'); foot.classList.add('ans-foot');
    var useLocalBtn = ansEl('button', blockDirectSend ? '已禁止直接发送（原稿已保留）' : '发送本地版本'); useLocalBtn.type = 'button'; useLocalBtn.classList.add('ans-draft-diff-use'); useLocalBtn.setAttribute('data-conflict-use-local', '1');
    if (blockDirectSend) {
      useLocalBtn.disabled = true;
      useLocalBtn.setAttribute('aria-disabled', 'true');
      useLocalBtn.setAttribute('data-conflict-send-blocked', '1');
    } else {
      useLocalBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      useLocalBtn.addEventListener('click', function () {
        if (rec.conflict) { rec.conflict.fromExplicit = true; rec.conflict.warnedAt = 0; }
        ansSave(rec, true, 'send');
      });
    }
    var useSrvBtn = ansEl('button', '采用服务器这版'); useSrvBtn.type = 'button'; useSrvBtn.classList.add('ans-draft-diff-drop'); useSrvBtn.setAttribute('data-conflict-use-server', '1');
    useSrvBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    useSrvBtn.addEventListener('click', function () {
      var preserveMismatchDraft = blockDirectSend;
      rec.conflict = null;
      rec.localEdit = false;
      rec.draftNeedsClick = false;
      rec.retryInput = null;
      rec.pick = srvChoice || (rec.opts.length ? '' : undefined);
      if (rec.note) { rec.note.value = srvNote; rec.lastNoteVal = srvNote; }
      ansBaseSync(rec, srv);
      if (!preserveMismatchDraft) {
        var o = draftAll(rec.page); delete o[rec.id]; draftPut(o, rec.page);
      }
      ansPaintConflict(rec);
      ansPaintCard(rec, false);
      ansHint(rec, preserveMismatchDraft ? '已采用服务器这版（原稿未删除）' : '已采用服务器这版');
      ansRefresh();
    });
    foot.appendChild(useLocalBtn); foot.appendChild(useSrvBtn);
    panel.appendChild(foot);
    ansMountInFlow(rec, panel);
  }
  function ansConflictNorm(item) {
    if (!item || typeof item !== 'object') return null;
    var choice = String(item.choice || '');
    var note = typeof draftNormText === 'function'
      ? draftNormText(item.note)
      : String(item.note || '').replace(/\r\n?/g, '\n').trim();
    var exc = Array.isArray(item.except)
      ? item.except.filter(function (x) { return x && x.row; }).map(function (x) {
          return { row: String(x.row), note: String(x.note || '').trim() };
        }).sort(function (a, b) { return a.row.localeCompare(b.row); })
      : [];
    if (!choice && !note && !exc.length) return null;
    var source = String(item.source || '').toLowerCase();
    var rawTs = String(item.sub || item.ts || '');
    var tsMs = Date.parse(rawTs);
    if (isNaN(tsMs)) tsMs = 0;
    return {
      source: source,
      isSend: source === 'send',
      isOfficial: source === 'official',
      rawTs: rawTs,
      tsMs: tsMs,
      ver: { choice: choice, note: note, except: exc },
      noteLen: note.length,
      contentKey: JSON.stringify([choice, note, exc])
    };
  }
  function ansConflictIsOlderShorter(cand, baseVer, baseTsMs) {
    if (!cand || !baseVer) return false;
    var baseNote = typeof draftNormText === 'function'
      ? draftNormText(baseVer.note)
      : String(baseVer.note || '').replace(/\r\n?/g, '\n').trim();
    var baseChoice = String(baseVer.choice || '');
    var baseExc = Array.isArray(baseVer.except) ? baseVer.except : [];
    var hasExtraChoice = !!(cand.ver.choice && cand.ver.choice !== baseChoice);
    var hasExtraExc = cand.ver.except.length > baseExc.length;
    if (hasExtraChoice || hasExtraExc) return false;
    if (cand.noteLen < baseNote.length) {
      if (!cand.tsMs || !baseTsMs || cand.tsMs <= baseTsMs) return true;
    }
    return false;
  }
  function ansPickRecoverableConflicts(rec, srvDraft, srvAns) {
    if (!rec || !srvDraft || typeof srvDraft !== 'object' || !Array.isArray(srvDraft.conflicts) || !srvDraft.conflicts.length) return [];
    var curNote = rec.note ? (typeof draftNormText === 'function' ? draftNormText(rec.note.value) : String(rec.note.value || '').trim()) : '';
    var curChoice = String(rec.pick || '');
    var curExc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [];
    var curVer = { choice: curChoice, note: curNote, except: curExc };
    var draftVer = {
      choice: String(srvDraft.choice || ''),
      note: typeof draftNormText === 'function' ? draftNormText(srvDraft.note) : String(srvDraft.note || '').trim(),
      except: Array.isArray(srvDraft.except) ? srvDraft.except : []
    };
    var draftTsMs = Date.parse(String(srvDraft.sub || srvDraft.ts || '')) || 0;
    var aSettled = !!(srvAns && ((typeof ansSubbed === 'function' && ansSubbed(srvAns)) || srvAns.copied));
    var srvAnsTsMs = aSettled ? (Date.parse(String(srvAns.copied || srvAns.sub || srvAns.ts || '')) || 0) : 0;
    var settledRec = (typeof draftReadJsonMap === 'function' && typeof draftSettledKey === 'function')
      ? (draftReadJsonMap(draftSettledKey(rec.page))[rec.id] || null)
      : null;
    var settledRecDone = !!(settledRec && (settledRec.status === 'settled' || settledRec.status === 'confirmed_same' || settledRec.status === 'submitted_followup'));
    var byKey = {};
    var order = [];
    srvDraft.conflicts.forEach(function (raw) {
      var c = ansConflictNorm(raw);
      if (!c || c.isOfficial) return;
      if (aSettled && typeof draftVersionsMatch === 'function' && draftVersionsMatch(c.ver, srvAns, false)) return;
      if (aSettled && srvAnsTsMs > 0 && c.tsMs > 0 && srvAnsTsMs >= c.tsMs) return;
      if (settledRecDone && typeof draftVersionsMatch === 'function' && draftVersionsMatch(c.ver, settledRec, false)) return;
      if (typeof draftVersionsMatch === 'function' && draftVersionsMatch(c.ver, curVer, false)) return;
      if (typeof draftVersionsMatch === 'function' && draftVersionsMatch(c.ver, draftVer, false)) return;
      if (ansConflictIsOlderShorter(c, draftVer, draftTsMs)) return;
      if (rec.localEdit && ansConflictIsOlderShorter(c, curVer, Date.now())) return;
      if (!c.isSend) {
        var newer = !!(c.tsMs && draftTsMs && c.tsMs > draftTsMs);
        var longer = c.noteLen > draftVer.note.length;
        var diffChoice = !!(c.ver.choice && c.ver.choice !== draftVer.choice);
        var diffExc = c.ver.except.length > 0 && JSON.stringify(c.ver.except) !== JSON.stringify(draftVer.except);
        if (!newer && !longer && !diffChoice && !diffExc) return;
      }
      var prev = byKey[c.contentKey];
      if (!prev) {
        byKey[c.contentKey] = c;
        order.push(c.contentKey);
      } else if ((c.isSend && !prev.isSend) || (c.isSend === prev.isSend && c.tsMs > prev.tsMs)) {
        byKey[c.contentKey] = c;
      }
    });
    return order.map(function (k) { return byKey[k]; }).sort(function (a, b) {
      if (a.isSend !== b.isSend) return a.isSend ? -1 : 1;
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      return b.noteLen - a.noteLen;
    });
  }
  function ansConflictLocalMatchesItems(localDraft, items) {
    if (!localDraft || !Array.isArray(items) || !items.length) return false;
    if (typeof draftVersionsMatch !== 'function') return false;
    var ignoreChoice = localDraft.choice === undefined;
    return items.some(function (cand) {
      return !!(cand && cand.ver && draftVersionsMatch(localDraft, cand.ver, ignoreChoice));
    });
  }
  function ansStaleDraftShouldLock(rec, srvDraft, srvAns, items) {
    if (!rec || !srvDraft || typeof srvDraft !== 'object') return false;
    var isOrigPage = (!rec.page || rec.page === ANS_PAGE) && !(typeof PROJ_IDS === 'object' && PROJ_IDS && PROJ_IDS[rec.id]);
    if (!isOrigPage || (rec.conflict && rec.conflict.srv) || rec.localEdit) return false;
    var list = Array.isArray(items) ? items : ansPickRecoverableConflicts(rec, srvDraft, srvAns);
    var topSend = list.find(function (x) { return x && x.isSend; });
    if (!topSend) return false;
    if (String(srvDraft.source || '').toLowerCase() === 'send') return false;
    var draftTsMs = Date.parse(String(srvDraft.sub || srvDraft.ts || '')) || 0;
    if (!(draftTsMs > 0 && topSend.tsMs > 0 && draftTsMs < topSend.tsMs)) return false;
    return true;
  }
  function ansSetStaleDraftLock(rec, locked) {
    if (!rec) return;
    var next = !!locked;
    var changed = !!rec.staleDraftLocked !== next;
    rec.staleDraftLocked = next;
    if (rec.cd) {
      if (next) rec.cd.setAttribute('data-stale-draft-locked', '1');
      else rec.cd.removeAttribute('data-stale-draft-locked');
    }
    var box = rec.box || (rec.cd && rec.cd.querySelector ? rec.cd.querySelector('.ans-box') : null);
    if (box && box.classList) {
      if (next) box.classList.add('ans-stale-locked');
      else box.classList.remove('ans-stale-locked');
    }
    if (rec.note) {
      rec.note.disabled = next;
      if (next) {
        rec.note.tabIndex = -1;
        if (rec.note.setAttribute) rec.note.setAttribute('aria-hidden', 'true');
      } else {
        rec.note.tabIndex = 0;
        if (rec.note.removeAttribute) rec.note.removeAttribute('aria-hidden');
      }
    }
    if (rec.sendBtn) {
      rec.sendBtn.disabled = next;
      if (next && rec.sendBtn.setAttribute) rec.sendBtn.setAttribute('aria-disabled', 'true');
      else if (!next && rec.sendBtn.removeAttribute) rec.sendBtn.removeAttribute('aria-disabled');
    }
    if (rec.discardBtn) {
      rec.discardBtn.disabled = next;
    }
    if (next && rec.hint && rec.hint.textContent && /草稿未发|旧待发/.test(rec.hint.textContent)) {
      ansHint(rec, '');
    }
    if (changed && typeof ansFab === 'function') {
      try { ansFab(); } catch (e) {}
    }
  }
  function ansConflictRecoverLabel(rec, ver) {
    var parts = [];
    if (ver.choice) parts.push('【选项】' + ((rec.lab && rec.lab[ver.choice]) || ver.choice));
    if (ver.note) parts.push(ver.note);
    if (ver.except && ver.except.length) {
      parts.push('【打回】' + ver.except.map(function (x) { return x.row + (x.note ? '：' + x.note : ''); }).join('；'));
    }
    return parts.join('\n');
  }
  function ansPaintConflictRecovery(rec) {
    if (!rec || !rec.cd) return;
    var old = rec.cd.querySelector('.ans-draft-diff[data-conflict-recover]');
    var isOrigPage = (!rec.page || rec.page === ANS_PAGE) && !(typeof PROJ_IDS === 'object' && PROJ_IDS && PROJ_IDS[rec.id]);
    if (!isOrigPage || (rec.conflict && rec.conflict.srv)) {
      if (old) old.remove();
      ansSetStaleDraftLock(rec, false);
      return;
    }
    var srvDraft = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
    var ef = typeof ansEff === 'function' ? ansEff(rec) : null;
    var srvAns = (ef && ef.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
    var items = ansPickRecoverableConflicts(rec, srvDraft, srvAns);
    if (!items.length) {
      if (old) old.remove();
      ansSetStaleDraftLock(rec, false);
      return;
    }
    var itemsSig = items.map(function (x) { return x.contentKey + '@' + (x.isSend ? 'S' : 'D'); }).join('|');
    if (rec.conflictRecoverDismissedSig === itemsSig || rec.conflictRecoverHandledSig === itemsSig) {
      if (old) old.remove();
      ansSetStaleDraftLock(rec, false);
      return;
    }
    var shouldLock = ansStaleDraftShouldLock(rec, srvDraft, srvAns, items);
    ansSetStaleDraftLock(rec, shouldLock);
    // 若本地另存草稿与已展示的恢复版本内容完全一致，隐藏重复的本地草稿面板（不清本地历史）
    if (typeof draftAll === 'function' && typeof draftNormalizeEntry === 'function') {
      var localMap = draftAll(rec.page);
      var localEntry = localMap && localMap[rec.id] ? draftNormalizeEntry(localMap[rec.id]) : null;
      if (localEntry && ansConflictLocalMatchesItems(localEntry, items)) {
        var dupLocalBar = rec.cd.querySelector('.ans-draft-diff[data-draft-diff]');
        if (dupLocalBar) dupLocalBar.remove();
      }
    }
    var renderSig = itemsSig + (shouldLock ? '|L' : '|U');
    if (old && old.getAttribute('data-conflict-recover-sig') === renderSig) return;
    if (old) old.remove();
    var hasSend = items.some(function (x) { return x.isSend; });
    var panel = ansEl('div');
    panel.classList.add('ans-draft-diff');
    panel.setAttribute('data-conflict-recover', '1');
    panel.setAttribute('data-conflict-recover-sig', renderSig);
    if (shouldLock) panel.setAttribute('data-conflict-recover-locked', '1');
    var head = ansEl('span', shouldLock
      ? '上次发送没成功，完整内容已保留。较早旧短稿已隐藏并禁止直接发送，请点下方按钮填回核对后再发送。'
      : (hasSend ? '上次发送没成功，原稿已保留。' : '另有未发送的草稿。'));
    head.classList.add('ans-draft-diff-t');
    panel.appendChild(head);
    var more = ansEl('details');
    more.setAttribute('data-conflict-recover-history', '1');
    var count = items.length - (hasSend ? 1 : 0);
    more.appendChild(ansEl('summary', (hasSend ? '查看历史输入与其他版本' : '查看草稿') + '（' + count + '）'));
    items.forEach(function (cand, idx) {
      var target = hasSend && idx === 0 ? panel : more;
      var tag = cand.isSend ? '发送失败' : '未发草稿';
      var when = cand.rawTs && typeof ansWhen === 'function' ? ansWhen(cand.rawTs, true) : '';
      var bodyText = ansConflictRecoverLabel(rec, cand.ver);
      var pre = ansEl('pre', '【' + tag + (when ? ' · ' + when : '') + '】\n' + bodyText);
      pre.classList.add('ans-settled-ans-pre');
      pre.setAttribute('data-conflict-recover-item', String(idx));
      target.appendChild(pre);
      var foot = ansEl('div');
      foot.classList.add('ans-foot');
      var useBtn = ansEl('button', (shouldLock && idx === 0) ? '填回编辑框核对并发送' : '填回编辑框');
      useBtn.type = 'button';
      useBtn.classList.add('ans-draft-diff-use');
      useBtn.setAttribute('data-conflict-recover-fill', String(idx));
      useBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      useBtn.addEventListener('click', function () {
        var liveNote = rec.note ? (typeof draftNormText === 'function' ? draftNormText(rec.note.value) : String(rec.note.value || '').trim()) : '';
        var liveChoice = String(rec.pick || '');
        var liveExc = (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [];
        var liveVer = { choice: liveChoice, note: liveNote, except: liveExc };
        if (rec.localEdit && (liveNote || liveChoice || liveExc.length) && !(typeof draftVersionsMatch === 'function' && draftVersionsMatch(cand.ver, liveVer, false))) {
          ansHint(rec, '当前正在编辑中，未覆盖已有内容');
          return;
        }
        if (ansConflictIsOlderShorter(cand, liveVer, Date.now())) {
          ansHint(rec, '当前编辑框内容更长，未用较短版本覆盖');
          return;
        }
        ansSetStaleDraftLock(rec, false);
        rec.pick = cand.ver.choice || (rec.opts && rec.opts.length ? '' : undefined);
        if (cand.ver.choice) rec.autoOther = false;
        if (rec.note) { rec.note.value = cand.ver.note; rec.lastNoteVal = cand.ver.note; }
        if (rec.small && Array.isArray(cand.ver.except) && rec.smallUi) {
          rec.back = {};
          cand.ver.except.forEach(function (it) { if (it && it.row) rec.back[it.row] = it.note || ''; });
          rec.smallUi.forEach(function (u) {
            var has = Object.prototype.hasOwnProperty.call(rec.back, u.k);
            u.box.hidden = !has;
            u.ta.value = has ? rec.back[u.k] : '';
            if (has) { u.btn.classList.add('on'); u.btn.textContent = '不打回了'; }
            else { u.btn.classList.remove('on'); u.btn.textContent = '打回'; }
          });
        }
        rec.localEdit = true;
        rec.localRev = (rec.localRev || 0) + 1;
        rec.draftNeedsClick = true;
        rec.conflictRecoverHandledSig = itemsSig;
        if (typeof ansSyncAutoOther === 'function') ansSyncAutoOther(rec);
        if (typeof draftSet === 'function') draftSet(rec);
        ansPaintOpts(rec);
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        panel.remove();
        ansHint(rec, '已填回编辑框，尚未发送 · 核对编辑后点「保存并发送」');
        try { if (rec.note && typeof rec.note.focus === 'function') rec.note.focus(); } catch (e) {}
      });
      foot.appendChild(useBtn);
      if (idx === 0 && !shouldLock) {
        var dropBtn = ansEl('button', '暂不恢复');
        dropBtn.type = 'button';
        dropBtn.classList.add('ans-draft-diff-drop');
        dropBtn.setAttribute('data-conflict-recover-dismiss', '1');
        dropBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
        dropBtn.addEventListener('click', function () {
          rec.conflictRecoverDismissedSig = itemsSig;
          panel.remove();
        });
        foot.appendChild(dropBtn);
      }
      target.appendChild(foot);
    });
    if (count) panel.appendChild(more);
    ansMountInFlow(rec, panel);
  }
  var OFFBOARD_CONFLICT_RECOVER_STATE = {};
  function offboardSrvDraft(pg, id) {
    if (!id) return null;
    if (typeof draftPageId === 'function' && pg !== draftPageId(ANS_PAGE)) return null;
    if (typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN && ANS_DRAFTS_OWN[id]) return ANS_DRAFTS_OWN[id];
    if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS && ANS_DRAFTS[id]) return ANS_DRAFTS[id];
    return null;
  }
  function offboardConflictInfo(x, pg, liveChoice, liveNote) {
    var srvDraft = offboardSrvDraft(pg, x && x.id);
    if (!srvDraft || typeof srvDraft !== 'object' || !Array.isArray(srvDraft.conflicts) || !srvDraft.conflicts.length) {
      return { srvDraft: srvDraft, items: [], hasSend: false, panelSig: '', suppressed: false, pseudoRec: null };
    }
    var srvAns = typeof offboardSrvAnswer === 'function' ? offboardSrvAnswer(pg, x.id) : ((typeof ANS === 'object' && ANS) ? ANS[x.id] : null);
    var noteVal = (liveNote !== undefined) ? String(liveNote) : String((x.d && x.d.note) || '');
    var choiceVal = (liveChoice !== undefined) ? String(liveChoice) : String((x.d && x.d.choice) || '');
    var pseudoRec = { id: x.id, page: pg, pick: choiceVal, note: { value: noteVal }, localEdit: false, lab: null };
    var items = (typeof ansPickRecoverableConflicts === 'function') ? ansPickRecoverableConflicts(pseudoRec, srvDraft, srvAns) : [];
    var panelSig = items.map(function (it) { return it.contentKey + '@' + (it.isSend ? 'S' : 'D'); }).join('|');
    var stRec = OFFBOARD_CONFLICT_RECOVER_STATE[pg + '::' + x.id] || {};
    var suppressed = !!(panelSig && (stRec.dismissedSig === panelSig || stRec.handledSig === panelSig));
    var hasSend = !suppressed && items.some(function (it) { return !!(it && it.isSend); });
    return { srvDraft: srvDraft, items: items, hasSend: hasSend, panelSig: panelSig, suppressed: suppressed, pseudoRec: pseudoRec };
  }
  function ansPaintOffboardConflictRecovery(row, x, pg, ctrl) {
    if (!row || !x || !x.id || !ctrl || !ctrl.ta) return;
    if (typeof draftPageId === 'function' && pg !== draftPageId(ANS_PAGE)) return;
    var meta = offboardConflictInfo(x, pg, ctrl.getChoice ? ctrl.getChoice() : '', ctrl.ta.value);
    var srvDraft = meta.srvDraft;
    var items = meta.items;
    if (!srvDraft || !items.length || meta.suppressed) return;
    var stateKey = pg + '::' + x.id;
    var panelSig = meta.panelSig;
    var pseudoRec = meta.pseudoRec;
    var primary = items[0];
    var hasSend = !!primary.isSend;
    var draftTsMs = Date.parse(String(srvDraft.sub || srvDraft.ts || '')) || 0;
    var curNormNote = typeof draftNormText === 'function' ? draftNormText(ctrl.ta.value) : String(ctrl.ta.value || '').trim();
    var shouldLock = hasSend
      && String(srvDraft.source || '').toLowerCase() !== 'send'
      && (!draftTsMs || !primary.tsMs || primary.tsMs >= draftTsMs)
      && primary.noteLen > curNormNote.length;
    var sendBtn = ctrl.foot && ctrl.foot.querySelector ? (ctrl.foot.querySelector('[data-offboard-send]') || ctrl.foot.querySelector('button')) : null;
    var panel = ansEl('div');
    panel.classList.add('ans-draft-diff');
    panel.setAttribute('data-conflict-recover', '1');
    panel.setAttribute('data-conflict-recover-offboard', '1');
    panel.setAttribute('data-conflict-recover-sig', panelSig);
    if (shouldLock) panel.setAttribute('data-conflict-recover-locked', '1');
    if (shouldLock && sendBtn) {
      var staleNote = curNormNote;
      sendBtn.disabled = true;
      if (sendBtn.setAttribute) sendBtn.setAttribute('aria-disabled', 'true');
      if (row.setAttribute) row.setAttribute('data-stale-draft-locked', '1');
      if (ctrl.tip) ctrl.tip.textContent = '先核对发送失败的原稿，再继续编辑';
      ctrl.ta.addEventListener('input', function () {
        if (!panel.parentNode) return;
        var nextNorm = typeof draftNormText === 'function' ? draftNormText(ctrl.ta.value) : String(ctrl.ta.value || '').trim();
        if (nextNorm === staleNote) {
          sendBtn.disabled = true;
          if (sendBtn.setAttribute) sendBtn.setAttribute('aria-disabled', 'true');
          if (row.setAttribute) row.setAttribute('data-stale-draft-locked', '1');
          return;
        }
        sendBtn.disabled = false;
        if (sendBtn.removeAttribute) sendBtn.removeAttribute('aria-disabled');
        if (row.removeAttribute) row.removeAttribute('data-stale-draft-locked');
        if (ctrl.tip) ctrl.tip.textContent = '草稿未发';
      });
    }
    var head = ansEl('span', shouldLock
      ? '发送失败，完整原稿已保留。较早旧短稿已禁止直接发送，请点下方按钮填回核对后再发送。'
      : (hasSend ? '发送没成功，原稿已保留' : '另有草稿，未发送'));
    head.classList.add('ans-draft-diff-t');
    panel.appendChild(head);
    var applyCandidate = function (cand) {
      var liveNote = typeof draftNormText === 'function' ? draftNormText(ctrl.ta.value) : String(ctrl.ta.value || '').trim();
      var liveVer = { choice: String(ctrl.getChoice ? ctrl.getChoice() : ''), note: liveNote, except: ctrl.getExcept ? ctrl.getExcept() : [] };
      if (ansConflictIsOlderShorter(cand, liveVer, Date.now())) {
        if (ctrl.tip) { ctrl.tip.classList.remove('ans-fail'); ctrl.tip.textContent = '当前编辑框内容更长，未用较短版本覆盖'; }
        return;
      }
      if (ctrl.apply) ctrl.apply(cand.ver);
      if (sendBtn) {
        sendBtn.disabled = false;
        if (sendBtn.removeAttribute) sendBtn.removeAttribute('aria-disabled');
      }
      if (row.removeAttribute) row.removeAttribute('data-stale-draft-locked');
      OFFBOARD_CONFLICT_RECOVER_STATE[stateKey] = { handledSig: panelSig };
      panel.remove();
      if (ctrl.tip) { ctrl.tip.classList.remove('ans-fail'); ctrl.tip.textContent = '已填回编辑框，尚未发送 · 核对后点「保存并发送」'; }
    };
    var makeDismissBtn = function () {
      var dropBtn = ansEl('button', '暂不恢复');
      dropBtn.type = 'button';
      dropBtn.classList.add('ans-draft-diff-drop');
      dropBtn.setAttribute('data-conflict-recover-dismiss', '1');
      dropBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      dropBtn.addEventListener('click', function () {
        OFFBOARD_CONFLICT_RECOVER_STATE[stateKey] = { dismissedSig: panelSig };
        panel.remove();
      });
      return dropBtn;
    };
    var appendCandBlock = function (host, cand, idx, withDismiss) {
      var tag = cand.isSend ? '发送失败' : '未发送草稿';
      var when = cand.rawTs && typeof ansWhen === 'function' ? ansWhen(cand.rawTs, true) : '';
      var bodyText = ansConflictRecoverLabel(pseudoRec, cand.ver);
      var pre = ansEl('pre', '【' + tag + (when ? ' · ' + when : '') + '】\n' + bodyText);
      pre.classList.add('ans-settled-ans-pre');
      pre.setAttribute('data-conflict-recover-item', String(idx));
      host.appendChild(pre);
      var pfoot = ansEl('div');
      pfoot.classList.add('ans-foot');
      var useBtn = ansEl('button', (shouldLock && idx === 0) ? '填回编辑框核对并发送' : '填回编辑框');
      useBtn.type = 'button';
      useBtn.classList.add('ans-draft-diff-use');
      useBtn.setAttribute('data-conflict-recover-fill', String(idx));
      useBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      useBtn.addEventListener('click', function () { applyCandidate(cand); });
      pfoot.appendChild(useBtn);
      if (withDismiss) pfoot.appendChild(makeDismissBtn());
      host.appendChild(pfoot);
    };
    if (hasSend) {
      appendCandBlock(panel, primary, 0, !shouldLock);
      if (items.length > 1) {
        var det = document.createElement('details');
        det.classList.add('ans-settled-ans');
        det.setAttribute('data-conflict-recover-others', '1');
        var sum = document.createElement('summary');
        sum.classList.add('ans-settled-ans-sum');
        sum.textContent = '查看其他版本（' + (items.length - 1) + '）';
        det.appendChild(sum);
        for (var i = 1; i < items.length; i++) appendCandBlock(det, items[i], i, false);
        panel.appendChild(det);
      }
    } else {
      var cdet = document.createElement('details');
      cdet.classList.add('ans-settled-ans');
      cdet.setAttribute('data-conflict-recover-collapsed', '1');
      var csum = document.createElement('summary');
      csum.classList.add('ans-settled-ans-sum');
      csum.textContent = '查看其他版本（' + items.length + '）';
      cdet.appendChild(csum);
      items.forEach(function (cand, idx) { appendCandBlock(cdet, cand, idx, false); });
      panel.appendChild(cdet);
      var cfoot = ansEl('div');
      cfoot.classList.add('ans-foot');
      cfoot.appendChild(makeDismissBtn());
      panel.appendChild(cfoot);
    }
    if (ctrl.foot && ctrl.foot.parentNode === row) row.insertBefore(panel, ctrl.foot);
    else row.appendChild(panel);
  }
  function ansMarkConflict(rec, srv, fromExplicit) {
    var srvChoice = String((srv && srv.choice) || ''), srvNote = String((srv && srv.note) || '').trim();
    var prev = rec.conflict;
    var srvTs = ansStampMs(srv);
    var warnedAt = (prev && prev.srvTs === srvTs && prev.warnedAt) ? prev.warnedAt : Date.now();
    rec.conflict = { srv: srv, srvTs: srvTs, srvSig: ansSig(srvChoice, srvNote), warnedAt: warnedAt, fromExplicit: !!(fromExplicit || (prev && prev.srvTs === srvTs && prev.fromExplicit)) };
    if (typeof draftSet === 'function') draftSet(rec);
    if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
    ansHint(rec, ansConflictMsg(rec, srv), true);
  }
  function ansApplyRemoteMap(map, page, draftsMap) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    var merged = Object.assign({}, map);
    (ANS_CARDS || []).forEach(function (rec) {
      if ((page && rec.page !== page) || (!page && rec.page)) return;
      var curAns = ANS[rec.id], incAns = merged[rec.id];
      var curTs = ansStampMs(curAns), incTs = ansStampMs(incAns);
      if (curAns && (!incAns || (incTs > 0 && curTs > incTs)) && (rec.saving || rec.submitting || rec.localEdit || (rec.baseTs > 0 && curTs >= rec.baseTs && incTs < rec.baseTs))) {
        merged[rec.id] = curAns;
      }
    });
    ansAdopt(merged, page);
    if (draftsMap && typeof draftsMap === 'object' && !Array.isArray(draftsMap) && typeof ansAdoptDrafts === 'function') {
      var mergedDrafts = Object.assign({}, draftsMap);
      (ANS_CARDS || []).forEach(function (rec) {
        if ((page && rec.page !== page) || (!page && rec.page)) return;
        var curDraft = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
        var incDraft = mergedDrafts[rec.id];
        var curDTs = Math.max(ansStampMs(curDraft), rec.draftTsRaw ? ansStampMs({ ts: rec.draftTsRaw }) : 0);
        var incDTs = ansStampMs(incDraft);
        if (curDraft && (!incDraft || (incDTs > 0 && curDTs > incDTs)) && (rec.saving || rec.submitting || rec.localEdit || (curDTs > 0 && incDTs < curDTs))) {
          mergedDrafts[rec.id] = curDraft;
        } else if (!curDraft && incDraft && curDTs > 0 && incDTs > 0 && incDTs < curDTs) {
          delete mergedDrafts[rec.id];
        }
      });
      ansAdoptDrafts(mergedDrafts, page);
    }
    (ANS_CARDS || []).forEach(function (rec) {
      if ((page && rec.page !== page) || (!page && rec.page)) return;
      if (typeof ansCardIdentityOk === 'function' && !ansCardIdentityOk(rec)) return;
      var srv = ANS[rec.id];
      var srvDraft = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
      var domNote = rec.note ? rec.note.value.trim() : '';
      var domChoice = rec.pick || '';
      var watchCleared = false;
      if (rec.watchRestored && (rec.localRev || 0) === (rec.watchRestoredRev || 0)) {
        var watchTarget = srvDraft || srv;
        var watchSameAsSrv = !watchTarget || (typeof draftVersionsMatch === 'function' && draftVersionsMatch({ choice: domChoice, note: domNote, except: (rec.small && typeof smallExcept === 'function') ? smallExcept(rec) : [] }, watchTarget, false));
        rec.watchRestored = false;
        if (watchSameAsSrv) {
          rec.localEdit = false;
          rec.draftNeedsClick = false;
          watchCleared = true;
        }
      }
      var refChoice = srvDraft ? String(srvDraft.choice || '') : (rec.baseChoice || '');
      var refNote = srvDraft ? String(srvDraft.note || '').trim() : (rec.baseNote || '');
      var unverifiedPreloadDom = !watchCleared && !rec.baseLoaded && !rec.localEdit && !rec.saving && !rec.submitting && !rec.clearDraft && !(rec.localRev > 0) && document.activeElement !== rec.note && !!(domNote || domChoice);
      if (unverifiedPreloadDom) {
        var srvRef = srvDraft || srv;
        var sameAsSrvRef = !!(srvRef && typeof draftVersionsMatch === 'function' && draftVersionsMatch({ choice: domChoice, note: domNote, except: [] }, srvRef, false));
        if (!sameAsSrvRef && typeof ansPaintMismatchNotice === 'function') {
          ansPaintMismatchNotice(rec, { kind: 'unverified_dom', cardQ: rec.q, choice: domChoice, note: domNote });
        }
      }
      var hasUnsyncedDom = (watchCleared || unverifiedPreloadDom) ? false : (rec.baseLoaded
        ? (domNote !== refNote || domChoice !== refChoice)
        : !!(domNote || domChoice));
      var editing = !!rec.localEdit || !!rec.saving || !!rec.submitting || !!rec.clearDraft || hasUnsyncedDom || (document.activeElement === rec.note && domNote !== refNote);
      if (hasUnsyncedDom && !rec.localEdit) {
        rec.localEdit = true;
        if (typeof draftSet === 'function') draftSet(rec);
      }
      if (editing && ansIsRemoteConflict(rec, srv)) {
        ansMarkConflict(rec, srv);
        return;
      }
      if (editing && typeof ansIsDraftConflict === 'function' && ansIsDraftConflict(rec, srvDraft, domChoice, domNote)) {
        ansMarkConflict(rec, srvDraft);
        return;
      }
      if (!editing) {
        rec.conflict = null;
        if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
        if (!srv && !srvDraft && typeof draftWatchDrop === 'function') draftWatchDrop(rec.id, rec.page);
        ansBaseSync(rec, srv);
      }
      ansPaintCard(rec, editing);
    });
  }
  function ansSave(rec, explicit, mode, keep) {   // mode: 'draft' | 'queue' | 'send' | 'discard' (兼容旧 bool 参数)
    rec.dirtyAt = 0;                                               // 1115 C8:任何一次存都重新起算持续输入的保存时限
    var intent = (mode === 'draft' || mode === 'queue' || mode === 'send' || mode === 'discard')
      ? mode
      : (mode === true ? 'send' : (keep === true ? 'queue' : 'draft'));
    if (intent === 'discard') return ansDiscardDraft(rec);
    if (rec.staleDraftLocked && (intent === 'send' || intent === 'queue' || !explicit)) {
      if (intent === 'send' || intent === 'queue') ansHint(rec, '较早旧短稿已禁止直接发送，请先点上方「填回编辑框核对并发送」', true);
      return Promise.resolve(false);
    }
    if (rec.draftNeedsClick && !explicit) return;
    if (!explicit && rec.submitting) return rec.saving || Promise.resolve(true);
    if (explicit) rec.draftNeedsClick = false;
    // 否过撤回在途时顺带保存旧框：切后台或失焦会把刚撤回的回答写回来。
    if (rec.clearDraft && !rec.localEdit && !explicit) return rec.clearDraft;
    var curAnsMap = (typeof ANS === 'object' && ANS) ? ANS : {};
    var curDraftMap = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS : {};
    var choice = rec.pick || '', note = rec.note.value.trim();
    var exc = rec.small ? smallExcept(rec) : null;
    if (!choice && !note && !(exc && exc.length)) {
      var old = curAnsMap[rec.id], oldDraft = curDraftMap[rec.id];
      if (rec.clearDraft) return rec.clearDraft;
      if (rec.localEdit && (oldDraft || rec.draftTsRaw)) return ansDiscardDraft(rec, true);
      if (old) ansHint(rec, '空的没记;想收回已发内容点上面的「撤回」');
      rec.localEdit = false;
      rec.queued = false; rec.queuedSig = null;
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      return;
    }
    var isSend = (intent === 'send');
    var isQueue = (intent === 'queue');
    var sig = ansSig(choice, note) + (exc ? smallSig(exc) : '');   // 1116 小修卡:打回的几件也算内容
    if (!explicit && sig === rec.skip) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      rec.localEdit = true;
      rec.sent = null;
      rec.lastSaveFailed = true;
      if (typeof draftSet === 'function') draftSet(rec);
      ansPaintOpts(rec);
      ansHint(rec, '发送失败：当前离线，草稿已留在本地（未发送），联网后点「保存并发送」', true);
      return Promise.resolve(false);
    }
    var localVer = { choice: choice, note: note, except: exc || [] };
    var knownSrv = curAnsMap[rec.id];
    var knownPrior = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
    if (knownSrv && (knownSrv.copied || (isSend && typeof ansSubbed === 'function' && ansSubbed(knownSrv)) || (!isSend && typeof ansSubbed === 'function' && ansSubbed(knownSrv))) && typeof draftVersionsMatch === 'function' && draftVersionsMatch(localVer, knownSrv, false)) {
      rec.conflict = null;
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      if (typeof ansBaseSync === 'function') ansBaseSync(rec, knownSrv);
      rec.sent = sig;
      if (typeof ansSubbed === 'function' && ansSubbed(knownSrv)) rec.subSig = sig;
      rec.queued = false; rec.queuedSig = null; rec.draftTsRaw = '';
      rec.localEdit = false;
      draftDrop(rec.id, note, rec.page, choice, exc);
      ansPaintCard(rec, false);
      ansHint(rec, knownSrv.copied ? '同版本已被这条线收过，不重复提交' : '同版本已发送，不重复发送');
      ansRefresh();
      return Promise.resolve(true);
    }
    if (knownPrior && typeof draftVersionsMatch === 'function' && draftVersionsMatch(localVer, knownPrior, false)) {
      rec.conflict = null;
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      if (typeof ansBaseSync === 'function') ansBaseSync(rec, knownPrior);
      rec.sent = sig; rec.subSig = sig;
      rec.queued = false; rec.queuedSig = null; rec.draftTsRaw = '';
      rec.localEdit = false;
      draftDrop(rec.id, note, rec.page, choice, exc);
      ansPaintCard(rec, false);
      ansHint(rec, '同版本已被这条线收过，不重复提交');
      ansRefresh();
      return Promise.resolve(true);
    }
    if (rec.saving && rec.savingSig === sig && rec.savingIntent === intent) {
      return rec.saving;
    }
    if (sig === rec.sent && rec.subSig === sig && !rec.conflict && !rec.lastSaveFailed) {
      if (!rec.saving) {
        rec.localEdit = false; rec.queued = false; rec.queuedSig = null;
        rec.lastSaveFailed = false; rec.retryInput = null;
        draftDrop(rec.id, note, rec.page, choice, exc);
        ansPaintCard(rec, false);
        if (rec.lateFollowup && rec.lateFollowup.sig === sig && rec.lateFollowup.receipt) {
          ansHint(rec, '已发送 ' + ansWhen(rec.lateFollowup.ts, true) + ' · 补充已送达' + '（同版已收，未重复提交）');
        } else if (isSend) {
          ansHint(rec, '同版本已发送，不重复发送');
        }
      }
      return rec.saving || Promise.resolve(true);
    }
    if (!isSend && !isQueue && rec.draftSig === sig && !rec.queued && rec.draftTsRaw && !explicit) {
      return rec.saving || Promise.resolve(true);
    }
    if (rec.conflict && !explicit) {
      if (typeof ansPaintConflict === 'function' && (!rec.cd || !rec.cd.querySelector('.ans-draft-diff[data-conflict-panel]'))) ansPaintConflict(rec);
      ansHint(rec, ansConflictMsg(rec, rec.conflict.srv), true);
      return Promise.resolve('conflict');
    }
    if (typeof ansBumpWriteEpoch === 'function') ansBumpWriteEpoch(rec.page);
    var saveRev = rec.localRev || 0;
    var saveDraftGen = rec.draftGen || 0;
    var preflight = (typeof HTTP !== 'undefined' && HTTP && typeof ansIsRemoteConflict === 'function')
      ? fetch('/_answers?page=' + encodeURIComponent(rec.page || ANS_PAGE), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; })
      : Promise.resolve(null);
    var saving = preflight.then(function (j) {
      if (!isSend && (rec.saving !== saving || (rec.localRev || 0) !== saveRev)) return true;
      var srv = (j && j.answers && typeof j.answers === 'object' && !Array.isArray(j.answers)) ? j.answers[rec.id] : curAnsMap[rec.id];
      if (j && j.drafts && typeof j.drafts === 'object' && !Array.isArray(j.drafts) && typeof ansAdoptDrafts === 'function') {
        var pfDrafts = Object.assign({}, j.drafts);
        var curD = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
        var incD = pfDrafts[rec.id];
        var curDMs = Math.max(ansStampMs(curD), rec.draftTsRaw ? ansStampMs({ ts: rec.draftTsRaw }) : 0);
        var incDMs = ansStampMs(incD);
        if (curD && (!incD || (incDMs > 0 && curDMs > incDMs))) pfDrafts[rec.id] = curD;
        ansAdoptDrafts(pfDrafts, rec.page);
      }
      var minTsMs = 0;
      if (srv && (srv.copied || (isSend && typeof ansSubbed === 'function' && ansSubbed(srv))) && typeof draftVersionsMatch === 'function' && draftVersionsMatch(localVer, srv, false)) {
        if (j && j.answers) ansAdopt(j.answers, rec.page);
        rec.conflict = null;
        if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
        if (typeof ansBaseSync === 'function') ansBaseSync(rec, srv);
        rec.sent = sig;
        if (typeof ansSubbed === 'function' && ansSubbed(srv)) rec.subSig = sig;
        rec.queued = false; rec.queuedSig = null; rec.draftTsRaw = '';
        rec.localEdit = false;
        draftDrop(rec.id, note, rec.page, choice, exc);
        ansPaintCard(rec, false);
        ansHint(rec, srv.copied ? '同版本已被这条线收过，不重复提交' : '同版本已发送，不重复发送');
        ansRefresh();
        return true;
      }
      if (srv && typeof ansIsRemoteConflict === 'function' && ansIsRemoteConflict(rec, srv)) {
        var srvTs = typeof ansStampMs === 'function' ? ansStampMs(srv) : 0;
        var canConfirm = !!(explicit && rec.conflict && rec.conflict.srvTs === srvTs && (rec.conflict.fromExplicit || (Date.now() - (rec.conflict.warnedAt || 0) >= 600)));
        if (!canConfirm) {
          if (j && j.answers) ansAdopt(j.answers, rec.page);
          if (typeof ansMarkConflict === 'function') ansMarkConflict(rec, srv, !!explicit);
          rec.sent = null;
          ansRefresh();
          return 'conflict';
        }
        minTsMs = srvTs + 1000;
      }
      rec.conflict = null;
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      rec.skip = null;
      var ts = ansNow(minTsMs);
      var prevDraftTs = rec.draftTsRaw || '';
      var body = {
        id: rec.id,
        q: rec.q,
        choice: choice,
        note: note,
        ts: ts,
        base_ts: rec.baseLoaded ? (rec.baseTsRaw || '') : '',
        draft_ts: prevDraftTs,
        intent: intent
      };
      if (exc) body.except = exc;                                    // 1116 小修卡:每次都带(空的也带 —— 伺服没带就留上次的,撤掉的打回会复活)
      if (Array.isArray(rec.attachments) && rec.attachments.length) body.attachments = rec.attachments.slice();
      if (isSend) { body.sub = ts; if (explicit) body.explicit_submit = true; }
      else if (typeof ansRecordOwnDraft === 'function') ansRecordOwnDraft(rec, ts, sig);
      var refreshLockTs = function (b) {
        if (rec.baseLoaded) b.base_ts = rec.baseTsRaw || '';
        if ((rec.draftGen || 0) === saveDraftGen) {
          var liveDraft = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
          if (liveDraft && liveDraft.ts && typeof ansIsOwnDraft === 'function' && ansIsOwnDraft(rec, liveDraft)) {
            ansSyncDraftTs(rec, liveDraft.ts);
          }
          b.draft_ts = rec.draftTsRaw || '';
        }
      };
      var reqResp = null;
      return ansPost(body, rec.page, refreshLockTs, function (resp) { reqResp = resp; }).then(function (map) {   // 1110 子线投影:投影卡记在子板名下(rec.page);本板的卡 rec.page 为空 = 本板
      var typing = (document.activeElement === rec.note), draft = rec.note.value;
      var answer = map && map[rec.id];
      var lateFuReceipt = (isSend && typeof ansLateFollowupReceipt === 'function') ? ansLateFollowupReceipt(reqResp) : null;
      var lateFuAccepted = !!lateFuReceipt;
      var answerMatchesSend = !!(answer && (typeof ansSubbed !== 'function' || ansSubbed(answer)) && (!answer.copied || (typeof draftVersionsMatch === 'function' ? draftVersionsMatch(localVer, answer, false) : (String(answer.choice || '') === choice && String(answer.note || '').trim() === note))));
      var postFailed = !map || (isSend && !lateFuAccepted && ((reqResp && reqResp.late_followup) || !answerMatchesSend));
      if (postFailed) {
        // 失败不清 draft_ts，保留本地草稿与输入，绝不静默丢字。
        var lastResp = reqResp || ((typeof ANS_LAST_RESP === 'object' && ANS_LAST_RESP) ? ANS_LAST_RESP[rec.page || ANS_PAGE] : null);
        if (lastResp && (lastResp._httpStatus === 409 || lastResp.conflict)) {
          var confSrv = lastResp.current || (lastResp.answers && lastResp.answers[rec.id]) || null;
          if (!isSend && confSrv && typeof ansIsOwnDraft === 'function' && ansIsOwnDraft(rec, confSrv)) {
            if (typeof ansSyncDraftTs === 'function') ansSyncDraftTs(rec, confSrv.ts);
            if (typeof draftSet === 'function') draftSet(rec);
            return true;
          }
          if (confSrv && typeof ansMarkConflict === 'function') ansMarkConflict(rec, confSrv, !!explicit);
          rec.localEdit = true;
          if ((rec.localRev || 0) === saveRev) rec.pick = choice;
          rec.note.value = draft; rec.lastNoteVal = draft; rec.sent = null; rec.skip = null; rec.subSig = null;
          if (typeof draftSet === 'function') draftSet(rec);
          ansPaintOpts(rec);
          if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
          if (!confSrv) {
            var confErr = lastResp.error || (lastResp.late_followup && lastResp.late_followup.error) || '检测到更新的版本，本次未覆盖，草稿已保留';
            ansHint(rec, confErr, true);
          }
          return 'conflict';
        }
        rec.localEdit = true;
        rec.lastSaveFailed = true;
        ansPaintCard(rec, true);
        if ((rec.localRev || 0) === saveRev) rec.pick = choice;
        rec.note.value = draft; rec.lastNoteVal = draft; rec.sent = null; rec.skip = null; rec.subSig = null;
        if (typeof draftSet === 'function') draftSet(rec);
        ansPaintOpts(rec);
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        if (rec.submitting) {
          rec.retryInput = { pick: rec.pick, note: draft };
        }
        var failErr = isSend && (!lastResp || (lastResp.late_followup && lastResp.late_followup.delivery_status === 'unknown')) ? '送达状态待核对，草稿已保留，请勿重复发送' : '';
        ansHint(rec, failErr || (isSend ? '发送失败：没发出去，草稿已保留（未发送），点「保存并发送」重试' : (isQueue ? '加入旧待发失败，草稿已保留（未发送）' : '草稿同步失败（已留本地，未发送）')), true);
        return false;
      }
      rec.lastSaveFailed = false;
      rec.retryInput = null;
      rec.submitError = '';
      rec.submitRetry = null;
      rec.conflict = null;
      rec.watchRestored = false;
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      var unchangedSinceSend = (rec.saving === saving && (rec.localRev || 0) === saveRev && (rec.pick || '') === choice && draft.trim() === note);
      var handoffTail = (typeof PANE_HANDOFF !== 'undefined' && PANE_HANDOFF && PANE_HANDOFF.to_title) ? ' · 答复已送到这块板,由 ' + PANE_HANDOFF.to_title + ' 处理' : '';
      if (isSend) {
        if (lateFuAccepted) {
          var isDupLateFu = !!(lateFuReceipt.duplicate || lateFuReceipt.already_received || (reqResp && reqResp.duplicate));
          rec.lateFollowup = { sig: sig, ts: ts, choice: choice, note: note, receipt: lateFuReceipt, duplicate: isDupLateFu };
        } else {
          rec.lateFollowup = null;
        }
        if (typeof ansBaseSync === 'function' && (!lateFuAccepted || answer)) ansBaseSync(rec, answer);
        ansAdopt(map, rec.page); ANS_JUST = null;
        if (typeof ANS_SESSION_SENT === 'object' && ANS_SESSION_SENT) ANS_SESSION_SENT[rec.id] = 1;
        rec.sent = sig; rec.subSig = sig;
        rec.draftGen = (rec.draftGen || 0) + 1;
        rec.draftTsRaw = '';
        rec.draftSig = null;
        if (unchangedSinceSend) {
          if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) delete ANS_DRAFTS[rec.id];
          if (rec.page && typeof ANS_DRAFTS_P === 'object' && ANS_DRAFTS_P && ANS_DRAFTS_P[rec.page]) delete ANS_DRAFTS_P[rec.page][rec.id];
          else if (typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN) delete ANS_DRAFTS_OWN[rec.id];
          rec.localEdit = false;
          rec.queued = false; rec.queuedSig = null;
          rec.draftStorageFailure = false;
          rec.autoOther = false;
        }
        if (typeof draftMarkSaved === 'function') draftMarkSaved(rec, choice, note, exc, ts);
        if (typeof paintOnBoardDraftDiff === 'function') paintOnBoardDraftDiff(rec, null, rec.page);
        draftDrop(rec.id, note, rec.page, choice, exc);            // 服务端确认正式发送了同一份内容才清本地备份
        if (!unchangedSinceSend && typeof draftSet === 'function') draftSet(rec);
        if (rec.lq) {
          rec.linkDraft = { id: rec.lq, choice: choice || LINK_OTHER, note: note, ts: ts };
          if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') ansSubmitState(rec, false);
          if (!rec.submitting) ansSaveLink(rec).then(function (ok) {
            if (!ok) ansHint(rec, '方案页 ' + rec.lpage + ' 没存上 · 点右下角重交', true);
            if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') ansSubmitState(rec, false);
            ansRefresh();
          });
        } else if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') {
          ansSubmitState(rec, false);
        }
        ansPaintCard(rec, typing || rec.localEdit || lateFuAccepted);
        if (lateFuAccepted) {
          var lfDupPart = (lateFuReceipt.duplicate || lateFuReceipt.already_received || (reqResp && reqResp.duplicate)) ? '（同版已收，未重复提交）' : '';
          ansHint(rec, '补充已送达' + lfDupPart + handoffTail);
        } else if (handoffTail) {
          ansHint(rec, '已发送 ' + ansWhen(ts, true) + '（尚未接手）' + handoffTail);
        } else {
          ansHint(rec, '');
        }
      } else {
        // draft / queue：绝不写入正式 answers，仅更新草稿与入批状态；期间已有新编辑时也要同步自身 draftTsRaw 防止后续自发 409 或轮询误报，但不覆盖新输入与提示
        var srvDraftNow = (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ? ANS_DRAFTS[rec.id] : null;
        var savedDraftTs = String((srvDraftNow && srvDraftNow.ts) || ts);
        if (typeof ansRecordOwnDraft === 'function') {
          ansRecordOwnDraft(rec, ts, sig);
          ansRecordOwnDraft(rec, savedDraftTs, sig);
        }
        if ((rec.draftGen || 0) === saveDraftGen) {
          if (typeof ansSyncDraftTs === 'function') ansSyncDraftTs(rec, savedDraftTs);
          else rec.draftTsRaw = savedDraftTs;
          if (typeof draftSet === 'function') draftSet(rec);
        }
        if (rec.saving !== saving || (rec.localRev || 0) !== saveRev) return true;
        if (map && Object.keys(map).length) ansAdopt(map, rec.page);
        if (!srvDraftNow) {
          var fallbackDraft = { id: rec.id, q: rec.q, choice: choice, note: note, ts: ts, base_ts: body.base_ts, queued: isQueue };
          if (exc) fallbackDraft.except = exc;
          if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) ANS_DRAFTS[rec.id] = fallbackDraft;
          if (rec.page && typeof ANS_DRAFTS_P === 'object' && ANS_DRAFTS_P) { (ANS_DRAFTS_P[rec.page] = ANS_DRAFTS_P[rec.page] || {})[rec.id] = fallbackDraft; }
          else if (typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN) ANS_DRAFTS_OWN[rec.id] = fallbackDraft;
          srvDraftNow = fallbackDraft;
        }
        rec.draftSig = sig;
        if (unchangedSinceSend) {
          rec.localEdit = false;
          rec.draftStorageFailure = false;
          if (isQueue) {
            rec.queued = true;
            rec.queuedSig = sig;
            rec.autoOther = false;
          } else {
            rec.queued = false;
            rec.queuedSig = null;
          }
        }
        if (typeof draftSet === 'function') draftSet(rec);
        if (typeof paintOnBoardDraftDiff === 'function') paintOnBoardDraftDiff(rec, null, rec.page);
        ansPaintCard(rec, typing || rec.localEdit);
        ansHint(rec, (isQueue
          ? '旧待发（未发送）' + ansWhen(ts, true) + ' · 点右下角发'
          : '草稿未发 ' + ansWhen(ts, true) + ' · 点左钮发送') + handoffTail);
      }
      if (!choice && rec.opts.length && rec.cd.getAttribute('data-ask-to') && ansSaysSend(note)) {
        var go = null; rec.opts.forEach(function (o) { if (!go && /发/.test(o.title) && !/再改|别发|不发/.test(o.title)) go = o.title; });
        if (go) ansHint(rec, '你写的像是同意发,但选的是「其他」—— 这样这条稿子不会照原文发出去。要发就点上面的「' + go + '」', true);
      }
      ansRefresh();
      return true;
      });
    }).finally(function () { if (rec.saving === saving) { rec.saving = null; rec.savingSig = null; rec.savingIntent = null; } });
    rec.saving = saving; rec.savingSig = sig; rec.savingIntent = intent;
    return saving;
  }
  function ansDiscardDraft(rec, silent) {
    clearTimeout(rec.tm);
    if (rec.clearDraft) return rec.clearDraft;
    var prevDraftTs = rec.draftTsRaw || '';
    rec.localRev = (rec.localRev || 0) + 1;
    var body = {
      id: rec.id,
      q: rec.q,
      choice: '',
      note: '',
      ts: ansNow(),
      base_ts: rec.baseLoaded ? (rec.baseTsRaw || '') : '',
      draft_ts: prevDraftTs,
      intent: 'discard'
    };
    rec.clearDraft = ansPost(body, rec.page).then(function (map) {
      if (!map) {
        // 失败不清 draft_ts
        ansHint(rec, ANS_FAIL, true);
        return false;
      }
      rec.queued = false; rec.queuedSig = null;
      rec.draftGen = (rec.draftGen || 0) + 1;
      rec.draftTsRaw = ''; rec.draftSig = null;
      rec.localEdit = false; rec.draftNeedsClick = false; rec.conflict = null;
      if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) delete ANS_DRAFTS[rec.id];
      if (rec.page && typeof ANS_DRAFTS_P === 'object' && ANS_DRAFTS_P && ANS_DRAFTS_P[rec.page]) delete ANS_DRAFTS_P[rec.page][rec.id];
      else if (typeof ANS_DRAFTS_OWN === 'object' && ANS_DRAFTS_OWN) delete ANS_DRAFTS_OWN[rec.id];
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      if (map && Object.keys(map).length) ansAdopt(map, rec.page);
      draftDrop(rec.id, undefined, rec.page);
      ansPaintCard(rec, false);
      ansHint(rec, silent ? '' : '已丢弃未发草稿');
      ansRefresh();
      return true;
    }).finally(function () { rec.clearDraft = null; });
    return rec.clearDraft;
  }
  function ansUndo(rec, onlyDraft) {
    clearTimeout(rec.tm);
    if (rec.clearDraft) return rec.clearDraft;
    rec.localEdit = false;
    rec.localRev = (rec.localRev || 0) + 1;
    rec.draftNeedsClick = false;
    rec.queued = false; rec.queuedSig = null;
    rec.sent = null;                                            // 否过沿用旧签名：清空请求排队时，他可能重新输入同样的内容
    // 否过自动清空时照搬手动撤回：它会一并撤掉已经交过的方案页回答。
    if (rec.lq && (!onlyDraft || !ansSubbed(ANS_LINK[rec.id]))) {
      delete ANS_LINK[rec.id]; ansPost({ id: rec.lq, clear: true }, rec.lpage);
    }
    rec.clearDraft = ansPost({ id: rec.id, clear: true, intent: 'discard', base_ts: rec.baseLoaded ? (rec.baseTsRaw || '') : '', draft_ts: rec.draftTsRaw || '' }, rec.page).then(function (map) {
      if (!map) { rec.localEdit = true; ansHint(rec, ANS_FAIL, true); return false; }
      rec.linkDraft = null; rec.submitError = ''; rec.submitRetry = null; rec.retryInput = null; rec.conflict = null;
      rec.draftGen = (rec.draftGen || 0) + 1;
      rec.draftTsRaw = ''; rec.draftSig = null;
      if (typeof ANS_DRAFTS === 'object' && ANS_DRAFTS) delete ANS_DRAFTS[rec.id];
      if (typeof ansPaintConflict === 'function') ansPaintConflict(rec);
      if (typeof ansBaseSync === 'function') ansBaseSync(rec, null);
      if (typeof window !== 'undefined' && typeof ansSubmitState === 'function') ansSubmitState(rec, false);
      ansAdopt(map, rec.page); ANS_JUST = null;   // 撤回之后剪贴板里那段已经不准了 ⇒ 板顶不再写「已复制 N 件」
      if (typeof ANS_SESSION_SENT === 'object' && ANS_SESSION_SENT) delete ANS_SESSION_SENT[rec.id];
      if (typeof draftWatchDrop === 'function') draftWatchDrop(rec.id, rec.page);
      var left = rec.note.value.trim();
      if (!left) { rec.pick = undefined; rec.autoOther = false; }
      if (!onlyDraft && (left || rec.pick)) {
        rec.localEdit = true;
        rec.draftNeedsClick = true;
        if (typeof draftSet === 'function') draftSet(rec);
      } else if (!rec.localEdit) {
        draftDrop(rec.id, undefined, rec.page);                  // 清空请求在途时新打的字仍要留着
      }
      ansPaintCard(rec, true);
      ansHint(rec, left ? '已撤回(框里的字已留在本地草稿,未再交)' : '已撤回');
      ansRefresh();
      return true;
    }).finally(function () { rec.clearDraft = null; });
    return rec.clearDraft;
  }
  function ansSyncAutoOther(rec) {
    if (!rec || !rec.other || !rec.opts || !rec.opts.length || ansIsAccept(rec)) return false;
    var hasText = !!(rec.note && rec.note.value.trim());
    if (hasText) {
      if (rec.pick === undefined || rec.pick === null) {
        rec.pick = '';
        rec.autoOther = true;
        ansPaintOpts(rec);
        return true;
      }
      return false;
    }
    if (rec.autoOther && rec.pick === '') {
      rec.pick = undefined;
      rec.autoOther = false;
      ansPaintOpts(rec);
      return true;
    }
    return false;
  }
  function ansPick(rec, title) {
    var prevPick = rec.pick;
    rec.pick = title;
    if (!rec.conflict && !rec.lastSaveFailed && typeof ansIsExactSent === 'function' && ansIsExactSent(rec)) {
      rec.localEdit = false;
      rec.autoOther = false;
      rec.queued = false;
      rec.queuedSig = null;
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      try { ansZoneHead(); } catch (e) {}
      try { paintToc(); } catch (e) {}
      try { ansFab(); } catch (e) {}
      if (rec.lateFollowup && rec.lateFollowup.receipt && typeof ansCurSig === 'function' && ansCurSig(rec) === rec.lateFollowup.sig) {
        ansHint(rec, '已发送 ' + ansWhen(rec.lateFollowup.ts, true) + ' · 补充已送达（同版已收，未重复提交）');
      } else {
        var efPick = (typeof ansEff === 'function') ? ansEff(rec) : null;
        var aPick = (efPick && efPick.a) || ((typeof ANS === 'object' && ANS) ? ANS[rec.id] : null);
        var pPick = (typeof ansPagePriorRec === 'function') ? ansPagePriorRec(rec) : null;
        ansHint(rec, ((aPick && aPick.copied) || pPick) ? '同版本已被这条线收过，不重复提交' : '同版本已发送，不重复发送');
      }
      return Promise.resolve(true);
    }
    rec.pick = prevPick;
    rec.localEdit = true;                                        // 否过只追踪文本输入：选项本身也是未交输入
    rec.localRev = (rec.localRev || 0) + 1;
    rec.lastSaveFailed = false;
    rec.autoOther = false;
    rec.pick = title;
    // 改动选项即退出批次，且选择本身绝不自动发送（仅存草稿）
    rec.queued = false;
    rec.queuedSig = null;
    if (typeof draftSet === 'function') draftSet(rec);
    if (rec.conflict && typeof ansPaintConflict === 'function') ansPaintConflict(rec);
    ansPaintOpts(rec);
    if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
    try { ansZoneHead(); } catch (e) {}
    try { paintToc(); } catch (e) {}
    try { ansFab(); } catch (e) {}
    if (title === '') {
      try { rec.note.focus(); } catch (e) {}
      if (!rec.note.value.trim()) { ansHint(rec, '草稿未发送 · 写完点左钮发送'); return; }
    }
    if (!ansIsExactSent(rec)) ansHint(rec, '草稿未发送 · 点左钮发送');
    return ansSave(rec, false, 'draft');
  }
  function ansWireOpt(rec, el, title) {
    el.classList.add('ans-opt');
    el.setAttribute('role', 'radio'); el.setAttribute('tabindex', '0'); el.setAttribute('aria-checked', 'false');
    function findOpt() {
      if (!Array.isArray(rec.opts)) return null;
      for (var i = 0; i < rec.opts.length; i++) {
        if (rec.opts[i] && rec.opts[i].el === el) return rec.opts[i];
      }
      return null;
    }
    el.addEventListener('mousedown', function () {
      if (title !== '') {
        var optObj = findOpt();
        el._directPassArmed = !!(el.getAttribute('data-direct-pass') === '1' && typeof ansCanDirectPass === 'function' && ansCanDirectPass(rec, optObj));
      }
    });
    el.addEventListener('click', function () {
      if (rec.staleDraftLocked) return;
      if (title !== '') {
        var optObj = findOpt();
        var armed = (el._directPassArmed !== undefined) ? el._directPassArmed : (el.getAttribute('data-direct-pass') === '1');
        el._directPassArmed = undefined;
        if (rec.directPassing && (armed || el.getAttribute('data-direct-pass') === '1' || (optObj && typeof ansDirectOptKind === 'function' && ansDirectOptKind(rec, optObj)))) return;
        if (armed && el.getAttribute('data-direct-pass') === '1' && typeof ansCanDirectPass === 'function' && ansCanDirectPass(rec, optObj)) {
          ansDirectPass(rec, el, title);
          return;
        }
      }
      ansPick(rec, title);
    });
    el.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (rec.staleDraftLocked) return;
        var optObj = findOpt();
        if (title !== '' && el.getAttribute('data-direct-pass') === '1' && typeof ansCanDirectPass === 'function' && ansCanDirectPass(rec, optObj)) {
          ansDirectPass(rec, el, title);
          return;
        }
        ansPick(rec, title);
      }
    });
  }
  // 1113 夜负责人(经示例-基建 #e4f1):「做到哪里面是一大坨字……里面还有两句话是重复的」
  //   ⇒ 「做到哪」按句拆:和「看什么」/ 问题里重复的句子去掉;只露第一句,其余折进「展开」。
  //   根因(实测):长段文字在板上被折成「前一截(.tame-sum)+ 展开 + 全文(.tame-full)」,直接取 textContent 会把前一截和全文都读进来 ⇒ 同一段出现两遍。
  function acceptPlain(el) { if (!el) return ''; var c = el.cloneNode(true); Array.prototype.forEach.call(c.querySelectorAll('.tame-sum, .tame-more'), function (n) { n.parentNode.removeChild(n); }); return c.textContent || ''; }
  function acceptSents(t) { return String(t || '').split(/(?<=[。；;！？!?])\s*|\n+/).map(function (x) { return x.replace(/^做到哪[:：]\s*/, '').trim(); }).filter(Boolean); }
  function acceptNorm(t) { return String(t || '').replace(/[\s,，。.;；:：、!！?？「」『』“”"'()（）\[\]【】→⇒…-]/g, ''); }
  function acceptDoingNode(doing, check, q) {
    var seen = acceptNorm(check) + '|' + acceptNorm(q);
    var steps = acceptSents(String(check || '').replace(/\s*(?:→|->|⇒)\s*/g, '\n')).map(acceptNorm).filter(function (x) { return x.length >= 8; });
    var out = [], kept = {};
    acceptSents(doing).forEach(function (s) {
      var n = acceptNorm(s);
      if (!n || kept[n]) return;                                         // 自己里头重复的
      if (n.length >= 8 && seen.indexOf(n) >= 0) return;                 // 整句已在「看什么」/ 问题里
      if (steps.some(function (st) { return n.indexOf(st) >= 0 && st.length >= n.length * 0.6; })) return;   // 这句基本就是「看什么」里的某一步
      kept[n] = 1; out.push(s);
    });
    if (!out.length) return null;
    // 1113 夜负责人看了第一版:「点个展开只是把后面的话显示出来……或者给我分个段……一眼扫过去就知道」
    //   ⇒ 一句一条,不截半句;最多露 SHOW 条,「还有 N 条」里只放剩下的,⛔ 不再把前面的重写一遍。
    var SHOW = 4;   // 依据: 负责人 11-13 23:3x「一眼扫过去」;卡上四行内扫得完
    var wrap = document.createElement('div');
    function list(arr) { var ul = document.createElement('ul'); ul.className = 'accept-pts'; arr.forEach(function (x) { var li = document.createElement('li'); li.textContent = x; ul.appendChild(li); }); return ul; }
    wrap.appendChild(list(out.slice(0, SHOW)));
    if (out.length > SHOW) {
      var dt = document.createElement('details'); dt.className = 'more';
      var sm = document.createElement('summary'); sm.textContent = '还有 ' + (out.length - SHOW) + ' 条'; dt.appendChild(sm);
      dt.appendChild(list(out.slice(SHOW)));
      wrap.appendChild(dt);
    }
    return wrap;
  }
  // 1113 夜负责人(经示例-基建【急】):「语音转文字输入的过程中啊，我想往上拖，它就会自动弹回这个输入框这里」
  //   输入法每往框里写一次,浏览器就把光标滚回眼前(原生行为,拦不住);手打时停手就不拽,语音转文字一直在写就一直拽。
  //   ⇒ 光标在框里、框的原位滚出屏外时,把这一块(框 + 记下)钉在屏幕底部,原位留同高空位;光标始终在屏上,浏览器就不滚整页。
  //     原位回到屏内 / 失焦 ⇒ 放回原处;右下角「交给这条线」跟着抬高。⛔ 别改成一聚焦就钉底(框会从眼前跳走)。
  function ansDockWire(rec, box) {
    var ph = null;
    function place() { if (!ph) return; var r = ph.getBoundingClientRect(); box.style.left = Math.max(8, Math.round(r.left)) + 'px'; box.style.width = Math.round(Math.min(r.width, window.innerWidth - 16)) + 'px'; }
    function fab() { if (ANS_FAB) ANS_FAB.style.bottom = ph ? (Math.round(box.getBoundingClientRect().height) + 16) + 'px' : ''; }
    function dock() {
      if (ph || !box.parentNode) return;
      ph = document.createElement('div'); ph.className = 'ans-dock-ph'; ph.style.height = Math.round(box.getBoundingClientRect().height) + 'px';
      box.parentNode.insertBefore(ph, box); box.classList.add('ans-dock'); place(); fab();
    }
    function undock() {
      if (!ph) return;
      box.classList.remove('ans-dock'); box.style.left = ''; box.style.width = '';
      if (ph.parentNode) ph.parentNode.removeChild(ph); ph = null; fab();
    }
    function sync() {
      if (document.activeElement !== rec.note) { undock(); return; }
      var r = (ph || box).getBoundingClientRect(), vh = window.innerHeight || document.documentElement.clientHeight;
      if (!vh || !r.height) return;
      var away = r.bottom > vh || r.top < 0;
      if (away && !ph) dock(); else if (!away && ph) undock(); else if (ph) { place(); fab(); }
    }
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    rec.note.addEventListener('input', sync);
    rec.note.addEventListener('focus', sync);
    rec.note.addEventListener('blur', function () { setTimeout(function () { if (document.activeElement !== rec.note) undock(); }, 0); });
    rec.dockSync = sync;
  }
  // 1114 验收卡新写法(data-accept-fmt="2"):卡面作者写(标题 / 交代→现在 / 入口 / 图),kit 不解析不拼,只排顺序:
  //   问题 → 交代→现在 → 入口(有才有)→ 图 → 选项 → 框。老卡(没有这个属性)走原来那几块,一个像素不变。
  function acceptFmt2Order(cd, qel) {
    var prev = qel;   // 1115:加了「还要你做」(客户项目甲 #c41e)/「为什么不做」(sw-drop)两块,排在交代→现在之后、入口之前
    var ans = cd.querySelector('.accept-parts') || cd.querySelector('.accept-ans');   // 1117 晚 G:回答卡 ⇒「回答」一段(+表)紧接标题,去哪看 / 怎么来的排在它后面(没有这一块 ⇒ 顺序不变)
    if (ans && ans.parentNode && qel.parentNode) { qel.parentNode.insertBefore(ans, qel.nextSibling); prev = ans; }
    var see = cd.querySelector('.accept-see');   // 1116 讲人话:「去哪看:…」在标题下第一行(老卡没有这一块 ⇒ 顺序不变)
    if (see && see.parentNode && prev.parentNode) { prev.parentNode.insertBefore(see, prev.nextSibling); prev = see; }
    var how = cd.querySelector('.accept-how');   // 1117「怎么来的:…」紧接在「去哪看」下面(没有这一块 ⇒ 顺序不变)
    if (how && how.parentNode && prev.parentNode) { prev.parentNode.insertBefore(how, prev.nextSibling); prev = how; }
    ['.accept-got', '.accept-todo', '.accept-drop', '.accept-entry', '.cimgs'].forEach(function (k) { var n = cd.querySelector(k); if (n && n.parentNode && prev.parentNode) { prev.parentNode.insertBefore(n, prev.nextSibling); prev = n; } });
  }
  // ⭐ 1116 小修每天一张(负责人 11-16 wk-grain):今天的小修一张卡,一件一行;哪件不对点它右边「打回」写一句,其余点底部「都通过」一起收。
  //   打回的话随「都通过」那一下一起交:记在回答的 except 里(「行号|他的话」,伺服现成字段、一条最多 200 字),board.py _small_split 照单张不通过转给那条线。
  //   ⛔ 打回不单独交:他可能接着打回第二件,一按一叫那条线会被叫好几次。小修卡不出「其他(我自己写)」和补充框 —— 话都写在那一件下面。
  function smallExcept(rec) {
    var out = [];
    (rec.smallRows || []).forEach(function (k) { var v = String((rec.back || {})[k] || '').replace(/\s+/g, ' ').trim(); if (v) out.push((k + '|' + v).slice(0, 200)); });
    return out;
  }
  function smallSig(exc) { return (exc && exc.length) ? '\u0002' + exc.join('\u0003') : ''; }
  function smallPaint(rec, a, keepInput) {
    var exc = (a && Array.isArray(a.except)) ? a.except : [];
    if (!keepInput) {
      rec.back = {};
      exc.forEach(function (x) { var s = String(x), i = s.indexOf('|'); if (i > 0) rec.back[s.slice(0, i)] = s.slice(i + 1); });
      (rec.smallUi || []).forEach(function (u) { var v = rec.back[u.k] || ''; u.ta.value = v; u.box.hidden = !v; if (v) u.btn.classList.add('on'); else u.btn.classList.remove('on'); u.btn.textContent = v ? '不打回了' : '打回'; });
    }
    return smallSig(exc);
  }
  function smallWire(rec) {
    var cd = rec.cd; rec.small = true; rec.back = {}; rec.smallRows = []; rec.smallUi = [];
    if (rec.other) rec.other.style.display = 'none';
    rec.note.style.display = 'none';
    // 小修卡同样支持自动存草稿与唯一主操作「保存并发送」，保留 .ans-foot 按钮可见（不再单独入批）
    Array.prototype.forEach.call(cd.querySelectorAll('.accept-small-i'), function (it) {
      var k = it.getAttribute('data-row') || ''; if (!k) return;
      rec.smallRows.push(k);
      var btn = ansEl('button', '打回'); btn.type = 'button'; btn.classList.add('small-back');
      var box = ansEl('div'); box.classList.add('small-back-box'); box.hidden = true;
      var smallPageHint = (cd.getAttribute && cd.getAttribute('data-proj-page')) || rec.page || (typeof ANS_PAGE === 'string' ? ANS_PAGE : '');
      var smallKey = typeof ansCardFieldKey === 'function' ? ansCardFieldKey(smallPageHint, rec.id, 'small-' + k) : ('small-' + String(rec.id || '') + '-' + k);
      var ta = ansEl('textarea'); ta.classList.add('small-back-note'); ta.rows = 1; ta.maxLength = 180;
      ta.name = 'small-back-note-' + smallKey;
      ta.id = 'small-back-note-' + smallKey;
      ta.autocomplete = 'off';
      ta.setAttribute('autocomplete', 'off');
      ta.setAttribute('data-ans-card-id', String(rec.id || ''));
      ta.setAttribute('data-ans-row', String(k));
      ta.defaultValue = '';
      ta.value = '';
      ta.placeholder = '这件哪里不对，写一句(交给那条线回去改)'; ta.setAttribute('aria-label', ta.placeholder);
      box.appendChild(ta); it.appendChild(btn); it.appendChild(box);
      var saveDraft = function () {
        if (rec.pick || smallExcept(rec).length) ansSave(rec, false, 'draft');
      };
      btn.addEventListener('click', function () {
        rec.queued = false; rec.queuedSig = null;
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        try { ansFab(); } catch (e) {}
        if (box.hidden) { box.hidden = false; btn.classList.add('on'); btn.textContent = '不打回了'; try { ta.focus(); } catch (e) {} ansHint(rec, '写一句哪里不对；写完点「保存并发送」'); }
        else { box.hidden = true; ta.value = ''; delete rec.back[k]; btn.classList.remove('on'); btn.textContent = '打回'; rec.localEdit = true; rec.localRev = (rec.localRev || 0) + 1; if (typeof draftSet === 'function') draftSet(rec); saveDraft(); }
      });
      ta.addEventListener('input', function () {
        rec.back[k] = ta.value; rec.localEdit = true; rec.localRev = (rec.localRev || 0) + 1;
        rec.queued = false; rec.queuedSig = null;
        if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
        if (typeof draftSet === 'function') draftSet(rec);
        ansTypeTick(rec, Date.now(), function (r) { ansSave(r, false, 'draft'); });
        try { ansFab(); } catch (e) {}
      });
      ta.addEventListener('blur', function () { clearTimeout(rec.tm); rec.tm = null; rec.dirtyAt = 0; if (rec.localEdit && !rec.queued) saveDraft(); });
      rec.smallUi.push({ k: k, btn: btn, box: box, ta: ta });
    });
  }
  // 1120 做完没有的牌子(负责人 11-20 方案页「强制,卡顶一个牌子」):卡上 data-done-state(+ data-left)⇒ 标题正上方一枚
  //   绿「做完了」/ 橙「没做完 · 还差 …」;na 或没有 ⇒ 不出。字与 board.py `_done_state_label` 同一句(自检逐条比两端);
  //   board.py 已写进卡面的那枚照属性重写一遍、挪到标题正上方(答题后那行「你 … 答了」排在牌子上面)。⛔ 不放进 h2.q:多处按它的字取标题。
  function doneStateLabel(st, left) {
    if (st === 'partial') { var l = String(left || '').replace(/\s+/g, ' ').trim(); return l ? '没做完 · 还差：' + l : '没做完'; }
    return st === 'done' ? '做完了' : '';
  }
  function doneStateMark(cd, qel) {
    var st = cd.getAttribute('data-done-state') || '', lab = doneStateLabel(st, cd.getAttribute('data-left'));
    var el = cd.querySelector('.done-state');
    if (!lab) { if (el && el.parentNode) el.parentNode.removeChild(el); return ''; }
    if (!el) el = document.createElement('span');
    el.className = 'done-state ' + (st === 'partial' ? 'ds-partial' : 'ds-done'); el.textContent = lab;
    if (qel && qel.parentNode) qel.parentNode.insertBefore(el, qel);
    return lab;
  }
  function ansBuild(cd) {
    var qel = cd.querySelector('h2.q'), opts = cd.querySelector('.opts');
    var aFmt2 = cd.getAttribute('data-accept-fmt') === '2';
    try { cardAgeMark(cd); } catch (e) {}   // 1117 挂了多久:标签行末尾一枚(出错不挡建卡)
    // 1113:卡上的图(--img)挪到问题正下方 —— 他要看的就是样子,图放在选项和答题框下面得往下翻才看到
    var cimgs = cd.querySelector('.cimgs');
    if (cimgs && qel && qel.parentNode && cimgs.previousElementSibling !== qel) qel.parentNode.insertBefore(cimgs, qel.nextSibling);
    // 1113 晚:首屏那一行点进来就是这张卡 ⇒ 入口按钮放这张卡上(问题和图下面);外部网站写「在浏览器打开」,点了走默认浏览器(见文件末 openInBrowser)
    var aurl = cd.getAttribute('data-accept-url') || '';
    if (!aFmt2 && cd.getAttribute('data-accept') === '1' && aurl && qel && qel.parentNode && !cd.querySelector('.accept-open-link')) {
      var al = document.createElement('a'); al.classList.add('accept-open-link', 'fsx-accept-btn'); al.href = aurl; al.target = '_blank'; al.rel = 'noopener'; al.textContent = '打开看 ↗';
      try { var au = new URL(aurl, location.href), ah = (au.hostname || '').toLowerCase(); if (ah && !(ah === '127.0.0.1' || ah === 'localhost' || /\.localhost$/.test(ah))) { al.textContent = '在浏览器打开 ↗'; al.title = '外部网站,用你的默认浏览器打开(App 面板里打开会很慢)'; } } catch (e) {}
      var anchor = cd.querySelector('.cimgs') || qel; anchor.parentNode.insertBefore(al, anchor.nextSibling);
    }
    // 1113 晚:验收卡上「做到哪 / 看什么」单独一块放在入口按钮下面、答题框上面(原来塞在折起的「前因后果」里,要点展开才看得到)
    if (!aFmt2 && cd.getAttribute('data-accept') === '1' && qel && qel.parentNode && !cd.querySelector('.accept-brief')) {
      var brief = document.createElement('div'); brief.classList.add('accept-brief');
      var rk2 = cd.querySelector('a[href^="#row-"]'), rowEl2 = null;
      try { if (rk2) rowEl2 = document.querySelector('.crow[data-ack="' + rk2.getAttribute('href').slice(5).replace(/"/g, '') + '"]'); } catch (e) { rowEl2 = null; }
      if (cd.getAttribute('data-accept-rows')) rowEl2 = null;   // 1113 夜:一批行一张卡 ⇒ 「做到哪」用卡上一行一件那几句,别拿第一行的现状冒充
      var whyEl = null;
      Array.prototype.forEach.call(cd.querySelectorAll('.crow'), function (cr) { var b0 = cr.querySelector('.txt > b'); if (b0 && b0.textContent.trim() === '前因后果') whyEl = cr; });
      var raw = whyEl ? acceptPlain(whyEl) : (cd.textContent || '');   // 1113 夜 #e4f1:别把折起的前一截和全文都读进来
      var mDo = /做到哪[:：]\s*([\s\S]*?)(?:验收看什么[:：]|$)/.exec(raw);
      var live = rowEl2 ? acceptPlain(rowEl2.querySelector('.why') || rowEl2.querySelector('.res')) : '';   // 同上
      var doing2 = (live || (mDo ? mDo[1] : '')).replace(/展开[(（]还有\s*\d+\s*字[)）]/g, '').replace(/\s+/g, ' ').trim();
      var ck2 = cd.getAttribute('data-accept-check') || '';
      var addSec = function (label, node) { var d = document.createElement('div'); d.classList.add('accept-brief-sec'); if (label === '看什么') d.setAttribute('data-accept-brief-check', ''); var h = document.createElement('b'); h.textContent = label; d.appendChild(h); d.appendChild(node); brief.appendChild(d); };
      if (doing2) { var dn = acceptDoingNode(doing2, ck2, qel ? qel.textContent : ''); if (dn) addSec('做到哪', dn); }   // 1113 夜 #e4f1:去重 + 一句一条
      var st2 = ck2.split(/\s*(?:→|->|⇒|;|；|\n)\s*/).filter(function (x) { return x.trim(); });
      if (st2.length > 1) { var ol2 = document.createElement('ol'); st2.forEach(function (x) { var li = document.createElement('li'); li.textContent = x; ol2.appendChild(li); }); addSec('看什么', ol2); }
      else if (ck2) { var cp2 = document.createElement('div'); cp2.textContent = ck2; addSec('看什么', cp2); }
      if (brief.children.length) {
        var after = cd.querySelector('.accept-open-link') || cd.querySelector('.cimgs') || qel; after.parentNode.insertBefore(brief, after.nextSibling);
        if (whyEl) { whyEl.hidden = true; whyEl.style.display = 'none'; }   // 同一段话不在卡上出现两遍(.crow 是 flex,光 hidden 盖不住)
      }
    }
    // 1113 晚负责人(经示例-基建【急】):「我在下方你这个输入框里输入的时候……鼠标滚轮往上滑去看你这个图，它会不断把我往拉回这个输入框这里」
    //   打字时浏览器会把光标所在的框滚回眼前(改不了的原生行为);原顺序 图 → 入口 → 做到哪 / 看什么 → 选项 → 框,图顶到框 1056px > 一屏 885px。
    //   ⇒ 图挪到紧挨选项和框的位置:问题 → 做到哪 / 看什么 → 入口按钮 → 图 → 选项 → 框;图高另按屏高封顶(kit.css),图和框总在同一屏。
    if (cd.getAttribute('data-accept') === '1' && qel && qel.parentNode) {
      // 卡上的图改成立即加载:懒加载的图在面板里实测一直 0×0 不加载(宽高都靠图本身撑)
      Array.prototype.forEach.call(cd.querySelectorAll('.cimg-i'), function (i) { i.loading = 'eager'; });
      var prevA = qel;
      if (aFmt2) acceptFmt2Order(cd, qel); else [cd.querySelector('.accept-brief'), cd.querySelector('.accept-open-link'), cd.querySelector('.cimgs')].forEach(function (n) {
        if (n && n.parentNode && prevA.parentNode) { prevA.parentNode.insertBefore(n, prevA.nextSibling); prevA = n; }
      });
      // 老卡的入口和检查步骤在这里生成，分组可能已经先画过一次。
      if (!aFmt2 && cd.classList.contains('acc-grp-m')) accGroupDetails(cd);
    }
    if (cd.getAttribute('data-accept') === '1' && qel && qel.parentNode) {   // 1113 夜 #e4f1:标题下那行和问题一字不差 ⇒ 藏掉(同一句卡上出现两遍)
      var ld0 = qel.parentNode.querySelector('.lede');
      if (ld0 && acceptNorm(ld0.textContent) === acceptNorm(qel.textContent)) ld0.style.display = 'none';
    }
    if (cd.getAttribute('data-accept') === '1' && qel && qel.parentNode && !cd.querySelector('.accept-badge')) {
      var badge = document.createElement('span'); badge.classList.add('accept-badge'); badge.textContent = cd.getAttribute('data-drop') === '1' ? '建议不做,等你点头' : '待你验收';   // 1115 sw-drop
      if (cd.getAttribute('data-asked') === '1' && cd.getAttribute('data-drop') !== '1') { badge.textContent = '你问的'; badge.classList.add('accept-badge-asked'); if (/^\s*你问/.test(qel.textContent || '')) badge.classList.add('accept-badge-dup'); }   // 1117 晚 G:标题已以「你问」开头 ⇒ 小标不重复   // 1117 提问行的回答卡
      qel.parentNode.insertBefore(badge, qel.parentNode.firstChild);
    }
    // 1113 晚负责人改主意:验收卡就是首屏那一行点进来看的「细节卡」⇒ 不再折成一行(原先 8aad25d0 折起来)
    var rec = { cd: cd, id: cd.getAttribute('data-ack'), q: ansFlat(qel ? qel.textContent : '').slice(0, 400), opts: [], other: null, pick: undefined, autoOther: false, sent: null, skip: null, tm: null,
                lq: cd.getAttribute('data-deep-q') || '', lpage: cd.getAttribute('data-deep-page') || '' };
    // 发送区固定状态行（原卡头 .ans-head 移入发送区底部，不在标题下新增块，防止点击选项后页面跳动）
    rec.head = ansEl('div'); rec.head.classList.add('ans-head'); rec.head.hidden = true;
    rec.mark = ansEl('span'); rec.mark.classList.add('ans-mark'); rec.head.appendChild(rec.mark);
    rec.copied = ansEl('span'); rec.copied.classList.add('ans-copied'); rec.copied.hidden = true; rec.head.appendChild(rec.copied);
    var undo = ansEl('button', '撤回'); undo.classList.add('ans-undo'); undo.type = 'button';
    rec.undo = undo;
    undo.addEventListener('click', function () { ansUndo(rec); });
    rec.head.appendChild(undo);
    var inner = cd.querySelector('.body') || cd;
    if (cd.getAttribute('data-accept') === '1' && qel) {
      try {
        doneStateMark(cd, qel);
        if (/\.pdf(?:[?#]|$)/i.test(aurl)) {
          var chips = cd.querySelector('.chips'), acceptBadge = cd.querySelector('.accept-badge'), doneBadge = cd.querySelector('.done-state');
          if (chips && acceptBadge) chips.insertBefore(acceptBadge, chips.firstChild);
          if (chips && doneBadge) chips.appendChild(doneBadge);
        }
      } catch (e) {}
    }
    // 补充框 +「记下」(1026 19:5x 起一度叫「交给这条线」,1026 晚改回:交挪到右下角,一次交整块板)
    // ⭐ 1212 #5e19(验收卡附一段话):验收卡(data-accept=1 且非小修卡)在通过 / 不通过旁明确挂可选补充输入框,
    //   不填照旧提交,填了随通过 / 不通过一起存给这条线。
    //   否过什么、为什么:⛔ 否过新增「部分通过 / 有条件通过」第三档按钮 —— 保留通过 / 不通过二选一,
    //     不破坏自动收卡与叫醒路由语义;介于通过与不通过之间的说明统一走可选补充框。
    var box = ansEl('div'); box.classList.add('ans-box'); rec.box = box;
    var isAcceptNote = cd.getAttribute('data-accept') === '1' && !cd.getAttribute('data-small');
    if (isAcceptNote) {
      box.classList.add('ans-box-accept');
      var accLab = ansEl('label', '补充说明（可选）');
      accLab.classList.add('ans-accept-lab');
      box.appendChild(accLab);
    }
    var notePageHint = cd.getAttribute('data-proj-page') || (typeof ANS_PAGE === 'string' ? ANS_PAGE : '');
    var noteFieldKey = typeof ansCardFieldKey === 'function' ? ansCardFieldKey(notePageHint, rec.id, 'note') : ('ans-note-' + String(rec.id || ''));
    rec.note = ansEl('textarea'); rec.note.classList.add('ans-note');
    rec.note.rows = 2; rec.note.maxLength = 8000;
    rec.note.name = 'ans-note-' + noteFieldKey;
    rec.note.id = 'ans-note-' + noteFieldKey;
    rec.note.autocomplete = 'off';
    rec.note.setAttribute('autocomplete', 'off');
    rec.note.setAttribute('data-ans-card-id', String(rec.id || ''));
    if (notePageHint) rec.note.setAttribute('data-ans-page', String(notePageHint));
    rec.note.defaultValue = '';
    rec.note.value = '';
    rec.lastNoteVal = '';
    rec.localRev = 0;
    rec.note.placeholder = cd.getAttribute('data-do-card') === '1' ? '没做成、卡住了，写一句原因'
      : isAcceptNote ? '可选：写一句补充说明（比如先通过但下次注意、或不通过差在哪）'
      : opts ? '想补一段、或者都不选自己说一个，就写在这里' : '直接写你的答复';
    rec.note.setAttribute('aria-label', rec.note.placeholder);
    box.appendChild(rec.note);
    var foot = ansEl('div'); foot.classList.add('ans-foot');
    rec.queueBtn = null;
    var sendBtn = ansEl('button', '保存并发送'); sendBtn.classList.add('ans-save'); sendBtn.type = 'button'; sendBtn.setAttribute('data-ans-action', 'send'); rec.sendBtn = sendBtn; rec.saveBtn = sendBtn;
    var footStatus = ansEl('div'); footStatus.classList.add('ans-foot-status');
    var discardBtn = ansEl('button', '丢弃草稿'); discardBtn.classList.add('ans-undo'); discardBtn.type = 'button'; discardBtn.setAttribute('data-ans-action', 'discard'); discardBtn.hidden = true; rec.discardBtn = discardBtn;
    rec.hint = ansEl('span'); rec.hint.classList.add('ans-hint'); rec.hint.setAttribute('aria-live', 'polite');
    footStatus.appendChild(rec.head);
    footStatus.appendChild(rec.hint);
    footStatus.appendChild(discardBtn);
    foot.appendChild(sendBtn);
    foot.appendChild(footStatus);
    box.appendChild(foot);
    rec.note.addEventListener('keydown', function (ev) {
      if (rec.staleDraftLocked) { ev.preventDefault(); return; }
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') { ev.preventDefault(); }
    });
    if (opts) {
      opts.setAttribute('role', 'radiogroup');
      Array.prototype.forEach.call(opts.querySelectorAll(':scope > .opt'), function (el) {
        var b = el.querySelector('b'), title = ansFlat((b || el).textContent).slice(0, 600);
        if (!title) return;
        var val = el.getAttribute ? (el.getAttribute('data-val') || '') : '';   // 1117 回答卡:按钮写「看过了 / 没答到点上」,记的值照旧「通过 / 不通过」
        if (val) { (rec.lab = rec.lab || {})[val] = title; title = val; }
        rec.opts.push({ el: el, title: title });
        ansWireOpt(rec, el, title);
      });
      rec.other = ansEl('div'); rec.other.classList.add('opt'); rec.other.classList.add('ans-other');
      rec.other.appendChild(ansEl('b', cd.getAttribute('data-do-card') === '1' ? '没做成(在下面写一句)' : '其他(我自己写)'));   // 1208:动手卡(见 vzAsks)
      opts.appendChild(rec.other);
      ansWireOpt(rec, rec.other, '');
      opts.parentNode.insertBefore(box, opts.nextSibling);
    } else {
      (cd.querySelector('.checks') || inner).appendChild(box);
    }
    sendBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    sendBtn.addEventListener('click', function () {
      if (rec.staleDraftLocked) return;
      clearTimeout(rec.tm);
      if (!ansHasContent(rec)) { ansHint(rec, opts ? '先点一个选项,或在框里写一段' : '先在框里写一段'); return; }
      ansSave(rec, true, 'send');
    });
    discardBtn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    discardBtn.addEventListener('click', function () {
      ansDiscardDraft(rec);
    });
    rec.note.addEventListener('blur', function () {
      clearTimeout(rec.tm);
      rec.tm = null;
      rec.dirtyAt = 0;
      if (rec.localEdit && !rec.queued) ansSave(rec, false, 'draft');
    });
    ansDockWire(rec, box);
    // 否过只等失焦或停手 5 秒：先落本地，再在 750ms 内仅自动存草稿（绝不发送）。
    rec.saveDelay = 750;
    var onNoteChanged = function (isLateEvent) {
      var curVal = rec.note.value;
      if (isLateEvent && curVal === (rec.lastNoteVal !== undefined ? rec.lastNoteVal : '')) {
        if (typeof ansSyncAutoOther === 'function' && ansSyncAutoOther(rec)) {
          rec.localEdit = true;
          rec.localRev = (rec.localRev || 0) + 1;
          rec.queued = false; rec.queuedSig = null;
          rec.skip = null;
          draftSet(rec);
          if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
          ansTypeTick(rec, Date.now(), function (r) { ansSave(r, false, 'draft'); });
          try { ansFab(); } catch (e) {}
        }
        return;
      }
      rec.lastNoteVal = curVal;
      rec.lastNoteInputAt = Date.now();
      if (!curVal.trim()) {
        clearTimeout(rec.directCoolTm);
        rec.directCoolTm = setTimeout(function () {
          if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec);
        }, 1600);
      }
      rec.localEdit = true;
      rec.localRev = (rec.localRev || 0) + 1;
      rec.lastSaveFailed = false;
      rec.queued = false; rec.queuedSig = null;
      rec.skip = null;
      if (rec.conflict) ansPaintConflict(rec);
      // 保留普通卡自动选「其他(我自己写)」，验收卡不再默认「不通过」且绝不自动提交
      if (typeof ansSyncAutoOther === 'function') ansSyncAutoOther(rec);
      draftSet(rec);
      ansPaintOpts(rec);
      if (typeof ansPaintButtons === 'function') ansPaintButtons(rec);
      if (ansHasContent(rec) && !ansIsExactSent(rec)) ansHint(rec, '草稿未发送 · 点左钮发送');
      else if (!ansHasContent(rec) && !rec.submitError) ansHint(rec, '');
      ansTypeTick(rec, Date.now(), function (r) { ansSave(r, false, 'draft'); });
      try { ansZoneHead(); } catch (e) {}
      try { paintToc(); } catch (e) {}
      try { ansFab(); } catch (e) {}
    };
    rec.note.addEventListener('input', function () { onNoteChanged(false); });
    rec.note.addEventListener('compositionstart', function () { rec.composing = true; if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec); });
    rec.note.addEventListener('compositionupdate', function () { rec.composing = true; if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec); });
    rec.note.addEventListener('compositionend', function () { rec.composing = false; rec.compEndAt = Date.now(); onNoteChanged(true); if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec); });
    rec.note.addEventListener('focus', function () { if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec); });
    rec.note.addEventListener('blur', function () { setTimeout(function () { if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec); }, 0); });
    rec.note.addEventListener('change', function () { onNoteChanged(true); });
    if (cd.getAttribute('data-small')) smallWire(rec);           // 1116 小修卡:每行「打回」、底部「都通过」
    if (typeof window !== 'undefined') ansSubmitState(rec, true);
    if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(rec);
    return rec;
  }
  // 已答的排到「要你的」最后:在 orderYours 排好的顺序上做一次稳定的二分(未答在前、已答在后),各自内部的先后不动。
  //   ⚠ 只在打开板时排;他正点着 / 写着的那张卡不当场飞走(点完选项还要补一段时,卡跳到区尾等于打断他)。
  function ansOrder() {
    // ⛔ 1029 负责人(经示例-选品 v2.9):「还因为我回答那些问题以后,它会被放到最后去」—— 他从方案页答完回来,刚答的卡跑到区尾,得重新找。
    //   ⇒ 答过的卡留在原位(变灰,见 ans-done),不再挪。保留空壳:调用点不动;原来的稳定二分排序 1115 大扫除删了,要恢复看 git 历史。
    return;
  }
  function ansTocNote() {
    var sent = 0, draft = 0, queued = 0;
    (ANS_CARDS || []).forEach(function (rec) {
      var a = (typeof ANS === 'object' && ANS) ? ANS[rec.id] : null;
      if (a && ansCounted(a) && !rec.queued && !(typeof ANS_DRAFTS === 'object' && ANS_DRAFTS && ANS_DRAFTS[rec.id])) sent++;
      else {
        var dk = (typeof ansCardDraftKind === 'function') ? ansCardDraftKind(rec) : '';
        if (dk === 'queued') queued++;
        else if (dk === 'draft') draft++;
      }
    });
    var parts = [];
    if (sent) parts.push('已发 ' + sent);
    if (draft) parts.push('草稿未发 ' + draft);
    if (queued) parts.push('旧待发 ' + queued);
    return parts.length ? ' · ' + parts.join(' · ') : '';
  }
  function ansClip(text) {   // 成了回 true;两条路都不行回 false(⛔ 不抛)
    return new Promise(function (res) {
      function legacy() {
        try {
          var ta = ansEl('textarea'); ta.classList.add('ans-clip'); ta.value = text; ta.setAttribute('readonly', '');
          document.body.appendChild(ta); ta.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(ta); res(!!ok);
        } catch (e) { res(false); }
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { res(true); }, legacy);
        else legacy();
      } catch (e) { legacy(); }
    });
  }
  // 板顶那一条:有已答、还没复制的才出现;复制完变成「已复制 N 件,粘到对话里发出去」。⛔ 这里只动剪贴板和「已复制」标记,不发任何东西。
  function ansBar() {
    // ⭐ 1020 负责人:「复制这个按钮,其实我从来没有用过…我都喜欢在状态板上回复完,我就会直接跟那个对应的那条conversation说…你去看一眼状态板上的回复」
    //   (答案钩子也会在他下一次发话时把板上的回答带给那条线)⇒ 板顶「你已答 N 件 · 复制这 N 件」整条不再出;旧板上已建的那条藏起。
    var bar = document.getElementById(['ans', 'bar'].join('-'));
    if (bar) bar.hidden = true;
  }

  // 卡里指向方案页(proposals/…)的链接 ⇒ 去取那一页上他的回答;只认这张卡挂出来(data-since)以后答的 —— 旧方案页被新卡复用时,上一轮的答案不算。
  function ansLinkFetch() { try {
    ANS_CARDS.forEach(function (rec) {
      if (!rec.lq || !rec.lpage || !HTTP) return;
      var since = stampMs(rec.cd.getAttribute('data-since'));
      fetch('/_answers?page=' + encodeURIComponent(rec.lpage), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (!j || !j.answers || typeof j.answers !== 'object' || Array.isArray(j.answers)) return;
          var a = j.answers[rec.lq], t = a && Date.parse(a.ts), old = ANS_LINK[rec.id], nu = null;
          if (a && t && !isNaN(t) && !(since !== null && t < since))
            nu = { choice: String(a.choice || '') === LINK_OTHER ? '' : String(a.choice || ''), note: String(a.note || ''), ts: a.ts, sub: a.sub };
          if (JSON.stringify(nu) === JSON.stringify(old || null)) return;
          if (nu) ANS_LINK[rec.id] = nu; else delete ANS_LINK[rec.id];
          ansPaintCard(rec, document.activeElement === rec.note && !!rec.note.value); ansOrder(); ansRefresh();
        })
        .catch(function () {});
    });
  } catch (e) {} }
  // ⭐ 1027(示例-投流达人 v1.9 转):方案页 3 道题,板上的卡只出 1 道(ask --deep-q 只连一题)⇒ 他在板上看不出还有两道要答。
  //   ⇒ 卡连着的方案页有 2 道题以上时,卡上(问句下面)列出这一页全部题目和各自答没答 / 交没交;题目清单由伺服 /_plan-qs 按页读一次。
  //   只是看得见,不改「这张卡算不算答了」:页上没答的题交的时候按页上的建议算(plan.js「没点开,按建议」),不能因此把卡一直挂着。
  var PLAN_QS = {};
  function ansQPage(rec) {
    if (rec.lpage) return rec.lpage;
    var pg = '';
    Array.prototype.some.call(rec.cd.querySelectorAll('a[href]'), function (a) {
      var m = /(?:^|\/)proposals\/([^\/?#]+\.html)(?:[?#]|$)/.exec(a.getAttribute('href') || '');
      if (!m) return false; pg = m[1]; try { pg = decodeURIComponent(pg); } catch (e) {} return true;
    });
    return pg;
  }
  function ansProposalSummary(qs, answers, since) {
    // 12-05：单题答复只能说明那一题。整页补充不计进题数，早于挂卡的答复是上一轮。
    if (since === null) return '';
    var results = [], choices = [];
    qs.forEach(function (q) {
      var a = answers[q.id], ts = a && Date.parse(a.ts);
      if (!Number.isFinite(ts) || ts < since || !(a.copied || ansCounted(a))) return;
      var choice = String(a.choice || '').trim(), note = String(a.note || '').trim();
      if (!choice && !note) return;
      var name = q.q.match(/^(?:首图|主图|详情)(?:\s*\d+)?(?=\s*[·:：]|$)/);
      var title = name ? name[0] : q.q.length > 22 ? q.q.slice(0, 22) + '…' : q.q;
      results.push(title + ' ' + (choice || '有补充') + (choice && note ? '（有补充）' : ''));
      choices.push(choice);
    });
    if (!results.length) return '';
    var complete = results.length === qs.length;
    var same = complete && choices[0] && choices.every(function (choice) { return choice === choices[0]; });
    return '方案页答了 ' + results.length + '/' + qs.length + ' 题:' + (same ? '全部' + choices[0] : results.join('、'));
  }
  function ansQList(rec) { try {
    var pg = ansQPage(rec);
    if (!pg || !HTTP) return;
    var badge = rec.cd.querySelector('[data-proposal-answer]');
    var paint = function (qs) {
      fetch('/_answers?page=' + encodeURIComponent(pg), { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          var A = (j && j.answers && typeof j.answers === 'object' && !Array.isArray(j.answers)) ? j.answers : {};
          var summary = ansProposalSummary(qs, A, stampMs(rec.cd.getAttribute('data-since')));
          if (badge) badge.textContent = summary || '已在方案页答复';
          if (summary !== rec.planReplyText) {
            rec.planReplyText = summary;
            if (ANS_PROP[rec.id]) ansPaintCard(rec, true);
          }
          // 1027 晚(示例-投流达人转,负责人 18:3x:「状态板上显示 4 个问题都没答,但我点进完整方案里面……都答过了」):
          //   方案页的题答没答只看方案页上的回答,不按卡挂上的时间筛(卡常在他答完之后才挂);答了已收(copied)也算答了
          var left = 0;
          var seen = function (a) { return !!(a && typeof a === 'object' && (a.choice || a.note)); };
          if (rec.lq) {   // 连着一题的卡:同页别的题 / 整份方案的补充答了没交 ⇒ 记进 ANS_PROP_PEND,右下角「交给这条线」一起交(他 10-26 定的「全部答完一次交」)
            var pend = Object.keys(A).filter(function (k) { return k !== rec.lq && seen(A[k]) && !A[k].copied && !ansCounted(A[k]); });
            var pm = ANS_PROP_PEND[rec.id] = ANS_PROP_PEND[rec.id] || {}, was = JSON.stringify(pm[pg] || []);
            if (pend.length) pm[pg] = pend; else delete pm[pg];
            if (was !== JSON.stringify(pm[pg] || [])) { ansPaintCard(rec, document.activeElement === rec.note && !!rec.note.value); ansRefresh(); }
          }
          if (qs.length < 2) return;
          // 1027 晚②(同上):只借方案页给他看资料的卡(没带 --deep-q),卡自己的问题照常能答;只有连着方案页某一题的卡才换成入口
          // ⭐ 1027 晚(示例-投流达人 v1.9 转,负责人 18:1x:「你不让我所有问题都去方案页回答得了,你不要在那个状态板上再放一个事项让我去答」)
          //   ⇒ 连着 2 题以上方案页的卡只当入口:选项和答题框收起,只留题目进度 +「去方案页答」;状态词用人话
          if (rec.lq) rec.cd.classList.add('ans-multi');
          var LINE = String(document.title || '').replace(/\s*状态板[\s\S]*$/, '').trim() || '这条线';
          var rows = qs.map(function (x, i) {
            var a = A[x.id], ok = seen(a);
            if (!ok) left++;
            return { k: !ok ? 'no' : ansCounted(a) ? 'sub' : 'pend', t: (i + 1) + '. ' + x.q + (x.id === rec.lq ? '(就是这张卡)' : '') };
          });
          if (seen(A._overall)) rows.push({ k: ansCounted(A._overall) ? 'sub' : 'pend', t: '整份方案的补充' });
          var sig = JSON.stringify(rows);
          if (rec.qlist && rec.qlist.__sig === sig) return;
          if (!rec.qlist) {
            rec.qlist = ansEl('div'); rec.qlist.classList.add('ans-qlist');
            var qel = rec.cd.querySelector('h2.q');
            if (qel && qel.parentNode) qel.parentNode.insertBefore(rec.qlist, qel.nextSibling); else (rec.cd.querySelector('.body') || rec.cd).appendChild(rec.qlist);
          }
          rec.qlist.__sig = sig; rec.qlist.textContent = '';
          var h = ansEl('div', (rec.lq ? '这件事在方案页答:共 ' : '连着的方案页另有 ') + qs.length + ' 题' + (left ? ',还有 ' + left + ' 题没答(不答 = 按页上的建议)' : ',都答了'));
          h.classList.add('ans-qlist-h'); rec.qlist.appendChild(h);
          var dl = rec.cd.querySelector('a[href*="proposals/"]');
          if (dl) { var go = ansEl('a', '去方案页答 →'); go.setAttribute('href', dl.getAttribute('href')); go.classList.add('ans-qlist-go'); h.appendChild(go); }
          rows.forEach(function (r) {
            var e = ansEl('div', (r.k === 'no' ? '○ 没答 · ' : r.k === 'sub' ? '✓ 已发给 ' + LINE + ' · ' : '✎ 还没发给 AI · ') + r.t);
            e.classList.add(r.k === 'no' ? 'ans-q-no' : r.k === 'sub' ? 'ans-q-sub' : 'ans-q-pend'); rec.qlist.appendChild(e);
          });
        })
        .catch(function () {});
    };
    if (PLAN_QS[pg]) return paint(PLAN_QS[pg]);
    fetch('/_plan-qs?page=' + encodeURIComponent(pg), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { PLAN_QS[pg] = (j && Array.isArray(j.qs)) ? j.qs : []; paint(PLAN_QS[pg]); })
      .catch(function () {});
  } catch (e) {} }
  function ansPropFetch() { try {
    ansLinkFetch();
    ANS_CARDS.forEach(function (rec) {
      ansQList(rec);
      if (rec.lq) return;                         // 1020:连着一道题的卡只认那一题(ansLinkFetch),不按「这一页上答过任何一题」算
      var pages = [];
      Array.prototype.forEach.call(rec.cd.querySelectorAll('a[href]'), function (a) {
        var h = a.getAttribute('href') || '', m = /(?:^|\/)proposals\/([^\/?#]+\.html)(?:[?#]|$)/.exec(h);
        if (!m) return; var pg = m[1]; try { pg = decodeURIComponent(pg); } catch (e) {}
        if (pages.indexOf(pg) < 0) pages.push(pg);
      });
      if (!pages.length) return;
      var since = stampMs(rec.cd.getAttribute('data-since'));
      pages.forEach(function (pg) {
        fetch('/_answers?page=' + encodeURIComponent(pg), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            if (!j || !j.answers || typeof j.answers !== 'object' || Array.isArray(j.answers)) return;
            var best = null, n = 0, pend = [];
            Object.keys(j.answers).forEach(function (k) {
              var a = j.answers[k], t = a && Date.parse(a.ts);
              if (!t || isNaN(t) || (since !== null && t < since)) return;
              n++; if (best === null || t > best) best = t;
              if (!a.copied && !ansCounted(a)) pend.push(k);
            });
            var pm = ANS_PROP_PEND[rec.id] = ANS_PROP_PEND[rec.id] || {}, was = JSON.stringify(pm[pg] || []);
            if (pend.length) pm[pg] = pend; else delete pm[pg];
            if (best === null) return;
            var cur = ANS_PROP[rec.id];
            if (cur && cur.t >= best) { if (was !== JSON.stringify(pm[pg] || [])) { ansPaintCard(rec, true); ansRefresh(); } return; }
            ANS_PROP[rec.id] = { t: best, ts: new Date(best).toISOString(), n: n };
            ansPaintCard(rec, true); ansOrder(); ansRefresh();
          })
          .catch(function () {});
      });
    });
  } catch (e) {} }
  // ⭐ 1110 子线投影(负责人 11-10 17:40 批方案页 subline-on-main-plan-1110「行,照图做」;他 16:30:只看主线的板、只和主线说话):
  //   带父板声明的子线板,它「要你的」里的真卡和一句进度现取过来画在本板上 —— 投影,本板文件里不落子线任何内容。
  //   名单 = boards-index 写的 ./_children.json(父板 → 子板);名单里没有本板 ⇒ 不发任何取子板的请求,页面一个字不变。
  //   取子板带 ?proj=1:伺服认得这个标记,不把它记成「有人开着子板」(last-fetch / pane-fetch 都不写)。
  //   投影卡上答 = 本板的卡一样答(选项 / 补充 / 交给这条线),但记在子板名下(ansPost 带 page = 子板);已看过记子板的键。
  //   区头 / 目录条的数只经 ansZoneHead 一处(投影卡登记进 zoneOf 就数得进去)。
  //   否过什么、为什么：取不到就留旧卡、不提示，会让旧卡看起来仍有效；直接清卡会丢上下文和正在写的字。
  //   保留旧卡并标过期。名单或子板换版仍走「有更新，停手几秒换上」，保留现有编辑保护。
  //   子线写进父板文件也否过：归档会留没主的卡，叫醒也会认错线。
  function ansAdopt(map, page) {
    if (!map || typeof map !== 'object') return;
    if (page && page !== ANS_PAGE) ANS_P[page] = map; else ANS_OWN = map;
    var m = {};
    Object.keys(ANS_OWN).forEach(function (k) { m[k] = ANS_OWN[k]; });
    Object.keys(PROJ_IDS).forEach(function (id) { var a = (ANS_P[PROJ_IDS[id]] || {})[id]; if (a) m[id] = a; else delete m[id]; });
    ANS = m;
  }
  function projMine(idx) {
    var a = (idx && typeof idx === 'object' && !Array.isArray(idx)) ? idx[ANS_PAGE] : null, out = [];
    if (!Array.isArray(a)) return out;
    a.forEach(function (e) {
      if (!e || typeof e.file !== 'string' || !/\.html$/.test(e.file) || e.file.indexOf('/') >= 0 || e.file === ANS_PAGE || typeof e.title !== 'string') return;
      var ent = { file: e.file, title: e.title, row: typeof e.row === 'string' ? e.row : '' };
      if (e.session === '子线会话不在' || e.session === '子线会话已归档') ent.session = e.session;
      if (Array.isArray(e.edited)) ent.edited = e.edited.filter(function (i) { return Number.isInteger(i) && i >= 0; });
      out.push(ent);
    });
    return out;
  }
  function projUrl(file) {
    return './' + encodeURIComponent(file) + '?proj=1';
  }
  function projLoad(first, budget) {
    if (!HTTP) return Promise.resolve(null);
    // 取数预算沿用每次投影轮询的间隔，避免一次半开的请求占住后续轮询。
    var request = { cache: 'no-store' };
    if (budget && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) request.signal = AbortSignal.timeout(budget);
    return fetch('./_children.json', request)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (idx) {
        if (!idx || typeof idx !== 'object' || Array.isArray(idx) ||
            (Object.prototype.hasOwnProperty.call(idx, ANS_PAGE) && !Array.isArray(idx[ANS_PAGE])))
          throw new Error('名单格式无效');
        var mine = projMine(idx), sig = JSON.stringify(mine);
        if (!first && PROJ_SIG !== null && sig !== PROJ_SIG) {
          showUpdateHint();
          var drawn = new Set(JSON.parse(PROJ_SIG).map(function (ent) { return ent.file; }));
          mine = mine.filter(function (ent) { return drawn.has(ent.file); });
        } else PROJ_SIG = sig;
        return Promise.all(mine.map(function (ent) {
          return fetch(projUrl(ent.file), request)
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
            .then(function (t) { return { ent: ent, applied: projApply(ent, t) }; })
            .catch(function (e) { return { ent: ent, failure: e.message || String(e) }; });
        })).then(function (children) { return { children: children }; });
      })
      .catch(function (e) { return { rosterFailure: e.message || String(e) }; });
  }
  function projStart() {
    if (!HTTP) return;
    var active = false, roster = {}, health = new Map(), source = new Map(), alarms = new Map();
    function poll(first) {
      if (active) return;
      active = true;
      return projLoad(first, PROJ_TICK).then(function (report) {
        roster.failure = report.rosterFailure;
        if (!roster.failure) {
          roster.last = ansNow();
          report.children.forEach(function (attempt) {
            var ent = attempt.ent, state = health.get(ent.file) || {};
            state.title = ent.title; state.failure = attempt.failure;
            if (!state.failure) {
              state.last = ansNow();
              if (attempt.applied.renderError) state.renderError = attempt.applied.renderError;
              if (attempt.applied.expected) source.set(ent.file, attempt.applied.expected);
            }
            health.set(ent.file, state);
          });
        }
        function paint() { projStatus(roster, health, alarms); }
        projReconcile(source, alarms, paint);
        paint();
      }).catch(function (e) {
        roster.failure = e.message || String(e);
        projStatus(roster, health, alarms);
      }).finally(function () { active = false; });
    }
    poll(true);
    setInterval(function () { poll(false); }, PROJ_TICK);
  }
  function projStatus(roster, health, alarms) {
    function last(state) {
      return state.last ? '（上次成功 ' + ansWhen(state.last, true) + '）' : '（本次打开后还没成功过）';
    }
    function line(kind, text) {
      var el = document.querySelector('[data-proj-status="' + kind + '"]');
      if (!el && text) {
        el = document.createElement('div');
        el.setAttribute('data-proj-status', kind); el.setAttribute('role', 'status');
        el.style.cssText = 'color:var(--red,#b42318);padding:6px 12px;font-weight:600';
        document.body.insertBefore(el, document.body.firstChild);
      }
      if (el) {
        if (kind === 'roster') el.style.cssText = 'color:var(--ink-3,#666);font-size:12px;padding:4px 12px';
        el.textContent = text; el.hidden = !text;
      }
    }
    line('roster', roster.failure ? '各分线的板没读到,下面可能缺项' : '');
    var warnings = [];
    health.forEach(function (state) {
      if (state.failure) warnings.push('子板 ' + state.title + ' 没拉到' + last(state));
      else if (state.renderError) warnings.push('子板 ' + state.title + ' 投影报错：' + state.renderError);
    });
    document.querySelectorAll('.card[data-proj-page]').forEach(function (cd) {
      var state = health.get(cd.getAttribute('data-proj-page')) || {}, tag = cd.querySelector('[data-proj-stale]');
      var stale = Boolean(roster.failure || state.failure);
      if (stale && !tag) {
        tag = document.createElement('span'); tag.setAttribute('data-proj-stale', '');
        tag.style.cssText = 'color:var(--red,#b42318);font-weight:600;margin-right:8px';
        (cd.querySelector('.chips') || cd).prepend(tag);
      }
      if (tag) {
        tag.hidden = !stale;
        tag.textContent = stale ? '已过期' + last(state) : '';
      }
    });
    line('fetch', warnings.join('；'));
    var differences = Array.from(alarms, function (entry) {
      var page = entry[0], alarm = entry[1], state = health.get(page);
      return '子板 ' + (state ? state.title : page) + '（' +
        [alarm.missing.length ? '缺 ' + alarm.missing.join('、') : '',
          alarm.extra.length ? '多 ' + alarm.extra.join('、') : '',
          alarm.failed ? '报警没送达，下轮重试' : ''].filter(Boolean).join('；') + '）';
    });
    line('audit', differences.length ? '子卡对账不一致：' + differences.join('；') : '');
  }
  // 否过什么、为什么：只对内存中的 PROJ_IDS 会漏掉 DOM 插入失败或卡被移走；服务端独查源文件也看不到浏览器 DOM。
  // 每次轮询投影后对账。同一组差异成功入队后不重复发，失败下轮重试，恢复后可报新的差异。
  function projReconcile(source, alarms, paint) {
    var actual = new Map();
    document.querySelectorAll('.card[data-proj-page][data-ack]').forEach(function (cd) {
      if (!inYours(cd) || cd.hidden) return;
      var page = cd.getAttribute('data-proj-page');
      if (!actual.has(page)) actual.set(page, new Set());
      actual.get(page).add(cd.getAttribute('data-ack'));
    });
    new Set(Array.from(source.keys()).concat(Array.from(actual.keys()), Array.from(alarms.keys()))).forEach(function (page) {
      var want = source.get(page) || new Set(), got = actual.get(page) || new Set();
      var missing = Array.from(want).filter(function (id) { return !got.has(id); }).sort();
      var extra = Array.from(got).filter(function (id) { return !want.has(id); }).sort();
      if (!missing.length && !extra.length) { alarms.delete(page); return; }
      var sig = JSON.stringify([missing, extra]), alarm = alarms.get(page);
      if (!alarm || alarm.sig !== sig) {
        alarm = { sig: sig, missing: missing, extra: extra };
        alarms.set(page, alarm);
      }
      if (alarm.sent || alarm.sending) return;
      alarm.sending = true;
      var request = { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: ANS_PAGE, child: page, missing: missing, extra: extra }) };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) request.signal = AbortSignal.timeout(PROJ_TICK);
      fetch('/_projection-issue', request)
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); alarm.sent = true; alarm.failed = false; })
        .catch(function () { alarm.failed = true; })
        .finally(function () { alarm.sending = false; if (alarms.get(page) === alarm) paint(); });
    });
  }
  function projPick(doc) {   // 子板「要你的」里的真卡:有编号、不是机器卡、不是占位卡、不是卡里套的卡
    var zone = '', out = [];
    Array.prototype.forEach.call(doc.querySelectorAll('.zone h2, .sec h2, .b-zone h2, .card'), function (el) {
      if (el.tagName === 'H2') { zone = el.textContent || ''; return; }
      if (zone.indexOf('要你的') < 0) return;
      if (el.parentNode && el.parentNode.closest && el.parentNode.closest('.card')) return;
      var id = el.getAttribute('data-ack') || '';
      if (!id || ANS_MACHINE.test(id) || isYoursPlaceholder(el)) return;
      var machine = false;
      Array.prototype.forEach.call(el.querySelectorAll('.chips .chip'), function (c) { if (/机器生成/.test(c.textContent || '')) machine = true; });
      if (!machine) out.push(el);
    });
    return out;
  }
  function projRowsGist(doc) {   // 一句进度:取子板最近动过的未完成行的「现状:」栏
    var zone = '', best = null, bt = -1;
    Array.prototype.forEach.call(doc.querySelectorAll('.zone h2, .sec h2, .b-zone h2, .card'), function (el) {
      if (el.tagName === 'H2') { zone = el.textContent || ''; return; }
      if (zone.indexOf('你交代的') < 0 || el.hasAttribute('data-sub')) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(el.getAttribute('data-ack') || '')) return;
      Array.prototype.forEach.call(el.querySelectorAll('.crow[data-status]'), function (r) {
        if (!OPEN_ST[r.getAttribute('data-status') || '']) return;
        var mv = rowMovedAt(r), t = mv.t === null ? 0 : mv.t;
        if (best === null || t > bt) { best = { r: r, mv: mv }; bt = t; }
      });
    });
    if (!best) return { s: '', mv: { t: null, src: null } };
    // 1207 复核三轮 ①(负责人 12-07 18:5x:「都写的说这没写现状……那等于没有意义啊」):子板那行连第一整句都取不到(正文空 / 开头就是「下一步:」)
    //   ⇒ 不再回「没写现状」—— 原来这句会以「子线·X:没写现状」原样上父板首屏。
    //   1207 复核四轮 ①:也不拿 data-status 补「在做 / 还没开工」(status 常年不准,推错比不说更糟)⇒ 回空、带 open,
    //   projSub 就不出这一句,父板那行退回用它自己的现状句(dgGist)。
    return { s: ownNow(best.r.querySelector('.why')) || '', mv: best.mv, open: true };
  }
  function projStall(doc, session, now, edited) {
    var zone = '', rows = [], counts = {}, ri = 0, current = now === undefined ? Date.now() : now;
    Array.prototype.forEach.call(doc.querySelectorAll('.zone h2, .sec h2, .b-zone h2, .card'), function (el) {
      if (el.tagName === 'H2') { zone = el.textContent || ''; return; }
      if (zone.indexOf('你交代的') < 0 || el.hasAttribute('data-sub')) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(el.getAttribute('data-ack') || '')) return;
      Array.prototype.forEach.call(el.querySelectorAll('.crow[data-status]'), function (r) {
        var index = ri++, st = r.getAttribute('data-status') || ''; if (!OPEN_ST[st]) return;
        var reasons = [], mv = rowMovedAt(r), f = rowFacts(r);
        if (session) reasons.push(session);
        if (r.hasAttribute('data-chat-new')) reasons.push('群里有新回复要重判');
        if ((st === 'doing' || st === 'blocked') && (!edited || edited.indexOf(index) < 0) && mv.t !== null && (current - mv.t) > DOING_STALE_HOURS * 36e5) reasons.push('超过24小时没动');
        if (f.late > 0) reasons.push('预计日已过');
        var sod = f.open ? stallOverdue(r, current) : null;   // ⭐ 1117 tail-2:子线上「等了 N 个工作日没结果」也投到父板(与 board.py `_child_stall_rows` 同一句;两样都到只写这句)
        if (sod !== null) reasons.push('等了 ' + sod + ' 个工作日没结果');
        else if (f.open && chaseOverdue(r, current, doc) !== null) reasons.push(['decide', 'do', 'nudge'].includes(f.you) ? '等你动但没挂卡' : '叫过没人追');   // 与 board.py `_child_stall_rows` 同一句
        if (reasons.length) { rows.push(r); reasons.forEach(function (s) { counts[s] = (counts[s] || 0) + 1; }); }
      });
    });
    var top = ''; Object.keys(counts).forEach(function (s) { if (!top || counts[s] > counts[top]) top = s; });
    return { n: rows.length, why: top ? top + ' ' + counts[top] + ' 件' : '' };
  }
  function projRefreshStall(ent, doc) {
    var p = ent.row && PROJ_ROWS[ent.row];
    if (!p || p.page !== ent.file || !(doc || p.doc)) return;
    var next = projStall(doc || p.doc, ent.session, undefined, ent.edited);
    if (p.session !== ent.session || JSON.stringify(next) !== JSON.stringify(p.stall)) {
      p.session = ent.session;
      p.stall = next;
      try { paintFirstScreen(); } catch (e) {}
    }
  }
  function projGist(s, n, open) {   // 有没交的投影卡 ⇒ 先说「等你定 N 件」;再接现状一句;都没有 ⇒「都做完了」;还有没做完的行却取不到现状句 ⇒ ''(不说)
    var g = n > 0 ? '等你定 ' + n + ' 件' : '';
    if (s) g = g ? g + ' · ' + s : s;
    return g || (open ? '' : '都做完了');
  }
  function projSub(ack) {
    var p = ack && PROJ_ROWS && PROJ_ROWS[ack];
    if (!p) return '';
    var n = 0;
    ANS_CARDS.forEach(function (rec) { if (rec.page === p.page && !(rec.cd && rec.cd.classList && rec.cd.classList.contains('ans-done'))) n++; });
    var g = p.stall && p.stall.n ? p.stall.n + ' 件停着(' + p.stall.why + ')' : projGist(p.s, n, p.open);
    return g ? p.title + ':' + g : '';
  }
  function projMv(r, mv) {   // 父板那一行「上次动」取父行和子板里晚的那个
    var p = (PROJ_ROWS || {})[(r && r.getAttribute && r.getAttribute('data-ack')) || ''];
    if (!p || !p.mv || p.mv.t === null) return mv;
    return (mv.t === null || p.mv.t > mv.t) ? p.mv : mv;
  }
  function projTag(a, cd) {   // 首屏「要你做的」那一件后面:同色小药丸「来自 子线·X」
    var from = cd && cd.getAttribute && cd.getAttribute('data-proj-from');
    if (!from) return a;
    var m = a.querySelector('.fsx-meta') || a, sp = document.createElement('span');
    sp.classList.add('fsx-proj'); sp.textContent = '来自 ' + from; m.appendChild(sp);
    return a;
  }
  function projAck(cd, page, id) {   // 「标为已看过」记在子板的键下(和子板自己那页同一个键:SLUG = 子板地址里的文件名)
    var key = 'status-board-board:' + encodeURIComponent(String(page)).replace(/\.html?$/i, '') + ':ack', acked = {};
    try { acked = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) {}
    var btn = document.createElement('div');
    btn.className = 'ack';
    var paint = function () { btn.textContent = acked[id] ? '✓ 已看过 · 点开' : '○ 标为已看过'; };
    if (acked[id]) cd.classList.add('acked');
    paint();
    btn.addEventListener('click', function () {
      try { acked = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) {}
      if (acked[id]) { delete acked[id]; cd.classList.remove('acked'); } else { acked[id] = 1; cd.classList.add('acked'); }
      try { localStorage.setItem(key, JSON.stringify(acked)); } catch (e) {}
      paint();
    });
    cd.appendChild(btn);
  }
  function projSubmitPages(page, ids) {
    function submit(pg, keys) {
      return ansPost({ submit: keys }, pg).then(function (map) {
        if (map) ansAdopt(map, pg);
        return map;
      });
    }
    if (page) return submit(page, ids);
    var byPage = new Map();
    ANS_CARDS.forEach(function (rec) {
      if (!rec.page) return;
      if (!byPage.has(rec.page)) byPage.set(rec.page, []);
      byPage.get(rec.page).push(rec.id);
    });
    return Promise.all(Array.from(byPage, function (entry) { return submit(entry[0], entry[1]); }));
  }
  function projApply(ent, text) {
    var doc = new DOMParser().parseFromString(text, 'text/html');
    var gn = doc.querySelector('[data-gen]'), gen = gn && gn.getAttribute('data-gen');
    if (!gen) throw new Error('子板页面缺少版本标记');
    if (PROJ_GEN[ent.file] !== undefined && PROJ_GEN[ent.file] !== gen) {
      showUpdateHint();
      return {};   // 新版尚未投影，继续核这一版的 DOM。
    }
    var picked = projPick(doc);
    var expected = new Set(picked.map(function (cd) { return cd.getAttribute('data-ack'); }));
    try {
      if (PROJ_GEN[ent.file] !== undefined) {
        projRefreshStall(ent, doc);
        return { expected: expected };
      }
      PROJ_GEN[ent.file] = gen;
      if (ent.row) { var gi = projRowsGist(doc); PROJ_ROWS[ent.row] = { title: ent.title, page: ent.file, s: gi.s, mv: gi.mv, open: !!gi.open, doc: doc, session: ent.session, stall: projStall(doc, ent.session, undefined, ent.edited) }; }
      var zy = document.getElementById(['zone-', '要你的'].join('')), zh = zy && zy.querySelector('h2');
      var built = [];
      (zy ? picked : []).forEach(function (src) {
        var id = src.getAttribute('data-ack');
        if (PROJ_IDS[id] !== undefined || document.getElementById(['ack-', id].join('')) || document.getElementById(['proj-', id].join(''))) return;
        var cd = document.importNode(src, true);
        cd.id = 'proj-' + id; cd.setAttribute('data-proj-page', ent.file); cd.setAttribute('data-proj-from', ent.title);
        cd.removeAttribute('data-vz'); cd.removeAttribute('data-ans');
        var chips = cd.querySelector('.chips');
        if (!chips) {
          chips = document.createElement('div'); chips.classList.add('chips');
          var q0 = cd.querySelector('h2.q');
          if (q0 && q0.parentNode) q0.parentNode.insertBefore(chips, q0); else cd.insertBefore(chips, cd.firstChild);
        }
        var tag = document.createElement('span'); tag.classList.add('chip'); tag.classList.add('proj-from'); tag.textContent = '来自 ' + ent.title;
        chips.insertBefore(tag, chips.firstChild);
        built.push(cd);
      });
      if (built.length) {
        var real = null, ph = [];
        document.querySelectorAll('.card').forEach(function (c) { if (!inYours(c)) return; if (isYoursPlaceholder(c)) ph.push(c); else if (!real) real = c; });
        var host = real ? real.parentNode : (ph.length ? ph[0].parentNode : zy.parentNode);
        var before = real ? real : (ph.length ? ph[0].nextSibling : zy.nextSibling);
        built.forEach(function (cd) {
          host.insertBefore(cd, before);
          zoneOf.set(cd, (zh && zh.textContent) || '要你的');
          cd.querySelectorAll('.crow[data-status] > .mk').forEach(function (mk) {
            var st = mk.parentNode.getAttribute('data-status'); if (st === 'blocked') st = 'doing';
            if (GLYPH_ALL[st]) { mk.textContent = GLYPH_ALL[st]; mk.classList.add(MKCLS[st]); }
          });
          projAck(cd, ent.file, cd.getAttribute('data-ack'));
        });
        try { vzAsks(); } catch (e) {}
        try { vzDropDates(); } catch (e) {}
        built.forEach(function (cd) {
          if (typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd)) return;
          cd.setAttribute('data-ans', '1');
          var rec = ansBuild(cd); rec.page = ent.file; ANS_CARDS.push(rec); PROJ_IDS[rec.id] = ent.file;
        });
        if (!PROJ_VIS) {
          PROJ_VIS = true;
          document.addEventListener('visibilitychange', function () {
            if (document.hidden) ANS_CARDS.forEach(function (rec) { if (!rec.page) return; try { clearTimeout(rec.tm); if (rec.localEdit && !rec.queued) ansSave(rec, false, 'draft'); } catch (e) {} });
          });
        }
        if (HTTP && typeof ansFetchRemote === 'function') {
          if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ent.file)] = 'loading';
          (ANS_CARDS || []).forEach(function (r) { if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(r); });
          ansFetchRemote(ent.file, function (res) {
            if (!res || res.stale) return;
            if (!res.j || !res.j.answers || typeof res.j.answers !== 'object' || Array.isArray(res.j.answers)) {
              if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ent.file)] = 'uncertain';
              try { ansDraftRestore(ent.file, true); } catch (e) {}
              ansRefresh();
              return;
            }
            if (res.j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(res.j.late_followups, ent.file);
            ansApplyRemoteMap(res.j.answers, ent.file, res.j.drafts);
            try {
              ansDraftRestore(ent.file);
              if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ent.file)] = 'ready';
            } catch (e) {
              if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ent.file)] = 'uncertain';
            }
            ansRefresh();
          });
        }
        try { ansPropFetch(); } catch (e) {}
        if (!LINK_TICK && ANS_CARDS.some(function (rec) { return rec.lq; })) { LINK_TICK = true; setInterval(ansLinkFetch, 20000); }   // 依据: 与 initAnswers 里方案页那一题同一 20 秒
      } else {
        try {
          if (Object.keys(draftAll(ent.file)).length || Object.keys(draftReadJsonMap(draftWatchKey(ent.file))).length || Object.keys(draftReadJsonMap(draftSettledKey(ent.file))).length) {
            ansDraftRestore(ent.file);
          }
        } catch (e) {}
      }
      orderYours(); ansRefresh();
      var hs = (location.hash || '').slice(1);
      if (hs.indexOf('proj-') === 0) { var tg = document.getElementById(decodeURIComponent(hs)); if (tg) scrollPin(tg, 'start'); }   // 1114:载入时图还在路上,一次瞬时滚动会偏 ⇒ 走 scrollPin
      return { expected: expected };
    } catch (e) { return { expected: expected, renderError: e.message || String(e) }; }
  }
  var ANS_VIS_BOUND = false;
  function ensureAnswerRuntime() {
    if (!ANS_CARDS.length) return;
    if (!ANS_VIS_BOUND) {
      ANS_VIS_BOUND = true;
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) ANS_CARDS.forEach(function (rec) { if (rec.page) return; try { clearTimeout(rec.tm); if (rec.localEdit && !rec.queued) ansSave(rec, false, 'draft'); } catch (e) {} });   // 投影卡由 projApply 那份管
      });
    }
    if (!HTTP) return;
    try { ansPropFetch(); } catch (e) {}
    if (!LINK_TICK && ANS_CARDS.some(function (rec) { return rec.lq; })) {   // 1020:他可能正开着方案页在答 ⇒ 板这边隔一会儿再取一次那一题
      LINK_TICK = true; setInterval(ansLinkFetch, 20000);
      document.addEventListener('visibilitychange', function () { if (!document.hidden) ansLinkFetch(); });
    }
  }
  function initAnswers() { try {
    if (ANS_CARDS.length) return;
    document.querySelectorAll('.card').forEach(function (cd) {
      if (!ansIsAuthorCard(cd) || cd.hasAttribute('data-ans')) return;
      // 旧版伺服标注只有选项汇总，等题目清单回来再显示实际答题进度。
      var badge = cd.querySelector('[data-proposal-answer]');
      if (badge) badge.textContent = '已在方案页答复';
      cd.setAttribute('data-ans', '1');
      try { ANS_CARDS.push(ansBuild(cd)); } catch (e) {}
    });
    if (!ANS_CARDS.length) { try { ansDraftRestore(); } catch (e) {} return; }   // 1021 晚:卡全被收走了,写了没交出去的字照样要摆出来
    // 面板收起时也立刻存草稿（绝不发送）
    ensureAnswerRuntime();
    if (!HTTP) return;
    if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ANS_PAGE)] = 'loading';
    (ANS_CARDS || []).forEach(function (r) { if (typeof ansPaintDirectPass === 'function') ansPaintDirectPass(r); });
    ansFetchRemote(ANS_PAGE, function (res) {
      if (res && res.stale) return;
      var j = res && res.j;
      if (!j || !j.answers || typeof j.answers !== 'object' || Array.isArray(j.answers)) {
        if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ANS_PAGE)] = 'uncertain';
        try { ansDraftRestore(undefined, true); } catch (e) {}
        ansRefresh();
        return;
      }   // 接口不在 / 回的不是那个形状 ⇒ 当没有答案,板照常并从 watch 兜底恢复
      if (j.late_followups && typeof ansAdoptLateFollowups === 'function') ansAdoptLateFollowups(j.late_followups, ANS_PAGE);
      ansApplyRemoteMap(j.answers, undefined, j.drafts);
      ansOrder();
      try {
        ansDraftRestore();
        if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ANS_PAGE)] = 'ready';
      } catch (e) {
        if (typeof ANS_DIRECT_BOOT === 'object' && ANS_DIRECT_BOOT) ANS_DIRECT_BOOT[draftPageId(ANS_PAGE)] = 'uncertain';
      }
      ansRefresh();
    });
    ansPropFetch();
  } catch (e) {} }

  // ⭐⭐ 同侪条:在**每一块板**上告诉他「别的线要不要你」(负责人 2026-08-28 拍)。
  //
  //   他原话:「我现在基本都只看状态板了……最多扫一眼最近一条消息」。
  //   而他看板的方式是「切到哪条对话就看哪块板」⇒ **别的线在等他拍什么,他看不到**。
  //   总览页有这份数据,但它在**一次点击之外**,而「他会去点」是本体系反复证伪过的假设
  //   (Chrome 收藏、「详见完整记录」都是同一个形状:多一步就等于没有)。
  //
  //   ⚠ 只放三样:线名 / 多久没动 / 等你拍几件。**不放内容** —— 它是导航,不是第二真相源。
  //   数据由 `boards-index.py` 写进 `_peers.json`,取不到就整条不显示(宁可没有,不要错的)。
  function paintPeers() {
    // ⚠⚠ 必须解码(设计系统 v2.2 2026-08-28 面板内实测报回):
    //   `location.pathname` 是**百分号编码**的(`%E6%99%BA…`),而 `_peers.json` 里是**原始中文**
    //   ⇒ 两边永远不等 ⇒ **中文名的板排除不掉自己**:把自己列进 pill、标题数字也多算本板那几件。
    //   ⭐ 它躲过我验收的原因值得单独记:`ios.html` 是纯 ASCII,编码前后一样 ⇒
    //     **我自己那块板恰好是唯一不发作的**。与 `--dim` 那次一模一样(5 块坏 4 块,好的那块是 iOS)。
    //   ⇒ 判据(设计系统线提的,我认领):**改共享层之后,拿一块「不是自己那块」的板验。**
    var _raw = location.pathname.split('/').pop() || '';
    var self;
    try { self = decodeURIComponent(_raw).toLowerCase(); }
    catch (e) { self = _raw.toLowerCase(); }   // 畸形转义会抛,退回原值总比整条不显示好
    var host = document.getElementById('peers');
    if (!host) return;
    // ⭐⭐ 0918 负责人推翻了我的第一版:「**别的线还有多少件事情要你做,如果跟当前我看的这条线没有关系,
    //   你根本不用放在上面。**…除非 iOS 线的某个事情卡住了你状态板线的某个事项…**只有这种情况下**,
    //   你才应该在状态板线上把这个事情展示出来。」
    //   ⚠ 我提的是「收成一行」—— **收起来 ≠ 不显示**,他连那一行都不想看到跟本线无关的东西。
    //   ⇒ 名单由 `board.py sync` 从本线 `.queue.json` 的 `blocked_by` 结构位算出来,写在 data-only 上。
    //   ⛔ **名单为空 ⇒ 整条不渲染**(连标题都不要)。这一侧是安全的:漏显示只是少一条导航,
    //     而错显示会让他每块板都扫一遍跟自己无关的东西 —— 那正是他要我删掉的。
    var only = (host.getAttribute('data-only') || '').trim();
    var onlySet = only ? only.toLowerCase().split(/\s+/) : [];
    if (!onlySet.length) { host.textContent = ''; host.style.display = 'none'; return; }
    host.style.display = '';
    // ⚠ 挂载点由 `board.py sync` 写在**页脚那一段**里(那是 sync 唯一能稳定重建的区域),
    //   而这条导航必须在**最上面**才有用 —— 他只看板顶那一屏。所以第一次渲染时把它搬上去。
    //   ⭐ 2026-08-28 实证 ①:不搬的话机检全绿(`hostExists:true`、数据也对)、而**截图里根本看不见**
    //     —— 「绿了但不是我要的那个绿」,只有渲图看得出来。
    //   ⭐⭐ 实证 ②(总控 v5.3 同日报回,**推翻了我的第一版锚点**):首版用
    //     `.northstar || .zone` 定位 —— 而**三块板一个 .northstar 都没有**,且总控那块板
    //     唯一一处 `class="zone"` **出现在注释里**(kit 自己的注释逐字引用了它)⇒
    //     `querySelector` 返回 null ⇒ 整条搬运没跑,条子留在页脚,**要滚 8,600px 才看得见**。
    //     ⇒ 锚点必须挑**每块板都保证存在**的:`#freshness`(板顶那行「生成于…·N 分钟前」)
    //       —— 6 块板各 1 个,且 lint 强制 `data-gen` 必须在 HTML 属性上,它不会消失。
    //   ⚠ 同族:「文本级匹配会咬到注释」——这次是 CSS 选择器咬到注释里的 class 字符串。
    var anchor = document.getElementById('freshness');
    if (anchor && anchor.parentNode) {
      if (host.previousElementSibling !== anchor) {
        anchor.parentNode.insertBefore(host, anchor.nextSibling);
      }
    } else {
      var alt = document.querySelector('.northstar') || document.querySelector('.zone');
      if (alt && alt.parentNode && host.nextElementSibling !== alt) alt.parentNode.insertBefore(host, alt);
    }
    fetch(paneUrl('./_peers.json', PANE_S), { cache: 'no-store' })   // 1110 面板归属:同上
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (list) {
        if (!list || !list.length) return;
        // ⚠ 用 DOM API 建、classList.add 加类,**不用字符串拼 HTML**:
        //   lint 的孤儿类检查靠扫 `className=` / `classList.add(...)` 才看得见运行时注入的类;
        //   拼字符串的话这些类对它是隐形的(而且会把 JS 碎片喂给它的 `class="…"` 正则)。
        // ⭐ 分三档,不是二值隐藏(负责人 2026-08-28 提,他撞到的是「AI平台-运维 迁去 Codex 了、
        //   三十多小时没动,却还挂在『别的线等你拍』最前面」)。
        //
        //   ⚠ 他建议按时间隐藏,方向对,但**有个坑必须绕开**:
        //     「久没动」和「不需要你」**不是一回事** —— 一条线可能**正是因为卡在他身上**才不动。
        //     那种情况下按时间隐藏,恰好把最该看见的藏起来。而两者的数据**长得一模一样**。
        //   ⭐ 这正是本板自己踩过的坑:「排队中的活」那次折叠,让「0 张能开工」和
        //     「0 张待办」看起来一样,他当场误读。结论是 **不许静默隐藏,要先摆总数**。
        //
        //   ⇒ 做法:久没动的**不占 pill 位置**,但归进一行小字;
        //     而其中 **pending>0 的要点名**(只给数字他分不出是哪条),
        //     并把「它可能真在等你 / 也可能那块板该撤了」两种读法一起写出来 —— 只有他能分。
        var STALE_H = 10;                       // 超过这么久没动就降级(负责人给的数)
        var now = Date.now() / 1000, rows = [], asks = 0, dorm = [], dormAsk = 0;
        list.forEach(function (p) {
          if ((p.file || '').toLowerCase() === self || p.archived) return;
          if (onlySet.indexOf((p.file || '').toLowerCase()) < 0) return;   // ⭐ 不卡着本线的一件都不出现
          var min = p.epoch ? Math.round((now - p.epoch) / 60) : null;
          var need = (p.pending || 0) > 0;
          if (min !== null && min > STALE_H * 60) {
            dorm.push({ name: String(p.title || p.file).replace(/\s*状态板\s*$/, ''),
                        h: Math.round(min / 60), pending: p.pending || 0, file: p.file });
            if (need) dormAsk += p.pending;
            return;                             // 不进 pill 行
          }
          if (need) asks += p.pending;
          var a = document.createElement('a');
          a.classList.add('peer');
          if (need) a.classList.add('peer-need');
          if (min !== null && min > 180) a.classList.add('peer-stale');
          a.href = './' + encodeURIComponent(p.file);
          var nm = document.createElement('b');
          nm.textContent = String(p.title || p.file).replace(/\s*状态板\s*$/, '');
          a.appendChild(nm);
          if (need) {
            var n = document.createElement('span');
            n.classList.add('peer-n');
            n.textContent = '要你的 ' + p.pending;
            a.appendChild(n);
          }
          var ag = document.createElement('span');
          ag.classList.add('peer-age');
          ag.textContent = (min === null ? '?' : (min < 60 ? min + ' 分钟' : Math.round(min / 60) + ' 小时')) + '前';
          a.appendChild(ag);
          rows.push(a);
        });
        host.textContent = '';
        if (!rows.length) return;
        var t = document.createElement('div');
        t.classList.add('peers-t');
        // ⭐ 文案要答「它凭什么出现在这块板上」—— 只有一个答案:它卡着本线的事。
        t.appendChild(document.createTextNode('⚠ '));
        var strong = document.createElement('b');
        strong.textContent = rows.length + ' 条线卡着这块板上的事';
        t.appendChild(strong);
        t.appendChild(document.createTextNode(
          asks ? '（其中 ' + asks + ' 件是在等你）—— 点进去看' : ' —— 点进去看'));
        var row = document.createElement('div');
        row.classList.add('peers-row');
        rows.forEach(function (a) { row.appendChild(a); });
        host.appendChild(t);
        host.appendChild(row);

        // ⭐ 久没动的那一行 —— 不静默丢掉,但也不占最醒目的位置
        if (dorm.length) {
          var d = document.createElement('div');
          d.classList.add('peers-dorm');
          dorm.sort(function (a, b) { return b.pending - a.pending || b.h - a.h; });
          d.appendChild(document.createTextNode('其中 ' + dorm.length + ' 条 ≥' + STALE_H + ' 小时没动'));
          if (dormAsk) {
            // ⚠ 点名,不能只给数字:「它真在等你」和「那块板没人管了」数据一样,只有他能分
            d.appendChild(document.createTextNode('，其中仍标着要你的：'));
            dorm.filter(function (x) { return x.pending > 0; }).forEach(function (x, i) {
              if (i) d.appendChild(document.createTextNode('、'));
              var a2 = document.createElement('a');
              a2.classList.add('peer-dorm-link');
              a2.href = './' + encodeURIComponent(x.file);
              a2.textContent = x.name + '(' + x.h + 'h · ' + x.pending + ' 件)';
              d.appendChild(a2);
            });
            var hint = document.createElement('span');
            hint.classList.add('peers-dorm-hint');
            hint.textContent = ' —— 要么它真在等你，要么那块板该撤了';
            d.appendChild(hint);
          } else {
            d.appendChild(document.createTextNode('，都没有要你的'));
          }
          host.appendChild(d);
        }
      })
      .catch(function () { /* 取不到就不显示 —— 导航条错了比没有更糟 */ });
  }
  // ⭐⭐ 1203 首屏分栏(负责人 12-03 11:17 在卡上选「按这个改,分两步」:「可以先这么改吧，先试一下吧……先优化一轮吧。」;
  //   诊断 readability-1202/diag-opus.md 第 7 节「靠渲染改」那一列,示意 readability-1202/mock2 他批过)。第一步只改显示,写板闸另做。
  //   「真卡着」「在等别人」「在推进的」每一行改成分栏:在推进 = 事名 / 现状 / 下一步 / 要你;卡着、在等 = 事名 / 卡在 / 等了 / 下一步 / 要你。
  //   旧行没有分栏字段 ⇒ 从行里现成的东西取,取不到的栏照实写「没写」,不编:
  //     现状 = 正文里下结论的那一句(按结果词打分挑,不死取第一句 —— 诊断:第一句多半是流水 / 背景,95 行里 60 行答非所问);
  //     下一步 = 正文「下一步:」后那句,其次 data-eta-what;交付日不是今天就写「MM-DD 交」(诊断:6 行「今天交」写的其实是明天);
  //     卡在 = data-wait-for;等了 = 机器从开始等的那天算(决定表第 5 项 / data-wait-first / data-fp0 取早的)+ 追过几次;
  //     要你 = 作者写的 data-you(kit 写回的默认值不算)或正文「要你:」+ 对应的卡。
  //   红色只给超期、等太久、要他出手三种,且只标在事名前一枚短标签上;今天到期不再整行标红。起点未核 / 原定 未记录 / 顺延次数不上首屏(留给写板提示与巡检)。
  //   现状以「做完了 / 已结案 / 你定了暂缓」开头的,不再挂在三块里,收进页底一行「另有 N 件做完待你验收或已搁置 ▸」。
  //   在等的是 Codex / 子线 / 本线 / 别的 AI 线的,不算「在等别人」,回到在推进。
  //   ⚠ 只在画好的首屏上就地改(paintFirstScreen 的分块规则、计数、台账一个字不动);出错由调用处吞掉,退回原来的样子。
  //   否过什么:⛔ 直接改 paintFirstScreen 里的 line() 调用处 —— 那几处被自检逐字钉着、又是分块规则的正本,改显示不该动分块;
  //     ⛔ 按人名表认 AI 线 —— 线名都带「-」(示例-基建 / 客户项目甲-总控),加上 Codex / Claude / 子线 / 本线 几个词就够,新线不用维护表。
  function fsCols(grid, cx) {
    var now = cx.now, t0 = today0(), DAY = 864e5, SHOW = 3;
    function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) cls.split(' ').forEach(function (k) { e.classList.add(k); }); if (txt != null) e.textContent = txt; return e; }
    function miss(t) { return el('span', 'nx-miss', t); }
    function plain(node) {
      if (!node) return '';
      var c = (node.querySelector('.tame-full') || node).cloneNode(true);
      Array.prototype.forEach.call(c.querySelectorAll('.rtl-more, .tame-more, .tame-sum, .xref-t, .rbaton, .rafter, .rchat, .rack, [data-wait-origin]'), function (x) { x.remove(); });
      return (c.textContent || '').replace(/\s+/g, ' ').trim();
    }
    // 事名:去掉出处前缀「MM-DD 你说 / 你问 / 你交代:」「(17:0x 问)」「X 转(…):」和句尾带时刻 / 出处的括号;CSS 截 1 行
    function nxName(s) {
      s = String(s || '').replace(/\s+/g, ' ').trim();
      // 打头的日子 / 钟点只在后面紧跟出处(「你问:」「(…)」「经…线:」「X 转:」)时才算出处去掉;「12-04 周五约人走一遍」这种日子是事情本身
      var pre = /^(?:\d{2}-\d{2}\s*)?(?:\d{1,2}:\d[\dx]\s*)?/.exec(s)[0], rest = s.slice(pre.length);
      //   单独一个过去的日子(早于今天)打头 = 记下这件的日子,也去掉;今天及以后的日子是事情本身的日子,留着
      var past = !!pre && !/:/.test(pre) && pre.trim() < fmtMD(t0);
      var t = (past || pre && /^(?:[（(]|经|(?:你|他|负责人)?\s*(?:说|问|交代|定|要|提|报|追问|打回)\s*(?:[（(]|[:：])|[^\s:：（）()]{1,10}转)/.test(rest) ? rest : s)
        // 1207 读不下去(readable1207,示例-运维 首屏):「经 AI平台 v2.4 线#3b71:写店慢…」首屏只剩「经 AI平台 v2.4 线#3b71」、「经 消息分发员(服务器/CI运维群 16:42):团队美国 VPN 很慢」
        //   出处挤掉事名 —— 下面那条「经 … 线」要求「线」后紧跟冒号,「#编号」「(群 16:42)」括号里的钟点冒号都会让它失手。
        //   ⇒ 先把「经 <到第一个括号外冒号为止>:」整段剥掉;出处那段得像出处(有 线 / 员 / 群 / 转 / # / 括号 / 版本号 / 空格),「经过两轮测试:…」不剥
        .replace(/^经\s*((?:[^:：（）()「」『』]|[（(][^（）()]{0,80}[）)]){1,60}?)[:：]\s*(?=\S)/, function (m, src) { return /线|员|群|转|#|[（(]|v\d|\s/.test(src) ? '' : m; })
        .replace(/^经\s*[^:：]{1,40}?线\s*(?:[（(][^（）()]{0,80}[）)])?\s*[:：]\s*/, '')   // 「经 示例-基建 v3.5 线:」「经 X v2.7 线(12-03 11:47 你在它板卡 … 问):」是从哪条线转来的,同属出处
        .replace(/^经\s*[^\s:：（）()]{1,12}\s*[:：]\s*/, '')   // 「经示例-选品:」
        .replace(/^[^:：（）()]{1,12}?转来?(?:\s*[（(][^（）()]{0,40}[）)])?\s*[:：]\s*/, '')   // 「AI 平台转来:」「财务线转(…):」
        .replace(/^[（(][^（）()]{0,24}[）)]\s*/, '')
        .replace(/^(?:经\S{1,8}转\s*)?(?:你|他|负责人)?\s*(?:说|问|交代|定|要|提|报|追问|打回)(?:\s*[（(][^（）()]{0,40}[）)])?\s*[:：]\s*/, '')
        .replace(/^[^\s:：（）()]{1,10}转(?:\s*[（(][^（）()]{0,40}[）)])?\s*[:：]\s*/, '')
        // 1207 客户项目甲:「经 X 线:你 12-02 17:4x 问「客户项目甲…」」剥掉「经 X 线:」后剩「你 12-02 17:4x 问…」,上面几条不认带日子 / 钟点的「你 … 问」⇒ 这里补剥
        //   「你交代的（12-04 17:0x）：读…」也是出处(否则剥成「的：读…」);只有带日子 / 钟点、或后面跟冒号 / 引号时才剥 ——「你说的那个开关」是事情本身,不剥
        .replace(/^(?:你|他|负责人)\s*(\d{2}-\d{2}\s*)?(\d{1,2}:\d[\dx]\s*)?(?:截图|当面|亲口|在群里|私聊|语音)?\s*(?:说|问|交代|让|要求|追问|打回)(的?\s*[（(][^（）()]{0,40}[）)]\s*[:：]|的\s*[:：]|了?\s*[:：]|了?\s*(?=[「“『]))?\s*/,
          function (m, d, c, tail) { return d || c || tail ? '' : m; })
        .replace(/\s*[（(][^（）()]{0,40}[）)]\s*$/, function (m) { return /\d{1,2}:\d|\d{2}-\d{2}|你|问|说|聊天|录音|转|经|线/.test(m) ? '' : m; })
        .trim();
      t = t || s;
      // 1207 剥完只剩出处 / 编号(标题本身就只写了「经 X 线#3b71」)⇒ 写原因,不把编号当事名摆给他
      var src0 = /^经\s*([^:：，,。；;]{1,24}?)\s*(?:v[\d.]+\s*)?(?:线|员|群)?\s*(?:[（(]?#[\w-]{2,12}[）)]?)?$/.exec(t);
      if (src0 && /线|员|群|#/.test(t)) return src0[1].replace(/\s*v[\d.]+$/, '') + ' 转来的事(标题没写是哪件)';
      if (/^(?:#?[0-9a-f]{4,8}|#\d{2,}|r\d{4}-[0-9a-f]{4}|ask-[0-9a-f]{4,12})$/i.test(t)) return '标题只写了编号,没写是哪件事';
      // 事名只露一行:太长先去括号里的细节,还长且第一个逗号 / 冒号前那半句够说清(8–28 字)就只留那半句;全文在悬停提示和下面台账那一行里
      if (Array.from(t).length > NAME_MAX) {
        var np = t.replace(/\s*[（(][^（）()]*[）)]/g, '').trim() || t;
        var hc = /^(.{8,36}?)\s*(?:[，,；;]|(?<!\d)[：:]|[：:](?![\dx]))/.exec(np);   // 1207 readable:28 → 36,事名在首屏可折两行(kit.css .fsx-dg-row .nx-t),不再省略号截半   // 1207:钟点里的冒号(17:4x)不是断句处,否则截成「你 12-02 17」
        t = Array.from(np).length > NAME_MAX && hc ? hc[1] : np;
      }
      return t;
    }
    var NAME_MAX = 28;
    // 1203 第二步:写板 --name 给的事名(落行上 data-name,≤24 字,作者亲手写)原样用;没有才从标题剥出处(旧写法的行照旧)
    function rowName(r, full) { var nm = ((r && r.getAttribute('data-name')) || '').replace(/\s+/g, ' ').trim(); return nm || nxName(full); }
    // 行里的卡号 / 行号 / 会话号 / 长串单号他看不懂(负责人 11-17:卡上不写卡号这类只有 AI 懂的指路)⇒ 首屏分栏的可见字换成人话或去掉;原文留在悬停提示和台账那一行
    function deid(x) {
      return String(x || '')
        .replace(/(?:会话|session)\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '某条会话')
        .replace(/\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
        .replace(/(卡?)(\s*#?)ask-[0-9a-f]{4,12}\b/gi, function (m, k, sp, off, all) { return /[A-Za-z]/.test(all.charAt(off + k.length + sp.length - 1) || '') && !k && !sp ? m : '那张卡'; })
        .replace(/#?(?:bk-|row-)?r\d{4}-[0-9a-f]{4}\b/g, '那一行')
        .replace(/\s*(?:#\s*)?\d{12,}/g, '')
        .replace(/\b20\d\d-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::\d\d)?(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, '$1-$2 $3:$4')   // 机器时间戳「2026-11-30T09:47+08:00」→「11-30 09:47」
        .replace(/\b20\d\d-(\d\d-\d\d)\b/g, '$1')
        .replace(/[（(]\s*[）)]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
    }
    function deidNode(root) {
      var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), tn, all = [];
      while ((tn = w.nextNode())) all.push(tn);
      all.forEach(function (n) { var v = deid(n.data); if (v !== n.data.trim()) n.data = (/^\s/.test(n.data) ? ' ' : '') + v + (/\s$/.test(n.data) && v ? ' ' : ''); });
    }
    // 卡在 / 下一步栏:超过 30 字就去掉括号里的细节(示意里这两栏都是一句话;括号里的原文在台账那一行)
    function noParen(x) { x = deid(x); if (Array.from(x).length <= 30) return x; var y = x.replace(/\s*[（(][^（）()]*[）)]/g, '').trim(); return y || x; }
    var YOU_RE = /(?:^|[\s。，；;、·,])要你\s*[:：]\s*([^\n。；;]+)/;
    // 切句:引号 / 括号里的句号不切(「从「…;…」中拆出」那种);写板命令追加的「· 预计改到 X:…」「· 并进了 N 件:…」不算正文
    function sentences(t) {
      var out = [], cur = '', depth = 0;
      Array.from(String(t || '').replace(/(?:^|\s*·\s*)(?:预计改到|并进了)[^·]*/g, '')).forEach(function (ch) {
        cur += ch;
        if ('「『“（('.indexOf(ch) >= 0) depth++; else if ('」』”）)'.indexOf(ch) >= 0) depth = Math.max(0, depth - 1);
        else if (!depth && '。；;!！?？'.indexOf(ch) >= 0) { out.push(cur); cur = ''; }
      });
      out.push(cur);
      return out.map(function (x) { return x.trim(); }).filter(Boolean);
    }
    // 显示用:长句去掉括号里的细节;冒号前那半句就是结论的,只留那半句
    function brief(s) {
      if (Array.from(s).length > 30) s = s.replace(/\s*[（(][^（）()]*[）)]/g, '');
      var c = /^([^：:]{4,24})[：:](.{20,})$/.exec(s);
      if (c && RESULT_RE.test(c[1])) s = c[1] + '。';
      return s.replace(/\s+/g, ' ').trim();
    }
    var RESULT_RE = /已|还没|没有|卡在|做好|装上|修好|查清|查明|结论|答案|核过|核对|通过|上线|完成|恢复|无误|对得上|改好|改成|发出|发不出|能用|不能|失败|跑通|跑过|在跑|合进|合并|默认|已是|根因/;
    // 现状:按句打分挑下结论的那句(结果词加分;时刻开头 / 复述他的话 / 数字堆 / 残句减分;同分取靠前的)
    function nxNow(txt) {
      var best = null, bs = -99, own = null;
      // 1203 第二步:分栏写法(board.py row --now)拼成「现状:…。下一步:…。要你:…。」,「现状:」那句是作者亲手写的结论 ⇒ 原样显示,不打分、不经 brief() 改写
      own = ownNow(txt);
      if (own !== null) return own;
      sentences(txt).forEach(function (s0, i) {
        var s = s0.replace(/^(?:现状|进展|结论)\s*[:：]\s*/, '').replace(/^经\s*[^:：]{1,40}?线\s*(?:[（(][^（）()]{0,80}[）)])?\s*[:：]\s*/, '');   // 正文开头「经 X 线:」也是出处,不进现状
        if (/^(?:下一步|要你)\s*[:：]/.test(s) || s.length < 4 || /^从「.*」中?拆出/.test(s)) return;
        var sc = /^(?:现状|结论)\s*[:：]/.test(s0) ? 5 : 0;
        if (RESULT_RE.test(s)) sc += 2;
        if (/^(?:\d{1,2}:\d|\d{2}-\d{2}\s*\d{1,2}:\d|在做\s*[:：]|①)/.test(s)) sc -= 1;
        if (/你说|你问|负责人|打回|原话|之前一直|背景|出处|经\S{1,6}转|^你\s*\S{0,12}(?:批了|说了?|问了?|定了)/.test(s)) sc -= 3;
        if ((s.match(/\d+(?:[.,]\d+)*/g) || []).length >= 5) sc -= 1;
        if (s.length < 10) sc -= 2;
        if (s.length > 80) sc -= 1;
        if (sc > bs) { bs = sc; best = s; }
      });
      return best === null || bs <= -3 ? null : brief(best);
    }
    // 交付日:下一步里写了 MM-DD 取它;写了明早 / 明天取明天;都没有取预计日
    function nxDay(text, f) {
      var m = /(?:^|[^\d])(\d{1,2})-(\d{1,2})(?![\d])/.exec(text || '');
      if (m) { var d = mdDate(m[1], m[2], 'near'); if (d !== null) return d; }
      if (/明[早天晚]|明日/.test(text || '')) return t0 + DAY;
      return f.eta;
    }
    function waitStart(r) {
      var d = cx.classified && cx.classified[r.getAttribute('data-ack')];
      var ts = [d && d.length > 4 ? stampMs(d[4]) : null, stampMs(r.getAttribute('data-wait-first')), stampMs(r.getAttribute('data-fp0'))].filter(function (t) { return t !== null; });
      return ts.length ? Math.min.apply(null, ts) : null;
    }
    function youCard(r) {
      var ack = r.getAttribute('data-ack') || '', id = r.getAttribute('data-you-card') || '', hit = null;
      document.querySelectorAll('article.card').forEach(function (cd) {
        if (hit || cd.classList.contains('ans-done') || cd.closest('.fsx-grid')) return;
        if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
        if ((id && cd.getAttribute('data-ack') === id) || (ack && ((cd.getAttribute('data-accept-rows') || '').split(/\s+/).indexOf(ack) >= 0
          || Array.prototype.some.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) { return a.getAttribute('href') === '#row-' + ack; })))) hit = cd;
      });
      return hit;
    }
    var YOU_K = { decide: '要你定', 'do': '要你做', nudge: '要你去催', stuck: '要你出手' };
    function nxYou(r, txt) {
      var ys = r.getAttribute('data-you-src'), yr = ys === null ? r.getAttribute('data-you') : (ys === '' ? null : ys);
      var ym = YOU_RE.exec(txt), said = ym ? ym[1].trim() : '';
      var dd = el('dd', 'nx-you');
      if (YOU_K[yr]) {
        dd.appendChild(el('span', 'nx-y1', YOU_K[yr]));
        var card = youCard(r);
        if (said && !/^(?:无|不用|没有)/.test(said)) dd.appendChild(document.createTextNode(':' + said));
        if (card) {
          var go = el('span', 'nx-go', '→ 去那张卡');
          go.setAttribute('role', 'link');
          go.addEventListener('click', function (ev) { ev.preventDefault(); ev.stopPropagation(); for (var d = card.parentNode; d; d = d.parentNode) { if (d.tagName === 'DETAILS') d.open = true; } scrollPin(card, 'start'); });
          dd.appendChild(document.createTextNode(' ')); dd.appendChild(go);
        } else if (!said) { dd.appendChild(document.createTextNode(':')); dd.appendChild(miss('没写定什么、也没挂卡')); }
      } else if (yr === 'wait' || /^(?:无|不用|没有|不需要)/.test(said)) dd.appendChild(el('span', 'nx-y0', '不用'));
      else if (said) dd.textContent = said;
      else dd.appendChild(miss('没写'));
      return dd;
    }
    function isCols(txt) { return /^(?:现状|下一步|要你)\s*[:：]/.test(String(txt || '').trim()); }   // 分栏写法拼出来的现状以栏名打头
    function nxNext(r, f, txt, wantDay, watch) {
      var dd = el('dd'), m = lastNext(txt);
      var s = (m ? m[1].split(/\s*(?:[，,·]|\s)\s*要(?:不要)?你\s*[:：]/)[0] : (r.getAttribute('data-eta-what') || '')).replace(/\s*·\s*(?:预计改到|并进了)[\s\S]*$/, '').trim();
      var day = nxDay(s, f);
      // 折叠里「修完了等到点自动核」「定了日子到时再看」的行:没写下一步时,盯的那天就是下一步,不写「没写」
      if (!s && watch && day !== null) { dd.textContent = (day === t0 ? '今天' : fmtMD(day)) + ' 到点再看'; return dd; }
      if (s) dd.appendChild(document.createTextNode(isCols(txt) ? s : noParen(s))); else dd.appendChild(miss('没写'));
      if (wantDay) {
        if (day === null) { if (s) { dd.appendChild(document.createTextNode(' ')); dd.appendChild(miss('没写哪天')); } }
        else if (day >= t0) { dd.appendChild(document.createTextNode(' ')); dd.appendChild(el('span', 'nx-when', day === t0 ? '今天交' : fmtMD(day) + ' 交')); }
      }
      return dd;
    }
    // 红色:只给超期、等太久、要他出手;其余机器标签(今天到期、没写在等谁、群里有新回复……)用中性色,数据质量标签不上首屏
    function nxTag(it) {
      var f = it.f, c0 = String(it.chip || '').split(' · ')[0], m;
      if (it.youIdle) return ['red', c0 || '等你,还没挂卡'];
      if (f.open && f.late > 0) return ['red', '超期 ' + f.late + ' 天'];
      if ((m = /日子 \S+ 过了 (\d+) 天没核|过了预计 (\d+) 天/.exec(String(it.chip || '')))) return ['red', '超期 ' + (m[1] || m[2]) + ' 天'];
      if (it.chase && /^等了 |没人追|没结果/.test(c0)) return ['red', c0];
      if (!c0 || /起点未核|原定|顺延|^在等 |^排在「|^观察到|^待处理$|^等(?!了)|^今天交|^上次动|^也等你|^子线在做|^已等|^已追/.test(c0)) return null;
      return ['', c0];
    }
    function doneLike(s) { return /^(?:做完了|已做完|已完成|已结案|结案了|已经结案|已搁置|先搁着|你定了?(?:先)?(?:暂缓|搁置|不做)|按(?:你|负责人)\S{0,6}(?:决定|定的)\S{0,2}暂缓|你说(?:先)?(?:搁着|后面再谈|暂缓))/.test(s || ''); }
    function isAiWho(w, wf) { return /codex|claude|harness|子线|本线|^AI|AI平台/i.test(w || '') || /\S-\S/.test(w || '') || ((!w || w === '其它') && /codex|claude|子线|本线/i.test(wf || '')); }
    function colRow(it, kind) {
      var r = it.r, f = it.f, txt = plain(f.why) || plain(f.act);
      var a = el('a', 'fsx-row nx-row'); a.href = '#' + (r.id || '');
      a.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(r); });
      var full = it.title || rowTitleText(r); a.title = full;
      var t = el('span', 'nx-t'), tag = nxTag(it);
      if (tag) t.appendChild(el('span', tag[0] === 'red' ? 'nx-tag nx-red' : 'nx-tag', tag[1]));
      t.appendChild(document.createTextNode(rowName(r, full)));
      a.appendChild(t);
      var kv = el('dl', 'nx-kv');
      function put(k, dd) { kv.appendChild(el('dt', '', k)); kv.appendChild(dd); }
      if (kind === 'doing' || kind === 'watch') {
        var ps = projSub(r.getAttribute('data-ack') || ''), nw = ps || ownNow(plain(f.why)), d1 = el('dd');   // 1207:只认「现状:」那栏,见 ownNow
        if (nw) { d1.textContent = nw; put('现状', d1); }   // 1207 readable:「没写现状」是给 AI 的提示,他看到没意义 ⇒ 没写就不画这一栏(写板那边拒写缺现状)
        put('下一步', nxNext(r, f, txt, true, kind === 'watch'));
      } else {
        var d2 = el('dd'), wf = (f.waitFor || '').replace(/^\s*日子\s*[:：]\s*/, '日子:');
        var qm = /^排在「[^」]*」后面[^·]*/.exec(String(it.chip || ''));
        if (it.who && it.who !== '其它' && wf.indexOf(it.who) < 0) wf = it.who + (wf ? ':' + wf : '');
        if (wf) d2.textContent = isCols(txt) ? wf : noParen(wf); else if (qm) d2.textContent = qm[0]; else d2.appendChild(miss('没写'));
        put('卡在', d2);
        var st = waitStart(r), n = parseInt(r.getAttribute('data-chase-n') || '0', 10) || 0, d3 = el('dd');
        if (st === null) d3.appendChild(miss('没写从哪天开始等'));
        else {   // 按工作日数(周六日不计;和「等了 N 个工作日没结果」同一个 workdaysBetween):开始等那天到今天跨过几个工作日。日历天会把 12-01 起写成「1 天」(按满 24 小时取整),和括号里的日子对不上
          var sd0 = new Date(st); sd0.setHours(0, 0, 0, 0);
          var dn = sd0.getTime() >= t0 ? 0 : workdaysBetween(sd0.getTime(), t0);
          d3.textContent = sd0.getTime() >= t0 ? '今天开始等' : (dn ? dn + ' 个工作日' : '不到 1 个工作日') + '(' + fmtMD(st) + ' 起)';
        }
        if (n > 0) d3.appendChild(document.createTextNode(' · 追过 ' + n + ' 次'));
        put('等了', d3);
        put('下一步', nxNext(r, f, txt, false));
      }
      put('要你', nxYou(r, txt));
      a.appendChild(kv);
      var foot = [];
      if (it.pj) foot.push('子线在做');
      if (it.mv && it.mv.t !== null) foot.push('上次动 ' + movedLabel(it.mv));
      if (kind === 'wait' && it.chaseOn) foot.push(it.chaseOn.slice(5) + ' 追问');
      if (kind === 'wait' && f.eta !== null && !(f.late > 0)) foot.push('预计 ' + fmtMD(f.eta));
      if (foot.length) a.appendChild(el('span', 'nx-foot', foot.join(' · ')));
      deidNode(a);
      a.fsIt = it; a.nxRed = !!(tag && tag[0] === 'red');
      return a;
    }
    var B = { wait: cx.b3, external: cx.bExternal, doing: cx.b4 }, its = { wait: [], external: [], doing: [] }, out = [];
    ['wait', 'external', 'doing'].forEach(function (k) {
      var b = B[k], list = b && b.querySelector(':scope > .fsx-list'); if (!list) return;
      list.querySelectorAll('a.fsx-row').forEach(function (a) {
        if (a.classList.contains('fsx-grp-h') || !a.fsIt || !a.fsIt.r) return;
        var it = a.fsIt, txt = plain(it.f.why);
        if (doneLike(txt) || doneLike(nxNow(txt))) { out.push(it); return; }
        if (k === 'external' && isAiWho(it.who, it.f.waitFor)) { it.nxMoved = true; its.doing.push(it); return; }
        if (k === 'wait' && /codex|claude|子线/i.test((it.who || '') + ' ' + (it.f.waitFor || ''))) { it.nxMoved = true; its.doing.push(it); return; }   // 卡着的若是在等 Codex / 子线:同上,不算卡着(排在本线别的事后面的仍留在卡着,示意图 客户项目甲 1739 / 9aa6 即如此)
        its[k].push(it);
      });
    });
    // 从卡着 / 在等别人挪进来的行(等 AI 的)排在在推进原有各行之后:原块的次序是 kit 自己排的,不打乱;也不整批堆在最前
    its.doing = its.doing.filter(function (it) { return !it.nxMoved; }).concat(its.doing.filter(function (it) { return it.nxMoved; }));
    var OPEN_K = 'fsx-open|' + location.pathname + '|';
    function oGet(k) { try { return localStorage.getItem(OPEN_K + k) === '1'; } catch (e) { return false; } }
    function oSet(k, v) { try { if (v) localStorage.setItem(OPEN_K + k, '1'); else localStorage.removeItem(OPEN_K + k); } catch (e) {} }
    ['wait', 'external', 'doing'].forEach(function (k) {
      var b = B[k]; if (!b) return;
      var rows = its[k].map(function (it) { return colRow(it, k === 'doing' ? 'doing' : 'wait'); });
      rows = rows.filter(function (a) { return a.nxRed; }).concat(rows.filter(function (a) { return !a.nxRed; }));
      Array.prototype.forEach.call(b.querySelectorAll(':scope > .fsx-list, :scope > .fsx-more, :scope > .fsx-empty'), function (x) { x.remove(); });
      b.classList.remove('fsx-open', 'fsx-wnew');
      var hasFold = !!b.querySelector(':scope > .fsx-wfold'), red = rows.some(function (a) { return a.nxRed; });
      var num = b.querySelector('.fsx-num'), hs = b.querySelector('.fsx-ht strong'), hn = b.querySelector('.fsx-ht small');
      if (num) num.textContent = rows.length;
      if (k === 'wait' && hs) { hs.textContent = '真卡着 ' + rows.length + ' 件' + (cx.obs ? ' · 观察中 ' + cx.obs : ''); if (hn) hn.textContent = ''; }
      if (k === 'external' && hs) { hs.textContent = '在等别人 ' + rows.length + ' 件'; if (hn) hn.textContent = ''; }
      if (k !== 'doing') {
        b.classList.remove('fsx-red', 'fsx-amber', 'fsx-teal', 'fsx-hot');
        b.classList.add(red ? 'fsx-red' : (k === 'wait' ? 'fsx-amber' : 'fsx-teal')); if (red) b.classList.add('fsx-hot');
      }
      if (rows.length) b.classList.remove('fsx-zero'); else if (!hasFold || k !== 'doing') b.classList.add('fsx-zero');
      var anchor = b.querySelector(':scope > .fsx-wfold');
      // 折叠里的行(「N 件修完了、等到点自动核」「定了日子、到时再看的 N 件」)点开也是分栏,不再露旧样子的「已顺延 N 次,原定 未记录」
      Array.prototype.forEach.call(b.querySelectorAll(':scope > .fsx-wfold > .fsx-wfold-l > a.fsx-row'), function (a0) {
        if (!a0.fsIt || !a0.fsIt.r || a0.classList.contains('nx-row')) return;
        try { a0.parentNode.replaceChild(colRow(a0.fsIt, 'watch'), a0); } catch (e) { try { console.warn('fsCols fold', e); } catch (_) {} }
      });
      if (!rows.length) {
        b.insertBefore(el('div', 'fsx-empty', k === 'wait' ? (cx.obs ? '没有真卡着的事。' : '没有卡着的事。') : k === 'external' ? '没有在等别人的事。' : (hasFold ? '此刻没有正在动的事。' : '此刻没有在推进、也没有定了日子再做的事。')), anchor);
        return;
      }
      var list = el('div', 'fsx-list');
      rows.forEach(function (a, i) { if (i >= SHOW) a.classList.add('fsx-over'); list.appendChild(a); });
      b.insertBefore(list, anchor);
      if (rows.length > SHOW) {
        var more = el('button', 'fsx-more'); more.type = 'button';
        var setO = function (o) { if (o) b.classList.add('fsx-open'); else b.classList.remove('fsx-open'); more.textContent = o ? '收起' : '再看 ' + (rows.length - SHOW) + ' 件'; more.setAttribute('aria-expanded', o ? 'true' : 'false'); };
        setO(oGet(k));
        more.addEventListener('click', function (ev) { ev.preventDefault(); var o = !b.classList.contains('fsx-open'); setO(o); oSet(k, o); });
        b.insertBefore(more, anchor);
      }
    });
    if (out.length) {
      var sec = el('section', 'fsx-blk fsx-zero nx-out'), fd = el('div', 'fsx-wfold'), oh = el('button', 'fsx-wfold-h nx-out-h'), ol = el('div', 'fsx-wfold-l');
      oh.type = 'button';
      out.forEach(function (it) {
        var a = el('a', 'fsx-row nx-row nx-out-row'); a.href = '#' + (it.r.id || ''); a.title = rowTitleText(it.r);
        a.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(it.r); });
        a.appendChild(el('span', 'nx-t', rowName(it.r, it.title || rowTitleText(it.r))));
        var s = ownNow(plain(it.f.why));   // 1207:只认「现状:」那栏,见 ownNow
        if (s) a.appendChild(el('span', 'nx-foot', s));   // 1207 readable:没写现状就只露事名,不画「没写现状」
        deidNode(a);
        ol.appendChild(a);
      });
      var setF = function (o) { if (o) fd.classList.add('fsx-wfold-open'); else fd.classList.remove('fsx-wfold-open'); oh.textContent = '另有 ' + out.length + ' 件做完待你验收或已搁置 ' + (o ? '▴' : '▸'); oh.setAttribute('aria-expanded', o ? 'true' : 'false'); };
      setF(false);
      oh.addEventListener('click', function (ev) { ev.preventDefault(); setF(!fd.classList.contains('fsx-wfold-open')); });
      fd.appendChild(oh); fd.appendChild(ol); sec.appendChild(fd); grid.appendChild(sec);
    }
    // ⭐⭐ 1205 首屏进展收成一句话(负责人 12-04 23:0x 两处原话 —— 客户项目甲-总控:「我问你的问题，从来状态板上都没有结论……这个状态板上这件事情是不是腐烂了」;
    //   示例-选品:「很多事情我回复了，好像也没有进展啊」「什么18个推进的，5个在等别人的……一下子给我写个十八九个，我觉得这个也太难看懂了」)。
    //   以他 12-04 这两句为准,改掉 11-16 他在复盘页选的「真卡着 N · 观察中 M」块头(那是当时他选的,现在他嫌难懂)。
    //   首屏 = 左「要你做的」(不动,11-13 / 11-14 定的)+ 右「进展」一块:
    //     ① 一句人话:「手上在办 N 件。最近 3 小时 X 件有新进展,最新 HH:MM;今天做完 D 件;Y 件拖久了,标红排在最前。」不出现 真卡着 / 观察中 / 在推进 这类计数术语;
    //     ② 标红的(超期 / 等太久 / 要你出手,同 nxTag 的红,一个不藏)排最前,按原来的分栏画;
    //     ③ 最近动过的(rowMovedAt / projMv:data-txt-at → data-upd,子线投影取子板里晚的;只是首次记账 fp0 不算进展)按时间新的在前,一行一件:
    //        标签 + 事名 + 现状那一句。3 小时内动的标「新进展 · HH:MM」(青),更早的标「今天 18:52」(灰)——永远露最新的 5 件,3 小时内超过 5 件就全列、多的收在「再看另 N 件」;
    //        3 小时一件都没有 ⇒ 那句话照实写「最近 3 小时没有新进展,最近一次是 …」(12-04 那 4 小时空档就会这样摆在他眼前,而不是什么都不显示);
    //     ④ 其余(没露出来的、不标红的)连同原来三块整个收进一行「其余 N 件照常在办 —— 按卡着 / 在等别人 / 在推进分开看 ▸」,点开就是原来三块,一字不少。
    //   ⏳ 未验证:3 小时是估的(依据只有 12-04 那次 4 小时没看到进展);12-11 看各板这句话的读数,常年 0 或常年等于在办件数就调。
    //   「进展」= 各线 row --say / --ack 写进行上的时间(board.py touch 记的 data-txt-at / data-upd),和「上次动」同一个数,不另记一套已读 / 看过。
    //   只改显示:分块规则、计数、台账不动;出错由调用处吞掉,退回 1203 分栏的样子。暂停的线不画(照旧「这条线暂停了」一句)。
    //   否过什么:
    //     ⛔ 按「他上次看板」算新旧(localStorage 记上次打开时间)—— 面板常开、自动刷新,判不了他看没看(1020 撤「你上次发话」同一个理由);
    //        面板被桌面端回收重建 localStorage 也会丢(0907 已读丢失同一个坑)。按钟点算,谁打开都是同一个答案。
    //     ⛔ 按「今天动过」算(第一版)—— 客户项目甲 板 12-04 23:13 实测:在办 58 件里 55 件今天动过,「今天 55 件有新进展」等于没说;
    //     ⛔ 只列 3 小时内的 —— 早上开板一件都没有,读着像全线停了;所以列表永远露最新 5 件,窗口只管标签和那句话里的数。
    //     ⛔ 把做完的行也列进「新进展」—— 1113 定了首屏不画最近做完(验收卡在「要你的」);做完的只在那句话里带一句「今天做完 N 件」,行在台账里。
    //     ⛔ 直接删掉三块 —— 他点开还要能按卡着 / 在等别人分开看;三块整个挪进折叠,不重画、不丢行。
    //     ⛔ 把三块嵌进「进展」那一块里 —— `.fsx-blk:not(.fsx-open) .fsx-over` 会被外层没展开的块藏掉里层的行;折叠放在块外面。
    if (cx.b1 && !cx.paused) fsDigest();
    function fsDigest() {
      var DG_MS = 18e5, KEY = OPEN_K + 'digest-rest';
      var seenR = typeof Set === 'function' ? new Set() : null, all = [];
      [['wait', B.wait], ['external', B.external], ['doing', B.doing]].forEach(function (p) {
        var b = p[1]; if (!b) return;
        Array.prototype.forEach.call(b.querySelectorAll('a.fsx-row'), function (a) {
          if (a.classList.contains('fsx-grp-h')) return;
          var it = a.fsIt; if (!it || !it.r || (seenR && seenR.has(it.r))) return;
          if (seenR) seenR.add(it.r);
          var inFold = !!(a.closest && a.closest('.fsx-wfold-l'));
          all.push({ it: it, grp: inFold ? 'watch' : p[0] });   // 1207:红不再沿用分块的 nxRed(那里含「等太久」),见下面 dgRed
        });
      });
      // ⭐⭐ 1214 今天交代的先露、当天做完的结论看得见(负责人 12-14 卡 ask-4e5bf656:「最近的进展？那肯定要放在最前面啊……
      //   里面东西太乱太多了，而且根本看不懂……你给我16件事情，我怎么看得清楚啊？」)。
      //   ① 今天亲口交代的(data-origin="you" 或 hisOf 认出的「你说 / 你问」,且 data-created 是今天)排在「等你」的真卡行之后、
      //      其他红行和普通进展之前,按落行时刻新的在前(同日倒序);旧事没结论也不挤掉今天的新事。
      //   ② 今天做完的行(data-status=done,最近一次改字在今天)也进来,标「今天做完」,下面一句只取作者写的结论(data-sum),
      //      没写结论就只写「今天做完」,不按状态猜。今天交代的做完了照 ① 的位置排,别的排在过了预计 / 改了钟点之后。
      //   ③ 同一件事只露一行:同一个 data-name、同一张 data-you-card、或机器写的「你已验收通过「…」那一行」指名的行,
      //      露第一行、后面那行收进「其余」照旧能点开跳原行;不按字面相似合并(怕吞掉不同的事)。
      //   ④ 露出件数仍是 DG_VIS(没加新上限),其余照旧收进带件数的「其余 N 件 ▸」,今天做完的在里面单列一段。
      //   否过什么、为什么:
      //     ⛔ 今天交代的单独再开一块 —— 首屏又多一块要读,他嫌的就是多;复用「最近的进展」这一块只改排序。
      //     ⛔ 今天的全部露出不收 —— 一天能交代十几件,全露就是又给他 16 件;仍按 DG_VIS 露,多的写进件数。
      //     ⛔ 按标题字面相似去重 —— 「改 A 店」「改 B 店」会被吞成一件;只认明确关联。
      //     ⛔ 做完的行用 data-status 写「已修好」之类结论 —— 状态常不准(见 tagOf 上方),只用作者写的 data-sum。
      // 1214 #8af2:仅看过回答不等于落地完成(data-answer-seen="1" / 机器写的「看过了回答:…」/「你 … 看过了回答」),不进「今天做完」、不盖掉关联在做项,单独标「已看回答」归入「其余」可展开追原记录
      function isAnswerSeen(r) {
        if (r.getAttribute('data-accept-at') || r.getAttribute('data-selfclosed')) return false;
        if (r.getAttribute('data-answer-seen') === '1') return true;
        var s0 = String(r.getAttribute('data-sum') || '').trim();
        if (/^(?:\d{2}-\d{2}\s*)?看过了回答\s*[:：]/.test(s0)) return true;
        var res = r.querySelector('.txt .res');
        return !!(res && /^(?:你\s*(?:\d{2}-\d{2}\s*)?(?:\d{1,2}:\d{2}\s*)?看过了回答(?:$|[\s；;，,。])|不用再验\s*[:：]\s*你已看过)/.test((res.textContent || '').trim()));
      }
      var doneT = [], seenT = [], t0d = t0;
      Array.prototype.forEach.call(document.querySelectorAll('div.crow[data-ack][data-status="done"]'), function (r) {
        if (seenR && seenR.has(r)) return;
        if (r.closest && (r.closest('.fsx-blk') || r.closest('.fsx-dg-keep'))) return;
        var cd = r.closest && r.closest('article.card'); if (cd && inYours(cd)) return;
        var dt = null;
        ['data-selfclosed', 'data-accept-at', 'data-txt-at', 'data-upd'].some(function (k) { dt = stampMs(r.getAttribute(k)); return dt !== null; });   // 收口时刻:自收 / 验收先,没有才用最近一次改字
        if (dt === null || dt < t0d || dt > cx.now + 6e4) return;
        if (seenR) seenR.add(r);
        var seenOnly = isAnswerSeen(r);
        var entry = { it: { r: r, f: rowFacts(r), title: rowTitleText(r), mv: { t: dt, src: 'txt' } }, grp: seenOnly ? 'seen' : 'done', doneT: !seenOnly, seenOnly: seenOnly, dt: dt };
        if (seenOnly) seenT.push(entry); else doneT.push(entry);
      });
      if (!all.length && !doneT.length && !seenT.length) return;
      var moved = function (x) { var mv = x.it.mv; return mv && mv.t !== null && mv.src !== 'fp0' ? mv.t : null; };
      var now = cx.now;
      // ⭐ 1207 复核四轮 ②(独立冷读:三问能答 16/28):「等你」只认「要你的」里真有一张没点的卡挂着这一行 ——
      //   卡用「#row-<行号>」/ data-accept-rows 链着它、行上 data-you-card 点名它、或 --wait-for 里写了它的卡号(内容助理板那种)。
      //   键:行号 / 'card:'+卡号 → 卡的种类(accept 验收卡 / asked 回答卡 / ask 要你定的卡),种类决定下面那句写「要你验收 / 已回答,等你看 / 定」。
      //   否过什么:⛔ 行上 data-you=定 / 做 / 催 就算「等你」(原来的做法)—— 冷读实测有 --you 却没挂卡的行,首屏写「等你定」他去「要你的」找不到卡;
      //     这种行不标,交那条线补卡或改字段(见 readable-1207 rewrite-list)。⛔ 只认作者挂的卡、不认验收 / 回答卡 —— 那两种也是摆在他面前没点的,同样在等他。
      var onCard = {};
      Array.prototype.forEach.call(document.querySelectorAll('article.card'), function (cd) {
        var ck = cd.getAttribute('data-ack') || '';
        var isPending = typeof isPendingAuthorYoursCard === 'function'
          ? isPendingAuthorYoursCard(cd)
          : (inYours(cd) && !cd.classList.contains('ans-done') && !(typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd))
            && !/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/.test(ck));
        if (!isPending) return;
        var kind = cd.getAttribute('data-drop') === '1' ? 'drop' : cd.getAttribute('data-asked') === '1' ? 'asked' : cd.getAttribute('data-accept') === '1' ? 'accept' : 'ask';
        var put = function (k) {
          if (!k) return;
          var prev = onCard[k];
          if (!prev || kind === 'drop' || (kind === 'asked' && prev.kind !== 'drop')) onCard[k] = { kind: kind, card: ck };
        };
        Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) { put(a.getAttribute('href').slice(5)); });
        (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(put);
        if (ck) put('card:' + ck);
      });
      function cardInfoOf(it) {   // 这一行挂在「要你的」哪种真实待处理卡上;没有 ⇒ null
        var f = it.f, r = it.r; if (!f.open) return null;
        var info = onCard[r.getAttribute('data-ack') || ''] || onCard['card:' + (r.getAttribute('data-you-card') || '')];
        if (info) return info;
        var wk = (f.waitFor || '').match(/ask-[0-9a-f]{8}/g) || [];
        for (var i = 0; i < wk.length; i++) if (onCard['card:' + wk[i]]) return onCard['card:' + wk[i]];
        return null;
      }
      function cardOf(it) {   // 这一行挂在「要你的」哪种卡上;没有 ⇒ ''
        var info = cardInfoOf(it);
        return info ? info.kind : '';
      }
      // 1207 红只给两种:要他动手 / 过了预计日(见下面 1207 那段)
      function dgRed(it) {
        var f = it.f, m, ci = cardInfoOf(it), ck = ci ? ci.kind : '';
        if (!f.open) return null;
        if (ck === 'drop') return { you: 1, answered: true, label: '建议不做,等你点头', card: ci.card };
        if (ck === 'asked') return { you: 1, answered: true, label: '已回答,等你看', card: ci.card };
        if (ck) return { you: 1, label: ck === 'accept' ? '要你验收' : (BALL_HIS[f.you || ''] && YOU_K[f.you || '']) || '要你看卡', card: ci.card };
        if (new RegExp(ROW_DROP_DECIDED).test(plain(f.why))) return { unsettledDrop: 1 };
        // ⭐ 1208 机器报警行(ntc-,机器自己写、要你:不用)球不在他身上 ⇒ 不标红(负责人 12-08:四条「收到一条待核对的报警」全标红「过了预计 1 天」,
        //   全是机器误报)。报警真要他管时机器会挂卡,上面 cardOf 那条照样标红。
        //   否过什么、为什么:⛔ 只把晚上报的预计日改到次日 —— 第二天没人收照样红,红的仍是他管不了的事。
        if (/^ntc-/.test(it.r.getAttribute('data-ack') || '') && !BALL_HIS[f.you || '']) return null;
        var pl = promiseLate(it.r, f, now); if (pl) return pl;   // ⭐ 1208 过了答应的钟点(见 promiseOf 上方):比「过了预计」先判,标签说几点
        if (promiseState(it.r, f, now)) return null;
        var wd = /^日子\s*[:：]\s*(\d{1,2})-(\d{1,2})/.exec(f.waitFor || ''), wdt = wd ? mdDate(wd[1], wd[2], 'near') : null;
        // ⭐ 1208 等的日子早于预计日 = 挪预计日时漏改的旧日子(负责人 12-08 本线 r1128-c9ab:等 12-06、预计 12-12,标「过了预计 2 天」)⇒ 按预计日判。
        //   否过什么、为什么:⛔ 取两个日子里早的那个 —— 就是这次的错;写板端(board.py _wait_day_stale)同时改掉 / 拒写,lint 报存量。
        if (wdt !== null && f.eta !== null && f.eta > wdt) wdt = null;
        // 1207 复核 ⑥:行上写着「12-05 再看」(--wait-for 日子:12-05 …)而 12-05 已过 ⇒ 也算过了预计 —— 首屏那一行显示的就是这个日子,
        //   不红就是头部说「没有过了预计的事」、下面一行却摆着过去的日子。放在「观察中」之前:观察中只看预计日,预计日写晚了也挡不住这条。
        if (f.open && wdt !== null && wdt < t0) { var wl = Math.max(1, Math.round((t0 - wdt) / DAY_MS)); return { late: wl, label: '过了预计 ' + wl + ' 天' }; }
        // 观察中(稳定运行、等到点自动核)、在等一个还没到的日子(--wait-for 日子:MM-DD …)⇒ 不红,哪怕预计日写早了
        if (isObserving(it.r, f)) return null;
        if (wdt !== null && wdt >= t0) return null;
        if (f.open && f.late > 0) return { late: f.late, label: '过了预计 ' + f.late + ' 天' };
        if ((m = /日子 \S+ 过了 (\d+) 天没核|过了预计 (\d+) 天/.exec(String(it.chip || '')))) return { late: +(m[1] || m[2]), label: '过了预计 ' + (m[1] || m[2]) + ' 天' };
        return null;
      }
      // ⭐⭐ 1205 他亲口说的排最前(负责人 12-04 23:5x 在 客户项目甲-总控:「我到现在都不知道，到底快速模式这个事情现在是关了吗……
      //   在推进的有34项，我怎么可能34条一个个去读呢」)。⇒ 「最近的进展」里,他亲口交代 / 提问的行排在其他行前面;
      //   他说了超过 2 小时、这一行既没做完、也没有挂到「要你的」的卡(回答卡 / 验收卡 / 要他定的卡)⇒ 标红「你 HH:MM 说的,还没结论」。
      //   认法(只读行上现成的):data-asked="1"(board.py 记的「你问的」)或标题里有「你(日子)(钟点)说 / 问 / 截图问 / 交代 / 让 / 要求」
      //   (「12-04 15:4x 你说:」「经 X 线:你 12-02 17:4x 问」「你问的」「你交代的」都是这个形状;「录屏里说」「刘童反馈」不是他说的,不算)。
      //   说的时刻:标题里写了钟点就照抄那几个字(「15:4x」),没写取 data-created(没有退 data-fp0);算「超过 2 小时」用 data-created / data-fp0
      //   (落行一定晚于他说的那一刻 ⇒ 只会少标、不会错标)。不是今天的前面带日子(「你 12-03 14:30 说的」)。
      //   「有卡」= 「要你的」里作者挂的卡(不算机器汇总卡)用 data-accept-rows 或「#row-<行号>」链着这一行,或行上 data-you-card。
      //   总露出 ≤ DG_VIS 7 行(1207 起:标红的全部先露 → 他说的 → 最近进展),多的收进「其余 N 件」。
      //   否过什么:
      //     ⛔ 「有现状 / 有下一步就算有结论」—— 他 12-04 那句话就是现状写了一大堆、他仍不知道「关了没」;结论 = 做完或把卡摆到他面前。
      //     ⛔ 把「在等你定」的行(data-you=decide)也标「还没结论」—— 挂了要他定的卡就是 AI 这边给了结论、球在他那边,卡在「要你做的」里。
      //     ⛔ 靠标题前缀「你问的 / 你交代的」猜 —— 实测 客户项目甲 / 示例-选品两块板没有一行以它打头;data-asked 是 board.py 记的,优先用它,标题只补没记的老行。
      //     ⛔ 他说的行全部露出 —— 客户项目甲 实测 20 多件,全露等于把台账搬上首屏;按「还没结论的在前、新说的在前」露前几件,其余收着、件数写进那句话。
      var HIS_MS = 2 * 36e5, DG_VIS = 7;
      var HIS_RE = /(?:^|[\s:：,，、;；(（「])你\s*(?:(\d{2}-\d{2})\s*)?(\d{1,2}:\d[\dx])?\s*(?:截图|当面|亲口|在群里|私聊|语音)?(说|问|交代|让|要求)/;
      var HIS_PRE = /(?:(\d{2}-\d{2})\s*)?(\d{1,2}:\d[\dx])[^:：「」]{0,12}?你\s*(?:截图|当面|亲口|在群里|私聊|语音)?(?:说|问|交代|让|要求)/;
      var carded = typeof Set === 'function' ? new Set() : null;
      if (carded) Array.prototype.forEach.call(document.querySelectorAll('article.card'), function (cd) {
        var isReal = typeof isRealYoursCard === 'function' ? isRealYoursCard(cd) : (inYours(cd) && !(typeof isPartialProgressCard === 'function' && isPartialProgressCard(cd)));
        if (!isReal || /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/.test(cd.getAttribute('data-ack') || '')) return;
        (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (k) { if (k) carded.add(k); });
        Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) { carded.add(a.getAttribute('href').slice(5)); });
      });
      // ⭐ 1207 复核 ③(独立冷读判「你说 / 你问」标错):事名后的小灰字只按行上真实字段标 ——
      //   data-asked="1"(board.py row --asked 记的)才写「你问」;标题以他交代的形状打头(「你说 / 你交代 / 你让 / 你要求」,board.py _HIS_SAY_TITLE 同族)写「你说」;
      //   别线转来的(标题「经 X 线:」「MM-DD 某某私聊·经 X:」「X 转述 / 转来」)写「经 X」;都取不到 ⇒ 不标。
      //   否过什么:⛔ 标题里「你 … 问」就写「你问」(原来的做法)—— 12-07 客户项目甲 / 示例-选品 有 data-asked 的行标题写「你说」、标题写「你问」的行又没记 --asked,
      //     两套对不上就是冷读说的「标错」;以字段为准,字段没有的不猜。
      //   1207 复核四轮 ⑧:「你说」也撤 —— 行上没有记「他说的」字段,标题形状是作者随手写的(冷读仍判标错);只剩 data-asked 的「你问」和标题里写明的「经 X」。
      var SRC_VIA = /^(?:\d{2}-\d{2}\s*)?(?:\d{1,2}:\d[\dx]\s*)?(?:[^:：·・]{0,12}[·・])?经\s*([^:：(（#【\s][^:：(（#【]{0,23})/;
      var SRC_FWD = /^[（(]?([^\s:：（）()#]{2,10}?)(?:转述|转来)/;
      function srcOf(r) {
        if (r.getAttribute('data-asked') === '1') return '你问';
        var title = rowTitleText(r).replace(/^\s+/, ''), m;
        if ((m = SRC_VIA.exec(title)) || (m = SRC_FWD.exec(title))) {
          var x = m[1].replace(/\s*v\d+(?:\.\d+)*[\s\S]*$/, '').replace(/\s*线\s*$/, '').trim();
          return x && Array.from(x).length <= 12 && !/^r\d{4}-/.test(x) ? '经 ' + x : '';   // 「经 X」照旧空一格(与事名分开);整体不折行见 kit.css .fsx-dg-when
        }
        return '';
      }
      function hisOf(r) {
        var title = rowTitleText(r), m = HIS_RE.exec(title), asked = r.getAttribute('data-asked') === '1';
        if (!m && !asked) return null;
        var at = stampMs(r.getAttribute('data-created')); if (at === null) at = stampMs(r.getAttribute('data-fp0'));
        var pre = m && !m[2] ? HIS_PRE.exec(title) : null;   // 「12-04 15:4x 你说」「11:17 会上提到、你说」:钟点写在「你」前面
        if (pre) m = [m[0], pre[1], pre[2], m[3]];
        var md = m && m[1] ? m[1] : (at !== null ? fmtMD(at) : ''), clock = m && m[2] ? m[2] : (at !== null ? hm(at) : '');
        // 1207 复核四轮 ④:时间格不出「18:1x」这种模糊钟点 —— 模糊的只写日子(今天也写 12-07);日子统一 MM-DD
        if (/x/.test(clock)) clock = '';
        md = padMD(md);
        var when = md && (md !== fmtMD(t0) || !clock) ? md : clock;   // 不是今天(或钟点模糊)写日子,今天写钟点
        var ack = r.getAttribute('data-ack') || '';
        var hasCard = !!r.getAttribute('data-you-card') || !!(carded && ack && carded.has(ack));
        return { at: at, when: when.trim(), md: md, verb: (m ? m[3] : '问') === '问' ? '问' : '说',
          open: !hasCard && at !== null && now - at > HIS_MS && r.getAttribute('data-status') !== 'watch' };
      }
      var hm = function (t) { var d = new Date(t); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); };
      all.forEach(function (x) { x.his = hisOf(x.it.r); x.red = dgRed(x.it); });
      doneT.concat(seenT).forEach(function (x) { x.his = hisOf(x.it.r); if (x.his) x.his.open = false; x.red = null; });   // 做完了或已看回答就不是「说了还没结论」
      // 1214 ①:今天亲口交代的(见 doneT 上方那段)。落行时刻取 data-created,没有退 data-fp0
      var bornAt = function (r) { var v = stampMs(r.getAttribute('data-created')); return v === null ? stampMs(r.getAttribute('data-fp0')) : v; };
      all.concat(doneT, seenT).forEach(function (x) {
        var r = x.it.r, b = bornAt(r);
        x.born = b; x.today = b !== null && b >= t0 && (r.getAttribute('data-origin') === 'you' || !!x.his);
      });
      // ⭐ 1208 冷读:说过赶不上、新钟点还没到 ⇒ 不红,橙色标签「原定 HH:MM 已过,改到 HH:MM」(见 promiseOf 上方)
      all.forEach(function (x) { var ps = x.red || x.done ? null : promiseState(x.it.r, x.it.f); x.amber = ps && ps.kind === 'moved' ? ps.label : ''; });
      // ⭐⭐⭐ 1207 「最近的进展」改成一眼读得懂(负责人 12-07 15:2x 在示例-选品:「你这个最近的进展啊，这个也太多太多……这都什么玩意？……
      //   你这玩意能是你人能看的东西吗？」)。12-07 那块板的四处毛病和这里的改法:
      //   ① 头部一段塞了 6 个数(在办 / 你说过 / 过 2 小时 / 3 小时 / 今天做完 / 拖久)⇒ 只留一句:有标红的写「先看「哪件」:为什么红」,
      //      没有写「没有要你动手、也没有过了预计的事」+ 最近一次进展的钟点;左边那个大数字一并去掉。
      //   ② 7 行全标红「你 X 问的,还没结论」,最老到 11-28 ⇒ 红只给两种:要他动手(行上标着要你定 / 做 / 去催 / 出手,或等他却没挂卡)
      //      和过了预计日(rowFacts 的 late,或机器标的「日子 X 过了 N 天没核」「过了预计 N 天」);他说过的照旧排在前面,标签灰底。
      //   ③ 每行下面那句是从行文字里按分数挑的一句、常和标题对不上 ⇒ 只认作者写的「现状:」那栏(ownNow)+ 行上的在等谁(data-wait-for);
      //      没写现状就照实写「没写现状」,不挑句。
      //   ④ 「再看另 N 件」套「其余 N 件照常在办」套三块各自的「再看 N 件」⇒ 只剩一层「其余 N 件 ▸」,点开一次全露,按卡着 / 在等别人 / 在推进 / 定了日子分段。
      //   原来三块(卡着 / 在等别人 / 在推进)照旧生成、藏起来不显示(别处代码还按 id 找它们;暂停的板照旧画三块)。
      //   否过什么:
      //     ⛔ 只把「还没结论」改成灰色、别的不动 —— 头部 6 个数和截句才是「读不出该看哪件」的主因,单改颜色不解决;
      //     ⛔ 「他说过超过 2 小时」也算红 —— 12-07 那 7 行就是这样红的,红色失去意义;结论没给但没过预计、也不要他动手,不该红;
      //     ⛔ 拿 data-eta-what(下一步交什么)顶替现状 —— 那是「要交什么」不是「现在到哪」,混着显示他分不清做没做到;
      //     ⛔ 把三块整个删掉 —— 别的函数还按 #fsx-host-wait / -doing 取块,且暂停的板只画三块;只藏不删。
      var reds = all.filter(function (x) { return x.red && !x.red.unsettledDrop; }).sort(function (a, b) {
        return ((b.red.you || 0) - (a.red.you || 0)) || ((b.his ? 1 : 0) - (a.his ? 1 : 0)) || ((b.red.late || 0) - (a.red.late || 0));
      });
      var amber = all.filter(function (x) { return !x.red && x.amber; });   // 1208:改了钟点的排在红的后面先露
      var his = all.filter(function (x) { return !x.red && x.his; }).sort(function (a, b) { return (b.his.open - a.his.open) || ((b.his.at || 0) - (a.his.at || 0)); });
      var calm = all.filter(function (x) { return !x.red && !x.his && moved(x) !== null; }).sort(function (a, b) { return moved(b) - moved(a); });
      var vis = [], inVis = typeof Set === 'function' ? new Set() : null;
      var take = function (x) { if (vis.length >= DG_VIS || (inVis && inVis.has(x))) return; vis.push(x); if (inVis) inVis.add(x); };
      // 1207 复核:头部写「标红的共 10 件」、列表只露 4 件红的,另 6 件折进「其余 30 件」,他找不到 ⇒ 红行全部先露(到 DG_VIS 为止),再放他说过的非红行;
      //   红行超过 DG_VIS 时头部明说「标红 N 件,这里先列 M 件」(M = 实际露出的红行数)。否过:⛔ 红行单独再给一个上限(原 RED_SHOW 4)—— 头部的数和看得见的红行对不上
      // ⭐ 1214 ③ 同一件只露一行:键 = 同名(data-name)/ 同一张 data-you-card / 机器写的「你已验收通过「…」那一行」指名的行(见 doneT 上方)
      var dupKeys = function (x) {
        var r = x.it.r, ks = ['a:' + (r.getAttribute('data-ack') || '')], nm = (r.getAttribute('data-name') || '').replace(/\s+/g, ' ').trim(), yc = r.getAttribute('data-you-card') || '';
        if (nm) ks.push('n:' + nm);
        if (yc) ks.push('c:' + yc);
        if (x.red && x.red.card && x.red.card !== yc) ks.push('c:' + x.red.card);
        var res = r.querySelector('.txt .res'), m = res && /你已(?:验收通过|看过)「([^」]{4,}?)…?」那一行/.exec(res.textContent || '');
        if (m) {
          var pre = m[1].replace(/…$/, '');
          for (var i = 0; i < all.length + doneT.length; i++) {
            var y = i < all.length ? all[i] : doneT[i - all.length];
            if (y !== x && rowTitleText(y.it.r).replace(/^\s+/, '').indexOf(pre) === 0) { ks.push('a:' + (y.it.r.getAttribute('data-ack') || '')); break; }
          }
        }
        // 12-14 派活线插话:标题里整段写着另一行唯一的、足够长(≥ NAME_MIN 字)的事名(232b 原话里的「跨线消息分三档」= 5e97 的 data-name)也算同一件。
        //   只认整段精确出现、且全板只有一行叫这个名字;标题里同时出现两个事名 ⇒ 说不清是哪件,不并。否过:⛔ 按字面相似 / 分词重合 —— 会吞掉不同的事
        var tt = rowTitleText(r), hit = [];
        Object.keys(nameIdx).forEach(function (n) { if (n !== nm && Array.from(n).length >= NAME_MIN && nameIdx[n].length === 1 && nameIdx[n][0] !== x && tt.indexOf(n) >= 0) hit.push(n); });
        if (hit.length === 1) ks.push('n:' + hit[0]);
        return ks;
      };
      var NAME_MIN = 5, nameIdx = Object.create(null);   // 空原型:事名叫 constructor / __proto__ 也不撞对象自带的键
      all.concat(doneT).forEach(function (x) { var n = (x.it.r.getAttribute('data-name') || '').replace(/\s+/g, ' ').trim(); if (n) (nameIdx[n] = nameIdx[n] || []).push(x); });
      var keyOwner = Object.create(null);
      //   先判是不是已露那件的另一行(露满了也判,好在事名后写「另有几行」),再看露没露满
      take = function (x) {
        if ((inVis && inVis.has(x)) || x.dupOf) return;
        var ks = dupKeys(x), own = null, hitK = '';
        for (var i = 0; i < ks.length && !own; i++) if (keyOwner[ks[i]] && keyOwner[ks[i]] !== x) { own = keyOwner[ks[i]]; hitK = ks[i]; }
        if (own) {
          var xn = 'n:' + (x.it.r.getAttribute('data-name') || '').replace(/\s+/g, ' ').trim();
          if (hitK === xn && 'n:' + (own.it.r.getAttribute('data-name') || '').replace(/\s+/g, ' ').trim() !== xn) {
            //   先露的那行只是标题里提到这个事名、这一行才真叫这个名字 ⇒ 换成这一行当代表(它有现状 / 下一步),原来那行收进「其余」
            vis[vis.indexOf(own)] = x; if (inVis) { inVis.delete(own); inVis.add(x); }
            x.dups = (own.dups || []).concat([own]); own.dups = null; own.dupOf = x;
            x.dups.forEach(function (d) { d.dupOf = x; });
            Object.keys(keyOwner).forEach(function (k) { if (keyOwner[k] === own) keyOwner[k] = x; });
            ks.forEach(function (k) { keyOwner[k] = x; });
            return;
          }
          x.dupOf = own; (own.dups = own.dups || []).push(x); return;
        }
        if (vis.length >= DG_VIS) return;
        ks.forEach(function (k) { keyOwner[k] = x; });
        vis.push(x); if (inVis) inVis.add(x);
      };
      //   只有露出的行占键:谁先露谁当代表,后来撞键的那行记 dupOf、留在「其余」里(点开照旧跳原行)
      // 1214 #cbea:今天交代的事项里,有真实进展/结论的排在纯「你的原话」空摘要之前,避免 r1214-3ce6 等最新结论被空摘要挤出首屏
      function hasDigestSummary(x) {
        if (x.doneT) {
          var s0 = String(x.it.r.getAttribute('data-sum') || '').trim();
          return !!s0 && !/^(?:\d{2}-\d{2}\s*)?看过了回答\s*[:：]/.test(s0);
        }
        var s = projSub(x.it.r.getAttribute('data-ack') || '') || ownNow(plain(x.it.f.why)) || '';
        if (s === '没写现状') s = '';
        s = s.replace(/^\d{2}-\d{2}\s+\d{1,2}:\d[\dx]\s*/, '').replace(/\s+/g, ' ').trim();
        if (/^(?:你(?:说|问)\s*·\s*\d{1,2}:\d{2}\s*·\s*)?你的原话\s*[:：]/.test(s)) s = '';
        if (s) return true;
        if (x.it.f.waitFor || x.it.r.getAttribute('data-eta-what')) return true;
        var ks = dupKeys(x);
        for (var i = 0; i < ks.length; i++) if (ks[i].indexOf('n:') === 0 && nameIdx[ks[i].slice(2)]) return true;
        return false;
      }
      // 1214 ① 排序:等你的真卡行 → 今天亲口交代的(有摘要优先于空摘要,开着的在今天做完前,新的在前)→ 其余红行 → 改了钟点 → 今天做完的别的事 → 旧的他说的 → 最近动过的
      var youRed = reds.filter(function (x) { return x.red.you; });
      var todayL = all.concat(doneT).filter(function (x) { return x.today && !(x.red && x.red.you); });
      todayL.forEach(function (x) { x.hasSum = hasDigestSummary(x); });
      todayL.sort(function (a, b) {
        return ((a.doneT ? 1 : 0) - (b.doneT ? 1 : 0))
          || ((b.hasSum ? 1 : 0) - (a.hasSum ? 1 : 0))
          || ((b.his && b.his.open ? 1 : 0) - (a.his && a.his.open ? 1 : 0))
          || (b.born || 0) - (a.born || 0);
      });
      var doneO = doneT.filter(function (x) { return !x.today; }).sort(function (a, b) { return b.dt - a.dt; });
      //   不是他今天交代的做完行只补空位(排在最后):1113 定了首屏不拿做完的挤在办的事,rotfix1205 守
      youRed.forEach(take); todayL.forEach(take); reds.forEach(take); amber.forEach(take);
      his.forEach(take); calm.forEach(take); all.forEach(take); doneO.forEach(take);   // 最后一轮补没记过动静的,别让列表空着
      // 1214 #8af2:仅看过回答不进首屏、不占代表位,只挂到已露关联行(如在做项)下并在「其余」保留原记录入口
      seenT.sort(function (a, b) { return b.dt - a.dt; });
      seenT.forEach(function (x) {
        var ks = dupKeys(x), own = null;
        for (var i = 0; i < ks.length && !own; i++) if (keyOwner[ks[i]] && keyOwner[ks[i]] !== x) own = keyOwner[ks[i]];
        if (own) { x.dupOf = own; (own.dups = own.dups || []).push(x); }
      });
      // ⭐ 1208 冷读:过了答应时刻(别的线没做到、机器已追)不算进头部「标红」的件数,另起一句说「不用你」;只剩它时头部不写「先看」
      // ⭐ 1208 冷读(只看截图):「标红的共 N 件」把「过了预计 N 天」(球在线上、不要他动手)和「等你」合在一起数、用同一种红 ⇒ 分开数、分开颜色,
      //   照上面「过了答应时刻」的做法:等你 = 红,单独数;过了预计 = 琥珀(.fsx-dg-late / .nx-late),另起一句写明不用你动手;只剩它时整块琥珀。
      //   否过什么、为什么:⛔ 过了预计不标色 —— 拖了 57 天的事他应该一眼看到,只是不该和要他动手的混在一个数里;
      //     ⛔ 改成「先看」只说等你、过了预计不进头部 —— 头部说「没有等你的」、下面一排琥珀行,读着像漏了。
      var owed = reds.filter(function (x) { return x.red.promise; });
      var seenYouCards = typeof Set === 'function' ? new Set() : null;
      var youR = reds.filter(function (x) {
        if (!x.red.you || x.dupOf) return false;
        var ck = x.red.card || '';
        if (ck && seenYouCards) {
          if (seenYouCards.has(ck)) return false;
          seenYouCards.add(ck);
        }
        return true;
      });
      var lateR = reds.filter(function (x) { return !x.red.you && !x.red.promise; });
      var seenYouVisCards = typeof Set === 'function' ? new Set() : null;
      var youVis = vis.filter(function (x) {
        if (!(x.red && x.red.you) || x.dupOf) return false;
        var ck = x.red.card || '';
        if (ck && seenYouVisCards) {
          if (seenYouVisCards.has(ck)) return false;
          seenYouVisCards.add(ck);
        }
        return true;
      }).length, lateVis = vis.filter(function (x) { return x.red && !x.red.you && !x.red.promise; }).length;
      var owedSay = owed.length ? '过了答应时刻 ' + owed.length + ' 件 · 不用你,机器已追' : '';
      var lateTail = '不用你动手,到点机器会催这条线';
      var unansweredSay = cx.unansweredCount ? '你问的 ' + cx.unansweredCount + ' 件还没给你答案(见上方红条)。' : '';
      // 首屏沿用已扣掉已交卡的件数，独立于进展行的告警。
      var cardSay = cx.nYours ? '上面有 ' + cx.nYours + ' 件要你看。' : '';
      var noWaitSay = cardSay || (unansweredSay ? '' : '没有等你的;');
      var say;
      if (youR.length) {
        var r0 = youR[0], n0 = rowName(r0.it.r, r0.it.title || rowTitleText(r0.it.r));
        say = '先看「' + n0 + '」:' + redSay(r0) + (youR.length > youVis ? '(等你 ' + youR.length + ' 件,这里先列 ' + youVis + ' 件)'
          : youR.length > 1 ? '(等你的共 ' + youR.length + ' 件)' : '') + '。'
          + (lateR.length ? '另有过了预计 ' + lateR.length + ' 件,' + lateTail + '。' : '') + (owedSay ? owedSay + '。' : '');
      } else if (lateR.length) {
        var l0 = lateR[0], m0 = rowName(l0.it.r, l0.it.title || rowTitleText(l0.it.r));
        say = noWaitSay + '先看「' + m0 + '」:' + redSay(l0) + (lateR.length > lateVis ? (lateVis ? '(过了预计 ' + lateR.length + ' 件,这里先列 ' + lateVis + ' 件)' : '(过了预计 ' + lateR.length + ' 件,排在今天交代的后面,点「其余」看)')
          : lateR.length > 1 ? '(过了预计的共 ' + lateR.length + ' 件)' : '') + ',' + lateTail + '。' + (owedSay ? owedSay + '。' : '');
      } else if (owedSay) say = noWaitSay + owedSay + '。';
      else say = null;   // 见下面 shownLatest:列表画完再填
      // 头部和每行的状态字同一口径(1207 复核 ②⑥):红的只有「等你」和过了预计;头部写「等你定 / 等你做」,行上状态字写「等你」、下面一句写「要你定」
      function redSay(x) { return x.red.you && !x.red.answered ? '等' + String(x.red.label || '要你看卡').replace(/^要?你/, '你') : x.red.label; }
      // 1207 复核四轮 ⑦:模板拼「在等 / 等 / 经」后面接中文不留空格(「在等状态板」);接英文、数字照旧空一格(「在等 PR #5736」)
      function cjkJoin(a, b) { return a + (/[\u4e00-\u9fff]$/.test(a) && /^[\u4e00-\u9fff「『“（(]/.test(b) ? '' : ' ') + b; }
      // 1207 复核四轮 ④:日子统一写成 MM-DD(看板现行主流 12-07)。只改像日子的「12-7」;后面跟量词的是范围(「3-5 个」「8-10 天」),不动
      function padMD(t) {
        return String(t || '').replace(/(^|[^\d\w#.\/-])(\d{1,2})-(\d{1,2})(?![\d%.\-:])(?!\s*(?:个|件|天|次|元|块|号|小时|分钟|周|月|年|人|条|张|款|份|倍|行|页|万|千|百|岁|折|[kKwWmM]))/g, function (all, p, mm, dd) {
          var M = +mm, D = +dd; if (M < 1 || M > 12 || D < 1 || D > 31) return all;
          return p + ('0' + M).slice(-2) + '-' + ('0' + D).slice(-2);
        });
      }
      // ⭐ 1207 复核 ①:等日子的尾巴统一成「M-D 再看:<为什么>」。日子先取 --wait-for「日子:MM-DD …」打头的那个,没有就取预计日 data-eta
      //   (board.py 的写法本来就是 --wait-for "日子:<为什么>" 配 --eta);两个都取不到 ⇒ 这一段不显示。原因里再出现今天 / 明天 / 昨天的日子改成字,
      //   不把两个日子连着写(12-07 客户项目甲「定了日子:12-08 12-07 晚上…」「定了日子:客户 17:30 …」)。
      //   否过什么:⛔ 原样显示「定了日子:」+ 原文 —— 原文没日子就成了「定了日子:17:30」,原文以日子打头就成了两个日子连写;
      //     ⛔ 取不到日子写「日子未定」—— 那是给写板的人看的毛病,他看到没用;缺日子由写板拒写管。
      function dayParts(it) {   // --wait-for「日子:」⇒ { tag: '12-08 再看', why, full };不是等日子或取不到日子 ⇒ null
        var f = it.f, wf = (f.waitFor || '').trim();
        if (!/^日子\s*[:：]/.test(wf)) return null;
        wf = wf.replace(/^\s*日子\s*[:：]\s*/, '');
        var m = /^(\d{1,2})-(\d{1,2})(?![\d:])\s*/.exec(wf), d = null;
        if (m) { d = mdDate(m[1], m[2], 'near'); wf = wf.slice(m[0].length); }
        if (d !== null && f.eta !== null && f.eta > d) d = f.eta;   // 1208:等的日子早于预计日 = 漏改的旧日子,显示预计日(和 dgRed 同一判法)
        if (d === null) d = f.eta;
        if (d === null) return null;
        var rel = function (t) { var k = Math.round((t - t0) / DAY_MS); return k === 0 ? '今天' : k === 1 ? '明天' : k === -1 ? '昨天' : null; };
        var why = noParen(humanWait(wf.replace(/^[\s,，:：、·]+/, ''))).replace(/(^|[^\d])(\d{1,2})-(\d{1,2})(?![\d:])\s*/g, function (all, p, mm, dd) {
          var t = mdDate(mm, dd, 'near'), w = t === null ? null : rel(t); return w ? p + w : all;
        }).replace(/^[\s,，:：、·]+/, '').trim();
        var pre = /^(?:之前|以前|前)\s*/.exec(why);   // 「日子:12-11 前再定…」⇒「12-11 前再看:再定…」,不写成「12-11 再看:前再定…」
        if (pre) why = why.slice(pre[0].length);
        why = padMD(why);
        var tag = fmtMD(d) + (pre ? ' 前再看' : ' 再看');
        return { tag: tag, why: why, full: tag + (why ? ':' + why : '') };
      }
      function waitTxt(it) {   // --wait-for 里等的是什么(不带「在等」);没写、或是等日子 ⇒ ''
        var wf = (it.f.waitFor || '').trim();
        if (!wf || /^日子\s*[:：]/.test(wf)) return '';
        var hw = noParen(humanWait(wf.replace(/^在?等(?![到了待])\s*/, '').replace(/(?:~|\/Users|\/private|\/var|\/tmp)\/[^\s，,。;；）)]+/g, '').trim()));   // 1214:等的是本机路径(派件目录)他看不懂,去掉
        //   等自己的子线 / Codex 而话里没写「AI 帮手」⇒ 补一句是 AI 帮手在做(1207 复核 ② 三轮:话里已有就不叠)
        if (isAiWho('', wf) && !/AI 帮手/.test(hw)) hw = hw ? 'AI 帮手在做:' + hw : 'AI 帮手在做';
        return padMD(hw);
      }
      // ⭐⭐ 1207 复核四轮 ①(独立冷读:三问能答 16/28,标签推错是主因):事名前的标签只留推得准的四种,全从行上的真字段来 ——
      //   等你(「要你的」里有一张没点的卡挂着这一行,见 cardOf)· 过了预计 N 天(预计日 / 再看的日子已过)·
      //   等 X(--wait-for 写了等谁)· MM-DD 再看(--wait-for「日子:」)。推不出 ⇒ 不加标签。头部那句和这里同一个 x.red。
      //   下面那句的灰尾巴只补标签没说完的(等的那件事 / 为什么那天再看 / 要你定还是验收),标签说过的不再说。
      //   否过什么:⛔「在修 / 好了 / 坏着 / 等日子」从 data-status 推(二、三轮的做法)—— 行的 status 常年不准:做完的、在等人的、停下的都标在做(doing),
      //     冷读看到「在修」、正文却是「已合入」,推错比不标更糟;「还没开工」(todo)同理,一并撤。
      //     ⛔ 标签写「等别人」—— 不说等谁他还得读下一行;--wait-for 有就写出来(太长的写「在等」+ 尾巴)。
      // ⭐ 1208 收卡后残字(AI Harness 转;12-08 收掉 42 张旧卡后一块板首屏还写「在等你拍「查记忆时…」那张隐私卡」):
      //   --wait-for 写的是等他,「要你的」里却没有挂这一行的卡(走到这里 = 上面 cardOf 没认出卡)⇒ 卡已收,这句是旧的,首屏不说「在等你…」。
      //   判法同 board.py _WAIT_HIM_RE(写板时拒写同一种,lint 出 ⚠);引号里的不算(「等你拍」是引的原话);写了卡号(卡挂在别的线板上)照常显示。
      //   否过什么、为什么:⛔ 照旧显示 —— 他会去「要你的」找那张卡,找不到;⛔ 改成「卡已收」显示出来 —— 他不需要知道,这件事现在等谁由这条线改写。
      var WAIT_HIM = /(?<!不用|不再|不必|没在|别|不)(?:^\s*(?:等)?你(?!们)|等你(?!们)|还差你|他自己|(?<![给帮替向跟和问对让])你(?:拍|定|答|验|试|点头|确认|在|把|哪天|说|决定))/;
      function waitsOnHim(t) {
        t = String(t || '');
        if (/\bask-[0-9a-f]{8}\b/.test(t)) return false;
        return WAIT_HIM.test(t.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, function (q) { return ' '.repeat(q.length); }));
      }
      function tagOf(x) {
        var it = x.it, wt, dp, m;
        if (x.doneT) return { tag: '今天做完', wait: '', done: 1 };   // 1214 ②
        if (x.seenOnly) return { tag: '已看回答', wait: '', seen: 1 };   // 1214 #8af2:仅看过回答不作完成
        if (x.done) return { tag: '', wait: '' };
        if (x.red && x.red.unsettledDrop) return { tag: '已收掉', wait: '' };
        if (x.red && x.red.you) return { tag: '等你', wait: x.red.label };
        wt = waitTxt(it); dp = dayParts(it);
        if (wt && waitsOnHim(String(it.f.waitFor || '').trim())) wt = '';   // 1208:见上面 waitsOnHim
        if (x.red && x.red.late) return { tag: x.red.label, wait: dp ? dp.full : wt ? cjkJoin('在等', wt) : '', wf: dp ? '' : wt };
        if (x.amber) return { tag: x.amber, wait: dp ? dp.full : wt ? cjkJoin('在等', wt) : '', wf: dp ? '' : wt, amber: 1 };   // 1208 改了钟点、新钟点没到
        if (dp) return { tag: dp.tag, wait: dp.why };
        if (!wt) return { tag: '', wait: '' };
        if (Array.from(wt).length <= 8) return { tag: /^AI 帮手/.test(wt) ? wt : cjkJoin('等', wt), wait: '' };
        //   「同事：货损流程图和看板方案」⇒ 标签「等同事」、尾巴「货损流程图和看板方案」;冒号前是钟点(「16:37 …」)不拆
        if ((m = /^([^:：\s]{0,7}[^\d:：\s])\s*[:：]\s*(\S[\s\S]*)$/.exec(wt)) && !/AI 帮手/.test(m[1])) return { tag: cjkJoin('等', m[1]), wait: m[2], wf: wt };
        return { tag: '在等', wait: wt, wf: wt };
      }
      // ⭐⭐ 1207 读不下去(readable1207;负责人 12-07 17:3x 看 示例-运维 首屏:「可读性很差……一旦差了以后,我就不想去看这些内容」)。
      //   同一天下午那版(只取「现状:」整栏)他仍判坏例:整栏 100–200 字的流水被 CSS 两行截成「…」、没写现状的行摆一个虚线框「没写现状」、
      //   7 行里 5 行顶着青色「新进展 · 17:12」。⇒ 每行只给一句他扫一眼就懂的:
      //   ① 结论 = 「现状:」那栏 ≤ DG_NOW_MAX 字整栏照抄;更长 ⇒ 取它第一句(句号 / 分号为界,括号里的不算)≤ DG_NOW_MAX 整句;
      //      还长 ⇒ 「X 已 Y:细节」取冒号前那半句结论;都不行 ⇒ 不出结论,只出状态(长句留在台账那一行,点这一行跳过去看)。
      //      打头的「12-07 15:3x」是记账时刻,不是结论,去掉。
      //   ② 状态 = 在等谁(data-wait-for)/ 定了哪天再看;没有结论也没在等 ⇒ 「下一步:」(data-eta-what)/ 状态词。在等自己的 AI 帮手写「AI 帮手在…」。
      //   ③ 不截成半句:两行 clamp 撤掉(kit.css .fsx-dg-now),长度由 ① 管。
      //   否过什么:⛔ 继续 clamp 两行 —— 就是截图里的「…」,结论常在第三行之后;
      //     ⛔ 按字数硬截加省略号 —— 同一个毛病;⛔ 从整段里打分挑一句(nxNow)—— 12-02 诊断 95 行 60 行答非所问;
      //     ⛔ 没写现状照实写「没写现状」(12-07 下午版)—— 那是给 AI 的提示,他看到没意义;缺现状由写板拒写管(board.py row --now)。
      var DG_NOW_MAX = 60;   // 依据: 面板约 460px 宽、12.5px 字一行约 30 字,两行放得下;写板 --now 上限 40(board.py ROW_COL_MAX)给旧行留余量
      function dgGist(it) {
        var r = it.r, s = projSub(r.getAttribute('data-ack') || '') || ownNow(plain(it.f.why)) || '';
        if (s === '没写现状') s = '';   // 子线投影取不到「现状:」时回的占位,不当结论
        s = s.replace(/^\d{2}-\d{2}\s+\d{1,2}:\d[\dx]\s*/, '')
          .replace(/^按?(?:你|负责人)\s*(?:\d{2}-\d{2}\s*)?(?:\d{1,2}:\d[\dx]\s*)?(?:问|说|定|交代)的?「[^」]{0,60}」\s*[，,]\s*/, '')   // 「(按)你 12-02 问的「…」，」是复述他的话,不是结论(board.py _row_now_shown 同一条)
          .replace(/\s+/g, ' ').trim();
        if (!s) return '';
        return fitGist(s);
      }
      function fitGist(s) {   // 1214:收短那段抽出来,做完的结论(doneGist)走同一套
        var len = function (x) { return Array.from(x).length; };
        if (len(s) <= DG_NOW_MAX) return s;
        var first = (sentences(s)[0] || '').replace(/[。；;！!？?\s]+$/, '');
        //   「返工版已推上:后端单测拆两片,…,测试数 8191 条一条不少」—— 冒号前那半句就是结论、后面是过程和数字 ⇒ 第一句超过一栏(40 字)时只留冒号前那半句
        //   冒号前那半句不以数字结尾(「已推 16:4x 那版:」里的「16:4x」是时刻不是冒号);1207 三轮:「起步包做好:29 个文件…」原来因冒号后是数字认不出
        var c = /^([^：:]{3,23}[^\d\s：:])[：:]/.exec(first);
        if (c && (RESULT_RE.test(c[1]) || /做出来|做完|开通|好了/.test(c[1])) && len(first) > 40) return c[1];
        if (len(first) > DG_NOW_MAX) first = first.replace(/\s*[（(][^（）()]*[）)]/g, '').trim();
        if (first && len(first) <= DG_NOW_MAX) return first;
        // 1207 复核三轮(全机核对:修后 9 行因第一句超 60 字整句不出,只剩「还没开工 / 下一步」,比急修后还少 —— 负责人 12-07 18:5x「那等于没有意义」):
        //   ⇒ 按逗号分句,从头取完整的分句,凑到不超过 DG_NOW_MAX 为止(在分句边界停,不截半句、不加「…」);第一个分句就超 ⇒ 不出。
        //   否过什么:⛔ 原样放整句(急修那样)—— 90 字一句在 460px 面板里占三四行,12-07 17:3x 他就是读这种读不下去;⛔ CSS 截两行加「…」—— 截在半句。
        var parts = [], buf = '', dp = 0;
        Array.from(first).forEach(function (ch) {
          if ('「『“（('.indexOf(ch) >= 0) dp++; else if ('」』”）)'.indexOf(ch) >= 0) dp = Math.max(0, dp - 1);
          if (!dp && '，,'.indexOf(ch) >= 0) { parts.push(buf); buf = ''; } else buf += ch;
        });
        parts.push(buf);
        var got = '';
        for (var i = 0; i < parts.length; i++) {
          var nx = got ? got + '，' + parts[i].trim() : parts[i].trim();
          if (len(nx) > DG_NOW_MAX) break;
          got = nx;
        }
        return len(got) >= 6 ? got : '';
      }
      function humanWait(x) {   // 在等 / 下一步里给他看的说法:自己的 AI 帮手不写工具名,「本线」不写
        return String(x || '').replace(/(?:本线)?(?:派的?|的)?\s*(?:Codex|子代理|subagent)(?![A-Za-z])\s*/gi, function (m, off, str) {   // 前面是数字 / 字母(「16:37 Codex」)留个空格,不粘成「16:37AI」
            return (off > 0 && /[0-9A-Za-z]/.test(str.charAt(off - 1)) ? ' ' : '') + 'AI 帮手'; })
          .replace(/^本线\s*/, '').replace(/^子线\s*[·・]\s*/, '').replace(/^(\d{2}-\d{2})\s*(?=[\u4e00-\u9fff])/, '$1 ')
          .replace(/\s*#(?=[0-9]*[a-f])[0-9a-f]{4}(?![0-9A-Za-z])(?:\s*[（(]在它信箱[）)])?/g, '').trim();   // 「状态板 #7c2e(在它信箱)」:跨线消息编号他看不懂
      }
      // 1207 复核 ⑤⑥:行上没有任何字段说球在他那边(不是「等你」),「下一步 / 现状」里却写着「你点了当轮… / 等你定」⇒ 那句是旧的
      //   (12-07 示例-基建 三行:卡早收了,data-eta-what 还写「你点了当轮私信 / 照办」)。首屏不放这句,免得和头部「没有等你的」打架;
      //   该改的行进 rewrite-list 交那条线改字段。与 board.py _ROW_YOU_SAID 同一套说法。
      var YOU_SAID = /(?:等|请|要|需要|还要)你\S{0,4}?(?:定|拍|批|看|点|确认|验收|说|回|选|动手|决定|签|付|填|登)|卡在「要你的」|挂(?:了)?卡|卡已挂|你点|等你\s*[:：]/;
      //   「跑通后我挂卡 / 到时挂卡让你定 / 还没放行就挂卡给你看」是以后的打算,不是现在要他 ⇒ 照常显示
      var YOU_LATER = /(?:后|到时|就|再|会|才)\S{0,3}挂(?:了)?卡/;
      function youNow(t) { return YOU_SAID.test(t || '') && !YOU_LATER.test(t || ''); }
      function stateOf(it, S, mine) {   // 没有结论时:标签没说完的那段 / 下一步 / 排在别的事后面
        if (S.wait) return S.wait;
        // 1207 复核 ⑤:下一步先取正文里作者最近一次写的「下一步:」,没有才退 data-eta-what —— --eta-what 是单独的属性,改 --say 时常不跟着改;
        //   12-07 示例-基建「同事本周落地短信和AI外呼」正文已写「16:09 已按原文私信同事…下一步:同事在任务卡上回进度」,
        //   data-eta-what 还停在「12-07 挂发她的原文卡，你点了当轮私信」⇒ 首屏读着像要他今天去点,和头部「没有等你的」打架。
        var nm = lastNext(plain(it.f.why)), nx0 = nm ? nm[1].split(/\s*(?:[，,·]|\s)\s*要(?:不要)?你\s*[:：]/)[0].replace(/\s*·\s*(?:预计改到|并进了)[\s\S]*$/, '').trim() : '';
        var nx = humanWait(nx0 || it.r.getAttribute('data-eta-what') || '');
        if (!mine && youNow(nx)) nx = '';
        if (nx) return '下一步:' + padMD(noParen(nx));
        // 1207 复核四轮 ①:不再补「还没开工」(data-status=todo 同样不准);data-after 是写板 --after 记的真字段,照旧
        return it.f.after ? '排在别的事后面' : '';
      }
      // ⭐ 1207 复核五轮 ①②(并排冷读:四轮去重太狠 —— 客户项目甲「客户岗位图」只剩「在等」,丢了在等知识库线;
      //   示例-基建「售后表做唯一事实源」正文「…做完通知我们」后面又拼一段「· 做完通知」):按分句去重,同一分句只出一次 ——
      //   ① 尾巴按逗号 / 分号 / 顿号 / 「·」切成分句,一个分句整段原样出现在正文那句里(去掉空格标点后比)才省这一分句;
      //      分句里只要有一截正文没说过(「知识库线」),整个分句照写,等谁不丢。分句都省光 ⇒ 尾巴不写。
      //   ② 正文那句自己也按分句去重:后一个分句整段已在前面出现过 ⇒ 不再写(行文里「A · A 的一半」这种拼接)。
      //   ③ 尾巴过长(> DG_WAIT_MAX 字)⇒ 从头取整分句收短,第一个分句(通常写着等谁)再长也整句留着,不截半句。
      //   否过什么:⛔ 连着七成相同就整段省(四轮)—— 「知识库线按已有材料改完 PR #218」跟正文「按已有材料改完 PR #218」七成相同,
      //     等谁被一起省掉;⛔ 正文里出现了尾巴开头那个对象就砍掉开头(四轮 trimDup)—— 砍出「做完通知」这种半句,跟正文重复。
      var DG_WAIT_MAX = 30;   // 依据:尾巴跟在结论后面,约占一行(460px 面板一行约 30 字)
      function clauseNorm(t) { return String(t || '').replace(/[\s，,。.;；:：、·・「」『』“”"'()（）]/g, ''); }
      function clausesOf(t) {   // 按逗号 / 分号 / 顿号 / 「·」切分句;引号括号里的不切
        var out = [], buf = '', dp = 0;
        Array.from(String(t || '')).forEach(function (ch) {
          if ('「『“（('.indexOf(ch) >= 0) dp++; else if ('」』”）)'.indexOf(ch) >= 0) dp = Math.max(0, dp - 1);
          if (!dp && '，,;；、·・。'.indexOf(ch) >= 0) { out.push(buf); out.push(ch); buf = ''; } else buf += ch;
        });
        out.push(buf);
        return out;   // 分句和分隔符交替:[句, 符, 句, 符, 句…]
      }
      function joinClauses(cs) {   // 把留下的分句拼回去,分隔符跟前一个分句走;开头结尾的分隔符去掉
        var s = '';
        for (var i = 0; i < cs.length; i += 2) {
          if (!cs[i].trim()) continue;
          if (s) s += cs[i - 1] === '·' || cs[i - 1] === '・' ? ' · ' : (cs[i - 1] || '，');
          s += cs[i].trim();
        }
        return s;
      }
      function dedupeGist(g) {   // ② 正文自己的分句去重
        var cs = clausesOf(g), seen = '', keep = [], drop = false;
        for (var i = 0; i < cs.length; i += 2) {
          var n = clauseNorm(cs[i]);
          if (n && n.length >= 2 && seen.indexOf(n) >= 0) { drop = true; keep.push('', cs[i + 1] || ''); continue; }
          seen += n + '\u0000'; keep.push(cs[i], cs[i + 1] || '');
        }
        return drop ? joinClauses(keep) : g;
      }
      function trimDup(g, w) {   // ① + ③
        var G = clauseNorm(g), cs = clausesOf(w), kept = [];
        if (G && clauseNorm(w) && G.indexOf(clauseNorm(w)) >= 0) return '';
        for (var i = 0; i < cs.length; i += 2) {
          var n = clauseNorm(cs[i]);
          kept.push(n && G.indexOf(n) >= 0 ? '' : cs[i], cs[i + 1] || '');
        }
        var out = joinClauses(kept), len = function (x) { return Array.from(x).length; };
        if (len(out) <= DG_WAIT_MAX) return out;
        var ks = clausesOf(out), got = '';
        for (var j = 0; j < ks.length; j += 2) {
          var nx = joinClauses(ks.slice(0, j + 1));
          if (got && len(nx) > DG_WAIT_MAX) break;
          got = nx;
        }
        return got;
      }
      // 12-14 派活线插话:首屏一句里不出本机路径和提交号(他看不懂);括号里只剩标点的一并去掉。只改显示,行上原文不动
      function scrubIds(s) {
        if (!s) return s;
        return String(s).replace(/(?:~|\/Users|\/private|\/var|\/tmp)\/[^\s，,。;；）)]+/g, '')
          .replace(/(^|[^0-9A-Za-z])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9A-Za-z])(?:\s*在远端)?/g, '$1')
          .replace(/[（(]\s*[、,，;；\s]*/g, function (m) { return m.charAt(0); }).replace(/[、,，;；\s]*[）)]/g, function (m) { return m.charAt(m.length - 1); })
          .replace(/[（(]\s*[）)]/g, '').replace(/\s{2,}/g, ' ').replace(/^[\s、,，;；·]+|[\s、,，;；·]+$/g, '').trim();
      }
      function nowLine(x, S) {   // 一句结论 · 标签没说完的那段;没有结论 ⇒ 只出那段(见上面 1207 readable)
        var it = x.it, mine = !!(x.red && x.red.you), d = el('span', 'fsx-dg-now'), g = dedupeGist(padMD(x.doneT || x.seenOnly ? doneGist(it.r) : dgGist(it)));
        if (!mine && youNow(g)) g = '';
        if (/^(?:你(?:说|问)\s*·\s*\d{1,2}:\d{2}\s*·\s*)?你的原话\s*[:：]/.test(g)) g = '';   // 1214:「你的原话:「…」」是把他的话再贴一遍,不是进展
        var w = x.doneT || x.seenOnly ? '' : g ? S.wait : stateOf(it, S, mine), parts = [];
        // 1214:有结论、标签又没说在等谁 / 哪天再看 ⇒ 补上「下一步 / 预计哪天」,他知道下次什么时候有结果、在等谁;只用行上写的下一步和预计日,不编
        if (g && !w && !S.tag && !x.doneT && !x.seenOnly && x.today && it.f.open && !/今天|明天|\d{2}-\d{2}/.test(g)) {
          var nt = stateOf(it, S, mine);
          if (nt) { nt = relDays(nt); if (it.f.eta !== null && !/\d{2}-\d{2}|今天|明天/.test(nt)) nt += ' · 预计' + relDays(fmtMD(it.f.eta)); w = trimDup(g, nt); }
        }
        if (g && w && w === S.wait && !mine) { var w2 = trimDup(g, w); if (w2 !== w) { w = w2; S = { tag: S.tag, wait: S.wait }; } }   // 改过的不参加「同上」
        x.shownG = g;
        g = scrubIds(g); w = scrubIds(w);
        if (g) parts.push(document.createTextNode(g));
        if (w) {
          var ws = el('span', 'fsx-dg-wait'), dm = /^(\d{2}-\d{2}) /.exec(w);   // 「12-09 再看」的日子不在「12-」处折行(460 宽实拍折过)
          if (dm) { ws.appendChild(el('span', 'fsx-dg-day', dm[1])); ws.appendChild(document.createTextNode(w.slice(dm[1].length))); } else ws.textContent = w;
          if (S.wf && w === S.wait) ws.setAttribute('data-wf', w);   // 只有 --wait-for 来的那段参加「同上」(见 dedupeWaits)
          parts.push(ws);
        }
        parts.forEach(function (p, i) { if (i) d.appendChild(document.createTextNode(' · ')); d.appendChild(p); });
        return d;
      }
      // 1214 ② 做完的行那一句:只取作者写的 data-sum,去掉他看不懂的派件编号 / 提交号 /「已回执 X」;没写就空(标签已说今天做完)
      function doneGist(r) {
        var s0 = String(r.getAttribute('data-sum') || '').trim();
        if (/^验收通过\s*[:：]/.test(s0)) return r.getAttribute('data-accept-at') || /验收通过/.test(r.textContent || '') ? '你已验收通过' : '';   // 机器照标题拼的「验收通过: 12 14 …」不是结论
        if (/^(?:\d{2}-\d{2}\s*)?看过了回答\s*[:：]/.test(s0)) {
          var resEl = r.querySelector('.txt .res'), resT = resEl ? String(resEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
          if (resT && !/^(?:你\s*(?:\d{2}-\d{2}\s*)?(?:\d{1,2}:\d{2}\s*)?看过了回答(?:$|[\s；;，,。])|不用再验\s*[:：])/.test(resT)) return fitGist(resT);
          return '你已看过回答';
        }   // 同上:「12-14看过了回答: …」先取实际答复摘要,纯机械句退回「你已看过回答」
        var s = s0.replace(/\s*#(?=[0-9]*[a-f])[0-9a-f]{4}(?![0-9A-Za-z])/g, '')
          .replace(/[;；,，]?\s*已回执[^;；,，。]*/g, '')
          .replace(/[（(]?\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b[)）]?(?:\s*在远端)?/g, '')
          .replace(/\s+/g, ' ').replace(/^[\s,，;；:：]+|[\s,，;；:：。]+$/g, '').trim();
        if (!s) return '';
        return fitGist(s);
      }
      function relDays(s) {   // 今天 / 明天的 MM-DD 写成字(同 dayParts)
        return String(s || '').replace(/(^|[^\d])(\d{1,2})-(\d{1,2})(?![\d:])/g, function (all, p, mm, dd) {
          var t = mdDate(mm, dd, 'near'), k = t === null ? null : Math.round((t - t0) / DAY_MS);
          return k === 0 ? p + '今天' : k === 1 ? p + '明天' : all;
        }).replace(/(今天|明天) (?=[\u4e00-\u9fff])/g, '$1').replace(/([\u4e00-\u9fff]) (今天|明天)/g, '$1$2');
      }
      function dgRow(x) {
        var it = x.it, r = it.r, h = x.his, full = it.title || rowTitleText(r), tg = null;
        var a = el('a', 'fsx-row nx-row fsx-dg-row'); a.href = '#' + (r.id || ''); a.title = full;
        if (x.red && !x.red.unsettledDrop) a.classList.add(x.red.you || x.red.promise ? 'fsx-dg-red' : 'fsx-dg-late');   // 1208:过了预计用琥珀,红只给等你(过了答应时刻照 12-08 定的仍红)
        if (h) a.classList.add('fsx-dg-his');
        a.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(r); });
        var t = el('span', 'nx-t');
        // 1207 复核四轮 ①:标签见 tagOf;红只给等你和过了预计,其余灰;推不出 ⇒ 不出标签。
        //   1207 readable:「新进展 · 17:12」「今天 18:52」不出 —— 7 行里 5 个青色胶囊,吵且不告诉他哪件好了;列表本来就按最近动过排,最近一次的钟点头部说一次
        var S = tagOf(x);
        if (S.tag) {
          tg = el('span', 'nx-tag fsx-dg-st', S.tag);
          if (x.red) tg.classList.add(x.red.you || x.red.promise ? 'nx-red' : 'nx-late');
          if (S.amber) tg.classList.add('nx-amber');
          if (S.done) tg.classList.add('nx-done');
          t.appendChild(tg);
        }
        t.appendChild(document.createTextNode(rowName(r, full)));
        // ⭐ 1208 冷读:首屏这一行也挂「没在真入口试过」(同 paintTried 的行上那枚),别让「原因找到并改了」被扫成已修好
        if (r.getAttribute('data-untried') !== null) {
          var tm = el('span', 'tried-mark', '没在真入口试过'); tm.title = '改了,还没在真入口用过一遍' + (r.getAttribute('data-untried') ? '。为什么:' + r.getAttribute('data-untried') : '');
          t.appendChild(tm);
        }
        // 1207 复核五轮 ③(并排冷读:「你说 / 你问」署名不一致):行尾不再写「你问 / 你说」这类署名,他问的那件只留提问那天的日期小灰字
        //   (他问的事看标题本身是问句就认得出);别线转来的「经 X」照旧(那是出处,不是署名)。
        //   否过什么:⛔ 按 data-asked 写「你问」(四轮)—— 只有一部分行记了 --asked,同样是他问的,有的标有的不标,读着不一致。
        var src = srcOf(r);
        x.shownW = src === '你问' ? (h && h.md) || '' : src;   // 日期统一 MM-DD;今天问的也写日期,不写钟点
        if (x.shownW) t.appendChild(el('span', 'fsx-dg-when', x.shownW));
        if (x.dups && x.dups.length) { var du = el('span', 'fsx-dg-dup', '同一件另有 ' + x.dups.length + ' 行'); du.title = '另外那几行在下面「其余」里,点开可跳到原行'; t.appendChild(du); }   // 1214 ③
        (function () {
          var rawRec = r.getAttribute('data-answer-record');
          if (!rawRec) return;
          var recObj = null;
          try { recObj = JSON.parse(rawRec); } catch (e) { recObj = null; }
          var props = recObj && Array.isArray(recObj.proposals) ? recObj.proposals : [];
          if (!props.length) return;
          var rAck = (r.getAttribute('data-ack') || '').trim();
          props.forEach(function (p) {
            var u = p && typeof p.url === 'string' ? p.url.trim() : '';
            if (!/^proposals\/[^/\\\s?#]+\.html?(?:#[A-Za-z0-9._:-]{1,80})?$/i.test(u) || /\.\./.test(u)) return;
            var lbl = (p.label && p.label !== '打开原方案') ? p.label : '原方案';
            var btn = el('span', 'fsx-dg-prop', lbl + ' ↗');
            btn.setAttribute('role', 'link');
            btn.tabIndex = 0;
            btn.setAttribute('data-proposal-url', u);
            if (rAck) btn.setAttribute('data-row-ack', rAck);
            btn.title = '从原行打开原方案页并继续补充';
            var openProp = function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              var link = document.createElement('a');
              link.href = u;
              link.target = '_blank';
              link.rel = 'noopener';
              link.style.display = 'none';
              document.body.appendChild(link);
              try { link.click(); } finally { link.remove(); }
            };
            btn.addEventListener('click', openProp);
            btn.addEventListener('keydown', function (ev) {
              if (ev.key === 'Enter' || ev.key === ' ') openProp(ev);
              else ev.stopPropagation();
            });
            t.appendChild(btn);
          });
        })();
        if (x.doneT) a.classList.add('fsx-dg-done');
        a.appendChild(t); a.appendChild(nowLine(x, S));
        deidNode(a); a.fsIt = it; a.nxRed = !!x.red;
        return a;
      }
      // ⭐ 1207 复核四轮 ③:头部「最近一次进展在 HH:MM」取看得见的那几行里最新的时间 —— 行上记的动静(data-txt-at / data-upd)
      //   和行上写出来的今天的钟点(事名后「18:29 你问」、现状那句里「19:2x 已交 Codex」)一起比,取最晚的;
      //   模糊钟点(19:2x)按那十分钟的最后一分算、不超过现在 —— 头部永远不早于任何一行显示的时间(冷读:头部写 19:09、下面一行写 19:2x 已交)。
      //   否过什么:⛔ 取全部在办行里最新的动静(原来的做法)—— 列表外的行他看不见,而且作者写进正文的钟点不进 data-txt-at;
      //     ⛔ 定好的钟点也算(「每个工作日 18:00 自动出日报」「17:30 下班后」)—— 那是以后的事:前后带「前 / 后 / 起 / 每天 / 预计」的不算,也不扫灰尾巴。
      var CLK = /(?:(\d{1,2})-(\d{1,2})\s*)?(?<![\d:])(\d{1,2}):([0-5])([\dx])(?!\d)/g;
      function shownLatest() {
        var best = null, put = function (t) { if (t !== null && t <= now && (best === null || t > best)) best = t; };
        vis.forEach(function (x) {
          put(moved(x));
          [x.shownG || '', x.shownW || ''].forEach(function (s) {
            var m; CLK.lastIndex = 0;
            while ((m = CLK.exec(s))) {
              var before = s.slice(Math.max(0, m.index - 6), m.index), after = s.slice(m.index + m[0].length, m.index + m[0].length + 4);
              if (/(?:预计|每天|每日|工作日|定在|约在|到)\s*$/.test(before) || /^\s*(?:前|后|以前|之前|起|开始|下班|截止|准时|自动|再)/.test(after)) continue;
              if (m[1] && mdDate(m[1], m[2], 'near') !== t0) continue;
              if (+m[3] > 23) continue;
              var lo = t0 + (+m[3]) * 36e5 + ((+m[4]) * 10 + (m[5] === 'x' ? 0 : +m[5])) * 6e4;
              if (lo > now) continue;
              put(m[5] === 'x' ? Math.min(lo + 9 * 6e4, now) : lo);
            }
          });
        });
        return best;
      }
      var blk = el('section', 'fsx-blk fsx-digest ' + (youR.length ? 'fsx-red' : lateR.length || owed.length ? 'fsx-amber' : 'fsx-teal')); blk.id = 'fsx-host-digest';
      var h = el('div', 'fsx-h'), ht = el('div', 'fsx-ht');
      ht.appendChild(el('strong', '', '最近的进展'));
      var sayEl = el('small', 'fsx-dg-say', unansweredSay + (say || '')); ht.appendChild(sayEl);
      h.appendChild(ht); deidNode(h); blk.appendChild(h);
      // ⭐ 1207 复核 ④:同一段 --wait-for 文字在一张列表里出现第二次起 —— 紧挨着上一行 ⇒ 写「同上」,隔开了 ⇒ 省掉(状态字还在)。
      //   12-07 示例-运维 两行都是「AI 帮手在改杭州重活最多 3 份」。只管 data-wait-for 来的那段(打了 data-wf),「要你定」「下一步:」不算。
      function dedupeWaits(list) {
        var seen = {}, prev = null;
        Array.prototype.forEach.call(list.querySelectorAll(':scope > a.fsx-row'), function (a) {
          var ws = a.querySelector('.fsx-dg-wait[data-wf]'), k = ws ? ws.getAttribute('data-wf') : null;
          if (k && seen[k]) {
            if (prev === k) ws.textContent = '同上';
            else {
              var sep = ws.previousSibling, nx2 = ws.nextSibling;
              if (sep && sep.nodeType === 3 && sep.nodeValue === ' · ') sep.remove(); else if (nx2 && nx2.nodeType === 3 && nx2.nodeValue === ' · ') nx2.remove();
              ws.remove();
            }
          }
          if (k) seen[k] = 1;
          prev = k;
        });
      }
      var list = el('div', 'fsx-list');
      vis.forEach(function (x) { list.appendChild(dgRow(x)); });
      dedupeWaits(list);
      if (say === null) {   // 没有标红的:最近一次进展的钟点要等列表画完、知道每行显示了什么时间才定(见 shownLatest)
        var lt = shownLatest();
        say = (cardSay || unansweredSay ? cardSay + '没有过了预计的事' : '没有等你的、也没有过了预计的事') + (lt !== null ? ',最近一次进展在' + movedLabel({ t: lt, src: 'shown' }) : '') + '。';
        sayEl.textContent = unansweredSay + say;
      }
      blk.appendChild(list);
      // ④ 其余只有一层:按原来的分块分段列出,点开一次全露;做完待验收 / 已搁置的排最后
      var restX = all.concat(doneT.filter(function (x) { return x.dupOf; }), seenT.filter(function (x) { return x.today || x.dupOf; })).filter(function (x) { return inVis ? !inVis.has(x) : vis.indexOf(x) < 0; });   // 1214:做完的只把首屏那件的另一行收进「其余」;仅看过回答(今天/关联项)单独归「已看回答」可追原记录
      var GRP = [['wait', '卡着的'], ['external', '在等别人'], ['doing', '在推进'], ['watch', '定了日子、到点再看'], ['done', '今天做完'], ['seen', '已看回答'], ['', '其他']];
      var knownGroups = GRP.map(function (g) { return g[0]; });
      var rest = el('div', 'fsx-dg-rest'), rh = el('button', 'fsx-dg-rest-h'), rl = el('div', 'fsx-dg-rest-l'), rb = el('section', 'fsx-blk fsx-teal fsx-dg-restblk');
      rh.type = 'button';
      GRP.forEach(function (g) {
        var xs = restX.filter(function (x) { return g[0] ? x.grp === g[0] : !knownGroups.includes(x.grp); }); if (!xs.length) return;
        rb.appendChild(el('div', 'fsx-dg-grp-h', g[1] + ' ' + xs.length + ' 件'));
        var l = el('div', 'fsx-list'); xs.forEach(function (x) { l.appendChild(dgRow(x)); }); dedupeWaits(l); rb.appendChild(l);
      });
      if (out.length) {
        rb.appendChild(el('div', 'fsx-dg-grp-h', '做完待你验收或已搁置 ' + out.length + ' 件'));
        var lo = el('div', 'fsx-list'); out.forEach(function (it) { lo.appendChild(dgRow({ it: it, his: null, red: null, done: true })); }); dedupeWaits(lo); rb.appendChild(lo);
      }
      rl.appendChild(rb);
      var keep = el('div', 'fsx-dg-keep'); keep.hidden = true;   // 原来三块 + 「另有 N 件做完」:只藏不删(见上面「否过什么」)
      [B.wait, B.external, B.doing, grid.querySelector(':scope > .nx-out')].forEach(function (b) { if (b) keep.appendChild(b); });
      var rGet = function () { try { return Date.now() - (parseInt(localStorage.getItem(KEY), 10) || 0) < DG_MS; } catch (e) { return false; } };
      var rSet = function (o) { try { if (o) localStorage.setItem(KEY, String(Date.now())); else localStorage.removeItem(KEY); } catch (e) {} };
      var setR = function (o) {
        if (o) rest.classList.add('fsx-dg-rest-open'); else rest.classList.remove('fsx-dg-rest-open');
        rh.textContent = (restX.length ? '其余 ' + (restX.length + out.length) + ' 件' : '另有 ' + out.length + ' 件做完待你验收或已搁置') + ' ' + (o ? '▴' : '▸');
        rh.setAttribute('aria-expanded', o ? 'true' : 'false');
      };
      setR(rGet());
      rh.addEventListener('click', function (ev) { ev.preventDefault(); var o = !rest.classList.contains('fsx-dg-rest-open'); setR(o); rSet(o); });
      if (restX.length || out.length) { rest.appendChild(rh); rest.appendChild(rl); }
      rest.appendChild(keep);
      // 左列只留「要你做的」,右列 = 进展 + 其余;窄屏叠成一列(同原来两列的排法)
      Array.prototype.slice.call(grid.children).forEach(function (c) { grid.removeChild(c); });
      var cl = el('div', 'fsx-col'), cr = el('div', 'fsx-col');
      cl.appendChild(cx.b1); cr.appendChild(blk); cr.appendChild(rest);
      if (!cx.b1.hidden) grid.appendChild(cl);
      grid.appendChild(cr);
      grid.classList.add('fsx-dg-on');
      if (cx.b1.hidden) cr.style.gridColumn = '1 / -1';
    }
  }
  // ⭐⭐⭐ 1013 负责人(状态板 v1.6)首屏四块 —— 他回来开板只问三件:「当前什么事情被卡着,什么事情在推进…还有什么事情需要我去做」
  //   「下一次来的时候,我肯定要能大概提醒我该验收哪些事情」。样板他 10-13 看过,定了全部板直接换上。
  //   ① 要你做的(= 原有「要你的」区,不动)② 待你验收(做完了要他点「通过」的;1114 起并进「要你的」,见下面 1114 第 3 步那段)
  //   ③ 卡着的 / 没开工的 —— 分两段:在等的(等你 / 在等谁 / 排在哪件后面)和【没在等谁、却还没开工的】
  //   ④ 在推进的(不限件数,他 10-13 否了上限)。「你交代的」整本台账收进一个折叠,要查旧事再点开。
  //   ⭐ ③ 的第二段是他 10-13 点名的:「只要他能立刻做的事情,不就应该立刻开始吗?为什么会有这么多事情会排到10月15号或10月20号」。
  //     全机当天 24 行标着没开始,23 行只有一个预计日、没写在等什么 ⇒ 这里不再把预计日写成「排到几号」,没写在等谁的单列并标红。
  //     判据全在行上现成的属性:blocked = 在等;todo 带 data-after = 排在别的行后面;todo 带 data-wait-for = 在等(1110);todo 什么都不带 = 没在等谁。
  //   「你上次发话」的时间:hooks/board-pane-check.js 在他发话那一刻写 boards-web/_said/<板文件名>.json;取不到 ⇒ 退成「最近 24 小时做完的」并照实写。
  //   ⚠ 它只是索引:每行点了跳到台账里那一行(jumpToRow 会把折叠打开),内容不在这里另存一份。
  //   ⚠ 原来板顶的三块(卡着的索引 / 在做的 / 目录条)照旧生成、只是藏起来 —— 目录条那个函数还管着区头件数,别删。
  //   ⚠ 必须排在 tameAll 之后:收进折叠的行量不出高度。类名全部新起 fsx- 前缀、classList.add 写全名。
  var FS_SAID = null, FS_CUT = 96;
  function fsFirst(el) {
    if (!el) return '';
    var c = (el.querySelector('.tame-full') || el).cloneNode(true);
    Array.prototype.forEach.call(c.querySelectorAll('.rtl-more, .tame-more, .tame-sum, .xref-t, .rbaton, .rafter, .rchat, .rack'), function (x) { x.remove(); });
    var t = (c.textContent || '').replace(/\s+/g, ' ').trim();
    var m = /^.{6,}?[。;；!！?？]/.exec(t); t = m ? m[0] : t;
    return t;
  }
  // ⭐⭐ 1207 「现在到哪」只认作者写的那一栏(负责人 12-07 15:2x 在示例-选品:「你这玩意能是你人能看的东西吗？」——
  //   首屏「最近的进展」每行下面那句是从行文字里按分数挑出来的一句,常和标题对不上:『游戏机两店所有款备货天数改 7 天』下面写『报告已入资产仓。』)。
  //   ⇒ 只取 `board.py row --now` 拼进 .why 的「现状:…」那一栏(到「下一步:」「要你:」「· 预计改到」为止,一字不截);
  //   没有这一栏 ⇒ 12-07 晚急修起退回取正文第一整句(见函数里那段),取不到才返回 null;不再从自由文字里按分数挑一句冒充现状。
  //   否过什么:⛔ 继续打分挑句(nxNow)—— 95 行里 60 行答非所问是 12-02 诊断量过的,打分只是把错句挑得更像结论;
  //     ⛔ 退回取第一句(fsFirst)—— 第一句多半是流水 / 背景,同一个毛病(12-07 晚改判:只认「现状:」整块板都成了「没写现状」更没用,
  //        没写那一栏时退回第一整句;写板那边 board.py 用同一个取句规则查这句够不够短、有没有行话);⛔ 另读 data-now 属性 —— board.py 没有这个属性(见 board.py ROW_COLS 上方「否过什么」)。
  // ⭐ 1210 一行两句「下一步:」(row --now 带过来的旧那句 + --say 细节里新写的那句)⇒ 首屏取最后一句,那是作者最近写的。
  //   board.py _row_next_read 是它的移植(board-tests/test_small_1210.py 逐条比对);否过取第一句 —— 全机 184 行首屏显示的都是过期的那步。
  function lastNext(t) {
    var re = /(?:^|[\s。，；;、·,])下一步\s*[:：]\s*([^\n。；;]+)/g, m, last = null;
    t = String(t || '');
    while ((m = re.exec(t))) last = m;
    return last;
  }
  function ownNow(x) {
    var t = typeof x === 'string' ? x : '';
    if (x && typeof x !== 'string') {
      var c = (x.querySelector('.tame-full') || x).cloneNode(true);
      Array.prototype.forEach.call(c.querySelectorAll('.rtl-more, .tame-more, .tame-sum, .xref-t, .rbaton, .rafter, .rchat, .rack, [data-wait-origin]'), function (y) { y.remove(); });
      t = c.textContent || '';
    }
    t = t.replace(/\s+/g, ' ').trim();
    // 1207 读不下去(readable1207):「经 示例-基建 17:1x 急报(15 个 PR 卡着):现状:…」—— 现状栏前面是出处加冒号,原来只认句首 / 句号后 ⇒ 写了现状也认不出
    // ⚠ 1207 复核三轮:写板一侧 board.py `_row_now_read` 是这个函数的逐行移植(拒写「现状太长 / 有行话 / 缺 --now」查的就是这里取出的那一句),
    //   board-tests/test_reject_preview.py 的 test_now_read_matches_kit 把两边对同一批正文的结果逐条比对 —— 改一边必须改另一边。
    var m = /(?:^|[。；;!！?？:：）)]\s*)现状\s*[:：]\s*/.exec(t);
    // 12-07 负责人在示例-基建板:「都写的说这没写现状……那等于没有意义啊」。各线 --say 多半没写「现状:」栏,
    //   只认「现状:」会让几乎每行显示「没写现状」。⇒ 没有「现状:」栏时退回取正文第一整句(到「下一步: / 要你:」或句号为止)。
    //   否过什么、为什么:只认「现状:」—— 写入端还没要求这一栏,整块板失效;从任意位置挑一句 —— 会和标题对不上。
    if (!m) {
      var head = t.replace(/^(?:下一步|要你)\s*[:：].*$/, '');
      var cut = head.search(/[。；;]?\s*(?:下一步|要你)\s*[:：]/);
      if (cut >= 0) head = head.slice(0, cut);
      var stop = head.search(/[。!！?？]/);
      head = (stop >= 0 ? head.slice(0, stop) : head).replace(/[。；;\s]+$/, '').trim();
      return head || null;
    }
    var rest = t.slice(m.index + m[0].length), end = rest.search(/[。；;]?\s*(?:下一步|要你)\s*[:：]|\s*·\s*(?:预计改到|并进了)/);
    if (end < 0) {   // 后面没有「下一步: / 要你:」栏 ⇒ 到「现状:」那句的句号为止(整句,不在分号处截),后面的细节不算现状
      for (var i = 0, dp = 0; i < rest.length; i++) { var ch = rest.charAt(i); if ('「『“（('.indexOf(ch) >= 0) dp++; else if ('」』”）)'.indexOf(ch) >= 0) dp = Math.max(0, dp - 1); else if (!dp && '。!！?？'.indexOf(ch) >= 0) { end = i; break; } }
    }
    var s = (end >= 0 ? rest.slice(0, end) : rest).replace(/[。；;\s]+$/, '').trim();
    return s || null;
  }
  // ⭐⭐ 1205 一批验收卡合成一张(负责人 12-04 23:5x 在 客户项目甲-总控:「过很长一段时间以后……你突然给我蹦出一大堆这个验收卡……需要很体系化的优化一下」)。
  //   同一条线(投影卡按 data-proj-from,本板的卡按本板线名)所有可合的待验收卡 ≥ ACC_GRP_MIN 3 张
  //   ⇒ 页面上合成一张组卡:标题「<线名> 这批 N 件改动等你验收」,里面一件一段(那张卡的标题 = 一句结论,原来的选项 / 补充框照旧逐张点),
  //   底部「都通过」= 对还没答的每一张,照他亲手点那张卡的「通过」走同一条路(ansPick → ansSave → POST /_answer,带 sub,与单张点通过逐字节同形),不新造接口。
  //   <3 张照旧单张。首屏「要你做的」里这一批只占一行,点了跳到组卡(11-13 定的「一行点进去看卡」不变)。
  //   12-12 新增板级「全部通过」:本板可合待验收卡(含组卡里的和单张的)合计 ≥ ACC_ALL_MIN 4 张 ⇒ 在「要你的」区最上面插一条横条一键全过。
  //   只改显示:卡还是原来那几张卡(data-ack / 答案 / 收卡都不变),只是页面上挪进一个外壳、默认收起验收证据;源文件不动。
  //   参与合并的只限「改动等验收」那种卡:data-accept=1、不是回答卡(data-asked)、不是「想不做」(data-drop)、不是小修卡(data-small,它自己已是一张合卡)、
  //   不是「没做完」(data-done-state=partial)、卡上有「通过」这一项。
  //   否过什么:
  //     ⛔ 在 board.py 生成时就合卡 —— 只许改页面端;且合卡后答案要按每张卡号分别记,board.py 那边收卡 / 打回逻辑一行都不用动才稳。
  //     ⛔ 「都通过」把已答「不通过」的那张也改成通过 —— 他点过的就是他的意思,只替还没答的点。
  //     ⛔ 回答卡(你问的)也并进来 —— 那是答案不是改动,「都通过」= 「看过了」会把没细看的回答也收掉;另算。
  //     ⛔ 合组后只露标题 —— 12-06 负责人在示例项目板指出，每张都得点「看细节」才能知道做了什么。
  //     ⛔ 按挂出时间相邻 2 小时合卡 —— 12-12 负责人原话推翻了「按挂出时间相邻 2 小时」——他隔几天回来一次,分散几天挂的卡同样是一大堆。
  var ACC_GRP_MIN = 3, ACC_ALL_MIN = 4, ACC_GRP_SIG = '';
  function accOwnLine() { return String(document.title || '').replace(/\s*状态板\s*$/, '').trim() || '本线'; }
  function accPassable(cd) {
    if (cd.getAttribute('data-accept') !== '1' || cd.getAttribute('data-asked') === '1' || cd.getAttribute('data-drop') === '1' || cd.getAttribute('data-small')) return false;
    if (cd.getAttribute('data-done-state') === 'partial') return false;
    return Array.prototype.some.call(cd.querySelectorAll('.opts > .opt'), function (o) { var b = o.querySelector('b'); return (o.getAttribute('data-val') || (b ? b.textContent : '')).trim() === '通过'; });
  }
  function accGroups(cards, now) {
    var byLine = new Map(), out = { byCard: new Map(), list: [], passable: [] };
    cards.forEach(function (cd) {
      if (!accPassable(cd)) return;
      out.passable.push(cd);
      var t = stampMs(cd.getAttribute('data-since'));
      var ln = cd.getAttribute('data-proj-from') || accOwnLine();
      if (!byLine.has(ln)) byLine.set(ln, []);
      byLine.get(ln).push({ cd: cd, t: t === null ? (now || Date.now()) : t });
    });
    byLine.forEach(function (xs, ln) {
      xs.sort(function (a, b) { return a.t - b.t; });
      if (xs.length >= ACC_GRP_MIN) {
        var g = { line: ln, cards: xs.map(function (x) { return x.cd; }), first: xs[0].t, key: ln + '|' + xs.map(function (x) { return x.cd.getAttribute('data-ack'); }).join(',') };
        g.title = ln + ' 这批 ' + g.cards.length + ' 件改动等你验收';
        out.list.push(g); g.cards.forEach(function (cd) { out.byCard.set(cd, g); });
      }
    });
    return out;
  }
  function accRecOf(cd) { for (var i = 0; i < ANS_CARDS.length; i++) if (ANS_CARDS[i].cd === cd) return ANS_CARDS[i]; return null; }
  var ACC_PASS_INFLIGHT = new Map();
  function accAllPass(g, hint) {
    var skip = 0, miss = 0, saves = [];
    if (hint) hint.textContent = '正在交验收意见…';
    g.cards.forEach(function (cd) {
      var rec = accRecOf(cd); if (!rec) { miss++; return; }
      var a = ANS[rec.id];
      if (rec.staleDraftLocked) { skip++; return; }
      if ((a && (a.choice || a.note)) || (rec.localEdit && rec.pick && rec.pick !== '通过')) { skip++; return; }
      var o = rec.opts.find(function (x) { return x.title === '通过'; });
      if (!o) { miss++; return; }
      // 否过点一下就加成功数：3810e553 在请求失败时也会报通过，沿用单卡的提交结果。
      // 组按钮和全板按钮可能同时点到同一张卡，两个提示共用这次回执。
      var save = ACC_PASS_INFLIGHT.get(rec);
      if (!save) {
        rec.pick = o.title; rec.localEdit = true; rec.localRev = (rec.localRev || 0) + 1; rec.autoOther = false; rec.queued = false; rec.queuedSig = null;
        if (typeof ansPaintOpts === 'function') ansPaintOpts(rec);
        save = Promise.resolve(typeof ansSave === 'function' ? ansSave(rec, true, 'send') : ansPick(rec, o.title)).finally(function () { ACC_PASS_INFLIGHT.delete(rec); });
        ACC_PASS_INFLIGHT.set(rec, save);
      }
      saves.push(save);
    });
    return Promise.all(saves).then(function (results) {
      var n = results.filter(function (ok) { return ok === true; }).length, failed = results.length - n;
      var messages = [];
      if (n) messages.push('已替你逐张点了 ' + n + ' 件「通过」');
      if (skip) messages.push('你答过的 ' + skip + ' 件照你答的');
      if (failed) messages.push(failed + ' 件没交上,在那张卡上再点一次');
      if (miss) messages.push(miss + ' 件没点上,在那张卡上自己点');
      if (hint) hint.textContent = messages.join(';');
      return { ok: n, skip: skip, fail: failed + miss };
    });
  }
  function accBoardAllPass(groups, hint) {
    var tasks = [];
    if (hint) hint.textContent = '正在交验收意见…';
    (groups.list || []).forEach(function (g) {
      var gh = g.host ? g.host.querySelector('.acc-grp-hint') : null;
      tasks.push(accAllPass(g, gh));
    });
    var singles = (groups.passable || []).filter(function (cd) { return !groups.byCard.has(cd); });
    if (singles.length) tasks.push(accAllPass({ cards: singles }, null));
    return Promise.all(tasks).then(function (parts) {
      var ok = 0, skip = 0, fail = 0;
      parts.forEach(function (p) { if (!p) return; ok += p.ok || 0; skip += p.skip || 0; fail += p.fail || 0; });
      var msgs = [];
      if (ok) msgs.push('已替你逐张点了 ' + ok + ' 件通过');
      if (skip) msgs.push('你答过的 ' + skip + ' 件照你答的');
      if (fail) msgs.push(fail + ' 件没交上,在那张卡上再点');
      if (!msgs.length) msgs.push('没有需要替你点的验收卡');
      if (hint) hint.textContent = msgs.join(';');
    });
  }
  function accBoardBar(groups) {
    var old = document.querySelector('.acc-board-bar');
    var total = (groups && groups.passable) ? groups.passable.length : 0;
    if (total < ACC_ALL_MIN) { if (old) old.remove(); return; }
    var zy = document.getElementById(['zone-', '要你的'].join(''));
    if (!zy || !zy.parentNode) return;
    var bar = old;
    if (!bar) {
      bar = document.createElement('div'); bar.classList.add('acc-board-bar');
      var title = document.createElement('span'); title.classList.add('acc-board-t');
      var btn = document.createElement('button'); btn.type = 'button'; btn.classList.add('acc-board-all'); btn.textContent = '全部通过';
      var hint = document.createElement('span'); hint.classList.add('acc-board-hint'); hint.setAttribute('aria-live', 'polite');
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        btn.disabled = true;
        accBoardAllPass(bar._groups, hint).finally(function () { btn.disabled = false; });
      });
      bar.appendChild(title); bar.appendChild(btn); bar.appendChild(hint);
      zy.parentNode.insertBefore(bar, zy.nextSibling);
    }
    bar._groups = groups;
    var tEl = bar.querySelector('.acc-board-t');
    if (tEl) tEl.textContent = '这块板 ' + total + ' 件改动等你验收';
  }
  function accGroupDetails(cd) {
    var q = cd.querySelector('h2.q');
    if (!q || !q.parentNode) return;
    var evidence = Array.prototype.filter.call(
      cd.querySelectorAll('.accept-how, .accept-entry, .accept-open-link, [data-accept-brief-check]'),
      function (el) {
        return !el.closest('[hidden]') && (el.textContent.trim() || el.matches('a[href]') || el.querySelector('a[href]'));
      });
    if (!evidence.length) return;
    evidence.forEach(function (el) { el.classList.add('acc-grp-evidence'); });
    if (cd.querySelector('.acc-grp-more')) return;

    var mb = document.createElement('button');
    mb.type = 'button'; mb.classList.add('acc-grp-more'); mb.textContent = '看细节 ▸';
    mb.setAttribute('aria-expanded', 'false');
    mb.addEventListener('click', function () {
      var open = cd.classList.toggle('acc-grp-full');
      mb.textContent = open ? '收起细节 ▴' : '看细节 ▸';
      mb.setAttribute('aria-expanded', String(open));
    });
    q.parentNode.insertBefore(mb, q.parentNode.querySelector(':scope > .checks, :scope > .opts, :scope > .ans-box'));
  }
  function accGroupDom(groups) {
    var sig = groups.list.map(function (g) { return g.key; }).join('/');
    if (sig === ACC_GRP_SIG && groups.list.every(function (g) { return g.cards.every(function (cd) { return cd.parentNode && cd.parentNode.classList && cd.parentNode.classList.contains('acc-grp-l'); }); })) {
      groups.list.forEach(function (g) { g.host = g.cards[0].parentNode.parentNode; });
      return;
    }
    // 成员变了(投影卡后到 / 收走了卡)才重排 —— 每次刷新都挪,他正在补充框里打字的那张卡会丢焦点
    Array.prototype.forEach.call(document.querySelectorAll('section.acc-grp'), function (w) {
      var l = w.querySelector('.acc-grp-l');
      if (l) Array.prototype.slice.call(l.children).forEach(function (cd) {
        cd.classList.remove('acc-grp-m', 'acc-grp-full');
        var mb = cd.querySelector('.acc-grp-more'); if (mb) mb.remove();
        cd.querySelectorAll('.acc-grp-evidence').forEach(function (el) { el.classList.remove('acc-grp-evidence'); });
        w.parentNode.insertBefore(cd, w);
      });
      w.remove();
    });
    ACC_GRP_SIG = sig;
    groups.list.forEach(function (g, gi) {
      var w = document.createElement('section'); w.classList.add('acc-grp'); w.id = 'acc-grp-' + gi;
      var h = document.createElement('div'); h.classList.add('acc-grp-h');
      var ht = document.createElement('strong'); ht.classList.add('acc-grp-t'); ht.textContent = g.title; h.appendChild(ht);
      var hs = document.createElement('small'); hs.classList.add('acc-grp-sub'); hs.textContent = '一件一段:每件可以单独点「通过 / 不通过」、写补充;都看过没问题就点底部「都通过」'; h.appendChild(hs);
      var l = document.createElement('div'); l.classList.add('acc-grp-l');
      var first = g.cards[0]; first.parentNode.insertBefore(w, first);
      g.cards.forEach(function (cd) {
        cd.classList.add('acc-grp-m'); l.appendChild(cd);
        accGroupDetails(cd);
      });
      var f = document.createElement('div'); f.classList.add('acc-grp-foot');
      var all = document.createElement('button'); all.type = 'button'; all.classList.add('acc-grp-all'); all.textContent = '都通过';
      var hint = document.createElement('span'); hint.classList.add('acc-grp-hint'); hint.setAttribute('aria-live', 'polite');
      all.addEventListener('click', function (ev) {
        ev.preventDefault();
        all.disabled = true;
        accAllPass(g, hint).finally(function () { all.disabled = false; });
      });
      f.appendChild(all); f.appendChild(hint);
      w.appendChild(h); w.appendChild(l); w.appendChild(f);
      g.host = w;
    });
  }
  // 客户项目甲33_CHASE_REMIND_V1
  var CHASE_GRP_MIN = 2, CHASE_GRP_SIG = '';
  var CHASE_CHIP_RE = /(?:机器提醒|机器催办|机器催人|自动提醒|催人提醒|到期提醒)/;
  var CHASE_ACT_RE = /(?:催|提醒|跟进|到期)/;
  function chaseParseDue(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var m4 = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    if (m4) {
      var d = new Date(+m4[1], +m4[2] - 1, +m4[3]);
      return isNaN(d.getTime()) ? null : d.getTime();
    }
    var m2 = /^(\d{1,2})-(\d{1,2})$/.exec(s);
    return (m2 && typeof mdDate === 'function') ? mdDate(m2[1], m2[2], 'near') : null;
  }
  function chaseRowAck(cd) {
    var r = (cd.getAttribute('data-row') || '').trim();
    if (r) return r;
    var a = cd.querySelector ? cd.querySelector('a[href^="#row-"]') : null;
    return a ? (a.getAttribute('href') || '').slice(5).trim() : '';
  }
  function chaseLinkedRow(cd) {
    var ack = chaseRowAck(cd);
    if (!ack) return { ack: '', row: null, hasRows: false };
    var rows = document.querySelectorAll('.crow[data-status]');
    var found = null;
    Array.prototype.forEach.call(rows, function (el) {
      if (!found && el.getAttribute('data-ack') === ack) found = el;
    });
    return { ack: ack, row: found, hasRows: rows.length > 0 };
  }
  function chaseIsMachineChaser(cd, rowEl) {
    var ack = (cd.getAttribute('data-ack') || '').trim();
    if (!ack || (typeof ANS_MACHINE !== 'undefined' && ANS_MACHINE.test(ack))) return false;
    if (cd.getAttribute('data-proj-from') || cd.getAttribute('data-proj-page')) return false;
    if (cd.getAttribute('data-accept') === '1' || cd.getAttribute('data-small') || cd.getAttribute('data-drop') === '1' || cd.getAttribute('data-asked') === '1') return false;
    if (cd.getAttribute('data-done-state') === 'partial') return false;
    var kind = (cd.getAttribute('data-kind') || '').trim().toLowerCase();
    if (kind === 'task' || kind === 'business' || kind === 'biz' || cd.getAttribute('data-biz-task') === '1') return false;
    if (kind === 'chase' || kind === 'remind' || kind === 'chase-remind' || kind === 'machine-remind' ||
        cd.getAttribute('data-chase') === '1' || cd.getAttribute('data-remind') === '1' ||
        cd.getAttribute('data-chaser') === '1' || cd.getAttribute('data-machine-remind') === '1' ||
        /^(?:chase|rem|ntc)-/.test(ack)) return true;
    var rf = rowEl && typeof rowFacts === 'function' ? rowFacts(rowEl) : null;
    var rowYou = rf ? rf.you : (rowEl ? (rowEl.getAttribute('data-you-src') || rowEl.getAttribute('data-you') || '') : '');
    if (rowYou === 'decide' || rowYou === 'do') return false;
    var chips = Array.prototype.map.call(cd.querySelectorAll ? cd.querySelectorAll('.chip') : [], function (el) { return (el.textContent || '').trim(); }).join(' ');
    var hasMachineChip = CHASE_CHIP_RE.test(chips);
    if (rowYou === 'nudge') {
      var rAck = rowEl ? (rowEl.getAttribute('data-ack') || '') : '';
      return hasMachineChip || /^ntc-/.test(rAck) || !!(rowEl && (rowEl.getAttribute('data-work-source') || rowEl.getAttribute('data-chase-due'))) || CHASE_ACT_RE.test(chips) || chips.indexOf('机器') >= 0;
    }
    return hasMachineChip;
  }
  function chaseIsWithdrawn(cd, info) {
    if (cd.getAttribute('data-withdrawn') === '1' || cd.getAttribute('data-removed') === '1' || cd.hidden) return true;
    if (info.row) {
      var st = (info.row.getAttribute('data-status') || '').trim().toLowerCase();
      var rf = typeof rowFacts === 'function' ? rowFacts(info.row) : null;
      if ((rf && !rf.open) || st === 'done' || st === 'withdrawn' || st === 'dropped' || st === 'archived' || info.row.getAttribute('data-withdrawn') === '1') return true;
    } else if (info.ack && info.hasRows) {
      return false;
    }
    return false;
  }
  function chaseDueMs(cd, rowEl) {
    var original = chaseParseDue(cd.getAttribute('data-eta-original')) || (rowEl && chaseParseDue(rowEl.getAttribute('data-eta-original')));
    if (original) return original;
    var attrs = ['data-due', 'data-deadline', 'data-eta'];
    for (var i = 0; i < attrs.length; i++) {
      var d = chaseParseDue(cd.getAttribute(attrs[i]));
      if (d !== null) return d;
    }
    if (rowEl) {
      var ro = chaseParseDue(rowEl.getAttribute('data-eta-original'));
      if (ro !== null) return ro;
      var re = chaseParseDue(rowEl.getAttribute('data-eta'));
      if (re !== null) return re;
      if (typeof rowFacts === 'function') {
        var rf = rowFacts(rowEl);
        if (rf && rf.eta !== null) return rf.eta;
      }
    }
    return null;
  }
  function chaseGroups(cards, now) {
    var out = { byCard: new Map(), list: [], withdrawn: new Set() };
    var nowD = new Date(now || Date.now());
    var todayStart = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
    var eligible = [];
    (cards || []).forEach(function (cd) {
      var info = chaseLinkedRow(cd);
      if (!chaseIsMachineChaser(cd, info.row)) return;
      if (chaseIsWithdrawn(cd, info)) { out.withdrawn.add(cd); return; }
      if (typeof yoursUrgent === 'function' && yoursUrgent(cd)) return;
      var due = chaseDueMs(cd, info.row);
      if (typeof due !== 'number' || !isFinite(due) || due >= todayStart) return;
      eligible.push({ cd: cd, due: due });
    });
    if (eligible.length >= CHASE_GRP_MIN) {
      eligible.sort(function (a, b) { return a.due - b.due; });
      var g = {
        cards: eligible.map(function (x) { return x.cd; }),
        first: eligible[0].due,
        key: 'chase|' + eligible.map(function (x) { return x.cd.getAttribute('data-ack'); }).join(','),
        title: '已过期的提醒（' + eligible.length + '）'
      };
      out.list.push(g);
      g.cards.forEach(function (cd) { out.byCard.set(cd, g); });
    }
    return out;
  }
  function chaseGroupDom(groups) {
    if (groups && groups.withdrawn) {
      groups.withdrawn.forEach(function (cd) {
        cd.hidden = true;
        cd.setAttribute('data-chase-withdrawn', '1');
      });
    }
    var list = (groups && groups.list) ? groups.list : [];
    var sig = list.map(function (g) { return g.key; }).join('/');
    if (sig === CHASE_GRP_SIG && list.every(function (g) { return g.cards.every(function (cd) { return cd.parentNode && cd.parentNode.classList && cd.parentNode.classList.contains('chase-grp-l'); }); })) {
      list.forEach(function (g) { g.host = g.cards[0].parentNode.parentNode; });
      return;
    }
    Array.prototype.forEach.call(document.querySelectorAll('section.chase-grp'), function (w) {
      var l = w.querySelector('.chase-grp-l');
      if (l) Array.prototype.slice.call(l.children).forEach(function (cd) {
        cd.classList.remove('chase-grp-m');
        if (w.parentNode) w.parentNode.insertBefore(cd, w);
      });
      w.remove();
    });
    CHASE_GRP_SIG = sig;
    list.forEach(function (g, gi) {
      var w = document.createElement('section'); w.classList.add('chase-grp'); w.id = 'chase-grp-' + gi;
      w.setAttribute('data-chase-group', '1');
      var h = document.createElement('div'); h.classList.add('chase-grp-h');
      var ht = document.createElement('strong'); ht.classList.add('chase-grp-t'); ht.textContent = g.title; h.appendChild(ht);
      var hs = document.createElement('small'); hs.classList.add('chase-grp-sub'); hs.textContent = '逐条处理即可，未选的保持原样。'; h.appendChild(hs);
      var l = document.createElement('div'); l.classList.add('chase-grp-l');
      var first = g.cards[0]; if (first && first.parentNode) first.parentNode.insertBefore(w, first);
      g.cards.forEach(function (cd) { cd.classList.add('chase-grp-m'); l.appendChild(cd); });
      w.appendChild(h); w.appendChild(l);
      g.host = w;
    });
  }
  function paintFirstScreen() { try {
    // 依据: 11-23 核实报告 ② 和巡检故障补充，判据与 board.py _stuck_escalation 一致。
    function stuckEscalation(r, f, now, paused) {
      if (paused || !f.open || (f.st !== 'watch' && f.st !== 'todo')) return '';
      var ack = r.getAttribute('data-ack') || '';
      var pushed = (r.getAttribute('data-eta-n') || '').trim();
      var repeat = f.st === 'todo' && /^ntc-/.test(ack) && /第\s*([0-9]+)\s*次报/.exec(rowTitleText(r));
      if (f.st === 'watch' ? !/^[0-9]+$/.test(pushed) || +pushed < 2 : !repeat || +repeat[1] < 2) return '';
      var at = stampMs((r.getAttribute('data-txt-at') || '').trim());
      if (at === null) at = stampMs((r.getAttribute('data-upd') || '').trim());
      var days = at === null ? 0 : Math.floor((now - at) / 864e5);
      if (days < 3) return '';
      if (f.you === 'decide' && (r.getAttribute('data-you-card') || Array.from(document.querySelectorAll('article.card')).some(function (card) {
        if (card.getAttribute('data-proj-from') || /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(card.getAttribute('data-ack') || '')) return false;
        return (card.getAttribute('data-accept-rows') || '').split(/\s+/).includes(ack)
          || Array.from(card.querySelectorAll('a[href^="#row-"]')).some(function (a) { return a.getAttribute('href') === '#row-' + ack; });
      }))) return '';
      if (f.st === 'watch') return '预计日推了 ' + (+pushed) + ' 次,现状 ' + days + ' 天没变';
      if (/^日子\s*[:：]/.test(f.waitFor) && f.eta !== null && f.eta > today0()) return '';
      return '机器报了 ' + (+repeat[1]) + ' 次还没人处理';
    }

    // 1116 等外部总时长的判据 stallOverdue 在 paintFirstScreen 紧后面(1117 tail-2 提到外层,子线投影也用)
    var zq = document.getElementById(['zone-', '要你的'].join('')), zy = document.getElementById(['zone-', '你交代的'].join(''));
    if (!zq || !zy || !zq.parentNode) return;
    var wrap = zq.parentNode, now = Date.now();   // ⚠ 取「要你的」的父节点:「你交代的」第二次画时已经在台账折叠里了
    var rows = [];
    document.querySelectorAll('.crow[data-status]').forEach(function (r) {
      var cd = r.closest('.card');
      if (!cd || (zoneOf.get(cd) || '').indexOf('你交代的') < 0 || cd.hasAttribute('data-sub')) return;
      if (/^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-)/.test(cd.getAttribute('data-ack') || '')) return;
      rows.push(r);
    });
    var pz = boardPaused(), paused = !!pz;
    var saidMs = FS_SAID ? stampMs(FS_SAID) : null, since = saidMs !== null ? saidMs : now - 864e5;
    var awaitingReview = new Set();
    YOURS_ORDER.forEach(function (cd) {
      if (cd.getAttribute('data-accept') !== '1' || cd.getAttribute('data-proj-from') || cd.getAttribute('data-drop') === '1') return;
      if (cd.getAttribute('data-done-state') !== 'done' && !cd.getAttribute('data-small')) return;
      (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (ack) {
        if (ack) awaitingReview.add(ack);
      });
      cd.querySelectorAll('a[href^="#row-"]').forEach(function (a) {
        awaitingReview.add(a.getAttribute('href').slice(5));
      });
    });
    var waitStamp = typeof document.querySelector === 'function' ? document.querySelector('[data-first-screen-waits]') : null;
    var classified = waitStamp ? JSON.parse(waitStamp.getAttribute('data-first-screen-waits')) : null;
    var fresh = [], waiting = [], idle = [], doing = [], watch = [], obs = [], nDone = 0, nWatch = 0;
    var external = [], queued = [];
    rows.forEach(function (r) {
      var f = rowFacts(r), mv = rowMovedAt(r), his = f.open && !!BALL_HIS[f.you || ''];
      var it = { r: r, f: f, mv: projMv(r, mv), pj: !!(PROJ_ROWS || {})[r.getAttribute('data-ack') || ''], postponed: postponeLabel(r) };   // 1110 子线投影:这一行有子线在做 ⇒ 上次动取子板里最近那次
      // ⭐ 1020 负责人(板上答「按这个改」):「做完了」= 最近 24 小时做完的、只是告诉你一声;要你看结果 / 审核的挂「要你的」卡。
      //   ⛔ 不再按「你上次发话」算 —— 那判不了他看没看。
      // ⭐ 1110 负责人(方案页 fable-audit-plan-1110 题 ack-button,看着前后对比图选「按建议改」):每件的「知道了」撤掉 ——
      //   全机最后一次点击是 10-24,之后露出 641 件、点了 0 次。「做完了」= 最近 24 小时做完的,不再看点没点过;
      //   整块只露一行,点区头才展开(foldBlock)。台账里那一行的已读记录照旧,不归这里管。
      if (f.st === 'done') { nDone++;
        if (mv.t !== null && mv.t > now - 864e5) fresh.push(it); return; }
      var ack = r.getAttribute('data-ack');
      var child = (PROJ_ROWS || {})[ack], waitChip = typeof YOU_CLS !== 'undefined' && r.querySelector('.rnow .' + YOU_CLS.wait);
      if (f.open && f.you === 'wait' && waitChip) {
        if (!waitChip.hasAttribute('data-wait-label')) waitChip.setAttribute('data-wait-label', waitChip.textContent);
        waitChip.textContent = child && child.session ? '这条线已停,不用你管' : waitChip.getAttribute('data-wait-label');
      }
      if (classified) {
        var decision = Object.prototype.hasOwnProperty.call(classified, ack) && classified[ack];
        if (decision) {
          var kind = decision[0];
          if (kind === 'duplicate') return;
          if (decision[3]) {
            it.origin = decision[3];
            var origin = r.querySelector('[data-wait-origin]'), body = r.querySelector('.txt');
            if (!origin && body) {
              origin = document.createElement('span'); origin.classList.add('chip');
              origin.setAttribute('data-wait-origin', ''); body.appendChild(origin);
            }
            if (origin) origin.textContent = it.origin;
          }
          if (kind === 'observe') { it.chip = observationUntil(f); obs.push(it); return; }
          if (kind === 'external') {
            it.who = decision[1]; it.chaseOn = decision[2]; external.push(it); return;
          }
          it.chip = decision[1];
          if (kind === 'queue') { queued.push(it); return; }
          if (kind === 'pending' || kind === 'progress') {
            it.pending = kind === 'pending'; it.progress = kind === 'progress'; doing.push(it); return;
          }
          it.hot = it.escalation = true;
          if (r.getAttribute('data-chat-new')) {
            it.chat = true; it.chip = chatChip(r); it.sub = '「' + (r.getAttribute('data-chat-say') || '') + '」';
          }
          waiting.push(it);
          return;
        }
        if (awaitingReview.has(ack) || (his && f.st !== 'doing')) return;
        if (f.st === 'watch') {
          nWatch++;
          it.chip = observationUntil(f) + (f.late ? ' · 已过 ' + f.late + ' 天' : '');
          it.hot = !!f.late || !f.er;
          watch.push(it);
        } else if (f.open) {
          it.pending = f.st !== 'doing';
          doing.push(it);
        }
        return;
      }
      if (awaitingReview.has(ack)) return;
      var escalation = stuckEscalation(r, f, now, paused);
      if (escalation) { it.chip = escalation; it.hot = true; it.escalation = true; waiting.push(it); return; }
      // 1023 晚:登记的对方群里有人说了新的、这一行还没重判 ⇒ 不管球在谁那边,都进「卡着的」最前面、标红(见 paintRowChat)
      if (f.open && r.getAttribute('data-chat-new')) { it.chip = chatChip(r); it.hot = true; it.chat = true;
        it.sub = '「' + (r.getAttribute('data-chat-say') || '') + '」'; waiting.push(it); return; }
      // ⭐ 1116 等外部总时长:叫过「换一条路」、次日还没处理 ⇒ 进「卡着的」、标红(见 stallOverdue);排在「没人追」前面(它更久)
      var sod = f.open ? stallOverdue(r, now) : null;
      if (sod !== null) { it.chip = '等了 ' + sod + ' 个工作日没结果'; it.hot = true; it.chase = true;
        it.sub = '在等 ' + (r.getAttribute('data-wait-for') || '') + ' · 追过 ' + (parseInt(r.getAttribute('data-chase-n') || '0', 10) || 0) + ' 次'; waiting.push(it); return; }
      // ⭐ 1113 等外部计时:叫过主人线、次日还没人追 ⇒ 不管是盯着还是卡着,都进「卡着的」、标红(见 chaseOverdue)
      var cod = f.open ? chaseOverdue(r, now, document) : null;
      if (cod !== null && his && f.you !== 'stuck') {
        it.title = '在等你:' + rowTitleText(r); it.chip = '挂了 ' + cod + ' 天没人挂卡';
        it.hot = true; it.chase = true; it.youIdle = true; waiting.push(it); return;
      }
      // ⭐ 1119 过了预计、球在 AI 这边,叫过次日没处理 ⇒ 一行:卡在哪条线 · 过了预计 N 天(不贴现状、不加「N 天没核」)
      if (cod !== null && lateRow(r, now)) { it.chip = '卡在 ' + boardLineName() + ' · 过了预计 ' + cod + ' 天'; it.hot = true; it.chase = true; it.late = true; waiting.push(it); return; }
      if (cod !== null) { it.chip = '等了 ' + cod + ' 天没人追'; it.hot = true; it.chase = true;
        it.sub = '在等 ' + (r.getAttribute('data-wait-for') || '').replace(/^\s*日子\s*[:：]\s*/, '日子:'); waiting.push(it); return; }
      // ⭐ 1116 板腐烂 7:第一句写着做完了、其实还挂着,连着 24 小时没拆 ⇒ 进「卡着的」、标红(见 doneFirstHours)
      var dfh = f.open ? doneFirstHours(r, now) : null;
      if (dfh !== null) { it.chip = '写着做完了其实还挂着 · ' + (dfh >= 48 ? Math.floor(dfh / 24) + ' 天' : dfh + ' 小时') + '没拆开'; it.hot = true; it.chase = true;
        it.sub = fsFirst(r.querySelector('.why')); waiting.push(it); return; }
      // ⭐ 1117 J4:写行时提醒过、挂满 HINT_RED_H 小时还没改 ⇒ 进「卡着的」、标红(见 hintedOld)
      var hod = f.open ? hintedOld(r, now) : null;
      if (hod !== null) { it.chip = '提醒过 ' + (hod.h >= 48 ? Math.floor(hod.h / 24) + ' 天' : hod.h + ' 小时') + '还没改'; it.hot = true; it.chase = true;
        it.sub = HINT_LABEL[hod.k] || '写这一行时机器提醒过一处会烂的写法'; waiting.push(it); return; }
      // ⭐ 1021 负责人:「你跟我说有 3 件没做完,但我在状态板上看不到任何事情是没做完的……我直接完全不看你的对话记录的情况下,能做到吗?」
      //   长期看着(watch,定了日子再做)原来只在台账折叠里计个数 ⇒ 首屏四块哪儿都没有它。⇒ 放进「在推进的」,写明等到哪天。
      //   1021 晚(示例-投流转负责人 16:2x:「这种事情为什么会定在10月28号做?……不是今天就应该解决的吗」):原写「定在 X 做」,
      //   读起来像「排到那天才动手」,而 watch 是「在做 / 在等别的事发生,我盯着,到那天出结论」⇒ 写「盯到 X」。
      if (f.st === 'watch') { nWatch++;
        it.chip = observationUntil(f) + (f.late ? ' · 已过 ' + f.late + ' 天' : '');
        if (his) it.chip += ' · 也等你';
        if (!his && /^等(?!到)/.test(f.waitFor)) {
          it.chip += ' · ' + f.waitFor + ' · ' + ago(mv);
          it.ownSummary = true;
        }
        it.hot = !!f.late || !f.er; watch.push(it); return; }
      // ⭐ 1020 负责人:「卡着的几件事情…会跟要你的里面…重复…本质一定是两件事情」⇒ 卡在他身上的只在「要你的」(机器卡列这些行)
      // ⭐ 1105 负责人(经 AI平台 v2.0):「我就不应该翻你任何的聊天记录」。Image 2.6 那行在做,只是多挂了一张「2.5 要不要保留」的卡,整行从「在推进的」消失,像这件事没了。
      //   ⇒ 只有真卡着的才只留在「要你的」;在做 / 盯着的 AI 这边还有活,留在「在推进的」,标「也等你」(同 board.py `_recheck_rows` 的口径:status=doing 就是还有活)。
      if (his && f.st !== 'doing') return;
      // ⭐ 1117 J6:观察中(等的日子没到)不进真卡着、折在块底;日子过了没核 ⇒ 真卡着、标红(见 isObserving / obsLateDays)
      if (isObserving(r, f)) { it.chip = observationUntil(f); obs.push(it); return; }
      var odl = obsLateDays(r, f);
      if (odl) { it.chip = '日子 ' + f.er + ' 过了 ' + odl + ' 天没核'; it.hot = true; it.sub = '在等 ' + f.waitFor.replace(/^\s*日子\s*[:：]\s*/, ''); waiting.push(it); return; }
      if (f.st === 'blocked') { it.chip = f.waitFor ? '在等 ' + f.waitFor : '卡住'; waiting.push(it); return; }
      if (f.st === 'todo') {
        if (f.after) { var x = null; rows.forEach(function (o) { if (o.getAttribute('data-ack') === f.after) x = o; });
          it.chip = '排在「' + (x ? rowTitleText(x) : '一件不在板上的事') + '」后面'; waiting.push(it); return; }
        // 1110:`row --wait-for` 放开到没开工的行 ⇒ 写了在等谁的列进「在等的」(和卡着的行同一种写法),不再标红
        if (f.waitFor) { it.chip = '在等 ' + f.waitFor; waiting.push(it); return; }
        it.chip = '没写在等谁'; it.hot = true; idle.push(it); return;
      }
      if (f.st === 'doing') doing.push(it);
    });
    // ⭐ 1020 负责人(方案页选「3 天」):「有些todo比如说很久没有做了,它该自动蹦上来」⇒ 没做完、3 天没动的:
    //   卡着 / 没开工的标上「N 天没动」并排最前;标着在做却 3 天没动的,从「在推进的」挪进「卡着的」。长期看着(watch)的不算。
    // ⭐ 1104 负责人(方案页 board-rot-plan-20261103 选「只标到期当天和三天没核的」):卡着 / 没开工的按「上次核过」算(`row --checked` 也算核过,touch / 只改日期不算),
    //   标「N 天没核」;预计日就是今天的标「今天到期」。与 board.py `_recheck_rows`(`board.py recheck` 那份名单)同一口径。
    var STALE_D = 3, staleDays = function (it) { return it.mv.t === null ? 0 : Math.floor((now - it.mv.t) / 864e5); };
    var chkDays = function (it) { var c = rowCheckedAt(it.r); return c.t === null ? 0 : Math.floor((now - c.t) / 864e5); };
    var dueToday = function (it) { return it.f.open && it.f.eta !== null && it.f.eta === today0(); };
    if (!classified) doing = doing.filter(function (it) {
      if (staleDays(it) < STALE_D) return true;
      it.chip = '标着在做,但 ' + staleDays(it) + ' 天没动'; it.hot = true; waiting.push(it); return false;
    });

    // 依据: board.py _chain_wait_target / _stuck_split；按板内行号传递卡着原因。
    if (!classified) {
    var chainId = /^(?:#?row-)?(r[0-9]+(?:-[A-Za-z0-9]+)*)(?![A-Za-z0-9_-])$/, chainText = /(?:排在|等(?:待)?)\s*[「『【“"']?\s*(?:#?row-)?(r[0-9]+(?:-[A-Za-z0-9]+)*)(?![A-Za-z0-9_-])/;
    var chainBy = new Map(), chainEdges = new Map(), chainWaitingOn = new Map();
    rows.forEach(function (r) {
      var ack = (r.getAttribute('data-ack') || '').trim();
      if (ack && !chainBy.has(ack)) chainBy.set(ack, {r: r, f: rowFacts(r)});
    });
    chainBy.forEach(function (it, ack) {
      var f = it.f;
      if (!f.open || awaitingReview.has(ack)) return;
      var why = f.why ? f.why.textContent : '';
      var m = chainId.exec(f.waitFor) || chainText.exec(f.waitFor) || chainText.exec(why);
      var target = f.after || (m && m[1]);
      if (!target) return;
      chainEdges.set(it.r, target);
      if (!chainBy.has(target) || !chainBy.get(target).f.open) return;
      if (!chainWaitingOn.has(target)) chainWaitingOn.set(target, []);
      chainWaitingOn.get(target).push(it);
    });
    var chainBase = new Set(waiting.concat(idle).map(function (it) { return it.r; }));
    function chainCaption(target, reason) {
      // 12-10 bad-1210b2:负责人拍板去掉截断，完整显示被排在后面的行标题。
      var title = rowTitleText(chainBy.get(target).r) || target;
      var ending = reason === '卡着' ? '还卡着' : (reason || '').replace(/^(\d)/, ' $1');
      return '排在「' + title + '」后面' + (ending ? '，那件' + ending : '');
    }
    var chainRot = new Map(), chainQueue = [], chainInherited = new Map();
    chainWaitingOn.forEach(function (followers, ack) {
      var it = chainBy.get(ack), f = it.f, r = it.r, at = rowMovedAt(r).t;
      var days = at === null ? 0 : Math.floor((now - at) / 864e5);
      var pushed = (r.getAttribute('data-eta-n') || '').trim();
      var reason = f.late ? '过了预计 ' + f.late + ' 天'
        : days >= 3 ? days + ' 天没动'
        : /^[0-9]+$/.test(pushed) && +pushed >= 2 ? '把预计日推了 ' + (+pushed) + ' 次'
        : f.you === 'stuck' || (chainBase.has(r) && !chainEdges.has(r)) ? '卡着' : '';
      if (reason) { chainRot.set(ack, reason); chainQueue.push(ack); }
    });
    for (var ci = 0; ci < chainQueue.length; ci++) {
      var target = chainQueue[ci];
      (chainWaitingOn.get(target) || []).forEach(function (it) {
        var r = it.r, ack = (r.getAttribute('data-ack') || '').trim();
        if (chainInherited.has(r)) return;
        it.chip = chainCaption(target, chainRot.get(target));
        it.mv = projMv(r, rowMovedAt(r));
        it.hot = it.escalation = it.chainWait = true;
        chainInherited.set(r, it);
        if (!chainRot.has(ack)) { chainRot.set(ack, '卡着'); chainQueue.push(ack); }
      });
    }
    chainEdges.forEach(function (target, r) {
      var next = chainBy.get(target);
      var it = chainBy.get(r.getAttribute('data-ack'));
      if (!it.f.after || !next || !next.f.open) return;
      var inherited = chainInherited.get(r);
      it.mv = rowMovedAt(r);
      it.chip = inherited ? inherited.chip : chainCaption(target);
      it.hot = !!inherited;
      queued.push(it);
      chainInherited.delete(r);
    });
    var queuedRows = new Set(queued.map(function (it) { return it.r; }));
    function directlyWaiting(it) { return !chainEdges.has(it.r) || (it.f.after && !queuedRows.has(it.r)); }
    waiting = waiting.filter(directlyWaiting).concat(Array.from(chainInherited.values()));
    idle = idle.filter(directlyWaiting);
    function stays(it) { return !queuedRows.has(it.r) && !chainInherited.has(it.r); }
    doing = doing.filter(stays);
    watch = watch.filter(stays);
    obs = obs.filter(stays);
    }
    waiting.concat(idle).forEach(function (it) {
      var d = chkDays(it);
      if (d >= STALE_D && it.chip.indexOf('天没动') < 0 && !it.late && !it.youIdle && !it.escalation) { it.chip += ' · ' + d + ' 天没核'; it.hot = true; }
    });
    waiting.concat(idle, doing, watch).forEach(function (it) { if (dueToday(it)) { if (it.youIdle) return; if (it.f.st !== 'watch') it.chip = (it.chip ? it.chip + ' · ' : '') + todayDelivery(it.r, it.f); it.hot = true; it.due = true; } });
    var staleFirst = function (a, b) { var ca = (a.chat ? 2 : 0) + (a.chase ? 1 : 0), cb = (b.chat ? 2 : 0) + (b.chase ? 1 : 0), ha = a.chip.indexOf('等你') === 0 ? 1 : 0, hb = b.chip.indexOf('等你') === 0 ? 1 : 0, da = a.due ? 1 : 0, db = b.due ? 1 : 0; return (cb - ca) || (hb - ha) || (db - da) || (chkDays(b) - chkDays(a)); };   // 1104:今天到期的排在群里有新回复 / 等你的之后   // 群里有新回复的最前,等你的其次
    waiting.sort(staleFirst);
    fresh.sort(function (a, b) { return b.mv.t - a.mv.t; });
    doing.sort(function (a, b) { return (b.mv.t || 0) - (a.mv.t || 0); });
    watch.sort(function (a, b) { return (a.f.eta || 9e15) - (b.f.eta || 9e15); });   // 日子近的在前
    idle.sort(function (a, b) { return (a.mv.t || 0) - (b.mv.t || 0); });
    var openCards = YOURS_ORDER.filter(function (cd) {
      return typeof isPendingYoursCard === 'function' ? isPendingYoursCard(cd) : (!isYoursPlaceholder(cd) && !cd.classList.contains('ans-done'));
    });
    var shownCards = YOURS_ORDER.filter(function (cd) {
      if (typeof isRealYoursCard === 'function' ? !isRealYoursCard(cd) : isYoursPlaceholder(cd)) return false;
      if (!cd.classList.contains('ans-done')) return true;
      return !!(typeof ANS_SESSION_SENT === 'object' && ANS_SESSION_SENT && ANS_SESSION_SENT[cd.getAttribute('data-ack') || '']);
    });
    // ⭐ 1114 第 3 步(负责人 11-14 00:0x 批「照做」):首屏只留「要你做的」一块 —— 验收卡本来就是「要你的」区里的一种卡,
    //   不再另起「待你验收」一块;验收的那几件行首带「待验收」小标签,和普通卡按 YOURS_ORDER 同一套顺序混排。
    var yoursLive = openCards;
    var yoursShown = shownCards;
    if (classified) {
      var representatives = new Set(Object.values(classified).filter(function (d) { return d[0] === 'duplicate'; })
        .map(function (d) { return d[1]; }));
      var dedupYours = function (arr) {
        var seenActions = new Set();
        return arr.filter(function (card) {
          var linked = new Set((card.getAttribute('data-accept-rows') || '').split(/\s+/).filter(Boolean));
          card.querySelectorAll('a[href^="#row-"]').forEach(function (a) { linked.add(a.getAttribute('href').slice(5)); });
          if (linked.size !== 1 || card.getAttribute('data-proj-from')) return true;
          var ack = linked.values().next().value, decision = classified[ack];
          var key = decision && decision[0] === 'duplicate' ? decision[1] : ack;
          var title = card.querySelector('h2.q');
          if (!representatives.has(key) || !title) return true;
          var choices = Array.from(card.querySelectorAll('.opt'), function (el) { return el.textContent.trim(); });
          key = JSON.stringify([key, title.textContent.trim(), choices,
            card.getAttribute('data-accept'), card.getAttribute('data-asked'), card.getAttribute('data-drop')]);
          if (seenActions.has(key)) return false;
          seenActions.add(key);
          return true;
        });
      };
      yoursLive = dedupYours(openCards);
      yoursShown = dedupYours(shownCards);
    }
    var nYours = yoursLive.length;
    var HOST = ['fsx', 'host'].join('-'), LED = ['fsx', 'ledger'].join('-'), FS_SHOW = 3;
    // 依据: 负责人 11-14 19:04 在卡 ask-a00f1d4b 选「放宽到 6 件」—— 「要你做的」并进了原「待你验收」(合并前两块各露 3 件),这一块单独露 6 件;其余几块照旧 FS_SHOW。
    var FS_SHOW_YOU = 6;
    var old = document.getElementById(HOST); if (old) old.remove();
    var old2 = document.getElementById(HOST + '-b'); if (old2) old2.remove();
    // ⭐⭐ 1020 负责人(方案页 fs-color 答其他):「改成四个大块的思路是OK的…四个颜色板块做的也太难看了,且里面的小功能可用性你有没有做?…好好重新设计一下」
    //   ⇒ 四块白底、只在顶边和数字上用颜色(同「要你的」卡的做法:颜色只当记号,不平涂);0 件的块变灰、不抢眼;
    //     每块露前 3 件,「再看 N 件」就地展开 / 收起(记在本浏览器);点一件跳到原行(① 跳到那张卡)。(② 每件带「知道了」1110 已撤,见上。)
    //   ⇒ 不再在下面另画一份明细(以前四格 + 下面三块 = 同一批事写两遍)。⛔ 不截断清单:多出来的只是收着(class),不 slice。
    var OPEN_K = 'fsx-open|' + location.pathname + '|';
    function fsOpenGet(k) { try { return localStorage.getItem(OPEN_K + k) === '1'; } catch (e) { return false; } }
    function fsOpenSet(k, v) { try { if (v) localStorage.setItem(OPEN_K + k, '1'); else localStorage.removeItem(OPEN_K + k); } catch (e) {} }
    function goCard(cd) {
      for (var d = cd.parentNode; d; d = d.parentNode) { if (d.tagName === 'DETAILS') d.open = true; }
      scrollPin(cd, 'start');   // 1114:路上上面的卡变高(图后到)也落在这张卡顶(见 scrollPin)
      cd.classList.add('fsx-flash'); setTimeout(function () { cd.classList.remove('fsx-flash'); }, 1600);
    }
    function ageTag(c, el) {   // 1117 挂了多久:点进卡的行在说明后面带一枚小字(没有挂出时间 / 在将来 ⇒ 不加)
      var s = cardAge(stampMs(el && el.getAttribute ? el.getAttribute('data-since') : ''), now);
      if (!s) return;
      var sp = document.createElement('span'); sp.classList.add('fsx-age'); sp.textContent = s; c.appendChild(sp);
    }
    function line(it, meta, tone, sub, go) {
      if (!it.ownSummary && !it.youIdle && it.f && it.f.open && it.r && it.r.getAttribute) { var ps = projSub(it.r.getAttribute('data-ack') || ''); if (ps) sub = ps; }   // 1110 子线投影:只放一句「子线·X:现状」,不列子项
      var a = document.createElement('a'); a.classList.add('fsx-row'); a.href = '#' + (it.r.id || ''); a.fsIt = it;   // 1203 首屏分栏(fsCols)按这一行重画
      a.addEventListener('click', function (ev) { ev.preventDefault(); (go || jumpToRow)(it.r); });
      var t = document.createElement('span'); t.classList.add('fsx-t'); t.textContent = it.title || rowTitleText(it.r); a.title = t.textContent; a.appendChild(t);
      if (it.tag) { var tg = document.createElement('span'); tg.classList.add('fsx-tag-accept'); tg.textContent = it.tag; t.insertBefore(tg, t.firstChild); }   // 1114 第 3 步:验收件行首「待验收」
      var c = document.createElement('span'); c.classList.add('fsx-meta');
      if (tone === 'red') c.classList.add('fsx-m-red'); else if (tone === 'amber') c.classList.add('fsx-m-amber');
      else if (tone === 'teal') c.classList.add('fsx-m-teal'); else if (tone === 'green') c.classList.add('fsx-m-green');
      c.textContent = it.postponed ? [meta, it.postponed].filter(Boolean).join(' · ') : meta; a.appendChild(c);
      try { if (go === goCard && !it.noAge) ageTag(c, it.r); } catch (e) {}   // 1117 挂了多久(首屏「要你做的」里没写等了多久的行;验收 / 回答 / 想不做那几行自己带「已等你 …」,见 acceptLine)
      if (sub) { var s = document.createElement('span'); s.classList.add('fsx-sub'); var pp = it.r && PROJ_ROWS[it.r.getAttribute('data-ack') || '']; if (pp && pp.stall && pp.stall.n) s.classList.add('fsx-child-stall'); s.textContent = sub; a.appendChild(s); }
      return a;
    }
    function block(key, n, head, note, lines, empty, tone, hot, itemCount) {
      var b = document.createElement('section'); b.classList.add('fsx-blk'); b.id = HOST + '-' + key;
      if (tone === 'red') b.classList.add('fsx-red'); else if (tone === 'amber') b.classList.add('fsx-amber');
      else if (tone === 'teal') b.classList.add('fsx-teal'); else b.classList.add('fsx-green');
      if (!lines.length) b.classList.add('fsx-zero'); if (hot) b.classList.add('fsx-hot');
      var h = document.createElement('div'); h.classList.add('fsx-h');
      // 普通块按清单条数显示，分组块传入组内的真卡件数。
      if (n !== lines.length && window.console && console.warn) console.warn('[fsx] ' + key + ' 块头的数 ' + n + ' 和清单 ' + lines.length + ' 条对不上');
      var nb = document.createElement('b'); nb.classList.add('fsx-num'); nb.textContent = itemCount == null ? lines.length : itemCount; h.appendChild(nb);
      var ht = document.createElement('div'); ht.classList.add('fsx-ht');
      var hs = document.createElement('strong'); hs.textContent = head; ht.appendChild(hs);
      var hn = document.createElement('small'); hn.textContent = note; ht.appendChild(hn);
      h.appendChild(ht); b.appendChild(h);
      if (!lines.length) { var e = document.createElement('div'); e.classList.add('fsx-empty'); e.textContent = empty; b.appendChild(e); return b; }
      var list = document.createElement('div'); list.classList.add('fsx-list');
      var show = itemCount == null || key === 'you' ? (key === 'you' ? FS_SHOW_YOU : FS_SHOW) : lines.length;   // 1114:「要你做的」露 6 件,见 FS_SHOW_YOU
      lines.forEach(function (x, i) {
        if (i >= show) x.classList.add('fsx-over');
        list.appendChild(x);
      });
      b.appendChild(list);
      if (lines.length > show) {
        var more = document.createElement('button'); more.type = 'button'; more.classList.add('fsx-more');
        var setOpen = function (o) {
          if (o) b.classList.add('fsx-open'); else b.classList.remove('fsx-open');
          more.textContent = o ? '收起' : '再看 ' + (lines.length - show) + ' 件';
          more.setAttribute('aria-expanded', o ? 'true' : 'false');
        };
        setOpen(fsOpenGet(key));
        more.addEventListener('click', function (ev) { ev.preventDefault(); var o = !b.classList.contains('fsx-open'); setOpen(o); fsOpenSet(key, o); });
        b.appendChild(more);
      }
      return b;
    }
    function ago(mv) { return mv.t === null ? '没记过上次动的时间' : '上次动 ' + movedLabel(mv); }
    // 1110:整块收成一行 —— 只露区头,点区头才展开,展开时全列出来(不再分「前 3 件 / 再看 N 件」)。
    //   开着的状态只记 30 分钟:页面会自己刷新,别让他读到一半合上;过了自己收回,不会一直摊着。存不了(内置浏览器 / 隐私模式)就只记在内存里。
    //   未验证: 30 分钟(18e5 毫秒)是估的,没有实测依据;11-16 周复查看有没有「读到一半合上」或「一直摊着」的反馈再调。
    var FOLD_MS = 18e5, foldMem = paintFirstScreen.foldMem || (paintFirstScreen.foldMem = {});
    function foldGet(k) {
      var t = foldMem[k] || 0;
      try { t = Math.max(t, parseInt(localStorage.getItem(OPEN_K + 'fold|' + k), 10) || 0); } catch (e) {}
      return now - t < FOLD_MS;
    }
    function foldSet(k, o) {
      foldMem[k] = o ? Date.now() : 0;
      try { if (o) localStorage.setItem(OPEN_K + 'fold|' + k, String(foldMem[k])); else localStorage.removeItem(OPEN_K + 'fold|' + k); } catch (e) {}
    }
    function foldBlock(b, key, n) {
      b.classList.add('fsx-fold');
      var e = b.querySelector('.fsx-empty'); if (e) e.remove();
      var m = b.querySelector('.fsx-more'); if (m) m.remove();
      b.querySelectorAll('.fsx-over').forEach(function (x) { x.classList.remove('fsx-over'); });
      var h = b.querySelector('.fsx-h'), note = b.querySelector('.fsx-ht small');
      if (!n) { note.textContent = ''; b.classList.remove('fsx-open'); return b; }
      h.setAttribute('role', 'button'); h.tabIndex = 0;
      var setOpen = function (o) {
        if (o) b.classList.add('fsx-open'); else b.classList.remove('fsx-open');
        note.textContent = o ? '点一下收起 ▴' : '点开才展开 ▸';
        h.setAttribute('aria-expanded', o ? 'true' : 'false');
      };
      setOpen(foldGet(key));
      var flip = function (ev) { ev.preventDefault(); var o = !b.classList.contains('fsx-open'); setOpen(o); foldSet(key, o); };
      h.addEventListener('click', flip);
      h.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') flip(ev); });
      return b;
    }
    // 依据: 负责人 11-13 定稿图:等一天标黄、三天标红。
    var ACCEPT_AMBER_HOURS = 24, ACCEPT_RED_HOURS = 72;
    // ⭐ 1113 晚负责人:「要你做的里面……点任何一个事项,它都会跳到底下要你做的一个具体的卡里面去。那你这个验收为什么不做同样的机制呢?」
    //   ⇒ 首屏「待你验收」和「要你做的」同一套:一行一件(事名 + 等了多久),点一下跳到下面「要你的」里那张完整的验收卡,
    //   细节、图、通过 / 不通过、写差什么都在那张卡上(空间大)。首屏不再就地展开、不放按钮。
    function acceptLine(cd) {
      // 依据: 状态板线 11-17 二轮返工单第 1 条(看过 demo 后定):不满 48 小时写「已等你 N 小时」,满 48 小时写「已等你 N 天」、按满 24 小时取整(71 小时 = 2 天)—— 「已等你 126 小时」读不出是几天
      var ACCEPT_DAY_HOURS = 48;
      var q = cd.querySelector('h2.q');
      var name = (q ? q.textContent : '').replace(/\s*做好了,验收通过吗[?？]\s*$/, '').replace(/\s*[(（][^)）]*$/, '').trim();
      var at = stampMs(cd.getAttribute('data-since')), hours = at === null ? null : Math.max(0, (now - at) / 36e5);
      var tone = hours !== null && hours >= ACCEPT_RED_HOURS ? 'red' : hours !== null && hours >= ACCEPT_AMBER_HOURS ? 'amber' : '';
      var lineName = cd.getAttribute('data-proj-from') || '';
      var isDrop = cd.getAttribute('data-drop') === '1';   // 1115 sw-drop:「不做了,同意吗」卡同一套首屏行,字样换成「想不做」
      var isAsked = !isDrop && cd.getAttribute('data-asked') === '1';   // 1117 提问行的回答卡:行首「你问的」,点进去看回答
      var meta = (lineName ? lineName + ' · ' : '') + (hours === null ? '' : hours < 1 ? '刚交来 · ' : hours >= ACCEPT_DAY_HOURS ? '已等你 ' + Math.floor(hours / 24) + ' 天 · ' : '已等你 ' + Math.floor(hours) + ' 小时 · ') + (isDrop ? '去定 ↓' : isAsked ? '去看回答 ↓' : '去验收 ↓');
      var it0 = { r: cd, title: name || '(这张验收卡没写事名)', tag: isDrop ? '建议不做,等你点头' : '待验收' };
      if (isAsked) it0.tag = '你问的';
      it0.noAge = true;   // 1117 二轮(状态板线返工单第 1 条):这一行自己写着「已等你 … / 刚交来」,再加「· 5 天前」是同一件事说两遍 ⇒ 不加挂了多久
      var ln = line(it0, meta, tone, null, goCard);
      ln.classList.add('fsx-accept-line');
      return projTag(ln, cd);
    }
    function yoursLine(cd) {
      var q = cd.querySelector('h2.q');
      var ln = line({ r: cd, title: q ? (q.textContent || '').replace(/\s+/g, ' ').trim() : '(这张卡没写问题)' }, '去回答 ↓', 'red', null, goCard); return projTag(ln, cd);
    }
    // ⭐ 1114 第 3 步:一块装两种行 —— 验收件 = acceptLine(事名 + 等了多久,行首「待验收」),普通件 = yoursLine;块头的数由 block 按清单现算
    //   1205/1212:同一条线所有可合待验收卡 ≥3 张合成一张组卡(见 accGroups),首屏只出一行「<线名> 这批 N 件改动等你验收」,点了跳到组卡;全板 ≥4 张时加板级横条。
    var accG = { byCard: new Map(), list: [], passable: [] };
    // 按含已答的卡分组:他答了一张,组卡不能散(散了正在点的那张会跳走)
    // typeof:board.py 自检只切出 paintFirstScreen 这一段放进 node 假 DOM 画,上面的 acc* 助手不在那段里 ⇒ 没有就照旧单张(组卡由 kit.test.js 浏览器用例管)。
    //   否过:把助手挪进 paintFirstScreen —— ACC_GRP_SIG 要跨重画留着,挪进去每次重画都清零、每次都重排卡,他打字的补充框会丢焦点。
    if (typeof accGroups === 'function') try { accG = accGroups(YOURS_ORDER.filter(function (cd) { return !isYoursPlaceholder(cd); }), now); accGroupDom(accG); accBoardBar(accG); } catch (e) { try { console.warn('accGroups', e); } catch (_) {} }
    var chaseG = { byCard: new Map(), list: [], withdrawn: new Set() };
    if (typeof chaseGroups === 'function') try { chaseG = chaseGroups(YOURS_ORDER.filter(function (cd) { return !isYoursPlaceholder(cd); }), now); chaseGroupDom(chaseG); } catch (e) { try { console.warn('chaseGroups', e); } catch (_) {} }
    // 先照旧一张卡一行(按卡数,不按行数 —— 1116 定的),再把同一批的几行换成一行组卡行;没有组 ⇒ 与改前逐行相同。
    var fsDraftCount = 0, fsQueuedCount = 0;
    var perCard = yoursShown.map(function (cd) {
      var ln = cd.getAttribute('data-accept') === '1' ? acceptLine(cd) : yoursLine(cd);
      var ackId = cd.getAttribute('data-ack') || '';
      var m = ln.querySelector('.fsx-meta');
      if (cd.classList.contains('ans-done')) {
        ln.classList.add('fsx-row-sent');
        var ansRec = (typeof ANS === 'object' && ANS && ackId) ? ANS[ackId] : null;
        var stg = typeof ansSentStage === 'function' ? ansSentStage(ansRec) : (ansRec && ansRec.copied ? 'copied' : 'sent');
        if (m) {
          m.classList.remove('fsx-m-red', 'fsx-m-amber', 'fsx-m-teal', 'fsx-m-green');
          if (stg === 'replied') { m.classList.add('fsx-m-green'); m.textContent = '已有回复'; }
          else if (stg === 'copied') { m.classList.add('fsx-m-green'); m.textContent = '已接手'; }
          else { m.classList.add('fsx-m-teal'); m.textContent = '已发送·未接手'; }
        }
      } else if (cd.classList.contains('ans-queued')) {
        fsQueuedCount++;
        if (m) { m.classList.remove('fsx-m-red', 'fsx-m-teal', 'fsx-m-green'); m.classList.add('fsx-m-amber'); m.textContent = '旧待发（未发送）'; }
      } else if (cd.classList.contains('ans-draft')) {
        fsDraftCount++;
        if (m) { m.classList.remove('fsx-m-red', 'fsx-m-teal', 'fsx-m-green'); m.classList.add('fsx-m-amber'); m.textContent = '草稿未发（未发送）'; }
      }
      return ln;
    });
    var b1Lines = [];
    yoursShown.forEach(function (cd, i) {
      if (chaseG.withdrawn && chaseG.withdrawn.has(cd)) return;
      var g = accG.byCard.get(cd);
      if (g) { if (!g.lined) { g.lined = true; b1Lines.push(accGroupLine(g, g.cards.filter(function (c) { return yoursLive.indexOf(c) >= 0; }).length)); } return; }
      var cg = chaseG.byCard.get(cd);
      if (cg) { if (!cg.lined) { cg.lined = true; var clive = cg.cards.filter(function (c) { return yoursLive.indexOf(c) >= 0; }).length; b1Lines.push(line({ r: cg.host, title: cg.title + (clive < cg.cards.length ? '(还剩 ' + clive + ' 条)' : ''), tag: '催人提醒', noAge: true }, '逐条处理 ↓', 'amber', null, goCard)); } return; }
      b1Lines.push(perCard[i]);
    });
    var accPassLive = (accG.passable || []).filter(function (cd) { return yoursLive.indexOf(cd) >= 0; }).length;
    var accAllMin = typeof ACC_ALL_MIN === 'number' ? ACC_ALL_MIN : 4;
    var b1Note = ((accG.passable || []).length >= accAllMin && accPassLive > 0)
      ? '拍板、动手或验收;' + accPassLive + ' 件验收可一键全过'
      : '拍板、动手或验收;点一件跳到那张卡';
    if (fsDraftCount) b1Note += ' · 草稿未发 ' + fsDraftCount + ' 件';
    if (fsQueuedCount) b1Note += ' · 旧待发 ' + fsQueuedCount + ' 件（单列待发）';
    var b1 = block('you', b1Lines.length, '要你做的', b1Note,
      b1Lines, '此刻没有要你做的。', 'red', nYours > 0, nYours);
    if (!b1Lines.length) b1.hidden = true;
    function accGroupLine(g, live) {   // live = 这批里还没答的张数;答了一部分 ⇒ 标题后写「还剩 N 件」
      var hours = Math.max(0, (now - g.first) / 36e5);
      var tone = hours >= ACCEPT_RED_HOURS ? 'red' : hours >= ACCEPT_AMBER_HOURS ? 'amber' : '';
      var meta = (hours < 1 ? '刚交来 · ' : hours >= 48 ? '已等你 ' + Math.floor(hours / 24) + ' 天 · ' : '已等你 ' + Math.floor(hours) + ' 小时 · ') + '去验收 ↓';
      var ln = line({ r: g.host, title: g.title + (live < g.cards.length ? '(还剩 ' + live + ' 件没答)' : ''), tag: '待验收', noAge: true }, meta, tone, null, goCard);
      ln.classList.add('fsx-accept-line');
      return ln;
    }
    // ⭐ 1120 卡着按在等谁合成一行(见 stuckWho):≥2 件等同一个人 / 同一条线 ⇒ 一行,排在其中第一件原来的位置;点开列每一件(开着的状态同块底折叠只记 30 分钟)。
    //   最久 N 天 = 组里最早一件从 data-wait-first / data-fp0(取早的)到今天;上次追 = 追过(data-chase-n ≥1)的那几件 data-wait-since 最晚的那天(--chase 会把它重置到追的那一刻)。
    function noticeGroup(r) {
      if (!/^ntc-[0-9a-f]{6,}(?:-[0-9]+)?$/.test(r.getAttribute('data-ack') || '')) return null;
      var title = rowTitleText(r).replace(/\s*(?:[·｜|]\s*)?第\s*[0-9]+\s*次报\s*$/, '').trim();
      return title ? { key: JSON.stringify([r.getAttribute('data-work-source') || '', title]), title: title } : null;
    }
    function stuckGroupLines(its, category) {
      var by = new Map(), seen = new Set(), out = [];
      its.forEach(function (x) {
        var n = x.notice = noticeGroup(x.it.r);
        var w = x.who = x.it.chainWait ? '' : stuckWhoOf(x.it.r, x.it.f);
        x.key = n ? n.key : w && 'who|' + w;
        if (x.key) {
          if (!by.has(x.key)) by.set(x.key, []);
          by.get(x.key).push(x);
        }
      });
      its.forEach(function (x) {
        var w = x.key;
        if (!w || by.get(w).length < 2) { out.push(x.el); return; }
        if (seen.has(w)) return;
        seen.add(w);
        var xs = by.get(w);
        var title = x.notice ? x.notice.title + ' · ' + xs.length + ' 条提醒' : '等' + x.who + ' ' + xs.length + ' 件';
        out.push(stuckGroupLine(category + '|' + w, title, xs));
      });
      return out;
    }
    function stuckGroupLine(key, title, xs) {
      var oldest = null, chased = null;
      xs.forEach(function (x) {
        var r = x.it.r, t = wOldest(r);
        if (t !== null && (oldest === null || t < oldest)) oldest = t;
        var cs = (parseInt(r.getAttribute('data-chase-n') || '0', 10) || 0) > 0 ? stampMs(r.getAttribute('data-wait-since')) : null;
        if (cs !== null && (chased === null || cs > chased)) chased = cs;
      });
      var md = function (t) { var d = new Date(t); return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); };
      var meta = (oldest !== null ? '最久 ' + Math.max(0, Math.floor((now - oldest) / 864e5)) + ' 天' : '') + (chased !== null ? (oldest !== null ? ' · ' : '') + '上次追 ' + md(chased) : '');
      var g = document.createElement('div'), l = document.createElement('div');
      g.classList.add('fsx-grp'); l.classList.add('fsx-grp-l');
      var head = line({ r: xs[0].it.r, title: title }, meta, xs.some(function (x) { return x.it.hot; }) ? 'red' : 'amber', null,
        function () { var o = !g.classList.contains('fsx-grp-open'); set(o); foldSet(key, o); });
      head.classList.add('fsx-grp-h'); head.setAttribute('href', '#'); head.setAttribute('role', 'button');   // href 只留「#」:页面上「跳到那一行会先打开台账」那个监听不碰它
      var mEl = head.children[1];
      var set = function (o) {
        if (o) g.classList.add('fsx-grp-open'); else g.classList.remove('fsx-grp-open');
        mEl.textContent = meta + (meta ? ' ' : '') + (o ? '▴' : '▸'); head.setAttribute('aria-expanded', o ? 'true' : 'false');
      };
      xs.forEach(function (x) { l.appendChild(x.el); });
      g.appendChild(head); g.appendChild(l); set(foldGet(key));
      return g;
    }
    obs.sort(function (a, b) { return (a.f.eta || 9e15) - (b.f.eta || 9e15); });   // 1117 J6:日子近的在前
    function waitLine(it, meta, tone, sub) {
      it.ownSummary = true;
      return { it: it, el: line(it, wMeta([meta, it.origin].filter(Boolean).join(' · ')), tone, sub) };
    }
    function waitCategory(it) {
      var wf = it.f.waitFor;
      if (namedWaitPlatform(wf) || genericWaitPlatform(wf)) return 'platform';
      if (it.chat || stuckWhoOf(it.r, it.f)) return 'people';
      return 'other';
    }
    var bins = { people: [], platform: [], other: [], queue: [] };
    idle.forEach(function (it) {
      bins.other.push(waitLine(it, it.chip + ' · ' + ago(rowMovedAt(it.r)), 'red', fsFirst(it.f.why)));
    });
    waiting.forEach(function (it) {
      bins[waitCategory(it)].push(waitLine(it, it.chip, it.hot ? 'red' : 'amber',
        it.late || it.youIdle ? '' : (it.sub || fsFirst(it.f.why || it.f.act))));
    });
    queued.forEach(function (it) {
      bins.queue.push(waitLine(it, it.chip, it.hot ? 'red' : 'teal', fsFirst(it.f.why)));
    });
    var categories = [['people', '等人（可催）'], ['platform', '等平台'], ['other', '待处理'], ['queue', '排在本线后（前一件卡着）']];
    // ⭐ 1201 负责人打回「分行分组一塌糊涂、看不清」:真卡着按组重排 —— 分组规则不变,只改呈现(B 版:每组一行、点开看)。
    //   块头和各组按件计数。一个人等着回四件时，算四件。
    function wMeta(s) { s = String(s || '').replace(/^在等\s*(?:等\s*)?/, '等'); return /^在等|^等/.test(String(s)) ? s.replace(/^等\s*/, '等').replace(/^等(?=[A-Za-z0-9])/, '等 ') : s; }
    function wOldest(r) {
      var decision = classified && classified[r.getAttribute('data-ack')];
      if (decision && decision.length > 4) return stampMs(decision[4]);
      var ts = [stampMs(r.getAttribute('data-wait-first')), stampMs(r.getAttribute('data-fp0'))].filter(function (t) { return t !== null; });
      return ts.length ? Math.min.apply(null, ts) : null;
    }
    var WT = { people: 'fsx-wt-amber', platform: 'fsx-wt-teal', other: 'fsx-wt-red', queue: 'fsx-wt-gray' };
    var wCats = categories.map(function (c) {
      var xs = bins[c[0]], lines = stuckGroupLines(xs, c[0]), old = null, hot = false, who = new Map();
      xs.forEach(function (x) {
        var t = wOldest(x.it.r); if (t !== null && (old === null || t < old)) old = t;
        var isIdle = idle.indexOf(x.it) >= 0;
        if (x.it.hot || isIdle) hot = true;
        var w;
        if (c[0] === 'other') {
          w = isIdle ? '没写在等谁' : rowTitleText(x.it.r).replace(/^(?:\d{2}-\d{2}\s+)?(?:你说[:：]\s*)?/, '').replace(/\s*[（(]\d{2}-\d{2}[）)]$/, '');
        } else {
          w = x.who || stuckWho(x.it.f.waitFor) || '';
          var qm = c[0] === 'queue' && String(x.it.chip || '').match(/「(?:你说[:：])?([^」]*)」/);
          if (qm) w = '跟在「' + qm[1] + '」后面';
          else if (!w || w === '平台') w = wMeta(String(x.it.chip || '').split(' · ')[0]).replace(/^等\s*/, '');
        }
        who.set(w, (who.get(w) || 0) + 1);
      });
      return { key: c[0], label: c[1], toneClass: WT[c[0]], lines: lines, n: xs.length,
        days: old === null ? null : Math.max(0, Math.floor((now - old) / 864e5)), hot: hot,
        who: Array.from(who.entries()).sort(function (a, b) { return b[1] - a[1]; }) };
    }).filter(function (c) { return c.n; });
    var nItems = wCats.reduce(function (s, c) { return s + (c.key === 'queue' ? 0 : c.n); }, 0);
    var nStuck = classified ? nItems : wCats.reduce(function (s, c) { return s + (c.key === 'queue' ? 0 : c.lines.length); }, 0);   // 台账沿用合并后的条数
    function wEl(tag, cls, txt) { var e = document.createElement(tag); if (cls) cls.split(' ').forEach(function (k) { e.classList.add(k); }); if (txt !== undefined) e.textContent = txt; return e; }
    function wWho(c) { return c.who.map(function (p) { return p[1] > 1 || p[0] === '没写在等谁' ? p[0] + ' ' + p[1] + ' 件' : p[0]; }).join(' · '); }
    function renderWaitGroup(c) {
      var g = wEl('div', 'fsx-wg ' + c.toneClass), h = wEl('button', 'fsx-wg-h'), l = wEl('div', 'fsx-wg-l');
      h.type = 'button';
      h.appendChild(wEl('b', 'fsx-wg-n', c.n));
      var mid = wEl('span', 'fsx-wg-t'); mid.appendChild(wEl('strong', '', c.label)); mid.appendChild(wEl('small', '', wWho(c))); h.appendChild(mid);
      var caption = c.caption || (c.days !== null ? '最久 ' + c.days + ' 天' : '');
      var age = wEl('span', 'fsx-wg-age' + (c.hot ? ' fsx-wg-hot' : ''), caption); h.appendChild(age);
      var car = wEl('span', 'fsx-wg-car'); h.appendChild(car);
      c.lines.forEach(function (x) { l.appendChild(x); });
      var st = function (o) { if (o) g.classList.add('fsx-wg-open'); else g.classList.remove('fsx-wg-open'); car.textContent = o ? '▴' : '▸'; h.setAttribute('aria-expanded', o ? 'true' : 'false'); };
      st(foldGet('wg|' + c.key));
      h.addEventListener('click', function (ev) { ev.preventDefault(); var o = !g.classList.contains('fsx-wg-open'); st(o); foldSet('wg|' + c.key, o); });
      g.appendChild(h); g.appendChild(l); return g;
    }
    var waitGroups = wCats.map(renderWaitGroup);
    var byWho = new Map();
    external.forEach(function (it) {
      if (!byWho.has(it.who)) byWho.set(it.who, []);
      byWho.get(it.who).push(it);
    });
    var externalGroups = Array.from(byWho, function (entry) {
      var who = entry[0], items = entry[1];
      var earliest = items.map(function (it) { return it.chaseOn; }).filter(Boolean).sort()[0];
      return {key: 'external|' + who, label: who === '其它' ? who : '等 ' + who, toneClass: 'fsx-wt-teal', n: items.length,
        days: null, caption: earliest ? '最早 ' + earliest.slice(5) + ' 追问' : '追问日待定', who: [],
        lines: items.map(function (it) {
          return line(it, [it.chaseOn ? it.chaseOn.slice(5) + ' 追问' : '', it.origin].filter(Boolean).join(' · '), 'teal', fsFirst(it.f.why));
        })};
    }).sort(function (a, b) { return a.caption.localeCompare(b.caption); }).map(renderWaitGroup);
    var bExternal = externalGroups.length ? block('external', externalGroups.length, '在等别人 ' + external.length + ' 件',
      '', externalGroups, '', 'teal', false, external.length) : null;
    if (bExternal) bExternal.classList.add('fsx-external');
    var b3 = block('wait', waitGroups.length, '真卡着 ' + nItems + ' 件' + (obs.length ? ' · 观察中 ' + obs.length : ''),
      waitGroups.length ? '点一组展开看每件' : '', waitGroups, obs.length ? '没有真卡着的事。' : '没有卡着的事。', classified && nItems ? 'red' : 'amber',
      idle.length > 0 || waiting.some(function (it) { return it.chat || it.chase || it.escalation; }), nItems);
    if (waitGroups.length) b3.classList.add('fsx-wnew');
    if (obs.length) {   // ⭐ 1117 J6:观察中的折在块底一句,点开才列;不标红(开着的状态同「定了日子、到时再看的」只记 30 分钟)
      var ofd = document.createElement('div'); ofd.classList.add('fsx-wfold');
      var oh = document.createElement('button'); oh.type = 'button'; oh.classList.add('fsx-wfold-h');
      var ol = document.createElement('div'); ol.classList.add('fsx-wfold-l');
      obs.forEach(function (it) { ol.appendChild(line(it, it.chip, 'teal', fsFirst(it.f.why))); });
      var oSet = function (o) {
        if (o) ofd.classList.add('fsx-wfold-open'); else ofd.classList.remove('fsx-wfold-open');
        oh.textContent = obs.length + ' 件修完了、等到点自动核 ' + (o ? '▴' : '▸'); oh.setAttribute('aria-expanded', o ? 'true' : 'false');
      };
      oSet(foldGet('obs'));
      oh.addEventListener('click', function (ev) { ev.preventDefault(); var o = !ofd.classList.contains('fsx-wfold-open'); oSet(o); foldSet('obs', o); });
      ofd.appendChild(oh); ofd.appendChild(ol); b3.appendChild(ofd);
    }
    // ⭐ 1110 负责人(在示例-基建板上问:「为什么有这么多事情？25 个在推进的，10 个卡着的」;示例业务三条线自查后报给状态板线 #d5a9 / #7f3e / #a169):
    //   「在推进的」原来 = 在做的 + 定了日子到时再看的,数字读起来像 25 件都有人在动,其实一多半只是盯着日子。
    //   ⇒ 块头的数只数此刻真在动的;定了日子、到时再看的收成块底一行,点开才列(开着的状态同样只记 30 分钟)。
    //   盯的日子已经过了、今天到期、或压根没写盯到哪天的,不收 —— 那几件是要人管的,照旧红字露在上面。
    var watchHot = watch.filter(function (it) { return it.hot; }), watchCalm = watch.filter(function (it) { return !it.hot; });
    var b4 = block('doing', doing.length + watchHot.length, '在推进的', (watchHot.length ? '此刻真在动的,和盯的日子到了的' : '此刻真在动的') + (doing.some(function (it) { return it.pending; }) ? ' · 含本线待处理' : ''),
      doing.map(function (it) { return line(it, (it.progress || it.pending ? (it.chip || '待处理') + ' · ' : '') + (it.pj ? '子线在做 · ' : '') + ago(it.mv) + (BALL_HIS[it.f.you || ''] ? ' · 也等你' : '') + (it.due ? ' · ' + todayDelivery(it.r, it.f) : ''), it.due ? 'red' : 'teal', fsFirst(it.f.why)); })
        .concat(watchHot.map(function (it) { return line(it, it.chip, 'red', fsFirst(it.f.why)); })),
      watchCalm.length ? '此刻没有正在动的事。' : '此刻没有在推进、也没有定了日子再做的事。', 'teal', false);
    if (watchCalm.length) {
      var wf = document.createElement('div'); wf.classList.add('fsx-wfold');
      var wh = document.createElement('button'); wh.type = 'button'; wh.classList.add('fsx-wfold-h');
      var wl = document.createElement('div'); wl.classList.add('fsx-wfold-l');
      watchCalm.forEach(function (it) { wl.appendChild(line(it, it.chip, 'teal', fsFirst(it.f.why))); });
      var wSet = function (o) {
        if (o) wf.classList.add('fsx-wfold-open'); else wf.classList.remove('fsx-wfold-open');
        wh.textContent = '定了日子、到时再看的 ' + watchCalm.length + ' 件 ' + (o ? '▴' : '▸'); wh.setAttribute('aria-expanded', o ? 'true' : 'false');
      };
      wSet(foldGet('watch'));
      wh.addEventListener('click', function (ev) { ev.preventDefault(); var o = !wf.classList.contains('fsx-wfold-open'); wSet(o); foldSet('watch', o); });
      wf.appendChild(wh); wf.appendChild(wl); b4.appendChild(wf);
    }
    var grid = document.createElement('div'); grid.id = HOST; grid.classList.add('fsx-grid');
    // 1110 起:左列 = ① 要你做的 + ③ 卡着的 + ② 做完的(一行),右列 = ④ 在推进的;两列各自往下排;窄屏叠成一列。
    //   没做完的三块仍然开板不滚动就看得到(1021 的要求没变)。暂停的线照旧排法(③④ 收着,右列只放那一行做完的)。
    // 1110 之前:左列 = 还没做完的(① + ③ + ④),右列 = ② 做完的(常十来件,占掉首屏右半边)
    // ⭐ 1021 负责人:「在推进的」原来排在右列「做完的」(常十来件)下面,得往下滚才看得到 ⇒ 没做完的全放左列,开板不滚动就能数清
    // ⭐ 1105 负责人(卡 ask-536129fc):「一段时间以后没有动的事项……作为一个类似于一个暂停状态好了。就哪天重开,我们再把它拉回来」
    //   有没做完的行、且所有行最近一次动距今 14 天以上 ⇒ 这条线算暂停(与 board.py `_board_paused` 同一规则,现算不存状态):
    //   「卡着的」「在推进的」收起来,只留一句;点一下还能看。「要你做的」照常露着。
    var bp = null, nOpen = pz ? pz.open : 0;
    if (paused) {
      bp = document.createElement('section'); bp.classList.add('fsx-paused');
      var pt = document.createElement('div'); pt.textContent = '⏸ ' + '这条线暂停了' + ':' + (pz.days === null ? '很久' : pz.days + ' 天') + '没动,还挂着 ' + nOpen + ' 件。过期和没核先不报,哪天重开会逐条拉回来。';
      bp.appendChild(pt);
      var pb = document.createElement('button'); pb.type = 'button'; pb.classList.add('fsx-more'); pb.textContent = '看这 ' + nOpen + ' 件';
      var pOn = false, pSet = function () { [b3, bExternal, b4].filter(Boolean).forEach(function (x) { if (pOn) x.classList.remove('fsx-paused-off'); else x.classList.add('fsx-paused-off'); }); pb.textContent = pOn ? '收起' : '看这 ' + nOpen + ' 件'; };
      pb.addEventListener('click', function (ev) { ev.preventDefault(); pOn = !pOn; pSet(); });
      bp.appendChild(pb); pSet();
    }
    (paused ? [[b1, bp, b3, bExternal, b4], []] : [[b1, b3, bExternal], [b4]]).forEach(function (pair) { var col = document.createElement('div'); col.classList.add('fsx-col'); pair.filter(Boolean).forEach(function (x) { col.appendChild(x); }); grid.appendChild(col); });
    // 12-08 冷读：沿用后端两小时判定，红条和进展摘要共用同一件数。
    // 否过「你问的还没回答」：冷读会以为他欠别人回答，改为「还没给你答案」。
    var unansweredData = waitStamp && waitStamp.getAttribute('data-unanswered-questions');
    var unanswered = unansweredData ? JSON.parse(unansweredData) : [];
    // 待确认停做时，接下来要选的是卡上的去留。
    var dropRows = new Set();
    openCards.forEach(function (card) {
      if (card.getAttribute('data-drop') !== '1') return;
      (card.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (id) { dropRows.add(id); });
      card.querySelectorAll('a[href^="#row-"]').forEach(function (link) { dropRows.add(link.getAttribute('href').slice(5)); });
    });
    var missing = Array.isArray(unanswered) ? rows.filter(function (r) {
      var id = r.getAttribute('data-ack');
      return unanswered.includes(id) && !dropRows.has(id);
    }) : [];
    if (typeof fsCols === 'function') try {
      fsCols(grid, { now: now, classified: classified, b3: b3, bExternal: bExternal, b4: b4, obs: obs.length,
        b1: b1, paused: paused, fresh: fresh, nYours: nYours, unansweredCount: missing.length });
    } catch (e) { try { console.warn('fsCols', e); } catch (_) {} }   // 1203 首屏分栏,见 fsCols
    if (missing.length) {
      var answersDue = wEl('section', 'fsx-blk fsx-red');
      answersDue.id = HOST + '-unanswered';
      answersDue.style.gridColumn = '1 / -1';
      var answerTail = boardLineName('') ? ' · 不用你动手,这条线在补' : '';
      var shownAnswers = missing.slice(0, 3);
      if (missing.length > 1) {
        var summary = wEl('div', 'fsx-row');
        summary.appendChild(wEl('span', 'fsx-meta fsx-m-red', '你问的 ' + missing.length + ' 件过了 2 小时还没给你答案' + answerTail));
        answersDue.appendChild(summary);
      }
      shownAnswers.forEach(function (r) {
        var title = rowTitleText(r);
        var question = title.replace(/^(?:(?:\d{2}-\d{2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?你问\s*[:：]\s*|你\s+(?:\d{2}-\d{2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?问\s*[:：]?\s*|你问\s+)/i, '').trim() || title;
        var text = '「' + question + '」';
        if (missing.length === 1) {
          text = '你问的' + text + '过了 2 小时还没给你答案'
            + answerTail;
        }
        var alert = wEl('a', 'fsx-row');
        alert.href = '#' + r.id;
        alert.appendChild(wEl('span', 'fsx-meta fsx-m-red', text));
        alert.addEventListener('click', function (ev) { ev.preventDefault(); jumpToRow(r); });
        answersDue.appendChild(alert);
      });
      if (missing.length > shownAnswers.length) {
        var remaining = wEl('div', 'fsx-row');
        remaining.appendChild(wEl('span', 'fsx-meta', '另 ' + (missing.length - shownAnswers.length) + ' 件在下面'));
        answersDue.appendChild(remaining);
      }
      grid.insertBefore(answersDue, grid.firstChild);
    }
    wrap.insertBefore(grid, zq);

    var led = document.getElementById(LED);
    if (!led) {
      led = document.createElement('details'); led.id = LED; led.classList.add('fsx-ledger');
      led.appendChild(document.createElement('summary'));
      var stop = document.getElementById(['zone-', '排队中的活'].join(''));
      wrap.insertBefore(led, zy);
      for (var k = zy; k && k !== stop; ) { var nx = k.nextElementSibling; led.appendChild(k); k = nx; }
    }
    // ⭐ 1020 负责人:「下面的这个台账…你看看你觉得还有没有什么需要优化的地方…一切都是为了服务信息的获取效率」
    //   台账打开后第一行内容前叠着五层头(台账那一行 / 区头 + 图例 / 今天动过 / 卡头标签 / 卡标题)⇒ 只留台账那一行 + 筛选格 + 搜索。
    //   「今天动过」与首屏「做完的」「在推进的」重复;区头的图例在筛选格上已有。⛔ 只在页面上藏,源文件不动。
    //   区头和「今天动过」由 kit.css 按位置藏(「今天动过」会被后面重画,打类会被冲掉)
    var ledCards = Array.prototype.filter.call(led.querySelectorAll(':scope > .card'), function (c) { return !!c.querySelector('.crow'); });
    if (ledCards.length === 1) Array.prototype.forEach.call(ledCards[0].querySelectorAll(':scope > .body > .top, :scope > .ack'), function (e) { e.classList.add('fsx-trim'); });
    // ⭐ 1205 台账那一行改人话(负责人 12-04 23:5x:「在推进的有34项……就等于没有任何意义了」;rotfix-1205 记下「真卡着 0 · 观察中 3」也是他看不懂的那类数)。
    //   文案与 board.py selftest 对齐(rowfric-1205「台账文案」一节:三条断言改核总件数和做完件数)。
    //   ⛔ 否过:保留「真卡着 / 观察中 / 在推进」分项 —— 这几类首屏「其余 N 件」点开就是按它分开的块,台账这一行再列一遍只是一串他读不懂的数。
    led.querySelector('summary').textContent = '全部台账 ' + rows.length + ' 件，其中做完 ' + nDone + ' 件';
    document.body.classList.add('fsx-on');
  } catch (e) { try { console.warn('paintFirstScreen', e); } catch (_) {} } }
  // ⭐ 1116 等外部总时长(AI Harness #9b59):board.py 到点叫过「换一条路」、给行记 data-stall-due=<那天 YYYY-MM-DD>;次日起还在等外部
  //   (换了路 / 了结 / 换了等的对象时 board.py 会清掉 data-stall-due)⇒ 进「卡着的」标红「等了 N 个工作日没结果」。
  //   N = 从 data-wait-first(第一次开始等;没有退 data-wait-since,再没有退叫醒那天)到今天的工作日。⚠ 与 board.py `_stall_overdue` 同一规则,改一边必须改另一边。
  //   1117 tail-2:从 paintFirstScreen 里提到外层 —— 子线投影 projStall 也用它(子板上这种行要出现在父板)。
  function workdaysBetween(a, b) {
    var n = 0, d = new Date(a);
    for (var i = 0; i < 1000; i++) { d.setDate(d.getDate() + 1); if (d.getTime() > b) break; var w = d.getDay(); if (w !== 0 && w !== 6) n++; }
    return n;
  }
  function stallOverdue(r, nowMs) {
    var st = r.getAttribute('data-status') || '', wf = (r.getAttribute('data-wait-for') || '').trim();
    if (!wf || (st !== 'watch' && st !== 'blocked') || /^\s*日子\s*[:：]/.test(wf)) return null;
    var ys = r.getAttribute('data-you-src'), yr = ys === null ? r.getAttribute('data-you') : (ys === '' ? null : ys);
    if (st === 'blocked' && yr && yr !== 'wait') return null;
    if (st === 'watch' && yr && BALL_HIS[yr]) return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(r.getAttribute('data-stall-due') || ''); if (!m) return null;
    var due = new Date(+m[1], +m[2] - 1, +m[3]).getTime(), t = new Date(nowMs); t.setHours(0, 0, 0, 0);
    if (due >= t.getTime()) return null;
    var f0 = stampMs(r.getAttribute('data-wait-first')), s0 = f0 !== null ? f0 : stampMs(r.getAttribute('data-wait-since')), start = due;
    if (s0 !== null) { var sd = new Date(s0); sd.setHours(0, 0, 0, 0); start = sd.getTime(); }
    return Math.max(1, workdaysBetween(start, t.getTime()));
  }
  // ⭐ 1120 在等谁 开始
  // ⭐⭐ 1120 卡着按在等谁合成一行(负责人 11-20 19:23 在方案页 stuck-and-done-state-plan-1120 选「按在等谁合成一行」;
  //   复盘:示例-基建板头「21 个真卡着」里 9 件都在等同事甲回话,一件一行读着像全线卡死,他问是不是板腐烂了)。
  //   ⇒ 首屏「卡着的」里等同一个人 / 同一条线的 ≥2 件合成一行「等同事甲 9 件 · 最久 N 天 · 上次追 MM-DD ▸」,点开列每一件;块头的数按组算,小字写「共 N 件」。
  //   在等谁 = data-wait-for 开头的人名 / 线名(stuckWho):去掉开头的「等」,到标点 / 空格或一个动作字(回 / 补 / 改 / 做 / 给 / 的 / 在 …)为止;
  //   「日子:…」、带数字的、太长(没断开的一句话)、太短的都算取不出 ⇒ 不分组。球在他那边的 / 群里有新回复的不分组(各自那一行要他立刻看)。
  //   ⚠ 与 board.py `_stuck_who` / `_stuck_who_of` 同一规则,逐字一致(selftest 拿真板样例两端对答,并钉 WHO_STOP / WHO_PUNCT 两串逐字相同)。
  //   否过什么:⛔ 按人名表匹配 —— 新同事 / 新线名要人去维护表,漏一个就静默不分组;
  //     ⛔ 只用方案里列的那几个字断(回 / 补 / 改 / 做 / 确认 / 处理 / 给 / 的 / 在 / 签 / 发 / 下)—— 真板「同事甲上线公开合作补漏」「同事甲查他电脑上的…」断不出「同事甲」,补了查 / 上 等动作字;
  //     ⛔ 动作字在名字第一个字就断 —— 「示例-上架」「你在…」会断成空 / 断错,所以每段(「-」分段)第一个字不断。
  // 实测: 11-20 全机真板 data-wait-for 去重 70 条里,人名 / 线名最长是「示例-基建」5 字;8 字起都是没断开的一句话(「用户重新进入第三方授权…」)⇒ 上限 7
  var WHO_MAX = 7;
  var WHO_STOP = '回补改做给的在签发下上查答看把说定跑交收拿填传审测修换对核写问开登和跟再先还已要会能确处后按报';
  var WHO_PUNCT = ':：,，。.、;；()（）「」『』【】[]"\'“”‘’·/—!！?？<>《》#&+=|~';
  function namedWaitPlatform(wf) {
    var m = /^(?:等(?:待)?\s*)?(示例平台(?:\s*平台)?|阿里云)(?=$|[\s:：，、（(]|平台|审核|复核|恢复|限速|回|处)/i.exec(wf);
    return m ? (/^示例平台/i.test(m[1]) ? '示例平台 平台' : m[1]) : '';
  }
  function genericWaitPlatform(wf) {
    return /^(?:等(?:待)?\s*)?(?:平台|官方审核|系统审核)/.test(wf);
  }
  function stuckWho(wf) {
    var s = String(wf || '').trim();
    if (/^\s*日子\s*[:：]/.test(s)) return '';
    if (/^(?:等(?:待)?\s*)?(?:各条(?:工作线|线)?|各线|相关(?:人员?|方)|有关(?:人员?|方)|对方|大家|他们|她们|某人|别人|其他人|各方|各团队|排查暂缓|后续证据|用户(?=重新|回话|回复)|(?:新|旧)设计(?=接入|接进|上线))/.test(s)) return '';
    var platform = namedWaitPlatform(s);
    if (platform) return platform;
    s = s.replace(/^等(?:待)?\s*/, '');
    if (/^AI Harness(?=$|[\s:：])/i.test(s)) return 'AI Harness';
    var cs = Array.from(s), out = [], seg = 0;
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i];
      if (i >= 2 && (cs[i] === '找' || /^(?:帮忙|安排|装上|反查)$/.test(cs[i] + (cs[i + 1] || '')))) break;
      if (/\s/.test(c) || WHO_PUNCT.indexOf(c) >= 0) break;
      if (c === '-') { out.push(c); seg = out.length; continue; }
      if (out.length - seg >= 1 && WHO_STOP.indexOf(c) >= 0) break;
      out.push(c);
    }
    var w = out.join('').replace(/线$/, '').replace(/-+$/, ''), n = Array.from(w).length;
    if (!w || /[0-9]/.test(w) || n > WHO_MAX || n < (/^[\x00-\x7f]*$/.test(w) ? 3 : 2)) return '';
    return w;
  }
  var WHO_HIS = { decide: 1, 'do': 1, nudge: 1, stuck: 1 };
  function stuckWhoOf(r, f) {
    if (!f || !f.open || WHO_HIS[f.you || ''] || (r && r.getAttribute && r.getAttribute('data-chat-new'))) return '';
    return genericWaitPlatform(f.waitFor) && !namedWaitPlatform(f.waitFor) ? '' : stuckWho(f.waitFor);
  }
  // ⭐ 1120 在等谁 结束
  function deliveryWhat(r, f) {
    var say = f.why ? f.why.textContent : '';
    var next = lastNext(say);
    return (r.getAttribute('data-eta-what') || (next ? next[1].split(/\s*(?:[，,·]|\s)\s*要(?:不要)?你\s*[:：]/)[0] : '')).trim();
  }
  function todayDelivery(r, f) { return '今天交:' + (deliveryWhat(r, f) || '未写交付物'); }
  function observationUntil(f) { return '观察到 ' + (f.er || f.waitFor || '待填日期或条件'); }
  function postponeLabel(r) {
    var n = Number(r.getAttribute('data-eta-n'));
    return n > 0 ? '已顺延 ' + n + ' 次,原定 ' + (r.getAttribute('data-eta-original') || '未记录') : '';
  }
  // 台账收着的时候,页面里别处点「跳到那一行」(#row-… 的链接)也要能到:先把台账打开
  document.addEventListener('click', function (ev) { try {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null; if (!a) return;
    var id = decodeURIComponent((a.getAttribute('href') || '').slice(1)); if (!id) return;
    var tg = document.getElementById(id), led = document.getElementById(['fsx', 'ledger'].join('-'));
    if (tg && led && led.contains(tg) && !led.open) led.open = true;
  } catch (e) {} }, true);
  paintFirstScreen();
  // ⭐ 1020 负责人(板上答):「我基本上下来基本只看那个要你的这个块…首屏四块已经把事项都已经覆盖了的话…可以给它折叠起来…
  //   但是我有时会想知道…到底还有多少事情…还卡着」⇒ 「主线任务」「排队中的活」各收成一行,那一行直接写现状 / 件数,点开还是原样。
  //   ⛔ 只在页面上收,源文件不动(touch / lint / 别的函数照旧按原结构读)。
  // ⭐ 1208 冷读(只看截图):折起来那一行写「排队中的活 · 点开看 —— 点开看全集」,点开里面又一个大标题「排队中的活」,
  //   「队列为空」掉在框外 ⇒ ① 区头(标题 / 件数 / 写给 AI 的提示)只在折叠那一行说一次,折进去的区头不显示(kit.css .fold1 > .zone);
  //   ② 区头后面紧跟的空态(div.empty)一起收进折叠;区里只有空态 ⇒ 不折(区头下面直接一句空态);有内容又有空态、区头没件数 ⇒ 折叠那一行写空态那句。
  //   否过什么、为什么:⛔ 删掉区头元素 —— 目录条、跳转、touch 都按 #zone-排队中的活 找它(跳过去时 scrollPin 改滚到折叠那一行);
  //     ⛔ 空态留在框外 —— 折起来时它像是整块板的结论。
  function foldZone(name, label) {
    var z = document.getElementById('zone-' + name);
    if (!z || !z.parentNode || z.closest('details.fold1')) return;
    var kids = [], e = z.nextElementSibling;
    while (e && (e.tagName === 'ARTICLE' || (e.tagName === 'DETAILS' && !e.classList.contains('fsx-ledger')) || e.classList.contains('warnbox') || (e.tagName === 'DIV' && e.classList.contains('empty')))) { kids.push(e); e = e.nextElementSibling; }
    // 只有空态(或什么都没有)⇒ 不折:折起来那一行和点开后说的是同一句,点开什么也看不到;区头 + 空态原样留在板上,空态在区头正下方
    if (!kids.some(function (k) { return !(k.tagName === 'DIV' && k.classList.contains('empty')); })) return;
    var d = document.createElement('details'); d.classList.add('fold1');
    var s = document.createElement('summary'); s.textContent = label(z, kids); d.appendChild(s);
    z.parentNode.insertBefore(d, z); d.appendChild(z); kids.forEach(function (k) { d.appendChild(k); });
  }
  function foldMainQueue() { try {
    foldZone('主线任务', function (z, kids) {
      var n = ((z.querySelector('.n') || {}).textContent || '').trim(), c = kids[0] ? kids[0].innerText || '' : '';
      var now = (c.match(/现在[:：]\s*([^\n]+)/) || [])[1] || '';
      return '主线 ' + n + (now ? ' · 现在:' + now.slice(0, 40) : '') + ' —— 点开看全文';
    });
    foldZone('排队中的活', function (z, kids) {
      var n = ((z.querySelector('.n') || {}).textContent || '').replace(/\s+/g, ' ').trim();
      var emp = kids.filter(function (k) { return k.tagName === 'DIV' && k.classList.contains('empty'); })[0];
      var et = emp ? (emp.textContent || '').replace(/\s+/g, ' ').trim().replace(/[。.]$/, '') : '';
      return '排队中的活' + (n ? ' · ' + n : et ? ' · ' + et : '') + ' —— 点开看全集';
    });
  } catch (e) { try { console.warn('foldMainQueue', e); } catch (_) {} } }
  foldMainQueue();
  // ⭐ 1020 负责人(经 Harness v2.5):checkpoint 生成的「/compact <指令>」那一行要挂到板上,「他要把整行粘进那条会话」
  //   ⇒ 卡上背景或稿件原文的每一块配一个「复制」:按节点拼回原文(文字照抄、<br> = 换行),⛔ 不用 innerText
  //   (卡被收起时 innerText 会丢换行);剪贴板不给就把原文摆成一个选好的文本框让他手动复制。
  function otextRaw(el) {
    var out = '';
    (function walk(n) {
      Array.prototype.forEach.call(n.childNodes, function (c) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1 && c.tagName === 'BR') out += '\n';
        else if (c.nodeType === 1 && !c.classList.contains('otext-copy')) walk(c);
      });
    })(el);
    return out;
  }
  // 1124 老卡只把竖线表画成表。原话保持逐字显示，复制仍用替换前捕获的 raw。
  function paintOtextTables(b, raw) {
    if (b.classList.contains('ocode') || b.querySelector(':not(br)')) return;
    var lines = raw.split(/\r\n|\r|\n/), fragment = document.createDocumentFragment();
    function pipeRow(line) { return /^\|.*\|$/.test(line.trim()); }
    for (var i = 0; i < lines.length;) {
      var start = i;
      while (i < lines.length && pipeRow(lines[i])) i++;
      var rows = lines.slice(start, i).map(function (line) {
        return line.trim().slice(1, -1).split('|').map(function (cell) { return cell.trim(); });
      });
      var data = rows.filter(function (row) { return !row.every(function (cell) { return /^:?-{3,}:?$/.test(cell); }); });
      // 依据: 11-24 任务的两行含分隔线或三行竖线判据，与 board.py 一致。
      if ((rows.length >= 3 || (rows.length >= 2 && data.length < rows.length)) && data.length) {
        var wrap = document.createElement('div'), table = document.createElement('table');
        wrap.className = 'accept-ans-tbl'; table.className = 'accept-ans-t';
        var head = table.createTHead(), body = table.createTBody();
        data.forEach(function (row, j) {
          var tr = (j ? body : head).insertRow();
          row.forEach(function (cell) {
            var td = document.createElement(j ? 'td' : 'th'); td.textContent = cell; tr.appendChild(td);
          });
        });
        wrap.appendChild(table); fragment.appendChild(wrap);
      } else {
        if (i === start) i++;
        fragment.appendChild(document.createTextNode(lines.slice(start, i).join('\n') + (i < lines.length ? '\n' : '')));
      }
    }
    if (fragment.querySelector('table')) b.replaceChildren(fragment);
  }
  // ⭐ 1208 负责人 12:34:多行命令点「复制」粘进 Windows 管理员终端,十几条挤成一行(「0.0.1.0Set-Service…」连在一起)。
  //   根因不在取字:raw 由 otextRaw 把 <br> 还原成 \n,和写卡时的 --copy 原串逐字相同(kit.test copycard1208 锁着)。
  //   丢在 Windows 老控制台(cmd / PowerShell 的 conhost):粘贴时只有 CR 算回车,单独的 LF 不换行
  //   (microsoft/terminal src/interactivity/win32/Clipboard.cpp:CR 后的 LF 跳过,非 VT 输入模式下 LF 原样当一个字符)⇒ 只用 \n 必挤成一行。
  //   ⇒ 要粘进 Windows 的块复制成 \r\n:① 打开板的这台是 Windows;② 块里是 PowerShell(Verb-Noun 命令 / $env:);
  //      ③ 卡上写明 Windows / PowerShell / 命令提示符 / cmd.exe(他常在 Mac 上复制、经远程桌面粘到 Windows,①认不出)。其余照旧 \n。
  //   否过什么、为什么:一律 \r\n —— 本机实测 zsh 粘贴 \r\n 会在 heredoc 里每行多插一个空行(写密钥 / 配置文件会写坏),Mac 上的块不能跟着换;
  //   在卡上加第二个「给 Windows 复制」按钮 —— 多一个要他判断的按钮,而写卡时已经知道目标是 Windows。
  var OTEXT_WIN_RE = /\b(?:Get|Set|New|Add|Remove|Start|Stop|Restart|Write|Invoke|Test|Enable|Disable|Import|Install)-[A-Z][A-Za-z]+\b|\$env:/;
  function otextEol(b, raw) {
    if (raw.indexOf('\n') < 0) return raw;
    var ua = '';
    try { ua = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || ''; } catch (e) {}
    var card = b.closest('article') || b.parentNode, head = '';
    try { head = Array.prototype.map.call(card.querySelectorAll('h2.q, .otext-h, ul.sub li, .vz-step'), function (x) { return x.textContent; }).join(' '); } catch (e) {}
    var win = /\bWin(?:dows|32|64)\b/.test(ua) ||   // ⛔ 不加 i:「Darwin」里也有 win
       OTEXT_WIN_RE.test(raw) || /Windows|PowerShell|命令提示符|cmd\.exe/i.test(head);
    return win ? raw.replace(/\r?\n/g, '\r\n') : raw;
  }
  function wireOtextCopy() { try {
    document.querySelectorAll('.otext-b').forEach(function (b) {
      if (b.hasAttribute('data-copy')) return; b.setAttribute('data-copy', '1');
      var raw = otextRaw(b);
      paintOtextTables(b, raw);
      var btn = document.createElement('button'); btn.type = 'button'; btn.classList.add('otext-copy'); btn.textContent = '复制';
      btn.addEventListener('click', function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        ansClip(otextEol(b, raw)).then(function (ok) {
          if (ok) { btn.textContent = '已复制'; setTimeout(function () { btn.textContent = '复制'; }, 2500); return; }
          var ta = b.parentNode.querySelector('textarea.otext-manual');
          if (!ta) { ta = document.createElement('textarea'); ta.classList.add('otext-manual'); ta.setAttribute('readonly', ''); b.parentNode.insertBefore(ta, b.nextSibling); }
          ta.value = raw; ta.rows = Math.min(12, raw.split('\n').length + 1);
          btn.textContent = '没能自动复制,下面已选好,按 ⌘C';
          try { ta.focus(); ta.select(); } catch (e) {}
        });
      });
      b.insertBefore(btn, b.firstChild);
    });
  } catch (e) { try { console.warn('wireOtextCopy', e); } catch (_) {} } }
  wireOtextCopy();
  (function () {
    var nm = ''; try { nm = decodeURIComponent(location.pathname.split('/').pop() || ''); } catch (e) { return; }
    if (!/\.html$/.test(nm)) return;
    fetch('./_said/' + encodeURIComponent(nm.replace(/\.html$/, '')) + '.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && typeof d.t === 'string' && stampMs(d.t) !== null) { FS_SAID = d.t; paintFirstScreen(); } })
      .catch(function () { /* 取不到 ⇒ 留着「最近 24 小时」那一版,块头照实写着 */ });
  })();

  // ⭐ 1212 #a3f0(旧会话面板提示接班):有 ?s= 面板标记时向伺服核对本板最近一次 head 归属;
  //   仅当明确属于别的接班会话时在板顶展示「已交给 <接班会话标题>,在那边的对话右侧看」,提交答复时附送达提示。
  //   否过什么、为什么:⛔ 否过编造未验证的桌面端跳转协议链接(点不动会更困惑),改为突出显示接班会话标题;
  //     ⛔ 否过无 ?s= 时按板顶棒次猜旧会话,避免在正常面板或未 head 过的板上误报。
  var PANE_HANDOFF = null;
  function paintPaneHandoff(info) {
    PANE_HANDOFF = (info && info.handed_off && info.to_title) ? info : null;
    var old = document.querySelector('.pane-handoff-banner');
    if (!PANE_HANDOFF) {
      if (old && old.parentNode) old.parentNode.removeChild(old);
      return;
    }
    var bn = old || document.createElement('div');
    bn.className = 'pane-handoff-banner';
    bn.setAttribute('data-pane-handoff', '1');
    bn.setAttribute('role', 'status');
    bn.textContent = '';
    bn.appendChild(document.createTextNode('已交给 '));
    var st = document.createElement('strong');
    st.textContent = PANE_HANDOFF.to_title;
    bn.appendChild(st);
    bn.appendChild(document.createTextNode(',在那边的对话右侧看'));
    if (!bn.parentNode) {
      var host = document.querySelector('.wrap') || document.body;
      if (host) host.insertBefore(bn, host.firstChild);
    }
  }
  function paneHandoffCheck() {
    if (!HTTP || !PANE_S || !ANS_PAGE) return;
    fetch('/_pane-handoff?board=' + encodeURIComponent(ANS_PAGE) + '&s=' + encodeURIComponent(PANE_S), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { paintPaneHandoff(j); })
      .catch(function () {});
  }
  paintPaneHandoff(null);
  paneHandoffCheck();
  setInterval(paneHandoffCheck, 60000);
  paintPeers(); setInterval(paintPeers, 60000);
  paintPartialProgress();
  paintRecentPasses();
  if (HTTP) {
    loadWakeHealth();
    setInterval(loadWakeHealth, 30000);   // 依据: 跟方案页现有的 30 秒提交提示刷新同频。
    document.addEventListener('visibilitychange', function () { if (!document.hidden) loadWakeHealth(); });
  }
  // ⚠ 同上:回流之前重建同侪条 = 在一个假布局上排版,他展开面板时会看到它再跳一次。
  document.addEventListener('visibilitychange', function(){
    if (!document.hidden) { afterReflow(paintPeers); afterReflow(paneHandoffCheck); }
  });

  var b = document.getElementById('refresh-text');
  if (b) setInterval(function(){
    // 否过让加载计时照写：它每 5 秒会盖掉答卡期间的更新提示。
    var badge = b.closest('#refresh-badge');
    if (badge && badge.classList.contains('upd-pending')) return;
    var s = Math.round((Date.now()-loadedAt)/1000);
    b.textContent = '自动刷新中 · ' + (s<60 ? s+'s' : Math.round(s/60)+' 分钟') + '前载入' + (kitUpdatePending ? '(新脚本待闲时切换)' : '');
    if (kitUpdatePending) paintKitUpgradeBadge();
  }, 5000);
})();
// 1113 负责人:「待你验收里那个打开看按钮没有反应」—— App 右侧面板不让开新窗口(window.open 回 null),
//   target=_blank 的链接点了什么都不发生(板上自动识别出的链接同病)。⇒ 全板兜底:先试新窗口,开不出来就在本页打开;
//   指向本板自己的,不重载,直接回到板顶首屏。
(function () {
  function openLink(ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[target="_blank"]') : null;
    if (!a || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
    var href = a.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#') return;
    var u; try { u = new URL(href, location.href); } catch (e) { return; }
    ev.preventDefault();
    // 1113 晚负责人(经示例-选品 #a4e9):「这个图啊,点开了点不回去……只能退回上一页才能退回去」—— 下面的兜底把图片也本页打开了。
    //   ⇒ 图片地址一律当前页弹大图层(/_ans-img.js 里的 __qLightbox,伺服注入每一页);⛔ 不本页跳到图片。
    if (isImg(u)) {
      var im0 = a.querySelector('img');
      if (window.__qLightbox) { window.__qLightbox(u.href, im0 ? im0.alt : ''); return; }
      try { if (window.open(u.href, '_blank')) return; } catch (e) {}
      toast('这张图在这里打不开:请在 8777 上打开这块板');
      return;
    }
    if (u.origin === location.origin && decodeURIComponent(u.pathname) === decodeURIComponent(location.pathname)) {
      try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
      // 入口就是本板时,光回板顶像「没反应」⇒ 弹一句说明,并把首屏闪一下
      var t = document.createElement('div'); t.className = 'open-self-toast'; t.textContent = '这件的入口就是这块板:按「看什么」那句在首屏上看就行';
      document.body.appendChild(t); setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 3500);
      var fs = document.querySelector('.fsx-grid') || document.querySelector('.fsx-wrap');
      if (fs) { fs.classList.remove('open-self-flash'); void fs.offsetWidth; fs.classList.add('open-self-flash'); }
      return;
    }
    if (isExternal(u)) { openInBrowser(u.href); return; }
    var w = null;
    try { w = window.open(u.href, '_blank'); } catch (e) { w = null; }
    if (w) { try { w.opener = null; } catch (e) {} return; }
    location.href = u.href;
  }
  // 1113 负责人(经示例-基建 #a7f3):主站等外部网站在 App 面板里打开卡很久 ⇒ 外部网址交给伺服用他的默认浏览器开;本机 8777 的照旧面板里开
  function isImg(u) { return u.origin === location.origin && (/^\/_answer-media\//.test(u.pathname) || /\.(png|jpe?g|gif|webp)$/i.test(u.pathname)); }
  function isExternal(u) { var h = (u.hostname || '').toLowerCase(); return !(h === '127.0.0.1' || h === 'localhost' || /\.localhost$/.test(h)); }
  function toast(text) {
    var t = document.createElement('div'); t.className = 'open-self-toast'; t.textContent = text;
    document.body.appendChild(t); setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 3500);
  }
  function openInBrowser(href) {
    var done = false;
    try {
      fetch('/_open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: href }) })
        .then(function (r) { return r.ok; }).catch(function () { return false; })
        .then(function (ok) { done = true; if (ok) toast('已在你的默认浏览器里打开'); else location.href = href; });
    } catch (e) { location.href = href; }
  }
  window.__boardOpenInBrowser = openInBrowser; window.__boardIsExternal = isExternal;
  document.addEventListener('click', openLink, true);
})();

// ⭐ 1214 Harness 后台条(#be52 #ee37):只在本机 8777 的「示例项目-工具优化.html」出现的常驻后台条,贴底靠输入框一侧。
//   照 context 插件(register.tsx / label.ts)输入框上方那块:头一句「后台在跑 N 个」+ 两引擎(Gemini App / agy)运行数与失败数;
//   默认展开,一行一件:「引擎 · 任务名 — 最近动静」,右边「在干 / 排队 · 第 R 轮 · 已跑 M 分」;失败单列一组;点一行展开它的全名、引擎、状态、用时、轮次、动静,再点收起;
//   头上「收起 / 展开」把整块收成一行计数。N 只数 running:排队、失败、结束都不计运行。
//   用户 12-14 13:57 验收打回:「不能只露计数」⇒ 默认就列每件,不是点开才看到。
//   数据只从伺服 GET /_harness_helpers.json 来({tasks:[{engine,state,name,elapsed,activity,round}]},结束/失败伺服保留 180 秒),
//   页面可见时每 5 秒拉一次(与 register.tsx 子代理轮询同频),切到后台停拉、回来立刻补一次;不经 AI。
//   503 / 8 秒超时（服务端单飞+有界等待快速返回，不占满浏览器同源 6 连接） / 返回不合约 ⇒ 首次失败报「后台 首次载入失败」，已有旧数据且未超陈旧窗则保留旧数据标「数据陈旧 · 上次 HH:MM · 正在重试」（绝不冒充新），超窗或服务端 503 停用旧数据报「后台 不可用」；tasks 为空 ⇒ 零态显示；未映射板 404 ⇒ 静默隐藏停轮询；非板 URL ⇒ 不建条也不发请求。
//   后台/失焦页降频(15s)、失败/陈旧退避+抖动、同板多标签 BroadcastChannel 共享(按 boardKey 严格隔离)、点击跳转/离页立即 abort 在飞请求让出同源连接。
//   一律 textContent 写字、按白名单认 engine/state、名字与动静去控制字符并截长 ⇒ 伺服返回什么都不会变成标签或链接。
//   不遮正文:页尾垫一块与条同高的空位(.hbar-pad,随条高变),能滚到最后一张卡;列表最多占 40% 屏高,多了在条内滚。
//   否过什么、为什么:⛔ 只露「后台 N」计数、点开才列 —— 用户 12-14 13:57 打回;⛔ 放右下 —— 右下 bottom:58px 是「提交」浮钮(.ans-subfab);
//   ⛔ 改 body padding —— 与别的 body 规则互相覆盖;⛔ 空数据也常驻「后台 0」—— 派活方定「无数据无显示」;⛔ innerHTML 拼 —— 名字来自任务书,防注入。
(function () {
  var HBAR_POLL_MS = 5000, HBAR_BG_POLL_MS = 15000, HBAR_TIMEOUT_MS = 8000, HBAR_MAX_BACKOFF_MS = 15000, HBAR_CLIENT_STALE_MS = 45000;
  var HBAR_ENGINES = ['Gemini App', 'agy'];
  var HBAR_STATES = { queued: '排队', running: '在干', failed: '失败', done: '结束' };
  function hbarIsPage(loc) {
    var proto = String(loc.protocol || 'http:').toLowerCase();
    if (proto !== 'http:') return false;
    var h = String(loc.hostname || '').toLowerCase();
    var localHost = h === '127.0.0.1' || h === 'localhost' || /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/.test(h);
    if (String(loc.port) !== '8777' || !localHost) return false;
    var rawPath = String(loc.pathname || '');
    if (rawPath.charAt(0) !== '/') return false;
    var low = rawPath.toLowerCase();
    if (low.indexOf('%2f') >= 0 || low.indexOf('%5c') >= 0 || low.indexOf('%00') >= 0 || rawPath.indexOf('\\') >= 0) return false;
    var rawRel = rawPath.slice(1);
    if (!rawRel || rawRel.indexOf('/') >= 0) return false;
    var seg;
    try { seg = decodeURIComponent(rawRel); } catch (e) { return false; }
    if (!seg || seg.length > 200 || seg.indexOf('/') >= 0 || seg.indexOf('\\') >= 0 || seg.indexOf('..') >= 0) return false;
    if (seg.charAt(0) === '.' || seg.charAt(0) === '_' || seg === 'index.html' || !/\.html$/i.test(seg)) return false;
    return true;
  }
  function hbarClean(s, max) {
    if (typeof s !== 'string') return '';
    var t = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
    var cs = Array.from(t);
    return cs.length > max ? cs.slice(0, max - 1).join('') + '…' : t;
  }
  function hbarMins(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '—';
    return sec < 60 ? '不到 1 分' : Math.floor(sec / 60) + ' 分';
  }
  function hbarDur(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '—';
    var s = Math.floor(sec);
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(s / 3600) + ' 时 ' + Math.floor((s % 3600) / 60) + ' 分';
  }
  function hbarParse(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return null;
    var out = [];
    for (var i = 0; i < data.tasks.length; i++) {
      var t = data.tasks[i];
      if (!t || typeof t !== 'object') continue;
      if (HBAR_ENGINES.indexOf(t.engine) < 0 || !Object.prototype.hasOwnProperty.call(HBAR_STATES, t.state)) continue;
      var hist = [];
      if (Array.isArray(t.history)) {
        for (var j = 0; j < t.history.length; j++) {
          var h = t.history[j];
          if (!h || typeof h !== 'object') continue;
          if (HBAR_ENGINES.indexOf(h.engine) < 0 || !Object.prototype.hasOwnProperty.call(HBAR_STATES, h.state)) continue;
          hist.push({
            engine: h.engine,
            state: h.state,
            round: (typeof h.round === 'number' && isFinite(h.round) && h.round >= 1) ? Math.floor(h.round) : null,
            elapsed: (typeof h.elapsed === 'number' && isFinite(h.elapsed) && h.elapsed >= 0) ? h.elapsed : null,
            activity: hbarClean(h.activity, 80)
          });
        }
      }
      var item = { engine: t.engine, state: t.state, name: hbarClean(t.name, 60) || '(无名任务)',
        elapsed: (typeof t.elapsed === 'number' && isFinite(t.elapsed) && t.elapsed >= 0) ? t.elapsed : null,
        round: (typeof t.round === 'number' && isFinite(t.round) && t.round >= 1) ? Math.floor(t.round) : null,
        activity: hbarClean(t.activity, 80) };
      if (hist.length) item.history = hist;
      out.push(item);
    }
    if (data.tasks.length && !out.length) return null;
    var rank = { running: 0, queued: 1, done: 2, failed: 3 };
    out.sort(function (a, b) { return rank[a.state] - rank[b.state]; });
    return out;
  }
  function hbarSummary(tasks) {
    var sum = { running: 0, failed: 0, engines: {} };
    HBAR_ENGINES.forEach(function (e) { sum.engines[e] = { running: 0, failed: 0, queued: 0 }; });
    tasks.forEach(function (t) {
      var e = sum.engines[t.engine];
      if (t.state === 'running') { sum.running++; e.running++; }
      else if (t.state === 'failed') { sum.failed++; e.failed++; }
      else if (t.state === 'queued') e.queued++;
    });
    return sum;
  }
  function hbarTail(t) {
    var round = t.round && t.round >= 1 ? ' · 第 ' + t.round + ' 轮' : '';
    if (t.state === 'queued') return '排队 · ' + hbarMins(t.elapsed);
    if (t.state === 'running') return '在干' + round + ' · 已跑 ' + hbarMins(t.elapsed);
    return HBAR_STATES[t.state] + round + ' · 跑了 ' + hbarMins(t.elapsed);
  }
  function hbarBoardKey(loc) {
    var raw = String((loc && loc.pathname) || '');
    try { return decodeURIComponent(raw); } catch (e) { return raw; }
  }
  function hbarFmtTime(iso) {
    if (typeof iso !== 'string' || !iso) return '';
    var d = new Date(iso);
    if (!isFinite(d.getTime())) return '';
    var hh = d.getHours(), mm = d.getMinutes();
    return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
  }
  function hbarParseResponse(status, data) {
    if (status === 404) return { kind: 'unmapped' };
    if (status >= 200 && status < 300) {
      var tasks = hbarParse(data);
      if (!tasks) return { kind: 'error', initialLoad: false, retrying: true, lastUpdatedAt: '', why: '数据无效' };
      var stale = !!(data && (data.stale || data.status === 'stale'));
      return {
        kind: stale ? 'stale' : 'ok',
        tasks: tasks,
        line: hbarClean(data && data.line, 40),
        updatedAt: typeof (data && data.updated_at) === 'string' ? data.updated_at : '',
        staleAge: (data && typeof data.stale_age === 'number' && isFinite(data.stale_age) && data.stale_age >= 0) ? Math.floor(data.stale_age) : null,
        retrying: !!(data && data.retrying)
      };
    }
    if (data && typeof data === 'object') {
      if (data.status === 'loading') {
        return { kind: 'loading', initialLoad: true, retrying: data.retrying !== false, why: '首次载入中' };
      }
      return {
        kind: 'error',
        initialLoad: data.initial_load === true,
        retrying: data.retrying !== false,
        lastUpdatedAt: typeof data.last_updated_at === 'string' ? data.last_updated_at : '',
        why: '伺服 ' + status
      };
    }
    return { kind: 'error', initialLoad: false, retrying: true, lastUpdatedAt: '', why: '伺服 ' + status };
  }
  function hbarComputeDelay(opts) {
    var o = opts || {};
    var fg = o.foreground !== false;
    var streak = typeof o.failStreak === 'number' && isFinite(o.failStreak) && o.failStreak > 0 ? Math.floor(o.failStreak) : 0;
    var degraded = o.kind === 'stale' || o.kind === 'error' || o.kind === 'loading';
    var base = fg ? HBAR_POLL_MS : HBAR_BG_POLL_MS;
    if (degraded || streak > 0) {
      if (fg && o.kind === 'stale' && streak <= 1) {
        base = 2500;
      } else {
        var steps = [5000, 8000, 12000, HBAR_MAX_BACKOFF_MS];
        var backoff = steps[Math.min(Math.max(streak, 1) - 1, steps.length - 1)];
        base = Math.max(base, backoff);
      }
    }
    var jr = typeof o.jitterRatio === 'number' && isFinite(o.jitterRatio) ? o.jitterRatio : ((Math.random() * 0.3) - 0.15);
    return Math.max(1000, Math.round(base * (1 + jr)));
  }
  function hbarTimeoutOutcome(st, why, nowMs) {
    var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    if (st && st.hasSucceeded && Array.isArray(st.lastTasks) && st.lastOkAt && (now - st.lastOkAt) <= HBAR_CLIENT_STALE_MS) {
      return {
        kind: 'stale',
        tasks: st.lastTasks,
        updatedAt: st.lastUpdatedAt || '',
        staleAge: Math.max(0, Math.floor((now - st.lastOkAt) / 1000)),
        retrying: true
      };
    }
    return {
      kind: 'error',
      initialLoad: !(st && st.hasSucceeded),
      retrying: true,
      lastUpdatedAt: (st && st.lastUpdatedAt) || '',
      why: why || '超时'
    };
  }
  window.__hbar = {
    isPage: hbarIsPage, boardKey: hbarBoardKey, fmtTime: hbarFmtTime, clean: hbarClean,
    dur: hbarDur, mins: hbarMins, parse: hbarParse, parseResponse: hbarParseResponse,
    summary: hbarSummary, tail: hbarTail, computeDelay: hbarComputeDelay, timeoutOutcome: hbarTimeoutOutcome,
    timeoutMs: HBAR_TIMEOUT_MS, pollMs: HBAR_POLL_MS, bgPollMs: HBAR_BG_POLL_MS, clientStaleMs: HBAR_CLIENT_STALE_MS
  };
  if (typeof document === 'undefined' || !hbarIsPage(location)) return;

  var bar, head, toggleBtn, list, pad, timer = null, navResumeTimer = null, busy = false, reqSeq = 0;
  var activeCtl = null, abortedForNav = false, navigating = false, lastFetchAt = 0, bc = null;
  var boardStates = Object.create(null);
  function getBoardState() {
    var k = hbarBoardKey(location);
    if (!boardStates[k]) {
      boardStates[k] = { key: k, lastTasks: [], lastUpdatedAt: '', lastOkAt: 0, hasSucceeded: false, lastKind: 'ok', failStreak: 0, folded: true, openKey: null, unmapped: false };
    }
    return boardStates[k];
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag); if (cls) n.className = cls;
    if (text != null) n.textContent = text; return n;
  }
  function build() {
    bar = el('section', 'hbar'); bar.id = 'hbar'; bar.hidden = true; bar.setAttribute('aria-label', '后台任务');
    var top = el('div', 'hbar-head');
    head = el('div', 'hbar-sum');
    toggleBtn = el('button', 'hbar-fold'); toggleBtn.type = 'button'; toggleBtn.setAttribute('aria-controls', 'hbar-list');
    top.appendChild(head); top.appendChild(toggleBtn);
    list = el('div', 'hbar-list'); list.id = 'hbar-list';
    bar.appendChild(top); bar.appendChild(list);
    pad = el('div', 'hbar-pad'); pad.hidden = true; pad.setAttribute('aria-hidden', 'true');
    document.body.appendChild(pad); document.body.appendChild(bar);
    toggleBtn.addEventListener('click', function () { var st = getBoardState(); st.folded = !st.folded; fold(); dodge(); });
    head.addEventListener('click', function () { var st = getBoardState(); if (st.folded) { st.folded = false; fold(); } });
    if (typeof ResizeObserver === 'function') { RO = new ResizeObserver(function () { fitPad(); dodgeSoon(); }); RO.observe(bar); }
    if (typeof MutationObserver === 'function') new MutationObserver(dodgeSoon).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    window.addEventListener('resize', dodgeSoon);
  }
  function fitPad() { if (bar && pad && !bar.hidden) pad.style.height = Math.max(bar.offsetHeight + 24, liftPad) + 'px'; }
  // 1214 让位(实测 971×970:内联 #refresh-badge 右 14 下 14 z99 压住第二行用时;.ans-subfab 在下 58):
  //   只在条显示、且条的矩形真碰到右下浮着的「刷新标 / 提交」时才动,没碰到一律不改(1280 居中不变、别板没有条也不跑)。
  //   放得下(条让出右侧一栏后仍 ≥ 560 宽)⇒ 条收窄、右边留给它们;放不下 ⇒ 刷新标沿用窄屏小点(html.hbar-tight),
  //   有更新(upd-pending 露字)和「提交」浮钮这两样再往上抬到条的上方(hbar-lift-*),页尾空位跟着加高,能滚到最后一张卡。
  //   否过什么、为什么:⛔ 改刷新标的内联样式 —— 外壳由 board.py 生成,让位写在 html 类 + CSS !important 上,条一收就原样恢复;
  //   ⛔ 一律把条缩到右边留空 —— 460 窄栏再缩就只剩几个字;⛔ 抬刷新标常驻 —— 平时小点不碰条,只有露字时才抬。
  var RO = null, ROSEEN = [], liftPad = 0, dodgeRaf = 0;
  function dodgeSoon() {
    if (dodgeRaf) return;
    var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    dodgeRaf = raf(function () { dodgeRaf = 0; dodge(); });
  }
  function hbarFloats() {
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll('.ans-subfab'), function (f) { out.push(f); });
    return out.filter(function (n) {
      if (n.hidden || !n.getClientRects().length) return false;
      if (RO && ROSEEN.indexOf(n) < 0) { ROSEEN.push(n); RO.observe(n); }
      return getComputedStyle(n).position === 'fixed';
    });
  }
  function hbarHit(a, b) { return a.left < b.right + 6 && b.left < a.right + 6 && a.top < b.bottom + 6 && b.top < a.bottom + 6; }
  function dodge() {
    if (!bar) return;
    var root = document.documentElement, cls = root.classList;
    var was = [cls.contains('hbar-on'), cls.contains('hbar-lift-fab'), liftPad].join('|');
    cls.remove('hbar-lift-fab'); root.style.removeProperty('--hbar-lift-fab');
    liftPad = 0;
    cls.toggle('hbar-on', !bar.hidden);
    if (!bar.hidden) {
      var vh = window.innerHeight, b = bar.getBoundingClientRect();
      var fabs = hbarFloats(), hitFab = fabs.some(function (f) { return hbarHit(b, f.getBoundingClientRect()); });
      if (hitFab) {
        var fabAt = Math.ceil(vh - b.top + 8);
        cls.add('hbar-lift-fab');
        root.style.setProperty('--hbar-lift-fab', fabAt + 'px');
        var top = b.top;
        fabs.forEach(function (f) { top = Math.min(top, f.getBoundingClientRect().top); });
        if (top < b.top) liftPad = Math.ceil(vh - top + 16);
      }
    }
    var now = [cls.contains('hbar-on'), cls.contains('hbar-lift-fab'), liftPad].join('|');
    if (now !== was) fitPad();
  }
  function fold() {
    var st = getBoardState();
    var can = st.lastTasks.length > 0 && !bar.classList.contains('hbar-down') && !bar.classList.contains('hbar-loading');
    list.hidden = st.folded || !can;
    toggleBtn.hidden = !can;
    toggleBtn.textContent = st.folded ? '展开' : '收起';
    toggleBtn.setAttribute('aria-expanded', st.folded ? 'false' : 'true');
    bar.classList.toggle('hbar-folded', st.folded);
    fitPad();
  }
  function chip(parent, cls, text) { var n = el('span', cls, text); parent.appendChild(n); return n; }
  function row(t, i) {
    var key = t.engine + '\u0001' + t.name;
    var r = el('div', 'hbar-row'); r.setAttribute('data-state', t.state);
    var line = el('button', 'hbar-line'); line.type = 'button';
    var left = el('span', 'hbar-l');
    chip(left, 'hbar-caret', '');
    chip(left, 'hbar-me', t.engine); chip(left, 'hbar-dot', ' · ');
    chip(left, 'hbar-name', t.name);
    if (t.activity) { chip(left, 'hbar-dash', ' — '); chip(left, 'hbar-act', t.activity); }
    line.appendChild(left);
    chip(line, 'hbar-tail', hbarTail(t));
    r.appendChild(line);
    var det = el('div', 'hbar-det'); det.id = 'hbar-det-' + i;
    var kvs = [['任务', t.name], ['引擎', t.engine], ['状态', HBAR_STATES[t.state]], ['用时', hbarDur(t.elapsed)],
      ['轮次', t.round ? '第 ' + t.round + ' 轮' : '—'], ['最近动静', t.activity || '—']];
    if (t.history && t.history.length) {
      var hparts = t.history.map(function (h) {
        var rtxt = h.round ? '第 ' + h.round + ' 轮 ' : '';
        var detail = [h.activity, h.elapsed != null ? hbarDur(h.elapsed) : ''].filter(Boolean).join(' · ');
        return rtxt + h.engine + ' ' + HBAR_STATES[h.state] + (detail ? '（' + detail + '）' : '');
      });
      var curLabel = (t.round ? '当前第 ' + t.round + ' 轮 ' : '当前 ') + t.engine;
      kvs.push(['转派记录', hparts.join(' → ') + ' → ' + curLabel]);
    }
    kvs.forEach(function (kv) {
      var d = el('div', 'hbar-kv'); chip(d, 'hbar-k', kv[0]); chip(d, 'hbar-v', kv[1]); det.appendChild(d);
    });
    var st = getBoardState();
    var open = st.openKey === key;
    det.hidden = !open; r.classList.toggle('hbar-open', open);
    line.setAttribute('aria-expanded', open ? 'true' : 'false'); line.setAttribute('aria-controls', det.id);
    line.addEventListener('click', function () { var cur = getBoardState(); cur.openKey = cur.openKey === key ? null : key; paintList(); });
    r.appendChild(det);
    return r;
  }
  function paintList() {
    var st = getBoardState();
    list.textContent = '';
    var live = st.lastTasks.filter(function (t) { return t.state !== 'failed'; });
    var bad = st.lastTasks.filter(function (t) { return t.state === 'failed'; });
    var i = 0;
    live.forEach(function (t) { list.appendChild(row(t, i++)); });
    if (bad.length) {
      var g = el('div', 'hbar-fails');
      g.appendChild(el('div', 'hbar-gh', '失败 ' + bad.length + ' 件(结束后保留 3 分钟)'));
      bad.forEach(function (t) { g.appendChild(row(t, i++)); });
      list.appendChild(g);
    }
    fitPad();
  }
  function paint(res) {
    var st = getBoardState();
    head.textContent = '';
    bar.classList.remove('hbar-down', 'hbar-loading', 'hbar-stale');
    if (res.kind === 'loading') {
      st.lastKind = 'loading'; st.failStreak = (st.failStreak || 0) + 1;
      bar.hidden = false; pad.hidden = false; bar.classList.add('hbar-loading');
      chip(head, 'hbar-n', '后台 首次载入中…');
      chip(head, 'hbar-why', '正在获取 · ' + (res.retrying ? '自动重试' : '请稍候'));
      bar.title = '后台任务正在首次载入，稍后自动更新';
      st.lastTasks = []; list.textContent = ''; fold(); dodge(); return;
    }
    if (res.kind === 'error') {
      st.lastKind = 'error'; st.failStreak = (st.failStreak || 0) + 1;
      bar.hidden = false; pad.hidden = false; bar.classList.add('hbar-down');
      st.lastTasks = []; list.textContent = '';
      if (res.initialLoad) {
        chip(head, 'hbar-n', '后台 首次载入失败');
        chip(head, 'hbar-why', (res.why ? res.why + ' · ' : '') + '暂未拿到数据 · ' + (res.retrying ? '自动重试' : '稍后再试'));
        bar.title = '后台任务首次载入失败(' + (res.why || '不可用') + '),不会伪报为 0,页面会自动重试';
      } else {
        var lastAt = res.lastUpdatedAt || st.lastUpdatedAt || '';
        var tm = hbarFmtTime(lastAt);
        chip(head, 'hbar-n', '后台 不可用');
        if (tm) {
          chip(head, 'hbar-why', '上次 ' + tm + ' · 旧数据已停用 · ' + (res.retrying ? '正在重试' : '自动再试'));
          bar.title = '后台任务数据已过期停用(上次更新 ' + tm + '),页面正在自动重试';
        } else {
          chip(head, 'hbar-why', (res.why || '连不上') + ' · 自动再试');
          bar.title = '后台任务数据暂时拿不到(' + (res.why || '连不上') + '),页面会自动再试';
        }
      }
      fold(); dodge(); return;
    }
    st.hasSucceeded = true;
    if (res.updatedAt) st.lastUpdatedAt = res.updatedAt;
    if (res.kind === 'ok') {
      st.lastKind = 'ok'; st.failStreak = 0; st.lastOkAt = Date.now();
    } else {
      st.lastKind = 'stale'; st.failStreak = (st.failStreak || 0) + 1;
      if (!st.lastOkAt) {
        var parsedTs = res.updatedAt ? Date.parse(res.updatedAt) : NaN;
        if (isFinite(parsedTs)) st.lastOkAt = parsedTs;
        else if (res.staleAge != null) st.lastOkAt = Math.max(0, Date.now() - res.staleAge * 1000);
        else st.lastOkAt = Date.now();
      }
    }
    st.lastTasks = res.tasks;
    bar.hidden = false; pad.hidden = false;
    var sum = hbarSummary(res.tasks);
    chip(head, 'hbar-n', '后台在跑 ' + sum.running + ' 个');
    if (sum.running === 0) chip(head, 'hbar-scope', '仅算帮手，不算负责人');
    HBAR_ENGINES.forEach(function (e) {
      var s = sum.engines[e];
      var g = el('span', 'hbar-eng'); g.setAttribute('data-engine', e);
      chip(g, 'hbar-en', e); chip(g, 'hbar-run', '运行 ' + s.running);
      if (s.failed) chip(g, 'hbar-fail', '失败 ' + s.failed);
      head.appendChild(g);
    });
    if (res.kind === 'stale') {
      bar.classList.add('hbar-stale');
      var stm = hbarFmtTime(res.updatedAt || st.lastUpdatedAt);
      var ageTxt = !stm && res.staleAge != null ? '约 ' + res.staleAge + ' 秒前' : '';
      var staleMsg = '数据陈旧' + (stm ? ' · 上次 ' + stm : (ageTxt ? ' · ' + ageTxt : '')) + (res.retrying ? ' · 正在重试' : '');
      chip(head, 'hbar-stale-tag', staleMsg);
      bar.title = '后台任务为缓存快照' + (stm ? '(上次更新 ' + stm + ')' : '') + ',正在后台重试刷新';
    } else {
      if (sum.running === 0) bar.title = '仅统计后台帮手（子代理）任务，不算当前负责人本线';
      else bar.removeAttribute('title');
      if (res.tasks.length) chip(head, 'hbar-hint', '点一行看详情');
    }
    paintList(); fold(); dodge();
  }
  function clearTimers() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (navResumeTimer) { clearTimeout(navResumeTimer); navResumeTimer = null; }
  }
  function abortActive(forNav) {
    if (forNav) abortedForNav = true;
    if (activeCtl) {
      try { activeCtl.abort(); } catch (e) {}
      activeCtl = null;
    }
  }
  function isForeground() {
    if (document.hidden) return false;
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  }
  function broadcastSnap(boardKey, parsed) {
    if (!bc || !parsed || (parsed.kind !== 'ok' && parsed.kind !== 'stale')) return;
    try { bc.postMessage({ boardKey: boardKey, parsed: parsed, at: Date.now() }); } catch (e) {}
  }
  function hideUnmapped() {
    var st = getBoardState();
    st.unmapped = true;
    clearTimers(); abortActive(true);
    st.lastTasks = []; list.textContent = ''; head.textContent = '';
    bar.classList.remove('hbar-down', 'hbar-loading', 'hbar-stale'); bar.removeAttribute('title');
    bar.hidden = true; pad.hidden = true;
    dodge();
  }
  function queueNext() {
    if (timer) { clearTimeout(timer); timer = null; }
    var st = getBoardState();
    if (st.unmapped || document.hidden || navigating) return;
    var delay = hbarComputeDelay({ foreground: isForeground(), kind: st.lastKind, failStreak: st.failStreak });
    timer = setTimeout(function () { timer = null; refresh(); }, delay);
  }
  function refresh() {
    var st = getBoardState();
    if (busy || st.unmapped || document.hidden || navigating) return Promise.resolve();
    busy = true;
    abortedForNav = false;
    lastFetchAt = Date.now();
    var mySeq = ++reqSeq;
    var reqBoard = st.key;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    activeCtl = ctl;
    var kill = setTimeout(function () { if (ctl) ctl.abort(); }, HBAR_TIMEOUT_MS);
    return fetch('/_board_helpers.json', { cache: 'no-store', signal: ctl ? ctl.signal : undefined, headers: { Accept: 'application/json' } })
      .then(function (r) {
        if (r.status === 404) return { kind: 'unmapped' };
        return r.json().catch(function () { return null; }).then(function (data) {
          return hbarParseResponse(r.status, data);
        });
      })
      .then(function (parsed) {
        if (mySeq !== reqSeq || hbarBoardKey(location) !== reqBoard || navigating) return;
        if (parsed.kind === 'unmapped') { hideUnmapped(); return; }
        paint(parsed);
        broadcastSnap(reqBoard, parsed);
      })
      .catch(function (e) {
        if (mySeq !== reqSeq || hbarBoardKey(location) !== reqBoard || navigating || abortedForNav) return;
        var curSt = getBoardState();
        var why = e && e.name === 'AbortError' ? '超时' : '连不上';
        paint(hbarTimeoutOutcome(curSt, why, Date.now()));
      })
      .then(function () {
        clearTimeout(kill);
        if (activeCtl === ctl) activeCtl = null;
        busy = false;
        queueNext();
      });
  }
  function schedule(forceNow) {
    if (timer) { clearTimeout(timer); timer = null; }
    var st = getBoardState();
    if (st.unmapped || document.hidden || navigating) return;
    if (forceNow || (isForeground() && (!lastFetchAt || (Date.now() - lastFetchAt) >= 2500))) {
      refresh();
    } else {
      queueNext();
    }
  }
  function onNavClick(e) {
    try {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      var target = (a.getAttribute('target') || '').toLowerCase();
      var href = a.getAttribute('href') || '';
      if (target && target !== '_self') {
        if (target !== '_blank') return;
        var dest = new URL(href, location.href);
        if (dest.origin !== location.origin || !dest.pathname.startsWith('/proposals/')) return;
      }
      if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
      navigating = true;
      clearTimers();
      abortActive(true);
      navResumeTimer = setTimeout(function () {
        navResumeTimer = null;
        navigating = false;
        schedule(false);
      }, 1500);
    } catch (err) {}
  }
  function start() {
    build();
    if (typeof BroadcastChannel === 'function') {
      try {
        bc = new BroadcastChannel('status-board-hbar-v1');
        bc.onmessage = function (ev) {
          var msg = ev && ev.data;
          if (!msg || typeof msg !== 'object') return;
          var st = getBoardState();
          if (st.unmapped || navigating || msg.boardKey !== st.key || !msg.parsed) return;
          if (msg.parsed.kind !== 'ok' && msg.parsed.kind !== 'stale') return;
          lastFetchAt = Date.now();
          paint(msg.parsed);
          queueNext();
        };
      } catch (e) { bc = null; }
    }
    schedule(true);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { clearTimers(); abortActive(true); }
      else { navigating = false; schedule(false); }
    });
    window.addEventListener('focus', function () { navigating = false; schedule(false); });
    window.addEventListener('blur', function () { queueNext(); });
    document.addEventListener('click', onNavClick, true);
    window.addEventListener('pagehide', function () { navigating = true; clearTimers(); abortActive(true); });
    window.addEventListener('beforeunload', function () { navigating = true; clearTimers(); abortActive(true); });
    window.__hbarRefresh = refresh;
    window.__hbarState = function () { var st = getBoardState(); return { key: st.key, hasSucceeded: st.hasSucceeded, lastUpdatedAt: st.lastUpdatedAt, lastKind: st.lastKind, failStreak: st.failStreak, folded: st.folded, taskCount: st.lastTasks.length, unmapped: st.unmapped }; };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// ⭐ 1214 工作线目录次要入口:仅在本机 8777 挂到页脚 .foot 既有「全部状态板」旁,不干扰首屏,非 8777 环境绝不露坏链。
(function () {
  function isLocal8777(loc) {
    if (!loc) return false;
    var proto = String(loc.protocol || '').toLowerCase();
    if (proto !== 'http:') return false;
    var h = String(loc.hostname || '').toLowerCase();
    var localHost = h === '127.0.0.1' || h === 'localhost' || /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/.test(h);
    return localHost && String(loc.port) === '8777';
  }
  function mountDirectoryEntry(loc) {
    if (typeof document === 'undefined' || !isLocal8777(loc || location)) return false;
    var foot = document.querySelector('.foot');
    if (!foot) return false;
    if (foot.querySelector('.kit-dir-link')) return true;
    var a = document.createElement('a');
    a.classList.add('kit-dir-link');
    a.href = '/directory/';
    a.title = '打开本机工作线目录';
    a.textContent = '工作线目录';
    var idxLink = foot.querySelector('a[href*="_index.html"]');
    if (idxLink && idxLink.parentNode === foot) {
      var sep = document.createTextNode(' · ');
      foot.insertBefore(sep, idxLink.nextSibling);
      foot.insertBefore(a, sep.nextSibling);
    } else {
      foot.appendChild(document.createTextNode(' · '));
      foot.appendChild(a);
    }
    return true;
  }
  window.__boardDirEntry = { isLocal8777: isLocal8777, mount: mountDirectoryEntry };
  if (typeof document === 'undefined') return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { mountDirectoryEntry(location); });
  else mountDirectoryEntry(location);
})();

// 1214 共用编号清单自动分行(显示层不改存储原文):
//   识别明确连续编号(圈号 ①②…、1. 2.、1、2、及中文/英文括号常见序号),每点另起一行并换行对齐;
//   保留前言、原字标点、原断行、长文、链接、加粗与卡片交互;豁免日期/小数/版本号/金额/网址/短引用/代码/输入框;幂等不叠加,动态新卡同样生效。
(function () {
  var ZH_NUMS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  var FILE_EXT_RE = /^(?:js|css|html|htm|py|md|json|txt|png|jpe?g|gif|svg|webp|pdf|csv|xlsx?|docx?|zip|log|sh|ts|tsx|jsx)\b/i;
  var SKIP_ANCESTOR = 'code, pre, textarea, input, select, button, a, .otext-b, .ocode, .hbar, .ans-box, .ans-opts, .checks, .cimgs, script, style, .nlist-list, .nlist-item';
  var TARGET_SEL = 'article.card p, article.card .accept-ans-p, article.card dd, article.card li, article.card .accept-got-v';

  function scanMarkersInText(text, nodeIdx) {
    var out = [], re = /([\u2460-\u2473])|（([1-9]|1\d|20)）|（([一二三四五六七八九十])）|\(([1-9]|1\d|20)\)|([1-9]|1\d|20)、|([1-9]|1\d|20)\.(?![\d.\/])/g, m;
    while ((m = re.exec(text))) {
      var pos = m.index, raw = m[0], before = text.slice(0, pos), after = text.slice(pos + raw.length);
      // 网址内不拆
      if (/https?:\/\/\S*$/i.test(before)) continue;
      var style, val;
      if (m[1]) {
        style = 'circled'; val = m[1].charCodeAt(0) - 0x2460 + 1;
        if (pos > 0 && /[A-Za-z0-9]/.test(before.charAt(before.length - 1))) continue;
      } else if (m[2]) {
        style = 'paren_cn'; val = parseInt(m[2], 10);
        if (pos > 0 && /[0-9$¥€£\/.]/.test(before.charAt(before.length - 1))) continue;
      } else if (m[3]) {
        style = 'paren_zh'; val = ZH_NUMS[m[3]] || 0;
        if (pos > 0 && /[0-9$¥€£\/.]/.test(before.charAt(before.length - 1))) continue;
      } else if (m[4]) {
        style = 'paren_en'; val = parseInt(m[4], 10);
        if (pos > 0 && /[A-Za-z0-9$¥€£\/._-]/.test(before.charAt(before.length - 1))) continue;
      } else if (m[5]) {
        style = 'dunhao'; val = parseInt(m[5], 10);
        if (pos > 0 && /[A-Za-z0-9$¥€£\/._-]/.test(before.charAt(before.length - 1))) continue;
      } else if (m[6]) {
        style = 'dot'; val = parseInt(m[6], 10);
        if (pos > 0 && !/(?:^|[\s。；;！？!?：:）)」』》】])$/.test(before.slice(-1))) continue;
        if (FILE_EXT_RE.test(after)) continue;
        if (!after || (!/^\s/.test(after) && !/^[\u4e00-\u9fff「『“（(A-Z]/.test(after))) continue;
      }
      if (!val) continue;
      out.push({ style: style, val: val, raw: raw, nodeIdx: nodeIdx, start: pos, end: pos + raw.length });
    }
    return out;
  }

  function findBestSequence(children, markers) {
    var byStyle = Object.create(null);
    markers.forEach(function (mk) { (byStyle[mk.style] = byStyle[mk.style] || []).push(mk); });
    var best = null;
    Object.keys(byStyle).forEach(function (st) {
      var list = byStyle[st];
      for (var i = 0; i < list.length; i++) {
        if (list[i].val !== 1) continue;
        var seq = [list[i]], expect = 2;
        for (var j = i + 1; j < list.length; j++) {
          if (list[j].val === expect) { seq.push(list[j]); expect++; }
        }
        if (seq.length < 2) continue;
        // 核对每项存在独立正文(允许 ①核对 ②交付 ③复查 等短清单，仅排除 见①②两项 / 见①、② / 见①和② / (1)(2) 等无独立正文的短引用)
        var ok = true;
        for (var k = 0; k < seq.length; k++) {
          var a = seq[k], b = k + 1 < seq.length ? seq[k + 1] : null;
          var txt = slicePlainText(children, a.nodeIdx, a.end, b ? b.nodeIdx : children.length, b ? b.start : 0).trim();
          if (!txt || /^[\s、，,。；;：:·\-—~～/和与及至到]+$/.test(txt) || !/[A-Za-z0-9\u4e00-\u9fff]/.test(txt)) { ok = false; break; }
        }
        if (ok && (!best || seq.length > best.length)) best = seq;
      }
    });
    return best;
  }

  function slicePlainText(children, sNode, sOff, eNode, eOff) {
    var out = '';
    for (var i = sNode; i <= eNode && i < children.length; i++) {
      var n = children[i];
      if (i === sNode && i === eNode) {
        if (n.nodeType === 3) out += n.nodeValue.slice(sOff, eOff);
      } else if (i === sNode) {
        if (n.nodeType === 3) out += n.nodeValue.slice(sOff);
        else out += n.textContent || '';
      } else if (i === eNode) {
        if (eOff > 0 && n.nodeType === 3) out += n.nodeValue.slice(0, eOff);
      } else {
        out += n.nodeType === 3 ? n.nodeValue : (n.textContent || '');
      }
    }
    return out;
  }

  function buildRangeFrag(children, sNode, sOff, eNode, eOff, trimStart) {
    var frag = document.createDocumentFragment();
    var started = !trimStart;
    for (var i = sNode; i <= eNode && i < children.length; i++) {
      var n = children[i];
      if (n.nodeType === 3) {
        var str = n.nodeValue;
        var a = (i === sNode) ? sOff : 0;
        var b = (i === eNode) ? eOff : str.length;
        var piece = str.slice(a, b);
        if (!started) {
          piece = piece.replace(/^[ \t]+/, '');
          if (piece) started = true;
        }
        if (piece) frag.appendChild(document.createTextNode(piece));
      } else {
        if (i === eNode && eOff === 0) break;
        if (!started && n.tagName === 'BR') continue;
        started = true;
        frag.appendChild(n.cloneNode(true));
      }
    }
    // 去掉条目尾部多余的 <br>（仅清理因原断行紧挨下一序号留下的尾 <br>）
    while (frag.lastChild && ((frag.lastChild.nodeType === 3 && !frag.lastChild.nodeValue.trim()) || frag.lastChild.tagName === 'BR')) {
      frag.removeChild(frag.lastChild);
    }
    return frag;
  }

  function formatElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute('data-nlist-done') === '1' || el.querySelector('.nlist-list')) return false;
    if (el.closest && el.closest(SKIP_ANCESTOR)) return false;
    if (el.querySelector && el.querySelector('input, textarea, select, button, table, ul, ol, pre')) return false;
    var children = Array.prototype.slice.call(el.childNodes);
    if (!children.length) return false;
    var markers = [];
    for (var i = 0; i < children.length; i++) {
      if (children[i].nodeType === 3 && children[i].nodeValue) {
        markers = markers.concat(scanMarkersInText(children[i].nodeValue, i));
      }
    }
    if (markers.length < 2) return false;
    var seq = findBestSequence(children, markers);
    if (!seq) return false;

    var out = document.createDocumentFragment();
    var pre = buildRangeFrag(children, 0, 0, seq[0].nodeIdx, seq[0].start, false);
    if (pre.childNodes.length) {
      var preSpan = document.createElement('span');
      preSpan.className = 'nlist-pre';
      preSpan.appendChild(pre);
      out.appendChild(preSpan);
    }
    var listSpan = document.createElement('span');
    listSpan.className = 'nlist-list';
    for (var k = 0; k < seq.length; k++) {
      var cur = seq[k], nxt = k + 1 < seq.length ? seq[k + 1] : null;
      var item = document.createElement('span');
      item.className = 'nlist-item';
      var mk = document.createElement('span');
      mk.className = 'nlist-mark';
      mk.textContent = cur.raw;
      var body = document.createElement('span');
      body.className = 'nlist-body';
      body.appendChild(buildRangeFrag(children, cur.nodeIdx, cur.end, nxt ? nxt.nodeIdx : children.length, nxt ? nxt.start : 0, true));
      item.appendChild(mk);
      item.appendChild(body);
      listSpan.appendChild(item);
    }
    out.appendChild(listSpan);
    el.setAttribute('data-nlist-done', '1');
    el.classList.add('nlist-host');
    el.replaceChildren(out);
    return true;
  }

  function formatNumberedLists(root) {
    if (typeof document === 'undefined') return 0;
    var scope = root && root.querySelectorAll ? root : document;
    var n = 0;
    if (scope !== document && scope.matches && scope.matches(TARGET_SEL)) {
      if (formatElement(scope)) n++;
    }
    Array.prototype.forEach.call(scope.querySelectorAll(TARGET_SEL), function (el) {
      if (formatElement(el)) n++;
    });
    return n;
  }

  try { window.__formatNumberedLists = formatNumberedLists; } catch (e) {}
  if (typeof document === 'undefined') return;
  var rafId = 0;
  function scheduleFormat() {
    if (rafId) return;
    var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    rafId = raf(function () { rafId = 0; formatNumberedLists(document); });
  }
  function boot() {
    formatNumberedLists(document);
    if (typeof MutationObserver === 'function' && document.body) {
      new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          if (muts[i].addedNodes && muts[i].addedNodes.length) { scheduleFormat(); return; }
        }
      }).observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
// 1214 #c01a 历史回答全文检索首屏面板（最小独立补丁：复用 .rfind 与现有回答存储，零侵入插卡、单框与排序）
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var IDLE_SHOW = 3;
  var MACHINE_CARD_RE = /^(?:stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/;
  var PATH_SCRUB_RE = /(?:~|\/(?:Users|private|var|tmp|opt|etc|Volumes)|[A-Za-z]:\\)[^\s，,。;；:：、（）()「」『』“”"'<>]+|(?<![A-Za-z0-9_.-])(?:\.claude|\.status-board|\.gemini-task|worktrees)\/[^\s，,。;；:：、（）()「」『』“”"'<>]+/g;
  var MAILBOX_ID_RE = /\s*#(?=[0-9]*[a-f])[0-9a-f]{4}(?![0-9A-Za-z])(?:\s*[（(]在它信箱[）)])?/g;
  var HEX_HASH_RE = /(^|[^0-9A-Za-z_-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9A-Za-z_-])(?:\s*在远端)?/g;
  var SEEN_SUM_RE = /^(?:\d{1,2}-\d{1,2}\s*)?看过了回答\s*[:：]/;
  var ACC_SUM_RE = /^(?:验收通过|都通过)\s*[:：]/;
  var MECH_RES_RE = /^(?:你\s*(?:\d{1,2}-\d{1,2}\s*)?(?:\d{1,2}:\d{2}\s*)?(?:看过了回答|验收通过)(?:$|[\s；;，,。])|不用再验\s*[:：])/;
  var RAW_QUOTE_RE = /^(?:你(?:说|问)\s*[·・]\s*\d{1,2}:\d{2}\s*[·・]\s*)?你的原话\s*[:：]/;
  var TITLE_PRE_RE = /^(?:(?:\d{1,2}-\d{1,2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?(?:你(?:问|说|交代|让|要求)(?:的)?\s*[:：]\s*)|你\s+(?:\d{1,2}-\d{1,2}\s+)?(?:\d{1,2}:\d[\dx]\s+)?(?:问|说|交代)\s*[:：]?\s*)/;
  var TITLE_TAIL_RE = /\s*[（(]\d{1,2}-\d{1,2}(?:\s+[^）)]{0,16})?[）)]\s*$/;
  var QUESTION_HINT_RE = /[?？]|(?:为什么|怎么|何时|什么时候|多少|够不够|能不能|是否|是不是|到哪了|什么情况)/;

  function currentPageName() {
    try {
      var seg = decodeURIComponent((location.pathname || '').split('/').pop() || '');
      return seg || 'index.html';
    } catch (e) {
      return 'index.html';
    }
  }

  var PAGE_KEY = currentPageName();
  var IS_HTTP = /^https?:$/i.test(location.protocol || '');
  var STATE_BY_PAGE = Object.create(null);

  function pageState() {
    var pk = currentPageName();
    if (!STATE_BY_PAGE[pk]) {
      STATE_BY_PAGE[pk] = {
        query: '',
        filter: 'all',
        showAllIdle: false,
        openKeys: Object.create(null),
        archiveDoc: null,
        archiveFetched: false,
        answersMap: Object.create(null),
        answersFetched: false
      };
    }
    return STATE_BY_PAGE[pk];
  }

  function scrubPaths(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(PATH_SCRUB_RE, '')
      .replace(MAILBOX_ID_RE, '')
      .replace(HEX_HASH_RE, '$1')
      .replace(/[（(]\s*[、,，;；·\s]*[）)]/g, '')
      .replace(/([（(])\s*[、,，;；·\s]+/g, '$1')
      .replace(/[、,，;；·\s]+([）)])/g, '$1')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^[\s、,，;；·]+|[\s、,，;；·]+$/g, '')
      .trim();
  }

  function isMechSummary(txt) {
    var t = String(txt || '').trim();
    if (!t) return true;
    return SEEN_SUM_RE.test(t) || ACC_SUM_RE.test(t) || MECH_RES_RE.test(t);
  }

  function mk(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.classList.add(cls);
    if (txt !== undefined && txt !== null) e.textContent = String(txt);
    return e;
  }

  function textWithBreaks(el) {
    if (!el) return '';
    var parts = [];
    function walk(n) {
      if (!n) return;
      if (n.nodeType === 3) {
        parts.push(n.nodeValue || '');
      } else if (n.nodeType === 1) {
        if (n.tagName === 'BR') {
          parts.push('\n');
          return;
        }
        if (n.classList && (n.classList.contains('otext-copy') || n.classList.contains('machine-note'))) return;
        for (var c = n.firstChild; c; c = c.nextSibling) walk(c);
      }
    }
    walk(el);
    return parts.join('').split('\n').map(function (ln) {
      return ln.replace(/\s+/g, ' ').trim();
    }).filter(Boolean).join('\n');
  }

  function deriveShortTitle(nameAttr, questionOrTitle) {
    var nm = scrubPaths(nameAttr || '');
    if (nm) return Array.from(nm).length > 28 ? Array.from(nm).slice(0, 28).join('') + '…' : nm;
    var raw = scrubPaths(questionOrTitle || '')
      .replace(TITLE_TAIL_RE, '').trim()
      .replace(TITLE_PRE_RE, '').trim();
    if (!raw) return '历史问题';
    var chars = Array.from(raw);
    if (chars.length <= 28) return raw;
    var clauses = raw.split(/[。！？!?；;，,]/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (clauses.length && Array.from(clauses[0]).length >= 4 && Array.from(clauses[0]).length <= 28) {
      return clauses[0];
    }
    return chars.slice(0, 28).join('') + '…';
  }

  function splitWhyColumns(whyText) {
    var s = scrubPaths(whyText || '');
    if (!s || RAW_QUOTE_RE.test(s)) return { conc: '', done: '', next: '' };
    s = s.replace(/^\d{1,2}-\d{1,2}\s+\d{1,2}:\d[\dx]\s*/, '').trim();
    s = s.replace(/(?:[。；;，,\s]|^)(?:要(?:不要)?你|球在谁)\s*[:：][^。；;]*$/, '').trim();
    var nowPart = s, nextPart = '';
    var mNext = /(?:^|[。；;\s])下一步\s*[:：]\s*(.+)$/.exec(s);
    if (mNext) {
      nowPart = s.slice(0, mNext.index).replace(/[\s。；;，,·]+$/g, '').trim();
      nextPart = mNext[1].replace(/[\s。；;，,·]+$/g, '').trim();
    }
    nowPart = nowPart.replace(/^现状\s*[:：]\s*/, '').trim();
    var sents = nowPart.split(/(?<=[。！？!?；;])\s*/).map(function (p) { return p.trim(); }).filter(Boolean);
    if (!sents.length) return { conc: '', done: '', next: nextPart };
    return {
      conc: sents[0].replace(/[。；;\s]+$/, ''),
      done: sents.slice(1).join(' ').trim(),
      next: nextPart
    };
  }

  function classifyRowState(row, openCard) {
    var st = (row.getAttribute('data-status') || 'doing').trim();
    if (st === 'todo' || st === 'doing' || st === 'blocked' || st === 'watch' || st === 'waiting-you') {
      return 'doing';
    }
    if (openCard && openCard.getAttribute('data-done-state') === 'partial') {
      return 'doing';
    }
    if (row.getAttribute('data-accept-at') || row.getAttribute('data-selfclosed')) {
      return 'done';
    }
    if (row.getAttribute('data-answer-seen') === '1') {
      return 'seen';
    }
    var sum0 = (row.getAttribute('data-sum') || '').trim();
    if (SEEN_SUM_RE.test(sum0)) return 'seen';
    var resEl = row.querySelector('.txt .res');
    var resTxt = resEl ? (resEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (MECH_RES_RE.test(resTxt) && resTxt.indexOf('看过了') >= 0) return 'seen';
    return 'done';
  }

  function extractCardPayload(cd, answersMap) {
    if (!cd || !cd.getAttribute) return null;
    if (cd.getAttribute('data-proj-from') || cd.getAttribute('data-proj-page')) return null;
    var cid = (cd.getAttribute('data-ack') || '').trim();
    if (!cid || MACHINE_CARD_RE.test(cid)) return null;
    var isPlaceholder = false;
    Array.prototype.forEach.call(cd.querySelectorAll('.chips .chip'), function (c) {
      if (/机器生成/.test(c.textContent || '')) isPlaceholder = true;
    });
    if (isPlaceholder) return null;

    var isAsked = cd.getAttribute('data-asked') === '1';
    var isAccept = cd.getAttribute('data-accept') === '1';
    var doneState = cd.getAttribute('data-done-state') || '';
    var leftAttr = scrubPaths(cd.getAttribute('data-left') || '');
    var since = cd.getAttribute('data-since') || '';

    var linkedRows = [];
    (cd.getAttribute('data-accept-rows') || '').split(/\s+/).forEach(function (r) {
      if (r && linkedRows.indexOf(r) < 0) linkedRows.push(r);
    });
    Array.prototype.forEach.call(cd.querySelectorAll('a[href^="#row-"]'), function (a) {
      var rk = (a.getAttribute('href') || '').slice(5).trim();
      if (rk && linkedRows.indexOf(rk) < 0) linkedRows.push(rk);
    });

    var qEl = cd.querySelector('h2.q');
    var headline = qEl ? scrubPaths((qEl.textContent || '').replace(/\s+/g, ' ').trim()) : '';
    headline = headline.replace(/^部分完成\s*[·・:：]\s*/, '').trim();

    var origQ = '';
    Array.prototype.forEach.call(cd.querySelectorAll('small'), function (sm) {
      var st = (sm.textContent || '').replace(/\s+/g, ' ').trim();
      var m = /^你问\s*[:：]\s*(.+)$/.exec(st);
      if (m && !origQ) origQ = scrubPaths(m[1]);
    });

    var lvEl = cd.querySelector('small.live-proof');
    var liveTxt = lvEl ? scrubPaths((lvEl.textContent || '').replace(/\s+/g, ' ').trim()) : '';

    var basis = [];
    var conclusion = headline;
    var doneTxt = '';
    var leftTxt = leftAttr;

    var ansBox = cd.querySelector('.accept-ans');
    if (ansBox) {
      var heads = ansBox.querySelectorAll('.accept-got-h');
      var paras = ansBox.querySelectorAll('p.accept-ans-p');
      Array.prototype.forEach.call(paras, function (p, idx) {
        var lbl = (heads[idx] ? (heads[idx].textContent || '').trim() : '') || (idx === 0 ? '回答' : '说明');
        var ptxt = scrubPaths(textWithBreaks(p));
        if (ptxt) {
          basis.push({ label: lbl, text: ptxt });
          if (idx === 0) {
            var bEl = p.querySelector('b');
            var firstS = bEl ? scrubPaths((bEl.textContent || '').replace(/\s+/g, ' ').trim()) : '';
            if (firstS) {
              conclusion = firstS.replace(/[。；;\s]+$/, '');
              var rest = ptxt.indexOf(firstS) === 0 ? ptxt.slice(firstS.length).replace(/^[\s。；;\n]+/, '') : '';
              if (rest && !doneTxt) doneTxt = rest.replace(/\n+/g, ' ');
            }
          }
        }
      });
    }

    Array.prototype.forEach.call(cd.querySelectorAll('table.accept-ans-t'), function (tbl) {
      var rows = [];
      Array.prototype.forEach.call(tbl.querySelectorAll('tr'), function (tr) {
        var cells = [];
        Array.prototype.forEach.call(tr.querySelectorAll('th, td'), function (cell) {
          cells.push(scrubPaths((cell.textContent || '').replace(/\s+/g, ' ').trim()));
        });
        if (cells.some(Boolean)) rows.push(cells);
      });
      if (rows.length) basis.push({ label: '对比表', rows: rows });
    });

    var partsBox = cd.querySelector('.accept-parts');
    if (partsBox) {
      Array.prototype.forEach.call(partsBox.children, function (d) {
        var b = d.querySelector('b');
        var lbl = b ? (b.textContent || '').replace(/[:：\s]+$/, '').trim() : '依据';
        var cloneTxt = (d.textContent || '').replace(/\s+/g, ' ').trim();
        if (b) {
          var bRaw = (b.textContent || '').replace(/\s+/g, ' ').trim();
          if (cloneTxt.indexOf(bRaw) === 0) cloneTxt = cloneTxt.slice(bRaw.length).trim();
        }
        var val = scrubPaths(cloneTxt);
        if (!val) return;
        basis.push({ label: lbl || '依据', text: val });
        if ((lbl === '已做' || lbl === '结论' || lbl === '结果') && !conclusion) conclusion = val;
        else if ((lbl === '已核' || lbl === '核实') && !doneTxt) doneTxt = val;
        else if ((lbl === '下一步' || lbl === '还差' || lbl === '剩余') && !leftTxt) leftTxt = val;
      });
    }

    var gots = [];
    Array.prototype.forEach.call(cd.querySelectorAll('li.accept-got-i'), function (li) {
      var gt = scrubPaths((li.textContent || '').replace(/\s+/g, ' ').trim());
      if (gt) gots.push(gt);
    });
    if (gots.length) {
      var jGot = gots.join('；');
      basis.push({ label: '已做核对', text: jGot });
      if (!doneTxt) doneTxt = jGot;
    }

    var seeEl = cd.querySelector('.accept-see');
    if (seeEl) {
      var stxt = scrubPaths((seeEl.textContent || '').replace(/\s+/g, ' ').trim()).replace(/^去哪看\s*[:：]?\s*/, '');
      if (stxt) basis.push({ label: '去哪看', text: stxt });
    }

    var howEl = cd.querySelector('.accept-how');
    if (howEl) {
      var hItems = [];
      Array.prototype.forEach.call(howEl.querySelectorAll('li'), function (li) {
        var ht = scrubPaths((li.textContent || '').replace(/\s+/g, ' ').trim());
        if (ht) hItems.push(ht);
      });
      var hTxt = hItems.join(' · ') || scrubPaths((howEl.textContent || '').replace(/\s+/g, ' ').trim()).replace(/^怎么来的\s*[:：]?\s*/, '');
      if (hTxt) basis.push({ label: '怎么来的', text: hTxt });
    }

    if (liveTxt) basis.push({ label: '线上验证', text: liveTxt });

    // 只读摘录背景说明供检索（绝不移动、绝不折叠原决策卡上的 .otext DOM 节点）
    if (!basis.length) {
      Array.prototype.forEach.call(cd.querySelectorAll('.otext:not(.ocopy) .otext-b'), function (ob) {
        var ot = scrubPaths(textWithBreaks(ob));
        if (ot) basis.push({ label: '背景说明', text: ot });
      });
    }

    var timeParts = [];
    if (since) timeParts.push(since.replace('T', ' ').slice(0, 16));
    if (liveTxt) timeParts.push(liveTxt);

    var ansRec = answersMap && answersMap[cid] && typeof answersMap[cid] === 'object' ? answersMap[cid] : null;
    var userReply = null;
    if (ansRec && (ansRec.choice || ansRec.note)) {
      userReply = {
        choice: scrubPaths(ansRec.choice || ''),
        note: scrubPaths(ansRec.note || ''),
        ts: scrubPaths(ansRec.ts || '')
      };
    }

    var proposals = extractProposalsFromCard(cd, cid, since);

    return {
      cardAck: cid,
      cardNode: cd,
      linkedRows: linkedRows,
      asked: isAsked,
      accept: isAccept,
      doneState: doneState,
      conclusion: conclusion,
      done: doneTxt,
      left: leftTxt,
      dataTime: timeParts.join(' · '),
      question: origQ,
      basis: basis,
      proposals: proposals,
      ts: since,
      userReply: userReply
    };
  }

  function normalizeProposalUrl(raw) {
    var s = String(raw || '').trim();
    if (!s || /[\x00-\x1f\x7f]/.test(s)) return '';
    try {
      var base = (typeof location !== 'undefined' && location.origin && location.origin !== 'null') ? location.origin : 'http://127.0.0.1';
      var u = new URL(s, base + '/');
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      var host = (u.hostname || '').toLowerCase();
      if (!(host === '127.0.0.1' || host === 'localhost' || host === '::1' || /\.localhost$/.test(host))) return '';
      var p = (u.pathname || '').replace(/^\/+/, '');
      if (p.indexOf('proposals/') !== 0) return '';
      var rel = p.slice('proposals/'.length);
      var dec = decodeURIComponent(rel);
      if (!rel || /[\/\\]|\.\./.test(dec) || !/\.html?$/i.test(dec) || /-留档\.html?$/i.test(dec)) return '';
      var frag = u.hash && /^#[A-Za-z0-9._:-]{1,80}$/.test(u.hash) ? u.hash : '';
      return 'proposals/' + rel + frag;
    } catch (e) {
      return '';
    }
  }

  function mergeProposalLists(listA, listB) {
    var byUrl = Object.create(null);
    var order = [];
    [listA, listB].forEach(function (src) {
      if (!Array.isArray(src)) return;
      src.forEach(function (item) {
        if (!item || typeof item !== 'object') return;
        var norm = normalizeProposalUrl(item.url);
        if (!norm) return;
        var lbl = scrubPaths(String(item.label || '').replace(/[↗→\s]+$/, '').trim()).slice(0, 24);
        if (!byUrl[norm]) {
          byUrl[norm] = { url: norm, label: lbl || '打开原方案', card_ack: String(item.card_ack || ''), ts: String(item.ts || '') };
          order.push(norm);
        } else {
          if (lbl && (byUrl[norm].label === '打开原方案' || lbl !== '打开原方案')) byUrl[norm].label = lbl;
          if (item.card_ack) byUrl[norm].card_ack = String(item.card_ack);
          if (item.ts) byUrl[norm].ts = String(item.ts);
        }
      });
    });
    return order.map(function (u) { return byUrl[u]; });
  }

  function extractProposalsFromCard(cd, cid, since) {
    var out = [];
    var accUrl = cd && cd.getAttribute ? cd.getAttribute('data-accept-url') : '';
    if (accUrl) out.push({ url: accUrl, label: '打开原方案', card_ack: cid || '', ts: since || '' });
    if (cd && cd.querySelectorAll) {
      Array.prototype.forEach.call(cd.querySelectorAll('a[href]'), function (a) {
        var href = a.getAttribute('href') || '';
        var db = a.querySelector('.deep-b');
        var lbl = (db ? db.textContent : a.textContent) || '';
        out.push({ url: href, label: lbl, card_ack: cid || '', ts: since || '' });
      });
    }
    return mergeProposalLists(out, []);
  }

  function isLedgerCrow(r) {
    if (!r || !r.getAttribute || !r.getAttribute('data-status')) return false;
    if (r.closest && (r.closest('.fsx-blk') || r.closest('.fsx-dg-keep') || r.closest('.fsx-dg-rest') || r.closest('.ans-hist-panel'))) {
      return false;
    }
    var cd = r.closest && r.closest('article.card');
    if (cd) {
      var cid = cd.getAttribute('data-ack') || '';
      if (MACHINE_CARD_RE.test(cid)) return false;
      if (cd.querySelector && cd.querySelector('.ans-note, .opts')) return false;
    }
    return true;
  }

  function parseStoredRecord(r) {
    var raw = r.getAttribute('data-answer-record');
    if (!raw) return null;
    try {
      var obj = JSON.parse(raw);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    } catch (e) {
      return null;
    }
  }

  function sanitizeBasisList(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (b) {
      if (!b || typeof b !== 'object') return;
      var lbl = scrubPaths(b.label || '依据') || '依据';
      if (Array.isArray(b.rows)) {
        var rows = b.rows.map(function (row) {
          return Array.isArray(row) ? row.map(function (c) { return scrubPaths(c); }) : [];
        }).filter(function (row) { return row.some(Boolean); });
        if (rows.length) out.push({ label: lbl, rows: rows });
      } else {
        var txt = scrubPaths(b.text || '');
        if (txt) out.push({ label: lbl, text: txt });
      }
    });
    return out;
  }

  function extractRowDom(r, openCard) {
    var ack = (r.getAttribute('data-ack') || '').trim();
    var name = r.getAttribute('data-name') || '';
    var asked = r.getAttribute('data-asked') === '1';
    var seenAttr = r.getAttribute('data-answer-seen') === '1' || r.classList.contains('r-seen');
    var live = scrubPaths(r.getAttribute('data-live') || '');
    var etaWhat = scrubPaths(r.getAttribute('data-eta-what') || '');
    var waitFor = scrubPaths(r.getAttribute('data-wait-for') || '');
    var dataSum = scrubPaths(r.getAttribute('data-sum') || '');
    var ts = r.getAttribute('data-txt-at') || r.getAttribute('data-upd') || r.getAttribute('data-created') || r.getAttribute('data-fp0') || '';

    var bEl = r.querySelector('.txt > b') || r.querySelector('b');
    var rawTitle = bEl ? scrubPaths((bEl.textContent || '').replace(/\s+/g, ' ').trim()) : '';

    var whyEl = r.querySelector('.txt .why');
    var resEl = r.querySelector('.txt .res');
    var whyRaw = whyEl ? (whyEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    whyRaw = whyRaw.replace(/\s*·\s*并进了\s*\d+\s*件\s*[:：][\s\S]*$/, '').trim();
    var resRaw = resEl ? (resEl.textContent || '').replace(/\s+/g, ' ').trim() : '';

    var mergedQs = [];
    Array.prototype.forEach.call(r.querySelectorAll('[data-merge-items]'), function (mi) {
      try {
        var arr = JSON.parse(mi.getAttribute('data-merge-items') || '[]');
        if (Array.isArray(arr)) {
          arr.forEach(function (pair) {
            if (Array.isArray(pair) && pair[1]) {
              var mt = scrubPaths(pair[1]);
              if (mt && mt.indexOf('【信箱') !== 0) mergedQs.push(mt);
            }
          });
        }
      } catch (e) {}
    });

    var cols = splitWhyColumns(whyRaw);
    var resClean = scrubPaths(resRaw);
    var state = classifyRowState(r, openCard ? openCard.cardNode : null);

    var conclusion = '', doneTxt = '', leftTxt = '';
    if (state === 'doing') {
      conclusion = cols.conc;
      doneTxt = cols.done;
      leftTxt = cols.next || etaWhat || (waitFor ? waitFor.replace(/^日子\s*[:：]\s*/, '') : '');
    } else {
      if (!isMechSummary(dataSum)) conclusion = dataSum;
      if (resClean && !isMechSummary(resClean)) {
        if (!conclusion) conclusion = resClean;
        else if (resClean !== conclusion) doneTxt = resClean;
      }
      if (!conclusion && cols.conc) conclusion = cols.conc;
      if (!doneTxt && cols.done) doneTxt = cols.done;
      if (state === 'seen' && etaWhat && !/交回答卡|挂卡/.test(etaWhat)) {
        leftTxt = etaWhat;
      }
    }

    var tParts = [];
    if (ts) tParts.push(ts.replace('T', ' ').slice(0, 16));
    if (live) tParts.push('线上读回 · ' + live);

    var basis = [];
    var cleanWhy = scrubPaths(whyRaw);
    if (cleanWhy && !RAW_QUOTE_RE.test(cleanWhy)) basis.push({ label: '现状依据', text: cleanWhy });
    if (resClean && !isMechSummary(resClean)) basis.push({ label: '结论记录', text: resClean });
    if (live) basis.push({ label: '线上验证', text: live });

    var isQuestionRow = Boolean(
      asked ||
      r.getAttribute('data-answer-seen') === '1' ||
      SEEN_SUM_RE.test(dataSum) ||
      (TITLE_PRE_RE.test(rawTitle) && rawTitle.slice(0, 16).indexOf('问') >= 0) ||
      (r.getAttribute('data-origin') === 'you' && QUESTION_HINT_RE.test(rawTitle))
    );

    var fullQ = rawTitle;
    if (mergedQs.length) {
      var extraQ = mergedQs.filter(function (q) { return fullQ.indexOf(q) < 0; });
      if (extraQ.length) fullQ = fullQ + '（追问：' + extraQ.join('；') + '）';
    }

    return {
      ack: ack,
      rowNode: r,
      shortTitle: deriveShortTitle(name, rawTitle),
      question: fullQ,
      state: state,
      seen: seenAttr || state === 'seen',
      conclusion: conclusion,
      done: doneTxt,
      left: leftTxt,
      dataTime: tParts.join(' · '),
      basis: basis,
      ts: ts,
      isQuestionRow: isQuestionRow
    };
  }

  function buildAnswerItems() {
    var st = pageState();
    var openCardsByRow = Object.create(null);
    var orphanCards = [];

    Array.prototype.forEach.call(document.querySelectorAll('article.card[data-ack]'), function (cd) {
      var p = extractCardPayload(cd, st.answersMap);
      if (!p) return;
      if (p.linkedRows.length) {
        p.linkedRows.forEach(function (rk) {
          if (!openCardsByRow[rk] || p.asked) openCardsByRow[rk] = p;
        });
      } else if (p.asked || p.basis.length) {
        orphanCards.push(p);
      }
    });

    var mergedOrigByTarget = Object.create(null);
    var archivedRows = [];
    if (st.archiveDoc) {
      Array.prototype.forEach.call(st.archiveDoc.querySelectorAll('.crow[data-ack]'), function (ar) {
        var into = (ar.getAttribute('data-merged-into') || '').trim();
        if (into) {
          var origRaw = ar.getAttribute('data-merge-original') || '';
          var tmpTxt = '';
          if (origRaw) {
            try {
              var dp = new DOMParser().parseFromString(origRaw, 'text/html');
              tmpTxt = scrubPaths((dp.body ? dp.body.textContent : '') || '');
            } catch (e) {}
          }
          if (!tmpTxt) tmpTxt = scrubPaths((ar.textContent || '').replace(/\s+/g, ' ').trim());
          if (tmpTxt) {
            if (!mergedOrigByTarget[into]) mergedOrigByTarget[into] = [];
            mergedOrigByTarget[into].push(tmpTxt);
          }
        } else if (ar.getAttribute('data-status')) {
          archivedRows.push(ar);
        }
      });
    }

    var liveRows = [];
    Array.prototype.forEach.call(document.querySelectorAll('.crow[data-ack]'), function (r) {
      if (isLedgerCrow(r)) liveRows.push(r);
    });

    var itemsByKey = Object.create(null);
    var orderedKeys = [];

    function registerRow(r, isArchived, orderIdx) {
      var rk = (r.getAttribute('data-ack') || '').trim();
      if (!rk || itemsByKey[rk]) return;
      var stored = parseStoredRecord(r);
      var cardP = !isArchived ? openCardsByRow[rk] : null;
      var dom = extractRowDom(r, cardP);

      if (mergedOrigByTarget[rk]) {
        mergedOrigByTarget[rk].forEach(function (mq) {
          if (mq && dom.question.indexOf(mq) < 0) {
            dom.question = (dom.question + ' ' + mq).trim();
          }
        });
      }

      if (!stored && !cardP && !dom.isQuestionRow && !dom.conclusion && !dom.basis.length) return;

      var prevConc = stored ? scrubPaths(stored.conclusion || '') : '';
      var cardConc = cardP ? scrubPaths(cardP.conclusion || '') : '';
      var domConc = scrubPaths(dom.conclusion || '');
      var conclusion = cardConc || (!isMechSummary(domConc) ? ((dom.state === 'seen' && prevConc && stored && stored.has_card_basis) ? prevConc : domConc) : '') || prevConc;

      var doneTxt = (cardP && cardP.done) || (!isMechSummary(dom.done) && dom.done) || (stored && scrubPaths(stored.done || '')) || '';
      var state = dom.state;
      var leftTxt = '';
      if (state === 'done' || (cardP && (cardP.doneState === 'done' || cardP.doneState === 'na') && !cardP.left)) {
        leftTxt = '无';
      } else {
        var rawLeft = (cardP && cardP.left) || dom.left || (stored && scrubPaths(stored.left || '')) || '';
        leftTxt = /^(?:[^，,。；;]{0,16})?(?:交回答卡|挂回答卡|挂卡)$/.test(rawLeft) ? '无' : rawLeft;
      }

      var cardBasis = cardP ? sanitizeBasisList(cardP.basis) : [];
      var storedBasis = stored ? sanitizeBasisList(stored.basis) : [];
      var domBasis = sanitizeBasisList(dom.basis);
      var basis = cardBasis.length ? cardBasis.slice() : (storedBasis.length ? storedBasis.slice() : []);
      var basisJoined = basis.map(function (b) { return b.text || ''; }).join(' ');
      domBasis.forEach(function (db) {
        if (db.text && basisJoined.indexOf(db.text) < 0) basis.push(db);
      });

      var question = scrubPaths((stored && stored.question) || (cardP && cardP.question) || dom.question || '');
      if (dom.question && dom.question.length > question.length && dom.question.indexOf(question) >= 0) {
        question = dom.question;
      }
      var shortTitle = dom.shortTitle && dom.shortTitle !== '历史问题'
        ? dom.shortTitle
        : deriveShortTitle('', (stored && stored.short_title) || question || conclusion);

      var dataTime = scrubPaths((cardP && cardP.dataTime) || dom.dataTime || (stored && stored.data_time) || '');
      var ts = (cardP && cardP.ts) || dom.ts || (stored && stored.ts) || '';

      var history = [];
      if (stored && Array.isArray(stored.history)) {
        stored.history.forEach(function (h) {
          if (!h || typeof h !== 'object') return;
          history.push({
            ts: scrubPaths(h.ts || ''),
            conclusion: scrubPaths(h.conclusion || ''),
            done: scrubPaths(h.done || ''),
            left: scrubPaths(h.left || ''),
            dataTime: scrubPaths(h.data_time || ''),
            basis: sanitizeBasisList(h.basis),
            userReply: h.user_reply && typeof h.user_reply === 'object' ? {
              choice: scrubPaths(h.user_reply.choice || ''),
              note: scrubPaths(h.user_reply.note || ''),
              ts: scrubPaths(h.user_reply.ts || '')
            } : null
          });
        });
      }
      if (cardP && cardP.userReply) {
        history.push({
          ts: cardP.userReply.ts || ts,
          conclusion: conclusion,
          done: doneTxt,
          left: leftTxt,
          dataTime: dataTime,
          basis: [],
          userReply: cardP.userReply
        });
      }
      if (!history.length && (conclusion || doneTxt)) {
        history.push({
          ts: ts,
          conclusion: conclusion,
          done: doneTxt,
          left: leftTxt,
          dataTime: dataTime,
          basis: []
        });
      }

      var proposals = mergeProposalLists(stored && stored.proposals, cardP && cardP.proposals);

      itemsByKey[rk] = {
        key: rk,
        ack: rk,
        shortTitle: shortTitle,
        question: question,
        state: state,
        conclusion: conclusion || '处理中',
        done: doneTxt || (state === 'done' ? conclusion : '推进核实中'),
        left: leftTxt || (state === 'done' ? '无' : '无额外剩余项'),
        dataTime: dataTime || (ts ? ts.replace('T', ' ').slice(0, 16) : '未记录时间'),
        basis: basis,
        proposals: proposals,
        history: history,
        ts: ts,
        isArchived: isArchived,
        isQuestion: Boolean(stored || (cardP && cardP.asked) || dom.isQuestionRow),
        rowNode: isArchived ? null : r,
        cardNode: cardP ? cardP.cardNode : null,
        orderIdx: orderIdx
      };
      orderedKeys.push(rk);
    }

    liveRows.forEach(function (r, idx) { registerRow(r, false, idx); });
    archivedRows.forEach(function (r, idx) { registerRow(r, true, liveRows.length + idx); });

    orphanCards.forEach(function (p, idx) {
      var ck = p.cardAck || ('card-' + idx);
      if (itemsByKey[ck]) return;
      itemsByKey[ck] = {
        key: ck,
        ack: ck,
        shortTitle: deriveShortTitle('', p.question || p.conclusion),
        question: p.question || p.conclusion,
        state: 'doing',
        conclusion: p.conclusion || '待你查看',
        done: p.done || '已整理卡面说明',
        left: p.left || '等你查看确认',
        dataTime: p.dataTime || '刚刚',
        basis: sanitizeBasisList(p.basis),
        history: p.userReply ? [{ ts: p.userReply.ts, conclusion: p.conclusion, done: p.done, left: p.left, userReply: p.userReply }] : [],
        ts: p.ts || '',
        isArchived: false,
        isQuestion: true,
        rowNode: null,
        cardNode: p.cardNode,
        orderIdx: liveRows.length + archivedRows.length + idx
      };
      orderedKeys.push(ck);
    });

    return orderedKeys.map(function (k) { return itemsByKey[k]; });
  }

  function searchableText(it) {
    var out = [
      it.ack,
      it.shortTitle,
      it.question,
      it.conclusion,
      it.done,
      it.left,
      it.dataTime
    ];
    (it.basis || []).forEach(function (b) {
      out.push(b.label || '');
      if (Array.isArray(b.rows)) {
        b.rows.forEach(function (r) { out.push(r.join(' ')); });
      } else {
        out.push(b.text || '');
      }
    });
    (it.history || []).forEach(function (h) {
      out.push(h.conclusion || '', h.done || '', h.left || '', h.dataTime || '');
      (h.basis || []).forEach(function (b) {
        if (Array.isArray(b.rows)) b.rows.forEach(function (r) { out.push(r.join(' ')); });
        else out.push(b.text || '');
      });
      if (h.userReply) out.push(h.userReply.choice || '', h.userReply.note || '');
    });
    return out.filter(Boolean).join('\n').toLowerCase();
  }

  function filterAndRank(items, query, stateFilter) {
    var qNorm = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    var tokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
    var scored = [];

    items.forEach(function (it) {
      if (stateFilter && stateFilter !== 'all' && it.state !== stateFilter) return;
      if (!tokens.length) {
        if (stateFilter === 'all' && !it.isQuestion) return;
        scored.push({ score: it.isQuestion ? 10 : 1, ts: it.ts || '', ord: -it.orderIdx, it: it });
        return;
      }
      var hay = searchableText(it);
      for (var i = 0; i < tokens.length; i++) {
        if (hay.indexOf(tokens[i]) < 0) return;
      }
      var sTitle = (it.shortTitle || '').toLowerCase();
      var sConc = (it.conclusion || '').toLowerCase();
      var sDone = ((it.done || '') + ' ' + (it.left || '')).toLowerCase();
      var sBasis = (it.basis || []).map(function (b) {
        return Array.isArray(b.rows) ? b.rows.map(function (r) { return r.join(' '); }).join(' ') : (b.text || '');
      }).join(' ').toLowerCase();

      var sc = it.isQuestion ? 10 : 0;
      tokens.forEach(function (tok) {
        if (sTitle.indexOf(tok) >= 0) sc += 30;
        if (sConc.indexOf(tok) >= 0) sc += 24;
        if (sBasis.indexOf(tok) >= 0 || sDone.indexOf(tok) >= 0) sc += 18;
        else sc += 10;
      });
      scored.push({ score: sc, ts: it.ts || '', ord: -it.orderIdx, it: it });
    });

    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (b.ts !== a.ts) return b.ts > a.ts ? 1 : -1;
      return b.ord - a.ord;
    });
    return scored.map(function (x) { return x.it; });
  }

  function jumpToTarget(it) {
    var target = it.cardNode && document.contains(it.cardNode) && !it.cardNode.classList.contains('partial-src-card')
      ? it.cardNode
      : (it.rowNode && document.contains(it.rowNode) ? it.rowNode : null);
    if (!target) return;
    for (var p = target.parentElement; p; p = p.parentElement) {
      if (p.tagName === 'DETAILS') p.open = true;
    }
    target.classList.remove('r-hide');
    try {
      var rect = target.getBoundingClientRect();
      var top = Math.max(0, rect.top + (window.pageYOffset || document.documentElement.scrollTop || 0) - 96);
      window.scrollTo({ top: top, behavior: 'smooth' });
    } catch (e) {
      try { window.scrollTo(0, 0); } catch (_) {}
    }
  }

  function renderItemNode(it, st) {
    var det = mk('details', 'ans-hist-item');
    det.setAttribute('data-hist-key', it.key);
    det.setAttribute('data-hist-state', it.state);
    if (st.openKeys[it.key]) det.open = true;
    det.addEventListener('toggle', function () {
      if (det.open) st.openKeys[it.key] = 1;
      else delete st.openKeys[it.key];
    });

    var sum = mk('summary', 'ans-hist-sum');
    var top = mk('div', 'ans-hist-top');
    var badge = mk('span', 'ans-hist-st', it.state === 'doing' ? '在做' : it.state === 'seen' ? '已看回答' : '已完成');
    if (it.state === 'doing') badge.classList.add('ans-hist-st-doing');
    else if (it.state === 'seen') badge.classList.add('ans-hist-st-seen');
    else badge.classList.add('ans-hist-st-done');
    top.appendChild(badge);

    top.appendChild(mk('span', 'ans-hist-title', it.shortTitle));
    var shortWhen = (it.ts ? it.ts.replace('T', ' ').slice(5, 16) : '') || (it.isArchived ? '留档' : '');
    if (shortWhen) top.appendChild(mk('span', 'ans-hist-when', shortWhen));
    sum.appendChild(top);

    var kv = mk('div', 'ans-hist-kv');
    [
      ['最新结论：', it.conclusion],
      ['已做：', it.done],
      ['剩余：', it.left]
    ].forEach(function (pair) {
      if (!pair[1]) return;
      var row = mk('div', 'ans-hist-kv-row');
      row.appendChild(mk('span', 'ans-hist-kv-k', pair[0]));
      row.appendChild(mk('span', 'ans-hist-kv-v', pair[1]));
      kv.appendChild(row);
    });
    sum.appendChild(kv);
    det.appendChild(sum);

    var body = mk('div', 'ans-hist-detail');

    // 1. 原问
    var secQ = mk('div', 'ans-hist-sec');
    secQ.appendChild(mk('div', 'ans-hist-sec-h', '原问'));
    secQ.appendChild(mk('div', 'ans-hist-sec-b', it.question || it.shortTitle));
    body.appendChild(secQ);

    // 2. 数据时间
    var secT = mk('div', 'ans-hist-sec');
    secT.appendChild(mk('div', 'ans-hist-sec-h', '数据时间'));
    secT.appendChild(mk('div', 'ans-hist-sec-b', it.dataTime));
    body.appendChild(secT);

    // 3. 完整分段依据
    var secB = mk('div', 'ans-hist-sec');
    secB.appendChild(mk('div', 'ans-hist-sec-h', '完整分段依据'));
    if (it.basis && it.basis.length) {
      it.basis.forEach(function (b) {
        var bWrap = mk('div', 'ans-hist-basis-item');
        bWrap.appendChild(mk('div', 'ans-hist-basis-lbl', b.label || '依据'));
        if (Array.isArray(b.rows) && b.rows.length) {
          var tw = mk('div', 'ans-hist-tbl-wrap');
          var tbl = mk('table', 'ans-hist-tbl');
          var thead = document.createElement('thead');
          var hr = document.createElement('tr');
          b.rows[0].forEach(function (c) { hr.appendChild(mk('th', '', c)); });
          thead.appendChild(hr);
          tbl.appendChild(thead);
          if (b.rows.length > 1) {
            var tbody = document.createElement('tbody');
            b.rows.slice(1).forEach(function (rCells) {
              var tr = document.createElement('tr');
              rCells.forEach(function (c) { tr.appendChild(mk('td', '', c)); });
              tbody.appendChild(tr);
            });
            tbl.appendChild(tbody);
          }
          tw.appendChild(tbl);
          bWrap.appendChild(tw);
        } else {
          bWrap.appendChild(mk('div', 'ans-hist-basis-txt', b.text || ''));
        }
        secB.appendChild(bWrap);
      });
    } else {
      secB.appendChild(mk('div', 'ans-hist-sec-b', it.conclusion));
    }
    body.appendChild(secB);

    // 4. 历史轮次与回复
    var secH = mk('div', 'ans-hist-sec');
    secH.appendChild(mk('div', 'ans-hist-sec-h', '历史记录'));
    var hList = mk('div', 'ans-hist-hlist');
    (it.history || []).forEach(function (h) {
      var segs = [];
      if (h.ts) segs.push(h.ts.replace('T', ' ').slice(0, 16));
      if (h.conclusion) segs.push('结论：' + h.conclusion);
      if (h.done && h.done !== h.conclusion) segs.push('已做：' + h.done);
      if (h.left) segs.push('剩余：' + h.left);
      if (h.userReply && (h.userReply.choice || h.userReply.note)) {
        segs.push('你的回复：' + [h.userReply.choice, h.userReply.note].filter(Boolean).join(' · '));
      }
      if (segs.length) hList.appendChild(mk('div', 'ans-hist-hrow', segs.join(' ｜ ')));
    });
    secH.appendChild(hList);
    body.appendChild(secH);

    var hasJump = (it.cardNode && document.contains(it.cardNode)) || (it.rowNode && document.contains(it.rowNode));
    var props = Array.isArray(it.proposals) ? it.proposals : [];
    if (hasJump || props.length) {
      var acts = mk('div', 'ans-hist-acts');
      props.forEach(function (p) {
        var pl = mk('a', 'ans-hist-prop', (p.label || '打开原方案') + ' ↗');
        pl.href = p.url;
        pl.target = '_blank';
        pl.rel = 'noopener';
        pl.setAttribute('data-proposal-url', p.url);
        if (it.ack) pl.setAttribute('data-row-ack', it.ack);
        acts.appendChild(pl);
      });
      if (hasJump) {
        var jump = mk('a', 'ans-hist-jump', it.cardNode && !it.cardNode.classList.contains('partial-src-card') ? '定位在挂卡片 →' : '定位台账原行 →');
        jump.href = '#' + (it.ack ? 'row-' + it.ack : '');
        jump.addEventListener('click', function (ev) {
          ev.preventDefault();
          jumpToTarget(it);
        });
        acts.appendChild(jump);
      }
      body.appendChild(acts);
    }

    det.appendChild(body);
    return det;
  }

  var panelEl = null, inputEl = null, clearBtn = null, countEl = null, listHost = null, pillsMap = Object.create(null);
  var syncingRfind = false;

  function syncOtherRfinds(val, sourceInput) {
    if (syncingRfind) return;
    syncingRfind = true;
    try {
      Array.prototype.forEach.call(document.querySelectorAll('.rfind'), function (other) {
        if (other !== sourceInput && other.value !== val) {
          other.value = val;
          other.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    } finally {
      syncingRfind = false;
    }
  }

  function ensurePanel() {
    var ledger = document.querySelector('#fsx-ledger');
    var zy = document.getElementById(['zone-', '你交代的'].join(''));
    var ye = document.querySelector('#yours-empty');
    var fsx = document.getElementById(['fsx', 'host'].join('-'));
    var zq = document.getElementById(['zone-', '要你的'].join(''));
    var anchor = ledger || zy || null;
    var hostParent = anchor && anchor.parentNode;
    if (!hostParent && ye && ye.parentNode) {
      hostParent = ye.parentNode;
      anchor = ye.nextSibling;
    } else if (!hostParent && fsx && fsx.parentNode) {
      hostParent = fsx.parentNode;
      anchor = fsx.nextSibling;
    } else if (!hostParent && zq && zq.parentNode) {
      hostParent = zq.parentNode;
      anchor = zq.nextSibling;
    }
    if (!hostParent) return null;

    if (!panelEl || !document.contains(panelEl)) {
      panelEl = mk('section', 'ans-hist-panel');
      panelEl.setAttribute('data-ans-hist-panel', '1');
      var bar = mk('div', 'ans-hist-bar');
      bar.appendChild(mk('span', 'ans-hist-label', '历史回答检索'));

      inputEl = mk('input', 'rfind');
      inputEl.type = 'search';
      inputEl.classList.add('ans-hist-input');
      inputEl.placeholder = '搜问题 / 回答正文 / 依据（已看 · 已完成 · 在做）';
      inputEl.setAttribute('aria-label', '全文检索历史回答');
      inputEl.value = pageState().query;

      clearBtn = mk('button', 'ans-hist-clear', '清空');
      clearBtn.type = 'button';
      clearBtn.hidden = !inputEl.value;

      var filters = mk('div', 'ans-hist-filters');
      [
        ['all', '全部'],
        ['doing', '在做'],
        ['seen', '已看回答'],
        ['done', '已完成']
      ].forEach(function (pair) {
        var btn = mk('button', 'ans-hist-pill', pair[1]);
        btn.type = 'button';
        btn.setAttribute('data-hist-filter', pair[0]);
        if (pageState().filter === pair[0]) btn.classList.add('ans-hist-pill-on');
        btn.addEventListener('click', function () {
          var st = pageState();
          st.filter = st.filter === pair[0] && pair[0] !== 'all' ? 'all' : pair[0];
          renderResults();
        });
        pillsMap[pair[0]] = btn;
        filters.appendChild(btn);
      });

      countEl = mk('span', 'ans-hist-count', '');
      listHost = mk('div', '');

      inputEl.addEventListener('input', function () {
        var st = pageState();
        st.query = inputEl.value || '';
        clearBtn.hidden = !st.query;
        syncOtherRfinds(st.query, inputEl);
        renderResults();
      });
      inputEl.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape' && inputEl.value) {
          ev.preventDefault();
          inputEl.value = '';
          pageState().query = '';
          clearBtn.hidden = true;
          syncOtherRfinds('', inputEl);
          renderResults();
        }
      });
      clearBtn.addEventListener('click', function () {
        inputEl.value = '';
        pageState().query = '';
        clearBtn.hidden = true;
        syncOtherRfinds('', inputEl);
        renderResults();
        try { inputEl.focus(); } catch (e) {}
      });

      bar.appendChild(inputEl);
      bar.appendChild(clearBtn);
      bar.appendChild(filters);
      bar.appendChild(countEl);
      panelEl.appendChild(bar);
      panelEl.appendChild(listHost);
      hostParent.insertBefore(panelEl, anchor || null);
    }
    return panelEl;
  }

  function renderResults() {
    if (!ensurePanel()) return;
    var st = pageState();
    Object.keys(pillsMap).forEach(function (k) {
      pillsMap[k].classList.toggle('ans-hist-pill-on', st.filter === k);
    });
    if (inputEl && document.activeElement !== inputEl && inputEl.value !== st.query) {
      inputEl.value = st.query;
    }
    if (clearBtn) clearBtn.hidden = !st.query;

    var allItems = buildAnswerItems();
    var activeSearch = Boolean(String(st.query || '').trim()) || st.filter !== 'all';
    var matched = filterAndRank(allItems, st.query, st.filter);

    listHost.textContent = '';
    if (!activeSearch) {
      var qCount = matched.length;
      countEl.textContent = qCount ? ('共 ' + qCount + ' 条问答') : '';
      if (!qCount) return;
      var shown = st.showAllIdle ? matched : matched.slice(0, IDLE_SHOW);
      var listEl = mk('div', 'ans-hist-list');
      shown.forEach(function (it) { listEl.appendChild(renderItemNode(it, st)); });
      listHost.appendChild(listEl);
      if (matched.length > IDLE_SHOW) {
        var moreBtn = mk('button', 'ans-hist-more', st.showAllIdle ? '收起其余历史回答 ▴' : ('展开其余 ' + (matched.length - IDLE_SHOW) + ' 条历史回答 ▸'));
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', function () {
          st.showAllIdle = !st.showAllIdle;
          renderResults();
        });
        listHost.appendChild(moreBtn);
      }
      return;
    }

    countEl.textContent = '找到 ' + matched.length + ' 条';
    if (!matched.length) {
      listHost.appendChild(mk('div', 'ans-hist-empty', '没有匹配的历史回答，换个关键词或切换状态试试。'));
      return;
    }
    var resList = mk('div', 'ans-hist-list');
    matched.forEach(function (it) { resList.appendChild(renderItemNode(it, st)); });
    listHost.appendChild(resList);
  }

  function loadAuxiliarySources() {
    if (!IS_HTTP) return;
    var pg = currentPageName();
    if (!/\.html?$/i.test(pg) || pg === 'index.html' || /-留档\.html?$/i.test(pg)) return;
    var st = pageState();
    if (!st.archiveFetched) {
      st.archiveFetched = true;
      var archName = pg.replace(/\.html?$/i, '') + '-留档.html';
      var archUrl = './' + encodeURIComponent(archName);
      fetch(archUrl, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .then(function (html) {
          if (!html) return;
          st.archiveDoc = new DOMParser().parseFromString(html, 'text/html');
          renderResults();
        })
        .catch(function () {});
    }
    var ansUrl = '/_answers?page=' + encodeURIComponent(pg);
    fetch(ansUrl, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && j.answers && typeof j.answers === 'object' && !Array.isArray(j.answers)) {
          st.answersMap = j.answers;
          renderResults();
        }
      })
      .catch(function () {});
  }

  document.addEventListener('input', function (ev) {
    var t = ev && ev.target;
    if (!t || !t.classList || !t.classList.contains('rfind') || t === inputEl || syncingRfind) return;
    var st = pageState();
    if (st.query !== (t.value || '')) {
      st.query = t.value || '';
      if (inputEl) inputEl.value = st.query;
      if (clearBtn) clearBtn.hidden = !st.query;
      renderResults();
    }
  });

  document.addEventListener('click', function (ev) {
    var t = ev && ev.target;
    if (t && t.closest && t.closest('.rack')) {
      setTimeout(renderResults, 0);
    }
  });

  function paintRowProposals() {
    Array.prototype.forEach.call(document.querySelectorAll('.crow[data-ack]'), function (r) {
      if (!isLedgerCrow(r)) return;
      var stored = parseStoredRecord(r);
      var props = mergeProposalLists(stored && stored.proposals, []);
      var existing = r.querySelector(':scope > .txt > .row-proposal-bar, :scope > .row-proposal-bar');
      if (!props.length) {
        if (existing) existing.remove();
        return;
      }
      var sig = props.map(function (p) { return p.url + '|' + p.label; }).join(';');
      if (existing && existing.getAttribute('data-prop-sig') === sig) return;
      if (existing) existing.remove();
      var bar = mk('span', 'row-proposal-bar');
      bar.setAttribute('data-prop-sig', sig);
      var rAck = (r.getAttribute('data-ack') || '').trim();
      props.forEach(function (p) {
        var a = mk('a', 'row-proposal-link', (p.label && p.label !== '打开原方案' ? p.label : '打开原方案') + ' ↗');
        a.href = p.url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.setAttribute('data-proposal-url', p.url);
        if (rAck) a.setAttribute('data-row-ack', rAck);
        a.title = '打开本行关联的原方案页并继续补充';
        a.addEventListener('click', function (ev) { ev.stopPropagation(); });
        bar.appendChild(a);
      });
      var host = r.querySelector(':scope > .txt') || r;
      host.appendChild(bar);
    });
  }

  function refreshAll() {
    try { paintRowProposals(); } catch (e) {}
    try { renderResults(); } catch (e) {}
  }

  var prevFmt = window.__formatNumberedLists;
  if (typeof prevFmt === 'function') {
    window.__formatNumberedLists = function (root) {
      var res = prevFmt(root);
      if (!root || root === document) refreshAll();
      return res;
    };
  }
  window.__ansHistSearch = { refresh: refreshAll, reloadSources: loadAuxiliarySources };

  function init() {
    refreshAll();
    loadAuxiliarySources();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
