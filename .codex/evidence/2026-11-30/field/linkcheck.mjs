import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
const ROOT=decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '');
const files=[];
(function walk(d){for(const e of readdirSync(d,{withFileTypes:true})){
  if(['node_modules','.git','worktrees'].includes(e.name))continue;
  const p=join(d,e.name); if(e.isDirectory())walk(p); else if(/\.md$/.test(e.name))files.push(p);}})(ROOT);
// also treat .claude/worktrees as excluded
let bad=0;
for(const f of files){
  const txt=readFileSync(f,'utf8').split('\n');
  txt.forEach((line,i)=>{
    const re=/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g; let m;
    while((m=re.exec(line))){
      let t=m[1]; if(/^(https?:|mailto:|#)/.test(t))continue;
      t=t.split('#')[0]; if(!t)continue; t=decodeURIComponent(t);
      const abs=resolve(dirname(f),t);
      if(!existsSync(abs)){bad++;console.log(`${relative(ROOT,f)}:${i+1}  ->  ${m[1]}`);}
    }
  });
}
console.log('markdown files',files.length,'broken',bad);
