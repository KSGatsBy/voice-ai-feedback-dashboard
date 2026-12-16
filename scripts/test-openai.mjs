// Isolated connectivity check: no review data is read or written.
const key=process.env.OPENAI_API_KEY;
if(!key)throw new Error('OPENAI_API_KEY is not configured');
const base=process.env.OPENAI_BASE_URL||'https://api.openai.com/v1';
if(!['https://api.openai.com/v1','https://gw.gburouter.com/v1'].includes(base))throw new Error('Unapproved API destination');
async function call(endpoint,body){
 const r=await fetch(base+'/'+endpoint,{method:body?'POST':'GET',redirect:'error',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(60000)});
 const data=await r.json().catch(()=>({}));
 console.log(JSON.stringify({endpoint,status:r.status,error_type:data.error?.type,error_code:data.error?.code}));
 if(!r.ok)throw new Error(`OpenAI ${endpoint} returned HTTP ${r.status}; see status and error code above`);
 return data;
}
const models=await call('models');
const available=new Set((models.data||[]).map(m=>m.id));
console.log(JSON.stringify({gpt_models:[...available].filter(id=>typeof id==='string'&&/gpt/i.test(id)).sort()}));
const model=process.env.TEST_MODEL;
if(!model){console.log('Model listing passed. Inference was not requested.');process.exit(0);}
if(!available.has(model))throw new Error('Requested test model unavailable');
const result=await call('chat/completions',{model,messages:[{role:'user',content:'Reply only with OK.'}],max_tokens:32});
const output=result.choices?.[0]?.message?.content;
if(typeof output!=='string'||!output.trim())throw new Error('No text returned');
console.log(JSON.stringify({test_model:model,nonempty_output:true,usage:result.usage}));
console.log('Gateway authentication and minimal inference passed. No review records were processed.');
