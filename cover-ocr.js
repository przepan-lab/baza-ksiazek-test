'use strict';
// The mode is remembered on this device. The separate AI credential stays in memory.
const coverReader=(()=>{
  let workerPromise, job=0, photo, url, target, progress, idleTimer;
  let item=false,edition,readingSource='',uncertain=false;
  let original,extra={},results=new Map();
  function clearResults() {
    coverAI.cancel();
    el('itemResult').hidden=true;
    el('itemResult').replaceChildren();
    original=null;
    extra={};
    results.clear();
    el('reread').hidden=el('comparison').hidden=true;
    el('comparison').replaceChildren();
    el('aiDetails').textContent='';
  }
  function itemMode(active) {
    item=active;
    coverAI.setItem(item);
    el('readMode').parentElement.hidden=el('autoBN').parentElement.hidden=item;
    el('itemHint').hidden=!item;
    el('itemCurrent').hidden=!item || !covers.hasPhoto();
    el('keepLabel').textContent=item?'Dodaj zdjęcie do przedmiotu':'Użyj zdjęcia jako okładki';
    el('applyText').textContent=item?'Uzupełnij puste pola':'Użyj wpisanych danych';
    el('reread').textContent=item?'Ponów rozpoznawanie':'Odczytaj ponownie w wybranym trybie';
  }
  function reset() {
    edition=null;
    readingSource='';
    uncertain=false;
    el('ocrStatus').classList.remove('uncertain');
    el('fallbackOCR').hidden=el('isbnOnly').hidden=true;
    if (item) itemMode(false);
    clearResults();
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
  function open(captured,match) {
    edition=match;
    stopCamera();
    clearLookup();
    if (!seriesActive) repeatCover=true;
    el('isbnTools').hidden=el('manualScan').hidden=true;
    el('scanHeading').textContent='Rozpoznaj okładkę';
    el('ocrPanel').hidden=el('applyText').hidden=el('otherEdition').hidden=false;
    coverAI.showLogin();
    if (!el('scanCode').value && !el('isbnRow').hidden) el('scanCode').value=el('isbn').value;
    el('otherEdition').open=true;
    el('otherSearch').querySelector('button').textContent='Szukaj w BN';
    target=el('otherTitle');
    target.value=el('titleInput').value.slice(0,160);
    el('otherAuthor').value=enteredAuthors().join('; ');
    scanDialog.scrollTop=0;
    el('ocrCamera').focus();
    if (el('mediaType').value==='Inne') {
      itemMode(true);
      el('scanHeading').textContent='Rozpoznaj przedmiot';
      el('otherEdition').hidden=el('applyText').hidden=true;
      return;
    }
    if (captured instanceof Blob) {read(captured);return;}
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
  function suggest(result,notice='') {
    results.set(result.ai?'Gemini':'OCR',result);
    const panel=el('comparison');
    panel.replaceChildren();
    panel.hidden=results.size<2;
    for(const [label,item] of results) {
      panel.append(action(label+' — '+[item.title,item.author].filter(Boolean).join(' · '),()=>{
        el('otherTitle').value=item.title;
        el('otherAuthor').value=item.author;
        resetOtherResults();
        suggest(item);
      }));
    }
    readingSource=result.ai?'Gemini':'OCR';
    uncertain=seriesActive && !result.ai && !result.strong;
    el('ocrStatus').classList.toggle('uncertain',uncertain);
    if (uncertain) notice+='Niepewny odczyt OCR. Sprawdź dane lub ponów odczyt z Gemini. ';
    extra=result.extra||{};
    const labels={collective:'Praca zbiorowa',editorName:'Pod redakcją','media-publisher':'Wydawnictwo',year:'Rok',category:'Proponowana kategoria',notes:'Notatki'};
    el('aiDetails').textContent=Object.entries(extra).filter(([,v])=>v).map(([k,v])=>k==='collective'?labels[k]:labels[k]+' — '+v).join(' · ');
    el('ocrLines').replaceChildren();
    for (const {text} of result.lines) {
      const button=action(text,()=>{
        target.value=text.slice(0,160);
        target.focus();
        resetOtherResults();
      });
      el('ocrLines').append(button);
    }
    el('ocrSwap').hidden=!result.title && !result.author;
    if (el('otherTitle').value || el('otherAuthor').value) resetOtherResults();
    if (!el('otherTitle').value) el('otherTitle').value=result.title;
    if (!el('otherAuthor').value) el('otherAuthor').value=result.author;
    el('ocrStatus').textContent=notice+(result.ai?'Gemini — sprawdź odczytane dane przed użyciem.':result.lines.length ?
      'Sprawdź tytuł i autora. Aby zastąpić tekst, wybierz pole, a potem odczytany wiersz.' :
      'Nie odczytano tekstu. Spróbuj innego zdjęcia lub wpisz tytuł ręcznie.');
  }
  function autoSearch() {
    if (el('autoBN').checked && el('otherTitle').value.trim()) el('otherSearch').requestSubmit();
  }
  el('isbnOnly').onclick=()=>{
    if (edition && photo) useEdition(isbn13(el('scanCode').value),edition.book,false,photo,edition.name);
  };
  el('fallbackOCR').onclick=()=>{if(original) read(original.file,original.fromEditor,true,true);};
  el('reread').onclick=()=>{if(original) read(original.file,original.fromEditor,true);};
  el('itemCurrent').onclick=()=>read(covers.itemPhoto(),true);
  async function identify(image,current) {
    el('ocrStatus').textContent='Gemini rozpoznaje przedmiot…';
    try {
      const proposed=await coverAI.analyse(image,true);
      if (job!==current) return;
      const panel=el('itemResult');
      const labels={titleInput:'Nazwa przedmiotu',author:'Producent / marka',category:'Kategoria',
        'media-model':'Model','media-description':'Opis przedmiotu'};
      for (const [key,label] of Object.entries(labels)) {
        if (!proposed[key] || el(key).value.trim()) continue;
        extra[key]=proposed[key];
        const line=document.createElement('p');
        const title=document.createElement('strong');
        title.textContent=label+' — ';
        line.append(title,proposed[key]);
        panel.append(line);
      }
      panel.hidden=!panel.childElementCount;
      el('applyText').hidden=panel.hidden && !photo;
      if (panel.hidden) el('applyText').textContent='Użyj tylko zdjęcia';
      el('ocrStatus').textContent=panel.hidden?'Brak nowych danych do uzupełnienia.':
        'Sprawdź propozycje. Po przeniesieniu do formularza możesz je poprawić przed zapisem.';
    } catch (e) {
      if (job!==current) return;
      el('ocrStatus').textContent=e instanceof TypeError || e.name==='AbortError'?'Brak połączenia z AI.':e.message;
      el('applyText').hidden=!photo;
      el('applyText').textContent='Użyj tylko zdjęcia';
    }
  }
  async function read(input,fromEditor=false,retry=false,localOnce=false) {
    readingSource='';
    uncertain=false;
    el('ocrStatus').classList.remove('uncertain');
    el('fallbackOCR').hidden=el('isbnOnly').hidden=true;
    if (item) {
      el('itemResult').replaceChildren();
      el('itemResult').hidden=el('applyText').hidden=true;
      el('applyText').textContent='Uzupełnij puste pola';
    }
    const mode=localOnce?'local':el('readMode').value;
    if (!retry) clearResults();
    else coverAI.cancel();
    const keep=retry?el('ocrKeep').checked:!covers.hasCover();
    el('reread').hidden=true;
    el('comparison').hidden=true;
    el('aiDetails').textContent='';
    extra={};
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
    el('otherAuthor').value=enteredAuthors().join('; ');
    el('ocrStatus').textContent='Przygotowuję zdjęcie…';
    let timer,partial;
    try {
      const file=await input;
      if (job!==current) return;
      original={file,fromEditor};
      const {sourceImage,prepare,linesFrom,analyse,retryRegions}=await import('./ocr-analysis.js?v=18');
      if (job!==current) return;
      el('ocrImage').src=url=URL.createObjectURL(file);
      el('ocrImage').hidden=false;
      if (!fromEditor) {
        photo=file;
        el('ocrKeepRow').hidden=seriesActive;
        el('ocrKeep').checked=seriesActive || keep;
      }
      el('isbnOnly').hidden=!edition || !photo;
      const image=await sourceImage(url,fromEditor || item);
      if (current!==job) return;
      if (item) return await identify(image,current);
      async function ai() {
        if (el('readMode').value!==mode) {
          if (partial) suggest(partial);
          else el('ocrStatus').textContent='Tryb zmieniony. Ponów odczyt.';
          return;
        }
        el('ocrStatus').textContent='Gemini analizuje okładkę…';
        try {
          const result=await coverAI.analyse(image);
          if (current!==job || mode!==el('readMode').value) return;
          if (partial) results.set('OCR',partial);
          suggest(result);
          autoSearch();
        } catch (e) {
          if (current!==job) return;
          if (mode!==el('readMode').value) {
            el('ocrStatus').textContent='Zmieniono tryb. Ponów odczyt tego zdjęcia.';
            return;
          }
          el('fallbackOCR').hidden=false;
          const msg=e instanceof TypeError || e.name==='AbortError'?'Brak połączenia z AI.':e.message;
          const fallback=partial || results.get('OCR');
          if (fallback) suggest(fallback,msg+' Pokazuję OCR. ');
          else el('ocrStatus').textContent=msg+' Możesz ponowić odczyt lub użyć OCR dla tego zdjęcia.';
        }
      }
      if (mode==='ai') return await ai();
      clearTimeout(idleTimer);
      el('ocrStatus').textContent='Uruchamiam odczyt tekstu. Pierwsze uruchomienie może chwilę potrwać.';
      progress=n=>{if(job===current) el('ocrStatus').textContent='Odczytuję tekst… '+n+'%';};
      workerPromise ||= engine();
      const recognition=workerPromise.then(async worker=>{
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
        if (mode==='auto') return result;
        for (const box of retryRegions(result)) {
          if (current!==job || result.strong) break;
          try { await run(box); } catch { break; }
        }
        return result;
      });
      try {
        await Promise.race([recognition,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error()),45000);})]);
      } catch {
        if (current!==job) return;
        releaseWorker();
        if (!partial && mode!=='auto') throw Error();
      }
      if (current!==job) return;
      progress=null;
      if (mode==='auto' && !partial?.strong) await ai();
      else { suggest(partial);autoSearch(); }
    } catch {
      if (current!==job) return;
      releaseWorker();
      if (partial?.lines.length) { suggest(partial); return; }
      el('ocrStatus').textContent='Nie udało się odczytać zdjęcia. Spróbuj ponownie lub wpisz dane ręcznie.';
    } finally {
      clearTimeout(timer);
      if (current===job) {
        progress=null;
        el('reread').hidden=!original;
        idleTimer=setTimeout(releaseWorker,90000);
        if (seriesActive && photo && !el('autoBN').checked && readingSource &&
            !uncertain && (edition || el('otherTitle').value.trim()))
          el('applyText').click();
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
  el('applyText').onclick=()=>{
    if (item) return useEdition('',extra);
    const code=isbn13(el('scanCode').value);
    const fields={...extra,titleInput:el('otherTitle').value.trim(),
      author:el('otherAuthor').value.split(';').map(s=>s.trim()).filter(Boolean).join('\n')};
    if (!edition) return useEdition(code,fields,false,selected(),readingSource || 'Odczyt okładki');
    applyCombinedEdition(code,edition,fields,photo,readingSource || 'Formularz');
  };
  return {open,reset,selected,credits:()=>({collective:extra.collective,editorName:extra.editorName})};
})();
