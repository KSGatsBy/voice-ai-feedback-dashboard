export function taxonomyFrom(text) {
 const map = new Map(); let l1;
 for (const line of text.split('\n')) {
  const heading = line.match(/^\*\*一级：(.+)\*\*$/);
  if (heading) { l1 = heading[1]; continue; }
  if (!l1 || !line.startsWith('| ')) continue;
  const cells = line.split('|').slice(1,-1).map(v=>v.trim());
  if(cells.length!==3 || cells[0]==='二级标签') continue;
  if(map.has(cells[1])) throw new Error('Duplicate third-level name: '+cells[1]);
  map.set(cells[1],[l1,cells[0],cells[1]]);
 }
 if(map.size<20) throw new Error('Incomplete classification dictionary');
 return map;
}
export function validateCategories(value, dictionary) {
 const fields=['category_lvl1','category_lvl2','category_lvl3'];
 if(!value || fields.some(k=>typeof value[k]!=='string')) throw new Error('Missing category string fields');
 const parts=fields.map(k=>value[k].trim());
 if(parts[0]==='其他' && !parts[1] && !parts[2]) return Object.fromEntries(fields.map((k,i)=>[k,parts[i]]));
 const thirds=parts[2].split(/\r?\n/).map(s=>s.trim());
 if(!thirds.length || thirds.length>2 || new Set(thirds).size!==thirds.length) throw new Error('Expected one or two distinct third-level labels');
 const paths=thirds.map(t=>{if(!dictionary.has(t)) throw new Error('Unknown third-level label: '+t);return dictionary.get(t);});
 const expected=fields.map((_,i)=>[...new Set(paths.map(p=>p[i]))].join('\n'));
 if(expected.some((v,i)=>v!==parts[i])) {
  const error=new Error('Parent labels do not match ordered, deduplicated paths');
  error.validation={mismatches:fields.flatMap((field,i)=>expected[i]===parts[i]?[]:[{field,received:parts[i],expected:expected[i]}]),legal_paths_for_returned_thirds:paths};
  throw error;
 }
 return Object.fromEntries(fields.map((k,i)=>[k,expected[i]]));
}
