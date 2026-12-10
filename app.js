'use strict';
const el = id => document.getElementById(id);
const base = 'https://www.googleapis.com/drive/v3/files';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const filename = 'baza-ksiazek-test-v1.json';
const scope = 'https://www.googleapis.com/auth/drive.appdata';
let token = '';
let busy = false;
let draftId;
el('client').value = localStorage.getItem('test-client-id') || '590992447770-stslv1290o1e35eumq2rogql3199sjol.apps.googleusercontent.com';
el('settings').open = !el('client').value;
document.querySelector('main > small').textContent = 'Wersja testowa 4';

function controls() {
  el('save').disabled = el('refresh').disabled = !token || busy;
  el('login').disabled = el('client').disabled = busy;
  el('titleInput').readOnly = el('author').readOnly = busy;
}

async function task(action) {
  if (busy) return;
  busy = true;
  controls();
  try { await action(); }
  catch (error) { el('status').textContent = error.message; }
  finally { busy = false; controls(); }
}

async function request(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + token);
  const stage = url.includes('/upload/') ? 'wysyłanie książki' :
    url.includes('/revisions') ? 'odczyt historii zapisów' : 'odczyt katalogu';
  let response;
  try {
    response = await fetch(url, {...options, headers, cache:'no-store'});
  } catch {
    throw Error('Brak odpowiedzi Dysku Google (' + stage + '). Sprawdź połączenie i ponów próbę.');
  }
  if (response.status === 401) {
    token = '';
    throw Error('Sesja wygasła. Połącz się ponownie.');
  }
  if (response.status === 412) throw Error('Katalog zmienił się na innym urządzeniu. Ponów zapis.');
  if (!response.ok) throw Error('Dysk Google (' + stage + ') zwrócił błąd ' + response.status + '. Spróbuj ponownie.');
  return response;
}

async function read() {
  const params = new URLSearchParams({spaces:'appDataFolder', q:"trashed = false and name = '" + filename + "'", fields:'nextPageToken,files(id)',pageSize:'100'});
  const listing = await (await request(base + '?' + params)).json();
  if (listing.files.length > 1 || listing.nextPageToken) throw Error('Wykryto kilka plików testowych. Zapis wstrzymany.');
  if (!listing.files.length) return {books:[]};
  const id = listing.files[0].id;
  const response = await request(base + '/' + id + '?alt=media');
  const data = await response.json();
  const books = new Map();
  mergeSnapshot(data, books);
  const managed = [];
  if (data.snapshotFormat === 4) {
    // Concurrent uploads create distinct, pinned revisions of the same file.
    // Read every pinned branch before folding its books into the next snapshot.
    let pageToken;
    do {
      const query = new URLSearchParams({fields:'nextPageToken,revisions(id,keepForever)', pageSize:'1000'});
      if (pageToken) query.set('pageToken', pageToken);
      const page = await (await request(base + '/' + id + '/revisions?' + query)).json();
      for (const rev of page.revisions || []) {
        if (!rev.keepForever) continue;
        const snapshot = await (await request(base + '/' + id + '/revisions/' + rev.id + '?alt=media')).json();
        mergeSnapshot(snapshot, books);
        if (snapshot.snapshotFormat === 4) managed.push(rev.id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  return {id, books:[...books.values()], managed};
}

function mergeSnapshot(data, books) {
  if (data.version !== 1 || !Array.isArray(data.books) || !data.books.every(b => b && typeof b.title === 'string' && typeof b.author === 'string' && typeof b.id === 'string')) throw Error('Nieprawidłowy format pliku testowego.');
  for (const book of data.books) books.set(book.id, book);
}

function render(books) {
  el('books').replaceChildren();
  for (const book of [...books].reverse()) {
    const row = document.createElement('li');
    const author = document.createElement('small');
    author.textContent = book.author;
    row.append(book.title, author);
    el('books').append(row);
  }
  el('empty').textContent = books.length ? '' : 'Katalog jest pusty.';
}
async function refresh() {
  render((await read()).books);
  el('status').textContent = 'Lista aktualna.';
}
el('refresh').onclick = () => task(refresh);
el('login').onclick = () => task(async () => {
  const client = el('client').value.trim();
  if (!client.endsWith('.apps.googleusercontent.com')) {
    el('settings').open = true;
    throw Error('Wpisz identyfikator klienta Google OAuth.');
  }
  if (!window.google?.accounts?.oauth2) throw Error('Logowanie Google jest chwilowo niedostępne. Odśwież stronę.');
  localStorage.setItem('test-client-id', client);
  token = '';
  render([]);
  el('empty').textContent = '';
  draftId = undefined;
  token = await new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({client_id:client,scope,
      callback:r => r.access_token ? resolve(r.access_token) : reject(Error('Google nie przyznał dostępu.')),
      error_callback:() => reject(Error('Logowanie przerwane.'))
    }).requestAccessToken({prompt:'select_account'});
  });
  el('settings').open = false;
  await refresh();
});
el('form').oninput = () => { draftId = undefined; };
el('form').onsubmit = event => {
  event.preventDefault();
  task(async () => {
    const title = el('titleInput').value.trim();
    if (!title) throw Error('Wpisz tytuł książki.');
    draftId ||= crypto.randomUUID();
    const current = await read();
    const needsUpload = !current.books.some(book => book.id === draftId);
    if (needsUpload) {
      current.books.push({id:draftId,title,author:el('author').value.trim()});
      const body = JSON.stringify({version:1,snapshotFormat:4,books:current.books});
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
    const confirmed = await read();
    if (!confirmed.books.some(book => book.id === draftId)) throw Error('Dysk nie potwierdził wpisu. Ponów zapis.');
    render(confirmed.books);
    // Retire only application-managed checkpoints incorporated by this upload.
    // Keep two generations for recovery. A failed cleanup is retried on later saves.
    if (needsUpload && current.id && current.managed.length > 2 &&
        confirmed.managed.some(id => !current.managed.includes(id))) {
      for (const rev of current.managed.slice(0,-2)) {
        await request(base + '/' + current.id + '/revisions/' + rev, {method:'DELETE'}).catch(() => {});
      }
    }
    el('form').reset();
    draftId = undefined;
    el('status').textContent = 'Zapisano na Dysku.';
    el('titleInput').focus();
  });
};
