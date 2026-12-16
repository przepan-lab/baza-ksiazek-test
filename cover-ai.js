'use strict';
const coverAI=(()=>{
  const mode=el('readMode'), login=el('aiLogin'), info=el('aiInfo');
  let credential='',controller,initialized=false;
  const preference='baza-ksiazek-odczyt-okladki';
  let item=false;
  try {
    const saved=localStorage.getItem(preference);
    mode.value=['local','auto','ai'].includes(saved)?saved:'ai';
  } catch {mode.value='ai';}
  function showLogin() {
    login.hidden=(!item && mode.value==='local')||!!credential;
    info.textContent=!item && mode.value==='local'?'Odczyt na tym urządzeniu.':
      (!item && mode.value==='auto'?'Przy niepewnym odczycie':'Przy każdym odczycie')+
      ' zdjęcie trafi przez Cloudflare do Gemini. Mogą obowiązywać opłaty i limity API.'+
      (credential?'':' Potwierdź konto Google dla AI.');
    el('aiLogout').hidden=!credential;
    if (login.hidden || initialized || el('ocrPanel').hidden) return;
    if (!window.google?.accounts?.id) {
      login.textContent='Logowanie AI niedostępne. Odśwież stronę lub wybierz lokalny OCR.';
      return;
    }
    login.replaceChildren();
    google.accounts.id.initialize({client_id:'590992447770-stslv1290o1e35eumq2rogql3199sjol.apps.googleusercontent.com',
      callback:r=>{credential=r.credential || '';showLogin();}});
    google.accounts.id.renderButton(login,{type:'standard',size:'medium',locale:'pl'});
    initialized=true;
  }
  function cancel(){controller?.abort();controller=null;}
  function logout(){cancel();credential='';showLogin();}
  el('aiLogout').onclick=logout;
  mode.onchange=()=>{
    cancel();
    try {localStorage.setItem(preference,mode.value);} catch { /* Session only. */ }
    showLogin();
  };
  document.querySelector('script[src*="accounts.google.com/gsi/client"]').addEventListener('load',showLogin);
  showLogin();
  async function analyse(image,object=false) {
    if (!credential) throw Error('Potwierdź konto Google dla AI i ponów odczyt.');
    const current=controller=new AbortController();
    let timer=setTimeout(()=>current.abort(),31000);
    try {
      const w=image.naturalWidth||image.width,h=image.naturalHeight||image.height;
      const scale=Math.min(1,1500/Math.max(w,h));
      const canvas=document.createElement('canvas');
      canvas.width=Math.max(1,Math.round(w*scale));canvas.height=Math.max(1,Math.round(h*scale));
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      const body=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.84));
      if (!body || body.size>1600000) throw Error('Nie udało się zmniejszyć zdjęcia.');
      const send=()=>fetch(bnProxyUrl+(object?'/item':'/cover'),{method:'POST',body,signal:current.signal,
        credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
        headers:{Authorization:'Bearer '+credential,'Content-Type':'image/jpeg'}});
      let res=await send();
      // The Worker wraps Google's temporary 503 in a 502. A direct 503
      // indicates missing Worker configuration and must not be retried.
      if (res.status===502 && (await res.clone().json().catch(()=>null))?.code==='GOOGLE_503') {
        current.signal.throwIfAborted();
        clearTimeout(timer);
        el('ocrStatus').textContent='Gemini jest chwilowo niedostępne. Ponowię odczyt za 3 sekundy…';
        await new Promise(resolve=>setTimeout(resolve,3000));
        current.signal.throwIfAborted();
        el('ocrStatus').textContent='Ponawiam odczyt tego samego zdjęcia…';
        timer=setTimeout(()=>current.abort(),31000);
        res=await send();
      }
      if (res.status===401) {
        credential='';showLogin();
        throw Error('Sprawdź, czy używasz dozwolonego konta, i zaloguj się ponownie.');
      }
      if (res.status===429) throw Error('Osiągnięto limit Gemini. Spróbuj później.');
      if ([503,404].includes(res.status)) throw Error('Usługa AI wymaga konfiguracji Cloudflare.');
      if (!res.ok) {
        const {code}=await res.json().catch(()=>({})) || {};
        const messages=new Map(Object.entries({
          GOOGLE_503:'Gemini nadal jest niedostępne. Spróbuj za kilka minut z tym samym zdjęciem.',
          KEY:'Sprawdź klucz Gemini w Cloudflare i jego ważność w AI Studio.',
          RESTRICTION:'Ograniczenia klucza blokują wywołanie z Cloudflare.',
          DISABLED:'Sprawdź, czy w projekcie klucza włączono Generative Language API.',
          REGION:'Google zgłasza ograniczenie regionalne dla tego żądania.',
          BILLING:'Google zgłasza problem z rozliczeniami. Sprawdź dostępny plan w AI Studio.',
          MODEL:'Wybrany model jest niedostępny dla tego wywołania.',
          PERMISSION:'Google odmówiło projektowi dostępu do Gemini.',
          REQUEST:'Google odrzuciło format żądania. Sprawdź wersję Workera.',
          NETWORK:'Worker nie mógł połączyć się z Gemini.',
          TIMEOUT:'Upłynął czas oczekiwania na Gemini. Spróbuj ponownie.',
          IMAGE:'Nie udało się przygotować obrazu w Cloudflare.',
          EMPTY:'Gemini nie przesłało treści odpowiedzi.',
          BLOCKED:'Google zablokowało odczyt tego zdjęcia.',
          TRUNCATED:'Odpowiedź Gemini została przerwana.',
          FORMAT:'Gemini zwróciło nieczytelne dane.'
        }));
        if (messages.has(code)) throw Error(messages.get(code)+' ('+code+')');
        if (/^GOOGLE_\d{3}$/.test(code)) throw Error('Błąd usługi Gemini ('+code+').');
        if ([413,415].includes(res.status)) throw Error('Sprawdź rozmiar i format zdjęcia.');
        throw Error('Błąd odczytu AI (HTTP '+res.status+'). Sprawdź wersję Workera.');
      }
      const data=await res.json();
      if (object) {
        if (!data.name) throw Error('Nie rozpoznano przedmiotu. Spróbuj innego ujęcia lub wpisz dane ręcznie.');
        return {titleInput:data.name,author:data.brand,'media-model':data.model,
          category:data.category,'media-description':data.description};
      }
      const author=data.authors.join('; ');
      if (!data.title && !author) throw Error('Gemini nie rozpoznało tytułu ani autora.');
      return {title:data.title,author,lines:[],ai:true,extra:{
        collective:data.collective===true,editorName:data.collective===true?data.editorName:'',
        'media-publisher':data.publisher,year:data.year,category:data.category,
        notes:data.series?'Seria — '+data.series:''}};
    } finally {clearTimeout(timer);if(controller===current) controller=null;}
  }
  return {cancel,logout,analyse,showLogin,setItem(active){item=active;showLogin();}};
})();
