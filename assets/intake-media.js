// Repair photos, videos and PDFs: viewer, uploads, Log Device files
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).media = (app) => {
  const {
    $, MEDIA_ALLOWED_TYPES, MEDIA_DIRECT_MAX_BYTES, MEDIA_MAX_BYTES, MEDIA_PDF_MAX_BYTES,
    MEDIA_UPLOAD_URL, api, esc, getCfg, mediaKind, mediaKindLabel, pdfTileHtml, toast,
    viewableMedia,
  } = app;

  // ---- In-app media viewer -------------------------------------------------
  let mediaViewerItems = [];
  let mediaViewerIndex = 0;

  function isMediaViewerOpen() {
    const modal = $("mediaViewerModal");
    return !!modal && !modal.hidden;
  }

  function mediaViewerCurrentItem() {
    return mediaViewerItems[mediaViewerIndex] || null;
  }

  function mediaViewerLabel(item, index, total) {
    const kind = item?.type === "video" ? "Video" : "Photo";
    return `${kind} ${index + 1} of ${total}`;
  }

  function renderMediaViewer() {
    const item = mediaViewerCurrentItem();
    const stage = $("mediaViewerStage");
    if (!item || !stage) return;
    const total = mediaViewerItems.length;
    const label = mediaViewerLabel(item, mediaViewerIndex, total);
    $("mediaViewerTitle").textContent = item.type === "video" ? "Device video" : "Device photo";
    $("mediaViewerMeta").textContent = app.currentModalTicket?.device || "Device media";
    $("mediaViewerCounter").textContent = label;
    $("mediaViewerOpenOriginal").href = item.url;
    $("mediaViewerOpenOriginal").hidden = String(item.url || "").startsWith("blob:");
    $("mediaViewerPrev").disabled = total < 2;
    $("mediaViewerNext").disabled = total < 2;
    stage.innerHTML = item.type === "video"
      ? `<video class="media-viewer-media" src="${esc(item.url)}" controls autoplay playsinline preload="metadata"></video>`
      : `<img class="media-viewer-media" src="${esc(item.url)}" alt="${esc(label)}" />`;
  }

  function openMediaViewer(items, index = 0) {
    const cleanItems = (items || []).filter((item) => item && item.url);
    if (!cleanItems.length) return;
    mediaViewerItems = cleanItems;
    mediaViewerIndex = Math.min(Math.max(Number(index) || 0, 0), mediaViewerItems.length - 1);
    renderMediaViewer();
    $("mediaViewerModal").hidden = false;
    $("closeMediaViewer")?.focus();
  }

  function closeMediaViewer() {
    const modal = $("mediaViewerModal");
    if (!modal || modal.hidden) return;
    const media = $("mediaViewerStage")?.querySelector("video");
    if (media) media.pause();
    modal.hidden = true;
    $("mediaViewerStage").innerHTML = "";
    mediaViewerItems = [];
    mediaViewerIndex = 0;
  }

  function stepMediaViewer(delta) {
    if (!mediaViewerItems.length) return;
    mediaViewerIndex = (mediaViewerIndex + delta + mediaViewerItems.length) % mediaViewerItems.length;
    renderMediaViewer();
  }

  $("closeMediaViewer")?.addEventListener("click", closeMediaViewer);
  $("mediaViewerPrev")?.addEventListener("click", () => stepMediaViewer(-1));
  $("mediaViewerNext")?.addEventListener("click", () => stepMediaViewer(1));
  document.addEventListener("keydown", (e) => {
    if (!isMediaViewerOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMediaViewer();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopImmediatePropagation();
      stepMediaViewer(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopImmediatePropagation();
      stepMediaViewer(1);
    }
  });

  // ---- Ticket media (photos & videos of the physical device) ----------------
  // Files upload from the browser straight to Cloudflare R2: api/media-upload.js
  // (phase 1) validates the file and returns a short-lived presigned PUT URL,
  // the browser PUTs the file bytes straight to R2 (phase 2), then the
  // resulting URL is recorded in the ticket_media table via the normal
  // intake API. This keeps big videos off the JSON API, which has a
  // ~4.5MB request-size ceiling.

  function ticketMediaItemHtml(item, index) {
    if (item.type === "pdf") {
      return `<div class="ticket-media-item is-pdf" data-media-id="${esc(item.id)}">
        <a class="ticket-media-link" href="${esc(item.url)}" target="_blank" rel="noopener" title="${esc(item.name || "PDF")}" aria-label="Open PDF ${esc(item.name || "")}">${pdfTileHtml(item.name)}</a>
        <button type="button" class="ticket-media-delete" data-delete-media="${esc(item.id)}" aria-label="Delete PDF"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </div>`;
    }
    const inner = item.type === "video"
      ? `<video src="${esc(item.url)}" muted playsinline preload="metadata"></video><span class="ticket-media-play"><svg class="icon"><use href="#i-play"></use></svg></span>`
      : `<img src="${esc(item.url)}" alt="Device photo" loading="lazy" />`;
    return `<div class="ticket-media-item" data-media-id="${esc(item.id)}">
      <button type="button" class="ticket-media-link" data-open-media="${index}" aria-label="View ${item.type}">${inner}</button>
      <button type="button" class="ticket-media-delete" data-delete-media="${esc(item.id)}" aria-label="Delete"><svg class="icon"><use href="#i-xmark"></use></svg></button>
    </div>`;
  }

  function renderTicketMedia(items) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;
    app.activeTicketMedia = Array.isArray(items) ? items : [];
    gallery.innerHTML = items.length
      ? items.map(ticketMediaItemHtml).join("")
      : `<p class="ops-empty">No photos, videos or PDFs yet.</p>`;
  }

  async function loadTicketMedia(ticket) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;
    try {
      const res = await api({ action: "listMedia", ticketId: ticket.id });
      if (!res.ok) throw new Error(res.error || "Couldn't load media");
      // The modal may have moved on to another ticket while this was in flight.
      if (!app.currentModalTicket || app.currentModalTicket.id !== ticket.id) return;
      renderTicketMedia(res.media || []);
    } catch (err) {
      gallery.innerHTML = `<p class="ops-empty">Couldn't load photos — ${esc(err.message)}</p>`;
    }
  }

  function setTicketMediaError(message) {
    const el = $("ticketMediaError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }

  async function uploadTicketMedia(ticket, file) {
    const type = mediaKind(file);
    // Some phones hand over a PDF without a type; the .pdf name is enough to know it.
    const contentType = type === "pdf" ? "application/pdf" : file.type;
    if (!MEDIA_ALLOWED_TYPES.has(contentType)) {
      throw new Error("That file type isn't supported — use a photo (JPEG/PNG/WEBP/HEIC), a video (MP4/MOV/WEBM) or a PDF.");
    }
    if (type === "pdf" && file.size > MEDIA_PDF_MAX_BYTES) {
      throw new Error("That PDF is over 25MB — pick a smaller one.");
    }
    if (file.size > MEDIA_MAX_BYTES) {
      throw new Error("That file is over 50MB — trim the video or pick a smaller one.");
    }

    // Phase 1: ask the API for a presigned R2 upload URL (also re-validates
    // type/size and the PIN server-side — the client checks above are just
    // for a fast, friendly error before spending the round trip).
    const ask = async (extra) => {
      let r;
      try {
        r = await fetch(MEDIA_UPLOAD_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: getCfg().pin, ticketId: ticket.id, filename: file.name, contentType, size: file.size, ...extra }),
        });
      } catch (_) {
        throw new Error("Couldn't reach the app to upload — check the internet connection and try again.");
      }
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || "Couldn't prepare upload");
      return out;
    };
    let presign = await ask({});

    // Phase 2: PUT the file bytes straight to R2 using that URL. If the browser
    // can't reach storage at all ("Failed to fetch": a network or cross-site
    // rule on the bucket), a file up to 3MB goes through the app's own server instead.
    let stored = false;
    try {
      const putRes = await fetch(presign.uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: file });
      if (!putRes.ok) throw new Error("Upload to storage failed — try again");
      stored = true;
    } catch (err) {
      if (!(err instanceof TypeError)) throw err; // storage answered with an error: say so
      if (file.size > MEDIA_DIRECT_MAX_BYTES) {
        throw new Error(`Couldn't reach file storage from this browser, and this file is too big (over ${Math.round(MEDIA_DIRECT_MAX_BYTES / 1048576)}MB) to send through the app instead. Try a smaller file or another network.`);
      }
      presign = await ask({ direct: true, data: await fileToBase64(file) });
      stored = true;
    }
    if (!stored) throw new Error("Upload to storage failed — try again");

    const res = await api({ action: "addMedia", ticketId: ticket.id, url: presign.url, type, key: presign.key, name: type === "pdf" ? file.name : "" });
    if (!res.ok) throw new Error(res.error || "Upload saved to storage but not recorded — try again");
    return res.media;
  }

  // A file's bytes as base64, for the app-server upload route.
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error("Couldn't read that file — try picking it again."));
      reader.readAsDataURL(file);
    });
  }

  function bindTicketMediaControls(ticket) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;

    // Photo/video (camera on phones) and PDF (files) buttons upload the same way.
    for (const [inputId, btnId] of [["ticketMediaInput", "ticketMediaAddBtn"], ["ticketPdfInput", "ticketPdfAddBtn"]]) {
      const input = $(inputId);
      const addBtn = $(btnId);
      if (!input || !addBtn) continue;
      input.addEventListener("change", async () => {
        const file = input.files && input.files[0];
        input.value = "";
        if (!file) return;
        setTicketMediaError("");
        addBtn.classList.add("is-uploading");
        const label = addBtn.querySelector("span");
        const originalText = label.textContent;
        label.textContent = "Uploading…";
        try {
          await uploadTicketMedia(ticket, file);
          await loadTicketMedia(ticket);
        } catch (err) {
          setTicketMediaError(err.message);
        } finally {
          addBtn.classList.remove("is-uploading");
          label.textContent = originalText;
        }
      });
    }

    gallery.addEventListener("click", async (e) => {
      const openBtn = e.target.closest("[data-open-media]");
      if (openBtn) {
        // The viewer steps through photos and videos only; PDFs open in their own tab.
        const item = app.activeTicketMedia[Number(openBtn.dataset.openMedia)];
        const viewable = viewableMedia(app.activeTicketMedia);
        openMediaViewer(viewable, Math.max(0, viewable.indexOf(item)));
        return;
      }
      const btn = e.target.closest("[data-delete-media]");
      if (!btn) return;
      e.preventDefault();
      const kind = app.activeTicketMedia.find((m) => String(m.id) === btn.dataset.deleteMedia)?.type;
      if (!window.confirm(`Delete this ${mediaKindLabel(kind)}?`)) return;
      btn.disabled = true;
      try {
        const res = await api({ action: "deleteMedia", id: btn.dataset.deleteMedia });
        if (!res.ok) throw new Error(res.error || "Delete failed");
        await loadTicketMedia(ticket);
      } catch (err) {
        btn.disabled = false;
        setTicketMediaError(err.message);
      }
    });
  }

  // ---- Pending media in the Log Device wizard --------------------------------
  // Photos/videos picked during the form are queued locally (the ticket
  // doesn't exist yet) and uploaded right after the save succeeds
  // (the list itself, pendingFormMedia, lives in intake.js).

  function resetPendingFormMedia() {
    app.pendingFormMedia.forEach((item) => URL.revokeObjectURL(item.url));
    app.pendingFormMedia = [];
    renderPendingFormMedia();
    const err = $("fMediaError");
    if (err) { err.hidden = true; err.textContent = ""; }
  }

  function renderPendingFormMedia() {
    const strip = $("fMediaPending");
    if (!strip) return;
    strip.hidden = !app.pendingFormMedia.length;
    strip.innerHTML = app.pendingFormMedia.map((item, i) => `
      <div class="ticket-media-item${item.type === "pdf" ? " is-pdf" : ""}">
        <button type="button" class="ticket-media-link" data-pending-open="${i}" aria-label="Preview ${mediaKindLabel(item.type)}">
        ${item.type === "pdf" ? pdfTileHtml(item.file?.name)
          : item.type === "video"
          ? `<video src="${item.url}" muted playsinline preload="metadata"></video><span class="ticket-media-play"><svg class="icon"><use href="#i-play"></use></svg></span>`
          : `<img src="${item.url}" alt="Pending photo" />`}
        </button>
        <button type="button" class="ticket-media-delete" data-pending-remove="${i}" aria-label="Remove"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </div>`).join("");
  }

  // Photos/videos (camera on phones) and PDFs (files) queue the same way.
  function queueFormMedia(input) {
    const err = $("fMediaError");
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    if (err) { err.hidden = true; err.textContent = ""; }
    const type = mediaKind(file);
    const tooBig = type === "pdf" ? file.size > MEDIA_PDF_MAX_BYTES : file.size > MEDIA_MAX_BYTES;
    if (tooBig) {
      if (err) { err.textContent = type === "pdf" ? "That PDF is over 25MB — pick a smaller one." : "That file is over 50MB — trim the video or pick a smaller one."; err.hidden = false; }
      return;
    }
    app.pendingFormMedia.push({ file, url: URL.createObjectURL(file), type });
    renderPendingFormMedia();
  }
  $("fMediaInput")?.addEventListener("change", (e) => queueFormMedia(e.currentTarget));
  $("fPdfInput")?.addEventListener("change", (e) => queueFormMedia(e.currentTarget));

  $("fMediaPending")?.addEventListener("click", (e) => {
    const openBtn = e.target.closest("[data-pending-open]");
    if (openBtn) {
      const item = app.pendingFormMedia[Number(openBtn.dataset.pendingOpen)];
      if (item?.type === "pdf") { window.open(item.url, "_blank", "noopener"); return; }
      const viewable = viewableMedia(app.pendingFormMedia);
      openMediaViewer(viewable, Math.max(0, viewable.indexOf(item)));
      return;
    }
    const btn = e.target.closest("[data-pending-remove]");
    if (!btn) return;
    const removed = app.pendingFormMedia.splice(Number(btn.dataset.pendingRemove), 1)[0];
    if (removed) URL.revokeObjectURL(removed.url);
    renderPendingFormMedia();
  });

  // Uploads a queued batch of files once its ticket exists. Failures never
  // undo the saved check-in. When narrate is on (the common single-device
  // save), progress is written into the success screen; otherwise — several
  // devices uploading in the background at once — failures surface as a toast
  // instead, so concurrent uploads don't stomp on the same message.
  async function uploadMediaQueueForTicket(ticket, queue, { narrate = false } = {}) {
    if (!queue || !queue.length || !ticket?.id) return;
    const msg = $("formSuccessMessage");
    const baseText = narrate ? msg.textContent : "";
    let failed = 0;
    for (let i = 0; i < queue.length; i++) {
      if (narrate) msg.textContent = `${baseText} Uploading ${mediaKindLabel(queue[i].type)} ${i + 1} of ${queue.length}…`;
      try {
        await uploadTicketMedia(ticket, queue[i].file);
      } catch (_) {
        failed++;
      }
      URL.revokeObjectURL(queue[i].url);
    }
    if (narrate) {
      msg.textContent = failed
        ? `${baseText} ${queue.length - failed} of ${queue.length} files uploaded — ${failed} failed. You can retry from the ticket's Photos, videos & PDFs section.`
        : `${baseText} ${queue.length} ${queue.length === 1 ? "file" : "files"} uploaded.`;
    } else if (failed) {
      toast(`${failed} of ${queue.length} file(s) for ${ticket.device || "a device"} failed to upload — retry from the ticket's Photos, videos & PDFs section.`);
    }
  }

  return {
    bindTicketMediaControls, closeMediaViewer, isMediaViewerOpen, loadTicketMedia,
    renderPendingFormMedia, resetPendingFormMedia, uploadMediaQueueForTicket,
  };
};
