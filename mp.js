"use strict";
/* ================= Multiplayer Controller =================
 * Coordinates WebRTC P2P rooms (via Net), Host game loop, Guest sync,
 * lobby UI, countdown timers, comparative reveals, and final podium.
 */
(function(){
  const G = window.GTC;
  const MC = window.MPCore;
  const Net = window.Net;
  const $ = G.$;

  const MAX_PLAYERS = 8;
  const STORAGE_NAME = 'gtc_mp_name_v1';
  const STORAGE_COLOR = 'gtc_mp_color_v1';

  const MP = {
    active: false,
    role: null, // 'host' | 'guest'
    conn: null, // Net room handle
    code: '',
    myId: '',
    phase: 'idle', // 'idle' | 'lobby' | 'play' | 'reveal' | 'podium'
    settings: MC.sanitizeSettings(MC.DEFAULT_SETTINGS),
    players: [], // [{ id, name, color, isHost, score, streak, bestStreak, fine, hist, connected, spectating }]
    schedule: [],
    roundIdx: 0,
    totalRounds: 0,
    currentPayload: null,
    roundStartMs: 0,
    durationMs: 0,
    deadlineMs: 0,
    timerId: null,
    hostDeadlineTimer: null,
    submissions: {}, // host-only: { [playerId]: { sub, elapsedMs } }
    submittedIds: new Set(),
    readyIds: new Set(),
    mySubmitted: false,
    myReady: false,
    lastReveal: null, // { roundIdx, totalRounds, payload, entries, standings }
    profile: { name: '', color: MC.PLAYER_COLORS[0] }
  };

  /* ---- Profile persistence ---- */
  function loadProfile(){
    try{
      MP.profile.name = localStorage.getItem(STORAGE_NAME) || '';
      const c = localStorage.getItem(STORAGE_COLOR);
      if(c && MC.PLAYER_COLORS.includes(c)) MP.profile.color = c;
      else MP.profile.color = MC.PLAYER_COLORS[Math.floor(Math.random() * MC.PLAYER_COLORS.length)];
    }catch(e){}
    if(!MP.profile.name){
      MP.profile.name = MC.DEFAULT_NAMES[Math.floor(Math.random() * MC.DEFAULT_NAMES.length)];
    }
  }
  function saveProfile(){
    try{
      localStorage.setItem(STORAGE_NAME, MP.profile.name);
      localStorage.setItem(STORAGE_COLOR, MP.profile.color);
    }catch(e){}
  }

  function esc(s){
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function initials(name){
    const parts = String(name || '?').trim().split(/\s+/);
    if(parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || '?').slice(0, 2).toUpperCase();
  }
  function inviteUrl(code){
    try{
      const u = new URL(location.href);
      u.searchParams.set('room', code);
      return u.toString();
    }catch(e){
      return '?room=' + code;
    }
  }
  function clearRoomParam(){
    try{
      const u = new URL(location.href);
      if(u.searchParams.has('room')){
        u.searchParams.delete('room');
        history.replaceState(null, '', u.toString());
      }
    }catch(e){}
  }
  function setRoomParam(code){
    try{
      const u = new URL(location.href);
      u.searchParams.set('room', code);
      history.replaceState(null, '', u.toString());
    }catch(e){}
  }

  function pickFreeColor(preferred){
    const used = new Set(MP.players.map(p => p.color));
    if(preferred && MC.PLAYER_COLORS.includes(preferred) && !used.has(preferred)) return preferred;
    const free = MC.PLAYER_COLORS.find(c => !used.has(c));
    return free || preferred || MC.PLAYER_COLORS[0];
  }

  function sanitizeName(raw){
    const t = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 18);
    return t || MC.DEFAULT_NAMES[Math.floor(Math.random() * MC.DEFAULT_NAMES.length)];
  }

  /* ---- Menu UI (Solo / Multiplayer Switcher & Setup) ---- */
  let menuTab = 'solo';

  function renderMenuMP(){
    const nameIn = $('#mpName');
    if(nameIn && document.activeElement !== nameIn) nameIn.value = MP.profile.name;
    const pal = $('#mpColors');
    if(pal){
      pal.innerHTML = MC.PLAYER_COLORS.map(c =>
        `<button type="button" class="swatch${c === MP.profile.color ? ' sel' : ''}" data-c="${c}" style="background:${c}" aria-label="Color ${c}"></button>`
      ).join('');
      pal.querySelectorAll('.swatch').forEach(b => {
        b.onclick = () => {
          MP.profile.color = b.dataset.c;
          saveProfile();
          renderMenuMP();
        };
      });
    }
  }

  function setMenuTab(tab){
    menuTab = tab === 'mp' ? 'mp' : 'solo';
    $('#tabSolo').classList.toggle('sel', menuTab === 'solo');
    $('#tabMP').classList.toggle('sel', menuTab === 'mp');
    $('#soloPanel').style.display = menuTab === 'solo' ? '' : 'none';
    $('#mpPanel').style.display = menuTab === 'mp' ? '' : 'none';
    if(menuTab === 'mp') renderMenuMP();
  }

  function setMenuBusy(busy, msg){
    const cBtn = $('#createRoomBtn'), jBtn = $('#joinRoomBtn');
    if(cBtn) cBtn.disabled = busy;
    if(jBtn) jBtn.disabled = busy;
    const st = $('#mpConnStatus');
    if(st){
      st.textContent = msg || '';
      st.style.display = msg ? 'block' : 'none';
    }
  }

  /* ---- Room Lifecycle ---- */
  function resetRoomState(){
    clearTimers();
    if(MP.conn){ try{ MP.conn.close(); }catch(e){} MP.conn = null; }
    MP.active = false;
    MP.role = null;
    MP.code = '';
    MP.myId = '';
    MP.phase = 'idle';
    MP.players = [];
    MP.schedule = [];
    MP.roundIdx = 0;
    MP.totalRounds = 0;
    MP.currentPayload = null;
    MP.submissions = {};
    MP.submittedIds = new Set();
    MP.readyIds = new Set();
    MP.mySubmitted = false;
    MP.myReady = false;
    MP.lastReveal = null;
    G.setMPChrome(false);
    clearRoomParam();
  }

  function leaveRoom(silent){
    const wasActive = MP.active;
    resetRoomState();
    G.exitToMenu();
    setMenuTab('mp');
    if(wasActive && !silent) G.toast('Left the room');
  }

  function clearTimers(){
    if(MP.timerId){ clearInterval(MP.timerId); MP.timerId = null; }
    if(MP.hostDeadlineTimer){ clearTimeout(MP.hostDeadlineTimer); MP.hostDeadlineTimer = null; }
  }

  async function hostRoom(){
    MP.profile.name = sanitizeName($('#mpName').value);
    saveProfile();
    setMenuBusy(true, 'Creating room…');
    try{
      const conn = await Net.createRoom({
        onPeerJoin(peerId){ /* wait for hello message */ },
        onMessage(peerId, msg){ hostHandleMsg(peerId, msg); },
        onPeerLeave(peerId){ hostHandleLeave(peerId); },
        onError(err){ G.toast('Connection hiccup: ' + (err.type || 'network')); }
      });
      MP.active = true;
      MP.role = 'host';
      MP.conn = conn;
      MP.code = conn.code;
      MP.myId = conn.peerId;
      MP.phase = 'lobby';
      MP.settings = MC.sanitizeSettings(MP.settings);
      MP.players = [{
        id: MP.myId,
        name: MP.profile.name,
        color: MP.profile.color,
        isHost: true,
        score: 0, streak: 0, bestStreak: 0, fine: 0, hist: [],
        connected: true, spectating: false
      }];
      setRoomParam(MP.code);
      setMenuBusy(false, '');
      G.showScreen('lobby');
      renderLobby();
    }catch(err){
      setMenuBusy(false, '');
      G.toast(err.message || 'Could not create room');
    }
  }

  async function joinRoomFlow(rawCode){
    const code = Net.cleanCode(rawCode || $('#roomCodeIn').value);
    if(code.length < 4){
      G.toast('Enter a 5-character room code');
      $('#roomCodeIn').focus();
      return;
    }
    MP.profile.name = sanitizeName($('#mpName').value);
    saveProfile();
    setMenuBusy(true, `Joining room ${code}…`);
    try{
      const conn = await Net.joinRoom(code, {
        onMessage(msg){ guestHandleMsg(msg); },
        onDisconnect(reason){
          if(!MP.active) return;
          resetRoomState();
          G.exitToMenu();
          setMenuTab('mp');
          G.toast(reason || 'Disconnected from host');
        },
        onError(){ G.toast('Connection error'); }
      });
      MP.active = true;
      MP.role = 'guest';
      MP.conn = conn;
      MP.code = conn.code;
      MP.myId = conn.peerId;
      MP.phase = 'lobby';
      setRoomParam(MP.code);
      conn.send({ t: 'hello', name: MP.profile.name, color: MP.profile.color });
      setMenuBusy(false, '');
      G.showScreen('lobby');
      renderLobby();
    }catch(err){
      setMenuBusy(false, '');
      G.toast(err.message || 'Could not join room');
    }
  }

  /* ---- Host Message Handling & Sync ---- */
  function publicPlayers(){
    return MP.players.map(p => ({
      id: p.id, name: p.name, color: p.color, isHost: p.isHost,
      score: p.score, streak: p.streak, bestStreak: p.bestStreak, fine: p.fine,
      hist: p.hist, connected: p.connected, spectating: p.spectating
    }));
  }

  function hostBroadcastLobby(){
    const msg = {
      t: 'room_state',
      phase: MP.phase,
      code: MP.code,
      settings: MP.settings,
      players: publicPlayers()
    };
    MP.conn.broadcast(msg);
    if(MP.phase === 'lobby') renderLobby();
  }

  function hostHandleMsg(peerId, msg){
    if(msg.t === 'hello'){
      const activeCount = MP.players.filter(p => p.connected).length;
      if(activeCount >= MAX_PLAYERS){
        MP.conn.send(peerId, { t: 'rejected', reason: 'Room is full (max 8 players).' });
        setTimeout(() => MP.conn.kick(peerId), 150);
        return;
      }
      const existing = MP.players.find(p => p.id === peerId);
      const name = sanitizeName(msg.name);
      const color = pickFreeColor(msg.color);
      const joiningMidMatch = MP.phase !== 'lobby';
      if(!existing){
        MP.players.push({
          id: peerId, name, color, isHost: false,
          score: 0, streak: 0, bestStreak: 0, fine: 0, hist: [],
          connected: true, spectating: joiningMidMatch
        });
      } else {
        existing.name = name;
        existing.connected = true;
      }
      G.toast(`${name} joined the room!`);
      hostBroadcastLobby();
      if(joiningMidMatch){
        MP.conn.send(peerId, {
          t: 'spectate_wait',
          phase: MP.phase,
          roundIdx: MP.roundIdx,
          totalRounds: MP.totalRounds,
          players: publicPlayers()
        });
      }
      return;
    }

    if(msg.t === 'submit' && MP.phase === 'play'){
      if(msg.roundIdx !== MP.roundIdx) return;
      const pl = MP.players.find(p => p.id === peerId && p.connected && !p.spectating);
      if(!pl || MP.submissions[peerId]) return;
      const elapsedMs = Math.max(0, Date.now() - MP.roundStartMs);
      MP.submissions[peerId] = { sub: msg.sub, elapsedMs };
      MP.submittedIds.add(peerId);
      hostBroadcastSubmitted();
      checkAllSubmitted();
      return;
    }

    if(msg.t === 'ready_next' && MP.phase === 'reveal'){
      if(msg.roundIdx !== MP.roundIdx) return;
      if(msg.ready) MP.readyIds.add(peerId);
      else MP.readyIds.delete(peerId);
      const readyArr = [...MP.readyIds];
      MP.conn.broadcast({ t: 'ready_status', roundIdx: MP.roundIdx, readyIds: readyArr });
      updateRevealReadyUI();
      return;
    }
  }

  function hostHandleLeave(peerId){
    const idx = MP.players.findIndex(p => p.id === peerId);
    if(idx < 0) return;
    const pl = MP.players[idx];
    if(MP.phase === 'lobby'){
      MP.players.splice(idx, 1);
      G.toast(`${pl.name} left the lobby`);
      hostBroadcastLobby();
    } else {
      pl.connected = false;
      G.toast(`${pl.name} disconnected`);
      MP.conn.broadcast({ t: 'room_state', phase: MP.phase, code: MP.code, settings: MP.settings, players: publicPlayers() });
      if(MP.phase === 'play'){
        updateMPStatusBar();
        checkAllSubmitted();
      } else if(MP.phase === 'reveal'){
        MP.readyIds.delete(peerId);
        updateRevealReadyUI();
      }
    }
  }

  function hostKick(peerId){
    if(MP.role !== 'host' || peerId === MP.myId) return;
    MP.conn.send(peerId, { t: 'rejected', reason: 'Removed from room by host.' });
    setTimeout(() => {
      MP.conn.kick(peerId);
      hostHandleLeave(peerId);
    }, 100);
  }

  /* ---- Guest Message Handling ---- */
  function guestHandleMsg(msg){
    if(msg.t === 'rejected'){
      const r = msg.reason || 'Could not join room';
      resetRoomState();
      G.exitToMenu();
      setMenuTab('mp');
      G.toast(r);
      return;
    }
    if(msg.t === 'room_state'){
      MP.settings = MC.sanitizeSettings(msg.settings);
      MP.players = msg.players || [];
      if(msg.phase === 'lobby'){
        clearTimers();
        MP.phase = 'lobby';
        G.setMPChrome(false);
        G.showScreen('lobby');
        renderLobby();
      } else {
        updateMPStatusBar();
      }
      return;
    }
    if(msg.t === 'spectate_wait'){
      MP.players = msg.players || MP.players;
      MP.roundIdx = msg.roundIdx;
      MP.totalRounds = msg.totalRounds;
      G.showScreen('lobby');
      renderLobby(true);
      return;
    }
    if(msg.t === 'round_start'){
      MP.players = msg.players || MP.players;
      MP.roundIdx = msg.roundIdx;
      MP.totalRounds = msg.totalRounds;
      MP.currentPayload = msg.payload;
      MP.durationMs = msg.durationMs || 0;
      startRoundClient();
      return;
    }
    if(msg.t === 'submitted_status'){
      if(msg.roundIdx !== MP.roundIdx) return;
      MP.submittedIds = new Set(msg.submittedIds || []);
      updateMPStatusBar();
      return;
    }
    if(msg.t === 'round_reveal'){
      if(msg.roundIdx !== MP.roundIdx) return;
      MP.players = msg.players || MP.players;
      MP.lastReveal = msg;
      MP.readyIds = new Set();
      MP.myReady = false;
      showRevealClient(msg);
      return;
    }
    if(msg.t === 'ready_status'){
      if(msg.roundIdx !== MP.roundIdx) return;
      MP.readyIds = new Set(msg.readyIds || []);
      updateRevealReadyUI();
      return;
    }
    if(msg.t === 'match_over'){
      MP.players = msg.players || MP.players;
      showPodiumClient(msg);
      return;
    }
  }

  /* ---- Lobby Rendering ---- */
  function renderLobby(spectatingWait){
    const isHost = MP.role === 'host';
    $('#lobbyCode').textContent = MP.code || '-----';
    $('#lobbyModeBadge').textContent = Net.isLocalTest() ? 'Local Test P2P' : 'WebRTC P2P';

    const list = $('#lobbyPlayers');
    const connPlayers = MP.players.filter(p => p.connected);
    $('#lobbyCount').textContent = `${connPlayers.length}/${MAX_PLAYERS}`;
    list.innerHTML = connPlayers.map(p => {
      const me = p.id === MP.myId;
      const crown = p.isHost ? `<span class="mp-badge host" title="Host">${G.ico('crown')} Host</span>` : '';
      const you = me ? `<span class="mp-badge you">You</span>` : '';
      const kick = isHost && !me ? `<button class="mp-kick" data-kick="${esc(p.id)}" title="Remove player" aria-label="Remove ${esc(p.name)}">×</button>` : '';
      return `<div class="mp-player-row">
        <span class="mp-dot" style="background:${esc(p.color)}"></span>
        <span class="mp-pname">${esc(p.name)}</span>
        ${you}${crown}${kick}
      </div>`;
    }).join('');
    if(isHost){
      list.querySelectorAll('[data-kick]').forEach(b => b.onclick = () => hostKick(b.dataset.kick));
    }

    // Settings UI
    const modesEl = $('#lobbyModes');
    modesEl.innerHTML = Object.entries(G.MODES).map(([k, m]) => {
      const on = MP.settings.modes.includes(k);
      return `<button type="button" class="chip${on ? ' sel' : ''}" data-m="${k}" ${isHost ? '' : 'disabled'}>${G.ico(m.icon)}${m.name}</button>`;
    }).join('') + `<button type="button" class="chip${MP.settings.includeOutlier ? ' sel' : ''}" data-outlier="1" ${isHost ? '' : 'disabled'}>${G.ico('lens')}Outlier bonus</button>`;

    if(isHost){
      modesEl.querySelectorAll('[data-m]').forEach(b => {
        b.onclick = () => {
          const m = b.dataset.m;
          const set = new Set(MP.settings.modes);
          if(set.has(m)){
            if(set.size <= 1){ G.toast('Keep at least one challenge'); return; }
            set.delete(m);
          } else set.add(m);
          MP.settings.modes = [...set];
          hostBroadcastLobby();
        };
      });
      const outBtn = modesEl.querySelector('[data-outlier]');
      if(outBtn) outBtn.onclick = () => { MP.settings.includeOutlier = !MP.settings.includeOutlier; hostBroadcastLobby(); };
    }

    // Difficulty
    const diffEl = $('#lobbyDiff');
    diffEl.innerHTML = Object.entries(G.DIFFS).map(([k, v]) =>
      `<button type="button" data-d="${k}" class="${k === MP.settings.diff ? 'sel' : ''}" ${isHost ? '' : 'disabled'}>
        <span class="chilis">${G.ico('chili').repeat(v.n)}</span><span class="t">${v.name}</span>
      </button>`
    ).join('');
    if(isHost){
      diffEl.querySelectorAll('button').forEach(b => b.onclick = () => { MP.settings.diff = b.dataset.d; hostBroadcastLobby(); });
    }

    // Rounds
    const rEl = $('#lobbyRounds');
    rEl.innerHTML = [5, 6, 8, 12].map(n =>
      `<button type="button" class="pill${MP.settings.rounds === n ? ' sel' : ''}" data-r="${n}" ${isHost ? '' : 'disabled'}>${n}</button>`
    ).join('');
    if(isHost){
      rEl.querySelectorAll('button').forEach(b => b.onclick = () => { MP.settings.rounds = Number(b.dataset.r); hostBroadcastLobby(); });
    }

    // Timer
    const tEl = $('#lobbyTimer');
    tEl.innerHTML = [[15, '15s'], [25, '25s'], [40, '40s'], [0, '∞']].map(([sec, lbl]) =>
      `<button type="button" class="pill${MP.settings.timerSec === sec ? ' sel' : ''}" data-t="${sec}" ${isHost ? '' : 'disabled'}>${lbl}</button>`
    ).join('');
    if(isHost){
      tEl.querySelectorAll('button').forEach(b => b.onclick = () => { MP.settings.timerSec = Number(b.dataset.t); hostBroadcastLobby(); });
    }

    // Footer actions
    const foot = $('#lobbyActions');
    if(spectatingWait){
      foot.innerHTML = `<div class="mp-wait-note">${G.ico('clock')} Match in progress (Round ${MP.roundIdx + 1}/${MP.totalRounds}). You’ll automatically join on the next round!</div>`;
    } else if(isHost){
      const enough = connPlayers.length >= 2;
      foot.innerHTML = `
        <button id="startMatchBtn" class="btn primary wide" ${enough ? '' : 'disabled'}>
          ${enough ? `Start match! ${G.ico('play')}` : 'Waiting for friends to join…'}
        </button>
        ${!enough ? `<button id="startSoloRoomBtn" class="btn mp-sub-btn">Practice alone in this room</button>` : ''}`;
      const sb = $('#startMatchBtn');
      if(sb) sb.onclick = () => hostStartMatch();
      const ssb = $('#startSoloRoomBtn');
      if(ssb) ssb.onclick = () => hostStartMatch();
    } else {
      const host = connPlayers.find(p => p.isHost);
      foot.innerHTML = `<div class="mp-wait-note">${G.ico('clock')} Waiting for <b>${esc(host ? host.name : 'the host')}</b> to start the match…</div>`;
    }
  }

  /* ---- Host Match Progression ---- */
  function hostStartMatch(){
    if(MP.role !== 'host') return;
    MP.players = MP.players.filter(p => p.connected);
    MP.players.forEach(p => {
      p.score = 0; p.streak = 0; p.bestStreak = 0; p.fine = 0; p.hist = []; p.spectating = false;
    });
    MP.schedule = MC.buildRoundSchedule(MP.settings);
    MP.totalRounds = MP.schedule.length;
    MP.roundIdx = 0;
    hostLaunchRound(0);
  }

  function hostLaunchRound(idx){
    clearTimers();
    MP.phase = 'play';
    MP.roundIdx = idx;
    // Bring in any mid-match spectators for the new round
    MP.players.forEach(p => { if(p.connected) p.spectating = false; });
    const kind = MP.schedule[idx];
    const payload = MC.generateRoundPayload(kind, MP.settings.diff);
    const durationMs = MC.roundDurationMs(kind, MP.settings.timerSec);

    MP.currentPayload = payload;
    MP.durationMs = durationMs;
    MP.roundStartMs = Date.now();
    MP.submissions = {};
    MP.submittedIds = new Set();
    MP.readyIds = new Set();

    const msg = {
      t: 'round_start',
      roundIdx: idx,
      totalRounds: MP.totalRounds,
      payload,
      durationMs,
      players: publicPlayers()
    };
    MP.conn.broadcast(msg);
    startRoundClient();

    if(durationMs > 0){
      // +1400ms grace period so guests' auto-submitted drafts arrive over WebRTC before host closes
      MP.hostDeadlineTimer = setTimeout(() => {
        if(MP.phase === 'play' && MP.roundIdx === idx) hostFinalizeRound();
      }, durationMs + 1400);
    }
  }

  function hostBroadcastSubmitted(){
    const arr = [...MP.submittedIds];
    MP.conn.broadcast({ t: 'submitted_status', roundIdx: MP.roundIdx, submittedIds: arr });
    updateMPStatusBar();
  }

  function activePlayers(){
    return MP.players.filter(p => p.connected && !p.spectating);
  }

  function checkAllSubmitted(){
    if(MP.role !== 'host' || MP.phase !== 'play') return;
    const act = activePlayers();
    if(act.length > 0 && act.every(p => MP.submittedIds.has(p.id))){
      hostFinalizeRound();
    }
  }

  function hostFinalizeRound(){
    if(MP.role !== 'host' || MP.phase !== 'play') return;
    clearTimers();
    // Ensure host's own draft is captured if timer ran out
    if(!MP.submissions[MP.myId]){
      const draft = G.getCurDraft();
      MP.submissions[MP.myId] = { sub: draft, elapsedMs: MP.durationMs };
    }
    MP.phase = 'reveal';

    const act = activePlayers();
    const entries = MC.tallyRound(act, MP.currentPayload, MP.submissions, MP.durationMs);
    const byId = Object.fromEntries(entries.map(e => [e.id, e]));
    MP.players.forEach(p => {
      const e = byId[p.id];
      if(!e) return;
      p.score = e.totalScore;
      p.streak = e.streak;
      p.bestStreak = e.bestStreak;
      p.fine = e.fine;
      p.hist.push(e.histMark);
    });

    const standings = [...MP.players]
      .sort((a, b) => (b.score - a.score) || (b.fine - a.fine))
      .map(p => ({ id: p.id, name: p.name, color: p.color, score: p.score, streak: p.streak, fine: p.fine, connected: p.connected }));

    const revealMsg = {
      t: 'round_reveal',
      roundIdx: MP.roundIdx,
      totalRounds: MP.totalRounds,
      payload: MP.currentPayload,
      entries,
      standings,
      players: publicPlayers()
    };
    MP.lastReveal = revealMsg;
    MP.readyIds = new Set();
    MP.myReady = false;
    MP.conn.broadcast(revealMsg);
    showRevealClient(revealMsg);
  }

  function hostNextStep(){
    if(MP.role !== 'host' || MP.phase !== 'reveal') return;
    if(MP.roundIdx + 1 >= MP.totalRounds){
      MP.phase = 'podium';
      const standings = [...MP.players].sort((a, b) => (b.score - a.score) || (b.fine - a.fine) || (b.bestStreak - a.bestStreak));
      const msg = {
        t: 'match_over',
        totalRounds: MP.totalRounds,
        diff: MP.settings.diff,
        players: publicPlayers(),
        standings: standings.map(p => ({
          id: p.id, name: p.name, color: p.color, score: p.score,
          fine: p.fine, bestStreak: p.bestStreak, hist: p.hist
        }))
      };
      MP.conn.broadcast(msg);
      showPodiumClient(msg);
    } else {
      hostLaunchRound(MP.roundIdx + 1);
    }
  }

  function hostBackToLobby(){
    if(MP.role !== 'host') return;
    clearTimers();
    MP.phase = 'lobby';
    MP.players = MP.players.filter(p => p.connected);
    MP.players.forEach(p => { p.score = 0; p.streak = 0; p.bestStreak = 0; p.fine = 0; p.hist = []; p.spectating = false; });
    G.setMPChrome(false);
    G.showScreen('lobby');
    hostBroadcastLobby();
  }

  /* ---- Client Round Execution ---- */
  function startRoundClient(){
    clearTimers();
    MP.phase = 'play';
    MP.mySubmitted = false;
    MP.submittedIds = new Set();
    MP.roundStartMs = Date.now();
    MP.deadlineMs = MP.durationMs > 0 ? MP.roundStartMs + MP.durationMs : 0;

    G.setMPChrome(true);
    G.showScreen('game');
    $('#mpLocked').classList.remove('on');
    $('#mpLocked').innerHTML = '';

    updateMPTopbar();
    updateMPStatusBar();

    G.startMPRound(MP.currentPayload, submitMyAnswer);

    if(MP.durationMs > 0){
      updateTimerDisplay();
      MP.timerId = setInterval(() => {
        const rem = MP.deadlineMs - Date.now();
        updateTimerDisplay();
        if(rem <= 0){
          clearInterval(MP.timerId);
          MP.timerId = null;
          if(!MP.mySubmitted){
            const draft = G.getCurDraft();
            submitMyAnswer(draft, true);
          }
        }
      }, 150);
    } else {
      const tEl = $('#mpTimer');
      tEl.className = 'mp-timer';
      tEl.innerHTML = `${G.ico('clock')} ∞`;
    }
  }

  function updateTimerDisplay(){
    const tEl = $('#mpTimer');
    if(!tEl || !MP.deadlineMs) return;
    const remSec = Math.max(0, Math.ceil((MP.deadlineMs - Date.now()) / 1000));
    tEl.innerHTML = `${G.ico('clock')} ${remSec}s`;
    tEl.className = 'mp-timer' + (remSec <= 4 ? ' crit' : remSec <= 8 ? ' warn' : '');
  }

  function updateMPTopbar(){
    $('#mpRoundLbl').innerHTML = `<span class="mp-rd-word">Round </span>${MP.roundIdx + 1}/${MP.totalRounds}`;
    const sorted = [...MP.players].sort((a, b) => b.score - a.score);
    const me = MP.players.find(p => p.id === MP.myId);
    const rank = sorted.findIndex(p => p.id === MP.myId) + 1;
    $('#mpScore').textContent = me ? me.score : 0;
    $('#mpRank').textContent = rank > 0 ? `#${rank}` : '—';
  }

  function updateMPStatusBar(){
    const bar = $('#mpStatusBar');
    if(!bar || !MP.active) return;
    const act = activePlayers();
    bar.innerHTML = act.map(p => {
      const done = MP.submittedIds.has(p.id);
      const me = p.id === MP.myId;
      return `<span class="mp-pill${done ? ' done' : ''}${me ? ' me' : ''}">
        <i class="mp-dot" style="background:${esc(p.color)}"></i>
        <span>${esc(p.name)}</span>
        ${done ? `<span class="mp-chk">✓</span>` : ''}
      </span>`;
    }).join('');
    if(MP.mySubmitted && MP.phase === 'play'){
      const waiting = act.filter(p => !MP.submittedIds.has(p.id)).length;
      if(waiting > 0){
        $('#mpLocked').innerHTML = `${G.ico('check')} Locked in! Waiting for <b>${waiting}</b> ${waiting === 1 ? 'player' : 'players'}…`;
        $('#mpLocked').classList.add('on');
      }
    }
  }

  function submitMyAnswer(sub, isAuto){
    if(MP.phase !== 'play' || MP.mySubmitted) return;
    MP.mySubmitted = true;
    G.lockControls();
    const elapsedMs = Math.max(0, Date.now() - MP.roundStartMs);
    $('#mpLocked').innerHTML = isAuto
      ? `${G.ico('clock')} Time’s up! ${sub ? 'Submitted your draft.' : 'Tallying scores…'}`
      : `${G.ico('check')} Locked in! Waiting for others…`;
    $('#mpLocked').classList.add('on');

    if(MP.role === 'host'){
      MP.submissions[MP.myId] = { sub, elapsedMs };
      MP.submittedIds.add(MP.myId);
      hostBroadcastSubmitted();
      checkAllSubmitted();
    } else {
      MP.submittedIds.add(MP.myId);
      updateMPStatusBar();
      MP.conn.send({ t: 'submit', roundIdx: MP.roundIdx, sub });
    }
  }

  /* ---- Comparative Reveal ---- */
  function buildExplainText(payload, myEntry){
    const kind = payload.kind;
    if(kind === 'corr'){
      const st = MC.stats(payload.pts);
      const parts = [G.describeR(st.r), G.r2txt(st.r)];
      if(myEntry && myEntry.valid) parts.push(G.biasTip(st.r, myEntry.g));
      return parts.filter(Boolean).join(' ');
    }
    if(kind === 'line'){
      const st = MC.stats(payload.pts);
      return `The least-squares line passes through (x̄, ȳ) with slope r·(sy/sx) = ${MC.fmt(st.r)} × ${MC.fmt(st.sy / st.sx)} = ${MC.fmt(st.b)}. Every player’s fitted line is drawn above in their color.`;
    }
    if(kind === 'mean'){
      return payload.skew
        ? 'An asymmetric distribution: the long tail pulls the mean (green) away from the densest cluster and median (gray). Compare everyone’s targets above!'
        : 'A symmetric distribution: the mean lies right at the center of the ellipse. Compare everyone’s targets above!';
    }
    if(kind === 'order'){
      const rs = payload.sets.map(pts => MC.stats(pts).r).sort((a, b) => a - b);
      return `Correct order from lowest to highest: ${rs.map(v => MC.fmt(v)).join(' < ')}. Remember negative correlations come before zero and positive ones.`;
    }
    if(kind === 'build'){
      return `Target was r = ${MC.fmt(payload.target)}. Tap any player below to inspect the scatter plot they drew!`;
    }
    if(kind === 'slope'){
      const sA = MC.stats(payload.A), sB = MC.stats(payload.B);
      return payload.same
        ? `Same r (${MC.fmt(sA.r)}), very different slopes (${MC.fmt(sA.b)} vs ${MC.fmt(sB.b)}). Slope depends on y-scale; correlation measures tightness around the line.`
        : `Nearly equal slopes (${MC.fmt(sA.b)} vs ${MC.fmt(sB.b)}), but different correlations (${MC.fmt(sA.r)} vs ${MC.fmt(sB.r)}). Equal slopes do not mean equal r.`;
    }
    if(kind === 'outlier'){
      const sAll = MC.stats(payload.pts), sNo = MC.stats(payload.pts.filter((_, i) => i !== payload.idx));
      return `The rogue point (circled in red) pulled r from ${MC.fmt(sNo.r)} to ${MC.fmt(sAll.r)} and slope from ${MC.fmt(sNo.b)} to ${MC.fmt(sAll.b)}.`;
    }
    return '';
  }

  function buildCorrNumberLine(actualR, entries){
    const pct = v => ((Math.max(-1, Math.min(1, v)) + 1) / 2) * 100;
    const valid = entries
      .filter(e => e.valid && typeof e.g === 'number')
      .map(e => ({ e, left: pct(e.g) }))
      .sort((a, b) => a.left - b.left);

    // Greedy vertical lane assignment so nearby player badges never overlap
    const laneLast = [];
    const MIN_GAP_PCT = 12;
    const placed = valid.map(item => {
      let lane = laneLast.findIndex(last => item.left - last >= MIN_GAP_PCT);
      if(lane < 0){ lane = laneLast.length; laneLast.push(item.left); }
      else laneLast[lane] = item.left;
      return { ...item, lane };
    });
    const lanesCount = Math.max(1, laneLast.length);
    const trackTop = 26 + (lanesCount - 1) * 23;

    const markers = placed.map(({ e, left, lane }) => {
      const bottomPx = 14 + lane * 23;
      const stemH = bottomPx - 5;
      return `<span class="nl-pin" style="left:${left.toFixed(2)}%;--pc:${esc(e.color)};z-index:${4 + lane}" title="${esc(e.name)}: r = ${MC.fmt(e.g)}">
        <i class="nl-stem" style="height:${stemH}px"></i>
        <i class="nl-dot"></i>
        <em style="bottom:${bottomPx}px">${esc(initials(e.name))}</em>
      </span>`;
    }).join('');
    const trueLeft = pct(actualR);
    return `<div class="nl-wrap">
      <div class="nl-head"><span>Guesses on the r scale</span><b style="color:var(--green)">Actual r = ${MC.fmt(actualR)}</b></div>
      <div class="nl-track" style="margin-top:${trackTop}px">
        <div class="nl-zero"></div>
        ${markers}
        <div class="nl-true" style="left:${trueLeft.toFixed(2)}%" title="Actual r = ${MC.fmt(actualR)}"></div>
      </div>
      <div class="nl-ticks"><span>−1</span><span>−0.5</span><span>0</span><span>0.5</span><span>+1</span></div>
    </div>`;
  }

  function showRevealClient(msg){
    clearTimers();
    MP.phase = 'reveal';
    $('#mpLocked').classList.remove('on');
    const tEl = $('#mpTimer');
    if(tEl){ tEl.className = 'mp-timer done'; tEl.innerHTML = `${G.ico('eye')} Reveal`; }
    updateMPTopbar();

    const entries = msg.entries || [];
    const payload = msg.payload;
    const myEntry = entries.find(e => e.id === MP.myId);
    const kind = payload.kind;

    // Trigger canvas reveal + comparative overlays
    G.revealMPRound(payload, entries, myEntry);

    const isLast = msg.roundIdx + 1 >= msg.totalRounds;
    const grade = myEntry ? myEntry.grade : 'miss';
    const head = !myEntry ? 'Round complete'
      : !myEntry.valid ? 'Time’s up!'
      : grade === 'fine' ? 'Spot on!'
      : grade === 'close' ? 'So close!' : 'Nope!';
    const hico = grade === 'fine' ? 'check' : grade === 'close' ? 'almost' : 'cross';

    let gainHtml = '';
    if(myEntry){
      const parts = [`<span>${G.ico('coin', 'color:#e8a33d')}+${myEntry.gained} pts</span>`];
      if(myEntry.bestBonus > 0) parts.push(`<span style="color:var(--orange)">${G.ico('crown')}+${myEntry.bestBonus} sharpest</span>`);
      if(myEntry.speedBonus > 0) parts.push(`<span style="color:var(--blue)">${G.ico('clock')}+${myEntry.speedBonus} speed</span>`);
      if(myEntry.streakBonus > 0) parts.push(`<span style="color:var(--coral)">${G.ico('fire')}+${myEntry.streakBonus} streak</span>`);
      gainHtml = parts.join('');
    }

    const corrBar = kind === 'corr' ? buildCorrNumberLine(MC.stats(payload.pts).r, entries) : '';

    // Round standings table
    const canPreview = kind === 'build';
    const boardHtml = `<div class="mp-board">
      <div class="mp-board-h"><span>Round ${msg.roundIdx + 1} results</span><span>Round / Total</span></div>
      ${entries.map((e, i) => {
        const me = e.id === MP.myId;
        const crown = e.bestBonus > 0 ? `<span class="mp-crown" title="Sharpest guess">${G.ico('crown')}</span>` : '';
        const previewAttr = canPreview && e.valid && e.pts ? ` data-preview="${esc(e.id)}"` : '';
        const previewCls = canPreview && e.valid && e.pts ? ' previewable' : '';
        return `<div class="mp-row${me ? ' me' : ''}${previewCls}"${previewAttr}>
          <span class="mp-rk">${i + 1}</span>
          <span class="mp-dot" style="background:${esc(e.color)}"></span>
          <div class="mp-rinfo">
            <div class="mp-rname">${esc(e.name)}${me ? ' <small>(you)</small>' : ''} ${crown}</div>
            <div class="mp-rsum">${esc(e.summary)}</div>
          </div>
          <div class="mp-rpts">
            <b class="g-${e.grade}">+${e.gained}</b>
            <small>${e.totalScore} pts</small>
          </div>
        </div>`;
      }).join('')}
    </div>`;

    const explain = buildExplainText(payload, myEntry);
    const isHost = MP.role === 'host';
    const actionHtml = isHost
      ? `<div id="mpReadyInfo" class="mp-ready-info"></div>
         <button class="btn primary" id="mpNextBtn" style="width:100%">${isLast ? G.ico('trophy') + 'See final podium' : 'Next round ' + G.ico('play')}</button>`
      : `<button class="btn primary" id="mpReadyBtn" style="width:100%">${G.ico('check')}Ready for ${isLast ? 'podium' : 'next round'}</button>
         <div id="mpReadyInfo" class="mp-ready-info"></div>`;

    const fb = $('#feedback');
    fb.innerHTML = `
      <div class="fb-top">
        <div class="fb-head ${grade}">${G.ico(hico)}${head}</div>
        <div class="fb-gain">${gainHtml}</div>
      </div>
      <div class="fb-scroll">
        ${corrBar}
        ${boardHtml}
        <p class="fb-text">${G.ico('bulb')}<span>${explain}</span></p>
      </div>
      <div class="fb-foot">${actionHtml}</div>`;
    fb.classList.add('show');

    if(canPreview){
      fb.querySelectorAll('[data-preview]').forEach(row => {
        row.onclick = () => {
          const entry = entries.find(x => x.id === row.dataset.preview);
          if(!entry || !entry.pts) return;
          fb.querySelectorAll('[data-preview]').forEach(r => r.classList.remove('active'));
          row.classList.add('active');
          G.previewBuildPlot(entry);
        };
      });
    }

    if(isHost){
      $('#mpNextBtn').onclick = hostNextStep;
    } else {
      const rb = $('#mpReadyBtn');
      rb.onclick = () => {
        MP.myReady = !MP.myReady;
        rb.classList.toggle('primary', !MP.myReady);
        rb.innerHTML = MP.myReady
          ? `${G.ico('check')}Ready! Waiting for host…`
          : `${G.ico('check')}Ready for ${isLast ? 'podium' : 'next round'}`;
        MP.conn.send({ t: 'ready_next', roundIdx: MP.roundIdx, ready: MP.myReady });
      };
    }
    updateRevealReadyUI();

    if(myEntry && (myEntry.grade === 'fine' || myEntry.bestBonus > 0)) G.confetti(70);
    else if(myEntry && myEntry.grade === 'miss') G.shake($('#stage'));
  }

  function updateRevealReadyUI(){
    const el = $('#mpReadyInfo');
    if(!el || MP.phase !== 'reveal') return;
    const guests = MP.players.filter(p => p.connected && !p.isHost && !p.spectating);
    if(!guests.length){ el.textContent = ''; return; }
    const count = guests.filter(p => MP.readyIds.has(p.id)).length;
    el.textContent = `${count}/${guests.length} ${guests.length === 1 ? 'guest' : 'guests'} ready`;
  }

  /* ---- Final Podium ---- */
  function histStr(hist){
    return (hist || []).map(h => h === 'fine' ? '🟩' : h === 'close' ? '🟨' : h === 'timeout' ? '⏱️' : '🟥').join('');
  }

  function showPodiumClient(msg){
    clearTimers();
    MP.phase = 'podium';
    G.setMPChrome(false);
    G.showScreen('over');

    const standings = msg.standings || [];
    const winner = standings[0];
    const me = standings.find(p => p.id === MP.myId);
    const myRank = standings.findIndex(p => p.id === MP.myId) + 1;

    const title = winner
      ? (winner.id === MP.myId ? 'You won the match!' : `${esc(winner.name)} wins!`)
      : 'Match complete!';

    // Build visual 3-step podium (2nd, 1st, 3rd)
    const p1 = standings[0], p2 = standings[1], p3 = standings[2];
    const slot = (p, place, h) => p ? `
      <div class="pod-col p${place}">
        <div class="pod-who">
          ${place === 1 ? `<div class="pod-crown">${G.ico('crown')}</div>` : ''}
          <span class="mp-dot lg" style="background:${esc(p.color)}"></span>
          <b>${esc(p.name)}</b>
          <small>${p.score} pts</small>
        </div>
        <div class="pod-bar" style="height:${h}px;border-color:${esc(p.color)}">${place}</div>
      </div>` : '';

    const podiumHtml = standings.length >= 2
      ? `<div class="podium">${slot(p2, 2, 68)}${slot(p1, 1, 96)}${slot(p3, 3, 50)}</div>`
      : (p1 ? `<div class="over-score">${G.ico('trophy')}${p1.score}</div>` : '');

    const listHtml = `<div class="ms mp-final-list">${standings.map((p, i) => `
      <div class="${p.id === MP.myId ? 'me-fin' : ''}">
        <span class="mp-fin-left">
          <b class="mp-rk">${i + 1}.</b>
          <span class="mp-dot" style="background:${esc(p.color)}"></span>
          <span>${esc(p.name)}${p.id === MP.myId ? ' <small class="muted">(you)</small>' : ''}</span>
        </span>
        <span class="mp-fin-hist">${histStr(p.hist)}</span>
        <b>${p.score} pts</b>
      </div>`).join('')}</div>`;

    $('#overBody').innerHTML = `
      <div class="over-title">${title}</div>
      <p class="muted" style="margin-top:4px">${msg.totalRounds} rounds · ${G.DIFFS[msg.diff || 'medium'].name}${me ? ` · You finished #${myRank}` : ''}</p>
      ${podiumHtml}
      ${listHtml}`;

    // Wire Over Screen buttons for MP
    $('#shareBtn').onclick = () => shareMPResults(msg);
    const againBtn = $('#againBtn');
    if(MP.role === 'host'){
      againBtn.style.display = '';
      againBtn.disabled = false;
      againBtn.innerHTML = `${G.ico('again')}Play again (back to lobby)`;
      againBtn.onclick = hostBackToLobby;
    } else {
      againBtn.style.display = '';
      againBtn.disabled = true;
      againBtn.innerHTML = `${G.ico('clock')}Waiting for host to rematch…`;
      againBtn.onclick = null;
    }
    const menuBtn = $('#menuBtn');
    menuBtn.innerHTML = `${G.ico('back')}Leave room`;
    menuBtn.onclick = () => leaveRoom();

    G.confetti(110);
  }

  async function shareMPResults(msg){
    const medals = ['🥇', '🥈', '🥉'];
    const lines = (msg.standings || []).map((p, i) =>
      `${medals[i] || (i + 1) + '.'} ${p.name}: ${p.score} pts ${histStr(p.hist)}`
    );
    const text = `📈 Guess the Correlation — Multiplayer (${G.DIFFS[msg.diff || 'medium'].name}, ${msg.totalRounds} rounds)\n${lines.join('\n')}\nThink you have sharper eyes?`;
    try{ if(navigator.share){ await navigator.share({ text }); return; } }catch(e){ if(e && e.name === 'AbortError') return; }
    try{ await navigator.clipboard.writeText(text); G.toast('Match results copied!'); return; }catch(e){}
    G.toast('Could not copy');
  }

  /* ---- Copy helpers in Lobby ---- */
  async function copyText(str, okMsg){
    try{ await navigator.clipboard.writeText(str); G.toast(okMsg); return; }catch(e){}
    const ta = document.createElement('textarea'); ta.value = str;
    document.body.appendChild(ta); ta.select();
    try{ document.execCommand('copy'); G.toast(okMsg); }catch(e){ G.toast('Could not copy'); }
    ta.remove();
  }

  /* ---- Wire DOM Events ---- */
  function init(){
    loadProfile();
    renderMenuMP();

    $('#tabSolo').onclick = () => setMenuTab('solo');
    $('#tabMP').onclick = () => setMenuTab('mp');

    const syncJoinCTA = () => {
      const hasCode = Net.cleanCode($('#roomCodeIn').value).length >= 4;
      $('#joinRoomBtn').classList.toggle('primary', hasCode);
      $('#createRoomBtn').classList.toggle('primary', !hasCode);
    };
    $('#mpName').oninput = e => { MP.profile.name = e.target.value; saveProfile(); };
    $('#roomCodeIn').oninput = e => { e.target.value = Net.cleanCode(e.target.value); syncJoinCTA(); };
    $('#roomCodeIn').onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); joinRoomFlow(); } };

    $('#createRoomBtn').onclick = hostRoom;
    $('#joinRoomBtn').onclick = () => joinRoomFlow();

    $('#lobbyBackBtn').onclick = () => leaveRoom();
    $('#copyCodeBtn').onclick = () => copyText(MP.code, `Copied code ${MP.code}!`);
    $('#copyLinkBtn').onclick = async () => {
      const url = inviteUrl(MP.code);
      if(navigator.share){
        try{ await navigator.share({ title: 'Guess the Correlation', text: `Join my room (${MP.code})!`, url }); return; }catch(e){ if(e && e.name === 'AbortError') return; }
      }
      copyText(url, 'Invite link copied!');
    };
    $('#mpLeaveBtn').onclick = () => {
      if(MP.phase === 'play' || MP.phase === 'reveal'){
        if(!confirm('Leave this multiplayer match?')) return;
      }
      leaveRoom();
    };

    // Keyboard Enter in reveal screen for host
    document.addEventListener('keydown', e => {
      if(!MP.active) return;
      if(e.key === 'Enter' && MP.phase === 'reveal' && MP.role === 'host' && !e.repeat && e.target.tagName !== 'INPUT' && e.target.tagName !== 'BUTTON'){
        e.preventDefault();
        hostNextStep();
      }
    });

    // Auto-open Multiplayer Join tab if ?room=XXXXX is in URL
    try{
      const roomParam = Net.cleanCode(new URLSearchParams(location.search).get('room'));
      if(roomParam && roomParam.length >= 4){
        setMenuTab('mp');
        $('#roomCodeIn').value = roomParam;
        syncJoinCTA();
        G.toast(`Ready to join room ${roomParam}!`);
        setTimeout(() => $('#joinRoomBtn').focus(), 120);
      }
    }catch(e){}
  }

  window.MP = MP;
  window.MPUI = { setMenuTab, leaveRoom, hostRoom, joinRoomFlow, init };
  init();
})();
