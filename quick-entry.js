'use strict';
let seriesActive = false;
let repeatCamera = false;
function setSeries(active) {
  seriesActive = active;
  el('endSeries').hidden = !active;
  el('save').textContent = active ? 'Zapisz i skanuj następną' : 'Zapisz na Dysku';
}
el('endSeries').onclick = () => setSeries(false);
let cameraSession = 0;
let stream, scanner, lookup, otherLookup;
const scanDialog = el('scanDialog');
function stopCamera() {
  cameraSession++;
  stream?.getTracks().forEach(t=>t.stop());
  stream=null;
  scanner?.close(); scanner=null;
  el('scanVideo').srcObject=null; el('scanVideo').hidden=true;
  el('cameraBtn').textContent='Włącz aparat';
  el('lensRow').hidden = el('torch').hidden = true;
  el('torch').setAttribute('aria-pressed','false');
}
function clearLookup() {
  resetOtherResults();
  el('otherEdition').hidden=true;
  el('otherEdition').open=false;
  el('otherSearch').reset();
  lookup?.abort();
  lookup=null;
  el('editions').replaceChildren();
  el('editionNotice').hidden=el('googleEdition').hidden=true;
  el('googleEdition').removeAttribute('href');
  el('sourceErrors').textContent='';
  el('bnHelp').hidden=true;
}
function startScan(series) {
  stopCamera(); clearLookup();
  setSeries(series);
  repeatCamera=false;
  el('scanHeading').textContent=series?'Skanuj seryjnie':'Skanuj ISBN';
  el('scanCode').value=editing ? el('isbn').value : '';
  el('scanMsg').textContent=series?'Po zapisaniu pozycji możesz zeskanować następną.':'';
  el('barcodePhoto').value=el('bnFile').value='';
  scanDialog.showModal();
  el('cameraBtn').focus();
}
function dismissScan() {
  stopCamera(); clearLookup();
  scanDialog.close();
}
function finishScan() { setSeries(false); dismissScan(); }
el('singleScan').onclick=()=>startScan(false);
el('seriesScan').onclick=()=>startScan(true);
el('closeScan').onclick=finishScan;
scanDialog.oncancel=e=>{e.preventDefault();finishScan();};
document.addEventListener('book-form-reset',()=>{setSeries(false); if(scanDialog.open) dismissScan();});
window.addEventListener('pagehide',stopCamera);
function useEdition(code,book={},other=false) {
  dismissScan();
  if (code) { el('isbn').value=code; covers.isbnChanged(); }
  for (const [id,value] of Object.entries(book)) {
    if (value && !el(id).value.trim()) el(id).value=value;
  }
  draftId=undefined;
  el('more').open=true;
  el('status').textContent=other ?
    'Zachowano ISBN '+code+'. Opis może dotyczyć innego wydania. Sprawdź rok i wydawnictwo przed zapisem.' :
    'Sprawdź dane i zatwierdź przyciskiem „'+el('save').textContent+'”.';
  el('titleInput').focus();
}
el('manualScan').onclick=()=>useEdition(isbn13(el('scanCode').value));
function proposal(source,code,book) {
  if (!book?.titleInput) return;
  const button=action(source+' · '+[book.titleInput,book.author,book.year].filter(Boolean).join(' — '),()=>useEdition(code,book));
  el('editions').append(button);
}
function fromBN(data,code) {
  for (const b of data.bibs || []) {
    if (b.deleted) continue;
    const marc=(b.marc?.fields || []).flatMap(f=>Object.entries(f));
    const values=(tags,keys)=>marc.filter(([tag])=>tags.includes(tag)).flatMap(([,f])=>
      (f.subfields || []).flatMap(sub=>Object.entries(sub).filter(([k])=>keys.includes(k)).map(([,v])=>v)));
    const codes=[b.isbnIssn,...values(['020'],['a'])];
    if (code!==null && !codes.some(raw=>String(raw).split(/[;,()]/).some(s=>isbn13(s)===code))) continue;
    const authors=values(['100','110'],['a']).map(s=>s.replace(/[,; ]+$/,'').split(', ').reverse().join(' '));
    return {titleInput:values(['245'],['a','b','n','p']).join(' ').replace(/ +:/g,':').replace(/[ /:;]+$/,'') || b.title,author:authors.join('\n'),
      year:String(b.publicationYear || '').match(/\d{4}/)?.[0],category:values(['655','650'],['a'])[0],
      'media-publisher':(values(['260','264'],['b'])[0] || b.publisher || '').replace(/[ ,;]+$/,'')};
  }
}
function resetOtherResults() {
  otherLookup?.abort();
  otherLookup=null;
  el('otherResults').replaceChildren();
  el('otherMsg').textContent='';
}
el('otherSearch').oninput=resetOtherResults;
el('otherSearch').onsubmit=async e=>{
  e.preventDefault();
  resetOtherResults();
  const code=isbn13(el('scanCode').value);
  if (!code) return;
  const query=new URLSearchParams();
  const title=el('otherTitle').value.trim(), author=el('otherAuthor').value.trim();
  if (title) query.set('title',title);
  if (author) query.set('author',author);
  const msg=el('otherMsg');
  if (!query.size) {
    msg.textContent='Wpisz tytuł lub nazwisko autora.';
    return;
  }
  const controller=otherLookup=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),10000);
  msg.textContent='Szukam innych wydań w Bibliotece Narodowej…';
  try {
    const url=bnProxyUrl ? bnProxyUrl+'/search?'+query : 'https://data.bn.org.pl/api/bibs.json?'+query+'&limit=20';
    const response=await fetch(url,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer'});
    if (!response.ok) throw Error();
    const data=await response.json();
    if (controller!==otherLookup) return;
    if (!Array.isArray(data.bibs)) throw Error();
    const seen=new Set();
    const results=[];
    for (const b of data.bibs) {
      const book=fromBN({bibs:[b]},null);
      if (!book?.titleInput) continue;
      const label=[book.titleInput,book.author].filter(Boolean).join(' — ');
      const detail=[book['media-publisher'],book.year,b.isbnIssn && 'ISBN wydania '+b.isbnIssn].filter(Boolean).join(' · ');
      const key=JSON.stringify([label,detail]);
      if (seen.has(key)) continue;
      seen.add(key);
      const button=action(label,()=>useEdition(code,book,true));
      const info=document.createElement('small');
      info.textContent=detail;
      button.append(info);
      results.push({button,match:title && fold(book.titleInput).startsWith(fold(title))});
    }
    results.sort((a,b)=>Number(b.match)-Number(a.match));
    el('otherResults').replaceChildren(...results.map(r=>r.button));
    msg.textContent=results.length ? 'Wybierz opis. Zachowamy Twój ISBN '+code+'. Sprawdź rok i wydawnictwo przed zapisem.' :
      'Brak wyników w BN. Spróbuj krótszego tytułu lub samego nazwiska.';
  } catch {
    if (controller===otherLookup) msg.textContent='Nie udało się pobrać wyników z BN. Spróbuj ponownie lub użyj samego ISBN.';
  } finally {clearTimeout(timeout);}
};
async function findEdition(code) {
  stopCamera(); clearLookup();
  if (!code) { el('scanMsg').textContent='Sprawdź numer ISBN i jego cyfrę kontrolną.';return; }
  el('scanCode').value=code;
  el('otherTitle').value=el('titleInput').value.slice(0,160);
  el('otherAuthor').value=el('author').value.split('\n')[0].slice(0,160);
  el('otherEdition').hidden=false;
  el('scanMsg').textContent='Szukam wydania…';
  const bn='https://data.bn.org.pl/api/bibs.json?isbnIssn='+code+'&limit=5';
  el('bnLink').href=bn;
  const controller=new AbortController();lookup=controller;
  const record=covers.editionRecord(code,controller.signal);
  const failures=[];
  async function get(url) {
    const response=await fetch(url,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer'});
    if (!response.ok) throw Object.assign(Error(),{status:response.status});
    const data=await response.json();
    if (!data || typeof data!=='object' || data.error || Array.isArray(data)) throw Error();
    return data;
  }
  const sources=[
    ['Biblioteka Narodowa',async()=>{
      const data=await get(bnProxyUrl ? bnProxyUrl + '/isbn?isbn=' + code : bn);
      if (!Array.isArray(data.bibs)) throw Error();
      return fromBN(data,code);
    }],
    ['Open Library',async()=>{
      const key='ISBN:'+code;
      const b=(await get('https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys='+key))[key];
      if (b) return {titleInput:b.title,author:b.authors?.map(a=>a.name).join('\n'),year:b.publish_date?.match(/\d{4}/)?.[0],
        category:b.subjects?.[0]?.name,'media-publisher':b.publishers?.[0]?.name};
    }],
    ['Google Books',async()=>{
      const data=await get('https://www.googleapis.com/books/v1/volumes?q=isbn:'+code);
      if (!Array.isArray(data.items) && data.totalItems!==0) throw Error();
      const b=data.items?.map(i=>i.volumeInfo).find(v=>v?.industryIdentifiers?.some(i=>isbn13(i.identifier)===code));
      if (b) return {titleInput:b.title,author:b.authors?.join('\n'),year:b.publishedDate?.match(/\d{4}/)?.[0],category:b.categories?.[0],'media-publisher':b.publisher};
    }]
  ];
  el('editions').append(action('Użyj samego ISBN',()=>useEdition(code)));
  const timeout=setTimeout(()=>controller.abort(),9000);
  const tasks=sources.map(async ([name,load])=>{
    let book;
    try {
      book=await load();
      if (book && !book.titleInput) throw Error();
    } catch (error) {
      const label=name==='Google Books' ? 'Google Books (opis)' : name;
      failures.push(label+(error.status===429 ? ' – limit zapytań' : ''));
    } finally {
      if (lookup===controller && name==='Biblioteka Narodowa' && !book) el('bnHelp').hidden=false;
    }
    if (lookup===controller) proposal(name,code,book);
  });
  const [entry]=await Promise.all([record,...tasks]);
  clearTimeout(timeout);
  if (lookup!==controller) return;
  const found=el('editions').children.length>1;
  if (entry===undefined && !found && !failures.some(name=>name.startsWith('Google Books')))
    failures.push('Google Books (wyszukiwanie odnośnika)');
  const unavailable=failures.length>0;
  if (!found) el('otherEdition').open=true;
  el('scanMsg').textContent=found ? 'Wybierz wydanie do sprawdzenia.' :
    entry ? 'Znaleziono książkę w Google Books, ale nie udało się automatycznie pobrać opisu.' :
    unavailable ? 'Nie udało się sprawdzić wszystkich źródeł. Spróbuj ponownie lub wyszukaj po tytule.' :
    'Nie znaleziono książki o tym ISBN. Wpisz tytuł lub autora poniżej.';
  if (unavailable) {
    el('sourceErrors').textContent='Chwilowo niedostępne — '+failures.join(', ')+'.';
    el('editionNotice').hidden=false;
  }
  if (entry || (!found && unavailable)) {
    const link=el('googleEdition');
    link.href=entry?.page || 'https://books.google.com/books?vid=ISBN'+code;
    link.textContent=entry ? 'Otwórz książkę w Google Books' : 'Sprawdź ISBN w Google Books';
    el('editionNotice').hidden=link.hidden=false;
  }
}
el('findEdition').onsubmit=e=>{e.preventDefault();findEdition(isbn13(el('scanCode').value));};
el('scanCode').oninput=()=>{clearLookup();el('scanMsg').textContent='';};
el('bnFile').onchange=async()=>{
  const code=isbn13(el('scanCode').value),file=el('bnFile').files[0];
  if (!file || !code) return;
  try {
    const book=fromBN(JSON.parse(await file.text()),code);
    if (!book) throw Error();
    if (scanDialog.open && code===isbn13(el('scanCode').value)) proposal('Biblioteka Narodowa',code,book);
  } catch {el('scanMsg').textContent='Plik nie zawiera opisu dla tego ISBN.';}
};
function acceptBarcode(session, raw) {
  const code = isbn13(raw);
  if (!code || session !== cameraSession) return;
  repeatCamera = seriesActive;
  findEdition(code);
}

// The system detector may be unavailable or slow to initialize. Let ZXing
// continue sampling frames independently while it loads.
async function nativeScan(video, session) {
  if (!window.BarcodeDetector) return;
  try {
    const detector = new BarcodeDetector({formats:['ean_13']});
    while (session === cameraSession) {
      if (video.readyState >= 2) {
        const results = await detector.detect(video);
        for (const result of results) acceptBarcode(session,result.rawValue);
      }
      await new Promise(resolve => setTimeout(resolve,150));
    }
  } catch {
    // The browser may expose BarcodeDetector without EAN-13 support.
  }
}

async function startCamera(selected = '') {
  stopCamera();
  clearLookup();
  const session = cameraSession;
  const video = el('scanVideo');
  video.hidden = false;
  el('cameraBtn').textContent = 'Zatrzymaj aparat';
  el('scanMsg').textContent = 'Uruchamiam aparat…';
  try {
    const {rearCamera} = await import('./camera.js');
    if (session !== cameraSession) return;
    const camera = await rearCamera(selected);
    if (session !== cameraSession) {
      camera.stream.getTracks().forEach(track => track.stop());
      return;
    }
    stream = camera.stream;
    el('lens').replaceChildren(...camera.devices.map((d,i) => new Option(d.label || 'Aparat '+(i+1),d.deviceId)));
    el('lens').value = camera.deviceId;
    el('lensRow').hidden = camera.devices.length < 2;
    const track = stream.getVideoTracks()[0];
    el('torch').hidden = !track.getCapabilities?.()?.torch;
    video.srcObject = stream;
    await video.play();
    if (session !== cameraSession) return;
    el('scanMsg').textContent = 'Ustaw cały kod pośrodku obrazu. Zostaw jasne marginesy po obu stronach.';
    nativeScan(video,session);
    const {createIsbnScanner} = await import('./isbn-scanner.js');
    if (session !== cameraSession) return;
    scanner = createIsbnScanner();
    let frame = 0, lastTime = -1;
    const started = performance.now();
    let hintShown = false;
    while (session === cameraSession) {
      if (video.readyState >= 2 && video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        const code = await scanner.read(video,frame++ % 3 === 0);
        if (session !== cameraSession) return;
        acceptBarcode(session,code);
        if (session !== cameraSession) return;
      }
      if (!hintShown && performance.now()-started > 4500) {
        hintShown = true;
        el('scanMsg').textContent = 'Odsuń telefon, aż kreski będą ostre. Unikaj odblasków.' +
          (el('lensRow').hidden ? '' : ' Możesz też zmienić obiektyw.');
      }
      await new Promise(resolve => setTimeout(resolve,90));
    }
  } catch (error) {
    if (session !== cameraSession) return;
    stopCamera();
    el('scanMsg').textContent = error.name === 'NotAllowedError'
      ? 'Zezwól tej stronie na dostęp do aparatu w ustawieniach przeglądarki.'
      : 'Skaner przerwał pracę. Włącz aparat ponownie lub wybierz zdjęcie kodu.';
  }
}
el('cameraBtn').onclick = () => {
  if (el('scanVideo').hidden) startCamera();
  else {
    stopCamera();
    el('scanMsg').textContent = '';
  }
};
el('lens').onchange = () => startCamera(el('lens').value);
el('torch').onclick = async () => {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  const enabled = el('torch').getAttribute('aria-pressed') !== 'true';
  try {
    await track.applyConstraints({advanced:[{torch:enabled}]});
    if (stream?.getVideoTracks()[0] === track) el('torch').setAttribute('aria-pressed',String(enabled));
  } catch {
    if (stream?.getVideoTracks()[0] === track) el('torch').hidden = true;
  }
};
el('barcodePhoto').onchange=async()=>{
  const file=el('barcodePhoto').files[0];if (!file) return;
  stopCamera();
  const session=cameraSession;
  let bitmap,decoder;
  try {
    bitmap=await createImageBitmap(file);
    const {createIsbnScanner}=await import('./isbn-scanner.js');
    if(session!==cameraSession) return;
    decoder=createIsbnScanner();
    const code=isbn13(await decoder.read(bitmap));
    if(session!==cameraSession) return;
    if (code) findEdition(code);
    else el('scanMsg').textContent='Nie odczytano kodu. Wybierz ostrzejsze zdjęcie lub wpisz ISBN.';
  } catch {if(session===cameraSession) el('scanMsg').textContent='Nie udało się odczytać zdjęcia. Wpisz ISBN.';}
  finally {bitmap?.close();decoder?.close();el('barcodePhoto').value='';}
};
