'use strict';
const recordKey = 'Rekord (Baza książek v1)';
const authorKey = 'Autorzy (JSON)';
const imageKey = 'Miniatura JPEG (base64)';
const detailFields = Object.entries(fields);
const creditColumns=['Praca zbiorowa','Pod redakcją'];
const columns = [recordKey,'Miejsce','Lokalizacja','Tytuł',authorKey,...creditColumns,'Kategoria','Rok wydania','ISBN','Link do okładki','Typ nośnika','Notatki',
  ...detailFields.map(([,spec]) => spec.label),'ID pozycji','Dodano (ns)',imageKey,'SHA-256'];
const backupPrefix = 'Baza-ksiazek-kopia-';
let pendingRows;

async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),b => b.toString(16).padStart(2,'0')).join('');
}
function protect(value) {
  const s = String(value ?? '');
  return /^'|^\s*[=+@-]/.test(s) ? "'"+s : s;
}
async function encodeCatalog(current) {
  const rows = [];
  const nodes = new Map(current.nodes.filter(n => !n.deleted).map(n => [n.id,n]));
  const name = id => nodes.get(id)?.name || '';
  function add(record) { rows.push(columns.map(k => protect(record[k]))); }
  for (const n of nodes.values()) {
    add({[recordKey]:n.parent ? 'Lokalizacja' : 'Miejsce','Miejsce':n.parent ? name(n.parent) : n.name,'Lokalizacja':n.parent ? n.name : ''});
  }
  for (const b of current.books) {
    add({[recordKey]:'Pozycja','Tytuł':b.title,[authorKey]:JSON.stringify(authorNames(b)),
      'Praca zbiorowa':b.collective?'Tak':'','Pod redakcją':b.collective?b.editorName:'',
      'Typ nośnika':b.mediaType || 'Książka','Miejsce':name(b.placeId),'Lokalizacja':name(b.locationId),'ISBN':b.isbn,
      'Rok wydania':b.year,'Kategoria':b.category,'Notatki':b.notes,'Link do okładki':b.cover,'ID pozycji':b.id,
      'Dodano (ns)':b.createdNs || '0',[imageKey]:b.thumbnail,
      ...Object.fromEntries(detailFields.map(([key,spec]) => [spec.label,b.mediaDetails?.[key]]))});
  }
  const end = columns.map(() => '');
  end[0]='Koniec';
  end[end.length-1]=await digest(rows.map(r => JSON.stringify(r)+'\n').join(''));
  return '\uFEFF'+[columns,...rows,end].map(row => row.map(s => '"'+s.replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n';
}
function parseCsv(source) {
  const text = source.replace(/^\uFEFF/,'');
  const first = text.split(/[\r\n]/,1)[0];
  const delimiter = first.split(';').length > first.split(',').length ? ';' : ',';
  const rows = [];
  let row=[], value='', quoted=false, closed=false;
  for (let i=0;i<text.length;i++) {
    const char=text[i];
    if (quoted) {
      if (char !== '"') value+=char;
      else if (text[i+1] === '"') {value+='"'; i++;}
      else {quoted=false; closed=true;}
    } else if (char === delimiter || char === '\n' || char === '\r') {
      row.push(value); value=''; closed=false;
      if (char !== delimiter) {
        rows.push(row); row=[];
        if (char === '\r' && text[i+1] === '\n') i++;
      }
    } else if (char === '"' && !value && !closed) quoted=true;
    else if (closed || char === '"') throw Error('Niepoprawny cudzysłów w pliku CSV.');
    else value+=char;
  }
  if (quoted) throw Error('Niedomknięte pole CSV.');
  if (closed || value || row.length) rows.push([...row,value]);
  return rows;
}
async function decodeCatalog(source) {
  const [header,...rows]=parseCsv(source);
  if (!header) throw Error('Plik CSV jest pusty.');
  const full=header.includes(recordKey);
  if (full) {
    const added=Object.values(itemFields).map(spec=>spec.label);
    const previous=columns.filter(name=>!added.includes(name));
    const old=columns.filter(name=>!creditColumns.includes(name));
    if (![columns,previous,old,old.filter(name=>!added.includes(name))].some(layout=>JSON.stringify(header)===JSON.stringify(layout))) throw Error('Nieznany nagłówek kopii.');
    const end=rows.pop();
    if (end?.[0]!=='Koniec' || end.at(-1)!==await digest(rows.map(r=>JSON.stringify(r)+'\n').join('')))
      throw Error('Kopia jest niekompletna lub zmieniona. Sprawdź plik źródłowy.');
  } else {
    if (header.includes('Pudło')) header[header.indexOf('Pudło')]='Lokalizacja';
    if (!header.includes('Tytuł') || !header.includes('Autor')) throw Error('Brakuje kolumn Tytuł i Autor.');
  }
  if (new Set(header).size!==header.length) throw Error('Powtórzona kolumna CSV.');
  const items=[], occurrences=new Map(), ids=new Set();
  for (const [i,row] of rows.entries()) {
    if (!full && row.length===1 && !row[0]) continue;
    if (row.length!==header.length) throw Error('Niepoprawna liczba kolumn w rekordzie '+(i+2));
    const r=Object.fromEntries(header.map((k,j)=>[k,row[j].replace(full ? /^'(?='|\s*[=+@-])/ : /^'(?=\s*[=+@-])/,'')]));
    const kind=full ? r[recordKey] : 'Pozycja';
    const location=r.Lokalizacja?.trim() || '';
    const place=r.Miejsce?.trim() || (location ? 'Do przypisania' : '');
    if (kind==='Miejsce' && place || kind==='Lokalizacja' && location) {items.push({place,location});continue;}
    const mediaType=r['Typ nośnika'] || 'Książka';
    if (kind!=='Pozycja' || !r['Tytuł']?.trim() || !Object.hasOwn(profiles,mediaType)) throw Error('Niepoprawna pozycja w rekordzie '+(i+2));
    const authors=full ? JSON.parse(r[authorKey]) : r.Autor.split(/\r?\n/).filter(Boolean);
    if (!Array.isArray(authors) || !authors.every(a=>typeof a==='string')) throw Error('Niepoprawna lista autorów.');
    let id=r['ID pozycji'];
    if (!full) {
      const hash=await digest(JSON.stringify(Object.entries(r).sort()));
      const number=(occurrences.get(hash)||0)+1;
      occurrences.set(hash,number);
      id='csv-'+hash+'-'+number;
    }
    if (!id || ids.has(id)) throw Error('Brak lub powtórzenie ID pozycji.');
    ids.add(id);
    const collective=!!r['Pod redakcją'] || /^(tak|1|true)$/i.test(r['Praca zbiorowa']?.trim());
    items.push({place,location,book:{id,collective,editorName:r['Pod redakcją'] || '',title:r['Tytuł'],author:authors.join(', '),authors,mediaType,category:r.Kategoria || '',
      year:r['Rok wydania'] || '',isbn:r.ISBN || '',notes:r.Notatki || '',cover:r['Link do okładki'] || '',
      thumbnail:r[imageKey] || '',createdNs:r['Dodano (ns)'] || '0',
      mediaDetails:Object.fromEntries(detailFields.map(([k,spec])=>[k,r[spec.label] || '']))}});
  }
  return items;
}
function planImport(current,items) {
  const nodeKeys=new Map(current.nodes.filter(n=>!n.deleted).map(n=>[JSON.stringify([n.parent,n.name]),n.id]));
  const books=new Set(current.books.map(b=>b.id));
  const removed=new Map(current.deletedBooks?.map(d=>[d.id,d.revision]));
  const result={books:[],nodes:[],skipped:0,restored:0};
  function locate(parent,name) {
    if (!name) return '';
    const key=JSON.stringify([parent,name]);
    if (!nodeKeys.has(key)) {
      const id=crypto.randomUUID();
      nodeKeys.set(key,id);
      result.nodes.push({id,parent,name,revision:1,changeId:crypto.randomUUID()});
    }
    return nodeKeys.get(key);
  }
  for (const item of items) {
    if (item.book && books.has(item.book.id)) {result.skipped++;continue;}
    const placeId=locate('',item.place);
    const locationId=locate(placeId,item.location);
    if (item.book) {
      const book={...item.book,placeId,locationId};
      if (removed.has(book.id)) {
        result.restored++;
        book.revision=removed.get(book.id)+1;
        book.changeId=crypto.randomUUID();
      }
      result.books.push(book);
    }
  }
  return result;
}
function resetPreview() {
  pendingRows=null;
  el('importCsv').hidden=true;
  el('preview').textContent='';
}
function resetBackups() {
  resetPreview();
  el('csvFile').value='';
  el('backupChoice').hidden=el('previewBackup').hidden=true;
  el('backupSelect').replaceChildren();
}
async function preview(source) {
  const rows=await decodeCatalog(source);
  const plan=planImport(await read(),rows);
  pendingRows=rows;
  el('preview').textContent='Pozycje do dodania: '+plan.books.length+'. Nowe miejsca i lokalizacje: '+plan.nodes.length+'. Już obecne ID: '+plan.skipped+'.'+(plan.restored?' W tym wcześniej usunięte do przywrócenia: '+plan.restored+'.':'');
  el('importCsv').hidden=!plan.books.length && !plan.nodes.length;
}
el('csvFile').onchange=()=>task(async()=>{
  resetPreview();
  const file=el('csvFile').files[0];
  if (file) await preview(await file.text());
});
el('importCsv').onclick=()=>task(async()=>{
  if (!pendingRows) return;
  const current=await read();
  const plan=planImport(current,pendingRows);
  if (plan.restored && !confirm('Import przywróci usunięte pozycje ('+plan.restored+'). Zdjęcia z kosza trzeba przywrócić osobno na Dysku. Kontynuować?')) return;
  current.nodes.push(...plan.nodes);
  for (const b of plan.books) current.books.push(b);
  if (plan.nodes.length || plan.books.length) await uploadCatalog(current);
  const confirmed=await read();
  const ids=new Set(confirmed.books.map(b=>b.id));
  const nodeIds=new Set(confirmed.nodes.map(n=>n.id));
  if (plan.books.some(b=>!ids.has(b.id)) || plan.nodes.some(n=>!nodeIds.has(n.id))) throw Error('Dysk nie potwierdził całego importu.');
  showCatalog(confirmed);
  resetPreview();
  el('csvFile').value='';
  el('status').textContent='Import zakończony. Dodano pozycji: '+plan.books.length+'.';
  await cleanRevisions(current,confirmed);
});
const backupName=()=>backupPrefix+new Date().toISOString().replaceAll(':','-')+'.csv';
el('downloadCsv').onclick=()=>task(async()=>{
  const url=URL.createObjectURL(new Blob([await encodeCatalog(await read())],{type:'text/csv;charset=utf-8'}));
  const link=document.createElement('a');
  link.href=url;link.download=backupName();link.click();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
});
el('driveBackup').onclick=()=>task(async()=>{
  const body=await encodeCatalog(await read());
  const boundary=crypto.randomUUID();
  const meta=JSON.stringify({name:backupName(),parents:['appDataFolder'],mimeType:'text/csv'});
  await request(upload+'?uploadType=multipart',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},
    body:'--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+meta+'\r\n--'+boundary+'\r\nContent-Type: text/csv; charset=utf-8\r\n\r\n'+body+'\r\n--'+boundary+'--'});
  el('status').textContent='Zapisano osobną kopię CSV na Dysku.';
});
el('listBackups').onclick=()=>task(async()=>{
  resetPreview();
  const options=[];
  let pageToken;
  do {
    const params=new URLSearchParams({spaces:'appDataFolder',q:"trashed = false and mimeType = 'text/csv' and name contains '"+backupPrefix+"'",fields:'nextPageToken,files(id,name)',orderBy:'createdTime desc',pageSize:'100'});
    if (pageToken) params.set('pageToken',pageToken);
    const page=await (await request(base+'?'+params)).json();
    for (const f of page.files) options.push(new Option(f.name,f.id));
    pageToken=page.nextPageToken;
  } while (pageToken);
  el('backupSelect').replaceChildren(...options);
  el('backupChoice').hidden=el('previewBackup').hidden=!options.length;
  el('status').textContent=options.length ? 'Wybierz kopię do sprawdzenia.' : 'Brak kopii CSV na Dysku.';
});
el('backupSelect').onchange=resetPreview;
el('previewBackup').onclick=()=>task(async()=>{
  resetPreview();
  await preview(await (await request(base+'/'+encodeURIComponent(el('backupSelect').value)+'?alt=media')).text());
});
