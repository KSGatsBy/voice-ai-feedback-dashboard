import {readFile,writeFile} from 'node:fs/promises';
import {key,contentKey} from '../lib/data.mjs';
const published=JSON.parse(await readFile('comments.json','utf8'));
const completed=JSON.parse(await readFile('data/test/latest/completed.json','utf8'));
const seenIds=new Set(published.records.filter(r=>!r.is_test).map(key));
const seenContent=new Set(published.records.filter(r=>!r.is_test).map(contentKey));
const testIds=new Set(published.records.filter(r=>r.is_test).map(key));
const testContent=new Set(published.records.filter(r=>r.is_test).map(contentKey));
let added=0;
for(const record of completed.records||[]){
  const tagged={...record,is_test:true,test_run_id:process.env.TEST_RUN_ID||record.test_run_id||'test'};
  if(testIds.has(key(tagged))||testContent.has(contentKey(tagged)))continue;
  published.records.push(tagged);testIds.add(key(tagged));testContent.add(contentKey(tagged));added++;
}
published.record_count=published.records.length;published.generated_at=new Date().toISOString();
await writeFile('comments.json',JSON.stringify(published,null,2)+'\n');
console.log(`Published ${added} test records; total ${published.records.length}.`);
