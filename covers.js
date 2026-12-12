'use strict';
const covers = (() => {
  let editor, original, source, uploaded, removed, generation=0;
  const cache=new Map();
  const privateId=/^appdata:([a-zA-Z0-9_-]+)$/;

  const driveId=/^https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)\/view$/;
  const driveLink=id=>'https://drive.google.com/file/d/'+id+'/view';
  const folderType='application/vnd.google-apps.folder';
  const coverPath='Baza książek / Okładki';

  function updatePanel(books) {
    const count=books.filter(book=>privateId.test(book.cover)).length;
    el('coverAccess').hidden=!token;
    el('coverPermission').hidden=canWriteCovers;
    el('legacyCovers').hidden=!count;
    el('copyCovers').textContent='Skopiuj wcześniejsze okładki ('+count+')';
  }
  async function findFile(parent,property,value,mime) {
    const params=new URLSearchParams({
      spaces:'drive',fields:'files(id,shared,ownedByMe)',orderBy:'createdTime',pageSize:'10',
      q:"trashed = false and '"+parent+"' in parents and mimeType = '"+mime+
        "' and appProperties has { key='"+property+"' and value='"+value+"' }"
    });
    const {files}=await (await request(base+'?'+params)).json();
    if (!files.length) return;
    const file=files.find(f=>f.ownedByMe && f.shared===false);
    if (!file) throw Error('Folder lub zdjęcie udostępniono innym osobom. Przywróć prywatny dostęp na Dysku i ponów próbę.');
    return file.id;
  }
  async function folder(parent,name,role) {
    const existing=await findFile(parent,'libraryFolder',role,folderType);
    if (existing) return existing;
    const metadata={name,parents:[parent],mimeType:folderType,appProperties:{libraryFolder:role}};
    const response=await request(base+'?fields=id,shared,ownedByMe',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(metadata)
    });
    const file=await response.json();
    if (!file.id || !file.ownedByMe || file.shared!==false)
      throw Error('Nie udało się potwierdzić prywatności folderu na Dysku.');
    return file.id;
  }
  async function coverFolder() {
    if (!canWriteCovers) throw Error('Połącz się z Google i zezwól na dostęp do plików używanych przez aplikację.');
    const root=await folder('root','Baza książek','root');
    const id=await folder(root,'Okładki','covers');
    el('folderLink').href='https://drive.google.com/drive/folders/'+id;
    el('folderLink').hidden=false;
    return id;
  }
  async function saveImage(parent,book,jpeg,legacy) {
    const boundary=crypto.randomUUID();
    const title=book.title.replace(/[\\/\x00-\x1f]/g,' ').trim().slice(0,120) || 'Okładka';
    const name=title+' — '+boundary.slice(0,8)+'.jpg';
    const metadata={name,parents:[parent],mimeType:'image/jpeg'};
    if (legacy) metadata.appProperties={oldCover:legacy};
    const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',JSON.stringify(metadata),
      '\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n',jpeg,'\r\n--'+boundary+'--\r\n']);
    const response=await request(upload+'?uploadType=multipart&fields=id,shared,ownedByMe',{
      method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body
    });
    const file=await response.json();
    if (!file.id || !file.ownedByMe || file.shared!==false)
      throw Error('Dysk nie potwierdził prywatnego zapisu okładki.');
    return driveLink(file.id);
  }

  async function copyEarlier() {
    if (editing) throw Error('Przed kopiowaniem zakończ edycję pozycji.');
    const oldBooks=catalog.books.filter(b=>privateId.test(b.cover));
    const folderId=await coverFolder();
    const links=new Map();
    for (const [i,book] of oldBooks.entries()) {
      el('status').textContent='Kopiuję okładki… '+(i+1)+' z '+oldBooks.length;
      const id=privateId.exec(book.cover)[1];
      if (links.has(id)) continue;
      // Reuse a previous copy if the connection broke before the catalogue save.
      const copy=await findFile(folderId,'oldCover',id,'image/jpeg');
      links.set(id,copy ? driveLink(copy) : await saveImage(folderId,book,await load(id),id));
    }
    const current=await read();
    const changes=new Set();
    current.books=current.books.map(book=>{
      const id=privateId.exec(book.cover)?.[1];
      if (!links.has(id)) return book;
      const changeId=crypto.randomUUID();
      changes.add(changeId);
      return {...book,cover:links.get(id),revision:(book.revision || 0)+1,changeId};
    });
    if (changes.size) await uploadCatalog(current);
    const confirmed=await read();
    showCatalog(confirmed);
    if (confirmed.books.filter(b=>changes.has(b.changeId)).length!==changes.size)
      throw Error('Nie potwierdzono wszystkich zmian. Odśwież katalog i ponów kopiowanie.');
    if (changes.size) await cleanRevisions(current,confirmed);
    el('status').textContent='Zaktualizowano odnośniki do okładek w '+changes.size+' pozycjach.';
  }

  // Keep the catalogue small. Only visible covers are fetched, with a bounded
  // cache of immutable JPEG files for repeated searches in this session.
  function load(id) {
    if (!token) return Promise.reject(Error('Sesja wygasła.'));
    if (cache.has(id)) return cache.get(id);
    const pending=request(base+'/'+id+'?alt=media').then(async response=>{
      const blob=await response.blob();
      if (blob.type.split(';')[0]!=='image/jpeg') throw Error();
      return blob;
    });
    cache.set(id,pending);
    pending.catch(()=>{if (cache.get(id)===pending) cache.delete(id);});
    if (cache.size>48) cache.delete(cache.keys().next().value);
    return pending;
  }
  function release(img) {
    if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
    img.removeAttribute('src');
  }
  const visible=new Set();
  const observer=new IntersectionObserver(entries=>{
    for (const {target:img,isIntersecting} of entries) {
      if (!img.isConnected || !isIntersecting) {
        visible.delete(img);
        release(img);
        continue;
      }
      visible.add(img);
      load(img.dataset.id).then(blob=>{
        if (!img.isConnected || !visible.has(img)) return;
        release(img);
        img.src=URL.createObjectURL(blob);
        img.alt='Okładka';
      }).catch(()=>{img.alt='Brak podglądu';});
    }
  },{rootMargin:'180px'});
  function clear(container) {
    for (const img of container.querySelectorAll('.bookCover')) {
      visible.delete(img);
      observer.unobserve(img);
      release(img);
    }
  }
  function addLink(card,book) {
    if (!driveId.test(book.cover)) return;
    const link=document.createElement('a');
    link.href=book.cover;
    link.target='_blank';
    link.rel='noopener noreferrer';
    link.textContent='Otwórz okładkę na Dysku Google';
    const line=document.createElement('p');
    line.append(link);
    card.append(line);
  }
  function initViewer() {
    const dialog=el('coverViewer'), stage=el('coverStage'), image=el('largeCover');
    const pointers=new Map();
    let scale=1, x=0, y=0, start, tap=false;

    function paint() {
      const bound=(offset,size,viewport)=>{
        const limit=Math.max(0,(size*scale-viewport)/2);
        return Math.max(-limit,Math.min(limit,offset));
      };
      x=bound(x,image.offsetWidth,stage.clientWidth);
      y=bound(y,image.offsetHeight,stage.clientHeight);
      image.style.transform='translate('+x+'px,'+y+'px) scale('+scale+')';
      stage.classList.toggle('zoomed',scale>1);
      el('zoomReset').textContent=Math.round(100*scale)+'%';
      el('zoomOut').disabled=scale<=1;
      el('zoomIn').disabled=scale>=5;
    }
    function fit() {
      if (!dialog.open || !image.naturalWidth) return;
      const ratio=Math.min(stage.clientWidth/image.naturalWidth,stage.clientHeight/image.naturalHeight);
      image.style.width=image.naturalWidth*ratio+'px';
      image.style.height=image.naturalHeight*ratio+'px';
      scale=1;
      x=y=0;
      paint();
    }
    function zoom(next,fromX=0,fromY=0,toX=fromX,toY=fromY) {
      next=Math.max(1,Math.min(5,next));
      x=toX+(x-fromX)*next/scale;
      y=toY+(y-fromY)*next/scale;
      scale=next;
      paint();
    }
    image.onload=fit;
    new ResizeObserver(fit).observe(stage);
    el('closeCover').onclick=()=>dialog.close();
    el('zoomReset').onclick=fit;
    el('zoomIn').onclick=()=>zoom(scale*1.5);
    el('zoomOut').onclick=()=>zoom(scale/1.5);
    dialog.onclose=()=>{
      pointers.clear();
      image.removeAttribute('src');
      image.alt='';
    };
    dialog.onkeydown=e=>{
      if (e.key==='+' || e.key==='=') zoom(scale*1.5);
      else if (e.key==='-') zoom(scale/1.5);
      else if (e.key==='0') fit();
      else if (e.key==='ArrowRight') x-=50;
      else if (e.key==='ArrowLeft') x+=50;
      else if (e.key==='ArrowUp') y+=50;
      else if (e.key==='ArrowDown') y-=50;
      else return;
      e.preventDefault();
      paint();
    };
    stage.onwheel=e=>{
      e.preventDefault();
      zoom(scale*Math.exp(-e.deltaY*.002),e.clientX-stage.clientWidth/2,e.clientY-stage.clientHeight/2);
    };
    // Measure both fingers relative to the centre of the fitted image.
    function gesture() {
      const [a,b=a]=pointers.values();
      return {x:(a.clientX+b.clientX-stage.clientWidth)/2,
        y:(a.clientY+b.clientY-stage.clientHeight)/2,
        distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY))};
    }
    stage.onpointerdown=e=>{
      if (e.button!==0) return;
      stage.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId,e);
      tap=pointers.size===1;
      start=gesture();
    };
    stage.onpointermove=e=>{
      if (!pointers.has(e.pointerId)) return;
      const before=gesture();
      pointers.set(e.pointerId,e);
      const after=gesture();
      if (Math.hypot(start.x-after.x,start.y-after.y)>6) tap=false;
      zoom(scale*after.distance/before.distance,before.x,before.y,after.x,after.y);
    };
    stage.onpointerup=stage.onpointercancel=stage.onlostpointercapture=e=>{
      if (!pointers.delete(e.pointerId)) return;
      if (tap && e.type==='pointerup' && Math.hypot(start.x-e.clientX+stage.clientWidth/2,start.y-e.clientY+stage.clientHeight/2)<=6)
        dialog.close();
      tap=false;
    };
    return (img,title)=>{
      if (!img.naturalWidth || dialog.open) return;
      img.focus({preventScroll:true});
      image.alt='Okładka – '+title;
      image.src=img.src;
      dialog.showModal();
      fit();
    };
  }
  let openViewer;
  function enableViewer(img,title) {
    img.tabIndex=0;
    img.setAttribute('role','button');
    img.setAttribute('aria-haspopup','dialog');
    img.setAttribute('aria-label','Powiększ okładkę – '+title);
    img.onclick=e=>{
      e.preventDefault();
      e.stopPropagation();
      openViewer(img,title);
    };
    img.onkeydown=e=>{
      if (e.key==='Enter' || e.key===' ') {
        e.preventDefault();
        e.stopPropagation();
        img.click();
      }
    };
  }
  function show(container,book) {
    const id=privateId.exec(book?.cover)?.[1] || driveId.exec(book?.cover)?.[1];
    if (!id && !book?.thumbnail) return;
    const img=document.createElement('img');
    img.className='bookCover';
    img.alt='Okładka';
    enableViewer(img,book.title);
    container.append(img);
    if (id) {
      img.dataset.id=id;
      observer.observe(img);
    } else {
      img.loading='lazy';
      img.src='data:image/jpeg;base64,'+book.thumbnail;
    }
  }
  // Only keep the last ISBN lookup. A scan can start it while the user
  // checks the edition. No Drive credentials are sent to the cover service.
  let lookup, candidate, pending=false, debounce;
  async function fetchCover(code,signal) {
    const numbers=[code];
    if (code.startsWith('978')) {
      const stem=code.slice(3,12);
      const check=(11-[...stem].reduce((n,d,i)=>n+Number(d)*(10-i),0)%11)%11;
      numbers.push(stem+(check===10?'X':check));
    }
    for (const number of numbers) {
      const response=await fetch('https://covers.openlibrary.org/b/isbn/'+number+'-L.jpg?default=false',{
        signal,credentials:'omit',referrerPolicy:'no-referrer'
      });
      if (response.status===404) continue;
      if (!response.ok) throw Error();
      const blob=await response.blob();
      if (!/^image\/(jpeg|png|webp)$/.test(blob.type) || blob.size>10000000) throw Error();
      const bitmap=await createImageBitmap(blob);
      try {
        if (bitmap.width<80 || bitmap.height<100) continue;
        // Fit the whole digital cover without running photographic edge detection.
        const canvas=document.createElement('canvas');
        canvas.width=900;
        canvas.height=1200;
        const ctx=canvas.getContext('2d');
        ctx.fillStyle='white';
        ctx.fillRect(0,0,900,1200);
        const scale=Math.min(900/bitmap.width,1200/bitmap.height);
        const w=bitmap.width*scale,h=bitmap.height*scale;
        ctx.drawImage(bitmap,(900-w)/2,(1200-h)/2,w,h);
        const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.87));
        if (!jpeg) throw Error();
        return jpeg;
      } finally { bitmap.close(); }
    }
    return null;
  }
  function prepare(code) {
    if (!code || source || removed || original?.cover || original?.thumbnail) return;
    if (lookup?.code===code) return lookup.result;
    lookup?.controller.abort();
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),9000);
    const result=fetchCover(code,controller.signal).catch(()=>undefined).finally(()=>clearTimeout(timeout));
    lookup={code,controller,result};
    return result;
  }
  function stopLookup() {
    clearTimeout(debounce);
    lookup?.controller.abort();
    lookup=null;
    pending=false;
    candidate=null;
    el('coverLookup').textContent='Pobierz okładkę po ISBN';
    el('onlineInfo').textContent='';
    el('onlinePreview').replaceChildren();
  }
  function isbnChanged(delay=0) {
    syncButton();
    const code=isbn13(el('isbn').value);
    if (candidate?.code===code) return;
    if (candidate || pending) reset(original);
    if (source || removed || original?.cover || original?.thumbnail || el('isbnRow').hidden) return;
    if (!code) {
      stopLookup();
      return;
    }
    const current=generation;
    pending=true;
    el('coverLookup').textContent='Pomiń pobieranie';
    el('onlineInfo').textContent='Szukam okładki w Open Library…';
    debounce=setTimeout(async()=>{
      const jpeg=await prepare(code);
      if (current!==generation || !pending || code!==isbn13(el('isbn').value)) return;
      pending=false;
      el('coverLookup').textContent='Spróbuj ponownie';
      if (!jpeg) {
        lookup=null;
        el('onlineInfo').textContent=(jpeg===null ? 'Brak okładki w Open Library.' : 'Nie udało się pobrać okładki.')+
          ' Możesz zrobić zdjęcie, wybrać plik lub zapisać bez okładki.';
        return;
      }
      changed();
      candidate={code,jpeg};
      source=URL.createObjectURL(jpeg);
      const img=document.createElement('img');
      img.className='bookCover';
      img.src=source;
      img.alt='Okładka z Open Library';
      enableViewer(img,el('titleInput').value || code);
      el('onlinePreview').replaceChildren(img);
      el('onlineInfo').textContent='Open Library · ISBN '+code+'. Sprawdź okładkę przed zapisem.';
      el('coverLookup').textContent='Pomiń tę okładkę';
    },delay);
  }
  function syncButton() {
    el('coverLookup').hidden=el('isbnRow').hidden || !el('isbn').value || !isbn13(el('isbn').value) ||
      !!(original?.cover || original?.thumbnail || removed || (source && !candidate));
  }
  function changed() {
    draftId=undefined;
    uploaded=null;
  }
  function reset(book) {
    generation++;
    stopLookup();
    changed();
    original=book;
    removed=false;
    editor?.reset();
    if (source) URL.revokeObjectURL(source);
    source=null;
    syncButton();
    clear(el('oldCover'));
    el('oldCover').replaceChildren();
    show(el('oldCover'),book);
    el('removeCover').hidden=!(book?.cover || book?.thumbnail);
    el('undoCover').hidden=true;
    el('coverInfo').textContent=book?.cover && !privateId.test(book.cover) ? 'Zapisano odnośnik do okładki.' : '';
  }
  async function select(input) {
    const file=input.files[0];
    input.value='';
    if (!file) return;
    reset(original);
    const current=generation;
    source=URL.createObjectURL(file);
    syncButton();
    el('removeCover').hidden=true;
    el('undoCover').hidden=false;
    el('coverInfo').textContent='Przygotowuję podgląd…';
    clear(el('oldCover'));
    el('oldCover').replaceChildren();
    try {
      const {coverPerspective}=await import('./cover-perspective.js');
      if (current!==generation) return;
      editor ||= coverPerspective(el('framing'),changed);
      editor.load(source);
      el('coverInfo').textContent='Po zapisaniu zdjęcie trafi do folderu „'+coverPath+'” na Dysku Google.';
    } catch {
      if (current===generation) el('coverInfo').textContent='Nie udało się otworzyć edytora. Wybierz zdjęcie ponownie lub cofnij zmianę.';
    }
  }
  function init() {
    openViewer=initViewer();
    el('isbn').addEventListener('input',()=>isbnChanged(450));
    el('mediaType').addEventListener('change',()=>{
      if (el('isbnRow').hidden && (pending || candidate)) reset(original);
      syncButton();
    });
    el('coverLookup').onclick=()=>{
      if (pending || candidate) reset(original);
      else isbnChanged();
    };
    el('copyCovers').onclick=()=>task(copyEarlier);
    el('takeCover').onclick=()=>el('coverCamera').click();
    el('pickCover').onclick=()=>el('coverFile').click();
    for (const key of ['coverCamera','coverFile']) el(key).onchange=()=>select(el(key));
    el('undoCover').onclick=()=>reset(original);
    el('removeCover').onclick=()=>{
      reset(original);
      removed=true;
      syncButton();
      clear(el('oldCover'));
      el('oldCover').replaceChildren();
      el('removeCover').hidden=true;
      el('undoCover').hidden=false;
      el('coverInfo').textContent='Po zapisie okładka zniknie z pozycji. Plik pozostanie na Dysku.';
    };
  }
  async function apply(book) {
    if (!removed && !source) return;
    if (source && !uploaded) {
      if (candidate && candidate.code!==isbn13(book.isbn)) throw Error('Sprawdź numer ISBN okładki.');
      if (!candidate && !editor) throw Error('Poczekaj na podgląd okładki lub cofnij zmianę.');
      const jpeg=candidate?.jpeg || await editor.jpeg();
      uploaded=await saveImage(await coverFolder(),book,jpeg);
    }
    book.cover=removed ? '' : uploaded;
    book.thumbnail='';
  }
  return {init,prepare,isbnChanged,syncButton,isPending:()=>pending,reset,show,clear,apply,addLink,updatePanel,logout(){
    cache.clear();
    el('folderLink').hidden=true;
    el('folderLink').removeAttribute('href');
  }};
})();
