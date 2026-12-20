/**
 * Client-side QR code renderer using qrcode ESM CDN with clean image fallback.
 */

let qrModulePromise = null;

async function loadQrLib() {
  if (!qrModulePromise) {
    qrModulePromise = import("https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm").catch(() => null);
  }
  return qrModulePromise;
}

export async function renderQrInto(container, text) {
  if (!container) return;
  const mod = await loadQrLib();
  const QRCode = mod?.default || mod;
  if (QRCode && typeof QRCode.toString === "function") {
    try {
      const svg = await QRCode.toString(text, {
        type: "svg",
        margin: 1,
        width: 176,
        color: { dark: "#120e0b", light: "#ffffff" },
      });
      container.innerHTML = svg;
      return;
    } catch (_) {
      // fall through to img fallback
    }
  }
  const img = document.createElement("img");
  img.alt = "QR-Code zum Beitreten";
  img.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=6&data=${encodeURIComponent(text)}`;
  container.innerHTML = "";
  container.appendChild(img);
}
