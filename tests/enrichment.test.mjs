import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {taxonomyFrom,validateCategories} from '../enricher/rules.mjs';
import {askWithFeedback} from '../enricher/retry.mjs';
const dictionary=taxonomyFrom(await readFile(new URL('../prompts/taxonomy.md',import.meta.url),'utf8'));
const make=thirds=>{const p=thirds.map(t=>dictionary.get(t));return Object.fromEntries(['category_lvl1','category_lvl2','category_lvl3'].map((k,i)=>[k,[...new Set(p.map(v=>v[i]))].join('\n')]));};
test('every current dictionary path validates',()=>{for(const t of dictionary.keys())assert.deepEqual(validateCategories(make([t]),dictionary),make([t]));});
test('two themes preserve deduplicated shared parents',()=>{const v=make(['语法修正','口述冗余清理']);assert.equal(v.category_lvl1.split('\n').length,1);assert.deepEqual(validateCategories(v,dictionary),v);});
test('cross-parent themes and other',()=>{validateCategories(make(['语法修正','应用跳转']),dictionary);validateCategories({category_lvl1:'其他',category_lvl2:'',category_lvl3:''},dictionary);});
test('reject wrong parents, duplicate themes, over two themes and old labels',()=>{
 const v=make(['语法修正']);assert.throws(()=>validateCategories({...v,category_lvl1:'其他'},dictionary));
 assert.throws(()=>validateCategories({...v,category_lvl3:'语法修正\n语法修正'},dictionary));
 assert.throws(()=>validateCategories(make(['语法修正','应用跳转','口述冗余清理']),dictionary));
 assert.throws(()=>validateCategories({...v,category_lvl3:'2.1.1 语气词与废话消除'},dictionary));
});
test('retry sends exact mismatch and paths back to AI; accepts only corrected AI output',async()=>{
 const correct=make(['语法修正','应用跳转']);
 const wrong={...correct,category_lvl1:'其他'};
 const failures=[];let calls=0;
 const result=await askWithFeedback({stage:'taxonomy',input:{summary:'test'},prompt:'test',
  request:async messages=>{
   calls++;
   if(calls===1)return wrong;
   assert.deepEqual(JSON.parse(messages[2].content),wrong);
   assert.ok(messages[3].content.includes('legal_paths_for_returned_thirds'));
   assert.ok(messages[3].content.includes('category_lvl1'));
   return correct;
  },check:v=>validateCategories(v,dictionary),onFailure:async v=>failures.push(v)});
 assert.deepEqual(result,correct);assert.equal(calls,2);assert.equal(failures.length,1);
 assert.deepEqual(failures[0].returned,wrong);
 assert.equal(failures[0].validation.mismatches[0].expected,correct.category_lvl1);
});
test('three invalid AI responses fail without automatic parent correction or Other fallback',async()=>{
 const wrong={...make(['语法修正']),category_lvl2:'wrong'};
 const failures=[];
 await assert.rejects(askWithFeedback({stage:'taxonomy',input:{},prompt:'test',
  request:async()=>wrong,check:v=>validateCategories(v,dictionary),onFailure:async v=>failures.push(v)}),
  error=>error.detail.attempt===3&&error.detail.returned.category_lvl2==='wrong');
 assert.equal(failures.length,3);
});
