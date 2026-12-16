import {mkdtemp,cp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const root=process.cwd(), dir=await mkdtemp(path.join(tmpdir(),'voc-pipeline-'));
const out=path.join(root,'pipeline-results');await mkdir(out,{recursive:true});
const report={};
const run=(script,allowPending=false)=>{const p=spawnSync(process.execPath,[path.join(root,script)],{cwd:dir,env:process.env,stdio:'inherit',timeout:600000});if(p.status!==0&&!(allowPending&&p.status===1))throw new Error(`${script} failed (${p.status}): ${p.error?.message||''}`);};
try {
 for(const f of ['config','prompts','comments.json','index.html','baseline-data.js','dynamic-data.js'])await cp(path.join(root,f),path.join(dir,f),{recursive:true});
 const old=JSON.parse(await readFile(path.join(dir,'comments.json'),'utf8'));
 run('collector/collect.mjs');run('validator/validate.mjs');
 const verified=JSON.parse(await readFile(path.join(dir,'data/validation.json'),'utf8'));
 report.collected=JSON.parse(await readFile(path.join(dir,'data/collected.json'),'utf8')).records.length;
 report.validated_new=verified.new_record_count;
 const candidates=JSON.parse(await readFile(path.join(dir,'data/analysis-queue.json'),'utf8')).records;
 const chosen=[],counts={};
 for(const r of candidates)if((counts[r.product]||0)<2&&chosen.length<10){chosen.push(r);counts[r.product]=(counts[r.product]||0)+1;}
 for(const r of candidates)if(chosen.length<10&&!chosen.includes(r))chosen.push(r);
 assert.ok(chosen.length>0,'No new review available for test');
 report.selected=chosen.length;report.products=chosen.map(r=>r.product);
 await writeFile(path.join(dir,'data/analysis-queue.json'),JSON.stringify({records:chosen}));
 run('enricher/enrich.mjs',true);
 const enriched=JSON.parse(await readFile(path.join(dir,'comments.json'),'utf8'));
 assert.deepEqual(enriched.records.slice(0,old.records.length),old.records);
 assert.ok(enriched.records.slice(old.records.length).every(r=>r.enrichment_status==='complete'));
 const remaining=JSON.parse(await readFile(path.join(dir,'data/analysis-queue.json'),'utf8')).records;
 report.ai_completed=enriched.records.length-old.records.length;report.pending_review=remaining.length;
 assert.equal(report.ai_completed+remaining.length,chosen.length,'No test record may be lost');
 assert.ok(remaining.every(r=>r.last_error),'Pending records need failure evidence');
 report.old_records_unchanged=true;
 const collected=JSON.parse(await readFile(path.join(dir,'data/collected.json'),'utf8'));
 await writeFile(path.join(dir,'data/collected.json'),JSON.stringify({...collected,records:chosen}));
 run('validator/validate.mjs');
 const again=JSON.parse(await readFile(path.join(dir,'comments.json'),'utf8'));
 assert.deepEqual(again.records,enriched.records);assert.equal(JSON.parse(await readFile(path.join(dir,'data/validation.json'),'utf8')).new_record_count,0);
 report.duplicate_replay_appended=0;report.saved_and_read_back=true;
 await writeFile(path.join(out,'reviews.json'),JSON.stringify(enriched.records.slice(old.records.length),null,2));
 report.result='sample_pipeline_passed';
} catch(e){report.result='failed';report.error=e.message;process.exitCode=1;}
finally {
 for(const [from,to] of [['data/enrichment','diagnostics'],['comments.json','test-comments.json'],['data/weekly','weekly'],['data/analysis-queue.json','queue.json']]){
  try{await cp(path.join(dir,from),path.join(out,to),{recursive:true});}catch{}
 }
 await mkdir(path.join(out,'preview'),{recursive:true});
 for(const f of ['index.html','baseline-data.js','dynamic-data.js','comments.json'])await cp(path.join(dir,f),path.join(out,'preview',f));
 report.production_data_written=false;
 await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
