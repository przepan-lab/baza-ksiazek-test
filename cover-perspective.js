import {
  detectCorners,
  imageSample,
  straighten,
  validCorners,
  wholePhoto,
} from "./cover-geometry.js?v=17.1";

const cornersPL = ["Lewy górny", "Prawy górny", "Prawy dolny", "Lewy dolny"];
function contain(canvas, source) {
  const w = source.naturalWidth || source.width,
    h = source.naturalHeight || source.height;
  const scale = Math.min(canvas.width / w, canvas.height / h),
    ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(
    source,
    (canvas.width - w * scale) / 2,
    (canvas.height - h * scale) / 2,
    w * scale,
    h * scale,
  );
}

export function coverPerspective(panel, change) {
  panel.innerHTML = `<span class="framing-title">Wyprostuj okładkę</span>
    <p class="hint" role="status"></p>
    <div class="framing-controls" hidden>
      <canvas width="360" height="480" aria-label="Podgląd zdjęcia" role="img"></canvas>
      <div class="framing-settings">
        <button type="button" class="btn" data-corners aria-expanded="false" aria-controls="corner-editor">Popraw narożniki</button>
        <button type="button" class="text-btn" data-rotate>Obróć o 90°</button>
        <button type="button" class="text-btn" data-full>Całe zdjęcie</button>
        <button type="button" class="text-btn" data-auto hidden>Wykryte brzegi</button>
      </div>
    </div>
    <div id="corner-editor" hidden>
      <p class="hint">Przeciągnij punkty na zewnętrzne narożniki okładki. Możesz też przesuwać zaznaczony punkt strzałkami.</p>
      <div class="corner-stage">
        <img alt="Zdjęcie źródłowe z zaznaczonym obrysem okładki" draggable="false">
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true"><polygon vector-effect="non-scaling-stroke" /></svg>
        ${cornersPL.map((label, i) => `<button type="button" class="corner-point" data-index="${i}" aria-label="${label} narożnik"></button>`).join("")}
      </div>
      <details class="cover-size"><summary>Proporcje według wymiarów książki</summary>
        <p class="hint">Przy mocnym skosie możesz podać oba wymiary w centymetrach. Puste pola oznaczają proporcje automatyczne.</p>
        <div><label class="field">Szerokość<input type="text" inputmode="decimal" data-width placeholder="np. 15"></label>
        <label class="field">Wysokość<input type="text" inputmode="decimal" data-height placeholder="np. 21"></label></div>
      </details>
    </div>`;
  const get = (sel) => panel.querySelector(sel);
  const controls = get(".framing-controls"),
    status = get("[role=status]"),
    preview = get("canvas"),
    editor = get("#corner-editor"),
    stage = get(".corner-stage"),
    toggle = get("[data-corners]");
  const handles = [...stage.querySelectorAll("button")],
    outline = stage.querySelector("polygon"),
    source = stage.querySelector("img");
  const widthInput = get("[data-width]"),
    heightInput = get("[data-height]");
  let image,
    ready,
    error,
    suggested,
    points,
    turns = 0,
    activePointer = null,
    corrected = false;
  let cancelDetection,
    dirty = false;
  async function detect(image) {
    const sample = imageSample(image);
    if (!sample || typeof Worker !== "function") return detectCorners(sample);
    let worker;
    try {
      worker = new Worker(new URL("./cover-edge-worker.js?v=17.1", import.meta.url), {
        type: "module",
      });
      return await new Promise((resolve, reject) => {
        cancelDetection = () => resolve(null);
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = worker.onmessageerror = () =>
          reject(Error("Brak analizy w tle"));
        worker.postMessage(sample);
      });
    } catch {
      return detectCorners(sample);
    } finally {
      worker?.terminate();
    }
  }
  function showEditor(open) {
    editor.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Ukryj narożniki" : "Popraw narożniki";
  }
  function geometry() {
    outline.setAttribute("points", points.map((p) => p.join(",")).join(" "));
    handles.forEach((b, i) => {
      b.style.left = points[i][0] * 100 + "%";
      b.style.top = points[i][1] * 100 + "%";
    });
  }
  function aspect(strict = false) {
    const values = [widthInput, heightInput].map((input) =>
      input.value.trim().replace(",", "."),
    );
    if (values.every((v) => !v)) return null;
    const [w, h] = values.map(Number),
      ratio = w / h;
    if (w > 0 && h > 0 && Number.isFinite(ratio) && ratio >= 0.1 && ratio <= 10)
      return ratio;
    if (strict)
      throw Error(
        "Podaj obie dodatnie wartości wymiarów okładki lub pozostaw oba pola puste.",
      );
    return null;
  }
  function rectified(limit, ratio) {
    const rotated = Array.from(
      { length: 4 },
      (_, i) => points[(i + 4 - turns) % 4],
    );
    return straighten(image, rotated, limit, ratio);
  }
  function render(notify = true) {
    const ratio = aspect();
    const result = corrected || turns || ratio ? rectified(600, ratio) : image;
    contain(preview, result);
    panel.dispatchEvent(new CustomEvent('cover-preview',{detail:preview}));
    dirty = false;

    if (notify) change();
  }
  function setPoints(next, auto, message) {
    points = next.map((p) => p.slice());
    corrected = auto;
    geometry();
    render();
    status.textContent = message;
  }
  function move(index, x, y) {
    const next = points.slice();
    next[index] = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
    if (!validCorners(next)) return;
    points = next;
    dirty = true;
    corrected = true;
    geometry();
  }
  for (const handle of handles) {
    const index = Number(handle.dataset.index);
    handle.onpointerdown = (e) => {
      if (!image || handle.disabled || activePointer !== null || e.button !== 0)
        return;
      e.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(e.pointerId);
      activePointer = e.pointerId;
    };
    handle.onpointermove = (e) => {
      if (
        activePointer !== e.pointerId ||
        !handle.hasPointerCapture(e.pointerId) ||
        handle.disabled
      )
        return;
      const r = stage.getBoundingClientRect();
      move(
        index,
        (e.clientX - r.left) / r.width,
        (e.clientY - r.top) / r.height,
      );
    };
    handle.onlostpointercapture = () => {
      if (activePointer === null) return;
      activePointer = null;
      if (image && !handle.disabled) {
        render();
        status.textContent = "Podgląd uwzględnia ustawienie narożników.";
      }
    };
    handle.onkeydown = (e) => {
      const delta = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      }[e.key];
      if (!delta) return;
      e.preventDefault();
      const step = e.shiftKey ? 0.015 : 0.0025;
      move(
        index,
        points[index][0] + delta[0] * step,
        points[index][1] + delta[1] * step,
      );
      render();
    };
  }
  toggle.onclick = () => showEditor(editor.hidden);
  get("[data-full]").onclick = () => {
    turns = 0;
    widthInput.value = heightInput.value = "";
    setPoints(wholePhoto(), false, "Zachowano całe zdjęcie.");
  };
  get("[data-auto]").onclick = () =>
    setPoints(suggested, true, "Przywrócono wykryty obrys okładki.");
  get("[data-rotate]").onclick = () => {
    turns = (turns + 1) % 4;
    [widthInput.value, heightInput.value] = [
      heightInput.value,
      widthInput.value,
    ];
    render();
  };
  widthInput.oninput = heightInput.oninput = () => render();
  function reset() {
    cancelDetection?.();
    cancelDetection = null;
    dirty = false;
    activePointer = null;
    image = ready = error = suggested = null;
    panel.hidden = true;
    controls.hidden = true;
    source.removeAttribute("src");
    showEditor(false);
    widthInput.value = heightInput.value = "";
    get("details").open = false;
    turns = 0;
    corrected = false;
  }
  async function check() {
    const expected = image;
    await ready;
    if (!expected || image !== expected || controls.hidden || error)
      throw Error(error || "Wybierz zdjęcie ponownie.");
    if (dirty) render();
    return aspect(true);
  }
  return {
    reset,
    load(url,item=false) {
      reset();
      panel.hidden = false;
      get(".framing-title").textContent=item?"Zdjęcie przedmiotu":"Wyprostuj okładkę";
      toggle.hidden=item;
      get("[data-full]").hidden=item;
      status.textContent = item?"Przygotowuję zdjęcie…":"Szukam czterech brzegów okładki…";
      const next = new Image();
      image = next;
      next.src = url;
      ready = next
        .decode()
        .then(async () => {
          if (image !== next) return;
          const found = item ? null : await detect(next);
          if (image !== next) return;
          cancelDetection = null;
          suggested = found;
          get("[data-auto]").hidden = !suggested;
          source.src = url;
          stage.style.setProperty(
            "--photo-ratio",
            String(next.naturalWidth / next.naturalHeight),
          );
          points = suggested || wholePhoto();
          corrected = !!suggested;
          geometry();
          render(false);
          controls.hidden = false;
          status.textContent = item ? "Zachowano całe zdjęcie przedmiotu." : suggested
            ? "Wyprostowano wykryty obrys. Sprawdź, czy widać wszystkie cztery rogi okładki."
            : "Nie znaleziono pewnego obrysu. Zachowano całe zdjęcie. Możesz wskazać cztery narożniki.";
        })
        .catch(() => {
          if (image === next) {
            error =
              "Nie udało się przygotować okładki. Wybierz ponownie zdjęcie JPG, PNG, GIF lub WebP.";
            status.textContent = error;
          }
        });
    },
    async jpeg() {
      const ratio = await check();
      const canvas = document.createElement("canvas");
      canvas.width = 900;
      canvas.height = 1200;
      contain(canvas, corrected || turns || ratio ? rectified(1500, ratio) : image);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", .87));
      if (!blob) throw Error("Nie udało się przygotować zdjęcia.");
      return blob;
    },
  };
}
