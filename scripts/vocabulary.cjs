'use strict';
// Read and save custom speech-to-text vocabulary in the profile's settings.json, as used by the tray's
// "Custom words" window (src/ui/dialogs.ps1).
//   node scripts/vocabulary.cjs get [--profile <dir>] [--json]
//   node scripts/vocabulary.cjs set --file <json> [--profile <dir>] [--json]
const fs=require('node:fs'),path=require('node:path');
const profileApi=require('../src/pc/profile.cjs'),vocab=require('../src/asr-vocabulary.cjs');
const ascii=text=>text.replace(/[\u007f-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));

function readRawSettings(profile){
 try{
  const parsed=JSON.parse(fs.readFileSync(path.join(profile,'settings.json'),'utf8').replace(/^\uFEFF/,''));
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{};
 }catch{return {};}
}

function getVocabulary(profile=profileApi.profileDir()){
 const current=vocab.resolve(readRawSettings(profile).vocabulary);
 return {...current,builtinCount:vocab.DEFAULT_TERMS.length};
}

function saveVocabulary(incoming,profile=profileApi.profileDir()){
 fs.mkdirSync(profile,{recursive:true});
 const raw=readRawSettings(profile);
 const existing=vocab.resolve(raw.vocabulary);
 const next=vocab.resolve({
  enabled:incoming.enabled!==undefined?incoming.enabled:existing.enabled,
  builtins:incoming.builtins!==undefined?incoming.builtins:existing.builtins,
  boost:incoming.boost!==undefined?incoming.boost:existing.boost,
  terms:incoming.terms!==undefined?incoming.terms:existing.terms,
  replacements:incoming.replacements!==undefined?incoming.replacements:existing.replacements
 });
 profileApi.saveSettings(profile,{...raw,vocabulary:next});
 return {...next,builtinCount:vocab.DEFAULT_TERMS.length};
}

module.exports={getVocabulary,saveVocabulary};

if(require.main===module){
 const args=process.argv.slice(2),action=args[0],json=args.includes('--json');
 const opt=name=>{const i=args.indexOf(name);return i>=0&&args[i+1]?args[i+1]:null;};
 const profile=opt('--profile')||profileApi.profileDir();
 const print=(value,text)=>{if(json)process.stdout.write(ascii(JSON.stringify(value))+'\n');else console.log(text);};
 try{
  if(action==='get'){
   const v=getVocabulary(profile);
   print(v,'Enabled: '+v.enabled+'\nBuilt-ins: '+v.builtins+' ('+v.builtinCount+' terms)\nCustom terms ('+v.terms.length+'): '+v.terms.join(', '));
  }else if(action==='set'){
   const file=opt('--file');if(!file)throw Error('Missing --file <json>');
   const payload=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
   const saved=saveVocabulary(payload,profile);
   print({ok:true,vocabulary:saved},'Saved '+saved.terms.length+' custom term(s) and '+Object.keys(saved.replacements).length+' replacement(s).');
  }else{
   console.error('Usage: node scripts/vocabulary.cjs get | set --file <json> [--profile <dir>] [--json]');
   process.exitCode=2;
  }
 }catch(e){
  if(json)process.stdout.write(ascii(JSON.stringify({error:e.message}))+'\n');else console.error(e.message);
  process.exitCode=1;
 }
}
