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
    el('otherAuthor').value=el('author').value.split('\n').join('; ').slice(0,160);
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
    if (progress) releaseWorker();
    progress=null;
    const current=++job;
    target=el('otherTitle');
    resetOtherResults();
    el('ocrLines').replaceChildren();
    el('ocrSwap').hidden=el('ocrKeepRow').hidden=el('ocrImage').hidden=true;
    if (url) URL.revokeObjectURL(url);
    photo=null;
    el('otherTitle').value=el('titleInput').value.slice(0,160);
    el('otherAuthor').value=el('author').value.split('\n').join('; ').slice(0,160);
    el('ocrStatus').textContent='Przygotowuję zdjęcie…';
    let timer,partial;
    try {
      const file=await input;
      if (job!==current) return;
      const {sourceImage,prepare,linesFrom,analyse,retryRegions}=await import('./ocr-analysis.js?v=18');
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
      const imageUrl=url;
      const recognition=Promise.all([workerPromise,sourceImage(imageUrl,fromEditor)]).then(async ([worker,image])=>{
        const lines=[];
        let pass=0,result;
        async function run(box) {
          if (current!==job) return;
          const canvas=prepare(image,box,pass++>0);
          const label=pass===1?'Odczytuję tekst':'Sprawdzam fragment okładki';
          progress=n=>{if(job===current) el('ocrStatus').textContent=label+'… '+n+'%';};
          progress(0);
          const {data}=await worker.recognize(canvas,{tessedit_pageseg_mode:'11'},{tsv:true});
          lines.push(...linesFrom(data.tsv,canvas,box));
          partial=result=analyse(lines);
        }
        await run([0,0,1,1]);
        if (!result || current!==job) return;
        for (const box of retryRegions(result)) {
          if (current!==job || result.strong) break;
          try { await run(box); } catch { break; }
        }
        return result;
      });
      const result=await Promise.race([recognition,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error()),45000);})]);
      if (current===job) suggest(result);
    } catch {
      if (current!==job) return;
      releaseWorker();
      if (partial?.lines.length) { suggest(partial); return; }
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
    titleInput:el('otherTitle').value.trim(),author:el('otherAuthor').value.split(';').map(s=>s.trim()).filter(Boolean).join('\n')
  });
  return {open,reset,selected};
})();
