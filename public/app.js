(() => {
  const $ = (id) => document.getElementById(id);
  const gallery = $("gallery");
  const statusEl = $("status");
  const dialog = $("uploadDialog");
  const queueEl = $("queue");
  const startBtn = $("startUpload");
  const drop = $("drop");
  const hint = $("hint");

  // Files bigger than this are sent in chunks (needed for videos; Workers accept ~100 MB per request).
  const CHUNK_THRESHOLD = window.MULTIPART_THRESHOLD || 20 * 1024 * 1024;
  const CHUNK_SIZE = 10 * 1024 * 1024;

  let photos = [];          // in display order, newest first
  const seen = new Set();
  let order = "oldest";      // "oldest" or "newest", by when each was taken
  try { order = localStorage.getItem("sortOrder") === "newest" ? "newest" : "oldest"; } catch (_) {}
  let maxVideoSeconds = 120;
  let pending = [];         // { file, li, bar, kind, duration }
  let uploading = false;

  const defaultHint = hint.textContent;

  // ---------- Who can delete what ----------
  // Each phone gets a random key; uploads are tagged with its hash so the guest can delete them later.
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (_) {} },
  };
  let deviceKey = store.get("deviceKey");
  if (!/^[0-9a-f]{32}$/.test(deviceKey || "")) {
    const r = new Uint8Array(16);
    crypto.getRandomValues(r);
    deviceKey = [...r].map((b) => b.toString(16).padStart(2, "0")).join("");
    store.set("deviceKey", deviceKey);
  }
  let myHash = "";
  if (crypto.subtle) {
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceKey)).then((buf) => {
      myHash = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }).catch(() => {});
  }
  let adminPassword = store.get("adminPassword") || "";
  const canDelete = (p) => Boolean(adminPassword) || (myHash && p.owner === myHash);
  const shown = () => (order === "newest" ? photos.slice().reverse() : photos);

  try {
    $("name").value = localStorage.getItem("guestName") || "";
  } catch (_) {}

  // ---------- Config ----------
  fetch("/api/config").then((r) => r.json()).then((cfg) => {
    if (cfg.maxVideoSeconds) {
      maxVideoSeconds = cfg.maxVideoSeconds;
      $("videoLimit").textContent = "up to " + fmtLimit().replace("minutes", "min").replace("minute", "min");
    }
    if (cfg.title) {
      $("title").textContent = cfg.title;
      document.title = cfg.title + " · Photos";
    }
    if (cfg.tagline) $("tagline").textContent = cfg.tagline;
    if (cfg.subtitle) $("subtitle").textContent = cfg.subtitle;
    if (cfg.icon) {
      const link = document.querySelector('link[rel="icon"]');
      if (link) link.href = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">${encodeURIComponent(cfg.icon)}</text></svg>`;
    }
  }).catch(() => {});

  const isVideo = (file) => (file.type || "").startsWith("video/");
  const fmtLimit = () => maxVideoSeconds % 60 === 0
    ? `${maxVideoSeconds / 60} minute${maxVideoSeconds === 60 ? "" : "s"}`
    : `${maxVideoSeconds} seconds`;

  // ---------- Gallery ----------
  async function loadAll() {
    const res = await fetch("/api/photos");
    if (!res.ok) throw new Error("Could not load photos");
    return res.json();
  }

  function tile(p) {
    const btn = document.createElement("button");
    btn.className = "tile";
    btn.type = "button";
    btn.dataset.id = p.id;
    let media;
    if (p.thumb || p.kind !== "video") {
      media = document.createElement("img");
      media.loading = "lazy";
      media.decoding = "async";
      media.src = p.thumb || p.src;
      media.alt = (p.kind === "video" ? "Video" : "Photo") + (p.name ? " from " + p.name : "");
    } else {
      // Video with no preview image: let the browser show its first frame.
      media = document.createElement("video");
      media.muted = true;
      media.playsInline = true;
      media.preload = "metadata";
      media.src = p.src + "#t=0.1";
    }
    if (p.width && p.height) {
      media.style.aspectRatio = p.width + " / " + p.height;
      media.style.height = "auto";
    }
    btn.appendChild(media);
    if (p.kind === "video") {
      const play = document.createElement("span");
      play.className = "play";
      btn.appendChild(play);
    }
    if (p.name) {
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = p.name;
      btn.appendChild(who);
    }
    btn.addEventListener("click", () => openLightbox(shown().findIndex((x) => x.id === p.id)));
    return btn;
  }

  // Draws the whole gallery in the chosen order (photos arrive sorted oldest first).
  function render() {
    const list = shown();
    // Masonry that reads left to right: each item goes into the currently shortest column,
    // so time order runs across the page rather than down one column at a time.
    const n = columnCount();
    const cols = Array.from({ length: n }, () => {
      const c = document.createElement("div");
      c.className = "col";
      return c;
    });
    const heights = new Array(n).fill(0);
    list.forEach((p) => {
      const k = heights.indexOf(Math.min(...heights));
      cols[k].appendChild(tile(p));
      heights[k] += (p.width && p.height ? p.height / p.width : 1) + 0.05;
    });
    gallery.replaceChildren(...cols);
    gallery.dataset.cols = n;
    $("empty").hidden = photos.length > 0;
    const bytes = photos.reduce((n, p) => n + (p.size || 0), 0);
    $("downloadAll").hidden = photos.length === 0;
    $("downloadAllInfo").textContent = `(${photos.length} · ${fmtBytes(bytes)})`;
    document.querySelectorAll(".sort button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.order === order)));
  }

  function columnCount() {
    const w = gallery.clientWidth || window.innerWidth;
    if (w <= 600) return 2;
    return Math.max(2, Math.min(5, Math.floor(w / 270)));
  }
  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (Number(gallery.dataset.cols) !== columnCount()) render(); }, 150);
  });

  function fmtBytes(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(1) + " GB";
    if (n >= 1e6) return Math.round(n / 1e6) + " MB";
    return Math.max(1, Math.round(n / 1e3)) + " KB";
  }

  // Returns how many new items arrived.
  function setPhotos(list) {
    const fresh = list.filter((p) => !seen.has(p.id)).length;
    const gone = photos.length + fresh !== list.length;
    list.forEach((p) => seen.add(p.id));
    if (fresh || gone || !photos.length) {
      photos = list;
      render();
    }
    return fresh;
  }

  async function initialLoad() {
    try {
      statusEl.textContent = "Loading photos…";
      setPhotos((await loadAll()).photos);
      statusEl.textContent = "";
      // A shared link (#photo-<id>) opens that photo straight away.
      const m = /^#photo-(.+)$/.exec(location.hash);
      if (m) openLightbox(shown().findIndex((x) => x.id === decodeURIComponent(m[1])));
    } catch (e) {
      statusEl.textContent = "Couldn't load photos. Please refresh the page.";
    }
  }

  document.querySelectorAll(".sort button").forEach((b) => b.addEventListener("click", () => {
    order = b.dataset.order;
    try { localStorage.setItem("sortOrder", order); } catch (_) {}
    render();
  }));

  async function refresh() {
    try {
      return setPhotos((await loadAll()).photos);
    } catch (e) { return 0; }
  }
  setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  // ---------- Choosing / capturing ----------
  $("openUpload").addEventListener("click", () => dialog.showModal());
  $("cancelUpload").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (e) => { if (uploading) e.preventDefault(); });
  // Closing the panel keeps anything not yet uploaded, so nothing taken is ever lost;
  // only finished uploads are cleared from the list.
  dialog.addEventListener("close", () => {
    if (uploading) return;
    queueEl.querySelectorAll("li.done").forEach((li) => li.remove());
    updateButton();
    if (!pending.some((p) => p.rejected)) hint.textContent = defaultHint;
  });
  // Pressing Enter/Return (e.g. after typing a name) just closes the keyboard.
  $("uploadForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (document.activeElement) document.activeElement.blur();
  });

  // Each camera capture adds one shot to the batch; the guest can tap again for more.
  ["files"].forEach((id) => {
    const input = $(id);
    // Only videos recorded with "Record video" have a length limit; library videos can be any length.
    input.addEventListener("change", () => { queueFiles(input.files); input.value = ""; });
  });

  // ---------- Saving copies to the phone ----------
  // Websites can't write to the photo library directly. On iPhone/iPad the share sheet
  // offers "Save Images" (one tap); elsewhere, files are downloaded, which Android's
  // Gallery and Google Photos show in the "Download" album.
  const isApple = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  function stamp(ms) {
    const d = new Date(ms), p = (n) => String(n).padStart(2, "0");
    return `event-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(ms % 1000).padStart(3, "0")}`;
  }
  function saveToPhone(files) {
    if (isApple && navigator.canShare && navigator.canShare({ files })) {
      navigator.share({ files }).catch(() => {});
      return;
    }
    files.forEach((file, i) => {
      setTimeout(() => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }, i * 400);
    });
  }

  // ---------- In-site camera ----------
  // A phone's own camera app closes after every shot when a website opens it, so the site has
  // its own camera that stays open: guests take as many photos/videos as they like, then tap Done.
  const cam = $("cam");
  const camView = $("camView");
  const camShutter = $("camShutter");
  let camStream = null;
  let camMode = "photo";
  let facing = "environment";
  let captured = [];
  let recorder = null, recChunks = [], recStart = 0, recTimer = null, audioStream = null;

  // ---------- Light (phone flashlight) ----------
  // Websites can't fire a real camera flash, but many Android phones let a site switch the
  // flashlight ("torch") on. Modes: Off -> Flash (light comes on for each photo) -> On (steady).
  // iPhones and some browsers don't allow it, so the button only appears where it works.
  let lightMode = "off";
  const lightModes = ["off", "flash", "on"];
  const lightLabels = { off: "Off", flash: "Flash", on: "On" };
  function videoTrack() { return camStream && camStream.getVideoTracks()[0]; }
  async function setTorch(on) {
    const t = videoTrack();
    if (!t) return;
    try { await t.applyConstraints({ advanced: [{ torch: on }] }); } catch (_) {}
  }
  function updateLightButton() {
    const t = videoTrack();
    const caps = t && t.getCapabilities ? t.getCapabilities() : {};
    const btn = $("camLight");
    btn.hidden = !caps.torch;
    if (btn.hidden) { lightMode = "off"; return; }
    btn.dataset.light = lightMode;
    btn.setAttribute("aria-label", "Light: " + lightLabels[lightMode]);
    $("camLightLabel").textContent = lightLabels[lightMode];
    setTorch(lightMode === "on" || (lightMode === "flash" && Boolean(recorder)));
  }
  $("camLight").addEventListener("click", () => {
    lightMode = lightModes[(lightModes.indexOf(lightMode) + 1) % lightModes.length];
    updateLightButton();
  });

  function stopStream() {
    [camStream, audioStream].forEach((st) => st && st.getTracks().forEach((t) => t.stop()));
    camStream = audioStream = null;
    camView.srcObject = null;
  }

  async function startStream() {
    const hadStream = Boolean(camStream);
    stopStream();
    $("camMsg").hidden = true;
    // Some Android phones can't open the other lens until the first has fully released.
    if (hadStream) await new Promise((r) => setTimeout(r, 250));
    // Try a high resolution first, then plain settings (some phones reject the first).
    // "exact" makes phones really switch lenses; with a softer hint, Android picks
    // whichever camera best matches the resolution (usually the back one) and ignores the flip.
    const attempts = [
      { video: { facingMode: { exact: facing }, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false },
      { video: { facingMode: { exact: facing } }, audio: false },
      { video: { facingMode: { ideal: facing }, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false },
      { video: true, audio: false },
    ];
    let lastErr = null;
    for (const constraints of attempts) {
      try {
        camStream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (e) {
        lastErr = e;
        if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) break;
      }
    }
    if (!camStream) {
      const why = lastErr ? ` (${lastErr.name || "error"})` : "";
      showCamFallback(lastErr && lastErr.name === "NotAllowedError"
        ? "Camera access was blocked. Allow the camera for this site in your browser settings, or use your phone's camera app instead (one shot at a time)."
        : "This browser couldn't open the camera" + why + ". You can use your phone's camera app instead (one shot at a time).");
      return;
    }
    // iPhones need these set as properties, not only attributes, to show a live picture.
    camView.muted = true;
    camView.playsInline = true;
    camView.setAttribute("playsinline", "");
    camView.setAttribute("webkit-playsinline", "");
    camView.srcObject = camStream;
    updateLightButton();
    // Some Android browsers only report the light once the picture is running.
    const streamNow = camStream;
    setTimeout(() => { if (camStream === streamNow) updateLightButton(); }, 1000);
    // Hide the switch button on devices with only one camera.
    navigator.mediaDevices.enumerateDevices?.().then((ds) => {
      $("camFlip").hidden = ds.filter((d) => d.kind === "videoinput").length < 2;
    }).catch(() => {});
    // Mirror the preview only when it really is the selfie camera.
    const settings = camStream.getVideoTracks()[0]?.getSettings?.() || {};
    camView.classList.toggle("mirror", (settings.facingMode || facing) === "user");
    try { await camView.play(); } catch (_) {}
  }

  function showCamFallback(text) {
    $("camMsgText").textContent = text;
    $("camMsg").hidden = false;
  }

  function setMode(mode) {
    if (recorder) return;
    camMode = mode;
    cam.dataset.mode = mode;
    cam.querySelectorAll(".cam-modes button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    camShutter.setAttribute("aria-label", mode === "video" ? "Start recording" : "Take photo");
    $("camHint").textContent = mode === "video"
      ? `Tap to start and stop. Videos can be up to ${fmtLimit()}.`
      : "Tap the button for each photo, then tap Done.";
  }

  function updateCamCount() {
    const n = captured.length;
    $("camCount").textContent = n ? String(n) : "";
    $("camThumb").disabled = !n;
    $("camDone").disabled = !n || Boolean(recorder);
    $("camDone").textContent = n ? `Done (${n})` : "Done";
    const last = captured[n - 1];
    if (last && last.preview) $("camThumb").style.backgroundImage = `url("${last.preview}")`;
  }

  // Size the camera to the part of the screen that's actually visible (phones' address
  // and tool bars make 100vh unreliable), so the shutter button never needs scrolling.
  function fitCamera() {
    if (!cam.open) return;
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    cam.style.top = top + "px";
    cam.style.bottom = "auto";
    cam.style.height = h + "px";
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", fitCamera);
    window.visualViewport.addEventListener("scroll", fitCamera);
  }
  window.addEventListener("resize", fitCamera);
  window.addEventListener("orientationchange", () => setTimeout(fitCamera, 300));

  async function openCamera(mode) {
    captured = [];
    updateCamCount();
    $("camThumb").style.backgroundImage = "";
    setMode(mode);
    try {
      cam.showModal();
      document.documentElement.classList.add("cam-open");
      fitCamera();
    } catch (_) {
      // Very old browsers without <dialog>: go straight to the phone's camera app.
      $(mode === "video" ? "nativeVideo" : "nativePhoto").click();
      return;
    }
    if (!window.isSecureContext && location.protocol === "http:") {
      location.replace("https://" + location.host + location.pathname); // cameras need https
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showCamFallback("This browser can't open the camera here. You can use your phone's camera app instead (one shot at a time).");
      return;
    }
    await startStream();
  }

  async function closeCamera({ keep } = {}) {
    if (recorder) await stopRecording();
    stopStream();
    if (cam.open) cam.close();
    document.documentElement.classList.remove("cam-open");
    const files = keep ? captured.map((c) => c.file) : [];
    captured = [];
    if (files.length) {
      if (!dialog.open) dialog.showModal();
      await queueFiles(files);
    }
  }

  function flash() {
    const f = $("camFlash");
    f.classList.remove("on");
    void f.offsetWidth;
    f.classList.add("on");
  }

  async function takePhoto() {
    if (!camView.videoWidth) {
      await new Promise((res) => { camView.onloadedmetadata = res; setTimeout(res, 1500); });
    }
    const w = camView.videoWidth, h = camView.videoHeight;
    if (!w || !h) return;
    // Flash mode: light up, give the camera a moment to adjust its exposure, then shoot.
    const useFlash = lightMode === "flash" && !$("camLight").hidden;
    if (useFlash) {
      await setTorch(true);
      await new Promise((r) => setTimeout(r, 450));
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(camView, 0, 0, w, h);
    if (useFlash) setTorch(false);
    flash();
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.92));
    if (!blob) return;
    const now = Date.now();
    const file = new File([blob], `${stamp(now)}.jpg`, { type: "image/jpeg", lastModified: now });
    captured.push({ file, preview: URL.createObjectURL(blob) });
    updateCamCount();
  }

  function pickVideoType() {
    const types = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
    return types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || "";
  }

  function fmtTime(sec) {
    return Math.floor(sec / 60) + ":" + String(Math.floor(sec % 60)).padStart(2, "0");
  }

  async function startRecording() {
    if (!camStream || !window.MediaRecorder) {
      showCamFallback("This browser can't record video here. You can use your phone's camera app instead.");
      return;
    }
    const tracks = camStream.getVideoTracks().slice();
    try {
      audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      tracks.push(...audioStream.getAudioTracks());
    } catch (_) { /* record without sound if the mic is blocked */ }
    const mimeType = pickVideoType();
    recorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType, videoBitsPerSecond: 8000000 } : undefined);
    recChunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    recorder.start(1000);
    updateLightButton(); // in Flash mode, the light stays on while recording
    recStart = Date.now();
    cam.classList.add("recording");
    camShutter.setAttribute("aria-label", "Stop recording");
    $("camTimer").hidden = false;
    $("camTimer").textContent = "0:00 / " + fmtTime(maxVideoSeconds);
    recTimer = setInterval(() => {
      const sec = (Date.now() - recStart) / 1000;
      $("camTimer").textContent = fmtTime(sec) + " / " + fmtTime(maxVideoSeconds);
      if (sec >= maxVideoSeconds) stopRecording(); // the time limit is enforced right here
    }, 250);
    updateCamCount();
  }

  function stopRecording() {
    return new Promise((resolve) => {
      if (!recorder) return resolve();
      const r = recorder;
      clearInterval(recTimer);
      r.onstop = () => {
        const type = (r.mimeType || "video/webm").split(";")[0];
        const blob = new Blob(recChunks, { type });
        const now = Date.now();
        const ext = type === "video/mp4" ? "mp4" : "webm";
        const file = new File([blob], `${stamp(recStart)}.${ext}`, { type, lastModified: recStart });
        if (blob.size) captured.push({ file, preview: null });
        recorder = null;
        updateLightButton();
        if (audioStream) { audioStream.getTracks().forEach((t) => t.stop()); audioStream = null; }
        cam.classList.remove("recording");
        $("camTimer").hidden = true;
        camShutter.setAttribute("aria-label", "Start recording");
        $("camThumb").classList.toggle("has-video", true);
        updateCamCount();
        resolve();
      };
      r.stop();
    });
  }

  camShutter.addEventListener("click", () => {
    if (camMode === "photo") takePhoto();
    else if (recorder) stopRecording();
    else startRecording();
  });
  cam.querySelectorAll(".cam-modes button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  $("camFlip").addEventListener("click", () => {
    if (recorder) return;
    facing = facing === "environment" ? "user" : "environment";
    startStream();
  });
  // Finishing: save copies to the phone (if ticked) right away, while the tap still
  // counts as the guest's action (phones only allow saving/sharing from a tap), then add to the batch.
  function finishCamera() {
    if ($("camSave").checked && captured.length) saveToPhone(captured.map((c) => c.file));
    closeCamera({ keep: true });
  }
  $("camClose").addEventListener("click", finishCamera);
  $("camDone").addEventListener("click", finishCamera);
  $("camThumb").addEventListener("click", finishCamera);
  cam.addEventListener("cancel", (e) => { e.preventDefault(); finishCamera(); });
  $("camSave").checked = store.get("saveToPhone") !== "0";
  $("camSave").addEventListener("change", () => store.set("saveToPhone", $("camSave").checked ? "1" : "0"));
  document.querySelectorAll("[data-cam]").forEach((b) => b.addEventListener("click", () => openCamera(b.dataset.cam)));

  // Fallback: the phone's own camera app, one shot at a time.
  [["nativePhoto", false], ["nativeVideo", true]].forEach(([id, fromCamera]) => {
    const input = $(id);
    input.addEventListener("change", async () => {
      const files = Array.from(input.files);
      input.value = "";
      if (!files.length) return;
      await closeCamera({ keep: true });
      if (!dialog.open) dialog.showModal();
      await queueFiles(files, { fromCamera });
    });
  });

  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => queueFiles(e.dataTransfer.files));

  function updateButton() {
    const ready = pending.filter((p) => !p.rejected);
    const n = ready.length;
    const vids = ready.filter((p) => p.kind === "video").length;
    startBtn.disabled = n === 0 || uploading;
    if (uploading) return;
    if (!n) { startBtn.textContent = "Upload"; return; }
    const parts = [];
    if (n - vids) parts.push(`${n - vids} photo${n - vids === 1 ? "" : "s"}`);
    if (vids) parts.push(`${vids} video${vids === 1 ? "" : "s"}`);
    startBtn.textContent = "Upload " + parts.join(" & ");
  }

  function videoInfo(file) {
    return new Promise((resolve) => {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      v.playsInline = true;
      const url = URL.createObjectURL(file);
      const done = (info) => { resolve(info); };
      v.onloadedmetadata = () => done({ duration: v.duration, width: v.videoWidth, height: v.videoHeight, url, el: v });
      v.onerror = () => done({ duration: NaN, url, el: null });
      v.src = url;
    });
  }

  async function queueFiles(fileList, { fromCamera = false } = {}) {
    for (const file of Array.from(fileList)) {
      const kind = isVideo(file) ? "video" : file.type.startsWith("image/") ? "photo" : null;
      if (!kind) continue;
      const li = document.createElement("li");
      const bar = document.createElement("div");
      bar.className = "bar";
      const item = { file, li, bar, kind };

      if (kind === "video") {
        const info = await videoInfo(file);
        item.duration = info.duration;
        item.width = info.width;
        item.height = info.height;
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.preload = "metadata";
        v.src = info.url + "#t=0.1";
        const play = document.createElement("span");
        play.className = "play";
        li.append(v, play);
        if (fromCamera && isFinite(info.duration) && info.duration > maxVideoSeconds + 1) {
          item.rejected = true;
          li.classList.add("error");
          li.title = `Longer than ${fmtLimit()}`;
          hint.textContent = `Videos recorded here can be up to ${fmtLimit()} long. To share a longer one, use "Choose from library".`;
        }
      } else {
        const img = document.createElement("img");
        img.src = URL.createObjectURL(file);
        img.onload = () => URL.revokeObjectURL(img.src);
        li.appendChild(img);
      }

      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "remove";
      rm.setAttribute("aria-label", "Remove");
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        pending = pending.filter((p) => p !== item);
        li.remove();
        if (!pending.some((p) => p.rejected)) hint.textContent = defaultHint;
        updateButton();
      });
      li.append(bar, rm);
      queueEl.appendChild(li);
      pending.push(item);
      updateButton();
    }
  }

  // ---------- Uploading ----------
  window.addEventListener("beforeunload", (e) => {
    if (uploading) { e.preventDefault(); e.returnValue = ""; }
  });

  startBtn.addEventListener("click", async () => {
    const name = $("name").value.trim();
    try {
      localStorage.setItem("guestName", name);
    } catch (_) {}

    const items = pending.filter((p) => !p.rejected && !p.li.classList.contains("done"));
    if (!items.length) return;
    uploading = true;
    startBtn.disabled = true;
    startBtn.textContent = "Uploading… keep this page open";

    let ok = 0, failed = 0, lastError = "";
    let i = 0;
    async function worker() {
      while (i < items.length) {
        const item = items[i++];
        item.li.classList.remove("error");
        item.li.classList.add("busy");
        try {
          await uploadOne(item, name);
          item.li.classList.add("done");
          ok++;
        } catch (e) {
          item.li.classList.add("error");
          item.li.title = e.message;
          lastError = e.message;
          failed++;
        }
        item.li.classList.remove("busy");
      }
    }
    await Promise.all([worker(), worker(), worker()]);

    uploading = false;
    pending = pending.filter((p) => !p.li.classList.contains("done"));
    await refresh();
    if (failed) {
      updateButton();
      startBtn.textContent = `Retry ${failed} failed`;
      hint.textContent = `${ok} uploaded. ${failed} didn't go through: ${lastError}`;
    } else {
      startBtn.textContent = ok === 1 ? "Uploaded! Thank you ♥" : `All ${ok} uploaded! Thank you ♥`;
      setTimeout(() => dialog.close(), 1400);
    }
  });

  async function canvasThumb(source, srcW, srcH) {
    const max = 800;
    const scale = Math.min(1, max / Math.max(srcW, srcH));
    const w = Math.round(srcW * scale), h = Math.round(srcH * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(source, 0, 0, w, h);
    return new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.82));
  }

  async function makeThumb(item) {
    try {
      if (item.kind === "video") {
        const info = await videoInfo(item.file);
        const v = info.el;
        if (!v || !v.videoWidth) return null;
        await new Promise((res, rej) => {
          v.onseeked = res;
          v.onerror = rej;
          v.currentTime = Math.min(0.5, (v.duration || 1) / 2);
          setTimeout(res, 4000);
        });
        const blob = await canvasThumb(v, v.videoWidth, v.videoHeight);
        URL.revokeObjectURL(info.url);
        return { blob, width: v.videoWidth, height: v.videoHeight };
      }
      const bmp = await createImageBitmap(item.file, { imageOrientation: "from-image" });
      const blob = await canvasThumb(bmp, bmp.width, bmp.height);
      const dims = { width: bmp.width, height: bmp.height };
      bmp.close && bmp.close();
      return { blob, ...dims };
    } catch (e) {
      return null; // e.g. a format this browser can't decode; the original is still uploaded
    }
  }

  function send(method, url, body, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
      if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
      xhr.onload = () => {
        let res = {};
        try { res = JSON.parse(xhr.responseText); } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(res);
        else {
          const err = new Error(res.error || "Upload failed");
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = () => reject(new Error("Network error. Please try again."));
      xhr.send(body);
    });
  }

  async function uploadOne(item, name) {
    const { file, bar } = item;
    const thumb = await makeThumb(item);
    const fd = new FormData();
    if (thumb && thumb.blob) {
      fd.append("thumb", thumb.blob, "thumb.jpg");
      fd.append("width", thumb.width);
      fd.append("height", thumb.height);
    }
    fd.append("name", name);
    fd.append("owner", deviceKey);
    fd.append("taken", await window.captureTime(file));
    const type = file.type || "application/octet-stream";

    if (file.size <= CHUNK_THRESHOLD) {
      fd.append("file", file, file.name || "upload");
      await send("POST", "/api/upload", fd, (l, t) => { bar.style.width = (100 * l / t) + "%"; });
      return;
    }

    // Big file: send it in chunks so it can be any size and survive a flaky connection.
    fd.append("type", type);
    fd.append("size", file.size);
    const { id, uploadId } = await send("POST", "/api/mpu/create", fd);
    const parts = [];
    const total = Math.ceil(file.size / CHUNK_SIZE);
    try {
      for (let n = 1; n <= total; n++) {
        const chunk = file.slice((n - 1) * CHUNK_SIZE, Math.min(file.size, n * CHUNK_SIZE));
        const url = `/api/mpu/part?id=${encodeURIComponent(id)}&uploadId=${encodeURIComponent(uploadId)}&part=${n}`;
        let tries = 0;
        for (;;) {
          try {
            const res = await send("PUT", url, chunk, (l) => {
              bar.style.width = (100 * ((n - 1) * CHUNK_SIZE + l) / file.size) + "%";
            });
            parts.push({ partNumber: res.partNumber, etag: res.etag });
            break;
          } catch (e) {
            if (++tries >= 4 || (e.status && e.status < 500)) throw e;
            await new Promise((r) => setTimeout(r, 1500 * tries));
          }
        }
      }
      await send("POST", "/api/mpu/complete", JSON.stringify({ id, uploadId, parts }));
    } catch (e) {
      send("POST", "/api/mpu/abort", JSON.stringify({ id, uploadId })).catch(() => {});
      throw e;
    }
  }

  // ---------- Lightbox ----------
  const lb = $("lightbox");
  const lbImg = $("lbImg");
  const lbVideo = $("lbVideo");
  let current = -1;

  function openLightbox(index) {
    if (index < 0) return;
    current = index;
    const p = shown()[index];
    lbVideo.pause();
    if (p.kind === "video") {
      lbImg.hidden = true;
      lbImg.removeAttribute("src");
      lbVideo.hidden = false;
      lbVideo.src = p.src;
      if (p.thumb) lbVideo.poster = p.thumb; else lbVideo.removeAttribute("poster");
    } else {
      lbVideo.hidden = true;
      lbVideo.removeAttribute("src");
      lbVideo.load();
      lbImg.hidden = false;
      lbImg.src = p.src;
      lbImg.alt = p.name ? "Photo from " + p.name : "Event photo";
    }
    $("lbCaption").textContent = p.name ? "Shared by " + p.name : "";
    resetDelete();
    lbDelete.hidden = !canDelete(p);
    $("lbDownload").href = p.src + "?download";
    prepareShare(p);
    if (location.hash !== "#photo-" + p.id) history.replaceState(null, "", "#photo-" + p.id);
    lb.hidden = false;
    document.body.style.overflow = "hidden";
  }
  // ---------- Sharing ----------
  // Phones share the actual photo (so it lands in Messages, WhatsApp, etc. as a picture).
  // The file is fetched as soon as the photo opens, because phones only allow sharing
  // straight from a tap. Big videos, and browsers that can't share files, share a link instead.
  const lbShare = $("lbShare");
  const shareLabel = lbShare.querySelector("span");
  const SHARE_FILE_MAX = 60 * 1024 * 1024;
  let shareFile = null, shareFor = null;
  function linkFor(p) { return location.origin + location.pathname + "#photo-" + p.id; }
  function prepareShare(p) {
    shareFile = null;
    shareFor = p.id;
    shareLabel.textContent = "Share";
    if (!navigator.canShare || (p.size && p.size > SHARE_FILE_MAX)) return;
    fetch(p.src).then((r) => r.blob()).then((blob) => {
      if (shareFor !== p.id) return;
      const ext = (p.id.match(/\.[a-z0-9]+$/) || [""])[0];
      const file = new File([blob], "event" + ext, { type: blob.type });
      if (navigator.canShare({ files: [file] })) shareFile = file;
    }).catch(() => {});
  }
  lbShare.addEventListener("click", async () => {
    const p = shown()[current];
    if (!p) return;
    const title = $("title").textContent;
    try {
      if (shareFile && shareFor === p.id) {
        await navigator.share({ files: [shareFile], title });
      } else if (navigator.share) {
        await navigator.share({ title, url: linkFor(p) });
      } else {
        await navigator.clipboard.writeText(linkFor(p));
        shareLabel.textContent = "Link copied";
        setTimeout(() => { shareLabel.textContent = "Share"; }, 2000);
      }
    } catch (e) {
      if (e && e.name === "AbortError") return; // guest closed the share sheet
      try {
        await navigator.clipboard.writeText(linkFor(p));
        shareLabel.textContent = "Link copied";
        setTimeout(() => { shareLabel.textContent = "Share"; }, 2000);
      } catch (_) {}
    }
  });

  // ---------- Deleting ----------
  const lbDelete = $("lbDelete");
  let armTimer;
  function resetDelete() {
    clearTimeout(armTimer);
    lbDelete.dataset.armed = "";
    lbDelete.disabled = false;
    lbDelete.textContent = "Delete";
  }
  lbDelete.addEventListener("click", async () => {
    const p = shown()[current];
    if (!p) return;
    if (!lbDelete.dataset.armed) {
      // Ask twice instead of a pop-up, so a stray tap can't delete anything.
      lbDelete.dataset.armed = "1";
      lbDelete.textContent = "Tap again to delete";
      armTimer = setTimeout(resetDelete, 4000);
      return;
    }
    clearTimeout(armTimer);
    lbDelete.disabled = true;
    lbDelete.textContent = "Deleting…";
    try {
      const res = await fetch("/api/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: p.id, owner: deviceKey, admin: adminPassword || undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Couldn't delete that.");
      photos = photos.filter((x) => x.id !== p.id);
      render();
      if (!photos.length) closeLightbox();
      else openLightbox(Math.min(current, photos.length - 1));
    } catch (e) {
      lbDelete.disabled = false;
      lbDelete.textContent = e.message;
      armTimer = setTimeout(resetDelete, 3000);
    }
  });

  // ---------- Admin sign-in ----------
  const adminDialog = $("adminDialog");
  function showAdminState() {
    $("adminLink").textContent = adminPassword ? "Admin: signed in" : "Admin";
    $("adminSignedIn").hidden = !adminPassword;
    $("adminForm").hidden = Boolean(adminPassword);
    $("adminError").textContent = "";
  }
  $("adminLink").addEventListener("click", () => { showAdminState(); adminDialog.showModal(); });
  $("adminClose").addEventListener("click", () => adminDialog.close());
  $("adminDone").addEventListener("click", () => adminDialog.close());
  $("adminSignOut").addEventListener("click", () => {
    adminPassword = "";
    store.set("adminPassword", null);
    showAdminState();
  });
  $("adminForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = $("adminPassword").value;
    $("adminError").textContent = "";
    try {
      const res = await fetch("/api/admin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: pw }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Couldn't sign in.");
      adminPassword = pw;
      store.set("adminPassword", pw);
      $("adminPassword").value = "";
      showAdminState();
    } catch (err) {
      $("adminError").textContent = err.message;
    }
  });
  showAdminState();

  function closeLightbox() {
    lb.hidden = true;
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    lbImg.removeAttribute("src");
    lbVideo.pause();
    lbVideo.removeAttribute("src");
    lbVideo.load();
    document.body.style.overflow = "";
  }
  function step(d) { if (photos.length) openLightbox((current + d + photos.length) % photos.length); }

  lb.querySelector(".lb-close").addEventListener("click", closeLightbox);
  lb.querySelector(".lb-prev").addEventListener("click", () => step(-1));
  lb.querySelector(".lb-next").addEventListener("click", () => step(1));
  lb.addEventListener("click", (e) => { if (e.target === lb) closeLightbox(); });
  document.addEventListener("keydown", (e) => {
    if (lb.hidden) return;
    if (e.key === "Escape") closeLightbox();
    if (e.key === "ArrowLeft") step(-1);
    if (e.key === "ArrowRight") step(1);
  });
  let sx = null;
  lb.addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; }, { passive: true });
  lb.addEventListener("touchend", (e) => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx;
    if (Math.abs(dx) > 50 && e.target !== lbVideo) step(dx < 0 ? 1 : -1);
    sx = null;
  });

  initialLoad();
})();
