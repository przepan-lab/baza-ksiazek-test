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
  function show(container,book) {
    const id=privateId.exec(book?.cover)?.[1] || driveId.exec(book?.cover)?.[1];
    if (!id && !book?.thumbnail) return;
    const img=document.createElement('img');
    img.className='bookCover';
    img.alt='Okładka';
    container.append(img);
    if (id) {
      img.dataset.id=id;
      observer.observe(img);
    } else {
      img.loading='lazy';
      img.src='data:image/jpeg;base64,'+book.thumbnail;
    }
  }
  function changed() {
    draftId=undefined;
    uploaded=null;
  }
  function reset(book) {
    generation++;
    changed();
    original=book;
    removed=false;
    editor?.reset();
    if (source) URL.revokeObjectURL(source);
    source=null;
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
    el('copyCovers').onclick=()=>task(copyEarlier);
    el('takeCover').onclick=()=>el('coverCamera').click();
    el('pickCover').onclick=()=>el('coverFile').click();
    for (const key of ['coverCamera','coverFile']) el(key).onchange=()=>select(el(key));
    el('undoCover').onclick=()=>reset(original);
    el('removeCover').onclick=()=>{
      reset(original);
      removed=true;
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
      if (!editor) throw Error('Poczekaj na podgląd okładki lub cofnij zmianę.');
      const jpeg=await editor.jpeg();
      uploaded=await saveImage(await coverFolder(),book,jpeg);
    }
    book.cover=removed ? '' : uploaded;
    book.thumbnail='';
  }
  return {init,reset,show,clear,apply,addLink,updatePanel,logout(){
    cache.clear();
    el('folderLink').hidden=true;
    el('folderLink').removeAttribute('href');
  }};
})();
