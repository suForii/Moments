/**
 * Finds faces on this device. Pictures never leave the browser for this step.
 * Human finds faces and their landmarks; SFace (OpenCV, Apache-2.0) turns each aligned
 * face into 128 numbers that are compared by cosine distance.
 */
let ready;
function load() {
  ready ??= (async () => {
    const [{ default: Human }, ort] = await Promise.all([
      import('./vendor/human/human.esm.js'),
      import('./vendor/ort/ort.wasm.min.mjs'),
    ]);
    const off = { enabled: false };
    const human = new Human({
      backend: 'webgl',
      modelBasePath: new URL('./vendor/human/models/', import.meta.url).href,
      cacheSensitivity: 0,
      filter: off,
      face: {
        enabled: true,
        detector: {
          rotation: true,
          maxDetected: 30,
          minConfidence: 0.4,
          skipFrames: 0,
          skipTime: 0,
        },
        mesh: { enabled: true },
        iris: off,
        emotion: off,
        antispoof: off,
        liveness: off,
        description: off,
      },
      body: off,
      hand: off,
      object: off,
      gesture: off,
      segmentation: off,
    });
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href;
    const [, sface] = await Promise.all([
      human.load(),
      ort.InferenceSession.create(new URL('./vendor/sface/sface_fp16.onnx', import.meta.url).href, {
        executionProviders: ['wasm'],
      }),
    ]);
    return { human, sface, ort };
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

function crop(source, x, y, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w);
  canvas.height = Math.round(h);
  canvas.getContext('2d').drawImage(source, x, y, w, h, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function overlaps(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
    h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 && (w * h) / Math.min(a.w * a.h, b.w * b.h) > 0.4;
}

// Where the eyes, nose tip and mouth corners sit in the 112x112 face SFace expects.
const TEMPLATE = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

// Eye centres, nose tip and mouth corners from the face mesh, left to right in the image.
function landmarks(mesh, dx, dy) {
  const at = (...ix) => [
    ix.reduce((s, k) => s + mesh[k][0], 0) / ix.length + dx,
    ix.reduce((s, k) => s + mesh[k][1], 0) / ix.length + dy,
  ];
  const byX = (p, q) => p[0] - q[0];
  const [eyeL, eyeR] = [at(33, 133, 159, 145), at(362, 263, 386, 374)].sort(byX);
  const [mouthL, mouthR] = [at(61), at(291)].sort(byX);
  return [eyeL, eyeR, at(1), mouthL, mouthR];
}

// Rotation, scale and shift that best maps the landmarks onto the template.
function fit(src) {
  const n = src.length,
    mean = (pts, i) => pts.reduce((s, p) => s + p[i], 0) / n;
  const [sx, sy, tx, ty] = [mean(src, 0), mean(src, 1), mean(TEMPLATE, 0), mean(TEMPLATE, 1)];
  let a = 0,
    b = 0,
    norm = 0;
  src.forEach(([x, y], i) => {
    const [px, py, qx, qy] = [x - sx, y - sy, TEMPLATE[i][0] - tx, TEMPLATE[i][1] - ty];
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    norm += px * px + py * py;
  });
  a /= norm;
  b /= norm;
  return [a, b, -b, a, tx - (a * sx - b * sy), ty - (b * sx + a * sy)];
}

const SIZE = 112;
async function describe({ sface, ort }, image, points) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.setTransform(...fit(points));
  g.drawImage(image, 0, 0);
  const px = g.getImageData(0, 0, SIZE, SIZE).data,
    plane = SIZE * SIZE,
    input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    input[i] = px[i * 4];
    input[plane + i] = px[i * 4 + 1];
    input[2 * plane + i] = px[i * 4 + 2];
  }
  const out = await sface.run({
    [sface.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]),
  });
  const v = Array.from(out[sface.outputNames[0]].data),
    length = Math.hypot(...v);
  if (!(length > 0)) return null;
  return v.map((n) => Math.round((n / length) * 1e5) / 1e5);
}

let queue = Promise.resolve();
/** Returns [{ embedding, box, score, x, y, w, h, yaw }]. Calls are run one at a time. */
export function findFaces(blob, { tiles = true } = {}) {
  const job = queue.then(() => scan(blob, tiles));
  queue = job.catch(() => {});
  return job;
}
async function scan(blob, tiles) {
  const models = await load(),
    image = await createImageBitmap(blob),
    { width: W, height: H } = image;
  // The detector shrinks its input, so small faces in group photos need a closer look.
  const areas = [[0, 0, W, H]];
  if (tiles)
    for (const x of [0, 0.45])
      for (const y of [0, 0.45]) areas.push([x * W, y * H, W * 0.55, H * 0.55]);
  const found = [];
  try {
    for (const [x, y, w, h] of areas) {
      const result = await models.human.detect(crop(image, x, y, w, h));
      if (result.error) throw new Error('Face detection failed on this device.');
      for (const face of result.face) {
        const [bx, by, bw, bh] = face.box;
        if (!(face.mesh?.length >= 468) || face.score < 0.5 || Math.min(bw, bh) < 32) continue;
        const item = {
          x: x + bx,
          y: y + by,
          w: bw,
          h: bh,
          score: face.score,
          yaw: face.rotation?.angle?.yaw ?? 0,
        };
        if (found.some((other) => overlaps(item, other))) continue;
        const embedding = await describe(models, image, landmarks(face.mesh, x, y));
        // Where the face is, as fractions of the picture, so it can be pointed out later.
        const box = [item.x / W, item.y / H, item.w / W, item.h / H].map(
          (n) => Math.round(Math.min(Math.max(n, 0), 1) * 1e4) / 1e4,
        );
        if (embedding) found.push({ ...item, box, embedding });
        if (found.length === 60) return found;
      }
    }
    return found;
  } finally {
    image.close();
  }
}
