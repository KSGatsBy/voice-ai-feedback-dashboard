import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {taxonomyFrom,validateCategories} from './rules.mjs';
import {askWithFeedback} from './retry.mjs';
import {readJSON,atomic,key,contentKey,staticRecords} from '../lib/data.mjs';

const root=process.cwd(), dataPath=path.join(root,'comments.json');
const apiKey=process.env.OPENAI_API_KEY;
if(!apiKey)throw new Error('OPENAI_API_KEY missing; enrichment cannot run');
const base=(process.env.OPENAI_BASE_URL||'https://gw.gburouter.com/v1').replace(/\/$/,'');
const model=process.env.OPENAI_MODEL||'gbu-azure-gpt-6-luna';
const prompts=Object.fromEntries(await Promise.all(['translation','summary','sentiment','taxonomy','filter','review'].map(async k=>[k,await readFile(path.join(root,'prompts',k+'.md'),'utf8')])));
const dictionary=taxonomyFrom(prompts.taxonomy);
const promptHash=createHash('sha256').update(JSON.stringify(prompts)).digest('hex');
const payload=JSON.parse(await readFile(dataPath,'utf8'));
const queuePath=path.join(root,'data/analysis-queue.json');
const queue=await readJSON(queuePath,{records:[]});
if(!Array.isArray(queue.records)||!Array.isArray(payload.records))throw new Error('Invalid record store');

const baseline=await staticRecords(root);
const publishedKeys=new Set([...payload.records,...baseline].map(key));
const publishedContents=new Set([...payload.records,...baseline].map(contentKey));
queue.records=queue.records.filter(r=>!publishedKeys.has(key(r))&&!publishedContents.has(contentKey(r)));

const limitFlagIdx=process.argv.indexOf('--limit');
const limit=Number((limitFlagIdx>=0?process.argv[limitFlagIdx+1]:process.env.ANALYSIS_LIMIT)||100);
if(!Number.isInteger(limit)||limit<1)throw new Error('Invalid ANALYSIS_LIMIT');
const concurrency=Math.max(1,Number(process.env.ENRICH_CONCURRENCY||4));
const delayMs=Math.max(0,Number(process.env.ENRICH_DELAY_MS||0));
const maxRetries=Math.max(1,Number(process.env.MAX_ENRICH_RETRIES||3));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const retryQuarantined=process.env.RETRY_QUARANTINED==='true';
const simejiFullEnrich=process.env.SIMEJI_FULL_ENRICH==='true';

// Prioritize untouched reviews ahead of previously failed ones, and interleave across (product, platform)
// so a single batch covers all products and platforms instead of starving behind high-volume apps.
const attemptsOf=r=>r.retry_count??(r.last_error?1:0);
function interleaveByBucket(list){
 const tiers=new Map();
 for(const r of list){
  const a=attemptsOf(r);
  if(!tiers.has(a))tiers.set(a,[]);
  tiers.get(a).push(r);
 }
 const ordered=[];
 for(const tier of [...tiers.keys()].sort((a,b)=>a-b)){
  const buckets=new Map();
  for(const r of tiers.get(tier)){
   const bk=`${r.product||''}|${r.platform||r.source||''}`;
   if(!buckets.has(bk))buckets.set(bk,[]);
   buckets.get(bk).push(r);
  }
  const queues=[...buckets.values()].map(arr=>arr.sort((a,b)=>{
   const ta=Date.parse(a.published_at||''), tb=Date.parse(b.published_at||'');
   if(Number.isFinite(ta)&&Number.isFinite(tb)&&tb!==ta)return tb-ta;
   return 0;
  }));
  let added=true;
  while(added){
   added=false;
   for(const q of queues){
    if(q.length){ordered.push(q.shift());added=true;}
   }
  }
 }
 return ordered;
}
const eligible=interleaveByBucket(
 queue.records.filter(r=>retryQuarantined||(attemptsOf(r)<maxRetries&&r.enrichment_status!=='quarantined'))
);
const pending=eligible.slice(0,limit);

const failed=[];
let completed=0, skippedNonVoice=0, fatalAborted=false;
const diagnosticsDir=path.join(root,'data/enrichment');
await mkdir(diagnosticsDir,{recursive:true});
// Persist each failed attempt immediately so cancellation does not erase evidence.
const attemptPath=path.join(diagnosticsDir,'attempts.jsonl');
await writeFile(attemptPath,'');
const labels={Positive:'积极',Negative:'消极',Neutral:'中立',Mixed:'折中'};

// Serialize atomic writes across concurrent workers so .tmp renames never race.
let saveChain=Promise.resolve();
const enqueueWrite=fn=>{saveChain=saveChain.then(fn,fn);return saveChain;};
const saveQueue=()=>enqueueWrite(()=>atomic(queuePath,queue));
const saveAll=()=>enqueueWrite(async()=>{await atomic(dataPath,payload);await atomic(queuePath,queue);});
const logAttempt=entry=>enqueueWrite(()=>writeFile(attemptPath,JSON.stringify(entry)+'\n',{flag:'a'}));

function affectedStages(issues){
 const text=issues.join('\n').toLowerCase();
 const stages=new Set(['review']);
 if(/译文|翻译|translation|漏译|错译/.test(text))stages.add('translation');
 if(/摘要|summary|要点/.test(text)){stages.add('summary');stages.add('taxonomy');}
 if(/情感|情绪|sentiment|positive|negative|neutral|mixed|正负/.test(text))stages.add('sentiment');
 if(/分类|标签|口径|category|taxonomy|三级|父级|其他/.test(text))stages.add('taxonomy');
 if(/simeji|语音相关|filter/.test(text))stages.add('filter');
 if(stages.size===1){stages.add('summary');stages.add('sentiment');stages.add('taxonomy');}
 return stages;
}

function invalidateStages(record,stages){
 if(!record.analysis_cache)return;
 for(const k of Object.keys(record.analysis_cache)){
  const colon=k.indexOf(':');
  const keyStage=colon>0?k.slice(0,colon):null;
  if(keyStage?stages.has(keyStage):true)delete record.analysis_cache[k];
 }
}

async function ask(record,stage,input,check,instruction=''){
 const targets=Array.isArray(record.review_targets)?new Set(record.review_targets):null;
 if(record.review_issues&&(!targets||targets.has(stage))){
  instruction+='\n上次语义审校意见（仅供复核，仍以原文及分类字典为准）：'+record.review_issues;
 }
 const rawHash=createHash('sha256').update(JSON.stringify({stage,input,instruction,promptHash,model})).digest('hex');
 const cacheKey=`${stage}:${rawHash}`;
 record.analysis_cache ||= {};
 if(Object.hasOwn(record.analysis_cache,cacheKey))return check(record.analysis_cache[cacheKey]);
 if(Object.hasOwn(record.analysis_cache,rawHash))return check(record.analysis_cache[rawHash]);
 let accepted;
 const answer=await askWithFeedback({
  stage,
  input,
  prompt:prompts[stage]+'\n'+instruction,
  check:v=>{const res=check(v);accepted=v;return res;},
  request:async messages=>{
   const maxRateRetries=4;
   for(let rAttempt=0;rAttempt<=maxRateRetries;rAttempt++){
    if(delayMs>0)await sleep(delayMs);
    const response=await fetch(base+'/chat/completions',{
     method:'POST',
     redirect:'error',
     signal:AbortSignal.timeout(90000),
     headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},
     body:JSON.stringify({model,response_format:{type:'json_object'},messages})
    });
    if(response.ok){
     const body=await response.json();
     return JSON.parse(body.choices?.[0]?.message?.content||'null');
    }
    const detail=await response.json().catch(()=>({}));
    const message=String(detail.error?.message||'').split(apiKey).join('[REDACTED]').replace(/sk-[A-Za-z0-9_-]+/g,'[REDACTED]').slice(0,800);
    if([429,502,503,504].includes(response.status)&&rAttempt<maxRateRetries){
     const retryHeader=Number(response.headers?.get?.('retry-after')||0);
     const msgMatch=message.match(/retry\s+after\s+(\d+)\s*s/i);
     const waitSec=Math.min(60,Math.max(retryHeader||0,msgMatch?Number(msgMatch[1])+2:0,(rAttempt+1)*15));
     console.warn(`[${record.id}] ${stage} HTTP ${response.status} rate-limited; backing off ${waitSec}s (retry ${rAttempt+1}/${maxRateRetries})`);
     await sleep(waitSec*1000);
     continue;
    }
    const error=new Error(`AI HTTP ${response.status}: ${message}`);
    error.fatal=[401,402,403,429].includes(response.status);
    throw error;
   }
  },
  onFailure:async detail=>{
   await logAttempt({id:record.id,source:record.source,source_id:record.source_id,...detail});
   console.warn(`[${record.id}] ${stage} attempt ${detail.attempt}: ${detail.reason}`);
  }
 });
 record.analysis_cache[cacheKey]=accepted;
 await saveQueue();
 return answer;
}

function textField(field,allowEmpty=false){
 return v=>{
  if(!v||typeof v[field]!=='string'||(!allowEmpty&&!v[field].trim()))throw new Error('Invalid '+field);
  return v[field].trim();
 };
}

async function enrichOne(source){
 const original={product:source.product,content_original:source.content_original};
 const result={};

 // For Simeji, run voice-relevance filter FIRST to avoid wasting 5 LLM calls on keyboard skin/emoji reviews.
 if(source.product==='Simeji'){
  const voice=await ask(source,'filter',{n:1,...original},v=>{
   const i=v?.items?.[0];
   if(v?.items?.length!==1||i?.n!==1||!['明确相关','不确定','不相关'].includes(i?.decision)||typeof i.reason!=='string'||!Array.isArray(i.evidence)||i.evidence.some(e=>typeof e!=='string'||!source.content_original.includes(e))){
    throw new Error('Invalid Simeji decision or non-verbatim evidence');
   }
   return i;
  });
  result.voice_relevance=voice.decision;
  result.voice_evidence=voice.evidence;
  result.voice_reason=voice.reason;
  result.is_voice_related=voice.decision==='不确定'?null:voice.decision==='明确相关';

  if(voice.decision==='不相关'&&!simejiFullEnrich){
   const fallbackSentiment=Object.hasOwn(labels,source.sentiment)?source.sentiment:'Neutral';
   Object.assign(source,result,{
    content_translation:source.content_translation||'',
    summary:voice.reason?`非语音相关评论：${voice.reason}`:'非语音相关评论',
    sentiment:fallbackSentiment,
    sentimentLabel:labels[fallbackSentiment],
    tag:'非语音相关',
    category_lvl1:'其他',
    category_lvl2:'',
    category_lvl3:'',
    enrichment_provider:'gbu-gpt-gateway',
    enrichment_model:model,
    enrichment_sha256:source.raw_sha256,
    enrichment_prompt_sha256:promptHash,
    enrichment_skip_reason:'simeji_not_voice_related',
    enriched_at:new Date().toISOString(),
    enrichment_status:'complete'
   });
   skippedNonVoice++;
   return;
  }
 }

 // Allow 1 targeted in-run self-correction pass if semantic review flags specific stages.
 for(let pass=1;pass<=2;pass++){
  result.content_translation=await ask(source,'translation',{content_original:source.content_original},textField('content_translation',!source.content_original));
  result.summary=await ask(source,'summary',original,textField('summary',true));
  result.sentiment=await ask(source,'sentiment',original,v=>{
   if(!Object.hasOwn(labels,v?.sentiment))throw new Error('Invalid sentiment');
   return v.sentiment;
  });
  const categoryInput={product:source.product,summary:result.summary};
  const categories=await ask(source,'taxonomy',categoryInput,v=>{
   if(v?.needs_original===true)return {needs_original:true};
   return validateCategories(v,dictionary);
  },'本次未提供原文。若属于需要回查原文的不确定情况，只返回 {"needs_original":true}，不要猜测；否则按既定格式输出三个分类字段。');
  Object.assign(result,categories.needs_original
   ? await ask(source,'taxonomy',{...categoryInput,content_original:source.content_original},v=>validateCategories(v,dictionary))
   : categories);

  const review=await ask(source,'review',{...original,...result},v=>{
   if(typeof v?.approved!=='boolean'||!Array.isArray(v.issues)||v.issues.some(i=>typeof i!=='string'))throw new Error('Invalid review result');
   return v;
  },'分类字典与口径如下；不要仅凭父级名称的字面含义额外收紧纳入条件：\n'+prompts.taxonomy);

  if(review.approved)break;
  const targets=affectedStages(review.issues);
  source.review_issues=review.issues.join('; ');
  source.review_targets=[...targets];
  invalidateStages(source,targets);
  if(pass===2)throw new Error('Semantic review: '+source.review_issues);
 }

 const derivedTag=String(result.category_lvl3||result.category_lvl1||'其他').split(/\r?\n/).filter(Boolean).join(' / ');
 Object.assign(source,result,{
  tag:derivedTag,
  sentimentLabel:labels[result.sentiment],
  enrichment_provider:'gbu-gpt-gateway',
  enrichment_model:model,
  enrichment_sha256:source.raw_sha256,
  enrichment_prompt_sha256:promptHash,
  enriched_at:new Date().toISOString(),
  enrichment_status:'complete'
 });
}

console.log(`Latest prompts: ${dictionary.size} classification paths; ${pending.length} eligible reviews to process (concurrency=${concurrency}).`);

let cursor=0;
async function worker(){
 while(!fatalAborted){
  const idx=cursor++;
  if(idx>=pending.length)return;
  const source=pending[idx];
  try{
   await enrichOne(source);
   const published={...source};
   for(const transient of ['analysis_cache','last_error','review_issues','review_targets','retry_count'])delete published[transient];
   const k=key(source), ck=contentKey(source);
   if(!publishedKeys.has(k)&&!publishedContents.has(ck)){
    payload.records.push(published);
    publishedKeys.add(k);
    publishedContents.add(ck);
   }
   queue.records=queue.records.filter(r=>r!==source);
   payload.record_count=payload.records.length;
   payload.generated_at=new Date().toISOString();
   completed++;
   await saveAll();
   console.log(`Completed ${completed}/${pending.length}; ${source.id}`);
  }catch(error){
   const isFatal=Boolean(error.fatal||error.detail?.fatal);
   source.last_error=error.message;
   if(isFatal){
    source.enrichment_status='pending';
    fatalAborted=true;
   }else{
    source.retry_count=attemptsOf(source)+1;
    source.enrichment_status=source.retry_count>=maxRetries?'quarantined':'pending';
    // Move failed record to the tail of the queue so it does not block subsequent records.
    const pos=queue.records.indexOf(source);
    if(pos>=0){queue.records.splice(pos,1);queue.records.push(source);}
   }
   failed.push({id:source.id,source:source.source,source_id:source.source_id,retry_count:source.retry_count||0,...(error.detail||{reason:error.message})});
   await saveAll();
   console.warn(`Pending review ${source.id}: ${error.message}`);
   if(isFatal)return;
  }
 }
}

await Promise.all(Array.from({length:Math.min(concurrency,Math.max(1,pending.length))},()=>worker()));

const quarantinedCount=queue.records.filter(r=>r.enrichment_status==='quarantined').length;
await mkdir(path.join(root,'data/enrichment'),{recursive:true});
await writeFile(path.join(root,'data/enrichment/latest.json'),JSON.stringify({
 prompt_sha256:promptHash,
 total:pending.length,
 completed,
 skipped_non_voice:skippedNonVoice,
 remaining:queue.records.length,
 quarantined:quarantinedCount,
 failed
},null,2)+'\n');
console.log(`Completed ${completed} (skipped non-voice Simeji: ${skippedNonVoice}); failed ${failed.length}; quarantined ${quarantinedCount}.`);
if(failed.length)process.exitCode=1;
