'use strict';
// Only new records are queued. Edits continue to use the online revision check.
outbox=(()=>{
  const dbName='baza-ksiazek-test-queue-v1';
  let channel;
  try { channel=new BroadcastChannel(dbName); } catch { /* Refresh on tab focus instead. */ }
  const photoErrors=new Map();
  let database,owner='',rows=[],running,timer,retryAt=0,failures=0,error='',generation=0;
  let unavailable='',other=0,completed=0;
  function openDB() {
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open(dbName,1);
      req.onupgradeneeded=()=>{
        req.result.createObjectStore('entries',{keyPath:'id'}).createIndex('owner','owner');
        req.result.createObjectStore('photos');
      };
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
  }
  // Wait for commit, including the JPEG, before allowing the form to reset.
  async function transaction(write,operation) {
    const db=await (database ||= openDB());
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(['entries','photos'],write?'readwrite':'readonly',{durability:'strict'});
      let result;
      tx.oncomplete=()=>resolve(result?.result);
      tx.onabort=()=>reject(tx.error || Error('Nie udało się zapisać kolejki.'));
      try {result=operation(tx.objectStore('entries'),tx.objectStore('photos'));}
      catch(e){tx.abort();reject(e);}
    });
  }
  function display() {
    const n=rows.length;
    const warning=unavailable || (n && !token ? 'Połącz ponownie to samo konto Google.' :
      n && !navigator.onLine ? 'Brak internetu. Wysyłka wznowi się po odzyskaniu połączenia.' : error ||
      (rows.some(r=>r.blocked || photoErrors.has(r.id))?'Sprawdź pozycje oczekujące poniżej.':''));
    const state=n ? (running?'Synchronizacja w toku':'Na urządzeniu')+' · oczekuje '+n :
      completed?'Zapisano na Dysku · '+completed+' w tej sesji':'';
    const note=other ? (owner?'Na innym koncie':'Na tym urządzeniu')+' oczekuje '+other+' wpisów. Połącz właściwe konto Google.' : '';
    el('syncPanel').hidden=!(state || warning || note);
    el('syncPanel').classList.toggle('warning',Boolean(warning || note));
    el('syncState').textContent=state;
    el('syncError').hidden=!warning && !note;
    el('syncError').textContent=[warning,note].filter(Boolean).join(' ');
    el('syncNow').hidden=!n || !token || !navigator.onLine || Boolean(running) || rows.every(r=>r.blocked);
    el('syncNow').disabled=busy;
    el('syncNow').textContent=warning?'Ponów':'Synchronizuj';
    el('syncDetails').hidden=!n;
    el('scanSync').hidden=!n;
    el('scanSync').textContent='Oczekuje na zapis na Dysku · '+n+(warning?' — '+warning:'');
    el('syncList').replaceChildren(...rows.map(row=>{
      const li=document.createElement('li');
      const book=followLocation(row.book,nodeMap);
      const path=[book.placeId,book.locationId].map(id=>nodeMap.get(id)?.name).filter(Boolean).join(' / ') || row.location;
      li.textContent=row.book.title+(path?' · '+path:'')+(row.photo?' · zdjęcie':'');
      if (photoErrors.has(row.id)) li.append(' — '+photoErrors.get(row.id).message);
      if (row.blocked) {
        li.append(' — '+row.blocked);
        if (row.missing && !running && !busy) li.append(action('Zapisz bez lokalizacji',()=>detach(row)));
      }
      return li;
    }));
  }
  async function reload() {
    const key=owner,stamp=++generation;
    const [all,list]=await Promise.all([
      transaction(false,s=>s.count()),
      key?transaction(false,s=>s.index('owner').getAll(key)):[]
    ]);
    if(stamp!==generation) return;
    rows=list.sort((a,b)=>a.time-b.time);
    other=Math.max(0,all-rows.length);
    display();
  }
  function disconnect() {
    clearTimeout(timer);
    generation++;
    owner='';completed=failures=retryAt=0;
    photoErrors.clear();
    other+=rows.length;rows=[];error=unavailable='';
    display();
  }
  async function connect(client) {
    try {
      const about=await (await request('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)')).json();
      if (!about.user?.permissionId) throw Error();
      owner=client+'/'+about.user.permissionId;
      await reload();
    } catch {
      owner='';
      unavailable='Kolejka lokalna niedostępna. Nowe pozycje wymagają bezpośredniego zapisu na Dysku. Spróbuj ponownie połączyć konto.';
      display();
    }
  }
  function notify(){channel?.postMessage('changed');}
  async function add(book,jpeg,fileId) {
    const entry={owner,id:book.id,book,fileId,time:Date.now(),photo:Boolean(jpeg),
      location:[book.placeId,book.locationId].map(id=>nodeMap.get(id)?.name).filter(Boolean).join(' / ')};
    try {
      await transaction(true,(s,p)=>{
        s.add(entry);
        if (jpeg) p.add(jpeg,entry.id);
      });
    } catch(e) {
      throw Error(e.name==='QuotaExceededError'?'Brak miejsca na urządzeniu. Zwolnij miejsce bez usuwania danych przeglądarki.':
        'Nie udało się zapisać lokalnie. Formularz pozostał otwarty. Sprawdź wolne miejsce i dostęp do pamięci przeglądarki.');
    }
    // A failure to repaint must never turn a committed entry into a second draft.
    rows.push(entry);
    notify();
    if (rows.length===1 && navigator.storage?.persist) {
      try {navigator.storage.persist().catch(()=>{});} catch { /* Best effort only. */ }
    }
    await reload().catch(()=>display());
  }
  async function removeConfirmed(list) {
    if (!list.length) return;
    await transaction(true,(s,p)=>{
      for(const row of list){s.delete(row.id);p.delete(row.id);}
    });
    completed+=list.length;
    notify();
  }
  const locked=fn=>navigator.locks?navigator.locks.request(dbName+'/'+owner,fn):fn();
  async function detach(row) {
    if (busy || running || !owner || !confirm('Zapisać „'+row.book.title+'” bez miejsca i lokalizacji?')) return;
    try {
      await locked(async()=>{
        const saved=await transaction(false,s=>s.get(row.id));
        if (!saved?.missing || saved.owner!==owner) return;
        saved.book.placeId=saved.book.locationId=saved.location=saved.blocked='';
        saved.missing=false;
        await transaction(true,s=>s.put(saved));
        notify();
      });
      await reload();retry();
    } catch(e){failed(e);}
  }
  function due(row) {return photoErrors.get(row.id)?.after || 0;}
  async function flush() {
    await reload();
    const batch=rows.filter(r=>!r.blocked && due(r)<=Date.now()).slice(0,10);
    if (!batch.length || !token) return;
    const current=await read();
    const nodes=new Map(current.nodes.map(n=>[n.id,n]));
    const known=new Map(current.books.map(b=>[b.id,b]));
    const deleted=new Set(current.deletedBooks?.map(d=>d.id));
    const confirmed=[],pending=[];
    let folder;
    for (const row of batch) {
      const b=followLocation(row.book,nodes),existing=known.get(row.id);
      if (row.fileId && row.fileId!==current.id) row.blocked='Plik katalogu zmienił się. Sprawdź Dysk.';
      else if (deleted.has(row.id)) {
        // Another device deleted a committed entry before this tab saw its receipt.
        confirmed.push(row);continue;
      }
      else if(existing) {
        if (existing.changeId===b.changeId || existing.revision>b.revision) {
          confirmed.push(row);continue;
        }
        row.blocked='Konflikt identyfikatora. Sprawdź katalog.';
      } else if ((b.placeId && !current.nodes.some(n=>n.id===b.placeId && !n.deleted)) ||
                 (b.locationId && !current.nodes.some(n=>n.id===b.locationId && n.parent===b.placeId && !n.deleted))) {
        row.blocked='Miejsce lub lokalizacja już nie istnieje.';
        row.missing=true;
      }
      if(row.blocked){await transaction(true,s=>s.put(row));notify();continue;}
      pending.push({...row,book:b});
    }
    await removeConfirmed(confirmed);
    if (confirmed.length) showCatalog(current);
    if (!pending.length) return;
    // Keep the photo until the catalogue itself is confirmed. Reuse an uploaded
    // file after a lost response by looking up its stable appProperties.queueId.
    const prepared=[];
    for(const row of pending) {
      const book={...row.book};
      if (row.photo) {
        try {
          const jpeg=await transaction(false,(_,p)=>p.get(row.id));
          if (!jpeg) throw Error('Brakuje zdjęcia.');
          folder ||= await covers.coverFolder();
          book.cover=await covers.uploadQueued(folder,book,jpeg);
          book.thumbnail='';
          photoErrors.delete(row.id);
        } catch(e) {
          if (!token || !navigator.onLine) throw e;
          photoErrors.set(row.id,{message:e.message,after:Date.now()+60000});
          continue;
        }
      }
      prepared.push(row);
      current.books.push(book);
    }
    if (!prepared.length) return;
    await uploadCatalog(current);
    const check=await read();
    const saved=new Map(check.books.map(b=>[b.id,b.changeId]));
    const done=prepared.filter(r=>saved.get(r.id)===r.book.changeId);
    await removeConfirmed(done);
    showCatalog(check);
    if(done.length!==prepared.length) throw Error('Dysk nie potwierdził całej partii. Ponowię zapis.');
    await cleanRevisions(current,check);
  }
  function failed(e) {
    error=e.message || 'Nie udało się zsynchronizować. Wpisy pozostają na urządzeniu.';
    retryAt=Date.now()+Math.min(120000,5000*2**Math.min(failures++,5));
    display();
  }
  function wake() {
    clearTimeout(timer);
    if(!owner || busy || running || !token || !navigator.onLine || !rows.some(r=>!r.blocked)) return;
    const next=rows.reduce((t,r)=>r.blocked?t:Math.min(t,due(r)),Infinity);
    timer=setTimeout(run,Math.max(0,Math.max(next,retryAt)-Date.now()));
  }
  function run() {
    if (busy || running || !owner || !token || !navigator.onLine) return;
    error='';
    running=locked(flush).then(()=>{failures=retryAt=0;}).catch(failed)
      .finally(async()=>{
        try {await reload();}catch(e){failed(e);}
        running=null;
        if (!rows.length && completed) {
          for (const id of ['status','saveInfo']) {
            if (el(id).textContent==='Zapisano na urządzeniu.') el(id).textContent='Zapisano na Dysku.';
          }
        }
        display();wake();
      });
    display();
  }
  function retry(){retryAt=0;photoErrors.clear();wake();}
  el('syncNow').onclick=retry;
  window.addEventListener('online',()=>{display();retry();});
  window.addEventListener('offline',display);
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden) reload().then(wake).catch(failed);
  });
  if(channel) channel.onmessage=()=>reload().then(wake).catch(failed);
  reload().catch(()=>{unavailable='Pamięć lokalna jest niedostępna.';display();});
  return {connect,disconnect,add,wake,display,idle:()=>running,get ready(){return Boolean(owner);},
    async uses(id){await reload();return rows.some(r=>followLocation(r.book,nodeMap).placeId===id || r.book.locationId===id);}};
})();
