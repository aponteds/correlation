"use strict";
/* ================= Multiplayer & Team Controller =================
 * Coordinates WebRTC P2P rooms (via Net), Host game loop, Guest sync,
 * Multi & Team lobbies, countdown timers, visual fusion reveals, and podiums.
 */
(function(){
  const G = window.GTC;
  const MC = window.MPCore;
  const Net = window.Net;
  const $ = G.$;

  const MAX_PLAYERS = 32;
  const MAX_TEAMS = 12;
  const STORAGE_NAME = 'gtc_mp_name_v1';
  const STORAGE_COLOR = 'gtc_mp_color_v1';
  let teamSeq = 0;

  const MP = {
    active: false,
    role: null, // 'host' | 'guest'
    conn: null, // Net room handle
    code: '',
    myId: '',
    teamMode: false,
    teams: [], // [{ id, name, color, score, streak, bestStreak, fine, hist }]
    focusTeamId: null,
    phase: 'idle', // 'idle' | 'lobby' | 'play' | 'reveal' | 'podium'
    settings: MC.sanitizeSettings(MC.DEFAULT_SETTINGS),
    players: [], // [{ id, name, color, teamId, isHost, score, streak, bestStreak, fine, hist, connected, spectating }]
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
    lastReveal: null,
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

  function pickFreeColor(preferred, usedSet){
    const used = usedSet || new Set(MP.players.map(p => p.color));
    if(preferred && MC.PLAYER_COLORS.includes(preferred) && !used.has(preferred)) return preferred;
    const free = MC.PLAYER_COLORS.find(c => !used.has(c));
    return free || preferred || MC.PLAYER_COLORS[0];
  }

  function pickFreeTeamColor(preferred){
    const used = new Set(MP.teams.map(t => t.color));
    if(preferred && MC.TEAM_COLORS.includes(preferred) && !used.has(preferred)) return preferred;
    const free = MC.TEAM_COLORS.find(c => !used.has(c));
    return free || MC.TEAM_COLORS[MP.teams.length % MC.TEAM_COLORS.length];
  }

  function pickFreeTeamName(raw){
    const cleaned = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 18);
    if(cleaned) return cleaned;
    const used = new Set(MP.teams.map(t => t.name.toLowerCase()));
    const free = MC.DEFAULT_TEAM_NAMES.find(n => !used.has(n.toLowerCase()));
    return free || `Team ${MP.teams.length + 1}`;
  }

  function sanitizeName(raw){
    const t = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 18);
    return t || MC.DEFAULT_NAMES[Math.floor(Math.random() * MC.DEFAULT_NAMES.length)];
  }

  function myPlayer(){
    return MP.players.find(p => p.id === MP.myId) || null;
  }
  function myTeamId(){
    const me = myPlayer();
    return me ? me.teamId : null;
  }

  /* ---- Menu UI (Solo / Multi / Team Switcher & Setup) ---- */
  let menuTab = 'solo'; // 'solo' | 'mp' | 'team'

  function renderMenuMP(){
    const nameIn = $('#mpName');
    if(nameIn && document.activeElement !== nameIn) nameIn.value = MP.profile.name;
    const pal = $('#mpColors');
    if(pal){
      pal.innerHTML = MC.PLAYER_COLORS.slice(0, 8).map(c =>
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
    menuTab = tab === 'team' ? 'team' : tab === 'mp' ? 'mp' : 'solo';
    $('#tabSolo').classList.toggle('sel', menuTab === 'solo');
    $('#tabMP').classList.toggle('sel', menuTab === 'mp');
    const tabTeam = $('#tabTeam');
    if(tabTeam) tabTeam.classList.toggle('sel', menuTab === 'team');
    $('#soloPanel').style.display = menuTab === 'solo' ? '' : 'none';
    $('#mpPanel').style.display = menuTab === 'solo' ? 'none' : '';
    if(menuTab !== 'solo'){
      const isTeam = menuTab === 'team';
      const titleEl = $('#hostCardTitle');
      const descEl = $('#hostCardDesc');
      const lblEl = $('#createRoomLbl');
      if(titleEl) titleEl.textContent = isTeam ? 'Host a team room' : 'Host a room';
      if(descEl) descEl.textContent = isTeam
        ? 'Up to 32 players & 12 teams. Join or create teams right inside the lobby!'
        : 'Get a 5-letter code & invite link. Pick modes, rounds & timer.';
      if(lblEl) lblEl.textContent = isTeam ? 'Create team room' : 'Create room';
      const mpR = $('#mpRules'), tmR = $('#teamRules');
      if(mpR) mpR.style.display = isTeam ? 'none' : '';
      if(tmR) tmR.style.display = isTeam ? '' : 'none';
      renderMenuMP();
    }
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
    MP.teamMode = false;
    MP.teams = [];
    MP.focusTeamId = null;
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
    const wasTeam = MP.teamMode;
    resetRoomState();
    G.exitToMenu();
    setMenuTab(wasTeam ? 'team' : 'mp');
    if(wasActive && !silent) G.toast('Left the room');
  }

  function clearTimers(){
    if(MP.timerId){ clearInterval(MP.timerId); MP.timerId = null; }
    if(MP.hostDeadlineTimer){ clearTimeout(MP.hostDeadlineTimer); MP.hostDeadlineTimer = null; }
  }

  function makeTeamObj(rawName, preferredColor){
    const id = 't-' + (++teamSeq) + '-' + Math.random().toString(36).slice(2, 5);
    return {
      id,
      name: pickFreeTeamName(rawName),
      color: pickFreeTeamColor(preferredColor),
      score: 0, streak: 0, bestStreak: 0, fine: 0, hist: []
    };
  }

  async function hostRoom(forceTeamMode){
    const isTeam = typeof forceTeamMode === 'boolean' ? forceTeamMode : (menuTab === 'team');
    MP.profile.name = sanitizeName($('#mpName').value);
    saveProfile();
    setMenuBusy(true, isTeam ? 'Creating team room…' : 'Creating room…');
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
      MP.teamMode = isTeam;
      MP.teams = [];
      MP.phase = 'lobby';
      MP.settings = MC.sanitizeSettings(MP.settings);
      let hostTeamId = null;
      if(isTeam){
        const t1 = makeTeamObj('Team Alpha', MP.profile.color);
        MP.teams = [t1];
        hostTeamId = t1.id;
      }
      MP.players = [{
        id: MP.myId,
        name: MP.profile.name,
        color: MP.profile.color,
        teamId: hostTeamId,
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
          const wasTeam = MP.teamMode;
          resetRoomState();
          G.exitToMenu();
          setMenuTab(wasTeam ? 'team' : 'mp');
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

  /* ---- Host Message Handling, Teams & Sync ---- */
  function publicPlayers(){
    return MP.players.map(p => ({
      id: p.id, name: p.name, color: p.color, teamId: p.teamId || null, isHost: p.isHost,
      score: p.score, streak: p.streak, bestStreak: p.bestStreak, fine: p.fine,
      hist: p.hist, connected: p.connected, spectating: p.spectating
    }));
  }

  function publicTeams(){
    return MP.teams.map(t => ({
      id: t.id, name: t.name, color: t.color,
      score: t.score, streak: t.streak, bestStreak: t.bestStreak, fine: t.fine, hist: t.hist
    }));
  }

  function cleanupEmptyTeams(){
    if(!MP.teamMode || MP.teams.length <= 1) return;
    const occupied = new Set(MP.players.filter(p => p.connected && p.teamId).map(p => p.teamId));
    const kept = MP.teams.filter(t => occupied.has(t.id));
    if(kept.length >= 1) MP.teams = kept;
  }

  function hostBroadcastLobby(){
    const msg = {
      t: 'room_state',
      phase: MP.phase,
      code: MP.code,
      teamMode: MP.teamMode,
      teams: publicTeams(),
      settings: MP.settings,
      players: publicPlayers()
    };
    MP.conn.broadcast(msg);
    if(MP.phase === 'lobby') renderLobby();
  }

  function hostSetTeamMode(enabled){
    if(MP.role !== 'host' || MP.phase !== 'lobby') return;
    const next = !!enabled;
    if(MP.teamMode === next) return;
    MP.teamMode = next;
    if(next){
      if(!MP.teams.length){
        const host = MP.players.find(p => p.isHost) || MP.players[0];
        const t1 = makeTeamObj('Team Alpha', host ? host.color : null);
        MP.teams = [t1];
        if(host) host.teamId = t1.id;
      }
      // Leave other connected players free to pick or create a team
      MP.players.forEach(p => { if(!p.isHost && !MP.teams.some(t => t.id === p.teamId)) p.teamId = null; });
    } else {
      MP.teams = [];
      MP.players.forEach(p => { p.teamId = null; });
    }
    hostBroadcastLobby();
  }

  function hostAssignTeam(playerId, teamId){
    if(MP.role !== 'host' || !MP.teamMode) return;
    const pl = MP.players.find(p => p.id === playerId && p.connected);
    const tm = MP.teams.find(t => t.id === teamId);
    if(!pl || !tm) return;
    pl.teamId = tm.id;
    cleanupEmptyTeams();
    hostBroadcastLobby();
  }

  function hostCreateTeam(playerId, rawName){
    if(MP.role !== 'host' || !MP.teamMode) return;
    const pl = MP.players.find(p => p.id === playerId && p.connected);
    if(!pl) return;
    if(MP.teams.length >= MAX_TEAMS){
      if(playerId === MP.myId) G.toast(`Maximum ${MAX_TEAMS} teams reached`);
      else MP.conn.send(playerId, { t: 'notice', msg: `Maximum ${MAX_TEAMS} teams reached` });
      return;
    }
    const tm = makeTeamObj(rawName, pl.color);
    MP.teams.push(tm);
    pl.teamId = tm.id;
    cleanupEmptyTeams();
    hostBroadcastLobby();
  }

  function smallestTeamId(){
    if(!MP.teams.length){
      const t1 = makeTeamObj('Team Alpha');
      MP.teams.push(t1);
      return t1.id;
    }
    const counts = new Map(MP.teams.map(t => [t.id, 0]));
    MP.players.filter(p => p.connected && p.teamId && counts.has(p.teamId))
      .forEach(p => counts.set(p.teamId, counts.get(p.teamId) + 1));
    let best = MP.teams[0].id, bestCnt = Infinity;
    for(const t of MP.teams){
      const c = counts.get(t.id) || 0;
      if(c < bestCnt){ bestCnt = c; best = t.id; }
    }
    return best;
  }

  function hostHandleMsg(peerId, msg){
    if(msg.t === 'hello'){
      const activeCount = MP.players.filter(p => p.connected).length;
      if(activeCount >= MAX_PLAYERS){
        MP.conn.send(peerId, { t: 'rejected', reason: `Room is full (max ${MAX_PLAYERS} players).` });
        setTimeout(() => MP.conn.kick(peerId), 150);
        return;
      }
      const existing = MP.players.find(p => p.id === peerId);
      const name = sanitizeName(msg.name);
      const color = pickFreeColor(msg.color);
      const joiningMidMatch = MP.phase !== 'lobby';
      if(!existing){
        MP.players.push({
          id: peerId, name, color,
          // In Team lobby, guests start unassigned so they can pick a team or create one!
          // If joining mid-match, auto-place into smallest team for the next round.
          teamId: MP.teamMode && joiningMidMatch ? smallestTeamId() : null,
          isHost: false,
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
          teamMode: MP.teamMode,
          teams: publicTeams(),
          roundIdx: MP.roundIdx,
          totalRounds: MP.totalRounds,
          players: publicPlayers()
        });
      }
      return;
    }

    if(msg.t === 'join_team' && MP.phase === 'lobby' && MP.teamMode){
      hostAssignTeam(peerId, msg.teamId);
      return;
    }

    if(msg.t === 'create_team' && MP.phase === 'lobby' && MP.teamMode){
      hostCreateTeam(peerId, msg.name);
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
      cleanupEmptyTeams();
      G.toast(`${pl.name} left the lobby`);
      hostBroadcastLobby();
    } else {
      pl.connected = false;
      G.toast(`${pl.name} disconnected`);
      MP.conn.broadcast({
        t: 'room_state', phase: MP.phase, code: MP.code,
        teamMode: MP.teamMode, teams: publicTeams(),
        settings: MP.settings, players: publicPlayers()
      });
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
    if(msg.t === 'notice' && msg.msg){
      G.toast(msg.msg);
      return;
    }
    if(msg.t === 'rejected'){
      const r = msg.reason || 'Could not join room';
      const wasTeam = MP.teamMode;
      resetRoomState();
      G.exitToMenu();
      setMenuTab(wasTeam ? 'team' : 'mp');
      G.toast(r);
      return;
    }
    if(msg.t === 'room_state'){
      MP.settings = MC.sanitizeSettings(msg.settings);
      MP.teamMode = !!msg.teamMode;
      MP.teams = msg.teams || [];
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
      MP.teamMode = !!msg.teamMode;
      MP.teams = msg.teams || MP.teams;
      MP.players = msg.players || MP.players;
      MP.roundIdx = msg.roundIdx;
      MP.totalRounds = msg.totalRounds;
      G.showScreen('lobby');
      renderLobby(true);
      return;
    }
    if(msg.t === 'round_start'){
      MP.teamMode = !!msg.teamMode;
      MP.teams = msg.teams || MP.teams;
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
      MP.teamMode = !!msg.teamMode;
      MP.teams = msg.teams || MP.teams;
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
      MP.teamMode = !!msg.teamMode;
      MP.teams = msg.teams || MP.teams;
      MP.players = msg.players || MP.players;
      showPodiumClient(msg);
      return;
    }
  }

  /* ---- Client Team Actions ---- */
  function clientJoinTeam(teamId){
    if(!MP.active || MP.phase !== 'lobby' || !MP.teamMode) return;
    if(MP.role === 'host') hostAssignTeam(MP.myId, teamId);
    else MP.conn.send({ t: 'join_team', teamId });
  }

  function clientCreateTeam(rawName){
    if(!MP.active || MP.phase !== 'lobby' || !MP.teamMode) return;
    if(MP.role === 'host') hostCreateTeam(MP.myId, rawName);
    else MP.conn.send({ t: 'create_team', name: rawName });
  }

  /* ---- Lobby Rendering ---- */
  function renderLobby(spectatingWait){
    const isHost = MP.role === 'host';
    const isTeam = MP.teamMode;
    $('#lobbyCode').textContent = MP.code || '-----';
    $('#lobbyModeBadge').textContent = Net.isLocalTest() ? 'Local Test P2P' : 'WebRTC P2P';
    const titleEl = $('#lobbyTitle');
    if(titleEl) titleEl.textContent = isTeam ? 'Team Lobby' : 'Room Lobby';
    const tBadge = $('#lobbyTeamBadge');
    if(tBadge) tBadge.classList.toggle('on', isTeam);

    const list = $('#lobbyPlayers');
    const card = $('#lobbyPlayersCard');
    const listTitle = $('#lobbyListTitle');
    const listIco = $('#lobbyListIco');
    const createBar = $('#teamCreateBar');
    const connPlayers = MP.players.filter(p => p.connected);

    if(card) card.classList.toggle('team-lobby-card', isTeam);
    if(createBar) createBar.classList.toggle('on', isTeam && !spectatingWait);
    const mobTabLbl = $('#lobbyTabTeamsLbl');
    if(mobTabLbl) mobTabLbl.textContent = isTeam ? `Teams (${MP.teams.length})` : `Players (${connPlayers.length})`;

    if(isTeam){
      if(listTitle) listTitle.textContent = `Teams (${MP.teams.length})`;
      if(listIco) listIco.innerHTML = G.ico('team');
      $('#lobbyCount').textContent = `${connPlayers.length}/${MAX_PLAYERS}`;
      const myTid = myTeamId();
      const unassigned = connPlayers.filter(p => !p.teamId || !MP.teams.some(t => t.id === p.teamId));
      let html = '';
      if(!myTid && !spectatingWait){
        html += `<div class="team-unassigned"><b>Choose a team</b> below or create your own!</div>`;
      } else if(unassigned.length){
        html += `<div class="team-unassigned">Choosing team: ${unassigned.map(p => esc(p.name)).join(', ')}</div>`;
      }
      html += MP.teams.map(t => {
        const mems = connPlayers.filter(p => p.teamId === t.id);
        const mine = myTid === t.id;
        const actionBtn = spectatingWait ? ''
          : mine ? `<span class="mp-badge you">Your team ✓</span>`
          : `<button type="button" class="team-join-btn" data-join-team="${esc(t.id)}">Join</button>`;
        const memsHtml = mems.length
          ? mems.map(p => {
              const me = p.id === MP.myId;
              const crown = p.isHost ? ` ${G.ico('crown')}` : '';
              const kick = isHost && !me ? `<button type="button" class="mp-kick" data-kick="${esc(p.id)}" title="Remove player" aria-label="Remove ${esc(p.name)}">×</button>` : '';
              return `<span class="team-mem-chip${me ? ' me' : ''}">
                <i class="mp-dot" style="background:${esc(p.color)}"></i>
                <span>${esc(p.name)}${me ? ' (you)' : ''}</span>${crown}${kick}
              </span>`;
            }).join('')
          : `<span class="muted" style="font-size:12px">Empty — tap Join!</span>`;
        return `<div class="team-card${mine ? ' mine' : ''}" style="border-color:${mine ? esc(t.color) : 'var(--ink)'}">
          <div class="team-card-head">
            <span class="mp-dot lg" style="background:${esc(t.color)}"></span>
            <span class="team-card-name">${esc(t.name)}</span>
            <span class="team-card-cnt">${mems.length}</span>
            ${actionBtn}
          </div>
          <div class="team-members">${memsHtml}</div>
        </div>`;
      }).join('');
      list.innerHTML = html;
      list.querySelectorAll('[data-join-team]').forEach(b => {
        b.onclick = () => clientJoinTeam(b.dataset.joinTeam);
      });
    } else {
      if(listTitle) listTitle.textContent = 'Players';
      if(listIco) listIco.innerHTML = G.ico('users');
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
    }
    if(isHost){
      list.querySelectorAll('[data-kick]').forEach(b => b.onclick = () => hostKick(b.dataset.kick));
    }

    // Format toggle (Free-for-all vs Teams)
    const fmtEl = $('#lobbyFormat');
    if(fmtEl){
      fmtEl.innerHTML = `
        <button type="button" class="pill${!isTeam ? ' sel' : ''}" data-fmt="ffa" ${isHost ? '' : 'disabled'}>${G.ico('users')} Multi</button>
        <button type="button" class="pill${isTeam ? ' sel' : ''}" data-fmt="team" ${isHost ? '' : 'disabled'}>${G.ico('team')} Teams</button>`;
      if(isHost){
        fmtEl.querySelectorAll('button').forEach(b => {
          b.onclick = () => hostSetTeamMode(b.dataset.fmt === 'team');
        });
      }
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
      const startLbl = isTeam ? 'Start team match!' : 'Start match!';
      foot.innerHTML = `
        <button id="startMatchBtn" class="btn primary wide" ${enough ? '' : 'disabled'}>
          ${enough ? `${startLbl} ${G.ico('play')}` : 'Waiting for friends to join…'}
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
    if(MP.teamMode){
      // Ensure every connected player belongs to a valid team before match starts
      if(!MP.teams.length) MP.teams.push(makeTeamObj('Team Alpha'));
      MP.players.forEach(p => {
        if(!p.teamId || !MP.teams.some(t => t.id === p.teamId)){
          p.teamId = smallestTeamId();
        }
      });
      cleanupEmptyTeams();
      MP.teams.forEach(t => {
        t.score = 0; t.streak = 0; t.bestStreak = 0; t.fine = 0; t.hist = [];
      });
    }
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
    MP.players.forEach(p => {
      if(p.connected){
        p.spectating = false;
        if(MP.teamMode && (!p.teamId || !MP.teams.some(t => t.id === p.teamId))){
          p.teamId = smallestTeamId();
        }
      }
    });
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
      teamMode: MP.teamMode,
      teams: publicTeams(),
      payload,
      durationMs,
      players: publicPlayers()
    };
    MP.conn.broadcast(msg);
    startRoundClient();

    if(durationMs > 0){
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
    if(!MP.submissions[MP.myId]){
      const draft = G.getCurDraft();
      MP.submissions[MP.myId] = { sub: draft, elapsedMs: MP.durationMs };
    }
    MP.phase = 'reveal';
    const act = activePlayers();

    let revealMsg;
    if(MP.teamMode){
      const teamEntries = MC.tallyTeamRound(MP.teams, act, MP.currentPayload, MP.submissions, MP.durationMs);
      const tById = Object.fromEntries(teamEntries.map(t => [t.id, t]));
      MP.teams.forEach(t => {
        const te = tById[t.id];
        if(!te) return;
        t.score = te.totalScore;
        t.streak = te.streak;
        t.bestStreak = te.bestStreak;
        t.fine = te.fine;
        t.hist.push(te.histMark);
      });
      const mById = {};
      teamEntries.forEach(te => (te.members || []).forEach(m => { mById[m.id] = m; }));
      MP.players.forEach(p => {
        const me = mById[p.id];
        if(!me) return;
        p.score = me.totalScore;
        p.streak = me.streak;
        p.bestStreak = me.bestStreak;
        p.fine = me.fine;
        p.hist.push(me.histMark);
      });
      revealMsg = {
        t: 'round_reveal',
        roundIdx: MP.roundIdx,
        totalRounds: MP.totalRounds,
        teamMode: true,
        payload: MP.currentPayload,
        teamEntries,
        teams: publicTeams(),
        players: publicPlayers()
      };
    } else {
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
      revealMsg = {
        t: 'round_reveal',
        roundIdx: MP.roundIdx,
        totalRounds: MP.totalRounds,
        teamMode: false,
        payload: MP.currentPayload,
        entries,
        standings,
        players: publicPlayers()
      };
    }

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
      let msg;
      if(MP.teamMode){
        const activeTeams = MP.teams.filter(t => MP.players.some(p => p.teamId === t.id));
        const teamStandings = [...activeTeams]
          .sort((a, b) => (b.score - a.score) || (b.fine - a.fine) || (b.bestStreak - a.bestStreak))
          .map(t => ({
            id: t.id, name: t.name, color: t.color, score: t.score,
            fine: t.fine, bestStreak: t.bestStreak, hist: t.hist,
            memberNames: MP.players.filter(p => p.teamId === t.id).map(p => p.name)
          }));
        msg = {
          t: 'match_over',
          teamMode: true,
          totalRounds: MP.totalRounds,
          diff: MP.settings.diff,
          teams: publicTeams(),
          players: publicPlayers(),
          standings: teamStandings
        };
      } else {
        const standings = [...MP.players].sort((a, b) => (b.score - a.score) || (b.fine - a.fine) || (b.bestStreak - a.bestStreak));
        msg = {
          t: 'match_over',
          teamMode: false,
          totalRounds: MP.totalRounds,
          diff: MP.settings.diff,
          players: publicPlayers(),
          standings: standings.map(p => ({
            id: p.id, name: p.name, color: p.color, score: p.score,
            fine: p.fine, bestStreak: p.bestStreak, hist: p.hist
          }))
        };
      }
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
    MP.teams.forEach(t => { t.score = 0; t.streak = 0; t.bestStreak = 0; t.fine = 0; t.hist = []; });
    cleanupEmptyTeams();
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
    if(MP.teamMode){
      const myTid = myTeamId();
      const activeTeams = MP.teams.filter(t => MP.players.some(p => p.teamId === t.id));
      const sorted = [...activeTeams].sort((a, b) => b.score - a.score);
      const myT = sorted.find(t => t.id === myTid);
      const rank = sorted.findIndex(t => t.id === myTid) + 1;
      $('#mpScore').textContent = myT ? myT.score : 0;
      const rkEl = $('#mpRank');
      rkEl.innerHTML = myT
        ? `<i class="mp-dot" style="background:${esc(myT.color)};width:10px;height:10px;vertical-align:middle;margin-right:3px"></i>#${rank}`
        : '—';
    } else {
      const sorted = [...MP.players].sort((a, b) => b.score - a.score);
      const me = myPlayer();
      const rank = sorted.findIndex(p => p.id === MP.myId) + 1;
      $('#mpScore').textContent = me ? me.score : 0;
      $('#mpRank').textContent = rank > 0 ? `#${rank}` : '—';
    }
  }

  function updateMPStatusBar(){
    const bar = $('#mpStatusBar');
    if(!bar || !MP.active) return;
    const act = activePlayers();
    if(MP.teamMode){
      const myTid = myTeamId();
      const activeTeams = MP.teams.filter(t => act.some(p => p.teamId === t.id));
      bar.innerHTML = activeTeams.map(t => {
        const mems = act.filter(p => p.teamId === t.id);
        const doneCount = mems.filter(p => MP.submittedIds.has(p.id)).length;
        const allDone = mems.length > 0 && doneCount === mems.length;
        const mine = t.id === myTid;
        return `<span class="mp-pill${allDone ? ' done' : ''}${mine ? ' me' : ''}">
          <i class="mp-dot" style="background:${esc(t.color)}"></i>
          <span>${esc(t.name)}</span>
          <span class="${allDone ? 'mp-chk' : 'muted'}">${doneCount}/${mems.length}${allDone ? ' ✓' : ''}</span>
        </span>`;
      }).join('');
    } else {
      bar.innerHTML = act.map(p => {
        const done = MP.submittedIds.has(p.id);
        const me = p.id === MP.myId;
        return `<span class="mp-pill${done ? ' done' : ''}${me ? ' me' : ''}">
          <i class="mp-dot" style="background:${esc(p.color)}"></i>
          <span>${esc(p.name)}</span>
          ${done ? `<span class="mp-chk">✓</span>` : ''}
        </span>`;
      }).join('');
    }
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

  /* ---- Comparative & Team Fusion Reveal ---- */
  function buildExplainText(payload, myEntry, isTeam){
    const kind = payload.kind;
    if(kind === 'corr'){
      const st = MC.stats(payload.pts);
      const parts = [G.describeR(st.r), G.r2txt(st.r)];
      if(myEntry && myEntry.valid && typeof myEntry.g === 'number') parts.push(G.biasTip(st.r, myEntry.g));
      return parts.filter(Boolean).join(' ');
    }
    if(kind === 'line'){
      const st = MC.stats(payload.pts);
      return isTeam
        ? `Dashed lines are each teammate’s fit; the bold line is their fused team average! True slope is r·(sy/sx) = ${MC.fmt(st.r)} × ${MC.fmt(st.sy / st.sx)} = ${MC.fmt(st.b)}. Tap any team to inspect its fusion.`
        : `The least-squares line passes through (x̄, ȳ) with slope r·(sy/sx) = ${MC.fmt(st.r)} × ${MC.fmt(st.sy / st.sx)} = ${MC.fmt(st.b)}. Every player’s fitted line is drawn above in their color.`;
    }
    if(kind === 'mean'){
      return isTeam
        ? 'Each teammate’s dot pulls into the bold Team Average target! Averaging cancels out individual errors around the true green mean.'
        : (payload.skew
          ? 'An asymmetric distribution: the long tail pulls the mean (green) away from the densest cluster and median (gray). Compare everyone’s targets above!'
          : 'A symmetric distribution: the mean lies right at the center of the ellipse. Compare everyone’s targets above!');
    }
    if(kind === 'order'){
      const rs = payload.sets.map(pts => MC.stats(pts).r).sort((a, b) => a - b);
      return `Correct order from lowest to highest: ${rs.map(v => MC.fmt(v)).join(' < ')}. ${isTeam ? 'Each team’s consensus averages its members’ ranks.' : 'Remember negative correlations come before zero and positive ones.'}`;
    }
    if(kind === 'build'){
      return isTeam
        ? `Target was r = ${MC.fmt(payload.target)}. Tap a team to see everyone’s clouds & lines fuse, or tap any teammate to inspect their individual plot!`
        : `Target was r = ${MC.fmt(payload.target)}. Tap any player below to inspect the scatter plot they drew!`;
    }
    if(kind === 'slope'){
      const sA = MC.stats(payload.A), sB = MC.stats(payload.B);
      return payload.same
        ? `Same r (${MC.fmt(sA.r)}), very different slopes (${MC.fmt(sA.b)} vs ${MC.fmt(sB.b)}). Slope depends on y-scale; correlation measures tightness around the line.`
        : `Nearly equal slopes (${MC.fmt(sA.b)} vs ${MC.fmt(sB.b)}), but different correlations (${MC.fmt(sA.r)} vs ${MC.fmt(sB.r)}). Equal slopes do not imply equal r.`;
    }
    if(kind === 'outlier'){
      const sAll = MC.stats(payload.pts), sNo = MC.stats(payload.pts.filter((_, i) => i !== payload.idx));
      return `The rogue point (circled in red) pulled r from ${MC.fmt(sNo.r)} to ${MC.fmt(sAll.r)} and slope from ${MC.fmt(sNo.b)} to ${MC.fmt(sAll.b)}.`;
    }
    return '';
  }

  function layoutNumberLinePins(items, minGapPct){
    const sorted = [...items].sort((a, b) => a.left - b.left);
    const laneLast = [];
    const placed = sorted.map(item => {
      let lane = laneLast.findIndex(last => item.left - last >= minGapPct);
      if(lane < 0){ lane = laneLast.length; laneLast.push(item.left); }
      else laneLast[lane] = item.left;
      return { ...item, lane };
    });
    return { placed, lanesCount: Math.max(1, laneLast.length) };
  }

  function buildCorrNumberLine(actualR, entries){
    const pct = v => ((Math.max(-1, Math.min(1, v)) + 1) / 2) * 100;
    const valid = entries
      .filter(e => e.valid && typeof e.g === 'number')
      .map(e => ({ e, left: pct(e.g), label: initials(e.name), cls: '', color: e.color, title: `${e.name}: r = ${MC.fmt(e.g)}` }));
    const { placed, lanesCount } = layoutNumberLinePins(valid, 12);
    const trackTop = 26 + (lanesCount - 1) * 23;
    const markers = placed.map(({ left, lane, label, color, title }) => {
      const bottomPx = 14 + lane * 23;
      const stemH = bottomPx - 5;
      return `<span class="nl-pin" style="left:${left.toFixed(2)}%;--pc:${esc(color)};z-index:${4 + lane}" title="${esc(title)}">
        <i class="nl-stem" style="height:${stemH}px"></i>
        <i class="nl-dot"></i>
        <em style="bottom:${bottomPx}px">${esc(label)}</em>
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

  function buildTeamCorrNumberLine(actualR, teamEntries, focusTeamId){
    const pct = v => ((Math.max(-1, Math.min(1, v)) + 1) / 2) * 100;
    const focus = focusTeamId === 'all' ? null : (teamEntries.find(t => t.id === focusTeamId) || teamEntries[0]);
    const items = [];
    let fuseBarHtml = '';
    let headLabel = 'All teams’ averages on the r scale';
    let subNote = '';

    if(focus){
      headLabel = `${esc(focus.name)} fusion on the r scale`;
      const mems = (focus.members || []).filter(m => m.valid && typeof m.g === 'number');
      if(mems.length >= 2){
        const xs = mems.map(m => pct(m.g));
        const lo = Math.min(...xs), hi = Math.max(...xs);
        fuseBarHtml = `<div class="nl-fuse-bar" style="left:${lo.toFixed(2)}%;width:${Math.max(1, hi - lo).toFixed(2)}%;background:${esc(focus.color)}"></div>`;
      }
      mems.forEach(m => {
        items.push({
          left: pct(m.g), label: initials(m.name), cls: 'mem', color: m.color,
          title: `${m.name}: r = ${MC.fmt(m.g)}`
        });
      });
      if(focus.valid && typeof focus.g === 'number'){
        items.push({
          left: pct(focus.g), label: `★ ${MC.fmt(focus.g)}`, cls: 'team-avg', color: focus.color,
          title: `${focus.name} average: r = ${MC.fmt(focus.g)}`
        });
      }
      // Also show other teams' averages subtly on the same scale
      teamEntries.forEach(t => {
        if(t.id !== focus.id && t.valid && typeof t.g === 'number'){
          items.push({
            left: pct(t.g), label: t.name.slice(0, 6), cls: '', color: t.color,
            title: `${t.name} avg: r = ${MC.fmt(t.g)}`
          });
        }
      });
      subNote = `<div class="nl-subnote"><span>Small dots = teammates</span><span>★ = fused team average</span></div>`;
    } else {
      teamEntries.forEach(t => {
        if(t.valid && typeof t.g === 'number'){
          items.push({
            left: pct(t.g), label: t.name.slice(0, 8), cls: 'team-avg', color: t.color,
            title: `${t.name} avg: r = ${MC.fmt(t.g)}`
          });
        }
      });
    }

    const { placed, lanesCount } = layoutNumberLinePins(items, 13);
    const trackTop = 26 + (lanesCount - 1) * 22;
    const markers = placed.map(({ left, lane, label, cls, color, title }) => {
      const bottomPx = 14 + lane * 22;
      const stemH = bottomPx - 5;
      return `<span class="nl-pin ${cls}" style="left:${left.toFixed(2)}%;--pc:${esc(color)};z-index:${4 + lane}" title="${esc(title)}">
        <i class="nl-stem" style="height:${stemH}px"></i>
        <i class="nl-dot"></i>
        <em style="bottom:${bottomPx}px">${esc(label)}</em>
      </span>`;
    }).join('');
    const trueLeft = pct(actualR);
    return `<div class="nl-wrap" id="teamCorrNL">
      <div class="nl-head"><span>${headLabel}</span><b style="color:var(--green)">Actual r = ${MC.fmt(actualR)}</b></div>
      <div class="nl-track" style="margin-top:${trackTop}px">
        <div class="nl-zero"></div>
        ${fuseBarHtml}
        ${markers}
        <div class="nl-true" style="left:${trueLeft.toFixed(2)}%" title="Actual r = ${MC.fmt(actualR)}"></div>
      </div>
      <div class="nl-ticks"><span>−1</span><span>−0.5</span><span>0</span><span>0.5</span><span>+1</span></div>
      ${subNote}
    </div>`;
  }

  function showRevealClient(msg){
    clearTimers();
    MP.phase = 'reveal';
    $('#mpLocked').classList.remove('on');
    const tEl = $('#mpTimer');
    if(tEl){ tEl.className = 'mp-timer done'; tEl.innerHTML = `${G.ico('eye')} Reveal`; }
    updateMPTopbar();

    const payload = msg.payload;
    const kind = payload.kind;
    const isLast = msg.roundIdx + 1 >= msg.totalRounds;
    const isHost = MP.role === 'host';
    const actionHtml = isHost
      ? `<div id="mpReadyInfo" class="mp-ready-info"></div>
         <button class="btn primary" id="mpNextBtn" style="width:100%">${isLast ? G.ico('trophy') + 'See final podium' : 'Next round ' + G.ico('play')}</button>`
      : `<button class="btn primary" id="mpReadyBtn" style="width:100%">${G.ico('check')}Ready for ${isLast ? 'podium' : 'next round'}</button>
         <div id="mpReadyInfo" class="mp-ready-info"></div>`;

    const fb = $('#feedback');

    if(msg.teamMode){
      const teamEntries = msg.teamEntries || [];
      const myTid = myTeamId();
      const myTeam = teamEntries.find(t => t.id === myTid) || teamEntries[0] || null;
      const myMember = myTeam ? (myTeam.members || []).find(m => m.id === MP.myId) : null;
      MP.focusTeamId = myTeam ? myTeam.id : 'all';

      G.revealMPRound(payload, [], myTeam, {
        teamMode: true,
        teamEntries,
        myTeamId: myTid,
        focusTeamId: MP.focusTeamId
      });

      const grade = myTeam ? myTeam.grade : 'miss';
      const head = !myTeam ? 'Round complete'
        : !myTeam.valid ? 'Time’s up!'
        : grade === 'fine' ? 'Spot on!'
        : grade === 'close' ? 'So close!' : 'Nope!';
      const hico = grade === 'fine' ? 'check' : grade === 'close' ? 'almost' : 'cross';

      let gainHtml = '';
      if(myTeam){
        const parts = [`<span>${G.ico('coin', 'color:#e8a33d')}+${myTeam.gained} team pts</span>`];
        if(myTeam.bestBonus > 0) parts.push(`<span style="color:var(--orange)">${G.ico('crown')}+${myTeam.bestBonus} sharpest</span>`);
        if(myTeam.streakBonus > 0) parts.push(`<span style="color:var(--coral)">${G.ico('fire')}+${myTeam.streakBonus} streak</span>`);
        if(myTeam.crowdBoost) parts.push(`<span class="crowd-pill">✨ Crowd boost!</span>`);
        gainHtml = parts.join('');
      }

      const showFocusBar = teamEntries.length >= 2 && ['corr', 'line', 'mean', 'build', 'outlier'].includes(kind);
      const focusBarHtml = showFocusBar ? `<div class="team-focus-bar" id="teamFocusBar">
        ${teamEntries.map(t => `<button type="button" class="team-focus-chip${t.id === MP.focusTeamId ? ' sel' : ''}" data-focus="${esc(t.id)}">
          <i class="mp-dot" style="background:${esc(t.color)};width:9px;height:9px"></i>${esc(t.name.slice(0, 12))}
        </button>`).join('')}
        ${kind !== 'build' ? `<button type="button" class="team-focus-chip${MP.focusTeamId === 'all' ? ' sel' : ''}" data-focus="all">All teams</button>` : ''}
      </div>` : '';

      const actualR = kind === 'corr' ? MC.stats(payload.pts).r : 0;
      const corrBar = kind === 'corr' ? `<div id="teamCorrWrap">${buildTeamCorrNumberLine(actualR, teamEntries, MP.focusTeamId)}</div>` : '';

      const canPreviewBuild = kind === 'build';
      const boardHtml = `<div class="mp-board" id="teamBoard">
        <div class="mp-board-h"><span>Round ${msg.roundIdx + 1} teams</span><span>Round / Total</span></div>
        ${teamEntries.map((t, i) => {
          const isMine = t.id === myTid;
          const isFocused = t.id === MP.focusTeamId;
          const crown = t.bestBonus > 0 ? `<span class="mp-crown" title="Sharpest team">${G.ico('crown')}</span>` : '';
          const boost = t.crowdBoost ? `<span class="crowd-pill" title="Team average beat average individual error">✨ avg</span>` : '';
          const memRows = (t.members || []).map(m => {
            const isMe = m.id === MP.myId;
            const prevCls = canPreviewBuild && m.valid && m.pts ? ' previewable' : '';
            const prevAttr = canPreviewBuild && m.valid && m.pts ? ` data-preview-mem="${esc(t.id)}:${esc(m.id)}"` : '';
            return `<div class="team-mem-row${isMe ? ' me' : ''}${prevCls}"${prevAttr}>
              <i class="mp-dot" style="background:${esc(m.color)}"></i>
              <span>${esc(m.name)}${isMe ? ' (you)' : ''}</span>
              <span class="tm-sum g-${m.grade}">${esc(m.summary)}</span>
            </div>`;
          }).join('');
          return `<div class="team-block${isMine ? ' my-team' : ''}${isFocused ? ' focused' : ''}" data-team-block="${esc(t.id)}">
            <div class="mp-row" data-team-row="${esc(t.id)}">
              <span class="mp-rk">${i + 1}</span>
              <span class="mp-dot lg" style="background:${esc(t.color)}"></span>
              <div class="mp-rinfo">
                <div class="mp-rname">${esc(t.name)}${isMine ? ' <small>(your team)</small>' : ''} ${crown}${boost}</div>
                <div class="mp-rsum">${esc(t.summary)} · ${t.validCount}/${t.memberCount} answered</div>
              </div>
              <div class="mp-rpts">
                <b class="g-${t.grade}">+${t.gained}</b>
                <small>${t.totalScore} pts</small>
              </div>
            </div>
            <div class="team-mems-list">${memRows}</div>
          </div>`;
        }).join('')}
      </div>`;

      const explain = buildExplainText(payload, myTeam || myMember, true);
      fb.innerHTML = `
        <div class="fb-top">
          <div class="fb-head ${grade}">${G.ico(hico)}${head}</div>
          <div class="fb-gain">${gainHtml}</div>
        </div>
        <div class="fb-scroll">
          ${focusBarHtml}
          ${corrBar}
          ${boardHtml}
          <p class="fb-text">${G.ico('bulb')}<span>${explain}</span></p>
        </div>
        <div class="fb-foot">${actionHtml}</div>`;
      fb.classList.add('show');

      const applyFocus = targetId => {
        MP.focusTeamId = targetId;
        fb.querySelectorAll('[data-focus]').forEach(b => b.classList.toggle('sel', b.dataset.focus === targetId));
        fb.querySelectorAll('[data-team-block]').forEach(bl => bl.classList.toggle('focused', bl.dataset.teamBlock === targetId));
        fb.querySelectorAll('[data-preview-mem]').forEach(r => r.classList.remove('active'));
        if(kind === 'corr'){
          const wrap = $('#teamCorrWrap');
          if(wrap) wrap.innerHTML = buildTeamCorrNumberLine(actualR, teamEntries, targetId);
        }
        G.focusTeamReveal(targetId);
      };

      fb.querySelectorAll('[data-focus]').forEach(b => { b.onclick = () => applyFocus(b.dataset.focus); });
      fb.querySelectorAll('[data-team-row]').forEach(row => {
        row.onclick = () => applyFocus(row.dataset.teamRow);
      });
      if(canPreviewBuild){
        fb.querySelectorAll('[data-preview-mem]').forEach(row => {
          row.onclick = e => {
            e.stopPropagation();
            const [tid, mid] = row.dataset.previewMem.split(':');
            const team = teamEntries.find(x => x.id === tid);
            const mem = team && (team.members || []).find(x => x.id === mid);
            if(!mem || !mem.pts) return;
            fb.querySelectorAll('[data-preview-mem]').forEach(r => r.classList.remove('active'));
            row.classList.add('active');
            G.previewBuildPlot(mem);
          };
        });
      }

      if(myTeam && (myTeam.grade === 'fine' || myTeam.bestBonus > 0)) G.confetti(70);
      else if(myTeam && myTeam.grade === 'miss') G.shake($('#stage'));
    } else {
      // Standard Free-for-All Multiplayer reveal
      const entries = msg.entries || [];
      const myEntry = entries.find(e => e.id === MP.myId);
      G.revealMPRound(payload, entries, myEntry, null);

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

      const explain = buildExplainText(payload, myEntry, false);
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

      if(myEntry && (myEntry.grade === 'fine' || myEntry.bestBonus > 0)) G.confetti(70);
      else if(myEntry && myEntry.grade === 'miss') G.shake($('#stage'));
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
  }

  function updateRevealReadyUI(){
    const el = $('#mpReadyInfo');
    if(!el || MP.phase !== 'reveal') return;
    const guests = MP.players.filter(p => p.connected && !p.isHost && !p.spectating);
    if(!guests.length){ el.textContent = ''; return; }
    const count = guests.filter(p => MP.readyIds.has(p.id)).length;
    el.textContent = `${count}/${guests.length} ${guests.length === 1 ? 'guest' : 'guests'} ready`;
  }

  /* ---- Final Podium (Multi & Team) ---- */
  function histStr(hist){
    return (hist || []).map(h => h === 'fine' ? '🟩' : h === 'close' ? '🟨' : h === 'timeout' ? '⏱️' : '🟥').join('');
  }

  function showPodiumClient(msg){
    clearTimers();
    MP.phase = 'podium';
    G.setMPChrome(false);
    G.showScreen('over');

    const isTeam = !!msg.teamMode;
    const standings = msg.standings || [];
    const winner = standings[0];
    const myKey = isTeam ? myTeamId() : MP.myId;
    const me = standings.find(p => p.id === myKey);
    const myRank = standings.findIndex(p => p.id === myKey) + 1;

    const title = winner
      ? (winner.id === myKey
        ? (isTeam ? 'Your team won!' : 'You won the match!')
        : `${esc(winner.name)} wins!`)
      : 'Match complete!';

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
      ? `<div class="podium">${slot(p2, 2, 62)}${slot(p1, 1, 88)}${slot(p3, 3, 46)}</div>`
      : (p1 ? `<div class="over-score">${G.ico('trophy')}${p1.score}</div>` : '');

    const listHtml = `<div class="ms mp-final-list">${standings.map((p, i) => {
      const memsNote = isTeam && Array.isArray(p.memberNames) && p.memberNames.length
        ? `<small class="mp-team-pod-mems">(${esc(p.memberNames.join(', '))})</small>` : '';
      return `
      <div class="${p.id === myKey ? 'me-fin' : ''}">
        <span class="mp-fin-left">
          <b class="mp-rk">${i + 1}.</b>
          <span class="mp-dot" style="background:${esc(p.color)}"></span>
          <span>${esc(p.name)}${p.id === myKey ? ` <small class="muted">(${isTeam ? 'your team' : 'you'})</small>` : ''}${memsNote}</span>
        </span>
        <span class="mp-fin-hist">${histStr(p.hist)}</span>
        <b>${p.score} pts</b>
      </div>`;
    }).join('')}</div>`;

    $('#overBody').innerHTML = `
      <div class="over-title">${title}</div>
      <p class="muted" style="margin-top:4px">${isTeam ? 'Team Match · ' : ''}${msg.totalRounds} rounds · ${G.DIFFS[msg.diff || 'medium'].name}${me ? ` · ${isTeam ? 'Your team' : 'You'} finished #${myRank}` : ''}</p>
      ${podiumHtml}
      ${listHtml}`;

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
    const isTeam = !!msg.teamMode;
    const medals = ['🥇', '🥈', '🥉'];
    const lines = (msg.standings || []).map((p, i) =>
      `${medals[i] || (i + 1) + '.'} ${p.name}: ${p.score} pts ${histStr(p.hist)}`
    );
    const text = `📈 Guess the Correlation — ${isTeam ? 'Team Mode' : 'Multiplayer'} (${G.DIFFS[msg.diff || 'medium'].name}, ${msg.totalRounds} rounds)\n${lines.join('\n')}\nThink your team has sharper eyes?`;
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
    const tabTeam = $('#tabTeam');
    if(tabTeam) tabTeam.onclick = () => setMenuTab('team');

    const syncJoinCTA = () => {
      const hasCode = Net.cleanCode($('#roomCodeIn').value).length >= 4;
      $('#joinRoomBtn').classList.toggle('primary', hasCode);
      $('#createRoomBtn').classList.toggle('primary', !hasCode);
    };
    $('#mpName').oninput = e => { MP.profile.name = e.target.value; saveProfile(); };
    $('#roomCodeIn').oninput = e => { e.target.value = Net.cleanCode(e.target.value); syncJoinCTA(); };
    $('#roomCodeIn').onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); joinRoomFlow(); } };

    $('#createRoomBtn').onclick = () => hostRoom(menuTab === 'team');
    $('#joinRoomBtn').onclick = () => joinRoomFlow();

    const createTeamAction = () => {
      const inp = $('#newTeamName');
      const val = inp ? inp.value : '';
      clientCreateTeam(val);
      if(inp) inp.value = '';
    };
    const ctBtn = $('#createTeamBtn');
    if(ctBtn) ctBtn.onclick = createTeamAction;
    const ctIn = $('#newTeamName');
    if(ctIn) ctIn.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); createTeamAction(); } };

    $('#lobbyBackBtn').onclick = () => leaveRoom();
    const setLobbyMobTab = tab => {
      const el = $('#lobby');
      if(!el) return;
      const isSet = tab === 'settings';
      el.classList.toggle('mob-tab-teams', !isSet);
      el.classList.toggle('mob-tab-settings', isSet);
      const tT = $('#lobbyTabTeams'), tS = $('#lobbyTabSettings');
      if(tT) tT.classList.toggle('sel', !isSet);
      if(tS) tS.classList.toggle('sel', isSet);
    };
    const ltT = $('#lobbyTabTeams'), ltS = $('#lobbyTabSettings');
    if(ltT) ltT.onclick = () => setLobbyMobTab('teams');
    if(ltS) ltS.onclick = () => setLobbyMobTab('settings');
    $('#copyCodeBtn').onclick = () => copyText(MP.code, `Copied code ${MP.code}!`);
    $('#copyLinkBtn').onclick = async () => {
      const url = inviteUrl(MP.code);
      if(navigator.share){
        try{ await navigator.share({ title: 'Guess the Correlation', text: `Join my ${MP.teamMode ? 'team ' : ''}room (${MP.code})!`, url }); return; }catch(e){ if(e && e.name === 'AbortError') return; }
      }
      copyText(url, 'Invite link copied!');
    };
    $('#mpLeaveBtn').onclick = () => {
      if(MP.phase === 'play' || MP.phase === 'reveal'){
        if(!confirm('Leave this match?')) return;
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

    // Auto-open Join panel if ?room=XXXXX is in URL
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
  window.MPUI = { setMenuTab, leaveRoom, hostRoom, joinRoomFlow, clientJoinTeam, clientCreateTeam, init };
  init();
})();
