'use strict';
const covers = (() => {
  let lastItem=false;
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
  async function saveImage(parent,book,jpeg,legacy,queueId) {
    const boundary=crypto.randomUUID();
    const title=book.title.replace(/[\\/\x00-\x1f]/g,' ').trim().slice(0,120) || 'Okładka';
    const name=title+' — '+boundary.slice(0,8)+'.jpg';
    const metadata={name,parents:[parent],mimeType:'image/jpeg'};
    if (queueId) metadata.appProperties={queueId};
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
        img.alt='Zdjęcie';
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
    const google=googlePage(book.cover);
    if (!google && !driveId.test(book.cover)) return;
    const link=document.createElement('a');
    link.href=google || book.cover;
    link.target='_blank';
    link.rel='noopener noreferrer';
    link.textContent=google ? 'Google Books' : 'Otwórz zdjęcie na Dysku Google';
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
    image.referrerPolicy='no-referrer';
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
      (img.closest("button") || img).focus({preventScroll:true});
      image.alt='Zdjęcie – '+title;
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
    img.setAttribute('aria-label','Powiększ zdjęcie – '+title);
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
    const google=googlePage(book?.cover);
    if (!id && !google && !book?.thumbnail) return;
    const img=document.createElement('img');
    img.className='bookCover';
    img.alt='Zdjęcie';
    enableViewer(img,book.title);
    container.append(img);
    if (id) {
      img.dataset.id=id;
      observer.observe(img);
    } else {
      img.loading='lazy';
      img.referrerPolicy='no-referrer';
      if (google) {
        img.alt='Google Books';
        img.onerror=()=>{img.alt='Brak podglądu Google Books';};
      }
      img.src=google ? book.cover : 'data:image/jpeg;base64,'+book.thumbnail;
    }
  }
  // Only keep the last ISBN lookup. A scan can start it while the user
  // checks the edition. No Drive credentials are sent to the cover service.
  let lookup, candidate, pending=false, debounce;
  function isbnNumbers(code) {
    const numbers=[code];
    if (code.startsWith('978')) {
      const stem=code.slice(3,12);
      const check=(11-[...stem].reduce((n,d,i)=>n+Number(d)*(10-i),0)%11)%11;
      numbers.push(stem+(check===10?'X':check));
    }
    return numbers;
  }
  function googlePage(src) {
    if (typeof src!=='string' || !src.startsWith('https://books.google.com/books')) return '';
    const url=new URL(src);
    const id=url.searchParams.get('id') || '';
    if (!['/books','/books/content'].includes(url.pathname) ||
        url.searchParams.get('img')!=='1' || !/^[\w-]{1,60}$/.test(id)) return '';
    return 'https://books.google.com/books?id='+id+'&source=gbs_ViewAPI';
  }
  // Dynamic Links uses JSONP. Isolate that script from the catalogue and OAuth
  // token in a sandbox without same-origin access. Only accept the requested ISBN.
  function googleRecord(code,signal) {
    const keys=isbnNumbers(code).map(n=>'ISBN:'+n);
    const params=new URLSearchParams({bibkeys:keys.join(','),jscmd:'viewapi',callback:'bookInfo'});
    return new Promise(resolve=>{
      const frame=document.createElement('iframe');
      frame.hidden=true;
      frame.setAttribute('sandbox','allow-scripts');
      frame.referrerPolicy='no-referrer';
      const timeout=setTimeout(cancel,5500);
      function finish(value) {
        clearTimeout(timeout);
        signal.removeEventListener('abort',cancel);
        window.removeEventListener('message',receive);
        frame.remove();
        resolve(value);
      }
      function cancel() { finish(undefined); }
      function receive(event) {
        if (event.source!==frame.contentWindow || event.origin!=='null') return;
        window.removeEventListener('message',receive);
        const data=event.data;
        if (!data || typeof data!=='object' || Array.isArray(data)) return cancel();
        // An exact ISBN can identify a book even when no thumbnail exists.
        for (const key of keys) {
          const row=data[key];
          if (row?.bib_key!==key) continue;
          let page='',thumbnail='';
          try {
            const url=new URL(row.info_url);
            const id=url.searchParams.get('id') || '';
            if (url.hostname==='books.google.com' && url.pathname==='/books' && /^[\w-]{1,60}$/.test(id))
              page='https://books.google.com/books?id='+id+'&source=gbs_ViewAPI';
          } catch { /* Some entries have just a cover URL. */ }
          const coverPage=googlePage(row.thumbnail_url);
          if (coverPage && (!page || coverPage===page)) thumbnail=row.thumbnail_url;
          if (page || coverPage) return finish({page:page || coverPage,thumbnail});
        }
        finish(Object.keys(data).length ? undefined : null);
      }
      window.addEventListener('message',receive);
      signal.addEventListener('abort',cancel,{once:true});
      frame.srcdoc='<meta name="referrer" content="no-referrer">'+
        '<script>function bookInfo(data){parent.postMessage(data,"*")}</script>'+
        '<script src="https://books.google.com/books?'+params+'" onerror="bookInfo(null)"></script>';
      document.body.append(frame);
    });
  }
  async function googleCover(record,signal) {
    const entry=await record;
    if (signal.aborted || entry===undefined) return undefined;
    if (!entry?.thumbnail) return null;
    return new Promise(resolve=>{
      const img=new Image();
      function finish(value) {
        signal.removeEventListener('abort',cancel);
        img.onload=img.onerror=null;
        resolve(value);
      }
      function cancel() { finish(undefined); }
      signal.addEventListener('abort',cancel,{once:true});
      img.referrerPolicy='no-referrer';
      img.onerror=cancel;
      img.onload=()=>{
        const {naturalWidth:w,naturalHeight:h}=img;
        finish(w>=35 && h>=45 ? {name:'Google Books',url:img.src,w,h} : null);
      };
      img.src=entry.thumbnail;
    });
  }
  function editionRecord(code,signal) {
    // Reuse the scanner's prefetch but also support editing a book with a photo.
    if (source || removed || original?.cover || original?.thumbnail) return googleRecord(code,signal);
    // A deliberate retry should also recheck a failed Dynamic Links request.
    if (lookup?.code===code) {
      lookup.controller.abort();
      lookup=null;
    }
    prepare(code);
    return lookup.record;
  }
  const choiceUrls=[];
  function link(label,url) {
    const a=document.createElement('a');
    a.textContent=label;
    a.href=url;
    a.target='_blank';
    a.rel='noopener noreferrer';
    return a;
  }
  function showChoices(code,results) {
    const options=results.filter(Boolean).sort((a,b)=>b.w*b.h-a.w*a.h);
    const incomplete=results.includes(undefined);
    const info=el('onlineInfo');
    const list=el('onlinePreview');
    const lookupButton=el('coverLookup');
    if (!options.length) {
      lookup=null;
      info.textContent=(incomplete ? 'Nie udało się sprawdzić wszystkich źródeł.' : 'Brak okładki dla tego ISBN.')+
        ' Możesz zrobić zdjęcie, wybrać plik lub zapisać bez okładki.';
      lookupButton.textContent='Spróbuj ponownie';
      return;
    }
    lookupButton.textContent='Pomiń okładkę';
    function choose(option) {
      changed();
      candidate={code,...option};
      source=option.url;
      [...list.children].forEach((button,i)=>button.setAttribute('aria-pressed',String(options[i]===option)));
      info.textContent=(option.jpeg ? 'Okładka z Open Library trafi na Twój Dysk.' :
        'Google Books · Zapiszemy tylko link. Podgląd wymaga internetu.')+
        (incomplete ? ' Drugie źródło jest niedostępne.' : '');
      const actions=el('onlineActions');
      const big=action('Powiększ',()=>openViewer(list.querySelector('[aria-pressed=true] img'),el('titleInput').value || code));
      actions.replaceChildren(big,link(option.name,option.jpeg?'https://openlibrary.org/isbn/'+code:googlePage(option.url)));
    }
    for (const option of options) {
      if (option.jpeg) {
        option.url=URL.createObjectURL(option.jpeg);
        choiceUrls.push(option.url);
      }
      const button=action('',()=>{ if (button.getAttribute('aria-pressed')!=='true') choose(option); });
      const img=document.createElement('img');
      img.alt='Okładka z '+option.name;
      img.className='bookCover';
      img.referrerPolicy='no-referrer';
      img.src=option.url;
      const label=document.createElement('span');
      label.textContent=option.name;
      const size=document.createElement('small');
      size.textContent=option.w+' × '+option.h+' px';
      button.append(img,label,size);
      list.append(button);
    }
    choose(options[0]);
  }
  async function fetchCover(code,signal) {
    const numbers=isbnNumbers(code);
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
        return {name:'Open Library',jpeg,w:bitmap.width,h:bitmap.height};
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
    const record=googleRecord(code,controller.signal).catch(()=>undefined);
    const result=Promise.all([
      fetchCover(code,controller.signal).catch(()=>undefined),
      googleCover(record,controller.signal).catch(()=>undefined)
    ]).finally(()=>clearTimeout(timeout));
    lookup={code,controller,result,record};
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
    el('onlineActions').replaceChildren();
    for (const url of choiceUrls.splice(0)) URL.revokeObjectURL(url);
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
    el('onlineInfo').textContent='Szukam okładek w Open Library i Google Books…';
    debounce=setTimeout(async()=>{
      const results=await prepare(code);
      if (current!==generation || !pending || code!==isbn13(el('isbn').value)) return;
      pending=false;
      showChoices(code,results || [undefined]);
    },delay);
  }
  function syncButton() {
    const code=isbn13(el('isbn').value);
    const links=el('catalogLinks');
    links.hidden=el('isbnRow').hidden || !code;
    links.replaceChildren();
    if (!links.hidden) links.append('Sprawdź ISBN '+code+' w serwisach ',
      link('W.bibliotece.pl','https://w.bibliotece.pl/search/?q='+code),' · ',
      link('Lubimyczytać.pl','https://lubimyczytac.pl/szukaj/ksiazki?phrase='+code));
    el('coverLookup').hidden=links.hidden ||
      !!(original?.cover || original?.thumbnail || removed || (source && !candidate));
  }
  function changed() {
    draftId=undefined;
    uploaded=null;
  }
  function reset(book) {
    generation++;
    if (source?.startsWith("blob:") && !candidate) URL.revokeObjectURL(source);
    stopLookup();
    changed();
    original=book;
    removed=false;
    editor?.reset();
    source=null;
    el('framing').dispatchEvent(new Event('cover-reset'));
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
    if (file) return attach(file);
  }
  async function attach(file) {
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
      const {coverPerspective}=await import('./cover-perspective.js?v=22');
      if (current!==generation) return;
      editor ||= coverPerspective(el('framing'),changed);
      lastItem=el('mediaType').value==='Inne';
      editor.load(source,lastItem);
      el('coverInfo').textContent='Po zapisaniu zdjęcie trafi do folderu „'+coverPath+'” na Dysku Google.'+
        (driveId.test(original?.cover)?' Poprzednie zdjęcie trafi do kosza, jeśli nie jest używane przez inną pozycję.':'');
    } catch {
      if (current===generation) el('coverInfo').textContent='Nie udało się otworzyć edytora. Wybierz zdjęcie ponownie lub cofnij zmianę.';
    }
  }
  function init() {
    openViewer=initViewer();
    el('isbn').addEventListener('input',()=>isbnChanged(450));
    el('mediaType').addEventListener('change',()=>{
      const item=el('mediaType').value==='Inne';
      if (el('isbnRow').hidden && (pending || candidate)) reset(original);
      else if (editor && source && !candidate && (item || lastItem)) {
        changed();
        editor.load(source,item);
      }
      lastItem=item;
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
      el('coverInfo').textContent='Po zapisie zdjęcie zniknie z pozycji. Plik pozostanie na Dysku.';
    };
  }
  async function uploadQueued(parent,book,jpeg) {
    const id=await findFile(parent,'queueId',book.id,'image/jpeg');
    return id ? driveLink(id) : saveImage(parent,book,jpeg,null,book.id);
  }
  async function apply(book,local=false) {
    if (!removed && !source) return;
    if (source && !uploaded) {
      if (candidate && candidate.code!==isbn13(book.isbn)) throw Error('Sprawdź numer ISBN okładki.');
      if (candidate && !candidate.jpeg) {
        book.cover=candidate.url;
        book.thumbnail='';
        return;
      }
      if (!candidate && !editor) throw Error('Poczekaj na podgląd okładki lub cofnij zmianę.');
      const jpeg=candidate?.jpeg || await editor.jpeg();
      if (local) return jpeg;
      uploaded=await saveImage(await coverFolder(),book,jpeg);
    }
    book.cover=removed ? '' : uploaded;
    book.thumbnail='';
  }
  // Only application-created links are eligible. Count alternate Drive links
  // from CSV as references as well, even if they cannot be trashed here.
  function usedBy(books,id) {
    return books.some(({cover})=>{
      if (privateId.exec(cover)?.[1]===id) return true;
      if (!cover) return false;
      try {
        const url=new URL(cover);
        return ['drive.google.com','drive.usercontent.google.com','docs.google.com'].includes(url.hostname) &&
          (url.searchParams.get('id')===id || url.pathname.split('/').includes(id));
      } catch {return false;}
    });
  }
  function photoKind(book,books) {
    const id=driveId.exec(book.cover)?.[1];
    if (!id) return privateId.test(book.cover)?'legacy':'external';
    return usedBy(books.filter(b=>b.id!==book.id),id)?'shared':'drive';
  }
  async function trashUnused(cover,confirmed) {
    const id=driveId.exec(cover)?.[1];
    if (!id) return privateId.test(cover)?'Starsze zdjęcie w ukrytych danych aplikacji pozostaje na Dysku.':'';
    const shared='Zachowano zdjęcie używane przez inną pozycję.';
    if (usedBy(confirmed.books,id)) return shared;
    if (!canWriteCovers) throw Error('Brak dostępu do plików na Dysku.');
    async function metadata(key) {
      const fields='id,mimeType,parents,ownedByMe,shared,trashed,appProperties,capabilities(canTrash)';
      return (await request(base+'/'+encodeURIComponent(key)+'?fields='+fields)).json();
    }
    const file=await metadata(id);
    if (file.trashed) return 'Zdjęcie jest już w koszu.';
    const keep='Zachowano plik. Do kosza mogą trafić tylko prywatne zdjęcia z folderu okładek tej aplikacji.';
    if (file.id!==id || file.mimeType!=='image/jpeg' || !file.ownedByMe || file.shared!==false ||
        !file.capabilities?.canTrash || file.parents?.length!==1) return keep;
    const directory=await metadata(file.parents[0]);
    if (directory.id!==file.parents[0] || directory.mimeType!==folderType || directory.trashed ||
        directory.appProperties?.libraryFolder!=='covers' || !directory.ownedByMe || directory.shared!==false) return keep;
    const latest=await read();
    if (!confirmed.id || latest.id!==confirmed.id) throw Error('Zmieniono plik katalogu.');
    if (usedBy(latest.books,id)) return shared;
    const result=await (await request(base+'/'+id+'?fields=id,trashed',{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({trashed:true})
    })).json();
    if (result.id!==id || result.trashed!==true) throw Error('Dysk nie potwierdził przeniesienia zdjęcia.');
    cache.delete(id);
    return 'Zdjęcie przeniesiono do kosza na Dysku.';
  }
  function savedPhotoId() {
    if (removed || source) return null;
    return privateId.exec(original?.cover)?.[1] || driveId.exec(original?.cover)?.[1];
  }
  return {init,attach,coverFolder,uploadQueued,photoKind,trashUnused,
    hasPhoto:()=>Boolean((source && !candidate && editor) || savedPhotoId()),
    itemPhoto:()=>savedPhotoId()?load(savedPhotoId()):editor?.jpeg(),
    currentPhoto:()=>source && !candidate && editor ? editor.jpeg() : null,
    hasCover:()=>Boolean(source || original?.cover || original?.thumbnail),
    editionRecord,isbnChanged,syncButton,isPending:()=>pending,reset,show,clear,apply,addLink,updatePanel,logout(){
    cache.clear();
    el('folderLink').hidden=true;
    el('folderLink').removeAttribute('href');
  }};
})();
