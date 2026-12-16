// User-provided review excerpts, isolated from production data.
import {mkdtemp,cp,writeFile,readFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const root=process.cwd();
const dir=await mkdtemp(path.join(tmpdir(),'voc-gpt-'));
await cp(path.join(root,'prompts'),path.join(dir,'prompts'),{recursive:true});
await writeFile(path.join(dir,'index.html'),'const allData = [];');
await mkdir(path.join(dir,'data'),{recursive:true});
const examples=[
 ['Aqua Voice','I use Aqua Voice because Apple STT is so frustrating.'],
 ['Simeji','AI翻訳モードをWi-Fi未接続でも使用できるようにして欲しいです。'],
 ['Typeless','我配了 硬件键盘，但我还必须要打开软键盘，我才可以用 Typeless'],
 ['Voiskey','I don’t have to type anymore'],
 ['Wispr Flow',"I've got a heavy Scottish accent, and this is the best dictation I've ever come across."]
];
const records=examples.map(([product,content_original],i)=>({id:`sample-${i+1}`,source:'user_example',source_id:String(i+1),product,content_original,raw_sha256:`sample-${i+1}`}));
await writeFile(path.join(dir,'comments.json'),JSON.stringify({records:[]}));
await writeFile(path.join(dir,'data/analysis-queue.json'),JSON.stringify({records}));
const result=spawnSync(process.execPath,[path.join(root,'enricher/enrich.mjs')],{cwd:dir,env:process.env,stdio:'inherit'});
await mkdir(path.join(root,'sample-results'),{recursive:true});
await cp(path.join(dir,'comments.json'),path.join(root,'sample-results/results.json'));
await cp(path.join(dir,'data/enrichment'),path.join(root,'sample-results/diagnostics'),{recursive:true});
process.exitCode=result.status??1;
