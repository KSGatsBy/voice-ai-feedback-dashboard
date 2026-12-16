import {mkdtemp,cp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const root=process.cwd(), dir=await mkdtemp(path.join(tmpdir(),'voc-test-window-'));
const out=path.join(root,'data/test/latest'); await mkdir(out,{recursive:true});
const run=(script,allowPending=false)=>{const p=spawnSync(process.execPath,[path.join(root,script)],{cwd:dir,env:{...process.env,TEST_MODE:'true'},stdio:'inherit',timeout:600000});if(p.status!==0&&!allowPending)throw new Error(`${script} failed (${p.status})`);};
for(const f of ['config','prompts','collector','validator','enricher','lib','package.json','package-lock.json'])await cp(path.join(root,f),path.join(dir,f),{recursive:true});
await writeFile(path.join(dir,'index.html'),'const allData = [];');
await writeFile(path.join(dir,'comments.json'),JSON.stringify({records:[]}));
await mkdir(path.join(dir,'data'),{recursive:true}); await writeFile(path.join(dir,'data/analysis-queue.json'),JSON.stringify({records:[]}));
run('collector/collect.mjs');
const collected=JSON.parse(await readFile(path.join(dir,'data/test/collected.json')));
const pendingReview=JSON.parse(await readFile(path.join(dir,'data/test/pending-review.json')));
// Every record fetched in the test window enters validation and the LLM pipeline.
// This includes Hacker News public API candidates, which are kept for review.
const selected=[...(collected.records||[]), ...(pendingReview.records||[])];
await writeFile(path.join(dir,'data/collected.json'),JSON.stringify({...collected,records:selected}));
run('validator/validate.mjs'); run('enricher/enrich.mjs',true);
const analysed=JSON.parse(await readFile(path.join(dir,'comments.json')));
const queue=JSON.parse(await readFile(path.join(dir,'data/analysis-queue.json')));
await writeFile(path.join(out,'collected.json'),JSON.stringify(collected,null,2));
await writeFile(path.join(out,'selected.json'),JSON.stringify({records:selected},null,2));
await writeFile(path.join(out,'completed.json'),JSON.stringify(analysed,null,2));
await writeFile(path.join(out,'pending.json'),JSON.stringify(queue,null,2));
const report={test:true,test_window:{start:process.env.TEST_START,end:process.env.TEST_END},collected:collected.records.length,selected:selected.length,completed:analysed.records.length,pending:queue.records.length};
await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
