import cvPromise from "@techstark/opencv-js";
import { findPaper, annotateBoundary, warp } from "../../src/receipt-uploads/receipt-geometry.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const cv = await cvPromise;

test("low-contrast converging paper edges determine the warp, and the overlay cannot affect it", () => {
  const width = 480,
    height = 640;
  const data = Buffer.alloc(3 * width * height, 242);
  const corners = [
    { x: 185, y: 62 },
    { x: 285, y: 62 },
    { x: 327, y: 568 },
    { x: 153, y: 568 },
  ];
  for (let y = 62; y <= 568; y++) {
    const t = (y - 62) / 506;
    const left = Math.round(185 - 32 * t),
      right = Math.round(285 + 42 * t);
    for (let x = left; x <= right; x++) {
      const offset = 3 * (y * width + x);
      const col = Math.floor(((x - left) * 100) / (right - left));
      const letter =
        y > 98 &&
        y < 536 &&
        (y - 98) % 18 < 7 &&
        col > 8 &&
        col < 92 &&
        col % 8 < 4;
      data.fill(letter ? 78 : 247, offset, offset + 3);
    }
  }
  const image = cv.matFromArray(height, width, cv.CV_8UC3, data);
  try {
    const { method, points } = findPaper(image);
    assert.equal(method, "guided");
    for (const [i, p] of points.entries())
      assert.ok(
        Math.hypot(p.x - corners[i].x, p.y - corners[i].y) < 12,
        JSON.stringify(points),
      );
    const marked = annotateBoundary(image, points);
    try {
      assert.notDeepEqual(Buffer.from(marked.data), data);
      assert.deepEqual(Buffer.from(image.data), data);
      const page = warp(image, points);
      try {
        for (let i = 0; i < page.data.length; i += 3)
          assert.equal(page.data[i], page.data[i + 1]);
      } finally {
        page.delete();
      }
    } finally {
      marked.delete();
    }
  } finally {
    image.delete();
  }
});
test("a uniform white frame has no paper boundary", () => {
  const frame = new cv.Mat(
    320,
    480,
    cv.CV_8UC3,
    new cv.Scalar(240, 240, 240, 255),
  );
  try {
    assert.deepEqual(findPaper(frame), { method: "frame", points: null });
  } finally {
    frame.delete();
  }
});
