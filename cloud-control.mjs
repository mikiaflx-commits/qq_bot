import {mkdirSync, readFileSync, writeFileSync, readdirSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {vault} from './vault.mjs';
import {checkGroups} from './assistant.mjs';
import {connect, newBot} from './bridge.mjs';
import {createAnalyzer,aiModels,defaultSummaryModel,defaultChatModel,supportedModel} from './openai-digest.mjs';
import {archive} from './archive.mjs';
import {blocked,mask} from './protection.mjs';
import {defaultPushTime,validPushTime} from './digest.mjs';

export class Problem extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function cloudControl(root, makeBot = newBot, makeAnalyzer = createAnalyzer) {
  const dir = join(root,'settings');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const keyFile = join(dir,'data.key');
  let key;
  try { key = readFileSync(keyFile); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    key = randomBytes(32);
    writeFileSync(keyFile,key,{flag:'wx',mode:0o600,flush:true});
  }
  const settings = vault(dir,'0000',key);
  let cfg = settings.read() ?? {revision:0, enabled:false, appId:'', appSecret:'', groups:[]};
  const getSchedule=()=>({pushTime:cfg.pushTime??defaultPushTime,changedAt:cfg.pushTimeChangedAt??0});
  const getModels=()=>({
    summaryModel:cfg.summaryModel??defaultSummaryModel,
    chatModel:cfg.chatModel??defaultChatModel
  });
  let view={}, current, retry, generation=0, busy=false;
  let analyzer, aiStatus='';
  const archives=new Map();
  const known=new Set(readdirSync(root).map(name=>name.match(/^(?:messages-(\d{4,24})\.bin|archive-(\d{4,24})\.sqlite)$/))
    .filter(Boolean).map(m=>m[1]||m[2]));
  let changed=0,erased=0,edits=0;
  function records(appId) {
    if(!archives.has(appId))archives.set(appId,archive(root,appId,key));
    known.add(appId);
    return archives.get(appId);
  }
  function currentAI(){
    if (busy || !cfg.aiEnabled || !cfg.aiKey) return undefined;
    if(!analyzer) {
      const instance=makeAnalyzer(cfg.aiKey,{getModels,onStatus:message=>{if(analyzer===instance)aiStatus=message;}});
      analyzer=instance;
    }
    return analyzer;
  }
  const processing=new Set();
  async function classify(storage,entries) {
    const ai=currentAI(),before=erased;
    if(!ai?.classify)throw new Problem(400,'请先启用 AI。');
    if(entries.some(e=>processing.has(e.id)))throw new Problem(409,'所选记录正在分类，请稍后刷新。');
    for(const entry of entries)processing.add(entry.id);
    try {
      const labels=await ai.classify(entries);
      if(ai!==analyzer || ai.signal?.aborted || erased!==before || busy)
        throw new Problem(409,'记录或配置已变化，本次分类未写入。');
      if(!labels || labels.length!==entries.length)throw new Problem(502,'AI 暂未返回完整分类，原记录保留。请稍后重试。');
      const updated=storage.applyLabels(labels,entries);
      changed++;edits++;
      ai.clearDigest?.();
      return {updated,changed,erased,tasks:labels.filter(l=>l.kind==='任务').length};
    } finally {
      for(const entry of entries)processing.delete(entry.id);
    }
  }
  function manage(action,body) {
    const {appId}=body;
    if(busy || body.revision!==cfg.revision || !appId || appId!==cfg.appId && !known.has(appId))
      throw new Problem(409,'机器人设置已变化，请刷新页面。');
    const storage=records(appId);
    if(action==='archive')return {...storage.list(body),appId,changed,erased};
    if(action==='classify') {
      if(appId!==cfg.appId || body.erased!==erased)throw new Problem(409,'只能分类当前机器人的有效记录，请刷新。');
      if(!Array.isArray(body.ids)||!body.ids.length||body.ids.length>25)throw new Problem(400,'请在当前页选择记录。');
      return classify(storage,storage.selected(body.ids,{chronological:true}));
    }
    if(action!=='remove' || body.confirm!==true)throw new Problem(400,'请确认删除所选记录。');
    if(body.erased!==erased)throw new Problem(409,'其他设备已删除记录，请刷新后重新选择。');
    const removed=storage.remove(body.ids);
    afterRemoval();
    return {removed,changed,erased};
  }
  const status = () => ({
    appId:cfg.appId, groups:cfg.groups, revision:cfg.revision, enabled:cfg.enabled, pushTime:getSchedule().pushTime,
    aiReady:!!cfg.aiKey, aiEnabled:!!(cfg.aiEnabled && cfg.aiKey), aiStatus,
    ...getModels(),aiModels,defaultSummaryModel,defaultChatModel,aiModel:getModels().summaryModel,
    archiveApps:[...new Set([cfg.appId,...known].filter(Boolean))],changed,erased,
    configured:!!cfg.appSecret, ...view
  });

  function resetAnalyzer() {
    analyzer?.stop();
    analyzer=undefined;
    aiStatus='';
  }
  function afterRemoval() {
    erased++;changed++;
    resetAnalyzer();
  }

  function launch() {
    const attempt=++generation;
    const signaler = new AbortController();
    view = {phase:'connecting', binding:'', daily:view.daily || '', warning:''};
    function notice(type, value) {
      if (attempt!==generation) return;
      if (type==='status') {
        view.phase = value==='在线' ? 'online' : 'reconnecting';
        view.warning='';
        view.binding='';
      } else if (type==='pin') view.binding=value;
      else if (type==='bound') view.binding='bound';
      else if (type==='daily') view.daily=value;
      else if (type==='chat') view.chatActive=value;
      else if (type==='warning') view.warning=value;
    }
    const done = (async()=>{
      const storage=records(cfg.appId);
      const store={
        read:()=>storage.read(),
        loadRows:storage.loadRows,
        loadChatRows:storage.loadChatRows,
        deleteTasks:changes=>{
          if(busy || generation!==attempt || signaler.signal.aborted || !cfg.aiEnabled || !cfg.aiKey ||
             changes.some(c=>processing.has(c.id)))throw new Problem(409,'设置已变化或原记录正在分类。');
          const removed=storage.deleteTasks(changes);
          afterRemoval();
          return removed;
        },
        applyChanges:(changes,at)=>{
          if(busy || generation!==attempt || signaler.signal.aborted || !cfg.aiEnabled || !cfg.aiKey ||
             changes.some(c=>!cfg.groups.includes(c.group) || blocked(c.text) || mask(c.text)!==c.text))
            throw new Problem(409,'配置或内容已变化，未写入。');
          if(changes.some(c=>c.action==='edit' && processing.has(c.id)))
            throw new Problem(409,'原记录正在分类，请稍后重新提交。');
          const total=storage.applyChanges(changes,at);
          changed++;
          edits++;
          analyzer?.clearDigest?.();
          aiStatus='对话变更已保存 · '+total+' 条';
          return total;
        },
        classify:entries=>classify(storage,entries),
        epoch:()=>erased,
        reportEpoch:()=>edits,
        write:s=>{
          if(generation!==attempt || signaler.signal.aborted)throw new Error('stopped');
          const saved=storage.commit(s);
          if(s.rows.length)changed++;
          return saved;
        }
      };
      const getAI=()=>attempt===generation && !signaler.signal.aborted ? currentAI() : undefined;
      const bot=makeBot({appId:cfg.appId,appSecret:cfg.appSecret});
      await connect({bot,groups:cfg.groups,store,notice,signal:signaler.signal,getAI,getSchedule});
    })().catch(()=>{}).finally(()=>{
      if (attempt!==generation) return;
      signaler.abort();
      resetAnalyzer();
      view.phase='error';
      view.binding='';
      view.warning='连接中断，请检查机器人凭据、网络与平台权限。5 分钟后自动重试。';
      retry=setTimeout(launch,300000);
      retry.unref();
    });
    current={signaler,done};
  }

  async function shutdown() {
    generation++;
    resetAnalyzer();
    clearTimeout(retry);
    if (current) {
      current.signaler.abort();
      await current.done;
      current=undefined;
    }
    view={phase:'stopped', binding:'',daily:view.daily || '',warning:''};
  }

  async function update(action, values) {
    if (busy || values.revision!==cfg.revision) throw new Problem(409,'设置已变化，请刷新页面后再操作。');
    let next = {...cfg, revision:cfg.revision+1};
    if(action==='schedule'){
      if(!validPushTime(values.pushTime))throw new Problem(400,'请选择有效的北京时间（HH:mm）。');
      if(values.pushTime===getSchedule().pushTime)return status();
      next.pushTime=values.pushTime;
      next.pushTimeChangedAt=Date.now();
      settings.write(next);
      cfg=next;
      return status();
    }
    if(action==='terminate') {
      const {appId}=values;
      if(!appId || appId!==cfg.appId && !known.has(appId) || values.confirm!==true ||
         values.changed!==changed || values.erased!==erased)throw new Problem(409,'请刷新并核对要清除的机器人。');
      busy=true;
      try {
        const storage=records(appId);
        if(appId===cfg.appId) {
          next={...next,enabled:false,appId:'',appSecret:'',groups:[],aiEnabled:false,aiKey:'',
            summaryModel:defaultSummaryModel,chatModel:defaultChatModel,pushTime:defaultPushTime,pushTimeChangedAt:0};
          settings.write(next);
          await shutdown();
          cfg=next;
          view={phase:'new',binding:'',daily:'',warning:''};
        }
        storage.clear();
        known.delete(appId);
        archives.delete(appId);
        changed++;erased++;
        return status();
      } finally {busy=false;}
    }
    if (action==='save') {
      const {appId,groups,appSecret} = values;
      if (typeof appId!=='string' || !/^[0-9]{4,24}$/.test(appId)) throw new Problem(400,'请填写数字格式的机器人 AppID。');
      try { checkGroups(groups); } catch { throw new Problem(400,'请填 1 至 12 个不同的群名，每个最多 24 个字符，不能含【】。'); }
      if(groups.some(g=>blocked(g)||mask(g)!==g))throw new Problem(400,'请用不含号码或其他敏感内容的分类简称。');
      if (typeof appSecret!=='string' || appSecret.length>512 || /\s/.test(appSecret)) throw new Problem(400,'请检查 AppSecret 格式。');
      const secret = appSecret || (appId===cfg.appId ? cfg.appSecret : '');
      if (!secret) throw new Problem(400,'请输入这个机器人的 AppSecret。');
      if(cfg.appId && cfg.appId!==appId)next.aiEnabled=false;
      next={...next, appId, appSecret:secret, groups, enabled:true};
    } else if (action==='ai') {
      const {apiKey,enabled,remove=false}=values;
      const previous=getModels();
      const {summaryModel=previous.summaryModel,chatModel=previous.chatModel}=values;
      if(!supportedModel(summaryModel) || !supportedModel(chatModel))
        throw new Problem(400,'请选择列表中的摘要模型和对话模型。');
      if (typeof enabled!=='boolean' || typeof remove!=='boolean' || typeof apiKey!=='string' ||
          (apiKey && (!/^sk-[A-Za-z0-9_-]{16,509}$/.test(apiKey) || /\s/.test(apiKey)))) {
        throw new Problem(400,'请只填写以 sk- 开头的 OpenAI API 密钥值。');
      }
      if (remove && (enabled || apiKey)) throw new Problem(400,'移除密钥时请关闭 AI 整理。');
      next.aiKey=remove?'':apiKey || cfg.aiKey || '';
      if (enabled && !next.aiKey) throw new Problem(400,'启用前请先填写 API 密钥。');
      next.aiEnabled=enabled;
      next.summaryModel=summaryModel;
      next.chatModel=chatModel;
      settings.write(next);
      if(!enabled || cfg.aiKey!==next.aiKey)resetAnalyzer();
      else if(summaryModel!==previous.summaryModel || chatModel!==previous.chatModel)aiStatus='';
      cfg=next;
      return status();
    } else if (action==='start' && cfg.appSecret) next.enabled=true;
    else if (action==='stop') next.enabled=false;
    else throw new Problem(400,'请先保存有效的机器人设置。');

    busy=true;
    try {
      settings.write(next);
      await shutdown();
      if (next.appId!==cfg.appId) view.daily='';
      cfg=next;
      if (cfg.enabled) launch();
      return status();
    } finally { busy=false; }
  }

  view={phase:cfg.appSecret?'stopped':'new',binding:'',daily:'',warning:''};
  if (cfg.enabled) launch();
  return {status,update,shutdown,manage};
}
