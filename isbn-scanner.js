// Only one frame is being sampled at a time. Closing the scanner also releases
// the worker if a decode is in progress.
export function createIsbnScanner() {
  let worker = null,
    pending = null,
    closed = false,
    localDecoder,
    canvas;
  function disableWorker() {
    worker?.terminate();
    worker = null;
    pending?.({ unavailable: true });
    pending = null;
  }
  if (
    typeof Worker === "function" &&
    typeof OffscreenCanvas === "function" &&
    typeof createImageBitmap === "function"
  ) {
    try {
      worker = new Worker(new URL("./isbn-worker.js", import.meta.url), {
        type: "module",
      });
      worker.onerror = disableWorker;
      worker.onmessageerror = disableWorker;
      worker.onmessage = ({ data }) => {
        pending?.(data);
        pending = null;
      };
    } catch {
      disableWorker();
    }
  }

  return {
    async read(source, exhaustive = true) {
      if (closed) return null;
      if (worker) {
        let bitmap;
        try {
          bitmap = await createImageBitmap(source);
          if (closed) return null;
          if (worker) {
            const reply = await new Promise((resolve, reject) => {
              pending = resolve;
              try {
                worker.postMessage({ bitmap, exhaustive }, [bitmap]);
              } catch (e) {
                pending = null;
                reject(e);
              }
            });
            if (!reply.unavailable) return reply.code;
            disableWorker();
          }
        } catch {
          disableWorker();
        } finally {
          bitmap?.close();
        }
      }
      if (closed) return null;
      if (!localDecoder) {
        const { createDecoder } = await import("./isbn-decoder.js");
        if (closed) return null;
        localDecoder = createDecoder();
      }
      if (!canvas) canvas = document.createElement("canvas");
      const w = source.videoWidth || source.width,
        h = source.videoHeight || source.height;
      if (!w || !h) return null;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      canvas
        .getContext("2d", { willReadFrequently: true })
        .drawImage(source, 0, 0);
      return localDecoder(canvas, exhaustive);
    },
    close() {
      closed = true;
      disableWorker();
    },
  };
}
