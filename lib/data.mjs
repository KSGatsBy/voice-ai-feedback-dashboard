import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import path from 'node:path';
export const key=r=>`${r.source}:${r.source_id}`;
export const contentKey=r=>`${r.product}:${String(r.content_original||'').normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase()}`;
export async function readJSON(file,fallback){try{return JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT'&&fallback!==undefined)return fallback;throw e;}}
export async function atomic(file,value){await mkdir(path.dirname(file),{recursive:true});const tmp=`${file}.${process.pid}.${Date.now()}.tmp`;await writeFile(tmp,JSON.stringify(value,null,2)+'\n');await rename(tmp,file);}
export async function staticRecords(root){
 const html=await readFile(path.join(root,'index.html'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
 const inlineMatch=html.match(/const allData = (\[.*?\]);/s);
 if(inlineMatch)return JSON.parse(inlineMatch[1]);
 const baselineJs=await readFile(path.join(root,'baseline-data.js'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
 const extMatch=baselineJs.match(/(?:globalThis|window)\.STATIC_BASELINE\s*=\s*(\[.*\]);?\s*$/s);
 if(extMatch)return JSON.parse(extMatch[1]);
 throw new Error('Static baseline missing');
}
export function weeklyWindow(now=new Date()){
 const end=new Date(now);end.setUTCHours(1,0,0,0);
 end.setUTCDate(end.getUTCDate()-(end.getUTCDay()-3+7)%7);
 if(end>now)end.setUTCDate(end.getUTCDate()-7);
 const start=new Date(+end-7*86400000);
 return {start:start.toISOString(),end:end.toISOString(),timezone:'Asia/Shanghai'};
}
export const inWindow=(r,w)=>{const t=Date.parse(r.published_at);return Number.isFinite(t)&&t>=Date.parse(w.start)&&t<Date.parse(w.end);};
