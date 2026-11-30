const h=s=>{s=s.replace('#','');return [0,2,4].map(i=>parseInt(s.substr(i,2),16))};
const lum=([r,g,b])=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b)};
const cr=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return ((x+0.05)/(y+0.05))};
const over=(fg,a,bg)=>fg.map((v,i)=>v*a+bg[i]*(1-a));
const T={
 dark:{bg:h('#0C0C11'),surface:over([20,20,28],.46,h('#0C0C11')),hud:over([16,16,23],.88,h('#0C0C11')),primary:h('#D4D4DC'),secondary:h('#9A9AA8'),muted:h('#6E6E7C'),pb:h('#A78BFA'),purple:h('#7C3AED'),titan:h('#3A3A48'),ink:h('#8E8EA0')},
 bone:{bg:h('#E0D6C8'),surface:over([236,228,216],.64,h('#E0D6C8')),hud:over([236,228,216],.94,h('#E0D6C8')),primary:h('#2A2A30'),secondary:h('#4E4E58'),muted:h('#787880'),pb:h('#8B5CF6'),purple:h('#7C3AED'),titan:h('#B5AA9A'),ink:h('#6A6A76')}
};
for (const [n,t] of Object.entries(T)) {
  const out=[];
  out.push(['muted on surface (labels, status, tagline)',cr(t.muted,t.surface)]);
  out.push(['muted on bg (tagline/footer)',cr(t.muted,t.bg)]);
  out.push(['muted on HUD',cr(t.muted,t.hud)]);
  out.push(['secondary on surface',cr(t.secondary,t.surface)]);
  out.push(['purple-bright on HUD (group captions, 7.7px)',cr(t.pb,t.hud)]);
  out.push(['purple-bright on surface',cr(t.pb,t.surface)]);
  out.push(['white on --purple (active btn)',cr([255,255,255],t.purple)]);
  out.push(['pressed chip: purple-bright on 18% purple tint',cr(t.pb,over(h('#7C3AED'),.18,t.surface))]);
  out.push(['slider track vs surface (non-text 3:1)',cr(t.titan,t.surface)]);
  out.push(['purple switch on vs surface',cr(t.purple,t.surface)]);
  out.push(['focus ring purple-glow(.55 / bone .30) vs bg',cr(over(h('#7C3AED'),n==='dark'?.55:.30,t.bg),t.bg)]);
  console.log('== '+n); out.forEach(([k,v])=>console.log(v.toFixed(2).padStart(6),k));
}
