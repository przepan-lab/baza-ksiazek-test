'use strict';
const el = id => document.getElementById(id);
const base = 'https://www.googleapis.com/drive/v3/files';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const filename = 'baza-ksiazek-test-v1.json';
const catalogScope = 'https://www.googleapis.com/auth/drive.appdata';
const fileScope = 'https://www.googleapis.com/auth/drive.file';
const scope = catalogScope+' '+fileScope;
let canWriteCovers=false;
let token = '';
let sessionExpired=false;
let busy = false;
let draftId;
el('client').value = localStorage.getItem('test-client-id') || '590992447770-stslv1290o1e35eumq2rogql3199sjol.apps.googleusercontent.com';
el('settings').open = !el('client').value;
const tabs = [...document.querySelectorAll('nav [data-page]')];
function page(id) {
  for (const tab of tabs) {
    const active=tab.dataset.page===id;
    el(tab.dataset.page).hidden=!active;
    tab.setAttribute('aria-current',active?'page':'false');
  }
  window.scrollTo(0,0);
}
for (const tab of tabs) tab.onclick=()=>page(tab.dataset.page);
let saving=false;
function progressText(text) {
  el('saveInfo').textContent=text;
  el('status').textContent=text;
}


let outbox;
function saveCaption() {
  return !editing && outbox?.ready ? 'Zapisz i synchronizuj' : 'Zapisz na Dysku';
}
function controls() {
  el('refresh').disabled = !token || busy;
  el('save').disabled = busy || (!token && (Boolean(editing) || !outbox?.ready));
  if (el('endSeries').hidden) el('saveLabel').textContent=saveCaption();
  el('loginText').textContent = token?'Zmień konto':'Połącz z Google';
  el('login').classList.toggle('connected',Boolean(token));
  el('login').disabled = el('client').disabled = busy;
  el('editor').disabled = busy;
  el('backupTools').disabled = busy || !token;
  el('copyCovers').disabled = busy || !token || !canWriteCovers;
  el('placeTools').disabled = busy || !token;
  outbox?.display();
}

async function task(action,allowDuringSync=false) {
  if (busy) return;
  busy = true;
  controls();
  try {
    if (!allowDuringSync) await outbox?.idle();
    await action();
  }
  catch (error) { el('status').textContent = error.message; if(saving) el('saveInfo').textContent=error.message; }
  finally { saving=false; busy = false; controls(); outbox?.wake(); }
}

async function request(url, options = {}) {
  const headers = new Headers(options.headers);
  const sessionToken = token;
  if (!sessionToken) throw Error('Połącz ponownie konto Google.');
  headers.set('Authorization', 'Bearer ' + sessionToken);
  const stage = url.includes('/upload/') ? 'wysyłanie książki' :
    url.includes('/revisions') ? 'odczyt historii zapisów' : 'odczyt katalogu';
  let response;
  try {
    response = await fetch(url, {signal:AbortSignal.timeout?.(45000),...options, headers, cache:'no-store'});
  } catch {
    throw Error('Brak odpowiedzi Dysku Google (' + stage + '). Sprawdź połączenie i ponów próbę.');
  }
  if (response.status === 401) {
    if (sessionToken && token === sessionToken) {
      sessionExpired=true;
      token = '';
      controls();
      el('status').textContent = 'Sesja wygasła. Połącz się ponownie.';
    }
    throw Error('Sesja wygasła. Połącz się ponownie.');
  }
  if (response.status === 412) throw Error('Katalog zmienił się na innym urządzeniu. Ponów zapis.');
  if (!response.ok) {
    const error = Error('Dysk Google (' + stage + ') zwrócił błąd ' + response.status + '. Spróbuj ponownie.');
    error.status = response.status;
    throw error;
  }
  return response;
}

// Keep only immutable Drive revisions in memory, scoped to this login and file.
const revisionCache = new Map();
let cachedFileId;
async function read(retry = true) {
  const params = new URLSearchParams({spaces:'appDataFolder', q:"trashed = false and name = '" + filename + "'", fields:'nextPageToken,files(id,headRevisionId)',pageSize:'100'});
  const listing = await (await request(base + '?' + params)).json();
  if (listing.files.length > 1 || listing.nextPageToken) throw Error('Wykryto kilka plików testowych. Zapis wstrzymany.');
  const file = listing.files[0];
  if (file?.id !== cachedFileId) {
    revisionCache.clear();
    cachedFileId = file?.id;
  }
  if (!file) return {books:[],nodes:[],managed:[]};
  const {id,headRevisionId} = file;
  const pinned = [];
  let pageToken;
  do {
    const query = new URLSearchParams({fields:'nextPageToken,revisions(id,keepForever)', pageSize:'1000'});
    if (pageToken) query.set('pageToken',pageToken);
    const page = await (await request(base + '/' + id + '/revisions?' + query)).json();
    for (const rev of page.revisions || []) if (rev.keepForever) pinned.push(rev.id);
    pageToken = page.nextPageToken;
  } while (pageToken);
  const books = new Map(), deletions = new Map();
  const nodes = new Map();
  const managed = [];
  // Legacy files may have no pinned head or Drive may omit headRevisionId.
  if (!pinned.includes(headRevisionId)) {
    const head = await request(base + '/' + id + '?alt=media');
    mergeSnapshot(await head.json(),books,nodes,deletions);
  }
  for (const rev of pinned) {
    let snapshot = revisionCache.get(rev);
    if (!snapshot) {
      try {
        const response = await request(base + '/' + id + '/revisions/' + rev + '?alt=media');
        snapshot = await response.json();
      } catch (error) {
        if (error.status === 404 && retry) return read(false);
        throw error;
      }
    }
    mergeSnapshot(snapshot,books,nodes,deletions);
    if (snapshot.snapshotFormat === 4) managed.push(rev);
    revisionCache.set(rev,snapshot);
    if (revisionCache.size > 6) revisionCache.delete(revisionCache.keys().next().value);
  }
  for (const rev of revisionCache.keys()) if (!pinned.includes(rev)) revisionCache.delete(rev);
  // Compare after merging every revision. A deletion wins a simultaneous edit.
  for (const [key,marker] of deletions) {
    if ((books.get(key)?.revision || 0)>marker.revision) deletions.delete(key);
    else books.delete(key);
  }
  // The location's current parent wins even when book metadata came from
  // a different device or an older snapshot. Never mutate cached revisions.
  return {id,books:[...books.values()].map(b=>followLocation(b,nodes)),nodes:[...nodes.values()],deletedBooks:[...deletions.values()],managed};
}

function mergeSnapshot(data, books, nodes, deletions) {
  if (data.version !== 1 || !Array.isArray(data.books) || !data.books.every(b => b && typeof b.title === 'string' && typeof b.author === 'string' && typeof b.id === 'string')) throw Error('Nieprawidłowy format pliku testowego.');
  if (data.deletedBooks!==undefined) {
    if (!Array.isArray(data.deletedBooks) || !data.deletedBooks.every(d=>d && typeof d.id==='string' &&
        Number.isSafeInteger(d.revision) && d.revision>0 && typeof d.changeId==='string'))
      throw Error('Nie można odczytać historii usunięć.');
    mergeRecords(data.deletedBooks,deletions);
  }
  mergeRecords(data.books, books);
  mergeRecords(data.nodes || [], nodes);
}

function mergeRecords(records, books) {
  for (const book of records) {
    const old = books.get(book.id);
    if (!old || (book.revision || 0) > (old.revision || 0) ||
        (book.revision === old.revision && (book.changeId || '') > (old.changeId || ''))) books.set(book.id, book);
  }
}

const profiles = {
  "Książka": {
    "title": "Tytuł książki",
    "creator": "Autor",
    "add": "Dodaj autora",
    "fields": [
      "publisher"
    ],
    "isbn": true,
    "required": true
  },
  "Audiobook": {
    "title": "Tytuł audiobooka",
    "creator": "Autor",
    "add": "Dodaj autora",
    "fields": [
      "narrator",
      "duration"
    ],
    "isbn": true,
    "required": true
  },
  "Komiks": {
    "title": "Tytuł komiksu",
    "creator": "Autor / scenarzysta",
    "add": "Dodaj autora",
    "fields": [
      "artist",
      "volume"
    ],
    "isbn": true,
    "required": true
  },
  "Czasopismo": {
    "title": "Tytuł czasopisma",
    "creator": "Autor / redakcja",
    "add": "Dodaj autora lub redakcję",
    "fields": [
      "issue",
      "issn"
    ],
    "isbn": false,
    "required": false
  },
  "CD": {
    "title": "Tytuł albumu",
    "creator": "Wykonawca / zespół",
    "add": "Dodaj wykonawcę",
    "fields": [
      "label",
      "catalogNumber"
    ],
    "isbn": false,
    "required": false
  },
  "DVD": {
    "title": "Tytuł filmu lub nagrania",
    "creator": "Reżyser / twórca",
    "add": "Dodaj twórcę",
    "fields": [
      "duration",
      "edition"
    ],
    "isbn": false,
    "required": false
  },
  "Płyta winylowa": {
    "title": "Tytuł albumu",
    "creator": "Wykonawca / zespół",
    "add": "Dodaj wykonawcę",
    "fields": [
      "speed",
      "label",
      "catalogNumber"
    ],
    "isbn": false,
    "required": false
  },
  "Inne": {
    "title": "Nazwa przedmiotu",
    "creator": "Producent / marka",
    "add": "Dodaj twórcę",
    "fields": [
      "model", "description", "quantity", "condition", "format"
    ],
    "isbn": false,
    "required": false
  }
};
const itemFields = {
  model:{label:'Model',placeholder:'np. ICF-P26'},
  description:{label:'Opis przedmiotu',multiline:true,placeholder:'Wygląd, zasilanie, akcesoria…'},
  quantity:{label:'Liczba sztuk'},
  condition:{label:'Stan',options:['Sprawny','Uszkodzony','Do sprawdzenia','Nieznany']}
};
const fields = {
  ...itemFields,
  "publisher": {
    "label": "Wydawnictwo"
  },
  "narrator": {
    "label": "Lektor"
  },
  "duration": {
    "label": "Czas trwania",
    "placeholder": "np. 2 godz. 15 min"
  },
  "artist": {
    "label": "Rysunki",
    "placeholder": "Imię i nazwisko rysownika"
  },
  "volume": {
    "label": "Tom lub zeszyt"
  },
  "issue": {
    "label": "Numer wydania",
    "placeholder": "np. 3/2026"
  },
  "issn": {
    "label": "ISSN",
    "placeholder": "np. 1234-5679"
  },
  "label": {
    "label": "Wytwórnia"
  },
  "catalogNumber": {
    "label": "Numer katalogowy"
  },
  "edition": {
    "label": "Wersja wydania",
    "placeholder": "np. wydanie dwupłytowe"
  },
  "speed": {
    "label": "Prędkość obrotowa",
    "options": [
      "16⅔ obr./min",
      "33⅓ obr./min",
      "45 obr./min",
      "78 obr./min"
    ]
  },
  "format": {
    "label": "Rodzaj lub format",
    "placeholder": "np. mapa, kaseta"
  }
};
let editing, draftDirty=false;
for (const type of Object.keys(profiles)) el('mediaType').add(new Option(type,type));
for (const [key,spec] of Object.entries(fields)) {
  const label = document.createElement('label');
  const input = document.createElement(spec.options ? 'select' : spec.multiline ? 'textarea' : 'input');
  input.id = 'media-' + key;
  if (spec.options) {
    for (const option of ['', ...spec.options]) input.add(new Option(option,option));
  } else {
    if (key==='quantity') {
      input.type='number';
      input.min='1';
      input.max='999999999';
      input.step='1';
      input.required=true;
    } else input.maxLength = spec.multiline ? 10000 : 500;
    if (spec.multiline) input.rows=4;
    input.placeholder = spec.placeholder || '';
  }
  label.append(spec.label,input);
  el('specific').append(label);
}
function isbn13(value) {
  let s = String(value).replace(/[\s-]/g,'').toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    if ([...s].reduce((n,c,i)=>n+(c==='X'?10:Number(c))*(10-i),0)%11) return '';
    s='978'+s.slice(0,9);
  } else if (!/^97[89]\d{10}$/.test(s)) return '';
  const sum=[...s.slice(0,12)].reduce((n,c,i)=>n+Number(c)*(i%2?3:1),0);
  const normalized=s.slice(0,12)+(10-sum%10)%10;
  return s.length===12 || normalized===s ? normalized : '';
}
function authorNames(book) {
  const values=book?.authors?.length ? book.authors : [book?.author || ''];
  return values.flatMap(name=>name.split(/\r?\n/)).map(name=>name.trim()).filter(Boolean);
}
function enteredAuthors() {
  return [...document.querySelectorAll('#author, #coauthors input')]
    .map(i=>i.value.trim()).filter(Boolean);
}
function updateCredits() {
  const type=el('mediaType').value;
  const profile=profiles[type];
  const printed=profile.isbn || type==='Czasopismo';
  el('collectiveRow').hidden=!printed;
  el('editedRow').hidden=!printed || !el('collective').checked;
  el('addAuthor').hidden=type==='Inne';
  el('addAuthor').textContent='+ '+(profile.isbn?'Dodaj współautora':profile.add);
  el('creatorLabel').textContent=profile.creator+(el('editedRow').hidden?'':' (opcjonalnie)');
  [...el('coauthors').children].forEach((row,i)=>{
    const label=(profile.isbn?'Współautor':profile.creator)+' '+(i+2);
    row.firstChild.placeholder=label;
    row.firstChild.setAttribute('aria-label',label);
    row.lastChild.setAttribute('aria-label','Usuń pole „'+label+'”');
  });
}
function appendAuthor(value='') {
  const row=document.createElement('div'),input=document.createElement('input'),remove=document.createElement('button');
  row.className='creatorRow';
  input.value=value;
  remove.type='button';
  remove.textContent='×';
  remove.onclick=()=>{
    const focus=row.previousElementSibling?.firstChild || el('author');
    row.remove();
    updateCredits();
    el('coauthors').dispatchEvent(new Event('input',{bubbles:true}));
    focus.focus();
  };
  row.append(input,remove);
  el('coauthors').append(row);
  return input;
}
function fillAuthors(names) {
  el('author').value=names[0] || '';
  el('coauthors').replaceChildren();
  for (const name of names.slice(1)) appendAuthor(name);
  updateCredits();
}
el('addAuthor').onclick=()=>{
  const input=appendAuthor();
  updateCredits();
  input.focus();
};
el('collective').onchange=updateCredits;
function profileForm() {
  const profile = profiles[el('mediaType').value];
  const item=el('mediaType').value==='Inne';
  updateCredits();
  el('photoLabel').textContent=item?'Zdjęcie przedmiotu':'Okładka';
  el('readLabel').textContent=item?'Rozpoznaj przedmiot z Gemini':'Rozpoznaj okładkę';
  el('removeCover').textContent=item?'Odłącz zdjęcie':'Odłącz okładkę';
  el('yearLabel').textContent=item?'Rok produkcji':'Rok wydania';
  el('more').querySelector('summary').textContent=item?'Dane przedmiotu i notatki':'Dane wydania i notatki';
  if (item) {
    el('more').open=true;
    if (!el('media-quantity').value) el('media-quantity').value='1';
  }
  el('titleLabel').textContent = profile.title;
  el('isbnRow').hidden = el('scanActions').hidden = !profile.isbn;
  covers.syncButton();
  el('seriesScan').hidden = Boolean(editing);
  for (const key of Object.keys(fields)) {
    const input=el('media-'+key);
    input.disabled=input.parentElement.hidden=!profile.fields.includes(key);
  }
}
el('mediaType').onchange = () => {
  profileForm();
  if (el('mediaType').value==='Inne' && typeof seriesActive!=='undefined' && seriesActive) setSeries(false);
};
function openForm(book) {
  document.dispatchEvent(new Event('book-form-reset'));
  editing = book;
  draftDirty=false;
  draftId = undefined;
  const repeat=el('repeat').checked;
  el('form').reset();
  fillAuthors(authorNames(book));
  el('collective').checked=Boolean(book?.collective);
  el('editorName').value=book?.editorName || '';
  el('repeat').checked=repeat;
  el('repeatRow').hidden=Boolean(book);
  el('saveInfo').textContent='';
  covers.reset(book);
  fillLocation(book?.placeId || '',book?.locationId || '');
  el('heading').textContent = book ? 'Edytuj pozycję' : 'Dodaj pozycję';
  el('cancel').hidden = !book;
  if (book) {
    el('titleInput').value = book.title;
    el('mediaType').value = book.mediaType || 'Książka';
    for (const key of ['isbn','year','category','notes']) el(key).value = book[key] || '';
    for (const key of Object.keys(fields)) el('media-'+key).value = book.mediaDetails?.[key] || '';
  }
  profileForm();
  el('more').open = Boolean(book);
  controls();
}
el('cancel').onclick = () => {openForm();page('collection');};
profileForm();
let visibleLimit=50;
el('loadMore').onclick=()=>{
  visibleLimit+=50;
  render(catalog.books,true);
};
function render(books,more=false) {
  if (!more) visibleLimit=50;
  let matches=0;
  covers.clear(el('books'));
  el('books').replaceChildren();

  const terms = fold(el('search').value).split(/\s+/).filter(Boolean);
  for (const book of [...books].reverse()) {
    const filter = el('filter').value;
    if (filter === 'unassigned' ? nodeMap.has(book.locationId) : filter && filter !== book.placeId && filter !== book.locationId) continue;
    const place = nodeMap.get(book.placeId)?.name || '';
    const location = nodeMap.get(book.locationId)?.name || '';
    const credit=book.collective ? ['Praca zbiorowa',book.editorName && 'red. '+book.editorName].filter(Boolean).join(' · ') : book.author;
    const haystack = fold([book.title,credit,book.author,book.category,book.year,book.isbn,book.isbn?.replace(/[- ]/g,''),book.notes,
      book.mediaType || 'Książka',...Object.values(book.mediaDetails || {}),place,location].join(' '));
    if (!terms.every(term => haystack.includes(term))) continue;
    if (++matches>visibleLimit) continue;
    const row = document.createElement('li');
    const author = document.createElement('small');
    author.textContent = book.mediaType==='Inne' ?
      [book.author,book.mediaDetails?.model,book.mediaDetails?.quantity && book.mediaDetails.quantity+' szt.'].filter(Boolean).join(' · ') : credit;
    const card = document.createElement('details');
    const summary = document.createElement('summary');
    covers.show(summary,book);
    const info=document.createElement('div');
    info.append(book.title,author);
    const where=document.createElement('small');
    where.className='where';
    where.textContent=[place,location].filter(Boolean).join(' / ');
    info.append(where);
    if (!summary.children.length) {
      const initial=document.createElement('span');
      initial.className='initial';
      initial.setAttribute('aria-hidden','true');
      initial.textContent=Array.from(book.title.trim())[0]?.toLocaleUpperCase('pl') || '–';
      summary.append(initial);
    }
    summary.append(info);
    card.append(summary);
    covers.addLink(card,book);
    const type = book.mediaType || 'Książka';
    const values = [['Autorzy',book.collective && book.author],['Miejsce',place],['Lokalizacja',location],['Typ nośnika',type],['ISBN',type==='Inne'?'':book.isbn],[type==='Inne'?'Rok produkcji':'Rok wydania',book.year],['Kategoria',book.category],
      ...profiles[type].fields.map(k => [fields[k].label,book.mediaDetails?.[k]]),['Notatki',book.notes]];
    for (const [label,value] of values) {
      if (!value) continue;
      const line = document.createElement('p');
      line.textContent = label + ': ' + value;
      line.style.whiteSpace='pre-wrap';
      card.append(line);
    }
    const edit = document.createElement('button');
    edit.textContent = 'Edytuj';
    edit.onclick = () => {
      if (busy) return;
      if ((editing || el('titleInput').value || el('author').value || covers.hasPhoto() || draftDirty) &&
          !confirm('Otworzyć pozycję do edycji i odrzucić niezapisane zmiany w formularzu?')) return;
      page('entry');
      openForm(book);
      el('heading').scrollIntoView();
      el('titleInput').focus();
    };
    const actions=document.createElement('div');
    actions.className='bookActions';
    const remove=action('Usuń',()=>askRemoval(book,place,location));
    remove.className='danger';
    actions.append(edit,remove);
    card.append(actions);
    row.append(card);
    el('books').append(row);
  }
  el('count').textContent=matches===books.length?String(matches):matches+' / '+books.length;
  el('loadMore').hidden=matches<=visibleLimit;
  el('empty').textContent = el('books').children.length ? '' : books.length ? 'Brak pasujących pozycji.' : 'Katalog jest pusty.';
}
async function refresh() {
  showCatalog(await read());
  el('status').textContent = 'Lista aktualna.';
}
el('refresh').onclick = () => task(refresh);
el('login').onclick = () => task(async () => {
  const client = el('client').value.trim();
  if (!client.endsWith('.apps.googleusercontent.com')) {
    page('options');
    el('settings').open = true;
    throw Error('Wpisz identyfikator klienta Google OAuth.');
  }
  if (!window.google?.accounts?.oauth2) throw Error('Logowanie Google jest chwilowo niedostępne. Odśwież stronę.');
  const previousSession=Boolean(token || sessionExpired || editing);
  if (previousSession && (editing || draftDirty || covers.hasPhoto() || el('titleInput').value) &&
      !confirm('Po zalogowaniu formularz zostanie wyczyszczony. Kontynuować?')) return;
  const nextToken = await new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({client_id:client,scope,
      callback:r => {
        const scopes=(r.scope || '').split(/\s+/);
        if (!r.access_token || !scopes.includes(catalogScope))
          return reject(Error('Aby otworzyć katalog, zezwól na dostęp do danych aplikacji na Dysku Google.'));
        resolve({value:r.access_token,covers:scopes.includes(fileScope)});
      },
      error_callback:() => reject(Error('Logowanie przerwane.'))
    }).requestAccessToken({prompt:'select_account'});
  });
  await outbox.idle();
  localStorage.setItem('test-client-id', client);
  clearCleanup();
  outbox.disconnect();
  token=nextToken.value;
  canWriteCovers=nextToken.covers;
  sessionExpired=false;
  revisionCache.clear();
  cachedFileId = undefined;
  coverAI.logout();
  covers.logout();
  resetBackups();
  if (previousSession) openForm();
  showCatalog({books:[],nodes:[]});
  el('empty').textContent = '';
  draftId = undefined;
  el('settings').open = false;
  await refresh();
  await outbox.connect(client);
},true);
el('form').oninput = event => {
  draftId=undefined;
  if (!['repeat','place','location','mediaType'].includes(event.target.id)) draftDirty=true;
  el('saveInfo').textContent='';
};
el('form').onsubmit = event => {
  event.preventDefault();
  if (seriesActive && !covers.hasPhoto()) {
    progressText('Dodaj zdjęcie okładki, aby zapisać tę pozycję w serii.');
    el('takeCover').focus();
    return;
  }
  if (covers.isPending()) {
    el('status').textContent='Poczekaj na podgląd lub pomiń pobieranie okładki.';
    el('coverLookup').focus();
    return;
  }
  const local=!editing && outbox.ready;
  task(async () => {
    saving=true;
    progressText(local?'Zapisuję na urządzeniu…':'Sprawdzam katalog…');
    const title = el('titleInput').value.trim();
    if (!title) throw Error(el('mediaType').value==='Inne'?'Wpisz nazwę przedmiotu.':'Wpisz tytuł książki.');
    draftId ||= crypto.randomUUID();
    const current = local ? catalog : await read();
    const id = editing?.id || draftId;
    const existing = current.books.find(book => book.id === id);
    const needsUpload = existing?.changeId !== draftId;
    if (needsUpload) {
      if (editing && (!existing || existing.changeId !== editing.changeId)) {
        showCatalog(current);
        throw Error('Ta pozycja zmieniła się na innym urządzeniu. Otwórz ponownie jej kartę do edycji.');
      }
      const authors=enteredAuthors();
      const collective=!el('editedRow').hidden;
      const editorName=collective ? el('editorName').value.trim() : '';
      const mediaDetails = {...existing?.mediaDetails};
      for (const key of profiles[el('mediaType').value].fields) mediaDetails[key] = el('media-'+key).value.trim();
      const locationId = el('location').value;
      const placeId = current.nodes.find(n=>n.id===locationId && !n.deleted)?.parent || el('place').value;
      if ((placeId && !current.nodes.some(n => !n.deleted && n.id === placeId)) ||
          (locationId && !current.nodes.some(n => !n.deleted && n.id === locationId && n.parent === placeId)))
        throw Error('Lokalizacja zmieniła się. Odśwież katalog i wybierz ją ponownie.');
      const book = {...existing,id,title,authors,collective,editorName,placeId,locationId,author:authors.join(', '),mediaType:el('mediaType').value,
        mediaDetails,revision:(existing?.revision || 0)+1,changeId:draftId};
      for (const key of ['isbn','year','category','notes']) book[key] = el(key).value.trim();
      if (book.mediaType==='Inne' && !existing?.isbn) book.isbn='';
      if (local) {
        const jpeg=await covers.apply(book,true);
        await outbox.add(book,jpeg,current.id);
      } else {
        progressText('Zapisuję na Dysku…');
        await covers.apply(book);
        if (existing) current.books[current.books.indexOf(existing)] = book;
        else current.books.push(book);
        await uploadCatalog(current);
      }
    }
    let cleanup='';
    if (!local) {
      progressText('Potwierdzam zapis…');
      const confirmed = await read();
      if (!confirmed.books.some(book => book.id === id && book.changeId === draftId)) throw Error('Dysk nie potwierdził wpisu. Ponów zapis.');
      showCatalog(confirmed);
      const saved=confirmed.books.find(b=>b.id===id);
      if (editing?.cover && saved.cover && editing.cover!==saved.cover) {
        cleanup=await cleanPhoto(editing,confirmed);
      }
      if (needsUpload) await cleanRevisions(current,confirmed);
    }
    const series = seriesActive, resumeCover=repeatCover;
    const keep=!editing && el('repeat').checked;
    const edited=Boolean(editing);
    const savedPlace = el('place').value, savedLocation = el('location').value, savedType = el('mediaType').value;
    openForm();
    if (series || keep) {
      el('mediaType').value = savedType;
      profileForm();
      fillLocation(savedPlace,savedLocation);
    }
    progressText(local?'Zapisano na urządzeniu.':('Zapisano na Dysku. '+cleanup).trim());
    if (el('entry').hidden) return;
    if (edited) {page('collection');return;}
    window.scrollTo(0,0);
    if (series) {
      startScan(true,resumeCover);
    } else if (matchMedia('(pointer:fine)').matches) el('titleInput').focus({preventScroll:true});
  },local);
};

async function uploadCatalog(current) {
      const body = JSON.stringify({version:1,snapshotFormat:4,books:current.books,nodes:current.nodes,deletedBooks:current.deletedBooks || []});
      if (current.id) {
        await request(upload + '/' + current.id + '?uploadType=media&keepRevisionForever=true',{
          method:'PATCH', headers:{'Content-Type':'application/json'}, body
        });
      } else {
        const boundary = crypto.randomUUID();
        const metadata = JSON.stringify({name:filename,parents:['appDataFolder'],mimeType:'application/json'});
        const parts = [metadata,body].map(s => '--' + boundary + '\r\nContent-Type: application/json\r\n\r\n' + s + '\r\n');
        await request(upload + '?uploadType=multipart&keepRevisionForever=true',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body:parts.join('')+'--'+boundary+'--'});
      }
}
async function cleanRevisions(current,confirmed) {
    // Retire only application-managed checkpoints incorporated by this upload.
    // Keep two generations for recovery. A failed cleanup is retried on later saves.
    if (current.id && current.managed.length > 2 &&
        confirmed.managed.some(id => !current.managed.includes(id))) {
      for (const rev of current.managed.slice(0,-2)) {
        await request(base + '/' + current.id + '/revisions/' + rev, {method:'DELETE'}).catch(() => {});
      }
    }
}

let catalog = {books:[], nodes:[]};
let nodeMap = new Map();
const fold = text => text.toLocaleLowerCase('pl').normalize('NFD').replace(/\p{M}/gu,'').replaceAll('ł','l');
function children(parent) {
  return [...nodeMap.values()].filter(n => n.parent === parent).sort((a,b) => a.name.localeCompare(b.name,'pl'));
}
function followLocation(book,nodes) {
  const location=nodes.get(book.locationId);
  if (!location?.parent || location.deleted || location.parent===book.placeId) return book;
  return {...book,placeId:location.parent};
}
function fillLocation(place,location) {
  place=nodeMap.get(location)?.parent || place;
  el('place').replaceChildren(new Option('Nie przypisano',''),...children('').map(n => new Option(n.name,n.id)));
  el('place').value = nodeMap.has(place) ? place : '';
  const options = el('place').value ? children(place) : [];
  el('location').replaceChildren(new Option('Nie przypisano',''),...options.map(n => new Option(n.name,n.id)));
  el('location').value = options.some(n => n.id === location) ? location : '';
  el('location').disabled = !place;
}
el('place').onchange = () => fillLocation(el('place').value,'');
function showCatalog(data) {
  catalog = data;
  el('categories').replaceChildren(...[...new Set(data.books.map(b => b.category).filter(Boolean))].sort().map(c => new Option(c,c)));
  covers.updatePanel(data.books);
  nodeMap = new Map(data.nodes.filter(n => !n.deleted).map(n => [n.id,n]));
  fillLocation(el('place').value,el('location').value);
  const oldFilter = el('filter').value;
  const filter = el('filter');
  filter.replaceChildren(new Option('Wszystkie miejsca',''),new Option('Bez lokalizacji','unassigned'));
  const expanded = new Set([...el('tree').querySelectorAll('details[open]')].map(e => e.dataset.id));
  el('tree').replaceChildren();
  for (const place of children('')) {
    const group = document.createElement('details');
    group.dataset.id = place.id;
    group.open = expanded.has(place.id);
    const title = document.createElement('summary');
    title.textContent = place.name;
    group.append(title);
    filter.add(new Option(place.name,place.id));
    const actions = document.createElement('div');
    actions.append(action('Dodaj lokalizację',() => changeNode(null,place.id)),...nodeActions(place));
    group.append(actions);
    for (const loc of children(place.id)) {
      filter.add(new Option(place.name+' / '+loc.name,loc.id));
      const row = document.createElement('div');
      row.className='locationRow';
      row.dataset.location=loc.id;
      const move=action('Przenieś',()=>askMove(loc,place));
      move.className='moveLocation';
      row.append(action(loc.name,() => {
        filter.value = loc.id;
        render(catalog.books);
        page('collection');
      }),move,...nodeActions(loc));
      group.append(row);
    }
    el('tree').append(group);
  }
  filter.value = nodeMap.has(oldFilter) || oldFilter === 'unassigned' ? oldFilter : '';
  render(data.books);
}
function action(text,fn) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.onclick = fn;
  return button;
}
function nodeActions(node) {
  return [action('Zmień nazwę',() => changeNode(node,node.parent)),action('Usuń',() => changeNode(node,node.parent,true))];
}
function changeNode(node,parent,remove=false) {
  const kind = parent ? 'lokalizacji' : 'miejsca';
  if (remove && !confirm('Usunąć „'+node.name+'”?')) return;
  const name = remove ? node.name : prompt('Nazwa '+kind,node?.name || '')?.trim();
  if (!name) return;
  task(async () => {
    const current = await read();
    const active = current.nodes.filter(n => !n.deleted);
    if (node && !active.some(n => n.id === node.id && n.changeId === node.changeId) ||
        parent && !active.some(n => n.id === parent)) throw Error('Lista miejsc zmieniła się. Odśwież katalog.');
    if (remove && await outbox.uses(node.id)) throw Error('Ta lokalizacja lub miejsce ma oczekujące wpisy. Najpierw zsynchronizuj kolejkę.');
    if (remove && (active.some(n => n.parent === node.id) ||
        current.books.some(b => b.placeId === node.id || b.locationId === node.id)))
      throw Error('Najpierw przenieś przypisane pozycje i usuń puste lokalizacje.');
    if (!remove && active.some(n => n.id !== node?.id && n.parent === parent && fold(n.name) === fold(name)))
      throw Error('Ta nazwa jest już używana.');
    const next = {id:node?.id || crypto.randomUUID(),parent,name,deleted:remove,revision:(node?.revision || 0)+1,changeId:crypto.randomUUID()};
    current.nodes = [...current.nodes.filter(n => n.id !== next.id),next];
    await uploadCatalog(current);
    const confirmed = await read();
    showCatalog(confirmed);
    if (!confirmed.nodes.some(n => n.changeId === next.changeId)) throw Error('Dysk nie potwierdził zmiany.');
    await cleanRevisions(current,confirmed);
    el('status').textContent = 'Zapisano na Dysku.';
  });
}
el('addPlace').onclick = () => changeNode(null,'');
el('search').oninput = el('filter').onchange = () => render(catalog.books);
covers.init();
showCatalog(catalog);

// Failed file operations are separate from successful catalogue changes.
// A retry always checks the current catalogue and file ownership again.
const cleanupQueue=new Map();
function displayCleanup() {
  const item=cleanupQueue.values().next().value;
  el('cleanupNotice').hidden=!item;
  el('cleanupText').textContent=item ?
    'Katalog zapisany. Nie potwierdzono przeniesienia zdjęcia „'+item.title+'” do kosza. '+item.reason+
    (cleanupQueue.size>1?' Oczekujące zdjęcia: '+cleanupQueue.size+'.':''):'';
}
function clearCleanup() {
  cleanupQueue.clear();
  displayCleanup();
}
async function cleanPhoto(book,confirmed) {
  try {
    const result=await covers.trashUnused(book.cover,confirmed);
    cleanupQueue.delete(book.cover);
    displayCleanup();
    return result;
  } catch(e) {
    cleanupQueue.set(book.cover,{title:book.title,cover:book.cover,file:confirmed.id,reason:e.message});
    displayCleanup();
    return 'Nie potwierdzono przeniesienia zdjęcia do kosza.';
  }
}
el('retryCleanup').onclick=()=>task(async()=>{
  const item=cleanupQueue.values().next().value;
  if (!item) return;
  const current=await read();
  if (!item.file || item.file!==current.id) throw Error('Plik katalogu się zmienił. Zachowano zdjęcie.');
  el('status').textContent=await cleanPhoto(item,current);
});
el('dismissCleanup').onclick=()=>{
  if (busy) return;
  cleanupQueue.delete(cleanupQueue.keys().next().value);
  displayCleanup();
};

const removeDialog=el('removeDialog');
let removal;
function askRemoval(book,place,location) {
  if (busy || !token) {
    el('status').textContent=busy?'Poczekaj na zakończenie zapisu.':'Połącz się z Google, aby usunąć pozycję.';
    return;
  }
  removal={book,file:catalog.id};
  const kind=covers.photoKind(book,catalog.books);
  el('removeItem').textContent=[book.title,book.author].filter(Boolean).join(' — ');
  el('removeWhere').textContent=[place,location].filter(Boolean).join(' / ') || 'Bez lokalizacji';
  el('trashRow').hidden=kind!=='drive';
  el('trashPhoto').checked=kind==='drive';
  el('removeHint').textContent={
    drive:'Zdjęcie używane przez inną pozycję pozostanie na Dysku.',
    shared:'Zdjęcie pozostanie na Dysku, bo korzysta z niego także inna pozycja.',
    legacy:'Starsze zdjęcie w ukrytych danych aplikacji pozostanie na Dysku.',
    external:book.cover?'Zewnętrzne zdjęcie pozostanie u źródła.':''
  }[kind]+(editing?.id===book.id?' Niezapisane zmiany w edycji tej pozycji zostaną odrzucone.':'');
  el('removeProgress').textContent='';
  removeDialog.showModal();
}
removeDialog.oncancel=e=>{if(busy)e.preventDefault();};
el('cancelRemoval').onclick=()=>removeDialog.close();
el('confirmRemoval').onclick=()=>{
  if (!removal || busy || !removeDialog.open) return;
  const {book,file}=removal,trash=el('trashPhoto').checked;
  el('cancelRemoval').disabled=el('confirmRemoval').disabled=el('trashPhoto').disabled=true;
  el('removeProgress').textContent='Sprawdzam pozycję na Dysku…';
  task(async()=>{
    const current=await read();
    const found=current.books.find(b=>b.id===book.id);
    if (!found || !file || file!==current.id || found.changeId!==book.changeId ||
        found.revision!==book.revision || found.cover!==book.cover) {
      showCatalog(current);
      throw Error('Pozycja została zmieniona lub usunięta. Sprawdź aktualny katalog.');
    }
    const marker={id:book.id,revision:(found.revision||0)+1,changeId:crypto.randomUUID()};
    current.books=current.books.filter(b=>b.id!==book.id);
    (current.deletedBooks ||= []).push(marker);
    el('removeProgress').textContent='Usuwam wpis z katalogu…';
    await uploadCatalog(current);
    const confirmed=await read();
    if (confirmed.id!==file || confirmed.books.some(b=>b.id===book.id) ||
        !confirmed.deletedBooks?.some(d=>d.id===book.id && d.changeId===marker.changeId))
      throw Error('Brak potwierdzenia usunięcia. Odśwież katalog. Zdjęcie pozostawiono na Dysku.');
    if (editing?.id===book.id) openForm();
    showCatalog(confirmed);
    let note='';
    if (trash) {
      el('removeProgress').textContent='Sprawdzam zdjęcie…';
      note=await cleanPhoto(found,confirmed);
    }
    await cleanRevisions(current,confirmed);
    el('status').textContent=('Usunięto pozycję „'+book.title+'”. '+note).trim();
  }).finally(()=>{
    el('cancelRemoval').disabled=el('confirmRemoval').disabled=el('trashPhoto').disabled=false;
    removal=null;
    removeDialog.close();
    el('status').scrollIntoView({block:'nearest'});
  });
};

const moveDialog=el('moveDialog');
let moving;
function locationTaken(nodes,parent,name,except) {
  return nodes.some(n=>!n.deleted && n.id!==except && n.parent===parent && fold(n.name)===fold(name));
}
function updateMove() {
  const parent=el('moveTo').value;
  const duplicate=Boolean(parent) && locationTaken(catalog.nodes,parent,moving.loc.name,moving.loc.id);
  el('renameRow').hidden=!duplicate;
  el('moveName').disabled=!duplicate;
  const name=duplicate ? el('moveName').value.trim() : moving.loc.name;
  el('confirmMove').disabled=!parent || !name || locationTaken(catalog.nodes,parent,name,moving.loc.id);
  el('moveHint').textContent=el('destinationRow').hidden?'Najpierw dodaj drugie miejsce w zakładce Miejsca.':
    duplicate?'W tym miejscu jest już taka lokalizacja. Podaj inną nazwę, aby zachować obie.':'';
}
function askMove(loc,place) {
  if(busy || !token) return;
  moving={loc,place,file:catalog.id,places:nodeMap};
  el('moveFrom').textContent=place.name+' / '+loc.name;
  const count=catalog.books.filter(b=>b.locationId===loc.id).length;
  el('moveCount').textContent='Pozycji w katalogu: '+count+'. Razem z lokalizacją przeniosą się wszystkie jej pozycje, także oczekujące na zapis.';
  const targets=children('').filter(p=>p.id!==place.id);
  el('moveTo').replaceChildren(new Option('Wybierz miejsce',''),...targets.map(p=>new Option(p.name,p.id)));
  el('destinationRow').hidden=!targets.length;
  if (targets.length===1) el('moveTo').value=targets[0].id;
  el('moveName').value=loc.name;
  updateMove();
  moveDialog.showModal();
}
el('moveTo').onchange=updateMove;
el('moveName').oninput=updateMove;
el('cancelMove').onclick=()=>moveDialog.close();
moveDialog.oncancel=e=>{if(busy)e.preventDefault();};
el('moveForm').onsubmit=event=>{
  event.preventDefault();
  if (busy || !moveDialog.open || el('confirmMove').disabled) return;
  const {loc,place,file}=moving;
  const target=moving.places.get(el('moveTo').value);
  const name=el('renameRow').hidden?loc.name:el('moveName').value.trim();
  if (!target || target.parent || target.id===place.id || !name) return;
  for (const control of el('moveForm').elements) control.disabled=true;
  el('moveHint').textContent='Przenoszę lokalizację…';
  let destination;
  task(async()=>{
    const current=await read();
    const unchanged=expected=>current.nodes.some(n=>n.id===expected.id && !n.deleted &&
      n.parent===expected.parent && n.name===expected.name && n.changeId===expected.changeId);
    if (!file || current.id!==file || ![loc,place,target].every(unchanged) ||
        locationTaken(current.nodes,target.id,name,loc.id)) {
      showCatalog(current);
      throw Error('Lista miejsc lub lokalizacji zmieniła się. Sprawdź ją i ponów przenoszenie.');
    }
    const next={...loc,name,parent:target.id,revision:(loc.revision||0)+1,changeId:crypto.randomUUID()};
    current.nodes=current.nodes.map(n=>n.id===loc.id?next:n);
    // Preserve each book ID and edit history. Only the location has a new revision.
    current.books=current.books.map(b=>b.locationId===loc.id?{...b,placeId:target.id}:b);
    await uploadCatalog(current);
    const confirmed=await read();
    showCatalog(confirmed);
    if (confirmed.id!==file || !confirmed.nodes.some(n=>n.id===loc.id && n.changeId===next.changeId && n.parent===target.id && !n.deleted) ||
        !confirmed.nodes.some(n=>n.id===target.id && !n.deleted && !n.parent) ||
        confirmed.books.some(b=>b.locationId===loc.id && b.placeId!==target.id))
      throw Error('Nie udało się potwierdzić przeniesienia. Odśwież katalog i sprawdź lokalizację.');
    await cleanRevisions(current,confirmed);
    destination=[...el('tree').querySelectorAll('details')].find(d=>d.dataset.id===target.id);
    if (destination) destination.open=true;
    el('status').textContent='Przeniesiono „'+name+'” do miejsca „'+target.name+'”.';
  }).finally(()=>{
    moveDialog.close();
    for (const control of el('moveForm').elements) control.disabled=false;
    const row=[...el('tree').querySelectorAll('.locationRow')].find(r=>r.dataset.location===loc.id);
    (destination && row ? row : el('status')).scrollIntoView({block:'nearest'});
  });
};
