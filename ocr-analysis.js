import {detectCorners,imageSample,straighten} from './cover-geometry.js?v=17.1';

// Work on a copy. The cover editor always gets the unmodified file.
export async function sourceImage(url,fromEditor) {
  const image=new Image();
  image.src=url;
  await image.decode();
  if (!fromEditor) {
    try {
      const corners=detectCorners(imageSample(image));
      if (corners) return straighten(image,corners,1600);
    } catch { /* Continue with the whole image if rectification fails. */ }
  }
  return image;
}

// Coordinates stay relative to the source even for enlarged, partial reads.
export function prepare(image,box=[0,0,1,1],adaptive=false) {
  const [x,y,w,h]=box;
  const W=image.naturalWidth || image.width,H=image.naturalHeight || image.height;
  const scale=Math.min(2,(adaptive?1300:1600)/Math.max(W*w,H*h));
  const canvas=document.createElement('canvas');
  const width=canvas.width=Math.max(1,Math.round(W*w*scale));
  const height=canvas.height=Math.max(1,Math.round(H*h*scale));
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.fillStyle='#fff';
  ctx.fillRect(0,0,width,height);
  ctx.drawImage(image,x*W,y*H,w*W,h*H,0,0,width,height);
  const pixels=ctx.getImageData(0,0,width,height),data=pixels.data;
  let sum=0;
  for(let i=0;i<data.length;i+=4) {
    data[i]=.299*data[i]+.587*data[i+1]+.114*data[i+2];
    sum+=data[i];
  }
  const dark=sum/(width*height)<115;
  // A blurred background lets us boost local contrast on illustrated covers.
  let bg;
  if (adaptive) {
    ctx.putImageData(pixels,0,0);
    ctx.filter='blur(18px)';
    ctx.drawImage(canvas,0,0);
    bg=ctx.getImageData(0,0,width,height).data;
  }
  for(let i=0;i<data.length;i+=4) {
    const gray=data[i];
    const value=adaptive ? (gray-bg[i])*2.4+(gray-128)*.55 : (gray-128)*1.3;
    data[i]=data[i+1]=data[i+2]=128+(dark?-value:value);
  }
  ctx.putImageData(pixels,0,0);
  return canvas;
}

export function linesFrom(tsv,canvas,[x,y,w,h]) {
  const rows=new Map();
  for (const row of tsv.split('\n')) {
    const c=row.split('\t');
    if (c[0]!=='5' || +c[10]<32 || !c[11]?.trim()) continue;
    const key=c.slice(1,5).join('.');
    const line=rows.get(key) || {text:'',height:0,y:1,x:1,right:0,sum:0,count:0};
    line.text+=(line.text?' ':'')+c[11].trim();
    line.height=Math.max(line.height,h*c[9]/canvas.height);
    line.y=Math.min(line.y,y+h*c[7]/canvas.height);
    line.x=Math.min(line.x,x+w*c[6]/canvas.width);
    line.right=Math.max(line.right,x+w*(+c[6]+ +c[8])/canvas.width);
    line.sum+=Number(c[10]);
    line.conf=line.sum/++line.count;
    rows.set(key,line);
  }
  return [...rows.values()].filter(l=>/\p{L}.*\p{L}/u.test(l.text) && l.height>=.008);
}

const credits=/^(?:seria\b|cykl\b|biblioteka\b|tom\b|kolekcja\b|redakcja\b|pod red|abp\b|isbn|www\.|wyd\.|wydaw|wstęp|przekład|tłumacz|ilustrac|przedmow|opracow|oficyna|edycja|patronat|pwn$|znak$|bellona$)/iu;
const name=/^\p{Lu}[\p{L}.'’–-]*(?:\s+(?:(?:de|van|von|da)\s+)?\p{Lu}[\p{L}.'’–-]*){0,3}$/u;
export function analyse(reads) {
  const lines=[];
  for(const l of [...reads].sort((a,b)=>b.conf-a.conf)) {
    if(lines.some(m=>Math.abs(l.y-m.y)<.55*Math.max(l.height,m.height) &&
      Math.min(l.right,m.right)>Math.max(l.x,m.x))) continue;
    lines.push(l);
  }
  lines.sort((a,b)=>a.y-b.y);
  const usable=lines.filter(l=>!credits.test(l.text) && l.height<.35 && l.conf>=42);
  const weight=l=>l.height*(.4+l.conf/100);
  const main=usable.reduce((a,b)=>!a||weight(b)>weight(a)?b:a,null);
  if (!main) return {lines,title:'',author:'',strong:false};
  const titles=usable.filter(l=>l.height>=main.height*.70 && Math.abs(l.y-main.y)<main.height*3.5 &&
    l.right>main.x && l.x<main.right);
  const authors=[];
  for (const l of usable) {
    if (titles.includes(l) || l.height<main.height*.24 || l.conf<55) continue;
    const names=l.text.split(/\s*(?:[,;&•]|\s+i\s+)\s*/u);
    if (!names.every(s=>name.test(s) && s.length>=3)) continue;
    if (names.length===1 && !l.text.includes(' ') && (l.conf<68 || l.y>.9)) continue;
    authors.push({l,names});
  }
  const best=authors.sort((a,b)=>weight(b.l)-weight(a.l))[0];
  const people=authors.filter(a=>a.l.height>=best.l.height*.75 &&
    Math.abs(a.l.y-best.l.y)<best.l.height*5).sort((a,b)=>a.l.y-b.l.y).slice(0,4);
  const names=[...new Set(people.flatMap(a=>a.names))];
  return {lines:lines.slice(0,20),title:titles.map(l=>l.text).join(' ').slice(0,160),
    author:names.join('; ').slice(0,160),main,
    strong:!!names.length && [...titles,...people.map(a=>a.l)].every(l=>l.conf>=76)};
}

export function retryRegions({main}) {
  if (main && main.right<.6) return [[0,0,Math.min(.7,main.right+.09),1],[0,.49,1,.51]];
  if (main && main.x>.4) return [[Math.max(0,main.x-.09),0,1-Math.max(0,main.x-.09),1],[0,0,1,.52]];
  return [[0,0,1,.59],[0,.41,1,.59]];
}
