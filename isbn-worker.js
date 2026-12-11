import { createDecoder } from "./isbn-decoder.js";

const decode = createDecoder();
const frame = new OffscreenCanvas(1, 1);
const context = frame.getContext("2d", { willReadFrequently: true });
self.onmessage = ({ data: { bitmap, exhaustive } }) => {
  try {
    if (frame.width !== bitmap.width || frame.height !== bitmap.height) {
      frame.width = bitmap.width;
      frame.height = bitmap.height;
    }
    context.drawImage(bitmap, 0, 0);
    self.postMessage({ code: decode(frame, exhaustive) });
  } catch {
    // Let the caller try the DOM canvas path if worker canvas APIs fail.
    self.postMessage({ unavailable: true });
  } finally {
    bitmap.close();
  }
};
