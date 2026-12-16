'use strict';
const $ = id=>document.getElementById(id);
let state, dirty=false, aiDirty=false, scheduleDirty=false, pending=false, authBusy=false, session=0, query=0, revision;
const pushTimeOf=s=>s.pushTime??'21:00';
const phases={new:'待配置',stopped:'已暂停',connecting:'连接中',online:'在线',reconnecting:'重连中',error:'连接失败'};
function message(id,text,ok=false){
  $(id).textContent=text;
  $(id).classList.toggle('ok',ok);
}
async function api(path,body){
  const sid=session,request=query;
  const timeout=path==='classify'?90000:20000;
  const options={cache:'no-store',mode:'same-origin',redirect:'error',signal:AbortSignal.timeout(timeout)};
  // Safari 对继承 no-referrer 的同源 POST 可能发送 Origin: null。只向本站提供来源。
  if(body!==undefined) Object.assign(options,{method:'POST',referrerPolicy:'same-origin',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const res=await fetch('/api/'+path,options);
  if(res.status===401){
    if(sid===session && (path!=='status'||request===query)){
      const expired=!!state && path!=='logout';
      loggedOut();
      if(expired)message('loginError','登录已过期，请重新登录。');
    }
    throw new Error('请重新登录。');
  }
  if(!res.headers.get('content-type')?.includes('application/json'))throw new Error('连接服务失败，请稍后刷新。');
  const data=await res.json();
  if(!res.ok){
    if(res.status===403 && /来源/.test(data?.error))throw new Error('请求来源无效，请刷新管理台后重试。');
    throw new Error(data?.error || '请求未成功，请刷新重试。');
  }
  if(!data || typeof data!=='object' || Array.isArray(data))throw new Error('连接服务失败，请稍后刷新。');
  return data;
}
function loggedOut(){
  session++;query++;state=null;dirty=false;aiDirty=false;scheduleDirty=false;
  $('panel').hidden=true;
  hideArchive();
  $('acceptBinding').checked=false;
  $('editor').close();
  $('config').reset();$('ai').reset();$('signin').reset();$('change').reset();
  for(const id of ['pass','appid','secret','names','apiKey','old','fresh','repeat','keyword'])$(id).value='';
  $('code').textContent='等待连接';$('daily').textContent='';
  $('pushTime').value=$('savedPushTime').textContent='';
  $('copy').disabled=true;
  for(const id of ['issue','actionInfo','aiInfo','scheduleInfo','loginError','copied','changeError'])message(id,'');
  $('access').hidden=false;
}
function renderModels(s,reload){
  const choices=(s.aiModels||[]).map(({id,name})=>[id,name]);
  const nameOf=id=>choices.find(([value])=>value===id)?.[1] || id || '未设置';
  $('savedSummary').textContent=nameOf(s.summaryModel);
  $('savedChat').textContent=nameOf(s.chatModel);
  if(!reload)return;
  options('summaryModel',choices,s.summaryModel);
  options('chatModel',choices,s.chatModel);
  $('resetModels').hidden=![s.defaultSummaryModel,s.defaultChatModel].every(id=>choices.some(([value])=>value===id));
}
function render(s,saved=''){
  if(!Array.isArray(s.groups) || typeof s.aiStatus!=='string')throw new Error('无法确认登录状态，请刷新重试。');
  $('access').hidden=true;
  $('panel').hidden=false;
  const refresh=saved!=='schedule' && !dirty && !aiDirty && !scheduleDirty && (!state || revision!==s.revision);
  const savedTime=pushTimeOf(s);
  $('savedPushTime').textContent=savedTime;
  if(!state || saved==='login' || saved==='schedule' || (!scheduleDirty && pushTimeOf(state)!==savedTime)){
    $('pushTime').value=savedTime;
    scheduleDirty=false;
    message('scheduleInfo','');
  }
  if(refresh || saved==='login' || saved==='save'){
    $('appid').value=s.appId;
    $('secret').value='';
    $('names').value=s.groups.join('\n');
    $('secret').placeholder=s.configured?'已保存，留空沿用原密钥':'请输入机器人密钥';
    dirty=false;
  }
  const reloadAI=refresh || saved==='login' || saved==='ai' || (saved==='save' && !aiDirty);
  renderModels(s,reloadAI);
  if(reloadAI){
    $('apiKey').value='';
    $('apiKey').placeholder=s.aiReady?'已加密保存，留空沿用原密钥':'只填 sk- 开头的密钥值';
    $('enableAI').checked=s.aiEnabled;
    aiDirty=false;
  }
  if(saved || refresh) revision=s.revision;
  $('aiState').textContent=s.aiEnabled?'已启用':s.aiReady?'已关闭 · 已保存密钥':'已关闭';
  $('aiState').classList.toggle('enabled',s.aiEnabled);
  $('aiDetail').textContent=s.aiEnabled?(s.aiStatus || '尚未调用，密钥和模型权限待验证'):'当前使用规则摘要，可先保存模型选择。';
  $('chatActive').hidden=!s.chatActive;
  $('aiDetail').classList.toggle('error',s.aiStatus.includes('失败'));
  $('removeKey').hidden=!s.aiReady;
  if(s.binding!==state?.binding) {$('copied').textContent='';$('acceptBinding').checked=false;}
  const before=state;
  state=s;
  if(Array.isArray(s.archiveApps)){
    if(!before || before.appId!==s.appId || (before.revision!==s.revision && saved!=='schedule'))hideArchive();
    else if(archivePage && !pending && !$('recordBody').hidden) {
      if(s.erased!==archivePage.erased)loadPage(1,'记录已在其他窗口删除，列表已更新。');
      else if(s.changed!==archivePage.changed)loadPage(archivePage.page,'消息或分类已更新。',true);
    }
  }
  $('status').textContent=phases[s.phase] || '同步中';
  $('status').dataset.phase=s.phase;
  $('daily').textContent=s.daily || (s.configured?'尚无推送记录':'完成连接和绑定后开始推送');
  const code=s.binding && s.binding!=='bound';
  $('consentPanel').hidden=!code;
  $('code').textContent=code?($('acceptBinding').checked?s.binding:'请先阅读并确认') : s.binding==='bound'?'已绑定本人私聊':'等待连接';
  $('copy').disabled=!code || !$('acceptBinding').checked;
  $('bindingHelp').textContent=code?'复制下方指令，在 QQ 里只发给自己的机器人。指令 15 分钟有效，过期会自动更新。':
    s.binding==='bound'?'只有绑定的账号可以提交消息和查询日报。':'连接后这里会显示绑定状态或一次性指令。';
  $('switch').hidden=!s.configured;
  $('switch').textContent=s.enabled?'暂停机器人':'启动机器人';
  $('switch').classList.toggle('stop',s.enabled);
  $('save').textContent=s.configured?'保存并重连':'保存并连接';
  message('issue',(dirty || aiDirty || scheduleDirty) && s.revision!==revision ? '其他设备已更新设置，请刷新页面再编辑。':s.warning);
}
$('acceptBinding').onchange=()=>{if(state)render(state);};

let archivePage,archiveQuery=0,criteria={};
function clearRows(){
  archivePage=undefined;
  $('items').textContent='';
  $('resultArea').hidden=true;
  $('retire').open=false;
  $('retirePassword').value='';
  $('choosePage').checked=false;
  $('choosePage').indeterminate=false;
}
function hideArchive(){
  archiveQuery++;
  clearRows();
  criteria={};
  $('recordBody').hidden=true;
  $('showRecords').textContent='查看记录';
  $('showRecords').setAttribute?.('aria-expanded','false');
  $('filters').reset();
  $('recordApp').textContent='';
  $('recordGroup').textContent='';
  message('archiveInfo','');
}
function options(id,values,selected){
  const select=$(id);
  select.textContent='';
  for(const [value,label] of values) {
    const option=document.createElement('option');
    option.value=value;
    option.textContent=label;
    select.append(option);
  }
  select.value=selected;
}
const boxes=()=>Array.from($('items').querySelectorAll('input'));
const selection=()=>boxes().filter(b=>b.checked).map(b=>b.value);
const canClassify=()=>!!state?.aiEnabled && archivePage?.appId===state.appId;
function updateSelection(){
  const count=selection().length,total=boxes().length;
  $('choosePage').disabled=!total;
  $('choosePage').checked=!!total && count===total;
  $('choosePage').indeterminate=count>0 && count<total;
  $('removeRecords').textContent=count?'删除所选（'+count+'）':'删除所选';
  $('removeRecords').disabled=!count || pending;
  $('classifyRecords').hidden=$('classificationHint').hidden=!canClassify();
  $('classifyRecords').disabled=!count || pending || !canClassify();
}
function drawRows(data){
  const pages=Math.ceil(data.total/data.pageSize)||1;
  const groups=new Set(data.groups);
  if(criteria.group)groups.add(criteria.group);
  options('recordGroup',[['','全部群'],...Array.from(groups,g=>[g,g])],criteria.group||'');
  $('recordTotal').textContent='匹配 '+data.total+' 条 · 共 '+data.count+' 条';
  $('pageNumber').textContent=data.page+' / '+pages;
  $('prevPage').disabled=data.page<=1;
  $('nextPage').disabled=data.page>=pages;
  $('resultArea').hidden=false;
  const target=$('items');
  target.textContent='';
  if(!data.items.length)target.textContent=data.count?'没有找到符合条件的文字。':'还没有记录。绑定后，在私聊中提交文字即可。';
  for(const entry of data.items){
    const label=document.createElement('label'),box=document.createElement('input');
    box.type='checkbox';box.value=entry.id;
    box.onchange=updateSelection;
    const block=document.createElement('div'),name=document.createElement('b'),stamp=document.createElement('time'),body=document.createElement('p');
    const meta=document.createElement('div'),badge=document.createElement('span');
    meta.className='meta';
    const kind=['任务','信息'].includes(entry.kind)?entry.kind:'未分类';
    const priority=kind==='任务' && ['高','中','低'].includes(entry.priority)?entry.priority:'';
    badge.dataset.kind=kind;
    badge.dataset.priority=priority;
    badge.textContent=priority?kind+' · 建议'+priority+'优先级':kind;
    name.textContent=entry.group;
    stamp.textContent='收录 '+entry.stamp;
    stamp.dateTime=new Date(entry.at).toISOString();
    body.textContent=entry.text;
    meta.append(name,badge,stamp);
    if(entry.editedStamp){
      const edited=document.createElement('time');
      edited.textContent='修改 '+entry.editedStamp;
      edited.dateTime=entry.editedStamp.replace(' ','T')+'+08:00';
      meta.append(edited);
    }
    block.append(meta,body);
    label.append(box,block);
    target.append(label);
  }
  updateSelection();
}
function readCriteria(){
  return {query:$('keyword').value.trim(),group:$('recordGroup').value,kind:$('recordKind').value,from:$('from').value,to:$('to').value};
}
function deferRefresh(){
  if(!selection().length && !$('retire').open &&
    Object.entries(readCriteria()).every(([key,value])=>value===(criteria[key]||'')))return false;
  message('archiveInfo','消息或分类有更新。已保留你的操作，点「查询」刷新列表。',true);
  return true;
}
async function loadPage(page=1,note='',refresh=false){
  if(!state || $('recordBody').hidden)return;
  const previous=archivePage;
  if(refresh && (previous.refreshing || deferRefresh()))return;
  const appId=$('recordApp').value;
  const req=++archiveQuery;
  if(!refresh)clearRows();
  if(!appId){message('archiveInfo','请先保存机器人设置，完成绑定后即可收录。',true);return;}
  if(refresh)previous.refreshing=true;
  else message('archiveInfo','正在读取…',true);
  try {
    const data=await api('archive',{...criteria,appId,page,revision:state.revision});
    // 等待刷新时可能开始勾选或调整筛选条件，不能用新页面覆盖操作。
    if(req!==archiveQuery || (refresh && deferRefresh()))return;
    const last=Math.ceil(data.total/data.pageSize)||1;
    if(page>last)return loadPage(last,note);
    archivePage=data;
    drawRows(data);
    message('archiveInfo',note,true);
  } catch(e) {if(req===archiveQuery)message('archiveInfo',e.message);}
  finally{if(refresh)previous.refreshing=false;}
}
function resetFilters(){
  criteria={};
  for(const id of ['keyword','recordKind','from','to'])$(id).value='';
  options('recordGroup',[['','全部群']],'');
  return loadPage();
}
$('showRecords').onclick=()=>{
  if(!state || pending)return;
  if(!$('recordBody').hidden){hideArchive();return;}
  $('recordBody').hidden=false;
  $('showRecords').textContent='收起记录';
  $('showRecords').setAttribute('aria-expanded','true');
  const ids=state.archiveApps;
  $('appChoice').hidden=ids.length<=1;
  options('recordApp',ids.map(id=>[id,id===state.appId?id+'（当前）':id]),ids[0]||'');
  return resetFilters();
};
$('filters').onsubmit=e=>{
  e.preventDefault();
  if(pending)return;
  criteria=readCriteria();
  return loadPage();
};
$('recordApp').onchange=resetFilters;
$('clearFilters').onclick=()=>{if(!pending)return resetFilters();};
$('prevPage').onclick=()=>{if(archivePage && !pending)return loadPage(archivePage.page-1);};
$('nextPage').onclick=()=>{if(archivePage && !pending)return loadPage(archivePage.page+1);};
$('choosePage').onchange=()=>{
  boxes().forEach(box=>box.checked=$('choosePage').checked);
  updateSelection();
};
$('classifyRecords').onclick=async()=>{
  if(pending || !archivePage || !canClassify())return;
  const {appId,page,erased}=archivePage;
  const ids=selection();
  if(!ids.length || !confirm('将选中的 '+ids.length+' 条文字、群序号和收录时间发送至 OpenAI 分类？这会消耗 API 额度，替换所选记录的分类和优先级，包括你手动确认过的结果。原文保持不变。'))return;
  const sid=session,req=++archiveQuery;
  const controls=Array.from(document.querySelectorAll('#filters input,#filters select,#filters button,#retireForm button,#items input,#choosePage'));
  pending=true;query++;
  updateSelection();
  controls.forEach(el=>el.disabled=true);
  message('archiveInfo','正在为所选文字分类…',true);
  try{
    const data=await api('classify',{appId,revision:state.revision,erased,ids});
    if(sid!==session || req!==archiveQuery)return;
    state.changed=data.changed;state.erased=data.erased;
    const missed=ids.length-data.updated;
    const note='已保存 '+data.updated+' 条分类结果。'+(missed?'另有 '+missed+' 条未更新，可稍后重试。':'')+
      (criteria.kind?'分类变化的记录可能不再符合当前筛选条件。':'');
    await loadPage(page,note);
  }catch(e){
    if(sid===session && req===archiveQuery)message('archiveInfo',
      (e.name==='TimeoutError'?'本次分类尚未确认。':e.message)+' 请点击查询核对结果，可稍后重试。');
  }finally{
    pending=false;
    controls.forEach(el=>el.disabled=false);
    if(archivePage)updateSelection();
  }
};
async function deleteRecords(terminate){
  if(pending || !state || !archivePage)return;
  const {appId,page,erased,changed,count}=archivePage;
  const ids=selection();
  if(!terminate && !ids.length)return;
  const text=terminate?'确定终止机器人 '+appId+' 并清除其全部 '+count+' 条文字及绑定资料吗？此操作无法撤销。':
    '永久删除已勾选的 '+ids.length+' 条文字？服务器也会清除这些记录，并清空本轮 AI 对话记忆。无法撤销。';
  if(!confirm(text))return;
  const sid=session;
  const body={appId,revision:state.revision,erased,changed,confirm:true};
  if(terminate)body.password=$('retirePassword').value;
  else body.ids=ids;
  pending=true;query++;archiveQuery++;
  clearRows();
  $('recordApp').disabled=true;
  message('archiveInfo','正在处理…',true);
  try {
    const data=await api(terminate?'terminate':'remove',body);
    if(sid!==session)return;
    if(terminate) {
      hideArchive();
      render(data,'login');
      message('actionInfo','已终止所选机器人并清除其数据。',true);
    } else {
      state.changed=data.changed;state.erased=data.erased;state.aiStatus='';
      $('keyword').value='';
      criteria.query='';
      await loadPage(page,'已从服务器删除 '+data.removed+' 条记录，并清空当次问答。');
    }
  } catch(e) {
    if(sid===session)message('archiveInfo',e.message+' 请点击查询核对当前记录。');
  } finally {pending=false;$('recordApp').disabled=false;}
}
$('removeRecords').onclick=()=>deleteRecords(false);
$('retireForm').onsubmit=e=>{e.preventDefault();return deleteRecords(true);};
async function poll(){
  if(pending || authBusy)return;
  const n=++query;
  try{
    const s=await api('status');
    if(n===query)render(s);
  }catch(e){
    // 401 已由 api 切回登录页并递增 query，只有其他连接问题才需要提示。
    if(n!==query)return;
    if(!state){loggedOut();message('loginError','暂时无法确认登录状态，请检查网络后重试。');}
    else {message('issue','暂时无法同步云端状态，正在重试。');$('status').textContent='未同步';$('copy').disabled=true;}
  }
}
$('signin').onsubmit=async event=>{
  event.preventDefault();
  if(state || authBusy)return;
  const sid=session;
  authBusy=true;query++;
  $('login').disabled=true;message('loginError','');
  try{
    const s=await api('login',{password:$('pass').value});
    if(sid!==session)return;
    render(s,'login');session++;
  }catch(e){
    if(sid===session)message('loginError',e.message);
  }finally{
    $('pass').value='';
    authBusy=false;$('login').disabled=false;
  }
};
$('exit').onclick=async()=>{
  if(!state || authBusy)return;
  authBusy=true;query++;$('exit').disabled=true;
  try{await api('logout',{});loggedOut();}
  catch{if(state)message('issue','尚未退出，请检查网络后重试。');}
  finally{authBusy=false;$('exit').disabled=false;}
};
$('config').oninput=()=>{dirty=true; message('actionInfo','');};
$('ai').oninput=()=>{aiDirty=true; message('aiInfo','');};
$('schedule').oninput=$('pushTime').onchange=()=>{
  scheduleDirty=true;
  message('scheduleInfo','推送时间尚未保存。',true);
};
$('schedule').onsubmit=e=>{
  e.preventDefault();
  if(!state || pending)return;
  const pushTime=$('pushTime').value;
  if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(pushTime))return message('scheduleInfo','请输入有效时间，例如 08:30。');
  if(pushTime===pushTimeOf(state)){
    scheduleDirty=false;
    return message('scheduleInfo','推送时间未变，仍为北京时间 '+pushTime+'。',true);
  }
  return change('schedule',{pushTime},'已保存。每日推送时间为北京时间 '+pushTime+'。');
};
$('summaryModel').onchange=$('chatModel').onchange=()=>{
  aiDirty=true;
  message('aiInfo','模型选择尚未保存。保存后从下一次请求生效。',true);
};
$('resetModels').onclick=()=>{
  if(pending || !state)return;
  $('summaryModel').value=state.defaultSummaryModel;
  $('chatModel').value=state.defaultChatModel;
  aiDirty=true;
  message('aiInfo','已选中推荐组合，请点「保存 AI 设置」应用。',true);
};
async function change(action,data,success){
  if(pending || !state)return;
  const sid=session;
  pending=true; query++;
  const controls=document.querySelectorAll('#config input,#config textarea,#config button,#ai input,#ai select,#ai button,#schedule input,#schedule button');
  const info=action==='ai'?'aiInfo':action==='schedule'?'scheduleInfo':'actionInfo';
  controls.forEach(el=>el.disabled=true);
  message(info,'正在提交…',true);
  try{
    const result=await api(action,{...data,revision});
    if(action==='schedule' && result.pushTime!==data.pushTime)throw new Error('未能确认推送时间，请刷新后核对。');
    if(sid===session){render(result,action); message(info,success,true);}
  }catch(e){if(sid===session) message(info,e.message);}
  finally{pending=false;controls.forEach(el=>el.disabled=false);}
}
$('ai').onsubmit=e=>{
  e.preventDefault();
  const apiKey=$('apiKey').value.trim(),enabled=$('enableAI').checked;
  const summaryModel=$('summaryModel').value,chatModel=$('chatModel').value;
  if(!summaryModel || !chatModel){message('aiInfo','请分别选择摘要和对话模型。');return;}
  if(enabled && !state.aiEnabled && !confirm([
    '启用后，助手会向 OpenAI 发送以下资料。',
    '· 识别指令时发送疑似指令的单行文字、可选群序号和历史查询范围。',
    '· 新收录的文字会自动发送给摘要模型分类。手动分类和整理摘要也会发送相关文字、群序号和收录时间。',
    '· 服务器会保存分类及任务建议优先级。自动分类失败时保留原文，可在消息记录中重试。',
    '· 服务器会临时读取原图并发给 OpenAI，不保存原图。图片里的隐私无法自动遮盖，请先手动去除。',
    '· 收录时由摘要模型提取图片文字并归档。对话时由对话模型看图回答，不写入归档。',
    '· 对话时发送本机器人的全部未删除文字、问题和近期问答。单独发「确认保存」才会写入预览中的新增或修改。',
    '这些操作会消耗 API 额度，较长历史可能分批调用。',
    '你已确认模型适用要求和数据授权，并同意启用吗？'
  ].join('\n')))return;
  change('ai',{apiKey,enabled,summaryModel,chatModel},enabled?'已保存。新收录文字会自动分类，下次请求使用所选模型。':'已保存模型选择。AI 功能已关闭。');
};
$('removeKey').onclick=()=>{
  if(confirm('将关闭 AI 功能并清除服务器保存的密钥。确定移除吗？'))
    change('ai',{apiKey:'',enabled:false,remove:true,summaryModel:state.summaryModel,chatModel:state.chatModel},'已从本服务器移除密钥。');
};
$('config').onsubmit=e=>{
  e.preventDefault();
  const appId=$('appid').value.trim(),appSecret=$('secret').value.trim();
  const groups=$('names').value.split('\n').map(g=>g.trim()).filter(Boolean);
  change('save',{appId,appSecret,groups},'已保存，请查看上方连接状态。');
};
$('switch').onclick=()=>{
  if(dirty){message('actionInfo','设置尚未保存。请先保存或刷新页面放弃更改。');return;}
  if(state.enabled && !confirm('暂停期间无法接收私聊或推送日报，确定暂停吗？'))return;
  change(state.enabled?'stop':'start',{},state.enabled?'已暂停，设置保留。':'正在连接。');
};
$('copy').onclick=async()=>{
  if(!state?.binding || state.binding==='bound' || !$('acceptBinding').checked)return;
  try{await navigator.clipboard.writeText(state.binding);$('copied').textContent='已复制，请只发给自己的机器人。';}
  catch{$('copied').textContent='请手动选择并复制上方指令。';}
};
$('password').onclick=()=>{message('changeError','');$('editor').showModal();};
$('cancel').onclick=()=>$('editor').close();
$('editor').onclose=()=>$('change').reset();
$('change').onsubmit=async e=>{
  e.preventDefault();
  const next=$('fresh').value;
  if(next!==$('repeat').value){message('changeError','两次输入的新密码不一致。');return;}
  const button=e.target.querySelector('button');
  button.disabled=true;
  try{
    await api('password',{password:$('old').value,next});
    $('editor').close();
    message('actionInfo','管理密码已更新，其他设备需要重新登录。',true);
  }catch(e){message('changeError',e.message);}
  finally{button.disabled=false;}
};
document.addEventListener('visibilitychange',()=>{if(!document.hidden && state)poll();});
window.addEventListener('pageshow',event=>{if(event.persisted)poll();});
window.addEventListener('pagehide',event=>{
  if(event.persisted)loggedOut();
  else hideArchive();
});
setInterval(()=>{if(state && !document.hidden)poll();},5000);
poll();
