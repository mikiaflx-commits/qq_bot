import {randomBytes} from 'node:crypto';
import {blocked,forDelivery} from './protection.mjs';
import {couldBeCommand} from './command.mjs';
import {hasImages} from './qq-images.mjs';
import {historyPage} from './history.mjs';
import {deletionRequest,deletionPreview,pageHint} from './task-deletion.mjs';
import {DAY, digest, evening, extract, latestCutoff, stamp, fullStamp, dayStart, defaultPushTime} from './digest.mjs';

export function checkGroups(groups) {
  if (!Array.isArray(groups) || !groups.length || groups.length > 12 ||
      groups.some(g => typeof g !== 'string' || !g || g.length > 24 || g !== g.trim() || /[【】\r\n]/.test(g)) ||
      new Set(groups).size !== groups.length) throw new Error('groups');
  return groups;
}

export function createAssistant({groups, store, send, getAI, getSchedule=()=>({pushTime:defaultPushTime,changedAt:0}), notice = () => {}, now = Date.now}) {
  checkGroups(groups);
  let state = store.read() ?? {owner:'', boundAt:0, current:'', rows:[], seen:[], last:null};
  let pin = '';
  let expires = 0;
  let chat,lastQuery;
  const save = next => {
    const saved=store.write(next);
    state = store.loadRows?(saved.state??saved):next;
    return saved?.added??[];
  };
  const fetchRows=(begin,end)=>store.loadRows?store.loadRows(begin,end):state.rows;
  const withArchivedGroups=rows=>[...new Set([...groups,...rows.map(r=>r.group)])];

  function prune(t) {
    const rows = store.localRetention ? state.rows.filter(r => groups.includes(r.group) && r.at >= t - 7 * DAY) : state.rows;
    const seen = state.seen.filter(e => e.at >= t - 7 * DAY);
    const current = groups.includes(state.current) ? state.current : '';
    if (rows.length !== state.rows.length || current !== state.current || seen.length !== state.seen.length) {
      save({...state, rows, current, seen});
    }
  }
  prune(now());

  function refreshCode(t) {
    if (!state.owner && t >= expires) {
      pin = randomBytes(6).toString('hex').toUpperCase();
      expires = t + 15 * 60000;
      notice('pin', '绑定 ' + pin);
    }
  }

  function lastStatus() {
    if (!state.last) return '还没有到首次推送时间';
    const result = {done:'平台已接受', pending:'发送结果未确认', failed:'发送未成功或未确认，请私聊发“日报”'}[state.last.status];
    return stamp(state.last.at) + '  ' + result;
  }

  const list = () => groups.map((g,i) => (i+1) + '. ' + g).join('\n');
  const help = () => [
    '【指令帮助】'+(state.chatActive?'AI 对话中':state.current?'正在收录【'+state.current+'】':'未选科目'),
    '切换 1 / 切换 科目名 · 连续收录文字',
    '退出 · 停止当前科目的连续收录，不结束 AI 对话',
    '单次收录示例　【' + groups[0] + '】明天开会，请带材料',
    '汇总 / 任务 / 信息 · 全部保留记录，可加群序号或群名',
    '下一页 / 上一页 · 翻页，或发“任务 1 第2页”',
    '日报 · 截至最近一次 '+getSchedule().pushTime+' 的统计区间',
    '历史 1 · 上一期日报，可回查 1 到 5 期',
    '汇总 1 / 日报 1 · 只看第一个群',
    '群列表 · 查看群名和序号',
    '状态 · 查看推送结果　帮助 · 查看指令',
    ...(getAI?['','使用AI · 根据全部保留文字提问，可附图',
      '对话中可说“给'+groups[0]+'新增任务，周五交报告”或“把交报告的截止日改成周六”。',
      '历史任务 · 查看服务器上的任务。对话中可按本页编号发“删除任务 2”，也可按内容请求删除。',
      '确认删除 · 核对删除预览后 5 分钟内单独发送，永久删除，无法撤销',
      '确认保存 / 取消 · 处理当前预览，5 分钟内有效',
      '关闭 / 结束 · 清空对话和未保存的预览。对话中也能查汇总、任务和信息，普通收录请先结束对话。',
      '启用 AI 后可直接发图片。原图会交给 OpenAI，请先遮盖隐私。',
      '指令可加 /，例如“/看看我的待办”。']:[]),
    '按你提交的时间归档，不读原群。'
  ].join('\n');
  const resolve = name => groups.includes(name) ? name : (/^[1-9]\d?$/.test(name) ? groups[Number(name)-1] : undefined);
  const unknown = '未匹配到设置中的群，未保存。请发“群列表”查看。';

  async function historyQuery(query,turnPage=false) {
    const {filter,only,end,page}=query;
    const numbered=!!(filter==='任务' && state.chatActive && store.deleteTasks && store.loadChatRows && getAI?.());
    const rows=(numbered?store.loadChatRows(0,end):fetchRows(0,end)).filter(r=>r.at<end);
    const result=historyPage(rows,{only,filter,page,archive:!!store.loadRows,numbered});
    if(result.empty){
      if(!turnPage)lastQuery=undefined;
      return result.empty;
    }
    lastQuery=query;
    const {title,list,footer}=result;
    if(numbered)return {content:list+footer+'\n本页编号 5 分钟内有效。可发“删除任务 1”查看删除预览。',taskIds:result.taskIds};
    // 查分类时直接返回实际保存值，避免让模型另判一次，或在筛选前丢掉旧任务。
    const analyze=!filter && !result.split && getAI?.();
    if(!analyze)return list+footer;
    const answer=await analyze({rows:result.rows,groups:withArchivedGroups(result.rows),
      begin:result.rows[0].at,end,title,requireCoverage:true});
    if(answer==='')return list+footer;
    if(!answer)return 'AI 暂时不可用，以下为规则摘要。\n'+list+footer;
    return (answer.length+footer.length<=1400?answer:list)+footer;
  }
  function reportRows(begin,end,only){
    return fetchRows(begin,end).filter(r=>r.at>=begin && r.at<end && (!only || r.group===only))
      .map(row=>({...row,items:row.items.filter(i=>!i.quiet||i.kind==='任务')})).filter(r=>r.items.length);
  }
  async function summarize(begin, end, title, only='') {
    const selected=reportRows(begin,end,only);
    const labels=withArchivedGroups(selected);
    let prefix='';
    const analyze=selected.length && getAI?.();
    if (analyze) {
      const answer=await analyze({rows:selected,groups:labels,begin,end,title});
      if (answer) return answer;
      if(answer!=='')prefix='AI 暂时不可用，以下为规则摘要。\n';
    }
    return prefix+digest(selected,labels,begin,end,title,only);
  }

  // 模式随绑定保留，问答正文只在内存中。退出时立即取消在途和排队中的请求。
  function discardDraft(session) {
    if(!session)return;
    clearTimeout(session.draft?.timer);
    session.draft=undefined;
    session.clarify=false;
    session.turn++;
  }
  function closeChat() {
    if (!chat) return;
    discardDraft(chat);
    chat.ai.signal.removeEventListener('abort',closeChat);
    chat.controller.abort();
    chat.history.length=0;
    chat.page=undefined;
    chat=undefined;
  }
  function sessionFor(ai){
    if(!chat){
      chat={ai,controller:new AbortController(),history:[],queue:Promise.resolve(),count:0,turn:0};
      ai.signal.addEventListener('abort',closeChat,{once:true});
    }
    return chat;
  }
  function confirmDraft(t,deleting=false) {
    const draft=chat?.draft;
    if(!draft || t>=draft.expires || chat.ai!==getAI?.() || chat.ai.signal.aborted ||
      draft.epoch!==store.epoch?.() || !state.chatActive) {
      if(draft)discardDraft(chat);
      if(deleting)return '没有有效的删除预览，未删除。请进入“使用AI”，重新指定任务。';
      return '没有有效的待保存预览，未写入。请在“使用AI”对话中重新说明要新增或修改的内容。';
    }
    if(deleting!==draft.deleting)return deleting?
      '当前是保存预览，没有删除任务。请先核对预览，或发“取消”。':
      '当前是删除预览，没有删除任务。请核对后单独发“确认删除”，或发“取消”。';
    discardDraft(chat);
    if(deleting){
      try {
        const removed=store.deleteTasks(draft.changes);
        // 云端删除会中止当前分析器，清空问答、列表编号和其他未完成请求。
        closeChat();
        lastQuery=undefined;
        if(!removed || removed!==draft.changes.length)return '删除结果无法核实，请在管理台核对。';
        return '已从服务器永久删除 '+removed+' 条任务。已清空本次问答和列表编号，仍在 AI 对话中。';
      } catch {
        return '未能删除，任务可能已变化或正在分类。请重新发送“历史任务”核对。';
      }
    }
    let count;
    try {
      count=store.applyChanges(draft.changes,t);
      if(!count || count!==draft.changes.length)return '保存结果无法核实，请先在管理台核对记录。';
    } catch {
      return '未能保存，原记录可能已变化或正在分类。请核对后重新提出请求。';
    }
    draft.memory.content=draft.memory.content.replace(/^尚未保存的变更预览/,'用户已确认，服务器已保存');
    const added=draft.changes.filter(c=>c.action==='add').length;
    const receipts=draft.changes.map(c=>{
      const words=Array.from(c.text||'');
      return '【'+c.group+'】'+c.kind+(c.priority?' · '+c.priority+'优先级':'')+'　'+
        words.slice(0,50).join('')+(words.length>50?'…':'');
    });
    return '已保存 '+count+' 条 · 新增 '+added+' 条，修改 '+(count-added)+' 条。\n'+
      receipts.join('\n')+'\n'+fullStamp(t)+'（北京时间）。仍在 AI 对话中，可继续提问。';
  }
  function converse(text,reply,attachments,hasAttachment) {
    const ai=getAI?.();
    if (!ai) return reply('AI 暂未启用，问题未归档。请在管理台启用 AI，或发“关闭”恢复收录。');
    if (attachments && (!text || text==='[图片]')) text='请解读这次附图，说明图中有哪些信息、任务和时间要求。';
    if (!text || /^\[(?:聊天记录|合并转发|图片|语音|文件|视频)\]$/.test(text)) {
      discardDraft(chat);
      return reply('请发送文字或直接发送图片。发“关闭”结束对话。');
    }
    if (text.length>4000) {
      discardDraft(chat);
      return reply('问题过长，请分段发送，每次最多 4000 个字符。');
    }
    const current=sessionFor(ai);
    const continuation=!!current.clarify;
    discardDraft(current);
    const request=deletionRequest(text);
    if(request && hasAttachment)return reply('删除请求请单独发送文字，不能根据附件删除。本次未删除。');
    if(request?.hint)return reply(request.hint);
    const deleting=!!(request?.byContent || request?.position);
    if(deleting && !store.deleteTasks)return reply('当前服务不支持删除预览，本次未删除。');
    const turn=current.turn;
    const page=current.page;
    if (current.count>=4) return reply('前面的问题仍在处理，请稍后再发这条。发“关闭”可取消。');
    current.count++;
    const work=current.queue.then(async()=>{
      if (current!==chat) return;
      const rows=store.loadChatRows?.()??fetchRows();
      const epoch=store.epoch?.();
      const taskIds=page && current.page===page && now()<page.expires && page.epoch===epoch &&
        page.edits===store.reportEpoch?.()?page.ids:undefined;
      if(request?.position && !taskIds)return reply(pageHint);
      const workspace=store.applyChanges?{groups,current:state.current,continuation,taskIds,
        matchDeletion:request?.byContent,readOnly:request?.readOnly}:undefined;
      const allGroups=withArchivedGroups(rows);
      let answer=request?.position?{}:await ai.chat({rows,groups:allGroups,text,attachments,history:current.history,
        signal:current.controller.signal,workspace});
      if (current!==chat) return;
      if(deleting){
        if(turn!==current.turn || epoch!==store.epoch?.())return reply('本次预览已取消，未删除。');
        answer=deletionPreview(rows,request,taskIds,answer,allGroups);
        if(answer.hint)return reply(answer.hint);
      }
      if (!answer) return reply('这次未能取得完整 AI 回复，请稍后再试或查看管理台。'+(attachments?imageLimits:'')+'仍在对话中，发“关闭”恢复收录。');
      if(answer.changes && (turn!==current.turn || epoch!==store.epoch?.()))
        return reply('本次预览已取消，没有写入记录。');
      await reply(answer.changes?answer.content:'【AI 生成】本轮未写入记录\n'+answer.content);
      if (current!==chat) return;
      const memory={role:'assistant',content:answer.raw};
      if(!deleting)current.history.push({role:'user',content:answer.question},memory);
      if(turn===current.turn) {
        current.clarify=!!answer.clarify;
        // 预览成功送出后才可确认，排队的下一条提问会使此前草稿失效。
        if(answer.changes && workspace && epoch===store.epoch?.()) {
          const draft={changes:answer.changes,deleting,memory,epoch,expires:now()+300000};
          draft.timer=setTimeout(()=>{if(current.draft===draft)discardDraft(current);},300000);
          draft.timer.unref();
          current.draft=draft;
        }
      }
      while (current.history.length>20 || current.history.reduce((n,m)=>n+m.content.length,0)>12000)
        current.history.splice(0,2);
    }).finally(()=>current.count--);
    current.queue=work.catch(()=>{});
    return work;
  }

  const retry='未找到可靠匹配，未执行也未收录。请重新输入，发“帮助”查看指令。要收录原文，请在前面加【群名】。';
  async function guess(text,t) {
    const ai=getAI?.(),epoch=store.epoch?.();
    if(!ai?.command)return 'AI 指令识别未启用。'+retry;
    const match=await ai.command(text,groups);
    if(!match || ai.signal.aborted || epoch!==store.epoch?.() || state.chatActive)return retry;
    if(match.confirm)return 'AI 推测你想执行“'+match.command+'”。尚未执行，请单独发送该指令确认。';
    if(!/^(?:群列表|帮助|状态|汇总|日报|历史|任务|信息)(?: |$)/.test(match.command))return retry;
    const action=interpret(match.command,t,{...state},true);
    if(!action || action===unknown)return retry;
    return 'AI 识别为“'+match.command+'”\n'+(typeof action==='function'?await action():action);
  }
  const parseTag=text=>text.match(/^【([^】\n]+)】\s*([\s\S]*)$/) ?? text.match(/^#(\S+)(?:\s+([\s\S]*))?$/);
  function interpret(text, t, next, exact=false) {
    const command = text.replace(/^[/／]/, '');
    const possible=()=>!exact && getAI && couldBeCommand(text);
    if (/^(帮助|用法|help)$/i.test(command)) return help();
    if (command === '群列表') return list() + '\n当前群 · ' + (next.current || '未选择，发“切换 1”选择');
    if (command === '状态') return '私聊已绑定，每天 '+getSchedule().pushTime+' 尝试推送（北京时间）。\n' + lastStatus() + '\n当前群 · ' + (next.current || '未选择');
    if(command==='上一页'||command==='下一页'){
      if(!lastQuery)return '请先发“汇总”、“任务”或“信息”开始查询。';
      const query={...lastQuery,page:lastQuery.page+(command==='下一页'?1:-1)};
      return ()=>historyQuery(query,true);
    }
    const history = command.match(/^历史[ \t]+([1-5])(?:[ \t]+([^\n]+))?$/);
    const query = history ?? command.match(/^(汇总|日报|总结|整理|历史任务|任务|信息)(?:[ \t]+([^\n]+))?$/);
    if (query) {
      const report = history || query[1] === '日报';
      const arg=query[2]?.trim()||'';
      const pageMatch=!report && !groups.includes(arg) && arg.match(/(?:^|\s+)第\s*(\d+)\s*页$/);
      const name=pageMatch?arg.slice(0,pageMatch.index).trim():arg;
      const group=name?resolve(name):'';
      if (name && !group) return possible()?()=>guess(text,t):unknown;
      if(report){
        const end=latestCutoff(t,getSchedule().pushTime)-(history?Number(history[1])*DAY:0);
        return ()=>summarize(end-DAY,end,'群消息日报',group);
      }
      const filter=query[1]==='历史任务'?'任务':['任务','信息'].includes(query[1]) ? query[1] : '';
      return ()=>historyQuery({only:group,filter,page:pageMatch?Number(pageMatch[1]):1,end:t+1});
    }
    if (/^历史(?:\s|$)/.test(command)) return possible() && !/^历史(?:\s+\d+)?$/.test(command)?()=>guess(text,t):'发“历史 1”查看上期日报，可回查 1 到 5 期。';
    const select = command.match(/^切换[ \t]+([^\n]+)$/);
    if (select) {
      const group = resolve(select[1].trim());
      if (!group) return possible()?()=>guess(text,t):unknown;
      next.current = group;
      return '已切换到【' + group + '】，现在可以直接粘贴文字。发“退出”停止连续收录，发“帮助”查看指令。';
    }
    if (/^绑定(?:\s|$)/.test(command)) return '当前账号已经绑定。';
    if(exact)return null;
    if(possible())return ()=>guess(text,t);
    if(getAI && /^[/／]/.test(text))return retry;
    if (!text || /^\[(?:聊天记录|合并转发|图片|语音|文件|视频)\]$/.test(text)) return '没有收到可整理的文字。请直接粘贴文字'+(getAI?'，或启用 AI 后直接发送图片':'')+'。合并转发卡片不会被解析。';
    const tag = parseTag(text);
    if (!tag && /^[【#]/.test(text)) return '请按“【群名】消息正文”发送，本次未保存。';
    const group = tag ? resolve(tag[1].trim()) : next.current;
    if (!group) return tag ? unknown : '请先发“切换 1”，或使用“【群名】消息正文”。本次未保存。\n' + list();
    const body = (tag ? tag[2]??'' : text).trim();
    if (body.length > 24000) return '本次内容太长，未保存。请分段粘贴。';
    const items = extract(body,{archive:!!store.loadRows});
    if (!items.length) return '未提取到有效文字，未保存。请粘贴消息正文。';
    if (items.length > 300) return '超过 300 条，未保存。请分段粘贴。';
    next.rows = [...next.rows, {group, at:t, items}];
    return '已收录【' + group + '】' + items.length + ' 条文字。发“汇总”查看。\n收录时间 '+fullStamp(t)+'（北京时间）';
  }

  async function labelsFor(added) {
    if(!added.length || !store.classify || !getAI?.()?.classify)return '';
    let timer;
    try {
      const done=await Promise.race([store.classify(added),
        new Promise(resolve=>{timer=setTimeout(resolve,6500);timer.unref();})]);
      return done?'\nAI 分类已保存 · 任务 '+done.tasks+' 条，信息 '+(done.updated-done.tasks)+' 条。':
        '\nAI 正在分类，可稍后到管理台查看。';
    } catch {
      return '\n原文已保存，暂未分类。可在管理台勾选后重试。';
    } finally {clearTimeout(timer);}
  }

  const imageLimits='请直接发 JPG、PNG 或 WebP，每次最多 3 张，单张不超过 5 MiB，合计不超过 10 MiB。';
  let picturesPending=0;
  async function picture(text,attachments,t,next,epoch) {
    const tag=parseTag(text);
    const group=tag?resolve(tag[1].trim()):next.current;
    if(!group || !tag && /^[【#]/.test(text)) {
      save(next);
      return tag?unknown:'请先发“切换 1”，再重新发送图片。本次未保存。\n'+list();
    }
    const caption=(tag?tag[2]??'':text).replace(/\[图片\]/g,'').trim();
    // 附带文字走普通归档，哪怕看图失败也不遗失原文，且不当作指令执行。
    const receipt=caption?interpret('【'+group+'】'+caption,t,next)+'\n':'';
    const added=save(next);
    if(caption && !added.length)return receipt+'图片未处理。';
    const ai=getAI?.();
    if(!ai?.describe)return receipt+'AI 未启用，未读取或保存图片。请启用后重新发图。';
    const classification=labelsFor(added);
    if(picturesPending>=2)return receipt+'前面的图片仍在处理，请稍后重新发图。'+await classification;
    picturesPending++;
    try {
      const notes=await ai.describe(attachments,caption);
      if(ai.signal.aborted || epoch!==store.epoch?.() || ai!==getAI?.())return receipt+'图片处理已取消，未保存图片内容。';
      if(!notes?.length)return receipt+'未能提取图片内容，请检查清晰度或查看管理台。'+imageLimits+await classification;
      // 在等待识图期间可能已经收到新文字、切换群或更新了消息去重状态。
      save({...state,rows:[...state.rows,{group,at:t,items:notes}]});
      const lines=notes.slice(0,5).map(item=>{
        const body=Array.from(item.text.replace(/^〔图片〕/,''));
        return (item.priority?'任务 · '+item.priority:'信息')+'　'+body.slice(0,110).join('')+(body.length>110?'…':'');
      });
      return receipt+'【AI 识图】已收录到【'+group+'】共 '+notes.length+' 条，未保存原图。\n'+
        '收录时间 '+fullStamp(t)+'（北京时间）\n'+lines.join('\n')+
        (notes.length>5?'\n其余内容可在管理台查看。':'')+'\n请核对识别结果和建议优先级。'+await classification;
    } finally {picturesPending--;}
  }

  async function receive(msg) {
    if (msg?.kind !== 'c2c' || !msg.senderId || !msg.messageId ||
        msg.replyTarget?.scope !== 'c2c' || msg.replyTarget.targetId !== msg.senderId ||
        msg.replyTarget.msgId !== msg.messageId) return;
    const t = now();
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';
    const reply = content => send({scope:'c2c', targetId:msg.senderId, msgId:msg.messageId}, forDelivery(content));
    if (!state.owner) {
      if (!pin || t >= expires || text.toUpperCase() !== '绑定 ' + pin) return;
      save({...state, owner:msg.senderId, boundAt:t, current:groups.length === 1 ? groups[0] : '',
        seen:[{id:msg.messageId,at:t}]});
      pin = '';
      notice('bound', '已绑定本人私聊');
      return reply('绑定成功。请只提交已获授权且不含个人隐私的内容。'+(store.loadRows?'文字在服务期内保存到你确认删除。':'')+'\n' + list() + '\n\n' + help());
    }
    if (state.owner !== msg.senderId) return;
    prune(t);
    if (state.seen.some(e => e.id === msg.messageId)) return;
    const next = {...state, seen:[...state.seen, {id:msg.messageId,at:t}]};
    if(blocked(text)) {
      save(next);
      discardDraft(chat);
      return reply('内容未通过基础安全筛查，未收录，也未提交给 AI。');
    }
    const command=text.replace(/^[/／]/,'');
    const photos=getAI && hasImages(msg.attachments)?msg.attachments:undefined;
    if(!photos && /^(帮助|用法|help)$/i.test(command)) {
      if(chat?.draft?.deleting)discardDraft(chat);
      save(next);
      return reply(help());
    }
    if(!photos && command==='退出') {
      const subject=state.current;
      save({...next,current:''});
      discardDraft(chat);
      return reply((subject?'已退出【'+subject+'】的连续收录。':'当前没有选中的科目。')+
        (state.chatActive?'仍在 AI 对话中，待保存预览已取消。发“关闭”结束对话。':'普通消息不会自动保存。发“切换 1”重新选择，或用【科目名】单次收录。'));
    }
    if(command==='确认删除'){
      save(next);
      if(msg.attachments?.length || text!=='确认删除'){
        discardDraft(chat);
        return reply('只有单独的“确认删除”可以确认。本次预览已取消，未删除。');
      }
      return reply(confirmDraft(t,true));
    }
    if(!msg.attachments?.length && getAI && (command==='确认保存' || command==='取消')) {
      save(next);
      if(command==='确认保存')return reply(confirmDraft(t));
      discardDraft(chat);
      return reply('已取消待确认的变更，没有写入或删除记录。');
    }
    if (!photos && (command==='关闭' || command==='结束')) {
      const wasActive=!!state.chatActive;
      save({...next,chatActive:false});
      closeChat();
      notice('chat',false);
      return reply(wasActive?'已结束 AI 对话并清空本次问答上下文和未保存的预览。'+
        (state.current?'已恢复群消息收录，当前科目【'+state.current+'】。':'尚未选择科目，发“切换 1”开始收录。'):'当前没有进行中的 AI 对话。');
    }
    if (!photos && /^使用\s*AI$/i.test(command)) {
      if (!getAI?.()) {
        save(next);
        return reply('AI 暂未启用，请先在云端管理台填写密钥并启用 AI。'+(state.chatActive?'发“关闭”恢复收录。':''));
      }
      const wasActive=!!state.chatActive;
      if(chat?.draft?.deleting)discardDraft(chat);
      save({...next,chatActive:true});
      notice('chat',true);
      return reply((wasActive?'已在 AI 对话中。':'已进入 AI 对话。')+(state.current?'当前科目【'+state.current+'】。':'新增时请写明科目。')+
        '\n可问“我只有一小时，先做什么？”也可要求新增或修改任务和信息。先核对预览，再单独发“确认保存”或“取消”。'+
        '\n发“历史任务”查看服务器上的任务。可发“删除任务 2”或“删除周五交报告的任务”，核对预览后单独发“确认删除”。'+
        '\n向 AI 提问或按内容匹配任务时，会将本机器人的全部未删除文字、问题、本次附图和近期问答发给 OpenAI。按页编号查删无需调用模型。图片请先遮盖隐私。历史较长时会分批调用并增加用量。普通问答不归档，日报照常。发“帮助”查指令，发“关闭”清空问答并结束对话。');
    }
    // 对话中明确发查询指令也从归档读取。含附图或其他自然语言的问题继续交给对话模型。
    let answer;
    if(state.chatActive && !photos && /^(?:(?:历史任务|任务|信息|汇总|整理|总结)(?:[ \t]|$)|(?:上|下)一页$)/.test(command)){
      const query=interpret(text,t,next,true);
      if(query!==unknown)answer=query;
    }
    if (state.chatActive && !answer) {
      save(next);
      return converse(text,reply,photos,!!msg.attachments?.length);
    }
    if(!state.chatActive && !msg.attachments?.length && getAI && /^(?:删除|删掉|移除)(?:任务|第)/.test(command)){
      save(next);
      return reply('请先发“使用AI”，再发“历史任务”核对后提出删除请求。本次未收录或删除。');
    }
    const epoch=store.epoch?.();
    if(photos) {
      const answer=await picture(text,photos,t,next,epoch);
      return reply(epoch===store.epoch?.()?answer:'记录已更新，请在管理台核对。');
    }
    const reportEpoch=store.reportEpoch?.();
    const viewing=state.chatActive && store.deleteTasks && getAI?.();
    const session=viewing?sessionFor(viewing):undefined;
    if(session){
      session.page=undefined;
      if(!session.draft || session.draft.deleting)discardDraft(session);
    }
    const turn=session?.turn;
    answer ??= interpret(text, t, next);
    // 必须先持久化去重标记，再等待外部服务，否则并发提交的消息会被覆盖。
    const added=save(next);
    if (typeof answer==='function') answer=await answer();
    if(added.length)answer+=await labelsFor(added);
    if(epoch!==store.epoch?.() || !added.length && reportEpoch!==store.reportEpoch?.())return reply('消息记录已更新，请重新查询。');
    if(answer?.taskIds){
      await reply(answer.content);
      if(session && chat===session && session.turn===turn && epoch===store.epoch?.() && reportEpoch===store.reportEpoch?.())
        session.page={ids:answer.taskIds,epoch,edits:reportEpoch,expires:now()+300000};
      return;
    }
    if (msg.attachments?.length && text) answer += '\n附件未读取。';
    return reply(answer);
  }

  async function tick() {
    const t = now();
    prune(t);
    refreshCode(t);
    const {pushTime,changedAt}=getSchedule();
    const cut = evening(t,pushTime);
    // 改到已过的时刻不补发。无论今天的时间如何调整，最多尝试一次。
    if (!state.owner || t < cut || state.boundAt > cut || changedAt > cut || state.last?.at >= dayStart(t)) return;
    // 先记下发送尝试。网络超时时无法确定 QQ 是否收到，不循环重发。
    save({...state, last:{at:cut, status:'pending'}});
    let status = 'done';
    try {
      const epoch=store.epoch?.(),reportEpoch=store.reportEpoch?.();
      let report = await summarize(cut-DAY, cut, '群消息日报');
      if(epoch!==store.epoch?.() || reportEpoch!==store.reportEpoch?.()){
        const rows=reportRows(cut-DAY,cut,'');
        report=digest(rows,withArchivedGroups(rows),cut-DAY,cut,'群消息日报');
      }
      await send({scope:'c2c', targetId:state.owner}, forDelivery(report));
    } catch {
      status = 'failed';
    }
    if(state.last?.at!==cut)return;
    save({...state, last:{at:cut, status}});
    notice('daily', lastStatus());
  }

  function connected() {
    notice('chat',!!state.chatActive);
    if (state.owner) notice('bound','已绑定本人私聊');
    else {
      expires = 0;
      refreshCode(now());
    }
    notice('daily', lastStatus());
  }
  return {connected, tick, receive};
}
