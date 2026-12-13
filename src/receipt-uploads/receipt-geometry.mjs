import openCV from "@techstark/opencv-js";
const cv = await openCV;

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function ordered(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const ring = [...points].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );
  const first = ring.reduce(
    (k, p, i) => (p.x + p.y < ring[k].x + ring[k].y ? i : k),
    0,
  );
  return [...ring.slice(first), ...ring.slice(0, first)];
}

function contentBounds(small, gray, inkPoints) {
  // On white tables the paper can disappear. Group printed characters to bound the content.
  const ink = new cv.Mat(),
    labels = new cv.Mat(),
    stats = new cv.Mat(),
    centers = new cv.Mat();
  const joined = new cv.Mat(),
    contours = new cv.MatVector(),
    hierarchy = new cv.Mat();
  const pad = cv.Mat.ones(23, 23, cv.CV_8U);
  try {
    cv.adaptiveThreshold(
      gray,
      ink,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      31,
      8,
    );
    const n = cv.connectedComponentsWithStats(
      ink,
      labels,
      stats,
      centers,
      8,
      cv.CV_32S,
    );
    const keep = new Uint8Array(n);
    const statsData = stats.data32S;
    for (let i = 1; i < n; i++) {
      const [x, y, w, h, area] = statsData.subarray(i * 5, i * 5 + 5);
      if (
        w > 25 ||
        h > 25 ||
        area < 2 ||
        area > 200 ||
        Math.max(w / h, h / w) > 8
      )
        continue;
      const offset =
        3 * ((y + Math.floor(h / 2)) * small.cols + x + Math.floor(w / 2));
      const r = small.data[offset],
        g = small.data[offset + 1],
        b = small.data[offset + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) < 45) {
        keep[i] = 1;
        if (area >= 4) inkPoints.push({ x: x + w / 2, y: y + h / 2 });
      }
    }
    const ids = labels.data32S,
      pixels = ink.data;
    for (let i = 0; i < ids.length; i++) pixels[i] = keep[ids[i]] ? 255 : 0;
    cv.dilate(ink, joined, pad);
    cv.findContours(
      joined,
      contours,
      hierarchy,
      cv.RETR_EXTERNAL,
      cv.CHAIN_APPROX_SIMPLE,
    );
    let candidate = null;
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      try {
        const rect = cv.minAreaRect(c),
          w = rect.size.width,
          h = rect.size.height;
        if (
          Math.min(w, h) < 24 ||
          Math.max(w / h, h / w) < 1.4 ||
          w * h > 0.86 * small.rows * small.cols
        )
          continue;
        const a = cv.contourArea(c);
        if (a < 0.014 * small.cols * small.rows || candidate?.a >= a) continue;
        // Include separated header and footer marks around the dense body text.
        rect.size.width *= w > h ? 1.3 : 1.12;
        rect.size.height *= h > w ? 1.3 : 1.12;
        const pts = cv.RotatedRect.points(rect);
        candidate = {
          a,
          points: ordered(
            pts.map((p) => ({
              x: Math.max(0, Math.min(p.x, small.cols - 1)),
              y: Math.max(0, Math.min(p.y, small.rows - 1)),
            })),
          ),
        };
      } finally {
        c.delete();
      }
    }
    return candidate?.points;
  } finally {
    pad.delete();
    hierarchy.delete();
    contours.delete();
    joined.delete();
    centers.delete();
    stats.delete();
    labels.delete();
    ink.delete();
  }
}

// Fit a straight paper edge near a coarse prediction. Evaluate the edge along
// its length so a letter, crease, or bright spot cannot win on contrast alone.
function fitBoundary(
  pixelAt,
  ink,
  {
    along,
    outward,
    origin,
    halfSpan,
    expected,
    minOffset,
    maxOffset,
    maxTilt,
    preferOuter = false,
  },
) {
  const value = (t, offset) =>
    pixelAt(
      origin.x + along.x * t + outward.x * offset,
      origin.y + along.y * t + outward.y * offset,
    );
  // Estimate the outer ink envelope in strips along the proposed edge.
  const groups = Array.from({ length: 12 }, () => []);
  for (const p of ink) {
    const x = p.x - origin.x,
      y = p.y - origin.y,
      t = x * along.x + y * along.y,
      d = x * outward.x + y * outward.y;
    const bin = Math.floor(((t / halfSpan + 1) * groups.length) / 2);
    if (bin >= 0 && bin < groups.length && d <= expected * 1.2 && d >= 0)
      groups[bin].push(d);
  }
  const limits = groups.map((g, i) => {
    g.sort((x, y) => x - y);
    return {
      t: halfSpan * ((2 * (i + 0.5)) / groups.length - 1),
      d: g.length >= 3 ? g[Math.floor(0.98 * (g.length - 1))] : -Infinity,
    };
  });
  let best = null,
    soft = null;
  const samples = 48;
  function score(offset, tilt) {
    let intrusion = 0,
      largest = 0;
    for (const g of limits) {
      const excess = Math.max(0, g.d + 1.5 - offset - tilt * g.t);
      intrusion += excess;
      largest = Math.max(largest, excess);
    }
    // A reflection can introduce one spurious group beyond the paper.
    intrusion -= largest;
    if (intrusion > limits.length * 1.4) return;
    let evidence = 0,
      supported = 0,
      available = 0,
      softEvidence = 0,
      softCount = 0;
    for (let i = 0; i < samples; i++) {
      const t = halfSpan * ((2 * (i + 0.5)) / samples - 1);
      const d = offset + t * tilt;
      const inside = value(t, d - 2),
        outside = value(t, d + 2);
      if (!Number.isFinite(inside + outside)) continue;
      const contrast = Math.abs(inside - outside);
      const surrounding = Math.abs(value(t, d + 3) - value(t, d + 6));
      const response = Math.max(
        0,
        contrast - 0.7 * (Number.isFinite(surrounding) ? surrounding : 0),
      );
      evidence += Math.min(15, response);
      if (response >= 2) supported++;
      if (preferOuter) {
        const ridge = 0.85 * Math.abs(inside + outside - 2 * value(t, d));
        const weak = Math.max(
          response,
          ridge - 0.7 * (Number.isFinite(surrounding) ? surrounding : 0),
        );
        softEvidence += Math.min(5, weak);
        if (weak >= 1.7) softCount++;
      }
      available++;
    }
    if (available < 0.85 * samples) return;
    const support = supported / samples;
    const rank =
      (evidence / samples) * support -
      intrusion / limits.length -
      0.8 * Math.abs(offset / expected - 1);
    if (preferOuter) {
      const coverage = softCount / samples;
      const weakRank =
        (softEvidence / samples) * coverage -
        intrusion / limits.length -
        Math.abs(offset / expected - 1);
      if (
        coverage >= 0.52 &&
        weakRank >= 1.6 &&
        (!soft || weakRank > soft.rank)
      )
        soft = { offset, tilt, rank: weakRank, support: coverage };
    }
    if (!best || rank > best.rank) best = { offset, tilt, rank, support };
  }
  const step = Math.max(1.5, (maxOffset - minOffset) / 65);
  const angleStep = Math.max(0.003, 2 / halfSpan);
  for (let offset = minOffset; offset <= maxOffset; offset += step) {
    for (let tilt = -maxTilt; tilt <= maxTilt; tilt += angleStep)
      score(offset, tilt);
  }
  if (!best) return null;
  const center = best;
  for (let d = -step; d <= step; d += 0.5) {
    for (let s = -angleStep; s <= angleStep; s += angleStep / 5)
      score(center.offset + d, center.tilt + s);
  }
  // At receipt ends, a printed rule may be stronger than the nearby paper shadow.
  if (
    soft &&
    soft.offset > best.offset &&
    soft.offset - best.offset < expected * (soft.support > 0.85 ? 0.2 : 0.1)
  )
    best = soft;
  if (best.support < 0.52 || best.rank < 1.6) return null;
  const normal = {
    x: outward.x - best.tilt * along.x,
    y: outward.y - best.tilt * along.y,
  };
  return {
    ...normal,
    c: normal.x * origin.x + normal.y * origin.y + best.offset,
  };
}

function paperAroundText(gray, region, ink) {
  let [a, b, c, d] = region;
  if (distance(a, b) < distance(b, c)) [a, b, c, d] = [b, c, d, a];
  const center = {
    x: (a.x + b.x + c.x + d.x) / 4,
    y: (a.y + b.y + c.y + d.y) / 4,
  };
  const dx = b.x + c.x - a.x - d.x,
    dy = b.y + c.y - a.y - d.y;
  const length = Math.hypot(dx, dy) / 2,
    width = (distance(b, c) + distance(a, d)) / 2;
  if (width < 24 || length < 1.3 * width) return null;
  const u = { x: dx / (2 * length), y: dy / (2 * length) },
    v = { x: -u.y, y: u.x };
  const pixels = gray.data,
    w = gray.cols,
    h = gray.rows;
  function pixelAt(x, y) {
    if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return NaN;
    const ix = Math.floor(x),
      iy = Math.floor(y),
      fx = x - ix,
      fy = y - iy,
      k = iy * w + ix;
    return (
      (pixels[k] * (1 - fx) + pixels[k + 1] * fx) * (1 - fy) +
      (pixels[k + w] * (1 - fx) + pixels[k + w + 1] * fx) * fy
    );
  }
  const reverse = (p) => ({ x: -p.x, y: -p.y });
  const side = {
    along: u,
    origin: center,
    halfSpan: length * 0.34,
    expected: width * 0.46,
    minOffset: width * 0.16,
    maxOffset: width * 0.76,
    maxTilt: Math.min(0.4, (width / length) * 0.95),
  };
  const left = fitBoundary(pixelAt, ink, { ...side, outward: reverse(v) });
  const right = fitBoundary(pixelAt, ink, { ...side, outward: v });
  if (!left || !right) return null;
  function intersection(p, q) {
    const det = p.x * q.y - p.y * q.x;
    if (Math.abs(det) < 0.12) return null;
    return {
      x: (p.c * q.y - p.y * q.c) / det,
      y: (p.x * q.c - p.c * q.x) / det,
    };
  }
  function endEdge(direction) {
    const guess = {
      x: center.x + direction.x * length * 0.49,
      y: center.y + direction.y * length * 0.49,
    };
    const across = {
      ...direction,
      c: direction.x * guess.x + direction.y * guess.y,
    };
    const l = intersection(left, across),
      r = intersection(right, across);
    if (!l || !r) return null;
    const acrossWidth = distance(l, r);
    const offset =
      ((l.x + r.x) / 2 - center.x) * v.x + ((l.y + r.y) / 2 - center.y) * v.y;
    const origin = { x: center.x + offset * v.x, y: center.y + offset * v.y };
    return fitBoundary(pixelAt, ink, {
      along: v,
      outward: direction,
      origin,
      halfSpan: acrossWidth * 0.47,
      expected: length * 0.49,
      minOffset: length * 0.37,
      maxOffset: length * 0.72,
      maxTilt: 0.57,
      preferOuter: true,
    });
  }
  // Only intersect lines when both sides and both ends have support.
  const top = endEdge(reverse(u)),
    bottom = endEdge(u);
  if (!top || !bottom) return null;
  const corners = [
    intersection(left, top),
    intersection(right, top),
    intersection(right, bottom),
    intersection(left, bottom),
  ];
  if (
    corners.some((p) => !p || p.x < 0 || p.x > w - 1 || p.y < 0 || p.y > h - 1)
  )
    return null;
  for (let i = 0; i < 4; i++) {
    const p = corners[i],
      q = corners[(i + 1) % 4],
      r = corners[(i + 2) % 4];
    if ((q.x - p.x) * (r.y - q.y) - (q.y - p.y) * (r.x - q.x) >= 0) return null;
  }
  return ordered(corners);
}

export function findPaper(image) {
  const owned = [];
  const own = (m) => (owned.push(m), m);
  let best = null;
  try {
    const small = own(new cv.Mat());
    const scale = Math.min(1, 1000 / Math.max(image.cols, image.rows));
    cv.resize(
      image,
      small,
      new cv.Size(
        Math.round(image.cols * scale),
        Math.round(image.rows * scale),
      ),
      0,
      0,
      cv.INTER_AREA,
    );
    const gray = own(new cv.Mat()),
      blur = own(new cv.Mat()),
      hsv = own(new cv.Mat());
    cv.cvtColor(small, gray, cv.COLOR_RGB2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    cv.cvtColor(small, hsv, cv.COLOR_RGB2HSV);
    const edges = own(new cv.Mat()),
      mask = own(new cv.Mat());
    const kernel = own(cv.Mat.ones(5, 5, cv.CV_8U));
    function inspect(binary) {
      const contours = new cv.MatVector(),
        hierarchy = new cv.Mat();
      try {
        cv.findContours(
          binary,
          contours,
          hierarchy,
          cv.RETR_LIST,
          cv.CHAIN_APPROX_SIMPLE,
        );
        for (let i = 0; i < contours.size(); i++) {
          const contour = contours.get(i),
            poly = new cv.Mat();
          try {
            const area = Math.abs(cv.contourArea(contour));
            const fraction = area / (small.cols * small.rows);
            if (fraction < 0.035 || fraction > 0.93) continue;
            cv.approxPolyDP(
              contour,
              poly,
              0.022 * cv.arcLength(contour, true),
              true,
            );
            if (poly.rows !== 4 || !cv.isContourConvex(poly)) continue;
            const pts = ordered(
              Array.from({ length: 4 }, (_, j) => ({
                x: poly.data32S[2 * j],
                y: poly.data32S[2 * j + 1],
              })),
            );
            const [a, b, c, d] = pts;
            const u = (distance(a, b) + distance(c, d)) / 2,
              v = (distance(a, d) + distance(b, c)) / 2;
            const aspect = Math.max(u, v) / Math.min(u, v);
            if (aspect < 1.2 || aspect > 12) continue;
            const border = pts.filter(
              (p) =>
                p.x <= 2 ||
                p.y <= 2 ||
                p.x >= small.cols - 3 ||
                p.y >= small.rows - 3,
            ).length;
            const fit = Math.min(1, area / (u * v));
            const score =
              Math.sqrt(fraction) *
              fit *
              Math.min(1, aspect / 3) *
              (1 - 0.13 * border);
            if (!best || score > best.score)
              best = {
                score,
                points: pts.map((p) => ({
                  x: (p.x * image.cols) / small.cols,
                  y: (p.y * image.rows) / small.rows,
                })),
              };
          } finally {
            poly.delete();
            contour.delete();
          }
        }
      } finally {
        hierarchy.delete();
        contours.delete();
      }
    }
    for (const [low, high] of [
      [18, 55],
      [5, 18],
      [35, 100],
    ]) {
      cv.Canny(blur, edges, low, high);
      cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, kernel);
      inspect(edges);
    }
    const lower = own(
      new cv.Mat(hsv.rows, hsv.cols, hsv.type(), new cv.Scalar(0, 0, 65, 0)),
    );
    const upper = own(
      new cv.Mat(
        hsv.rows,
        hsv.cols,
        hsv.type(),
        new cv.Scalar(180, 48, 255, 0),
      ),
    );
    cv.inRange(hsv, lower, upper, mask);
    cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel);
    inspect(mask);
    const area = (q) =>
      Math.abs(
        q.reduce((sum, p, i) => {
          const n = q[(i + 1) % 4];
          return sum + p.x * n.y - p.y * n.x;
        }, 0),
      ) / 2;
    const paperArea = best ? area(best.points) : 0;
    if (best && paperArea < 0.42 * image.cols * image.rows)
      return { points: best.points, method: "paper" };
    const inkPoints = [];
    const region = contentBounds(small, gray, inkPoints);
    if (best && (!region || paperArea * scale * scale < 1.6 * area(region)))
      return { points: best.points, method: "paper" };
    if (region) {
      const boundary = paperAroundText(gray, region, inkPoints);
      return {
        points: (boundary ?? region).map((p) => ({
          x: (p.x * image.cols) / small.cols,
          y: (p.y * image.rows) / small.rows,
        })),
        method: boundary ? "guided" : "text",
      };
    }
    return { points: null, method: "frame" };
  } finally {
    for (const m of owned.reverse()) m.delete();
  }
}

export function warp(image, corners) {
  const [a, b, c, d] = corners;
  const w = Math.max(2, Math.round(Math.max(distance(a, b), distance(d, c))));
  const h = Math.max(2, Math.round(Math.max(distance(a, d), distance(b, c))));
  const src = cv.matFromArray(
    4,
    1,
    cv.CV_32FC2,
    corners.flatMap((p) => [p.x, p.y]),
  );
  const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [
    0,
    0,
    w - 1,
    0,
    w - 1,
    h - 1,
    0,
    h - 1,
  ]);
  const matrix = cv.getPerspectiveTransform(src, dst),
    result = new cv.Mat();
  try {
    cv.warpPerspective(
      image,
      result,
      matrix,
      new cv.Size(w, h),
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
    );
    return result;
  } catch (e) {
    result.delete();
    throw e;
  } finally {
    matrix.delete();
    dst.delete();
    src.delete();
  }
}
// Only warp a supported paper outline. A text bounding box can cut off
// faint prices. Near-axis landscape photos use the worker's ink-based crop.
export function rectifyPhoto(data, width, height) {
  const image = cv.matFromArray(height, width, cv.CV_8UC3, data);
  try {
    const { points, method } = findPaper(image);
    if (!points || method === "text") return;
    const [a, b, c, d] = points;
    const w = Math.max(distance(a, b), distance(d, c));
    const h = Math.max(distance(a, d), distance(b, c));
    if (Math.min(w, h) < 120 || Math.max(w, h) < Math.max(width, height) * 0.5)
      return;
    const tilt = Math.max(
      Math.abs(a.y - b.y) / w, Math.abs(c.y - d.y) / w,
      Math.abs(a.x - d.x) / h, Math.abs(b.x - c.x) / h,
    );
    if (w > h && width > height && tilt < 0.06) return;
    const page = warp(image, points);
    try {
      return { data: Buffer.from(page.data), width: page.cols, height: page.rows };
    } finally {
      page.delete();
    }
  } finally {
    image.delete();
  }
}

export function annotateBoundary(image, points) {
  const overlay = new cv.Mat();
  try {
    image.copyTo(overlay);
    if (points) {
      for (let i = 0; i < points.length; i++) {
        const p = points[i],
          q = points[(i + 1) % points.length];
        cv.line(
          overlay,
          new cv.Point(Math.round(p.x), Math.round(p.y)),
          new cv.Point(Math.round(q.x), Math.round(q.y)),
          new cv.Scalar(255, 74, 0, 255),
          Math.max(3, Math.round(image.cols / 225)),
        );
      }
    }
    return overlay;
  } catch (error) {
    overlay.delete();
    throw error;
  }
}
