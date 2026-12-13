'use strict';
// OCR runs on the device. Only the editable search fields go to BN, on submit.
const coverReader=(()=>{
  let workerPromise, job=0, photo, url, target, progress, idleTimer;
  function reset() {
    job++;
    if (progress) releaseWorker();
    progress=null;
    photo=null;
    if (url) URL.revokeObjectURL(url);
    url=null;
    el('ocrImage').removeAttribute('src');
    el('ocrImage').hidden=el('ocrPanel').hidden=el('ocrKeepRow').hidden=true;
    el('ocrLines').replaceChildren();
    el('ocrStatus').textContent='';
    el('applyText').hidden=el('ocrSwap').hidden=true;
    el('manualScan').hidden=el('isbnTools').hidden=false;
    el('otherSearch').querySelector('button').textContent='Szukaj innych wydań w BN';
  }
  function selected() {
    return photo && el('ocrKeep').checked ? photo : null;
  }
  function open() {
    stopCamera();
    clearLookup();
    repeatCamera=false;
    el('isbnTools').hidden=el('manualScan').hidden=true;
    el('scanHeading').textContent='Rozpoznaj okładkę';
    el('ocrPanel').hidden=el('applyText').hidden=el('otherEdition').hidden=false;
    if (!el('scanCode').value && !el('isbnRow').hidden) el('scanCode').value=el('isbn').value;
    el('otherEdition').open=true;
    el('otherSearch').querySelector('button').textContent='Szukaj w BN';
    target=el('otherTitle');
    target.value=el('titleInput').value.slice(0,160);
    el('otherAuthor').value=el('author').value.split('\n')[0].slice(0,160);
    scanDialog.scrollTop=0;
    el('ocrCamera').focus();
    const current=covers.currentPhoto();
    if (current) read(current,true);
  }
  function releaseWorker() {
    const current=workerPromise;
    workerPromise=null;
    current?.then(worker=>worker.terminate()).catch(()=>{});
  }
  async function engine() {
    const {default:Tesseract}=await import('./vendor/ocr/tesseract.esm.min.js');
    const root=new URL('vendor/ocr/',document.baseURI).href;
    return Tesseract.createWorker('pol',1,{
      workerPath:root+'worker.min.js',workerBlobURL:false,
      corePath:root+'tesseract-core-lstm.wasm.js',langPath:root,
      logger:event=>{
        if (event.status==='recognizing text') progress?.(Math.round(event.progress*100));
      },errorHandler:()=>{}
    });
  }
  async function prepare(file) {
    const bitmap=await createImageBitmap(file);
    try {
      const canvas=document.createElement('canvas');
      const scale=Math.min(2,1600/Math.max(bitmap.width,bitmap.height));
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      ctx.fillStyle='#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
      const data=pixels.data;
      let sum=0;
      for(let i=0;i<data.length;i+=4) {
        data[i]=.299*data[i]+.587*data[i+1]+.114*data[i+2];
        sum+=data[i];
      }
      const dark=sum/(data.length/4)<115;
      for(let i=0;i<data.length;i+=4) {
        const value=dark ? 255-data[i] : data[i];
        data[i]=data[i+1]=data[i+2]=(value-128)*1.3+128;
      }
      ctx.putImageData(pixels,0,0);
      return canvas;
    } finally { bitmap.close(); }
  }
  // Estimate the title by type size, keeping adjacent lines of a similar size.
  // Skip common publisher and preface credits when suggesting names.
  function parseLines(tsv) {
    const rows=new Map();
    for (const row of tsv.split('\n')) {
      const c=row.split('\t');
      if (c[0]!=='5' || Number(c[10])<32 || !c[11]?.trim()) continue;
      const key=c.slice(1,5).join('.');
      const line=rows.get(key) || {text:'',height:0,y:Number(c[7])};
      line.text+=(line.text?' ':'')+c[11].trim();
      line.height=Math.max(line.height,Number(c[9]));
      rows.set(key,line);
    }
    const lines=[...rows.values()].filter(l=>/\p{L}.*\p{L}/u.test(l.text) && l.height>=10)
      .sort((a,b)=>a.y-b.y).slice(0,14);
    const usable=lines.filter(l=>!/(wydawnictw|wstęp|przekład|tłumacz|ilustrac|przedmow|www\.|^abp\b)/iu.test(l.text));
    const largest=usable.reduce((best,l)=>!best || l.height>best.height ? l : best,null);
    if (!largest) return {lines,title:'',author:''};
    const titles=usable.filter(l=>l.height>=largest.height*.72 && Math.abs(l.y-largest.y)<largest.height*4);
    const person=usable.find(l=>!titles.includes(l) && /^[\p{Lu}][\p{L}.'’-]+(?:\s+[\p{Lu}][\p{L}.'’-]+){1,3}$/u.test(l.text));
    return {lines,title:titles.map(l=>l.text).join(' ').slice(0,160),author:person?.text || ''};
  }
  function suggest(result) {
    for (const {text} of result.lines) {
      const button=action(text,()=>{
        target.value=text.slice(0,160);
        target.focus();
        resetOtherResults();
      });
      el('ocrLines').append(button);
    }
    el('ocrSwap').hidden=!result.lines.length;
    if (el('otherTitle').value || el('otherAuthor').value) resetOtherResults();
    if (!el('otherTitle').value) el('otherTitle').value=result.title;
    if (!el('otherAuthor').value) el('otherAuthor').value=result.author;
    el('ocrStatus').textContent=result.lines.length ?
      'Sprawdź tytuł i autora. Aby zastąpić tekst, wybierz pole, a potem odczytany wiersz.' :
      'Nie odczytano tekstu. Spróbuj innego zdjęcia lub wpisz tytuł ręcznie.';
  }
  async function read(input,fromEditor=false) {
    const current=++job;
    target=el('otherTitle');
    resetOtherResults();
    el('ocrLines').replaceChildren();
    el('ocrSwap').hidden=el('ocrKeepRow').hidden=el('ocrImage').hidden=true;
    if (url) URL.revokeObjectURL(url);
    photo=null;
    el('otherTitle').value=el('titleInput').value.slice(0,160);
    el('otherAuthor').value=el('author').value.split('\n')[0].slice(0,160);
    el('ocrStatus').textContent='Przygotowuję zdjęcie…';
    let timer;
    try {
      const file=await input;
      if (job!==current) return;
      const canvas=await prepare(file);
      if (job!==current) return;
      el('ocrImage').src=url=URL.createObjectURL(file);
      el('ocrImage').hidden=false;
      if (!fromEditor) {
        photo=file;
        el('ocrKeepRow').hidden=false;
        el('ocrKeep').checked=!covers.hasCover();
      }
      clearTimeout(idleTimer);
      el('ocrStatus').textContent='Uruchamiam odczyt tekstu. Pierwsze uruchomienie może chwilę potrwać.';
      progress=n=>{if(job===current) el('ocrStatus').textContent='Odczytuję tekst… '+n+'%';};
      workerPromise ||= engine();
      const recognition=workerPromise.then(worker=>{
        if (current===job) return worker.recognize(canvas,{tessedit_pageseg_mode:'11'},{tsv:true});
      });
      const result=await Promise.race([recognition,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error()),45000);})]);
      if (current===job) suggest(parseLines(result.data.tsv));
    } catch {
      if (current!==job) return;
      releaseWorker();
      el('ocrStatus').textContent='Nie udało się odczytać zdjęcia. Spróbuj ponownie lub wpisz dane ręcznie.';
    } finally {
      clearTimeout(timer);
      if (current===job) {
        progress=null;
        idleTimer=setTimeout(releaseWorker,90000);
      }
    }
  }
  el('readCover').onclick=()=>startScan(seriesActive,true);
  el('scanCover').onclick=open;
  for (const [button,id] of [['ocrCamera','ocrCapture'],['ocrFile','ocrUpload']]) {
    el(button).onclick=()=>el(id).click();
    el(id).onchange=()=>{
      const file=el(id).files[0];
      el(id).value='';
      if (file) read(file);
    };
  }
  for (const id of ['otherTitle','otherAuthor']) el(id).addEventListener('focus',()=>target=el(id));
  el('ocrSwap').onclick=()=>{
    const a=el('otherTitle'),b=el('otherAuthor');
    [a.value,b.value]=[b.value,a.value];
    resetOtherResults();
  };
  el('applyText').onclick=()=>useEdition(isbn13(el('scanCode').value),{
    titleInput:el('otherTitle').value.trim(),author:el('otherAuthor').value.trim()
  });
  return {open,reset,selected};
})();
