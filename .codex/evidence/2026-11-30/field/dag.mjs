import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
const ROOT=decodeURIComponent(new URL('../../../../js', import.meta.url).pathname);
const files=[join(ROOT,'still-field.js'),...readdirSync(join(ROOT,'still-field')).map(f=>join(ROOT,'still-field',f))];
const all=[...files,...['audio.js','constants.js','storage.js','noise.js','theme.js','ui-chrome.js','hud.js','app.js'].map(f=>join(ROOT,f))];
const g=new Map();
for(const f of all){const src=readFileSync(f,'utf8');const deps=[];
 for(const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+'(\.[^']+)'/gms)) deps.push(resolve(dirname(f),m[1]));
 g.set(f,deps);}
// cycles
const color=new Map();const cyc=[];
function dfs(n,st){color.set(n,1);st.push(n);for(const d of g.get(n)||[]){if(color.get(d)===1)cyc.push([...st.slice(st.indexOf(d)),d].map(x=>relative(ROOT,x)).join(' -> '));else if(!color.get(d))dfs(d,st);}st.pop();color.set(n,2);}
for(const n of g.keys())if(!color.get(n))dfs(n,[]);
console.log('cycles:',cyc.length?cyc:'none');
// rule checks: leaves import nothing from field
const leaves=['math','clock','telemetry','grid','keep-outs','palette','view'];
for(const l of leaves){const f=join(ROOT,'still-field',l+'.js');const field=(g.get(f)||[]).filter(d=>d.includes('/still-field/')).map(d=>relative(ROOT,d));console.log(l,'->',field.join(', ')||'-');}
// who imports stats
for(const [f,ds] of g) if(ds.some(d=>d.endsWith('stats.js'))) console.log('imports stats:',relative(ROOT,f));
// who imports ../audio.js, app.js from still-field
for(const [f,ds] of g) if(f.includes('still-field/')) for(const d of ds) if(!d.includes('still-field')&&!d.endsWith('still-field.js')) console.log(relative(ROOT,f),'-> outside:',relative(ROOT,d));
