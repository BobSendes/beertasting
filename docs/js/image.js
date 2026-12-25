/**
 * Client-side beer photo resizer & JPEG compressor.
 * Keeps images crisp on mobile (max 720px) and lightweight (< 180 KB) for direct Firestore storage.
 */

const MAX_DIMENSION = 720;
const MAX_DATA_URL_LENGTH = 240_000; // ~180 KB binary, well below Firestore 1 MB doc limit

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Bild konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Ungültiges Bildformat."));
    img.src = src;
  });
}

/**
 * @param {File} file
 * @returns {Promise<{dataUrl: string, sizeKb: number}>}
 */
export async function compressBeerImage(file) {
  if (!file) throw new Error("Keine Datei ausgewählt.");
  if (!file.type || !file.type.startsWith("image/")) {
    throw new Error("Bitte wähle eine Bilddatei (JPG, PNG, WebP, HEIC) aus.");
  }

  const rawUrl = await readFileAsDataUrl(file);
  const img = await loadImage(rawUrl);

  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;

  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    if (width >= height) {
      height = Math.round((height * MAX_DIMENSION) / width);
      width = MAX_DIMENSION;
    } else {
      width = Math.round((width * MAX_DIMENSION) / height);
      height = MAX_DIMENSION;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext("2d");
  // Warm cream background in case of transparent PNG
  ctx.fillStyle = "#FAF3E3";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  let quality = 0.74;
  let dataUrl = canvas.toDataURL("image/jpeg", quality);

  while (dataUrl.length > MAX_DATA_URL_LENGTH && quality > 0.35) {
    quality -= 0.12;
    dataUrl = canvas.toDataURL("image/jpeg", quality);
  }

  if (dataUrl.length > 350_000) {
    // Secondary resize pass for extremely detailed photos
    const small = document.createElement("canvas");
    small.width = Math.round(canvas.width * 0.65);
    small.height = Math.round(canvas.height * 0.65);
    const sctx = small.getContext("2d");
    sctx.fillStyle = "#FAF3E3";
    sctx.fillRect(0, 0, small.width, small.height);
    sctx.drawImage(canvas, 0, 0, small.width, small.height);
    dataUrl = small.toDataURL("image/jpeg", 0.65);
  }

  const sizeKb = Math.round((dataUrl.length * 0.75) / 1024);
  return { dataUrl, sizeKb };
}
