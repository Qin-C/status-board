(function(){
  'use strict';
  var main=document.getElementById('plan');
  var decs=[].slice.call(document.querySelectorAll('.decision'));
  var touched={}, stamp={}, kept={}, timers={};
  var pendingWrites=[],localAnswers=Object.create(null),loadWarning='';
  /* 依据: 逐行回答要求用「没选」标记空行，与 plan.py 的 ROW_UNANSWERED 一致。 */
  var ROW_UNANSWERED='没选', ROW_SKIP='跳过';
  var OTHER='其他(我自己写)';
  var page=(function(){
    try{var p=decodeURIComponent(location.pathname.split('/').pop()||'');return p||'index.html';}
    catch(e){return 'index.html';}
  })();
  var online=/^https?:$/.test(location.protocol)&&typeof window.fetch==='function';
  var LS='plan-answers:'+page;

  function z(n){return (n<10?'0':'')+n;}
  function mmdd(ts){var t=new Date(ts);if(isNaN(t.getTime()))return '';return z(t.getMonth()+1)+'-'+z(t.getDate());}
  function note(d){return d.querySelector('.note');}
  /* 1113 按组批量定(```batch,负责人:「我不可能点105次」):点一个选项定整组;清单里勾「例外」的条目名随回答一起记下 */
  function isBatch(d){return d.hasAttribute('data-batch');}
  function isRow(d){return d.hasAttribute('data-row-of');}
  /* ⭐ 1212 #5e19(方案页验收附一段话):识别通过 / 不通过验收题(含显式 data-accept=1),确保旁边有可选补充框,
     不填照旧能交,填了随答复一起存。
     否过什么、为什么:⛔ 否过增加「部分通过」第三档选项 —— 保持通过 / 不通过二选一,
       不扰乱现有答案语义与汇总口径;介于两者之间的意见统一写在可选补充框里。 */
  function isAccept(d){
    if(d.getAttribute('data-accept')==='1')return true;
    var vals=[].slice.call(d.querySelectorAll('input[type=radio]')).map(function(r){return r.value;});
    return vals.indexOf('通过')>=0&&vals.indexOf('不通过')>=0;
  }
  function ensureAcceptNote(d){
    var n=note(d);
    if(!n){
      n=document.createElement('textarea');
      n.className='note';n.rows=2;
      var ans=d.querySelector('.ans');
      if(ans&&ans.parentNode)ans.parentNode.insertBefore(n,ans);
      else d.appendChild(n);
    }
    if(isAccept(d)){
      d.classList.add('decision-accept');
      if(!d.querySelector('.accept-note-lab')){
        var lab=document.createElement('label');
        lab.className='accept-note-lab';
        lab.textContent='附一段补充（可选）：不填照旧能交；填了会随「通过 / 不通过」一起送给这条线';
        n.parentNode.insertBefore(lab,n);
      }
      if(!n.placeholder||n.placeholder.indexOf('想补一段')>=0){
        n.placeholder='可选：写一句补充说明（比如先通过但下次注意、或不通过差在哪），不填照旧能交';
      }
    }
    return n;
  }
  decs.forEach(ensureAcceptNote);
  function excs(d){return [].slice.call(d.querySelectorAll('input.batch-exc-c:checked')).map(function(x){return x.value;});}
  function cur(d){
    var c=d.querySelector('input[type=radio]:checked');
    var o={choice:c?c.value:(isRow(d)?ROW_UNANSWERED:(kept[d.id]||'')),note:note(d).value.trim()};
    if(isRow(d))o.auto=!c&&!d.rowSkipped&&!o.note;
    if(isBatch(d))o.exc=excs(d);
    return o;
  }
  function legacyPlaceholder(d,a){return isRow(d)&&a.choice===ROW_UNANSWERED&&!a.note;}
  function batchSaid(d,c){
    if(!isBatch(d))return '';
    var n=d.getAttribute('data-batch')||'';
    return '(整组 '+n+' 条)'+(c.exc&&c.exc.length?'　例外 '+c.exc.length+' 条:'+c.exc.join('、'):'　没有例外');
  }

  function isDelivered(d){return !!touched[d.id]&&!d.delivery;}

  function paint(){
    decs.forEach(function(d,i){
      [].forEach.call(d.querySelectorAll('.opt'),function(o){o.classList.toggle('sel',o.querySelector('input').checked);});
      var done=isDelivered(d);
      d.classList.toggle('done',done);
      var k=d.querySelector('.k');
      if(k)k.textContent='要你定 '+(i+1)+' / '+decs.length;
      var clear=d.querySelector('.row-clear');
      if(clear){
        clear.hidden=!d.rowSkipped&&!d.querySelector('input[type=radio]:checked');
        d.querySelector('.row-skip').hidden=!!d.rowSkipped;
      }
      var c=cur(d);
      if(c.auto)d.setAttribute('data-answer-placeholder','auto');
      else d.removeAttribute('data-answer-placeholder');
      if(d.hasAttribute('data-section-pick')){
        var summary=document.getElementById(d.id+'-summary');
        if(summary)summary.textContent=cur(d).choice;
      }
      var t=document.querySelector('.toc a[data-d="'+d.id+'"]');if(t)t.classList.toggle('done',done);
      if(isBatch(d)){
        var ex=excs(d),sn=d.querySelector('.batch-exc-n');
        [].forEach.call(d.querySelectorAll('.batch-item'),function(li){var cb=li.querySelector('input.batch-exc-c');li.classList.toggle('exc',!!(cb&&cb.checked));});
        if(sn)sn.textContent=ex.length?('已勾 '+ex.length+' 条例外'):'';
      }
      var a=d.querySelector('.ans'),retry=d.querySelector('.answer-retry');
      var message=loadWarning||(c.auto?ROW_UNANSWERED:'');
      if(done){
        var day=mmdd(stamp[d.id]);
        message='已交'+(day?' '+day:'')+'：'+(c.choice||'(只写了补充)')+batchSaid(d,c)+(c.note?'　补充：'+c.note:'');
      }else if(d.delivery==='local'){message='这是本机存的,还没同步';}
      else if(d.delivery==='pending'){message='正在交…';}
      else if(d.delivery==='failed'){message='';}
      if(!done&&d.cacheFailed)message+=(message?' · ':'')+'没存进本机，请保留此页再试';
      a.textContent=message;
      a.hidden=!message;
      retry.hidden=d.delivery!=='failed'&&d.delivery!=='local';
      retry.textContent=d.delivery==='local'?'交这份答复':'没交上,再点一次';
    });
    [].forEach.call(document.querySelectorAll('.batch-rows'),function(group){
      var link=document.querySelector('.toc a[data-d="'+group.id+'"]');
      if(link)link.classList.toggle('done',!decs.some(function(d){return d.getAttribute('data-row-of')===group.id&&!d.classList.contains('done');}));
    });
    var b=document.getElementById('next');
    if(!decs.length){b.hidden=true;return;}
    var left=decs.filter(function(d){return !isDelivered(d);}).length;
    b.textContent=left?('还有 '+left+' 个要定 ↓'):'都定了 ✓';
    b.classList.toggle('zero',!left);
  }

  function dock(d,on){
    var n=note(d),sp=d.querySelector('.note-spacer');
    if(on){
      if(!sp){sp=document.createElement('div');sp.className='note-spacer';n.parentNode.insertBefore(sp,n);}
      sp.style.height=n.offsetHeight+'px';
      var tag=d.querySelector('.dock-tag');
      if(!tag){tag=document.createElement('div');tag.className='dock-tag';n.parentNode.insertBefore(tag,n);}
      tag.textContent='正在回答:'+(d.getAttribute('data-q')||'');   // 1020 晚负责人:这行字滚动时会被页面内容盖住 ⇒ 改成贴在输入框顶上的实底标签(样式在 plan.css)
      d.classList.add('docked');
      tag.style.bottom=(14+n.offsetHeight-1)+'px';   // 和输入框贴成一体,中间不留缝
    }else{
      d.classList.remove('docked');
      if(sp)sp.remove();
      var t=d.querySelector('.dock-tag');if(t)t.remove();
    }
  }

  function answerMap(value){return value&&typeof value==='object'&&!Array.isArray(value);}
  function readLocal(){
    var raw=localStorage.getItem(LS);
    if(raw===null)return;
    var parsed=JSON.parse(raw);
    if(!answerMap(parsed)||Object.keys(parsed).some(function(id){
      var a=parsed[id];
      return !answerMap(a)||typeof a.choice!=='string'||typeof a.note!=='string'||
        (a.except!==undefined&&!Array.isArray(a.except));
    }))throw new Error('invalid local answers');
    Object.assign(localAnswers,parsed);
  }
  function saveLocal(d){
    var c=cur(d);
    if(touched[d.id]){
      var a={choice:storedChoice(d,c),note:c.note,ts:stamp[d.id],pending:!isDelivered(d)};
      if(c.auto)a.auto=true;
      if(c.exc)a.except=c.exc;
      localAnswers[d.id]=a;
    }else{delete localAnswers[d.id];}
    try{
      localStorage.setItem(LS,JSON.stringify(localAnswers));
      d.cacheFailed=false;
    }catch(e){d.cacheFailed=true;}
  }

  // 依据：板页 kit.js 以写入回执显示已交，恢复副本不自动重交。
  // 否过「先标已交」：503 时服务端没有答复，卡上却已完成。
  function postAnswer(body,keep){
    return fetch('/_answer',{method:'POST',headers:{'Content-Type':'application/json'},keepalive:!!keep,
      body:JSON.stringify(body)});
  }
  function getAnswers(){
    return fetch('/_answers?page='+encodeURIComponent(page),{cache:'no-store'});
  }
  function checkResponse(r){if(!r.ok)throw new Error('answer request failed');return r;}
  function storedChoice(d,c){
    if(isRow(d)&&c.choice===ROW_UNANSWERED)return d.rowSkipped?ROW_SKIP:'';
    return c.choice;
  }
  function send(d,keep){
    clearTimeout(timers[d.id]);delete timers[d.id];
    var edit=d.answerEdit,c=cur(d);
    d.delivery='pending';
    saveLocal(d);
    paint();
    var body=c.auto?{page:page,id:d.id,clear:true}:
      {page:page,id:d.id,q:d.getAttribute('data-q')||'',choice:storedChoice(d,c),note:c.note,ts:stamp[d.id]};
    if(c.exc)body.except=c.exc;      /* 按组题:例外条目(空数组 = 整组照办、没有例外) */
    var request;
    try{request=online?postAnswer(body,keep):Promise.reject(new Error('offline'));}
    catch(e){request=Promise.reject(e);}
    return request.then(checkResponse).then(function(){
      if(d.answerEdit===edit){
        d.delivery='';
        if(c.auto)delete touched[d.id];
        saveLocal(d);
        paint();
      }
    },function(e){
      if(d.answerEdit===edit){
        d.delivery='failed';
        paint();
      }
      throw e;
    });
  }
  function record(d,delay){
    touched[d.id]=1;stamp[d.id]=new Date().toISOString();
    d.answerEdit={};
    d.delivery='pending';
    saveLocal(d);
    if(submit&&!submit.disabled)submit.textContent='全部发给 AI';
    paint();
    clearTimeout(timers[d.id]);
    timers[d.id]=setTimeout(function(){sendRecorded(d);},delay);
  }
  function sendRecorded(d,keep){
    clearTimeout(timers[d.id]);delete timers[d.id];
    var edit=d.answerEdit;
    function write(){if(d.answerEdit===edit)return send(d,keep);}
    // 同一张卡顺序落盘，前一次回执也不能替后一次编辑标已交。
    var p=(d.answerWrite?d.answerWrite.then(write):write()).catch(function(){/* send 已在卡上报错 */});
    d.answerWrite=p;
    pendingWrites.push(p);
    p.then(function(){
      if(d.answerWrite===p)delete d.answerWrite;
      pendingWrites.splice(pendingWrites.indexOf(p),1);
    });
  }
  function flush(keep){decs.forEach(function(d){if(timers[d.id])sendRecorded(d,keep);});}

  function submitRows(button){
    button.disabled=true;button.textContent='正在发送…';
    main.inert=true;
    // 先等正在写的请求落盘，再存整页快照，最后用原有接口一次标记整页已交。
    flush(false);
    var answeredRows=decs.filter(function(d){return isRow(d)&&!cur(d).auto;});
    // 12-07 审计数出 13 条自动「没选」被认成答复。否过给 POST 加 auto：现接口只落盘已知字段。
    // 页面标记空行，整页提交只给实际答复打提交时间。
    Promise.all(pendingWrites)
      .then(function(){
        var now=new Date().toISOString();
        return Promise.allSettled(decs.filter(function(d){return touched[d.id]||answeredRows.indexOf(d)>=0;}).map(function(d){
          touched[d.id]=1;stamp[d.id]=now;
          return send(d);
        })).then(function(results){
          if(results.some(function(r){return r.status==='rejected';}))throw new Error('incomplete row writes');
        });
      })
      .then(getAnswers)
      .then(checkResponse).then(function(r){return r.json();})
      .then(function(j){
        if(!j||!j.answers)throw new Error('invalid answers');
        var ids=Object.keys(j.answers).filter(function(id){
          var a=j.answers[id];
          return a&&(a.note||a.quote||(a.choice&&!(id.indexOf('row.')===0&&a.choice===ROW_UNANSWERED)));
        });
        if(!answeredRows.every(function(d){return ids.indexOf(d.id)>=0;}))throw new Error('rows missing');
        if(!ids.length)return false;
        return postAnswer({page:page,submit:ids}).then(checkResponse).then(function(r){return r.json();})
          .then(function(saved){
            if(saved.submitted!==ids.length)throw new Error('incomplete submit');
            return true;
          });
      })
      .then(function(sent){paint();button.textContent=sent?'已发给 AI ✓':'这页没有答复可交';},function(){button.textContent='发送失败，点此重试';})
      .then(function(){main.inert=false;button.disabled=false;});
  }

  if(online&&decs.some(isRow)){
    var submit=document.createElement('button'),resp=document.getElementById('resp');
    submit.id='row-submit';submit.type='button';submit.textContent='全部发给 AI';
    resp.parentNode.insertBefore(submit,resp);
    submit.addEventListener('click',function(){submitRows(submit);});
  }

  function apply(ans){
    if(!ans||typeof ans!=='object')return;
    decs.forEach(function(d){
      var a=ans[d.id];
      if(!a||touched[d.id]||legacyPlaceholder(d,a))return;
      if(isRow(d))d.rowSkipped=a.choice===ROW_SKIP;
      var radios=[].slice.call(d.querySelectorAll('input[type=radio]')),hit=null;
      radios.forEach(function(r){if(r.value===a.choice)hit=r;});
      if(hit){hit.checked=true;}
      else{radios.forEach(function(r){r.checked=false;});if(a.choice)kept[d.id]=String(a.choice);}
      note(d).value=a.note||'';
      if(isBatch(d)){var ex=Array.isArray(a.except)?a.except.map(String):[];
        [].forEach.call(d.querySelectorAll('input.batch-exc-c'),function(cb){cb.checked=ex.indexOf(cb.value)>=0;});}
      touched[d.id]=1;stamp[d.id]=a.ts||'';
    });
    paint();
  }
  function applyLocal(ans){
    decs.forEach(function(d){if(ans[d.id]&&!touched[d.id]&&!legacyPlaceholder(d,ans[d.id]))d.delivery='local';});
    apply(ans);
  }
  function load(){
    var cacheUnreadable=false;
    try{readLocal();}catch(e){cacheUnreadable=true;}
    function restoreLocal(){
      loadWarning=cacheUnreadable?'本机副本读不出来':'答复暂时读不出来';
      applyLocal(localAnswers);
    }
    if(!online){restoreLocal();return;}
    getAnswers().then(checkResponse).then(function(r){return r.json();}).then(function(j){
      if(!j||!answerMap(j.answers))throw new Error('invalid answers');
      seedRefresh(j);
      var pending=Object.create(null);
      Object.keys(localAnswers).forEach(function(id){
        var a=localAnswers[id],remote=j.answers[id];
        if(a.pending&&(!remote||a.ts>remote.ts))pending[id]=a;
      });
      applyLocal(pending);
      apply(j.answers);
      decs.forEach(function(d){if(isDelivered(d))saveLocal(d);});
    }).catch(restoreLocal);
  }

  decs.forEach(function(d){
    var status=d.querySelector('.ans'),retry=document.createElement('button');
    status.setAttribute('role','status');
    retry.type='button';retry.className='answer-retry';retry.hidden=true;
    status.after(retry);
    retry.addEventListener('click',function(){record(d,0);});
    var clear=d.querySelector('.row-clear');
    if(clear){
      var skip=document.createElement('button');
      skip.type='button';skip.className='row-clear row-skip';skip.textContent=ROW_SKIP;
      clear.after(skip);
      skip.addEventListener('click',function(){
        var picked=d.querySelector('input[type=radio]:checked');
        if(picked)picked.checked=false;
        d.rowSkipped=true;
        record(d,400);
        clear.focus();
      });
      clear.addEventListener('click',function(){
        var picked=d.querySelector('input[type=radio]:checked');
        if(picked)picked.checked=false;
        d.rowSkipped=false;
        record(d,400);
        (picked||skip).focus();
      });
    }
    d.addEventListener('change',function(e){
      if(e.target&&e.target.type==='checkbox'&&e.target.classList.contains('batch-exc-c')){record(d,400);return;}
      if(!e.target||e.target.type!=='radio')return;
      delete kept[d.id];
      d.rowSkipped=false;
      record(d,400);
      if(e.target.getAttribute('data-other'))try{note(d).focus();}catch(x){}
    });
    d.addEventListener('click',function(e){
      var o=e.target&&e.target.closest?e.target.closest('.opt'):null;
      if(o&&o.querySelector('input').checked)record(d,400);
    });
    note(d).addEventListener('input',function(){record(d,900);});
    note(d).addEventListener('blur',function(){if(timers[d.id])sendRecorded(d);});
    /* 1020 负责人:「我一边看一边…用语音转文字的输入法来输入…这个时候我想要用那个鼠标滚轮往上去看方案板就看不了,它就会立马回到我这个输入框这里」
       浏览器每插入一个字都把光标拉回视野 ⇒ 输入框一获得焦点就停靠在屏幕底部(原位留一块同高的空白,页面不跳),
       光标一直在视野里,页面随便滚;失焦就放回原位。 */
    note(d).addEventListener('focus',function(){dock(d,true);});
    note(d).addEventListener('blur',function(){dock(d,false);});
  });
  window.addEventListener('pagehide',function(){flush(true);});

  document.getElementById('next').addEventListener('click',function(){
    var n=decs.filter(function(d){return !isDelivered(d);})[0]||decs[0];
    if(!n)return;
    try{n.scrollIntoView({behavior:'smooth',block:'center'});}catch(e){n.scrollIntoView();}
  });

  function text(){
    var title=main.getAttribute('data-title')||document.title,date=main.getAttribute('data-date')||'';
    var L=['回复「'+title+'」'+(date?'('+date+')':''),''];
    if(!decs.length)L.push('(这一页没有要你定的题)');
    decs.forEach(function(d,i){
      var c=cur(d);
      var q=d.getAttribute('data-q')||'';
      if(isRow(d))L.push(q+' → '+c.choice);
      else{
        L.push((i+1)+'. '+q);
        L.push('   → '+(c.choice||'(没选)')+(isBatch(d)?'(整组 '+d.getAttribute('data-batch')+' 条)':'')+(touched[d.id]?'':'　(没点开，按建议)'));
      }
      if(c.exc&&c.exc.length)L.push('   例外(不按整组办):'+c.exc.join('、'));
      if(c.note)L.push('   补充：'+c.note.replace(/\n/g,'\n        '));
      else if(c.choice===OTHER)L.push('   补充：(还没写)');
    });
    return L.join('\n');
  }
  var dlg=document.getElementById('dlg'),out=document.getElementById('out'),ok=document.getElementById('ok');
  document.getElementById('resp').addEventListener('click',function(){
    flush(false);
    out.textContent=text();ok.textContent='';
    if(dlg.showModal)dlg.showModal();else dlg.setAttribute('open','');
  });
  document.getElementById('close').addEventListener('click',function(){
    if(dlg.close)dlg.close();else dlg.removeAttribute('open');
  });
  /* 只复制到剪贴板,不自动发送 */
  document.getElementById('copy').addEventListener('click',function(){
    var t=out.textContent;
    function done(){ok.textContent='已复制，粘回对话即可';}
    function fallback(){
      try{
        var r=document.createRange();r.selectNodeContents(out);
        var s=getSelection();s.removeAllRanges();s.addRange(r);
        if(document.execCommand('copy')){done();return;}
      }catch(e){}
      ok.textContent='没复制上,请手动选中复制';
    }
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done,fallback);}
    else fallback();
  });

  var ANNO_V2_PREFIX='anno52:';
  var ANNO_SERVER_MAX_BYTES=65536;

  function utf8ByteLength(text){
    var s=String(text||'');
    if(typeof TextEncoder==='function')return new TextEncoder().encode(s).length;
    return unescape(encodeURIComponent(s)).length;
  }

  function annotationQuote(text){
    return String(text||'').trim();
  }

  function annotationHash(text){
    var hash=2166136261;
    for(var i=0;i<text.length;i++)hash=Math.imul(hash^text.charCodeAt(i),16777619);
    return (hash>>>0).toString(16).padStart(8,'0');
  }

  function annotationId(quote,block,offset){
    // The suffix distinguishes repeated copies of the same quote.
    return 'anno-'+annotationHash(quote)+'.'+block+'.'+offset;
  }

  function parseAnnotationMeta(record){
    if(!record||typeof record.choice!=='string'||record.choice.indexOf(ANNO_V2_PREFIX)!==0)return null;
    try{
      var meta=JSON.parse(record.choice.slice(ANNO_V2_PREFIX.length));
      if(meta&&meta.v===2)return meta;
    }catch(e){}
    return null;
  }

  function annotations(pick){
    var editor=document.getElementById('anno-editor'),form=document.getElementById('anno-form');
    var input=document.getElementById('anno-note'),excerpt=document.getElementById('anno-quote');
    var sendButton=document.getElementById('anno-send'),remove=document.getElementById('anno-remove');
    var close=document.getElementById('anno-close'),status=document.getElementById('anno-status');
    var blocksSelector='.lead,p,li,h3,h4,td,th,figcaption,pre,.t';
    var excluded='.decision,.batch-rows,.toc,.anno-badge,.anno-orphan-bar,.sf-panel,.sf-versions,.sf-status-bar,nav,button,input,textarea,select,option,summary,svg,[contenteditable],[hidden]';
    var keyPattern=/^anno-([0-9a-f]{8})\.(\d+)\.(\d+)$/;
    var cacheKey=LS+':annotations',records={},candidate,active,pointerOnPick=false,request=false,changed=false,lastSubmittedKey='';

    function elementFor(node){
      return node&&node.nodeType===Node.ELEMENT_NODE?node:(node?node.parentElement:null);
    }
    function isHiddenNode(el){
      for(var cur=el;cur&&cur!==main&&cur!==document.body;cur=cur.parentElement){
        if(cur.hidden||cur.getAttribute('aria-hidden')==='true')return true;
        if(cur.style&&cur.style.display==='none')return true;
      }
      return false;
    }
    function owner(node){
      var element=elementFor(node);
      if(!element||element.closest(excluded)||isHiddenNode(element))return null;
      return element.closest(blocksSelector);
    }
    function sectionVersion(sec){
      if(!sec)return 0;
      var activeBtn=sec.querySelector('.sf-versions .sf-ver-btn[aria-pressed="true"]');
      if(activeBtn){
        var v=Number(activeBtn.getAttribute('data-ver'));
        if(!isNaN(v))return v;
      }
      var rev=sec.querySelector('.sf-body-rev');
      if(rev&&!isHiddenNode(rev)){
        var rv=Number(rev.getAttribute('data-ver')||'1');
        if(!isNaN(rv)&&rv>0)return rv;
      }
      return 0;
    }
    function scopeForSection(sec){
      if(!sec)return main;
      var ver=sectionVersion(sec);
      if(ver>0){
        var rev=sec.querySelector('.sf-body-rev');
        if(rev&&!isHiddenNode(rev))return rev;
      }
      return sec;
    }
    function visibleBlocks(root){
      var base=root||main;
      if(!base)return [];
      var inRev=base.classList&&base.classList.contains('sf-body-rev');
      return Array.from(base.querySelectorAll(blocksSelector)).filter(function(b){
        if(b.closest(excluded)||isHiddenNode(b))return false;
        if(!inRev&&b.closest('.sf-body-rev'))return false;
        return true;
      });
    }
    function blockText(block){
      return pieces(block).map(function(span){return span.node.data;}).join('');
    }
    function selectedText(range,node){
      if(!node.length||!range.intersectsNode(node))return null;
      var start=node===range.startContainer?range.startOffset:0;
      var end=node===range.endContainer?range.endOffset:node.length;
      if(start>=end)return null;
      return {start:start,end:end,text:node.data.slice(start,end)};
    }
    function pieces(block){
      var nodes=[],length=0,walk=document.createTreeWalker(block,NodeFilter.SHOW_TEXT);
      while(walk.nextNode()){
        var node=walk.currentNode;
        if(owner(node)!==block||!node.length)continue;
        nodes.push({node:node,start:length,end:length+node.length});
        length+=node.length;
      }
      return nodes;
    }

    function selected(){
      var selection=window.getSelection();
      if(!selection||selection.isCollapsed||!selection.rangeCount)return null;
      var range=selection.getRangeAt(0),start=range.startContainer;
      if(!main.contains(start)||!main.contains(range.endContainer))return null;
      var startElement=elementFor(start);
      if(startElement&&startElement.closest(excluded))return null;
      // Collect all body blocks covered by the range (supports both single-block and cross-paragraph selections).
      var common=range.commonAncestorContainer;
      var walk=document.createTreeWalker(common,NodeFilter.SHOW_TEXT);
      var node=common.nodeType===Node.TEXT_NODE?common:walk.nextNode();
      var hitBlocks=[],seen=new Set(),anchorSection=null;
      for(;node;node=walk.nextNode()){
        var piece=selectedText(range,node);
        if(!piece||!piece.text.trim())continue;
        var block=owner(node);
        if(!block)continue;
        var sec=block.closest('section[id]');
        if(!hitBlocks.length){
          anchorSection=sec;
        }else if(anchorSection&&sec!==anchorSection){
          break;
        }
        if(!seen.has(block)){
          seen.add(block);
          hitBlocks.push(block);
        }
      }
      if(!hitBlocks.length)return null;
      var scope=scopeForSection(anchorSection);
      var scopeBlocks=visibleBlocks(scope);
      var segments=[],firstRect=null;
      hitBlocks.forEach(function(blk){
        var bIdx=scopeBlocks.indexOf(blk);
        if(bIdx<0)return;
        var text='',startOff=null,endOff=0;
        pieces(blk).forEach(function(span){
          var hit=selectedText(range,span.node);
          if(!hit)return;
          if(startOff===null)startOff=span.start+hit.start;
          endOff=span.start+hit.end;
          if(!firstRect&&hit.text.trim()){
            var r=document.createRange();
            r.setStart(span.node,hit.start+hit.text.length-hit.text.trimStart().length);
            r.setEnd(span.node,hit.end);
            firstRect=r.getClientRects()[0];
          }
          text+=hit.text;
        });
        if(startOff===null||!text.trim())return;
        segments.push({block:blk,index:bIdx,start:startOff,end:endOff,text:text});
      });
      if(!segments.length||!firstRect)return null;
      // Trim leading whitespace on first segment and trailing whitespace on last segment.
      var firstSeg=segments[0];
      var leadTrim=firstSeg.text.length-firstSeg.text.trimStart().length;
      firstSeg.start+=leadTrim;
      firstSeg.text=firstSeg.text.trimStart();
      var lastSeg=segments[segments.length-1];
      var trailTrim=lastSeg.text.length-lastSeg.text.trimEnd().length;
      lastSeg.end-=trailTrim;
      lastSeg.text=lastSeg.text.trimEnd();
      segments=segments.filter(function(seg){return seg.text.length>0;});
      if(!segments.length)return null;
      firstSeg=segments[0];
      lastSeg=segments[segments.length-1];
      var rawQuote=segments.map(function(seg){return seg.text;}).join('\n');
      var quote=annotationQuote(rawQuote);
      if(!quote)return null;
      var title=anchorSection&&anchorSection.querySelector('h2 .t');
      var heading=title?pieces(title).map(function(span){return span.node.data;}).join(''):'结论';
      var secId=anchorSection?anchorSection.id:'';
      var ver=sectionVersion(anchorSection);
      var firstBlockFull=blockText(firstSeg.block);
      var lastBlockFull=blockText(lastSeg.block);
      var preCtx=firstBlockFull.slice(Math.max(0,firstSeg.start-24),firstSeg.start);
      var sufCtx=lastBlockFull.slice(lastSeg.end,lastSeg.end+24);
      var meta={
        v:2,sec:secId,ver:ver,
        sb:firstSeg.index,so:firstSeg.start,
        eb:lastSeg.index,eo:lastSeg.end,
        lens:segments.map(function(seg){return seg.text.length;}),
        pre:preCtx,suf:sufCtx,bh:annotationHash(firstBlockFull)
      };
      var globalBlocks=visibleBlocks(main);
      var idBlockIdx=globalBlocks.indexOf(firstSeg.block);
      if(idBlockIdx<0)idBlockIdx=firstSeg.index;
      return {
        id:annotationId(quote,idBlockIdx,firstSeg.start),
        quote:quote,
        section:heading,
        choice:ANNO_V2_PREFIX+JSON.stringify(meta),
        rect:firstRect
      };
    }

    function position(){
      if(!candidate||editor.open||pointerOnPick)return;
      var rect=candidate.rect,v=window.visualViewport;
      var left=v?v.offsetLeft:0,top=v?v.offsetTop:0,width=v?v.width:innerWidth,height=v?v.height:innerHeight;
      if(rect.bottom<top||rect.top>top+height){pick.hidden=true;return;}
      var x=Math.max(left+8,Math.min(rect.left,left+width-pick.offsetWidth-8));
      var y=rect.top-pick.offsetHeight-8;
      if(y<top+8)y=Math.min(rect.bottom+8,top+height-pick.offsetHeight-8);
      pick.style.left=x+'px';pick.style.top=y+'px';
    }
    function updateSelection(){
      if(editor.open||pointerOnPick)return;
      candidate=selected();
      pick.hidden=!candidate;
      position();
    }

    function buildSegMatch(scopeBlocks,blockIdx,startOff,parts){
      var segs=[];
      for(var k=0;k<parts.length;k++){
        var blk=scopeBlocks[blockIdx+k];
        if(!blk)return null;
        var text=blockText(blk);
        var part=parts[k];
        var sOff=k===0?startOff:text.indexOf(part);
        if(k>0&&sOff<0)return null;
        if(text.slice(sOff,sOff+part.length)!==part)return null;
        segs.push({block:blk,start:sOff,end:sOff+part.length,fullText:text});
      }
      return segs;
    }

    function scoreContext(segs,meta){
      var score=0;
      var first=segs[0],last=segs[segs.length-1];
      if(meta.pre){
        var gotPre=first.fullText.slice(Math.max(0,first.start-meta.pre.length),first.start);
        if(gotPre===meta.pre)score+=4;
        else if(meta.pre.length>=4&&gotPre.endsWith(meta.pre.slice(-4)))score+=1;
      }
      if(meta.suf){
        var gotSuf=last.fullText.slice(last.end,last.end+meta.suf.length);
        if(gotSuf===meta.suf)score+=4;
        else if(meta.suf.length>=4&&gotSuf.startsWith(meta.suf.slice(0,4)))score+=1;
      }
      if(meta.bh&&annotationHash(first.fullText)===meta.bh)score+=3;
      return score;
    }

    function anchor(record,id){
      var key=keyPattern.exec(id);
      if(!key||!record||typeof record.quote!=='string'||!record.quote)return null;
      var meta=parseAnnotationMeta(record);
      var parts=record.quote.split('\n');
      if(meta){
        var sec=meta.sec?main.querySelector('section[id="'+meta.sec.replace(/"/g,'\\"')+'"]'):null;
        if(meta.sec&&!sec)return null;
        if(sec&&sectionVersion(sec)!==Number(meta.ver||0))return {hiddenByVersion:true,sec:sec};
        var scopeBlocks=visibleBlocks(scopeForSection(sec));
        // 1. Exact coordinate match (supports both single-block and cross-paragraph spans).
        if(typeof meta.sb==='number'&&typeof meta.so==='number'){
          var exact=buildSegMatch(scopeBlocks,meta.sb,meta.so,parts);
          if(exact){
            var okCtx=true;
            if(meta.pre&&exact[0].fullText.slice(Math.max(0,exact[0].start-meta.pre.length),exact[0].start)!==meta.pre)okCtx=false;
            if(meta.suf&&exact[exact.length-1].fullText.slice(exact[exact.length-1].end,exact[exact.length-1].end+meta.suf.length)!==meta.suf)okCtx=false;
            if(okCtx||parts.length>1)return {segments:exact,sec:sec};
          }
        }
        // 2. Context-disambiguated relocation within the exact same section & version.
        var candidates=[];
        for(var bi=0;bi<=scopeBlocks.length-parts.length;bi++){
          var t0=blockText(scopeBlocks[bi]);
          var pos=t0.indexOf(parts[0]);
          while(pos>=0){
            var m=buildSegMatch(scopeBlocks,bi,pos,parts);
            if(m)candidates.push({segments:m,score:scoreContext(m,meta)});
            pos=t0.indexOf(parts[0],pos+1);
          }
        }
        if(!candidates.length)return null;
        if(candidates.length===1){
          var only=candidates[0];
          // If short phrase and context completely mismatched, refuse to mis-anchor.
          if(record.quote.length<12&&(meta.pre||meta.suf)&&only.score===0)return null;
          return {segments:only.segments,sec:sec};
        }
        candidates.sort(function(a,b){return b.score-a.score;});
        if(candidates[0].score>0&&candidates[0].score>candidates[1].score){
          return {segments:candidates[0].segments,sec:sec};
        }
        return null;
      }
      // Legacy annotation (no anno52: metadata) — preserve full readability & backward compatibility.
      var allBlocks=visibleBlocks(main);
      var legacyBlk=allBlocks[Number(key[2])],legacyStart=Number(key[3]);
      if(legacyBlk){
        var legacySec=legacyBlk.closest('section[id]');
        if(legacySec&&sectionVersion(legacySec)>0)return {hiddenByVersion:true,sec:legacySec};
        var legacyText=blockText(legacyBlk);
        if(legacyText.slice(legacyStart,legacyStart+record.quote.length)===record.quote){
          return {segments:[{block:legacyBlk,start:legacyStart,end:legacyStart+record.quote.length,fullText:legacyText}],sec:legacySec};
        }
      }
      // Unique unambiguous fallback for legacy quotes when block indices shifted slightly.
      var legacyMatches=[];
      allBlocks.forEach(function(blk){
        var lSec=blk.closest('section[id]');
        if(lSec&&sectionVersion(lSec)>0)return;
        var txt=blockText(blk);
        var p=txt.indexOf(record.quote);
        while(p>=0){
          legacyMatches.push({block:blk,start:p,end:p+record.quote.length,fullText:txt,sec:lSec});
          p=txt.indexOf(record.quote,p+1);
        }
      });
      if(legacyMatches.length===1){
        return {segments:[legacyMatches[0]],sec:legacyMatches[0].sec};
      }
      return null;
    }

    function renderOrphanBars(orphans){
      main.querySelectorAll('.anno-orphan-bar').forEach(function(el){el.remove();});
      if(!orphans.length)return;
      var groups=new Map();
      orphans.forEach(function(item){
        var meta=parseAnnotationMeta(item.record);
        var host=(meta&&meta.sec&&main.querySelector('section[id="'+meta.sec.replace(/"/g,'\\"')+'"]'))||main;
        if(!groups.has(host))groups.set(host,[]);
        groups.get(host).push(item);
      });
      groups.forEach(function(items,host){
        var bar=document.createElement('div');
        bar.className='anno-orphan-bar';
        bar.setAttribute('role','region');
        bar.setAttribute('aria-label','未定位的历史批注');
        bar.style.cssText='margin:10px 0;padding:8px 12px;border:1px solid #e6c67c;background:#fffaf0;border-radius:8px;font-size:13px;color:#5a4107;';
        var title=document.createElement('div');
        title.style.cssText='font-weight:600;margin-bottom:6px;';
        title.textContent='有 '+items.length+' 条批注因正文变动未自动高亮（仍可查看或撤回）：';
        bar.appendChild(title);
        items.forEach(function(item){
          var btn=document.createElement('button');
          btn.type='button';
          btn.className='anno-orphan-btn';
          btn.dataset.anno=item.id;
          btn.style.cssText='display:inline-block;margin:2px 6px 2px 0;padding:4px 8px;border:1px solid #d9b45b;background:#fff;border-radius:6px;cursor:pointer;font-size:12px;color:#3d2b05;text-align:left;';
          var qPreview=item.record.quote.length>36?item.record.quote.slice(0,36)+'…':item.record.quote;
          btn.textContent='「'+qPreview+'」— '+(item.record.note||'');
          btn.addEventListener('click',function(){open(Object.assign({id:item.id},item.record));});
          bar.appendChild(btn);
        });
        host.insertBefore(bar,host.firstChild);
      });
    }

    function paintMarks(){
      main.querySelectorAll('.anno-badge').forEach(function(b){b.remove();});
      main.querySelectorAll('.anno-orphan-bar').forEach(function(el){el.remove();});
      main.querySelectorAll('mark.anno-mark').forEach(function(mark){
        var parent=mark.parentNode;
        mark.replaceWith.apply(mark,Array.from(mark.childNodes));parent.normalize();
      });
      var orphans=[];
      Object.keys(records).forEach(function(id){
        var record=records[id];
        var res=anchor(record,id);
        if(res&&res.hiddenByVersion)return;
        if(!res||!res.segments||!res.segments.length){
          orphans.push({id:id,record:record});
          return;
        }
        var lastMark=null;
        res.segments.forEach(function(seg){
          var spans=pieces(seg.block).filter(function(span){return span.start<seg.end&&span.end>seg.start;});
          spans.forEach(function(span){
            var text=span.node;
            var start=Math.max(0,seg.start-span.start),end=Math.min(text.length,seg.end-span.start);
            if(end<text.length)text.splitText(end);
            if(start>0)text=text.splitText(start);
            var mark=document.createElement('mark');
            mark.className='anno-mark';mark.dataset.anno=id;
            var meta=parseAnnotationMeta(record);
            if(meta)mark.dataset.annoVer=String(meta.ver||0);
            text.replaceWith(mark);mark.appendChild(text);
            lastMark=mark;
          });
        });
        if(lastMark){
          var badge=document.createElement('button');
          badge.type='button';badge.className='anno-badge';badge.dataset.anno=id;
          badge.textContent='批';badge.setAttribute('aria-label','查看批注：'+record.quote);
          lastMark.after(badge);
        }
      });
      renderOrphanBars(orphans);
    }

    function restore(data){
      records={};
      Object.keys(data||{}).forEach(function(id){
        var record=data[id];
        if(keyPattern.test(id)&&record&&typeof record.quote==='string'&&record.quote)records[id]=record;
      });
      try{localStorage.setItem(cacheKey,JSON.stringify(records));}catch(e){}
      paintMarks();
    }

    function open(item){
      active=item;candidate=null;pick.hidden=true;
      window.getSelection().removeAllRanges();
      excerpt.textContent=item.quote;excerpt.style.maxHeight='30vh';excerpt.style.overflow='auto';
      input.value=item.note||'';status.textContent='';
      remove.hidden=!records[item.id];
      sendButton.textContent=remove.hidden?'交':'保存修改';
      editor.showModal();
      input.focus();
    }

    function write(clear){
      if(request||!active)return;
      var value=input.value.trim();
      if(!clear&&!value){status.textContent='先写一句意见';input.focus();return;}
      var id=active.id,existing=records[id];
      // Prevent redundant duplicate POST when editing an unchanged saved annotation.
      if(!clear&&existing&&existing.quote===active.quote&&existing.note===value&&(existing.choice||'')===(active.choice||'')){
        status.textContent='内容未变化，无需重复提交';
        editor.close();
        return;
      }
      var submitKey=id+'|'+(clear?'CLEAR':'SAVE')+'|'+active.quote+'|'+value;
      if(submitKey===lastSubmittedKey&&!clear&&existing&&existing.note===value){
        editor.close();
        return;
      }
      var now=new Date().toISOString();
      var body=clear?{page:page,id:id,clear:true}:{
        page:page,id:id,q:'划句批注',quote:active.quote,section:active.section,note:value,ts:now,sub:now
      };
      if(!clear&&active.choice)body.choice=active.choice;
      if(window.__planKitTestSource===true)body.test_source=true;
      if(!clear){
        var payloadBytes=utf8ByteLength(JSON.stringify(body));
        if(payloadBytes>ANNO_SERVER_MAX_BYTES){
          status.textContent='批注内容超过服务端 '+ANNO_SERVER_MAX_BYTES+' 字节限制（当前 '+payloadBytes+' 字节），本次未保存，原文和意见已保留，请缩小划选范围或精简意见后重试';
          return;
        }
      }
      request=true;changed=true;sendButton.disabled=remove.disabled=close.disabled=true;
      status.textContent=clear?'正在撤回…':'正在提交…';
      Promise.resolve().then(function(){
        if(!online)throw new Error('offline');
        return postAnswer(body).then(function(r){
          if(r.ok)return r.json();
          return r.json().catch(function(){return null;}).then(function(errData){
            var msg=errData&&typeof errData.error==='string'&&errData.error?errData.error:'';
            if(!msg&&r.status===413)msg='批注内容超过服务端 '+ANNO_SERVER_MAX_BYTES+' 字节限制，本次未保存';
            var e=new Error(msg||('HTTP '+r.status));
            e.userMessage=msg?(msg+'，原文和意见已保留'):'';
            throw e;
          });
        });
      }).then(function(data){
        var saved=data.answers&&data.answers[id];
        if(!data.answers||(clear?saved:!saved||saved.quote!==body.quote||saved.note!==body.note||!saved.sub)){
          throw new Error('annotation was not saved');
        }
        lastSubmittedKey=clear?'':submitKey;
        restore(data.answers);
        editor.close();
        var badge=Array.from(main.querySelectorAll('.anno-badge')).find(function(b){return b.dataset.anno===id;});
        if(badge)badge.focus({preventScroll:true});
      }).catch(function(err){
        status.textContent=(err&&err.userMessage)?err.userMessage:(clear?'撤回失败，请重试':'提交失败，请重试');
      }).finally(function(){
        request=false;sendButton.disabled=remove.disabled=close.disabled=false;
      });
    }

    pick.addEventListener('pointerdown',function(e){pointerOnPick=true;e.preventDefault();});
    pick.addEventListener('pointercancel',function(){pointerOnPick=false;updateSelection();});
    pick.addEventListener('click',function(){pointerOnPick=false;if(candidate)open(records[candidate.id]?
      Object.assign({id:candidate.id},records[candidate.id]):candidate);});
    main.addEventListener('click',function(e){
      var verBtn=e.target&&e.target.closest?e.target.closest('.sf-ver-btn'):null;
      if(verBtn){setTimeout(paintMarks,30);return;}
      var hit=e.target.closest('.anno-mark,.anno-badge');
      if(!hit||!window.getSelection().isCollapsed)return;
      var id=hit.dataset.anno;
      if(records[id]){e.preventDefault();open(Object.assign({id:id},records[id]));}
    });
    document.addEventListener('selectionchange',updateSelection);
    window.addEventListener('pointerup',function(e){
      if(pointerOnPick&&!pick.contains(e.target)){pointerOnPick=false;}
      updateSelection();
    });
    window.addEventListener('scroll',updateSelection,{passive:true});
    window.addEventListener('resize',updateSelection);
    if(window.visualViewport)window.visualViewport.addEventListener('resize',updateSelection);
    form.addEventListener('submit',function(e){e.preventDefault();write(false);});
    remove.addEventListener('click',function(){write(true);});
    close.addEventListener('click',function(){editor.close();});
    editor.addEventListener('cancel',function(e){if(request)e.preventDefault();});

    // Expose hook for version-aware plugins and self-tests.
    window.__planKitAnnoV2={
      version:'anno54-plan-kit-v2',
      repaint:paintMarks,
      restore:restore
    };

    function loadCached(){
      try{restore(JSON.parse(localStorage.getItem(cacheKey)||'null'));}catch(e){}
    }
    if(online){
      getAnswers().then(checkResponse).then(function(r){return r.json();})
        .then(function(data){if(!changed)restore(data.answers);}).catch(function(){if(!changed)loadCached();});
    }else{loadCached();}
  }

  function answeringNow(){
    if(Object.keys(timers).length||pendingWrites.length)return true;
    if(main&&main.inert)return true;
    var annoEditor=document.getElementById('anno-editor');
    if(annoEditor&&annoEditor.open)return true;
    return decs.some(function(d){return d.delivery==='pending'||d.delivery==='failed'||d.delivery==='local';});
  }
  // 旧页由服务端提取下面的独立函数，只能从 DOM 判断编辑状态。
  // BEGIN shared plan refresh
  function planRefresh(page,online,read,busy,legacy){
    var SCROLL_KEY='plan-scroll:'+page;
    var COOLDOWN_MS=60000,POLL_MS=15000,UPD_IDLE=4000,AWAY_MS=60000;
    var loadedAt=Date.now(),lastAct=Date.now();
    var baseMtime=null,mtimeReady=false,updPending=false,inflight=false;

    function layoutUsable(){
      var d=document.documentElement;
      return !!(d&&d.clientWidth>0&&d.clientHeight>0);
    }
    function saveScroll(){
      if(!layoutUsable())return;
      try{sessionStorage.setItem(SCROLL_KEY,String(Math.round(window.scrollY||0)));}catch(e){}
    }
    (function restoreScroll(){
      var raw=null;
      try{
        raw=sessionStorage.getItem(SCROLL_KEY);
        if(raw!==null)sessionStorage.removeItem(SCROLL_KEY);
      }catch(e){return;}
      if(raw===null)return;
      var y=Number(raw);
      if(!isFinite(y)||y<0)return;
      try{history.scrollRestoration='manual';}catch(e){}
      function applyY(){if(layoutUsable())window.scrollTo(0,y);}
      applyY();
      requestAnimationFrame(function(){applyY();requestAnimationFrame(applyY);});
      window.addEventListener('load',applyY,{once:true});
    })();

    ['mousemove','scroll','keydown','click','touchstart'].forEach(function(ev){
      window.addEventListener(ev,function(){lastAct=Date.now();},{passive:true});
    });
    function awayNow(){
      return !document.hidden&&!document.hasFocus()&&Date.now()-lastAct>=AWAY_MS;
    }
    function editingNow(){
      var a=document.activeElement;
      return !!(a&&(a.tagName==='TEXTAREA'||a.tagName==='SELECT'||(a.tagName==='INPUT'&&!/^(button|checkbox|radio|submit)$/i.test(a.type||''))||a.isContentEditable));
    }
    function showUpdateHint(){
      updPending=true;
      var el=document.getElementById('plan-update-hint');
      if(!el){
        el=document.createElement('div');
        el.id='plan-update-hint';
        el.setAttribute('role','status');
        el.setAttribute('style','position:fixed;top:14px;right:14px;z-index:50;padding:8px 12px;border-radius:999px;background:#fff;color:#1c1b18;border:1px solid #d8d5ce;box-shadow:0 4px 16px rgba(0,0,0,.10);font-size:13px;line-height:1.3;pointer-events:none;');
        document.body.appendChild(el);
      }
      el.textContent='这一页有新版,停手就换上';
      el.hidden=false;
    }
    function doReload(){
      updPending=false;
      saveScroll();
      location.reload();
    }

    function seed(j){
      if(!mtimeReady&&j&&typeof j.mtime==='number'){baseMtime=j.mtime;mtimeReady=true;}
    }
    function tryReload(hintOnly){
      if(!updPending)return;
      var safe=layoutUsable()&&!editingNow()&&!busy();
      var idle=Date.now()-lastAct;
      if(safe&&(document.hidden ? Date.now()-loadedAt>=COOLDOWN_MS :
          awayNow()||(!legacy&&!hintOnly&&window.scrollY<=120&&idle>=UPD_IDLE))){
        doReload();
      }else{showUpdateHint();}
    }
    function checkUpdate(hintOnly){
      if(inflight||Date.now()-loadedAt<(hintOnly&&!legacy?POLL_MS:COOLDOWN_MS))return;
      if(!legacy&&!document.hidden&&Date.now()-lastAct<1500)return;
      inflight=true;
      read().then(function(j){
        inflight=false;
        if(!j||typeof j.mtime!=='number')return;
        seed(j);
        if(j.mtime===baseMtime)return;
        updPending=true;
        tryReload(hintOnly);
      }).catch(function(){inflight=false;});
    }
    if(online){
      if(legacy)read().then(seed).catch(function(){});
      document.addEventListener('visibilitychange',function(){
        if(document.hidden){tryReload(false);return;}
        requestAnimationFrame(function(){requestAnimationFrame(function(){
          if(layoutUsable())checkUpdate(true);
        });});
      });
      setInterval(function(){
        if(legacy||document.hidden||Date.now()-lastAct>=UPD_IDLE)checkUpdate(false);
      },POLL_MS);
      setInterval(function(){tryReload(false);},1000);
    }
    return seed;
  }
  // END shared plan refresh
  var seedRefresh=planRefresh(page,online,function(){
    return getAnswers().then(checkResponse).then(function(r){return r.json();})
      .then(function(j){return j&&answerMap(j.answers)?j:null;});
  },answeringNow,false);

  var pick=document.getElementById('anno-pick');
  if(pick)annotations(pick);
  paint();
  load();
})();
