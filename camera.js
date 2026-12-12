const cameraPreference = "baza-test-obiektyw";
function storedCamera() {
  try {
    return localStorage.getItem(cameraPreference);
  } catch {
    return "";
  }
}

function lensScore(device) {
  const name = device.label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ł/g, "l");
  if (
    /front|user.face|przedn|selfie|ultra|fish.?eye|rybie|0[.,][5-8]\s*[x×]|telephoto|teleobiektyw|tele lens|macro|makro|depth|glebi/.test(
      name,
    )
  )
    return -1;
  const rear = /back|rear|environment|tyl|traseir|arriere|ruck/.test(name);
  if (!rear)
    return /\b(main|standard|glowny)\b.*(camera|aparat)|\b1[.,]?0?\s*[x×]/.test(
      name,
    )
      ? 2
      : 0;
  if (/dual|triple|potrojn|podwojn/.test(name)) return 1;
  return /wide|szerokokat|standard|glown|main|\b1\s*[x×]/.test(name) ? 4 : 2;
}

export async function rearCamera(selected = "", width = 1920) {
  const media = navigator.mediaDevices;
  if (!media?.getUserMedia)
    throw Error(
      "Aparat wymaga połączenia HTTPS i przeglądarki z obsługą kamery.",
    );
  const open = (deviceId) =>
    media.getUserMedia({
      video: {
        ...(deviceId
          ? { deviceId: { exact: deviceId } }
          : { facingMode: { ideal: "environment" } }),
        width: { ideal: width },
        height: { ideal: Math.round(width * 0.75) },
      },
      audio: false,
    });
  let stream = await open(selected);
  try {
    let devices = [];
    try {
      devices = (await media.enumerateDevices()).filter(
        (d) => d.kind === "videoinput" && d.deviceId,
      );
    } catch {
      /* Single camera or restricted list. */
    }
    const currentId = () =>
      stream.getVideoTracks()[0]?.getSettings?.().deviceId ||
      devices.find((d) => d.label === stream.getVideoTracks()[0]?.label)
        ?.deviceId ||
      "";
    if (!selected) {
      const current = devices.find((d) => d.deviceId === currentId());
      const savedId = storedCamera();
      const preferred = devices.find((d) => d.deviceId === savedId);
      const best = devices.reduce(
        (best, d) => (lensScore(d) > (best ? lensScore(best) : 0) ? d : best),
        null,
      );
      const target =
        preferred ||
        (best && lensScore(best) > (current ? lensScore(current) : 0)
          ? best
          : null);
      if (target && target.deviceId !== currentId()) {
        const previous = currentId();
        stream.getTracks().forEach((t) => t.stop());
        try {
          stream = await open(target.deviceId);
        } catch {
          stream = previous
            ? await open(previous).catch(() => open(""))
            : await open("");
        }
      }
    }
    const track = stream.getVideoTracks()[0];
    try {
      const caps = track.getCapabilities?.() || {};
      const settings = track.getSettings?.() || {};
      const advanced = [];
      if (caps.focusMode?.includes("continuous"))
        advanced.push({ focusMode: "continuous" });
      if (
        caps.zoom &&
        caps.zoom.min <= 1 &&
        caps.zoom.max >= 1 &&
        settings.zoom !== 1
      )
        advanced.push({ zoom: 1 });
      if (advanced.length) await track.applyConstraints({ advanced });
    } catch {
      /* Optional camera controls vary by browser and device. */
    }
    if (selected) {
      try {
        localStorage.setItem(cameraPreference, selected);
      } catch {
        /* Storage is optional. */
      }
    }
    return { stream, devices, deviceId: currentId() || selected };
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    throw error;
  }
}
