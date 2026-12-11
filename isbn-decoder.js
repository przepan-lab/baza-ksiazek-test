import "./vendor/zxing.min.js";

function makeCanvas() {
  return typeof document === "undefined"
    ? new OffscreenCanvas(1, 1)
    : document.createElement("canvas");
}

// Map strongly aligned, alternating edges to an angle and a scan band.
function stripeBands(canvas, scratch, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const map = scratch.map;
  const w = Math.max(1, Math.round(canvas.width * scale)),
    h = Math.max(1, Math.round(canvas.height * scale));
  if (map.width !== w || map.height !== h) {
    map.width = w;
    map.height = h;
  }
  const ctx = map.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const lum =
    scratch.lum?.length === w * h
      ? scratch.lum
      : (scratch.lum = new Uint8Array(w * h));
  for (let i = 0, j = 0; i < lum.length; i++, j += 4)
    lum[i] = (rgba[j] + rgba[j + 1] * 2 + rgba[j + 2]) >> 2;
  const tiles = [],
    size = 24;
  for (let top = 1; top < h - 3; top += size) {
    for (let left = 1; left < w - 3; left += size) {
      let xx = 0,
        yy = 0,
        xy = 0,
        edges = 0;
      const bottom = Math.min(top + size, h - 1),
        right = Math.min(left + size, w - 1);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const i = y * w + x,
            gx = lum[i + 1] - lum[i - 1],
            gy = lum[i + w] - lum[i - w];
          if (Math.abs(gx) + Math.abs(gy) < 28) continue;
          xx += gx * gx;
          yy += gy * gy;
          xy += gx * gy;
          edges++;
        }
      }
      if (edges < size * size * 0.14) continue;
      const coherence = Math.hypot(xx - yy, 2 * xy) / (xx + yy);
      if (coherence < 0.64) continue;
      tiles.push({
        x: (left + right) / (2 * scale),
        y: (top + bottom) / (2 * scale),
        angle: 0.5 * Math.atan2(2 * xy, xx - yy),
        score: coherence * coherence * edges * Math.sqrt((xx + yy) / edges),
      });
    }
  }
  tiles.sort((a, b) => b.score - a.score);
  const centers = [];
  for (const tile of tiles) {
    // Neighbouring parallel tiles describe the same scan band.
    const distinct = centers.every(
      (c) =>
        Math.abs(Math.sin(c.angle - tile.angle)) > 0.16 ||
        Math.abs(
          (tile.x - c.x) * Math.sin(c.angle) -
            (tile.y - c.y) * Math.cos(c.angle),
        ) >
          48 / scale,
    );
    if (distinct) centers.push(tile);
    if (centers.length === 3) break;
  }
  return centers;
}
function orientedStrip(canvas, tile, scratch, closeUp) {
  const strip = scratch.strip;
  const cos = Math.cos(tile.angle),
    sin = Math.sin(tile.angle);
  const span = Math.abs(cos) * canvas.width + Math.abs(sin) * canvas.height;
  const scale = closeUp ? 4 : Math.min(2, 4096 / span);
  const w = closeUp ? 2560 : Math.ceil(span * scale) + 16,
    h = 96;
  if (strip.width !== w || strip.height !== h) {
    strip.width = w;
    strip.height = h;
  }
  const ctx = strip.getContext("2d", { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  // Project the whole frame along the stripes' normal so both quiet zones survive.
  ctx.setTransform(
    scale * cos,
    -scale * sin,
    scale * sin,
    scale * cos,
    closeUp
      ? w / 2 - scale * (cos * tile.x + sin * tile.y)
      : 8 - scale * Math.min(0, sin * canvas.height),
    h / 2 + scale * (sin * tile.x - cos * tile.y),
  );
  ctx.drawImage(canvas, 0, 0);
  return strip;
}

// On narrow, softly focused bars the midpoint between local dark and light
// intensities is more stable than the average across the entire label.
function contrastRows(strip, canvas) {
  const width = strip.width,
    rows = 24;
  if (canvas.width !== width || canvas.height !== rows) {
    canvas.width = width;
    canvas.height = rows;
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(strip, 0, 0, width, rows);
  const image = ctx.getImageData(0, 0, width, rows);
  const pixels = image.data,
    block = 32;
  const levels = new Float32Array(Math.ceil(width / block));
  for (let y = 0; y < rows; y++) {
    const offset = y * width * 4;
    for (let k = 0; k < levels.length; k++) {
      let lo = 255,
        hi = 0;
      for (let x = k * block; x < Math.min(width, (k + 1) * block); x++) {
        const i = offset + x * 4;
        const gray = (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) >> 2;
        pixels[i] = gray;
        lo = Math.min(lo, gray);
        hi = Math.max(hi, gray);
      }
      levels[k] = (lo + hi) / 2 - 2;
    }
    for (let x = 0; x < width; x++) {
      const pos = Math.max(0, (x + 0.5) / block - 0.5),
        left = Math.floor(pos),
        fraction = pos - left;
      const threshold =
        levels[left] * (1 - fraction) +
        levels[Math.min(left + 1, levels.length - 1)] * fraction;
      const i = offset + x * 4,
        value = pixels[i] < threshold ? 0 : 255;
      pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export function createDecoder() {
  const lib = globalThis.ZXingBrowser;
  const reader = new lib.BrowserMultiFormatReader(new Map([[3, true]]));
  reader.possibleFormats = [lib.BarcodeFormat.EAN_13];
  const scratch = { map: makeCanvas(), strip: makeCanvas() };
  const balanced = makeCanvas(),
    averaged = makeCanvas(),
    rotated = makeCanvas();
  function decode(canvas) {
    try {
      const code = reader.decodeFromCanvas(canvas).getText();
      return /^97[89]\d{10}$/.test(code) ? code : null;
    } catch {
      return null;
    }
  }
  function averageRows(canvas) {
    const width = Math.min(canvas.width, 2560);
    const rows = Math.min(canvas.height, 64);
    if (averaged.width !== width || averaged.height !== rows) {
      averaged.width = width;
      averaged.height = rows;
    }
    const ctx = averaged.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, width, rows);
    const pixels = ctx.getImageData(0, 0, width, rows);
    const data = pixels.data;
    const sums = new Int32Array(width + 1);
    const radius = Math.max(12, Math.ceil(width / 22));
    for (let y = 0; y < rows; y++) {
      const start = y * width * 4;
      for (let x = 0; x < width; x++) {
        const i = start + x * 4;
        const gray = (data[i] + 2 * data[i + 1] + data[i + 2]) >> 2;
        data[i] = gray;
        sums[x + 1] = sums[x] + gray;
      }
      for (let x = 0; x < width; x++) {
        const l = Math.max(0, x - radius),
          r = Math.min(width, x + radius + 1);
        const i = start + x * 4;
        const value = data[i] < (sums[r] - sums[l]) / (r - l) - 5 ? 0 : 255;
        data[i] = data[i + 1] = data[i + 2] = value;
      }
    }
    ctx.putImageData(pixels, 0, 0);

    return decode(averaged);
  }
  function fullFrame(canvas) {
    return decode(canvas) || averageRows(canvas);
  }
  function readBands(canvas, closeUp) {
    // At thumbnail resolution a small barcode can disappear into a single
    // grey patch. Search the sensor pixels on the second pass.
    for (const tile of stripeBands(canvas, scratch, closeUp ? 2048 : 1024)) {
      const strip = orientedStrip(canvas, tile, scratch, closeUp);
      const code =
        decode(strip) ||
        decode(contrastRows(strip, balanced)) ||
        averageRows(strip);
      if (code) return code;
    }
    return null;
  }
  return function read(canvas, exhaustive = true) {
    const aligned = readBands(canvas, false);
    if (aligned || !exhaustive) return aligned;
    const small = readBands(canvas, true);
    if (small) return small;
    const code = fullFrame(canvas);
    if (code) return code;
    if (rotated.width !== canvas.height || rotated.height !== canvas.width) {
      rotated.width = canvas.height;
      rotated.height = canvas.width;
    }
    const ctx = rotated.getContext("2d", { willReadFrequently: true });
    ctx.setTransform(0, 1, -1, 0, canvas.height, 0);
    ctx.drawImage(canvas, 0, 0);
    return fullFrame(rotated);
  };
}
