// Sorin's voice: reading answers aloud, dictation, live voice mode
// Part of assets/orin.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_ORIN_PARTS ||= {}).voice = (app) => {
  "use strict";
  const {
    $, LS_SPEAK, ORIN_URL, TOOL_LABELS, addMessage, autosize, esc, footerHtml, loadConversations,
    payloadType, post, refreshStatus, renderMarkdown, send, sorinChanged, store, syncShortcut,
  } = app;

  // ---- Voice ----------------------------------------------------------------------
  // Speech-to-text and text-to-speech come from the browser itself (free). The
  // browser's speech service (Google in Chrome, Apple in Safari) hears the audio.
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const synth = window.speechSynthesis || null;
  const english = (navigator.language || "").toLowerCase().startsWith("en") ? navigator.language : "en-US";
  let recognitionLang = english;
  let speechUnlocked = false;

  function voiceStatus(text, tone) {
    const el = $("orinVoiceStatus");
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
    el.className = "orin-voice-status" + (tone ? " is-" + tone : "");
  }

  // Dictation is deliberately separate from voice conversation: no automatic
  // sending, AI turn or playback. The draft remains editable in the composer.
  function dictationButton(active) {
    const btn = $("orinMic");
    if (!btn) return;
    btn.setAttribute("aria-pressed", String(active));
    btn.classList.toggle("is-on", active);
    btn.style.color = active ? "#dc2626" : "";
    btn.title = active ? "Stop dictation" : "Start dictation";
    btn.setAttribute("aria-label", btn.title);
  }
  function stopDictation(immediate = false) {
    const state = app.dictation;
    if (!state) return;
    if (immediate) {
      app.dictation = null;
      dictationButton(false);
      voiceStatus("");
      try { state.rec.abort(); } catch (_) {}
    } else {
      voiceStatus("Finishing dictation…");
      try { state.rec.stop(); } catch (_) { stopDictation(true); }
    }
  }
  function toggleDictation() {
    if (app.dictation) { stopDictation(); return; }
    if (!Recognition) return;
    const input = $("orinInput");
    const rec = new Recognition();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const prefix = input.value.slice(0, start);
    const suffix = input.value.slice(end);
    const state = { rec, failed: "", heard: "", expected: input.value };
    app.dictation = state;
    rec.lang = recognitionLang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      if (app.dictation !== state) return;
      // Do not overwrite manual edits made while recording.
      if (input.value !== state.expected) { stopDictation(true); return; }
      const heard = Array.from(e.results).map(r => r[0].transcript.trim()).filter(Boolean).join(" ");
      if (!heard) return;
      state.heard = heard;
      const before = prefix && !/\s$/.test(prefix) ? prefix + " " : prefix;
      const after = suffix && !/^\s|^[.,!?;:]/.test(suffix) ? " " + suffix : suffix;
      input.value = (before + heard + after).slice(0, input.maxLength > 0 ? input.maxLength : 4000);
      state.expected = input.value;
      const caret = Math.min(before.length + heard.length, input.value.length);
      input.setSelectionRange(caret, caret);
      autosize();
    };
    rec.onerror = (e) => {
      if (app.dictation !== state) return;
      state.failed = e.error || "error";
    };
    rec.onend = () => {
      if (app.dictation !== state) return;
      app.dictation = null;
      dictationButton(false);
      if (state.failed && !["no-speech", "aborted"].includes(state.failed)) voiceStatus(voiceError(state.failed), "error");
      else voiceStatus(state.heard ? "Dictation ready — edit or send when you’re ready." : "No speech detected. Tap the microphone to try again.");
    };
    try {
      rec.start();
      dictationButton(true);
      voiceStatus("Listening… tap the microphone to finish.");
    } catch (err) {
      stopDictation(true);
      voiceStatus(voiceError(err?.name || "error"), "error");
    }
  }

  function setSpeakAll(on) {
    app.speakAll = !!on;
    store.set(LS_SPEAK, app.speakAll ? "1" : "0");
    const btn = $("orinSpeakBtn");
    if (!btn) return;
    btn.classList.toggle("is-on", app.speakAll);
    btn.setAttribute("aria-pressed", String(app.speakAll));
    const label = app.speakAll ? "Reading answers aloud — tap to turn off" : "Read every answer aloud";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    if (!app.speakAll) stopSpeaking();
  }

  // iOS only lets a page play sound after a tap has started it once, so the
  // first tap primes both the device voice and the audio player Gemini uses.
  const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
  let audioEl = null;
  function unlockSpeech() {
    if (!audioEl && typeof Audio === "function") {
      try { audioEl = new Audio(); audioEl.src = SILENT_WAV; audioEl.play().catch(() => {}); } catch (_) { audioEl = null; }
    }
    if (!synth || speechUnlocked) return;
    speechUnlocked = true;
    try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; synth.speak(u); } catch (_) { /* ignore */ }
  }

  // ---- Live voice: Gemini Live, speech in and out over one connection ----------
  // The server hands over a short-lived token with Sorin's instructions and
  // tools locked in; the page streams the mic to Google and plays Gemini's
  // voice as it arrives. Tool calls come back here and run on the server with
  // the usual permission checks. Gemini decides when you've finished talking,
  // and you can talk over it to interrupt.
  const LIVE_IN_RATE = 16000;
  const LIVE_OUT_RATE = 24000;
  const voiceCapable = () => !!Recognition || liveSupported();
  function liveSupported() {
    return typeof WebSocket === "function" && !!navigator.mediaDevices?.getUserMedia && !!(window.AudioContext || window.webkitAudioContext);
  }

  function liveSend(vm, message) {
    const ws = vm?.live?.ws;
    if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(message)); } catch (_) { /* closed */ } }
  }

  function b64FromInt16(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // Mic audio (the device's rate) → 16 kHz 16-bit PCM.
  function toPcm16k(input, rate) {
    const ratio = rate / LIVE_IN_RATE;
    const length = Math.floor(input.length / ratio);
    const out = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      const v = end > start ? sum / (end - start) : input[start] || 0;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return out;
  }

  async function startLive(vm) {
    setVoiceState("connecting");
    $("orinVmYou").textContent = "";
    $("orinVmSorin").innerHTML = "";
    let token;
    try {
      token = await post({ action: "liveToken", page: app.pageContext });
    } catch (err) {
      return { ok: false, reason: /limit/i.test(err.message) ? "Live voice has reached its free limit for now." : "Live voice isn't available right now." };
    }
    if (!vm.active) return { ok: true };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (err) {
      return { ok: false, fatal: voiceError(err && err.name === "NotFoundError" ? "audio-capture" : "not-allowed") };
    }
    if (!vm.active) { stream.getTracks().forEach((t) => t.stop()); return { ok: true }; }
    const ctx = vm.audioCtx;
    const live = vm.live = {
      ws: null, stream, model: token.model, sources: new Set(), playHead: 0, muteOutput: false,
      heard: "", said: "", lastHeard: "", lastSaid: "", chain: Promise.resolve(), nodes: [],
    };
    const ws = new WebSocket(`${token.wsUrl}?access_token=${encodeURIComponent(token.token)}`);
    live.ws = ws;
    const parse = async (data) => { try { return JSON.parse(typeof data === "string" ? data : await data.text()); } catch (_) { return null; } };
    const ready = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 10000);
      ws.onopen = () => { try { ws.send(JSON.stringify({ setup: { model: "models/" + token.model } })); } catch (_) { /* closed */ } };
      ws.onmessage = (ev) => {
        live.chain = live.chain.then(async () => {
          const msg = await parse(ev.data);
          if (!msg) return;
          if (msg.setupComplete) { clearTimeout(timer); resolve(true); return; }
          handleLiveMessage(vm, msg);
        });
      };
      ws.onerror = () => { clearTimeout(timer); resolve(false); };
      ws.onclose = () => { clearTimeout(timer); resolve(false); };
    });
    if (!vm.active) { stopLive(vm); return { ok: true }; }
    if (!ready) { stopLive(vm); return { ok: false, reason: "Live voice couldn't connect." }; }
    ws.onerror = () => {};
    ws.onclose = () => liveClosed(vm, live);

    // Microphone → Gemini, in ~40 ms pieces.
    try { await ctx.resume?.(); } catch (_) { /* ignore */ }
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;
    processor.onaudioprocess = (e) => {
      if (!vm.active || vm.muted || ws.readyState !== 1) return;
      const input = e.inputBuffer.getChannelData(0);
      let peak = 0;
      for (let i = 0; i < input.length; i += 16) peak = Math.max(peak, Math.abs(input[i]));
      $("orinVoiceMode")?.style.setProperty("--level", Math.min(1, peak * 3).toFixed(2));
      liveSend(vm, { realtimeInput: { audio: { data: b64FromInt16(toPcm16k(input, ctx.sampleRate)), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } } });
    };
    source.connect(processor);
    processor.connect(silent);
    silent.connect(ctx.destination);
    live.nodes = [source, processor, silent];
    setVoiceState(vm.muted ? "muted" : "listening");
    return { ok: true };
  }

  function stopLive(vm) {
    const live = vm?.live;
    if (!live) return;
    vm.live = null;
    stopLivePlayback(live);
    for (const node of live.nodes) { try { node.disconnect(); } catch (_) { /* ignore */ } }
    if (live.nodes[1]) live.nodes[1].onaudioprocess = null;
    try { live.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    try { live.ws.onclose = null; live.ws.close(); } catch (_) { /* ignore */ }
  }

  function liveClosed(vm, live) {
    if (vm.live !== live) return;
    saveLiveTurn(vm, live);
    stopLive(vm);
    if (!vm.active) return;
    vm.idle = true;
    setVoiceState("idle", "The voice session ended. Tap the circle to start again.");
  }

  function liveOrbTap(vm) {
    if (!vm.live) { vm.idle = false; vm.muted = false; syncMuteButton(); startVoice(vm); return; }
    if (vm.live.sources.size) {
      // Interrupt: stop Sorin's voice now and skip the rest of this answer.
      stopLivePlayback(vm.live);
      vm.live.muteOutput = true;
      setVoiceState("listening");
      return;
    }
    if (vm.muted) { toggleVoiceMute(); return; }
    // Done talking: tell Gemini to answer now rather than wait for silence.
    liveSend(vm, { realtimeInput: { audioStreamEnd: true } });
  }

  function playLiveAudio(vm, b64) {
    const live = vm.live;
    const ctx = vm.audioCtx;
    if (!live || !ctx || live.muteOutput) return;
    let samples;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    } catch (_) { return; }
    if (!samples.length) return;
    const buffer = ctx.createBuffer(1, samples.length, LIVE_OUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.02, live.playHead);
    src.start(startAt);
    live.playHead = startAt + buffer.duration;
    live.sources.add(src);
    src.onended = () => {
      live.sources.delete(src);
      if (!live.sources.size && vm.live === live && vm.active && vm.state === "speaking") setVoiceState(vm.muted ? "muted" : "listening");
    };
    if (vm.state !== "speaking") setVoiceState("speaking");
  }

  function stopLivePlayback(live) {
    for (const src of live.sources) { try { src.onended = null; src.stop(); } catch (_) { /* ignore */ } }
    live.sources.clear();
    live.playHead = 0;
  }

  function handleLiveMessage(vm, msg) {
    const live = vm.live;
    if (!live || !vm.active) return;
    if (msg.toolCall?.functionCalls?.length) { runLiveTools(vm, live, msg.toolCall.functionCalls); return; }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) {
      // You started talking over Sorin: stop its voice straight away.
      stopLivePlayback(live);
      setVoiceState(vm.muted ? "muted" : "listening");
    }
    const heardBit = sc.inputTranscription?.text;
    if (heardBit) {
      live.heard += heardBit;
      const you = $("orinVmYou");
      if (you) you.textContent = live.heard.trim();
      if (vm.state === "speaking" && !live.sources.size) setVoiceState("listening");
    }
    for (const part of sc.modelTurn?.parts || []) {
      if (part.inlineData?.data && /audio/i.test(part.inlineData.mimeType || "audio")) playLiveAudio(vm, part.inlineData.data);
    }
    const saidBit = sc.outputTranscription?.text;
    if (saidBit && !live.muteOutput) {
      live.said += saidBit;
      const caption = $("orinVmSorin");
      if (caption) caption.innerHTML = renderMarkdown(live.said.trim());
    }
    if (sc.turnComplete) {
      saveLiveTurn(vm, live);
      live.muteOutput = false;
      if (!live.sources.size && vm.state !== "muted") setVoiceState(vm.muted ? "muted" : "listening");
    }
  }

  async function runLiveTools(vm, live, calls) {
    setVoiceState("thinking", (TOOL_LABELS[calls[0]?.name] || "Looking things up") + "…");
    let results;
    try {
      ({ results } = await post({
        action: "liveTool",
        calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args || {} })),
        heard: (live.heard || live.lastHeard).trim(),
        lastAnswer: live.lastSaid,
      }));
    } catch (err) {
      results = calls.map((c) => ({ id: c.id, name: c.name, response: { error: err.message || "The lookup failed." } }));
    }
    sorinChanged(calls.map((c) => c.name));
    if (vm.live !== live) return;
    for (const r of results) {
      if (r.response?.expenseDraft) app.showLiveExpenseDraft(r.response.expenseDraft);
      if (r.response?.changeDraft) {
        const el = addMessage("assistant", "");
        el.appendChild(moneyChangeCard(r.response.changeDraft));
        window.RPC_TOAST?.("A change is waiting for your confirmation in the Sorin chat.");
      }
    }
    liveSend(vm, { toolResponse: { functionResponses: results } });
    if (vm.state === "thinking") setVoiceState("thinking");
  }

  // Each finished exchange goes into the chat thread and conversation history.
  function saveLiveTurn(vm, live) {
    const user = live.heard.trim();
    const assistant = live.said.trim();
    live.heard = "";
    live.said = "";
    if (!user && !assistant) return;
    if (user) live.lastHeard = user;
    if (assistant) live.lastSaid = assistant;
    if ($("orinThread")?.querySelector(".orin-empty")) $("orinThread").innerHTML = "";
    if (user) addMessage("user", `<p>${esc(user)}</p>`);
    if (assistant) {
      const el = addMessage("assistant", `<div class="orin-body">${renderMarkdown(assistant)}</div>`);
      el.insertAdjacentHTML("beforeend", footerHtml({ model: live.model, tier: "", reason: "Live voice", costUsd: 0 }));
      el.dataset.raw = assistant;
    }
    const chat = app.chat;
    chat.title ||= user;
    if (app.status?.role === "owner") chat.owner = true;
    post({ action: "liveSave", conversationId: chat.conversationId, user, assistant, model: live.model })
      .then((r) => { if (r.conversationId) chat.conversationId = r.conversationId; loadConversations(); })
      .catch(() => {});
  }

  // ---- Voice mode: a spoken back-and-forth -------------------------------------
  // Tap the mic: Sorin listens, answers out loud, then listens again — until
  // you end it. Tap the circle to interrupt Sorin or to finish speaking early.
  const END_OF_TURN_MS = 900;

  function openVoiceMode() {
    if (!voiceCapable() || app.voiceMode) return;
    unlockSpeech();
    stopSpeaking();
    app.voiceMode = { active: true, muted: false, idle: false, misses: 0, turns: 0, state: "", listener: null, resume: null, wakeLock: null };
    const overlay = document.createElement("div");
    overlay.id = "orinVoiceMode";
    overlay.className = "orin-vm";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Voice mode");
    overlay.innerHTML = `
      <div class="orin-vm-top"><span class="orin-vm-name"><svg class="icon"><use href="#i-orin"></use></svg>Sorin</span><span class="orin-vm-voice">${esc(app.status?.voice?.engine === "gemini" ? app.status.voice.name + " voice" : "Device voice")}</span></div>
      <div class="orin-vm-stage">
        <button type="button" class="orin-vm-orb" id="orinVmOrb" aria-label="Talk"><span class="orin-vm-ring"></span><span class="orin-vm-core"></span></button>
        <p class="orin-vm-state" id="orinVmState" aria-live="polite"></p>
        <p class="orin-vm-hint" id="orinVmHint"></p>
        <div class="orin-vm-captions">
          <p class="orin-vm-you" id="orinVmYou"></p>
          <div class="orin-vm-sorin orin-body" id="orinVmSorin"></div>
        </div>
      </div>
      <div class="orin-vm-controls">
        <button type="button" class="orin-vm-btn" id="orinVmMute" aria-pressed="false"><svg class="icon"><use href="#i-mic"></use></svg><span>Mute</span></button>
        <button type="button" class="orin-vm-btn orin-vm-end" id="orinVmEnd"><svg class="icon"><use href="#i-xmark"></use></svg><span>End</span></button>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("orin-vm-open");
    syncShortcut();
    $("orinVmOrb").addEventListener("click", onOrbTap);
    $("orinVmMute").addEventListener("click", toggleVoiceMute);
    $("orinVmEnd").addEventListener("click", closeVoiceMode);
    overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") closeVoiceMode(); });
    $("orinVmEnd").focus();
    try { navigator.wakeLock?.request("screen").then((lock) => { if (app.voiceMode) app.voiceMode.wakeLock = lock; else lock.release(); }).catch(() => {}); } catch (_) { /* no wake lock */ }
    // Audio has to be started inside the tap on phones, so prime it now.
    if (liveSupported()) {
      try {
        app.voiceMode.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        app.voiceMode.audioCtx.resume?.();
      } catch (_) { app.voiceMode.audioCtx = null; }
    }
    startVoice(app.voiceMode);
  }

  // Live voice (Gemini Live) when it's on and the browser can do it;
  // otherwise — or if it can't connect — the standard turn-by-turn voice.
  async function startVoice(vm) {
    if (!app.status) await refreshStatus();
    if (!vm.active) return;
    if (app.status?.voice?.live && vm.audioCtx) {
      vm.liveMode = true;
      const started = await startLive(vm);
      if (!vm.active || started.ok) return;
      vm.liveMode = false;
      if (started.fatal) { vm.idle = true; setVoiceState("error", started.fatal); return; }
      if (!Recognition) { vm.idle = true; setVoiceState("error", started.reason || "Live voice couldn't connect. Tap End and try again."); return; }
      $("orinVmHint").textContent = (started.reason ? started.reason + " " : "") + "Using standard voice.";
    }
    if (!Recognition) { setVoiceState("error", "Voice input isn't supported in this browser. Try Chrome, Edge or Safari."); return; }
    voiceLoop(vm);
  }

  function closeVoiceMode() {
    const vm = app.voiceMode;
    if (!vm) return;
    vm.active = false;
    app.voiceMode = null;
    try { vm.listener?.abort(); } catch (_) { /* ignore */ }
    stopSpeaking();
    stopLive(vm);
    try { vm.audioCtx?.close(); } catch (_) { /* ignore */ }
    vm.resume?.();
    try { vm.wakeLock?.release(); } catch (_) { /* ignore */ }
    $("orinVoiceMode")?.remove();
    document.body.classList.remove("orin-vm-open");
    syncShortcut();
    $("orinMic")?.focus();
  }
  // Leaving Sorin or the app ends voice mode, like hanging up.
  function stopListening() { stopDictation(true); closeVoiceMode(); }

  function setVoiceState(state, hint = "") {
    if (!app.voiceMode) return;
    app.voiceMode.state = state;
    const overlay = $("orinVoiceMode");
    if (!overlay) return;
    overlay.dataset.state = state;
    const labels = { connecting: "Connecting…", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking", idle: "Tap the circle to talk", muted: "Microphone muted", error: "Voice paused" };
    $("orinVmState").textContent = labels[state] || "";
    $("orinVmHint").textContent = hint || {
      listening: "Ask anything about the shop. Sorin answers when you pause.",
      speaking: app.voiceMode.liveMode ? "Just start talking to interrupt." : "Tap the circle to interrupt.",
    }[state] || "";
    $("orinVmOrb").setAttribute("aria-label", { listening: "Finish speaking", speaking: "Interrupt Sorin", thinking: "Sorin is thinking" }[state] || "Talk");
  }

  function onOrbTap() {
    const vm = app.voiceMode;
    if (!vm) return;
    unlockSpeech();
    if (vm.liveMode) { liveOrbTap(vm); return; }
    if (vm.state === "listening") { try { vm.listener?.stop(); } catch (_) { /* ignore */ } return; }
    if (vm.state === "speaking") { stopSpeaking(); return; }
    if (vm.state === "thinking") return;
    vm.idle = false;
    vm.muted = false;
    vm.misses = 0;
    syncMuteButton();
    vm.resume?.();
  }

  function toggleVoiceMute() {
    const vm = app.voiceMode;
    if (!vm) return;
    vm.muted = !vm.muted;
    syncMuteButton();
    if (vm.liveMode) {
      if (vm.muted) { liveSend(vm, { realtimeInput: { audioStreamEnd: true } }); setVoiceState("muted"); }
      else if (vm.live) setVoiceState(vm.live.sources.size ? "speaking" : "listening");
      else startVoice(vm);
      return;
    }
    if (vm.muted) {
      try { vm.listener?.abort(); } catch (_) { /* ignore */ }
    } else {
      vm.idle = false;
      vm.misses = 0;
      vm.resume?.();
    }
  }
  function syncMuteButton() {
    const btn = $("orinVmMute");
    if (!btn || !app.voiceMode) return;
    btn.setAttribute("aria-pressed", String(app.voiceMode.muted));
    btn.classList.toggle("is-on", app.voiceMode.muted);
    btn.querySelector("span").textContent = app.voiceMode.muted ? "Unmute" : "Mute";
  }

  // One turn of listening. Resolves { text, error } when you pause.
  function listenOnce(vm) {
    return new Promise((resolve) => {
      let heard = "";
      let failed = "";
      const rec = new Recognition();
      rec.lang = recognitionLang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      // End the turn shortly after you stop talking, instead of waiting for the
      // browser's own (slower) end-of-speech detection.
      let silence = null;
      rec.onresult = (e) => {
        heard = Array.from(e.results).map((r) => r[0].transcript).join("").trim();
        const you = $("orinVmYou");
        if (you) { you.textContent = heard; you.classList.add("is-live"); }
        clearTimeout(silence);
        if (heard) silence = setTimeout(() => { try { rec.stop(); } catch (_) { /* already ended */ } }, END_OF_TURN_MS);
      };
      rec.onerror = (e) => { failed = e.error || "error"; };
      rec.onend = () => {
        clearTimeout(silence);
        if (vm.listener === rec) vm.listener = null;
        $("orinVmYou")?.classList.remove("is-live");
        resolve({ text: heard, error: failed });
      };
      vm.listener = rec;
      try { rec.start(); } catch (err) { vm.listener = null; resolve({ text: "", error: (err && err.name) || "error" }); }
    });
  }

  function waitForTap(vm) { return new Promise((resolve) => { vm.resume = () => { vm.resume = null; resolve(); }; }); }

  async function voiceLoop(vm) {
    while (vm.active) {
      if (vm.muted || vm.idle) {
        if (vm.muted) setVoiceState("muted");
        else if (vm.state !== "error") setVoiceState("idle");
        await waitForTap(vm);
        continue;
      }
      setVoiceState("listening");
      const { text, error } = await listenOnce(vm);
      if (!vm.active) break;
      if (vm.muted) continue;
      if (error === "language-not-supported" && recognitionLang !== "en-US") { recognitionLang = "en-US"; continue; }
      if (error && !["no-speech", "aborted"].includes(error)) {
        // Some browsers only let the mic start again after a tap.
        if ((error === "not-allowed" || error === "NotAllowedError") && vm.turns > 0) { vm.idle = true; continue; }
        vm.idle = true;
        setVoiceState("error", voiceError(error));
        continue;
      }
      if (!text) {
        vm.misses += 1;
        if (vm.misses >= 2) vm.idle = true; // don't leave the mic open forever
        continue;
      }
      vm.misses = 0;
      vm.turns += 1;
      const caption = $("orinVmSorin");
      caption.innerHTML = "";
      setVoiceState("thinking");
      let shown = "";
      const queue = speechQueue({ onStart: () => { if (vm.active) setVoiceState("speaking"); } });
      const { raw, error: answerError } = await send(text, {
        voiceMode: true,
        onStatus: (label) => { if (vm.active && vm.state === "thinking") $("orinVmHint").textContent = label; },
        onText: (delta) => { shown += delta; queue.feed(delta); if (vm.active) caption.innerHTML = renderMarkdown(shown); },
      });
      if (!vm.active) { stopSpeaking(); break; }
      if (!raw) { stopSpeaking(); vm.idle = true; setVoiceState("error", answerError || "Sorin couldn't answer that. Tap the circle to try again."); continue; }
      caption.innerHTML = renderMarkdown(raw);
      queue.finish();
      await queue.done;
    }
  }

  function voiceError(code) {
    if (code === "not-allowed" || code === "service-not-allowed" || code === "NotAllowedError") return "The microphone is blocked for this app. Allow it in the browser's site settings, then try again.";
    if (code === "audio-capture") return "No microphone was found on this device.";
    if (code === "network") return "Voice needs an internet connection — check the connection and try again.";
    return "Voice input didn't work this time. Try again, or type the question.";
  }

  // Markdown → something pleasant to hear.
  function speakable(md) {
    return String(md || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
      .replace(/\|/g, ", ")
      .replace(/^#+\s*/gm, "")
      .replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|[*_`]/g, "")
      .replace(/#\s?(\w)/g, "number $1")
      .replace(/\bTTD\b/g, "TT dollars")
      .replace(/(,\s*){2,}/g, ", ")
      .replace(/\s*\n+\s*/g, ". ")
      .replace(/\.\s*\./g, ".")
      .trim();
  }

  // Sentences packed into pieces of at most `max` characters.
  function chunkText(text, max) {
    return text.match(/[^.!?]+[.!?]*\s*/g)?.reduce((out, sentence) => {
      if (out.length && (out[out.length - 1] + sentence).length < max) out[out.length - 1] += sentence;
      else out.push(sentence.slice(0, max));
      return out;
    }, []) || [text.slice(0, max)];
  }

  // Gemini's voice when it's switched on and answering; otherwise (or the
  // moment it fails) the device's own voice, so an answer is always read.
  //
  // Speech is a queue fed as the answer streams in: the first sentence is
  // voiced as soon as it's written, the rest when the answer is complete —
  // two voice requests per answer, so Sorin starts talking quickly without
  // using up Gemini's free voice limit.
  let geminiVoiceOffUntil = 0;
  let speakToken = 0;
  let wakeSpeechQueue = null;

  function speechQueue({ button = null, onStart } = {}) {
    stopSpeaking();
    const token = speakToken;
    app.speakingButton = button;
    const geminiOn = () => app.status?.voice?.engine === "gemini" && Date.now() >= geminiVoiceOffUntil;
    const items = [];
    let buffer = "";
    let firstCut = true;
    let closed = false;
    let wake = null;
    let started = false;
    wakeSpeechQueue = () => wake?.();
    if (button) button.textContent = geminiOn() ? "Preparing voice…" : "Stop reading";

    const add = (raw) => {
      for (const piece of chunkText(speakable(raw), 850)) {
        const text = piece.trim();
        if (!text) continue;
        items.push({ text, audio: geminiOn() ? post({ action: "speak", text }).catch((err) => ({ error: err })) : null });
      }
      wake?.();
    };
    const feed = (delta) => {
      buffer += delta;
      if (!firstCut) return;
      const re = /[.!?](?=\s)|\n/g;
      let m;
      while ((m = re.exec(buffer))) {
        if (m.index < 20) continue;
        add(buffer.slice(0, m.index + 1));
        buffer = buffer.slice(m.index + 1);
        firstCut = false;
        break;
      }
    };
    const finish = () => {
      if (buffer.trim()) add(buffer);
      buffer = "";
      closed = true;
      wake?.();
    };
    const begin = () => {
      if (started) return;
      started = true;
      if (button) button.textContent = "Stop reading";
      onStart?.();
    };
    const done = (async () => {
      let i = 0;
      for (;;) {
        if (token !== speakToken) return;
        if (i >= items.length) {
          if (closed) break;
          await new Promise((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const item = items[i++];
        let played = false;
        if (item.audio && Date.now() >= geminiVoiceOffUntil) {
          const clip = await item.audio;
          if (token !== speakToken) return;
          if (clip && !clip.error) {
            begin();
            played = await playClip(clip);
          } else {
            const limited = /limit/i.test(clip?.error?.message || "");
            geminiVoiceOffUntil = Date.now() + (limited ? 10 : 2) * 60_000;
            if (limited) {
              voiceStatus("Gemini's voice has reached its free limit for now — using this device's voice.");
              if (app.voiceMode) $("orinVmHint").textContent = "Gemini's voice has reached its free limit — using this device's voice for now.";
            }
          }
          if (token !== speakToken) return;
        }
        if (!played) { begin(); await deviceSpeak(item.text, button); }
      }
      if (token === speakToken) resetSpeakingButton(button);
    })();
    return { feed, finish, done };
  }

  async function speak(markdown, button) {
    const queue = speechQueue({ button: button || null });
    queue.feed(String(markdown || ""));
    queue.finish();
    await queue.done;
  }

  function playClip({ audio, mimeType }) {
    return new Promise((resolve) => {
      let url = "";
      try {
        const bytes = Uint8Array.from(atob(audio), (c) => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: mimeType || "audio/wav" }));
      } catch (_) { resolve(false); return; }
      const el = audioEl || (audioEl = new Audio());
      const done = (ok) => { el.onended = el.onerror = null; URL.revokeObjectURL(url); resolve(ok); };
      el.onended = () => done(true);
      el.onerror = () => done(false);
      el.src = url;
      const playing = el.play();
      if (playing && playing.catch) playing.catch(() => done(false));
    });
  }

  // Resolves when the last piece has been read (or reading is stopped).
  function deviceSpeak(text, button) {
    if (!synth) { resetSpeakingButton(button); return Promise.resolve(); }
    return new Promise((resolve) => {
      // Short pieces: some browsers cut off a single long utterance.
      const pieces = chunkText(text, 220);
      const token = speakToken;
      const voice = pickVoice();
      let watch = null;
      const finish = () => { clearInterval(watch); resolve(); };
      app.speakingButton = button || null;
      if (app.speakingButton) app.speakingButton.textContent = "Stop reading";
      pieces.forEach((piece, i) => {
        const u = new SpeechSynthesisUtterance(piece.trim());
        u.lang = voice?.lang || english;
        if (voice) u.voice = voice;
        u.rate = 1.02;
        if (i === pieces.length - 1) u.onend = u.onerror = () => { if (token === speakToken) resetSpeakingButton(button); finish(); };
        synth.speak(u);
      });
      // Stopped part-way: a cancelled utterance doesn't always call back.
      watch = setInterval(() => { if (token !== speakToken) finish(); }, 250);
    });
  }

  function pickVoice() {
    try { const chosen = window.RPC_PREFERRED_VOICE?.(); if (chosen) return chosen; } catch (_) { /* fall through */ }
    const voices = synth?.getVoices?.() || [];
    const lang = english.toLowerCase();
    return voices.find((v) => v.lang.toLowerCase() === lang && v.localService)
      || voices.find((v) => v.lang.toLowerCase() === lang)
      || voices.find((v) => v.lang.toLowerCase().startsWith("en") && v.default)
      || voices.find((v) => v.lang.toLowerCase().startsWith("en"))
      || null;
  }

  function resetSpeakingButton(button) {
    if (button) button.textContent = "Listen";
    if (app.speakingButton === button) app.speakingButton = null;
  }

  function stopSpeaking() {
    speakToken += 1;
    const button = app.speakingButton;
    app.speakingButton = null;
    if (button) button.textContent = "Listen";
    if (audioEl && audioEl.onended) { audioEl.pause(); audioEl.onended(); }
    if (synth) synth.cancel();
    wakeSpeechQueue?.();
  }

  // Leaving the page or the app stops the mic and the voice.
  document.addEventListener("visibilitychange", () => { if (document.hidden) { stopListening(); stopSpeaking(); } });
  window.addEventListener("rpc-view-change", (e) => { if (e.detail !== "orin") { stopListening(); stopSpeaking(); } });

  // A full invoice as it will be saved — customer, every line, totals, dates — so mistakes show before anything exists.
  const ttd = (n) => "TT$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function invoicePreviewHtml(p) {
    const c = p.customer || {};
    const missing = (v, label) => (v ? esc(v) : `<span class="oip-missing">no ${label}</span>`);
    return `<div class="orin-inv-preview">
      <div class="oip-to"><span class="oip-k">Bill to</span><strong>${esc(c.name || "—")}</strong><span>${missing(c.phone, "phone")} · ${missing(c.email, "email")}</span></div>
      <table class="oip-lines"><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${(p.lines || []).map((l) => `<tr><td>${esc(l.description)}${l.detail ? `<small>${esc(l.detail)}</small>` : ""}</td><td>${esc(l.qty)}</td><td>${ttd(l.rate)}</td><td>${ttd(l.amount)}</td></tr>`).join("")}</tbody></table>
      <dl class="oip-totals"><div><dt>Total</dt><dd>${ttd(p.total)}</dd></div><div><dt>Already paid</dt><dd>${ttd(p.paid)}</dd></div><div class="oip-balance"><dt>Balance due</dt><dd>${ttd(p.balance)}</dd></div></dl>
      <p class="oip-meta">Invoice date ${esc(p.invoiceDate)} · Due ${esc(p.dueDate)} · ${esc(p.terms)}${p.repairs?.length ? ` · Linked to ${p.repairs.map((r) => "repair #" + esc(r)).join(", ")}` : ""}</p>
      ${p.emailTo ? `<p class="oip-meta">Will be emailed to <strong>${esc(p.emailTo)}</strong> (PDF attached) when you confirm.</p>` : ""}
    </div>`;
  }

  function moneyChangeCard(draft) {
    const preview = draft.preview;
    const isInvoice = draft.button === "Create invoice" || draft.button === "Create and send invoice";
    const sendsOnConfirm = !!preview?.emailTo;
    const canSendToo = isInvoice && !sendsOnConfirm && preview?.canEmail === true && app.status?.permissions?.emailInvoice !== "off";
    const card = document.createElement("div");
    card.className = "orin-expense-card";
    const confirmLabel = !isInvoice ? draft.button || "Save change" : sendsOnConfirm ? "Confirm and send invoice" : "Confirm and create invoice";
    card.innerHTML = `
      <p class="field-label">${esc(draft.title)}</p>
      ${preview ? invoicePreviewHtml(preview) : `<ul class="ci-list-plain">${draft.lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`}
      <div class="orin-invoice-draft-actions"><button type="button" class="primary-btn orin-invoice-send">${esc(confirmLabel)}</button>${canSendToo ? '<button type="button" class="ghost-btn" data-invoice-email>Confirm, create and email</button>' : ""}${preview ? '<button type="button" class="ghost-btn" data-invoice-change>Change something</button>' : ""}</div>
      <p class="field-error" role="status" hidden></p>`;
    const button = card.querySelector("button");
    const feedback = card.querySelector("[role=status]");
    const emailButton = card.querySelector("[data-invoice-email]");
    const changeButton = card.querySelector("[data-invoice-change]");
    const initialActions = button.parentElement;
    // Wrong detail? Nothing is saved yet: tell Sorin what to fix and it prepares a fresh preview.
    if (changeButton) changeButton.onclick = () => {
      const input = $("orinInput");
      if (!input) return;
      input.value = "Change the invoice draft: ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };
    const confirm = async (email = false) => {
      feedback.hidden = true;
      button.disabled = true;
      if (emailButton) emailButton.disabled = true;
      if (changeButton) changeButton.disabled = true;
      try {
        const { record } = await post({ action: "saveMoneyChange", draft: { payload: draft.payload, signature: draft.signature, ...(email ? { send: true } : {}) } });
        sorinChanged(payloadType(draft));
        if (record?.emailed) {
          card.querySelector(".field-label").textContent = "Invoice emailed";
          const to = [].concat(record.to || []).join(", ");
          initialActions.replaceWith(Object.assign(document.createElement("p"), { className: "orin-note-saved", innerHTML: `✓ Invoice <strong>${esc(record.number)}</strong> emailed to ${esc(to)}.` }));
        } else if (record?.number) {
          // The site is hosted on GitHub Pages, but invoices live on the API host.
          const url = new URL("/api/invoice", ORIN_URL);
          url.searchParams.set("token", record.token);
          const actions = document.createElement("div");
          const message = document.createElement("p");
          message.className = "orin-note-saved";
          message.innerHTML = `✓ Invoice <strong>${esc(record.number)}</strong> created — <a href="${esc(url.href)}" target="_blank" rel="noopener">Open invoice</a>.`;
          actions.appendChild(message);
          const preview = document.createElement("a");
          preview.className = "ghost-btn";
          preview.textContent = "Preview PDF";
          const pdfUrl = new URL(url);
          pdfUrl.searchParams.set("format", "pdf");
          preview.href = pdfUrl.href;
          preview.target = "_blank";
          preview.rel = "noopener";
          actions.appendChild(preview);
          const edit = document.createElement("button");
          edit.type = "button";
          edit.className = "ghost-btn";
          edit.textContent = "Preview & edit invoice";
          actions.appendChild(edit);
          const send = document.createElement("button");
          send.type = "button";
          send.className = "primary-btn orin-invoice-send";
          send.textContent = "Send and email invoice";
          send.hidden = record.canEmail !== true;
          actions.appendChild(send);
          const open = async (email) => {
            feedback.hidden = true;
            edit.disabled = send.disabled = true;
            try {
              // Load the latest invoice rather than editing a stale chat snapshot.
              const result = await post({ action: "getInvoiceForChat", id: record.id });
              if (!window.RPC_INVOICE?.openEditor) throw new Error("Invoice editor isn't available. Refresh the app.");
              if (email && !result.canEmail) throw new Error("Invoice emailing is not permitted in this session.");
              window.RPC_INVOICE.openEditor(result.invoice, { preferEmail: email, allowEmail: result.canEmail, allowDelete: false });
            } catch (err) {
              feedback.textContent = err.message;
              feedback.hidden = false;
            } finally { edit.disabled = send.disabled = false; }
          };
          edit.onclick = () => open(false);
          send.onclick = () => open(true);
          initialActions.replaceWith(actions);
          card.querySelector(".field-label").textContent = "Invoice created";
        } else if (record?.message) {
          initialActions.replaceWith(Object.assign(document.createElement("p"), { className: "orin-note-saved", textContent: "✓ " + record.message }));
          card.querySelector(".field-label").textContent = draft.button === "Check in" ? "Repair checked in" : payloadType(draft) === "agendaCashReminder" ? "Agenda updated" : payloadType(draft) === "readyEmail" ? "Email sent" : "Payment recorded";
        } else {
          button.textContent = "Saved";
        }
      } catch (err) {
        feedback.textContent = err.message;
        feedback.hidden = false;
        button.disabled = false;
        if (emailButton) emailButton.disabled = false;
        if (changeButton) changeButton.disabled = false;
      }
    };
    button.onclick = () => confirm(false);
    if (emailButton) emailButton.onclick = () => confirm(true);
    return card;
  }

  return {
    Recognition, moneyChangeCard, playClip, setSpeakAll, speak, stopDictation, stopSpeaking, synth,
    toggleDictation, unlockSpeech, voiceError,
  };
};
