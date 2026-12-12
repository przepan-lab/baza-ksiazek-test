'use strict';
const covers = (() => {
  let editor, original, source, uploaded, removed, generation=0;
  const cache=new Map();
  const privateId=/^appdata:([a-zA-Z0-9_-]+)$/;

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
  function show(container,book) {
    const id=privateId.exec(book?.cover)?.[1];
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
      el('coverInfo').textContent='Zdjęcie trafi na Dysk po zapisaniu pozycji.';
    } catch {
      if (current===generation) el('coverInfo').textContent='Nie udało się otworzyć edytora. Wybierz zdjęcie ponownie lub cofnij zmianę.';
    }
  }
  function init() {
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
      const boundary=crypto.randomUUID();
      const metadata={name:'okladka-'+boundary+'.jpg',parents:['appDataFolder'],mimeType:'image/jpeg'};
      const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json\r\n\r\n',JSON.stringify(metadata),
        '\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n',jpeg,'\r\n--'+boundary+'--\r\n']);
      const response=await request(upload+'?uploadType=multipart&fields=id',{
        method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body
      });
      const {id}=await response.json();
      if (!id || !privateId.test('appdata:'+id)) throw Error('Dysk nie potwierdził zapisu okładki.');
      uploaded='appdata:'+id;
    }
    book.cover=removed ? '' : uploaded;
    book.thumbnail='';
  }
  return {init,reset,show,clear,apply,logout:()=>cache.clear()};
})();
