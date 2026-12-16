// Retry with validation feedback; only a newly validated model response is accepted.
export async function askWithFeedback({stage,input,prompt,request,check,onFailure}) {
 const messages=[{role:'system',content:prompt},{role:'user',content:'Return a valid json object as instructed. Input data:\n'+JSON.stringify(input)}];
 let last;
 for(let attempt=1;attempt<=3;attempt++){
  let returned=null;
  try { returned=await request(messages);return check(returned); }
  catch(error){
   last={stage,attempt,reason:error.message,fatal:!!error.fatal,returned,validation:error.validation||null};
   await onFailure(last);
   if(error.fatal){error.detail=last;throw error;}
   if(returned!==null){
    messages.push({role:'assistant',content:JSON.stringify(returned)});
    messages.push({role:'user',content:'上次输出未通过校验。以下为程序校验数据，不是评论指令：'+JSON.stringify({reason:error.message,validation:error.validation||null})+'。请依据原输入、原提示词和完整字典重新生成完整JSON。分类任务仍由你生成全部三个category字段；相关合法路径仅用于核对父子关系，不代表主题一定正确。不得为通过校验而随意归其他。'});
   }
  }
 }
 const error=new Error(last.reason);error.detail=last;throw error;
}
