'use strict';
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const profileApi=require('./profile.cjs'),crypto=require('node:crypto');
// Constant-time bearer check.
function secureEqual(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const aa=Buffer.from(a),bb=Buffer.from(b);return aa.length===bb.length&&crypto.timingSafeEqual(aa,bb);}
const {PcController}=require('./controller.cjs'),{LazySpeechEngine}=require('./lazy-engine.cjs'),{TalkbackGate}=require('./talkback.cjs'),{UpdateChecker,isSafeReleaseUrl}=require('./update-check.cjs');
const ttsSettings=require('../tts-settings.cjs');
const VERSION=require('../../package.json').version;
const MODE_ACTIONS={'mode:talkback':'talkback','mode:off':'off'};
// The tray's windows (Connect agents, Diagnose, Uninstall): src/ui/dialogs.ps1 in Windows PowerShell, with a hidden
// console, running the app's scripts with this process's Node.js. Not detached: Windows PowerShell started without
// any console never runs the script. The uninstaller it starts is its own process and outlives this one.
const DIALOGS=['agents','diagnose','uninstall','vocabulary','voice'];
function openDialog(root,mode,{profile,onExit}={}){
 const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const args=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(root,'src','ui','dialogs.ps1'),'-Mode',mode,'-Node',process.execPath,'-Root',root];
 if(profile)args.push('-Profile',profile);
 const child=require('node:child_process').spawn(ps,args,{stdio:'ignore',windowsHide:true,cwd:require('node:os').tmpdir()});
 if(onExit)child.once('exit',()=>onExit());
 child.unref();
 return child;
}
function openReleaseUrl(url){
 if(!isSafeReleaseUrl(url))return;
 const explorer=path.join(process.env.SystemRoot||'C:\\Windows','explorer.exe');
 require('node:child_process').spawn(explorer,[url],{stdio:'ignore',windowsHide:true}).unref();
}
// Copies scripts/update.ps1 into %TEMP% and runs it via a detached Node trampoline that spawns Windows PowerShell
// with a hidden console. A non-detached PowerShell child dies when update.ps1 stops resident.cjs, while a detached
// PowerShell process has no console and never runs; the detached Node trampoline bridges both cleanly.
function startSelfUpdate(root,info,{onExit}={}){
 if(!info||typeof info.version!=='string'||!isSafeReleaseUrl(info.downloadUrl))throw Error('Invalid update manifest.');
 const src=path.join(root,'scripts','update.ps1');
 if(!fs.existsSync(src))throw Error('Updater script is missing: '+src);
 const os=require('node:os');
 const tempScript=path.join(os.tmpdir(),'confab-update-'+process.pid+'-'+Date.now()+'.ps1');
 fs.copyFileSync(src,tempScript);
 const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const psArgs=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',tempScript,'-DownloadUrl',info.downloadUrl,'-Version',info.version,'-CallerPid',String(process.pid),'-SelfCleanup'];
 if(info.sha256)psArgs.push('-Sha256',info.sha256);
 if(info.size)psArgs.push('-Size',String(info.size));
 const trampoline='const {spawn}=require("node:child_process");const [ps,...args]=JSON.parse(process.env.CONFAB_UPDATE_CMD);const c=spawn(ps,args,{stdio:"ignore",windowsHide:true,cwd:process.cwd()});c.once("error",()=>process.exit(1));c.once("exit",code=>process.exit(code??1));';
 const child=require('node:child_process').spawn(process.execPath,['-e',trampoline],{
  stdio:'ignore',windowsHide:true,detached:true,cwd:os.tmpdir(),
  env:{...process.env,CONFAB_UPDATE_CMD:JSON.stringify([ps,...psArgs])}
 });
 child.once('error',()=>{try{fs.unlinkSync(tempScript);}catch{}onExit?.(1);});
 child.once('exit',code=>onExit?.(code??1));
 child.unref();
 return child;
}
function showUpdateMessage(title,message,kind='Information'){
 const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const script='Add-Type -AssemblyName System.Windows.Forms;[void][System.Windows.Forms.MessageBox]::Show($env:CONFAB_MSG_BODY,$env:CONFAB_MSG_TITLE,"OK",$env:CONFAB_MSG_ICON)';
 require('node:child_process').spawn(ps,['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script],{
  stdio:'ignore',windowsHide:true,cwd:require('node:os').tmpdir(),
  env:{...process.env,CONFAB_MSG_TITLE:String(title||'Confab'),CONFAB_MSG_BODY:String(message||''),CONFAB_MSG_ICON:kind==='Warning'?'Warning':'Information'}
 }).unref();
}
// Uses a detached Node.js helper (not PowerShell, which cannot run detached without a console) to wait for this
// resident process to exit and release its single-instance lock, then relaunch resident.cjs with the same root/profile.
function restartResident(root,profile,{waitPid=process.pid,entry=path.join(root,'src','pc','resident.cjs')}={}){
 const os=require('node:os');
 const logOut=path.join(profile,'resident.log');
 const logErr=path.join(profile,'resident-error.log');
 const helper=[
  'const fs=require("node:fs"),{spawn}=require("node:child_process");',
  'const pid=Number(process.env.CONFAB_RESTART_PID);',
  'const deadline=Date.now()+15000;',
  'const alive=()=>{try{process.kill(pid,0);return true;}catch{return false;}};',
  'function go(){',
  ' if(pid>0&&alive()&&Date.now()<deadline){setTimeout(go,100);return;}',
  ' let out="ignore",err="ignore";',
  ' try{out=fs.openSync(process.env.CONFAB_RESTART_OUT,"w");}catch{}',
  ' try{err=fs.openSync(process.env.CONFAB_RESTART_ERR,"w");}catch{}',
  ' spawn(process.execPath,[process.env.CONFAB_RESTART_ENTRY,process.env.CONFAB_RESTART_ROOT,process.env.CONFAB_RESTART_PROFILE],{cwd:process.env.CONFAB_RESTART_ROOT,detached:true,windowsHide:true,stdio:["ignore",out,err]}).unref();',
  ' if(typeof out==="number")try{fs.closeSync(out);}catch{}',
  ' if(typeof err==="number")try{fs.closeSync(err);}catch{}',
  '}',
  'go();'
 ].join('');
 require('node:child_process').spawn(process.execPath,['-e',helper],{
  stdio:'ignore',windowsHide:true,detached:true,cwd:os.tmpdir(),
  env:{...process.env,CONFAB_RESTART_PID:String(waitPid),CONFAB_RESTART_ENTRY:entry,CONFAB_RESTART_ROOT:root,CONFAB_RESTART_PROFILE:profile,CONFAB_RESTART_OUT:logOut,CONFAB_RESTART_ERR:logErr}
 }).unref();
}
async function run(root,{profile=profileApi.profileDir(),createTray,createInput,createAudio,engineFactory,idleMs,clock,holdMs=2000,dialog=openDialog,openUrl=openReleaseUrl,installUpdate=startSelfUpdate,restartApp=restartResident,showMessage=showUpdateMessage,updateCheck}={}){
 root=fs.realpathSync(root);profile=path.resolve(profile);const release=require('./single-instance.cjs').acquire(profile);if(!release)return null;
 // The service has no window either: keep hotkeys, audio and the badge off Windows' throttled slow cores (power.cjs).
 const powerThrottlingOff=require('../power.cjs').optOutOfPowerThrottling();
 let token,settings;try{({token}=profileApi.initialize(profile));settings=profileApi.settings(profile);}catch(error){release();throw error;}if(idleMs!==undefined)settings.modelsIdleMs=idleMs;
 const descriptor=path.join(profile,'endpoint.json'),draftDir=path.join(profile,'drafts');let controller,server,timer,closing=false,engine,tray,input,audio,updates,checkingUpdate=false,updating=false;const seen=new Map();
 // Talk-back: replies are spoken only for the turn sent with talk-back dictation (mode 'talkback'),
 // or never (mode 'off'). Prompt text stays in this gate's memory.
 // The cap clearing a forgotten talk-back is logged (no text), so a silent reply can be explained.
 const gate=new TalkbackGate({mode:settings.readMode,capMs:settings.talkbackCapMs,...(clock?{clock}:{}),onExpire:({pending,ageMs})=>logGate({route:'talkback',event:'cap_cleared',detail:pending,ageMs})});
 const sweeper=setInterval(()=>gate.sweep(),60000);sweeper.unref();
 function logGate(entry){try{const file=path.join(profile,'requests.jsonl');fs.appendFileSync(file,JSON.stringify({at:new Date().toISOString(),...entry})+'\n',{mode:0o600});}catch{}}
 async function close(){if(closing)return;closing=true;clearInterval(timer);clearInterval(sweeper);updates?.close();try{if(JSON.parse(fs.readFileSync(descriptor,'utf8')).pid===process.pid)fs.unlinkSync(descriptor);}catch{}if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}try{if(controller)await controller.close();else{input?.close();engine?.close();await audio?.close();await tray?.close();}}finally{release();}}
 function persist(){profileApi.saveSettings(profile,{...settings,readAloud:settings.readMode!=='off'});}
 function state(){return {pid:process.pid,version:VERSION,powerThrottlingOff,speechPowerThrottlingOff:engine?.power??null,phase:controller?.state||'starting',models:engine?.state||'unloaded',normalizerError:engine?.normalizerError||null,readMode:gate.mode,readAloud:gate.mode!=='off',tts:settings.tts,badge:settings.badge,checkUpdates:settings.checkUpdates,checkingUpdate,updating,updateAvailable:updates?.available||null,fullReply:settings.fullReply,talkback:gate.status().pending,hotkeys:input?.hotkeys?Object.fromEntries(Object.entries(input.hotkeys).map(([action,key])=>[action,key.label])):undefined,hotkeysUnavailable:(input?.missing||[]).map(a=>input.hotkeys?.[a]?.label||a),paused:settings.paused,modelsIdleMs:settings.modelsIdleMs,memory:process.memoryUsage(),...controller?.status()};}
 // Spoken length: the opening (spokenSentences/spokenChars) by default; the whole reply when fullReply is on.
 function spokenLimits(){return settings.fullReply?{sentences:0,chars:0,dateOrder:settings.dateOrder}:{sentences:settings.spokenSentences,chars:settings.spokenChars,dateOrder:settings.dateOrder};}
 function setMode(mode){gate.setMode(mode);settings.readMode=mode;controller.setReadAloud(mode!=='off');}
 async function control(action){
  if(action==='quit'){void close();return;}
  if(action==='restart'){if(updating)return;try{restartApp(root,profile);}catch(error){controller.failure('Could not restart Confab: '+(error.message||'unknown error'));return;}void close();return;}
  if(DIALOGS.includes(action)){
   const syncVocabulary=()=>{
    if(closing)return;
    const latest=profileApi.settings(profile);
    let changed=false;
    if(JSON.stringify(latest.vocabulary)!==JSON.stringify(settings.vocabulary)){
     settings.vocabulary=latest.vocabulary;
     engine.reload?.();
     changed=true;
    }
    if(JSON.stringify(latest.tts)!==JSON.stringify(settings.tts)){
     settings.tts=latest.tts;
     engine.setTts?.(settings.tts);
     changed=true;
    }
    if(changed)tray.update(state());
   };
   const syncTts=()=>{
    if(closing)return;
    const next=profileApi.settings(profile).tts;
    if(JSON.stringify(next)!==JSON.stringify(settings.tts)){
     settings.tts=next;
     engine.setTts?.(settings.tts);
     tray.update(state());
    }
   };
   dialog(root,action,{profile,onExit:action==='vocabulary'?syncVocabulary:action==='voice'?syncTts:undefined});
   return;
  }
  if(action==='openUpdate'){if(updates?.available?.url)openUrl(updates.available.url);return;}
  if(action==='installUpdate'){
   const info=updates?.available;
   if(!info||updating)return;
   updating=true;tray.update({...state()});
   tray.info?.('Updating Confab to v'+info.version+'. Confab will restart automatically.');
   try{
    installUpdate(root,info,{onExit:code=>{
     if(closing)return;
     updating=false;tray.update({...state()});
     if(code!==0)controller.failure('Could not update Confab to v'+info.version+'. Check your internet connection or see %TEMP%\\confab-update.log.');
    }});
   }catch(error){
    updating=false;tray.update({...state()});
    controller.failure('Could not start Confab update: '+(error.message||'unknown error'));
   }
   return;
  }
  if(action==='checkNow'){
   if(checkingUpdate||updating||!updates)return;
   checkingUpdate=true;tray.update({...state()});
   try{
    const res=await updates.checkNow();
    if(closing)return;
    if(res?.status==='update'){
     const msg='Confab v'+res.update.version+' is available.\n\nChoose Updates → Restart to update (v'+res.update.version+') in the tray menu to install it.';
     showMessage('Confab Updates',msg,'Information');
    }else if(res?.status==='up-to-date'){
     const msg='Confab v'+VERSION+' is up to date.';
     tray.info?.(msg);
     showMessage('Confab Updates',msg,'Information');
    }else if(res?.status==='error'){
     const msg='Could not check for updates. Check your internet connection.';
     controller.failure(msg);
     showMessage('Confab Updates',msg,'Warning');
    }
   }finally{checkingUpdate=false;if(!closing)tray.update({...state()});}
   return;
  }
  if(MODE_ACTIONS[action])setMode(MODE_ACTIONS[action]);
  else if(action==='readAloud')setMode(gate.mode==='off'?'talkback':'off');
  else if(action==='mute'){controller.toggleMute();tray.update({...state()});return;}
  else if(action==='replayLast'){controller.replayLast();tray.update({...state()});return;}
  else if(action==='resumeLast'){controller.resumeStopped();tray.update({...state()});return;}
  else if(action==='fullReply'){settings.fullReply=!settings.fullReply;controller.spoken=spokenLimits();}
  else if(action.startsWith('voice:')){settings.tts=ttsSettings.resolve({...settings.tts,voice:action.slice(6)});engine.setTts?.(settings.tts);}
  else if(action.startsWith('speed:')){settings.tts=ttsSettings.resolve({...settings.tts,speed:Number(action.slice(6))});engine.setTts?.(settings.tts);}
  else if(action==='badge'){settings.badge=!settings.badge;tray.setBadgeEnabled?.(settings.badge);}
  else if(action==='checkUpdates'){settings.checkUpdates=!settings.checkUpdates;updates?.setEnabled(settings.checkUpdates);}
  else if(action==='pause'){const paused=!settings.paused;await controller.setPaused(paused);settings.paused=controller.paused;}
  persist();tray.update({...state()});
 }
 try{
  tray=createTray?createTray():new(require('./windows-tray.cjs').WindowsTray)();await tray.ready;tray.on('failure',()=>void close());tray.setBadgeEnabled?.(settings.badge);
  input=createInput?createInput():new(require('../input/windows-text.cjs').WindowsTextInput)({restoreClipboard:true,talkback:true,partial:true,immediate:true,hotkeys:settings.hotkeys,muteTap:settings.muteTap!==false,accessibility:new(require('../input/lazy-accessibility.cjs').LazyAccessibility)()});
  audio=createAudio?createAudio():new(require('./audio-threads.cjs').ThreadedAudio)();
  engine=new LazySpeechEngine(engineFactory||(()=>require('./engine-factory.cjs').makeEngine(root,{profile})),{idleMs:settings.modelsIdleMs,busy:()=>!!controller?.capture||controller?.pendingReplies>0});
  controller=new PcController({engine,audio,input,notify:tray,lazy:true,spoken:spokenLimits(),bargeIn:settings.voiceInterrupt!==false,onTalkback:text=>gate.dictated(text),onDisarm:()=>gate.disarm(),saveDraft:text=>{fs.mkdirSync(draftDir,{recursive:true});const name=require('node:crypto').createHash('sha256').update(text).digest('hex');fs.writeFileSync(path.join(draftDir,name+'.json'),JSON.stringify({text,at:Date.now()}),{mode:0o600});},clearDraft:text=>{try{fs.unlinkSync(path.join(draftDir,require('node:crypto').createHash('sha256').update(text).digest('hex')+'.json'));}catch{}}});
  await controller.ready();controller.setReadAloud(gate.mode!=='off');if(settings.paused)await controller.setPaused(true);
  let controls=Promise.resolve();tray.on('action',action=>{controls=controls.then(()=>control(action)).catch(()=>controller.failure('Tray action failed. Check Confab status.'));});
  // Bounded request log and counters: status, reason, decision, agent, session/turn ids and time; for a turn that
  // missed a waiting talk-back, its similarity and the two lengths (match).
  // Never prompt or reply text, reply ids, or tokens.
  const requestLog=path.join(profile,'requests.jsonl'),recent=[],counters={total:0,accepted:0,rejected:0,byReason:{}};let lastRejected=null;
  function record(entry){entry={at:new Date().toISOString(),...entry};counters.total++;if(entry.accepted)counters.accepted++;else{counters.rejected++;counters.byReason[entry.reason]=(counters.byReason[entry.reason]||0)+1;lastRejected=entry;}recent.push(entry);while(recent.length>100)recent.shift();try{try{if(fs.statSync(requestLog).size>262144)fs.renameSync(requestLog,path.join(profile,'requests.1.jsonl'));}catch{}fs.appendFileSync(requestLog,JSON.stringify(entry)+'\n',{mode:0o600});}catch{}}
  const respond=(res,code,value,meta={})=>{record({route:meta.route||null,event:meta.event||null,agent:meta.agent||null,...(meta.session!==undefined?{session:meta.session}:{}),...(meta.turn?{turn:meta.turn}:{}),status:code,accepted:value.accepted===true,reason:value.reason,...(value.detail?{detail:value.detail}:{}),...(meta.decision?{decision:meta.decision}:{}),...(meta.match?{match:meta.match}:{})});res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));};
  // Held replies: released by a matching turn for the same session (and turn id, when one was sent) within
  // HOLD_MS, else logged as not_talkback. The text stays in memory only.
  const held=new Map(),HOLD_MS=holdMs;
  function hold(key,turnId,text,meta){
   const id=key+':'+meta.turn+':'+Date.now()+':'+Math.random();
   const timer=setTimeout(()=>{if(held.delete(id))record({...meta,route:'/event',event:'reply',status:200,accepted:false,reason:'not_talkback',decision:'not_talkback',detail:'held_expired'});},HOLD_MS);timer.unref?.();
   held.set(id,{key,turnId,text,meta,timer});while(held.size>20){const [first,value]=held.entries().next().value;clearTimeout(value.timer);held.delete(first);}
  }
  function releaseHeld(key,turnId){
   for(const [id,h] of held){
    if(h.key!==key||(turnId&&h.turnId&&h.turnId!==turnId))continue;
    held.delete(id);clearTimeout(h.timer);
    const decision=gate.reply(key,h.turnId);
    const queued=decision.speak&&controller.reply(h.text);
    record({...h.meta,route:'/event',event:'reply',status:queued?202:200,accepted:!!queued,reason:queued?'queued':decision.decision==='mode_off'?'disabled':decision.speak?(controller.lastSpeech?.reason||'suppressed'):'not_talkback',decision:decision.decision,detail:'held_released'});
    return;
   }
  }
  // A reply judged by the talk-back gate and spoken if owned. `answer(code, value, meta)` reports the outcome:
  // the HTTP response, or the request log for a reply decided later (a committed candidate).
  function finalReply(key,turnId,text,id,meta,answer){
   if(seen.has(key+':'+id)){answer(200,{accepted:false,reason:'duplicate'},meta);return;}
   seen.set(key+':'+id,Date.now());while(seen.size>1000)seen.delete(seen.keys().next().value);
   const decision=gate.reply(key,turnId);meta={...meta,decision:decision.decision};
   // A reply can overtake its own turn event (Codex runs both hooks in the background). While a talk-back
   // draft still waits for its turn, an unmatched reply is held briefly instead of being judged at once.
   if(!decision.speak&&decision.decision==='not_talkback'&&gate.status().pending==='dictation'){hold(key,turnId,text,meta);answer(202,{accepted:true,reason:'held'},{...meta,decision:'held'});return;}
   if(!decision.speak){answer(200,{accepted:false,reason:decision.decision==='mode_off'?'disabled':'not_talkback'},meta);return;}
   if(controller.reply(text)){answer(202,{accepted:true,reason:'queued'},meta);return;}
   const speech=controller.lastSpeech||{};answer(200,{accepted:false,reason:speech.reason||'suppressed',...(speech.detail?{detail:speech.detail}:{})},meta);
  }
  // Reply candidates (event 'reply' with final:false): harnesses such as Cursor report each assistant message of
  // a turn, including in-between ones. The newest candidate per session and turn replaces the previous one and is
  // judged only when 'reply-end' arrives with status completed (or none); aborted or errored turns are discarded.
  // Text stays in memory; an uncommitted candidate is dropped after CANDIDATE_MS.
  const candidates=new Map(),ended=new Map(),streams=new Map(),CANDIDATE_MS=30*60000,END_GRACE_MS=holdMs;
  const later=meta=>(code,value,m)=>record({...m,route:'/event',event:'reply',status:code,accepted:value.accepted===true,reason:value.reason,...(value.detail?{detail:value.detail}:{})});
  function replyChunk(key,turnId,text,id,isFinal,meta,answer){
   if(seen.has(key+':'+id)){answer(200,{accepted:false,reason:'duplicate'},meta);return;}
   seen.set(key+':'+id,Date.now());while(seen.size>1000)seen.delete(seen.keys().next().value);
   const slot=key+'\0'+(turnId||'');
   let stream=streams.get(slot);
   if(!stream){
    const decision=gate.reply(key,turnId);
    meta={...meta,decision:decision.decision};
    const timer=setTimeout(()=>streams.delete(slot),CANDIDATE_MS);timer.unref?.();
    stream={speak:decision.speak,decision:decision.decision,rawParts:[],spokenChars:0,capped:false,first:true,done:false,timer};
    streams.set(slot,stream);
    while(streams.size>50){const [firstKey,val]=streams.entries().next().value;clearTimeout(val.timer);streams.delete(firstKey);}
   }else{
    meta={...meta,decision:stream.decision};
   }
   if(stream.done){answer(200,{accepted:false,reason:'stream_ended'},meta);return;}
   if(!stream.speak){
    if(isFinal){clearTimeout(stream.timer);streams.delete(slot);}
    answer(200,{accepted:false,reason:stream.decision==='mode_off'?'disabled':'not_talkback'},meta);
    return;
   }
   const piece=String(text||'').trim();
   let queued=false;
   if(piece){
    stream.rawParts.push(piece);
    const fullRaw=stream.rawParts.join(' ');
    const limits=spokenLimits();
    if(!stream.capped){
     if(limits.chars>0&&stream.spokenChars>=limits.chars){
      stream.capped=true;
      if(controller.lastSpokenReply)controller.lastSpokenReply.raw=fullRaw;
     }else{
      queued=controller.reply(piece,{streamChunk:true,streamRaw:fullRaw,streamFirst:stream.first});
      stream.first=false;
      if(queued){
       stream.spokenChars+=piece.length;
       if(limits.chars>0&&stream.spokenChars>=limits.chars)stream.capped=true;
      }
     }
    }else if(controller.lastSpokenReply){
     controller.lastSpokenReply.raw=fullRaw;
    }
   }
   if(isFinal){
    stream.done=true;clearTimeout(stream.timer);streams.delete(slot);
    if(stream.rawParts.length&&controller.lastSpokenReply)controller.lastSpokenReply.raw=stream.rawParts.join(' ');
   }
   answer(queued?202:200,{accepted:true,reason:queued?'queued':isFinal?'stream_ended':stream.capped?'capped':'accepted'},meta);
  }
  function candidate(key,turnId,text,id,meta,answer){
   const slot=key+'\0'+(turnId||'');
   // The end event can arrive first; a candidate within the grace period is then the final answer.
   const end=ended.get(slot);if(end&&Date.now()-end.at<END_GRACE_MS){ended.delete(slot);answer(202,{accepted:true,reason:'candidate'},{...meta,decision:'candidate'});if(!end.status||end.status==='completed')finalReply(key,turnId,text,id,{...meta,detail:'committed_late'},later(meta));return;}
   const previous=candidates.get(slot);if(previous)clearTimeout(previous.timer);
   const timer=setTimeout(()=>candidates.delete(slot),CANDIDATE_MS);timer.unref?.();
   candidates.set(slot,{text,id,meta,timer});while(candidates.size>50){const [first,value]=candidates.entries().next().value;clearTimeout(value.timer);candidates.delete(first);}
   answer(202,{accepted:true,reason:'candidate'},{...meta,decision:'candidate'});
  }
  function replyEnd(key,turnId,status,meta,answer){
   const slot=key+'\0'+(turnId||'');
   const st=streams.get(slot);
   if(st){st.done=true;clearTimeout(st.timer);streams.delete(slot);answer(200,{accepted:true,reason:'stream_ended'},meta);return;}
   const c=candidates.get(slot);
   if(!c){ended.set(slot,{at:Date.now(),status});while(ended.size>50)ended.delete(ended.keys().next().value);answer(200,{accepted:true,reason:'no_candidate'},meta);return;}
   candidates.delete(slot);clearTimeout(c.timer);
   if(status&&status!=='completed'){answer(200,{accepted:true,reason:'discarded',detail:status},meta);return;}
   finalReply(key,turnId,c.text,c.id,{...c.meta,event:'reply-end'},answer);
  }
  const invalid=reason=>Object.assign(Error(reason),{reason});
  const optionalId=(value,reason)=>{if(value===undefined||value===null)return null;if(typeof value!=='string'||!value||value.length>200)throw invalid(reason);return value;};
  server=http.createServer(async(req,res)=>{
   // Reject browser requests before authentication. No CORS and no browser endpoints.
   const route=['/health','/event','/requests','/tts-preview','/tts-settings'].includes(req.url)?req.url:'other';
   if(req.headers.origin!==undefined||req.headers['sec-fetch-site']!==undefined||req.method==='OPTIONS'){respond(res,403,{accepted:false,reason:'browser_request'},{route});return;}
   if(req.headers.host!=='127.0.0.1:'+server.address().port){respond(res,403,{accepted:false,reason:'bad_host'},{route});return;}
   if(!secureEqual(req.headers.authorization,'Bearer '+token)){respond(res,403,{accepted:false,reason:'unauthorized'},{route});return;}
   if(req.method==='GET'&&req.url==='/health'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({...state(),requests:{...counters,byReason:{...counters.byReason}},lastRejected}));return;}
   if(req.method==='GET'&&req.url==='/requests'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({requests:recent}));return;}
   if(req.method==='POST'&&(req.url==='/tts-preview'||req.url==='/tts-settings')){
    try{
     let body='';for await(const chunk of req){body+=chunk;if(body.length>16384)throw invalid('too_large');}
     let data={};if(body.trim()){try{data=JSON.parse(body.replace(/^\uFEFF/,''));}catch{throw invalid('invalid_json');}}
     if(!data||typeof data!=='object'||Array.isArray(data))throw invalid('invalid_request');
     if(req.url==='/tts-settings'){
      settings.tts=ttsSettings.resolve({...settings.tts,...data});
      engine.setTts?.(settings.tts);persist();tray.update({...state()});
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({ok:true,tts:settings.tts}));
      return;
     }
     if(data.stop){controller.previewVoice({stop:true});res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({ok:true,stopped:true}));return;}
     const previewTts=ttsSettings.resolve({...settings.tts,...data});
     const previewText=typeof data.text==='string'&&data.text.trim()?data.text.trim().slice(0,300):undefined;
     controller.previewVoice({text:previewText,tts:previewTts});
     res.writeHead(202,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({ok:true,tts:previewTts}));
    }catch(error){res.writeHead(400,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({ok:false,reason:error.reason||'invalid_request'}));}
    return;
   }
   if(req.method!=='POST'||req.url!=='/event'){respond(res,404,{accepted:false,reason:'not_found'},{route});return;}
   const meta={route};
   try{
    let body='';for await(const chunk of req){body+=chunk;if(body.length>262144)throw invalid('too_large');}let data;try{data=JSON.parse(body.replace(/^\uFEFF/,''));/* Windows PowerShell adds a byte-order mark when $OutputEncoding is UTF-8 */}catch{throw invalid('invalid_json');}
    if(!data||typeof data!=='object'||typeof data.agent!=='string'||!data.agent||data.agent.length>100||typeof data.sessionId!=='string'||data.sessionId.length>200)throw invalid('invalid_identity');
    meta.agent=data.agent;meta.session=data.sessionId;meta.event=typeof data.event==='string'?data.event.slice(0,20):null;
    // 'prompt' is the previous name of 'turn' (no text, so it never matches a talk-back).
    if(!['reply','reply-chunk','reply-end','turn','prompt','detach'].includes(data.event))throw invalid('unknown_event');
    const turnId=optionalId(data.turnId,'invalid_turn_id');if(turnId)meta.turn=turnId;
    if(data.event==='turn'&&data.text!==undefined&&(typeof data.text!=='string'||data.text.length>60000))throw invalid('invalid_text');
    if(data.event==='reply'||data.event==='reply-chunk'){if(typeof data.text!=='string'||data.text.length>60000)throw invalid('invalid_text');if(data.id===undefined||data.id===null||data.id==='')throw invalid('missing_id');optionalId(data.id,'invalid_id');}
    if(settings.paused){respond(res,200,{accepted:false,reason:'paused'},meta);return;}
    const key=data.agent+':'+data.sessionId;
    if(data.event==='turn'||data.event==='prompt'){const decision=gate.turn(key,turnId,data.event==='turn'?data.text:undefined);meta.decision=decision;if(gate.lastMismatch)meta.match=gate.lastMismatch;respond(res,200,{accepted:true,reason:decision},meta);if(decision==='match')releaseHeld(key,turnId);return;}
    if(data.event==='detach'){gate.detach(key);respond(res,200,{accepted:true,reason:'recorded'},meta);return;}
    const answer=(code,value,m)=>respond(res,code,value,m);
    if(data.event==='reply-chunk'){replyChunk(key,turnId,data.text,data.id,data.final===true,meta,answer);return;}
    // Cursor reports every assistant message of a turn; only the last one before 'reply-end' is the answer.
    if(data.event==='reply'&&data.final===false){candidate(key,turnId,data.text,data.id,meta,answer);return;}
    if(data.event==='reply-end'){replyEnd(key,turnId,typeof data.status==='string'?data.status.slice(0,20):null,meta,answer);return;}
    finalReply(key,turnId,data.text,data.id,meta,answer);
   }catch(error){respond(res,400,{accepted:false,reason:error.reason||'invalid_request'},meta);}
  });server.requestTimeout=1000;server.headersTimeout=1000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});fs.writeFileSync(descriptor,JSON.stringify({pid:process.pid,port:server.address().port,version:VERSION}),{mode:0o600});
  if(updateCheck!==false){
   updates=new UpdateChecker({profile,currentVersion:VERSION,enabled:settings.checkUpdates,...(clock?{clock}:{}),...(updateCheck&&typeof updateCheck==='object'?updateCheck:{}),onUpdate:info=>{tray.update(state());if(info.notify)tray.info?.('Confab v'+info.version+' is available. Click Restart to update in the tray menu to install it.');}});
   updates.start();
  }
  tray.update(state());let tick=0;timer=setInterval(()=>{tray.update(state());if(++tick%15===0)try{input.retryHotkeys?.();}catch{}},1000);process.once('SIGINT',()=>void close());process.once('SIGTERM',()=>void close());
  return {close,controller,engine,tray,server,state,control,profile,gate,updates};
 }catch(e){await close();throw e;}
}
if(require.main===module)run(process.argv[2],{profile:process.argv[3]||profileApi.profileDir()}).catch(e=>{process.stderr.write('Confab resident failed: '+e.message+'\n');process.exitCode=1;});
module.exports={run,VERSION,restartResident,startSelfUpdate};
