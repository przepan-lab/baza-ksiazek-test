// Coordinates in the editor are fractions of the uncropped, EXIF-oriented photo.
// Keep corners clockwise, starting with the upper left corner of the cover.
export const wholePhoto = () => [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];
const length = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
function cross(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
export function validCorners(points) {
  return points.every(
    (p, i) =>
      cross(p, points[(i + 1) % 4], points[(i + 2) % 4]) > 0.001 &&
      length(p, points[(i + 1) % 4]) > 0.025 &&
      p.every((c) => c >= 0 && c <= 1),
  );
}

function intersection(a, b) {
  const det = a.x * b.y - a.y * b.x;
  return [(a.d * b.y - a.y * b.d) / det, (a.x * b.d - a.d * b.x) / det];
}
function ordered(points) {
  if (cross(points[0], points[1], points[2]) < 0) points.reverse();
  let first = 0;
  for (let i = 1; i < 4; i++)
    if (points[i][0] + points[i][1] < points[first][0] + points[first][1])
      first = i;
  return points.slice(first).concat(points.slice(0, first));
}

// Vote for long, straight edges using the strongest colour-channel gradient.
// Suppressing non-maxima prevents shadows and broad edges from casting extra votes.
function findLines(pixels, w, h) {
  const size = w * h,
    mag = new Float32Array(size),
    nx = new Float32Array(size),
    ny = new Float32Array(size);
  const bins = 90,
    radius = Math.ceil(Math.hypot(w, h)) + 2,
    stride = radius * 2 + 1;
  const votes = new Float32Array(bins * stride);
  const cos = Array.from({ length: bins }, (_, i) =>
    Math.cos((i * Math.PI) / bins),
  );
  const sin = cos.map((_, i) => Math.sin((i * Math.PI) / bins));
  for (let y = 2; y < h - 2; y++)
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x,
        j = i * 4;
      let best = 0,
        gx = 0,
        gy = 0;
      for (let c = 0; c < 3; c++) {
        const dx = pixels[j + c + 8] - pixels[j + c - 8],
          dy = pixels[j + c + 8 * w] - pixels[j + c - 8 * w];
        const energy = dx * dx + dy * dy;
        if (energy > best) {
          best = energy;
          gx = dx;
          gy = dy;
        }
      }
      const m = Math.sqrt(best);
      if (m < 22) continue;
      mag[i] = m;
      nx[i] = gx / m;
      ny[i] = gy / m;
    }
  const edges = [];
  for (let y = 2; y < h - 2; y++)
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x,
        m = mag[i];
      if (!m) continue;
      const dx = Math.round(nx[i]),
        dy = Math.round(ny[i]),
        step = dy * w + dx;
      if (m < mag[i - step] || m <= mag[i + step]) continue;
      edges.push(i);
      const normal = Math.round((Math.atan2(ny[i], nx[i]) * bins) / Math.PI);
      for (let k = -5; k <= 5; k++) {
        const b = (normal + k + 2 * bins) % bins,
          d = Math.round(x * cos[b] + y * sin[b]);
        votes[b * stride + d + radius] += Math.min(1.6, m / 70);
      }
    }
  const peaks = [];
  for (let i = 1; i < votes.length - 1; i++)
    if (
      votes[i] > Math.min(w, h) * 0.085 &&
      votes[i] >= votes[i - 1] &&
      votes[i] > votes[i + 1]
    )
      peaks.push(i);
  peaks.sort((a, b) => votes[b] - votes[a]);
  const lines = [];
  for (const peak of peaks) {
    const bin = Math.floor(peak / stride),
      a = { x: cos[bin], y: sin[bin], d: (peak % stride) - radius };
    if (
      lines.some((l) => {
        const dot = l.x * a.x + l.y * a.y;
        return (
          Math.abs(dot) > 0.996 &&
          Math.abs(
            a.d -
              (w / 2) * a.x -
              (h / 2) * a.y -
              Math.sign(dot) * (l.d - (w / 2) * l.x - (h / 2) * l.y),
          ) < 5
        );
      })
    )
      continue;
    // Prefix sums make support tests on a candidate side independent of its length.
    const support = new Uint8Array(stride);
    for (const i of edges) {
      const x = i % w,
        y = Math.floor(i / w);
      if (
        Math.abs(x * a.x + y * a.y - a.d) > 2.8 ||
        Math.abs(nx[i] * a.x + ny[i] * a.y) < 0.82
      )
        continue;
      const t = Math.round(-x * a.y + y * a.x) + radius;
      support.fill(1, Math.max(0, t - 2), t + 3);
    }
    const sums = new Uint16Array(stride + 1);
    for (let i = 0; i < stride; i++) sums[i + 1] = sums[i] + support[i];
    a.coverage = (p, q) => {
      const t = Math.round(-a.y * p[0] + a.x * p[1]) + radius,
        u = Math.round(-a.y * q[0] + a.x * q[1]) + radius;
      const start = clamp(Math.min(t, u), 0, stride),
        end = clamp(Math.max(t, u) + 1, 0, stride);
      return (sums[end] - sums[start]) / Math.max(1, end - start);
    };
    lines.push(a);
    if (lines.length === 30) break;
  }
  return lines;
}
// When the surrounding surface has a repeatable palette, its silhouette is a
// stronger signal than any rectangular artwork inside the book.
function silhouette(pixels, w, h) {
  const size = w * h,
    palette = new Map();
  function sample(i) {
    const k = i * 4,
      r = pixels[k],
      g = pixels[k + 1],
      b = pixels[k + 2],
      key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bin = palette.get(key) || [0, 0, 0, 0];
    bin[0] += r;
    bin[1] += g;
    bin[2] += b;
    bin[3]++;
    palette.set(key, bin);
  }
  for (let x = 0; x < w; x += 2) {
    sample(x + w);
    sample(x + (h - 2) * w);
  }
  for (let y = 1; y < h - 1; y += 2) {
    sample(y * w + 1);
    sample(y * w + w - 2);
  }
  const colors = [...palette.values()]
    .filter((c) => c[3] > (w + h) * 0.006)
    .sort((a, b) => b[3] - a[3])
    .slice(0, 20);
  if (colors.reduce((s, c) => s + c[3], 0) < (w + h) * 0.72) return null;
  const reference = colors.map(([r, g, b, n]) => [r / n, g / n, b / n]);
  const background = new Uint8Array(size),
    cache = new Uint8Array(32768);
  for (let i = 0; i < size; i++) {
    const r = pixels[4 * i],
      g = pixels[4 * i + 1],
      b = pixels[4 * i + 2],
      key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    if (!cache[key]) {
      const matches = reference.some(([R, G, B]) => {
        const shade = clamp((r + g + b) / Math.max(1, R + G + B), 0.64, 1.08);
        return (
          Math.max(
            Math.abs(r - shade * R),
            Math.abs(g - shade * G),
            Math.abs(b - shade * B),
          ) < 12
        );
      });
      cache[key] = matches ? 1 : 2;
    }
    background[i] = cache[key];
  }
  const queue = new Int32Array(size);
  let head = 0,
    tail = 0;
  function enqueue(i, match) {
    if (background[i] === match) {
      background[i] = 0;
      queue[tail++] = i;
    }
  }
  for (let x = 0; x < w; x++) {
    enqueue(x, 1);
    enqueue((h - 1) * w + x, 1);
  }
  for (let y = 1; y < h - 1; y++) {
    enqueue(y * w, 1);
    enqueue(y * w + w - 1, 1);
  }
  function neighbours(i, match) {
    if (i % w > 0) enqueue(i - 1, match);
    if (i % w < w - 1) enqueue(i + 1, match);
    if (i >= w) enqueue(i - w, match);
    if (i < size - w) enqueue(i + w, match);
  }
  while (head < tail) neighbours(queue[head++], 1);
  // Fill enclosed background holes (lettering and illustrations).
  for (let i = 0; i < size; i++) if (background[i]) background[i] = 2;
  const candidates = [];
  for (let start = 0; start < size; start++) {
    if (background[start] !== 2) continue;
    head = tail = 0;
    enqueue(start, 2);
    while (head < tail) neighbours(queue[head++], 2);
    if (tail < size * 0.12) continue;
    const left = new Int16Array(h).fill(w),
      right = new Int16Array(h).fill(-1);
    let touches = false;
    for (let k = 0; k < tail; k++) {
      const i = queue[k],
        x = i % w,
        y = Math.floor(i / w);
      if (x < 2 || y < 2 || x > w - 3 || y > h - 3) {
        touches = true;
        break;
      }
      left[y] = Math.min(left[y], x);
      right[y] = Math.max(right[y], x);
    }
    if (touches) continue;
    const envelope = [];
    for (let y = 0; y < h; y++)
      if (right[y] >= 0) {
        envelope.push([left[y], y], [right[y], y]);
      }
    envelope.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    function half(pts) {
      const result = [];
      for (const p of pts) {
        while (
          result.length >= 2 &&
          cross(result[result.length - 2], result[result.length - 1], p) <= 0
        )
          result.pop();
        result.push(p);
      }
      result.pop();
      return result;
    }
    const hull = half(envelope).concat(half(envelope.reverse()));
    const area = (pts) =>
      Math.abs(
        pts.reduce((a, p, i) => {
          const q = pts[(i + 1) % pts.length];
          return a + p[0] * q[1] - q[0] * p[1];
        }, 0),
      ) / 2;
    const hullArea = area(hull);
    if (tail < hullArea * 0.82) continue;
    const boundary = hull.slice();
    while (hull.length > 4) {
      let least = Infinity,
        at = 0;
      for (let i = 0; i < hull.length; i++) {
        const cost = cross(
          hull[(i + hull.length - 1) % hull.length],
          hull[i],
          hull[(i + 1) % hull.length],
        );
        if (cost < least) {
          least = cost;
          at = i;
        }
      }
      hull.splice(at, 1);
    }
    if (hull.length !== 4 || area(hull) < 0.86 * hullArea) continue;
    // The paint at a corner can blend into the table. Intersect the actual
    // collinear hull segments rather than cutting across such a rounded corner.
    const sides = [];
    for (let k = 0; k < 4; k++) {
      const p = hull[k],
        q = hull[(k + 1) % 4],
        len = length(p, q),
        ux = (q[0] - p[0]) / len,
        uy = (q[1] - p[1]) / len;
      let dx = 0,
        dy = 0,
        mx = 0,
        my = 0,
        weight = 0;
      for (let j = 0; j < boundary.length; j++) {
        const a = boundary[j],
          b = boundary[(j + 1) % boundary.length],
          edge = length(a, b);
        const vx = b[0] - a[0],
          vy = b[1] - a[1],
          x = (a[0] + b[0]) / 2,
          y = (a[1] + b[1]) / 2;
        if (
          vx * ux + vy * uy < edge * 0.974 ||
          Math.abs((x - p[0]) * uy - (y - p[1]) * ux) > len * 0.1
        )
          continue;
        dx += vx;
        dy += vy;
        mx += x * edge;
        my += y * edge;
        weight += edge;
      }
      if (weight < len * 0.5) break;
      const n = Math.hypot(dx, dy),
        x = dy / n,
        y = -dx / n;
      sides.push({ x, y, d: (x * mx + y * my) / weight });
    }
    if (sides.length !== 4) continue;
    const quad = ordered(
      sides.map((line, i) => intersection(sides[(i + 3) % 4], line)),
    );
    if (
      area(quad) < 0.94 * hullArea ||
      area(quad) > 1.16 * hullArea ||
      !validCorners(quad.map(([x, y]) => [x / w, y / h]))
    )
      continue;
    candidates.push({ quad, boundary, area: hullArea });
  }
  candidates.sort((a, b) => b.area - a.area);
  if (candidates[1] && candidates[1].area > candidates[0].area * 0.65)
    return { ambiguous: true };
  if (!candidates.length) return null;
  return candidates[0];
}

// Refine each side against independent colour transitions along most of its
// length. Reject short internal lines and retain a small safety margin.
function fitOutline(quad, pixels, w, h, boundary = []) {
  const index = (x, y) =>
    (clamp(Math.round(y), 0, h - 1) * w + clamp(Math.round(x), 0, w - 1)) * 4;
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const p = quad[i],
      q = quad[(i + 1) % 4],
      len = length(p, q),
      nx = (q[1] - p[1]) / len,
      ny = (p[0] - q[0]) / len,
      samples = [];
    for (let k = 0; k < 40; k++) {
      const t = 0.04 + ((k + 0.5) * 0.92) / 40,
        x = p[0] + (q[0] - p[0]) * t,
        y = p[1] + (q[1] - p[1]) * t;
      let best = 0,
        delta = 0;
      for (let j = -5; j <= 5; j++) {
        const a = index(x + (j - 1.6) * nx, y + (j - 1.6) * ny),
          b = index(x + (j + 1.6) * nx, y + (j + 1.6) * ny);
        const strength =
          Math.max(
            ...[0, 1, 2].map((c) => Math.abs(pixels[a + c] - pixels[b + c])),
          ) /
          (1 + 0.09 * Math.abs(j));
        if (strength > best) {
          best = strength;
          delta = j;
        }
      }
      if (best > 18) samples.push([t, delta]);
    }
    if (samples.length < 25) return null;
    // Robustly estimate a linear correction to the candidate side.
    const slopes = [];
    for (let a = 0; a < samples.length; a += 2)
      for (let b = a + 1; b < samples.length; b += 2) {
        const dt = samples[b][0] - samples[a][0];
        if (dt > 0.23) slopes.push((samples[b][1] - samples[a][1]) / dt);
      }
    const median = (arr) =>
      arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)] || 0;
    const slope = median(slopes),
      offset = median(samples.map(([t, d]) => d - slope * t));
    const dx = q[0] - p[0] + slope * nx,
      dy = q[1] - p[1] + slope * ny,
      n = Math.hypot(dx, dy),
      x = dy / n,
      y = -dx / n;
    const fitted = x * (p[0] + nx * offset) + y * (p[1] + ny * offset);
    // Keep the entire detected silhouette, even when a printed rule just
    // inside the cover is a stronger edge than the pale outer rim.
    const outer = boundary.reduce(
      (d, point) => Math.max(d, x * point[0] + y * point[1]),
      fitted,
    );
    if (outer - fitted > Math.min(w, h) * 0.045) return null;
    lines.push({ x, y, d: outer + 1.65 });
  }
  const points = lines
    .map((l, i) => intersection(lines[(i + 3) % 4], l))
    .map(([x, y]) => [clamp(x / w, 0, 1), clamp(y / h, 0, 1)]);
  // With no visible surroundings an inner printed frame may look like a book.
  // Leave the original intact when a proposed corner is at the photo boundary.
  return validCorners(points) &&
    points.every((p) => p.every((v) => v > 0.015 && v < 0.985))
    ? points
    : null;
}

export function imageSample(image) {
  const scale = Math.min(
    1,
    460 / Math.max(image.naturalWidth, image.naturalHeight),
  );
  const w = Math.round(image.naturalWidth * scale),
    h = Math.round(image.naturalHeight * scale);
  if (Math.min(w, h) < 50) return null;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

export function detectCorners(sample) {
  if (!sample) return null;
  const first = detectOutline(sample);
  if (first !== null) return first || null;

  // Average small texture and noise away. At half scale a straight edge
  // between two angle bins also stays closer to the voting line.
  const { width, height, data } = sample;
  const w = Math.floor(width / 2), h = Math.floor(height / 2);
  if (Math.min(w, h) < 70) return null;
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = 8 * (y * width + x), j = i + 4 * width;
      for (let c = 0; c < 3; c++)
        pixels[4 * (y * w + x) + c] =
          (data[i+c] + data[i+c+4] + data[j+c] + data[j+c+4]) / 4;
    }
  const retry = detectOutline({ width: w, height: h, data: pixels });
  if (!retry) return null;
  const points = retry.map(([x,y]) => [x * 2 * w / width, y * 2 * h / height]);
  // Reject internal artwork: only retry for a large, central cover.
  return points.every(([x,y], i) =>
    (i === 0 || i === 3 ? x : 1-x) < 0.3 && (i < 2 ? y : 1-y) < 0.3
  ) ? points : null;
}

// false indicates conflicting candidates. Do not retry an ambiguous crop.
function detectOutline(sample) {
  const { data: pixels, width: w, height: h } = sample;
  const outline = silhouette(pixels, w, h);
  if (outline?.ambiguous) return false;
  if (outline) {
    const fitted = fitOutline(outline.quad, pixels, w, h, outline.boundary);
    return fitted;
  }
  const lines = findLines(pixels, w, h),
    pairs = [];
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i],
        b = lines[j],
        dot = a.x * b.x + a.y * b.y;
      if (Math.abs(dot) < 0.76) continue;
      const separation = Math.abs(
        a.d -
          (w / 2) * a.x -
          (h / 2) * a.y -
          Math.sign(dot) * (b.d - (w / 2) * b.x - (h / 2) * b.y),
      );
      if (separation > 0.16 * Math.min(w, h)) pairs.push([a, b]);
    }
  let best = null,
    runner = null;
  for (let i = 0; i < pairs.length; i++)
    for (let j = i + 1; j < pairs.length; j++) {
      const [a, c] = pairs[i],
        [b, d] = pairs[j];
      if (
        [a, c].some((l) =>
          [b, d].some((k) => Math.abs(k.x * l.x + k.y * l.y) > 0.78),
        )
      )
        continue;
      const sides = [a, b, c, d],
        points = [
          intersection(d, a),
          intersection(a, b),
          intersection(b, c),
          intersection(c, d),
        ];
      if (points.some(([x, y]) => x < 1 || y < 1 || x > w - 2 || y > h - 2))
        continue;
      const normalized = ordered(points.map(([x, y]) => [x / w, y / h]));
      if (!validCorners(normalized)) continue;
      const area =
        Math.abs(
          cross(points[0], points[1], points[2]) +
            cross(points[0], points[2], points[3]),
        ) /
        (2 * w * h);
      if (area < 0.12 || area > 0.97) continue;
      const support = sides.map((line, k) =>
        line.coverage(points[k], points[(k + 1) % 4]),
      );
      if (Math.min(...support) < 0.73) continue;
      const mean = support.reduce((a, b) => a + b) / 4;
      if (mean < 0.86) continue;
      // A book edge normally ends at its corners. Penalize table seams and print rules
      // that pass through a proposed corner and continue in both directions.
      let extension = 0;
      for (let k = 0; k < 4; k++) {
        const p = points[k],
          q = points[(k + 1) % 4],
          l = length(p, q);
        const dx = (q[0] - p[0]) / l,
          dy = (q[1] - p[1]) / l,
          n = Math.min(l * 0.23, 25);
        extension += sides[k].coverage(
          [p[0] - dx * 5, p[1] - dy * 5],
          [p[0] - dx * (n + 5), p[1] - dy * (n + 5)],
        );
        extension += sides[k].coverage(
          [q[0] + dx * 5, q[1] + dy * 5],
          [q[0] + dx * (n + 5), q[1] + dy * (n + 5)],
        );
      }
      const score = mean + 0.57 * Math.sqrt(area) - (0.19 * extension) / 8;
      const candidate = { normalized, score, area };
      if (!best || score > best.score) {
        runner = best;
        best = candidate;
      } else if (!runner || score > runner.score) runner = candidate;
    }
  if (!best) return null;
  if (
    runner &&
    best.score - runner.score < 0.026 &&
    best.normalized.some((p, i) => length(p, runner.normalized[i]) > 0.15)
  )
    return false;
  const quad = best.normalized.map(([x, y]) => [x * w, y * h]);
  return fitOutline(quad, pixels, w, h);
}

// Homography from the unit square to the photographed cover.
function mapping([p, q, r, s]) {
  const dx1 = q[0] - r[0],
    dx2 = s[0] - r[0],
    dy1 = q[1] - r[1],
    dy2 = s[1] - r[1];
  const dx = p[0] - q[0] + r[0] - s[0],
    dy = p[1] - q[1] + r[1] - s[1],
    det = dx1 * dy2 - dx2 * dy1;
  const g = (dx * dy2 - dx2 * dy) / det,
    h = (dx1 * dy - dx * dy1) / det;
  return {
    a: q[0] - p[0] + g * q[0],
    b: s[0] - p[0] + h * s[0],
    c: p[0],
    d: q[1] - p[1] + g * q[1],
    e: s[1] - p[1] + h * s[1],
    f: p[1],
    g,
    h,
  };
}
function coverRatio(m, w, h) {
  const ax = m.a - (w / 2) * m.g,
    ay = m.d - (h / 2) * m.g,
    bx = m.b - (w / 2) * m.h,
    by = m.e - (h / 2) * m.h;
  // Opposite edges of a rectangle give orthogonal vanishing directions.
  // For a nearly parallel pair the focal length is underdetermined.
  const edge = Math.max(w, h);
  const focal2 = -(ax * bx + ay * by) / (m.g * m.h);
  const focal =
    Number.isFinite(focal2) &&
    Math.abs(m.g * m.h) > 0.001 &&
    focal2 > (edge * 0.32) ** 2 &&
    focal2 < (edge * 3) ** 2
      ? Math.sqrt(focal2)
      : edge;
  return Math.hypot(ax, ay, focal * m.g) / Math.hypot(bx, by, focal * m.h);
}
export function straighten(image, corners, maxEdge, ratioOverride) {
  const w = image.naturalWidth,
    h = image.naturalHeight;
  const points = corners.map(([x, y]) => [x * w, y * h]),
    m = mapping(points);
  const ratio = ratioOverride || coverRatio(m, w, h);
  const width = Math.max(
    length(points[0], points[1]),
    length(points[3], points[2]),
  );
  const height = Math.max(
    length(points[0], points[3]),
    length(points[1], points[2]),
  );
  const long = Math.min(maxEdge, Math.max(width, height));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(long * Math.min(1, ratio)));
  out.height = Math.max(1, Math.round(long * Math.min(1, 1 / ratio)));
  const left = Math.max(
      0,
      Math.floor(Math.min(...points.map((p) => p[0]))) - 1,
    ),
    top = Math.max(0, Math.floor(Math.min(...points.map((p) => p[1]))) - 1);
  const cw = Math.min(
      w - left,
      Math.ceil(Math.max(...points.map((p) => p[0]))) - left + 1,
    ),
    ch = Math.min(
      h - top,
      Math.ceil(Math.max(...points.map((p) => p[1]))) - top + 1,
    );
  const src = document.createElement("canvas"),
    scale = Math.min(1, (maxEdge * 1.35) / Math.max(cw, ch));
  src.width = Math.max(1, Math.round(cw * scale));
  src.height = Math.max(1, Math.round(ch * scale));
  const ctx = src.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, src.width, src.height);
  ctx.drawImage(image, left, top, cw, ch, 0, 0, src.width, src.height);
  const sw = src.width,
    sh = src.height,
    pixels = ctx.getImageData(0, 0, sw, sh).data;
  const dest = out.getContext("2d"),
    output = dest.createImageData(out.width, out.height);
  const sx = sw / cw,
    sy = sh / ch,
    iw = 1 / out.width;
  let offset = 0;
  for (let y = 0; y < out.height; y++) {
    const v = (y + 0.5) / out.height;
    let tx = m.b * v + m.c + 0.5 * iw * m.a,
      ty = m.e * v + m.f + 0.5 * iw * m.d,
      den = m.h * v + 1 + 0.5 * iw * m.g;
    for (
      let x = 0;
      x < out.width;
      x++, offset += 4, tx += m.a * iw, ty += m.d * iw, den += m.g * iw
    ) {
      const px = clamp((tx / den - left) * sx - 0.5, 0, sw - 1),
        py = clamp((ty / den - top) * sy - 0.5, 0, sh - 1);
      const x0 = Math.floor(px),
        y0 = Math.floor(py),
        c00 = (y0 * sw + x0) * 4,
        c10 = c00 + (x0 + 1 < sw ? 4 : 0),
        c01 = c00 + (y0 + 1 < sh ? sw * 4 : 0),
        c11 = c01 + c10 - c00;
      const fx = px - x0,
        fy = py - y0;
      for (let k = 0; k < 3; k++)
        output.data[offset + k] =
          (pixels[c00 + k] * (1 - fx) + pixels[c10 + k] * fx) * (1 - fy) +
          (pixels[c01 + k] * (1 - fx) + pixels[c11 + k] * fx) * fy;
      output.data[offset + 3] = 255;
    }
  }
  dest.putImageData(output, 0, 0);
  src.width = src.height = 1;
  return out;
}
