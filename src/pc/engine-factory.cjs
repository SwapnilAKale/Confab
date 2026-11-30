'use strict';
// Always-on service: Kokoro on 6 threads (benchmarked 5 Oct 2026 on an i5-13420H: first sentence about 2.4 s vs 3.1 s,
// real-time factor 0.65 vs 0.83 on 3 threads, no extra delay to dictation). Speech settings are built in; an optional
// "speech" object in the profile's settings.json overrides them (ttsThreads, modelRoot relative to the project,
// tts_engine: "kokoro" | "nano"). Top-level tts_engine in settings.json and CONFAB_TTS_ENGINE are also honoured;
// Kokoro remains the default.
// Pronunciation uses the Node normaliser (spoken-normalizer.cjs): no Python runs in the default PC speech path, so
// Windows application control (Smart App Control) cannot block it.
const fs=require('node:fs'),path=require('node:path');
const {NodeNormalizer}=require('./spoken-normalizer.cjs');
function readProfileJson(profile){if(!profile)return {};try{const value=JSON.parse(fs.readFileSync(path.join(profile,'settings.json'),'utf8'));return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}}
function profileSpeech(profile){const value=readProfileJson(profile).speech;return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}
function resolveTtsEngine(profile,speech,options={}){
 const raw=options.tts_engine??speech.tts_engine??readProfileJson(profile).tts_engine??process.env.CONFAB_TTS_ENGINE??'kokoro';
 if(raw!=='kokoro'&&raw!=='nano')throw Error('Unknown tts_engine: '+raw+' (expected "kokoro" or "nano")');
 return raw;
}
function makeEngine(root,{profile,tts_engine}={}){
 const speech={ttsThreads:6,...profileSpeech(profile)};
 if(speech.modelRoot)speech.modelRoot=path.resolve(root,speech.modelRoot);
 const ttsEngine=resolveTtsEngine(profile,speech,{tts_engine});
 const modelRoot=speech.modelRoot||path.resolve(__dirname,'../../assets/models');
 const frontendDir=path.join(speech.nanoModelDir?path.resolve(root,speech.nanoModelDir):path.join(modelRoot,'nano-edge-tts-standalone'),'frontend');
 const devText=speech.devText!==false;
 if(speech.ttsModule)speech.synthesizer=require(path.resolve(root,speech.ttsModule)).createSynthesizer(speech.ttsOptions||{});
 else if(ttsEngine==='nano'){
  speech.synthesizer=require('../nano-tts.cjs').createNanoSynthesizer({modelRoot,modelDir:speech.nanoModelDir?path.resolve(root,speech.nanoModelDir):undefined,threads:speech.ttsThreads,voice:speech.voice||'af_heart',speed:speech.speed});
 }
 const engine=new(require('../service/native-engine.cjs').NativeSpeechEngine)({...speech,vad:profile?require('./profile.cjs').settings(profile).vad:undefined,normalizer:new NodeNormalizer({devText,frontendDir}),optionalNormalizer:true});
 engine.ttsEngine=ttsEngine;
 return engine;
}
module.exports={makeEngine,resolveTtsEngine};
