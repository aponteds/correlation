"use strict";
/* ================= Mobile-First Zero-Backend Room Transport =================
 * Primary: Zero-dependency MQTT 3.1.1 over WSS Cloud Relay (HiveMQ + EMQX failover).
 *   - Works reliably on mobile 4G/5G (CGNAT / Symmetric NAT) with zero TURN needed.
 *   - Mobile hosts handle up to 32 players over a single WebSocket (no 32-peer WebRTC storm).
 *   - Auto-reconnects on mobile app-switching (e.g. sharing invite link), screen lock,
 *     and Wi-Fi <-> cellular handoffs, with foreground zombie-socket detection & Wake Lock.
 * Fallback: PeerJS WebRTC P2P (port 443 signaling) if MQTT WSS ports are firewalled.
 * Offline testing: ?localtest=1 via BroadcastChannel.
 */
(function(global){
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const PEER_PREFIX = 'gtc-mp-';
  const TOPIC_PREFIX = 'gtc-r2/';

  const MQTT_BROKERS = [
    { id: 'hivemq', url: 'wss://broker.hivemq.com:8884/mqtt' },
    { id: 'emqx',   url: 'wss://broker.emqx.io:8084/mqtt' }
  ];

  const PEERJS_URLS = [
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js',
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js'
  ];

  const ICE_CONFIG = {
    iceCandidatePoolSize: 4,
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' }
    ]
  };

  const HAS_WIN = typeof window !== 'undefined';
  const HAS_DOC = typeof document !== 'undefined';
  const ENC = new TextEncoder();
  const DEC = new TextDecoder();
  const defer = typeof queueMicrotask === 'function' ? queueMicrotask : (fn => setTimeout(fn, 0));

  function genCode(len = 5){
    let s = '';
    for(let i = 0; i < len; i++){
      s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    return s;
  }

  function cleanCode(raw){
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  function randId(prefix, len = 8){
    return prefix + Math.random().toString(36).slice(2, 2 + len);
  }

  function getQueryParam(key){
    try{
      return typeof location !== 'undefined' ? new URLSearchParams(location.search).get(key) : null;
    }catch(e){ return null; }
  }

  function isLocalTest(){
    return getQueryParam('localtest') === '1' && typeof BroadcastChannel !== 'undefined';
  }

  function forcePeerJS(){
    const t = getQueryParam('transport') || getQueryParam('t');
    return t === 'peerjs' || t === 'p2p';
  }

  function getTransportLabel(conn){
    if(conn && conn.transport === 'local') return 'Local Test';
    if(conn && conn.transport === 'mqtt') return 'Cloud Relay';
    if(conn && conn.transport === 'peerjs') return 'WebRTC P2P';
    return isLocalTest() ? 'Local Test' : 'Cloud Relay';
  }

  /* ---- Screen Wake Lock (keeps mobile hosts awake while room is active) ---- */
  function createWakeLock(){
    let sentinel = null;
    let active = false;
    let requesting = false;

    async function acquire(){
      if(!active || requesting) return;
      if(sentinel && !sentinel.released) return;
      if(typeof navigator === 'undefined' || !navigator.wakeLock || !navigator.wakeLock.request) return;
      requesting = true;
      try{
        const s = await navigator.wakeLock.request('screen');
        requesting = false;
        if(!active){
          try{ s.release(); }catch(e){}
          return;
        }
        sentinel = s;
      }catch(e){
        requesting = false;
      }
    }

    const onVis = () => { if(HAS_DOC && !document.hidden) acquire(); };
    if(HAS_DOC) document.addEventListener('visibilitychange', onVis);

    return {
      start(){ active = true; acquire(); },
      stop(){
        active = false;
        if(HAS_DOC) document.removeEventListener('visibilitychange', onVis);
        try{ if(sentinel){ sentinel.release(); sentinel = null; } }catch(e){}
      }
    };
  }

  /* ---- Minimal Zero-Dependency MQTT 3.1.1 Client over WebSocket ---- */
  function mqttEncodeLen(len){
    const out = [];
    do {
      let b = len % 128;
      len = Math.floor(len / 128);
      if(len > 0) b |= 128;
      out.push(b);
    } while(len > 0);
    return out;
  }

  function mqttEncStr(s){
    const b = ENC.encode(s);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 255;
    out[1] = b.length & 255;
    out.set(b, 2);
    return out;
  }

  function mqttJoinBytes(parts){
    let total = 0;
    for(const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for(const p of parts){ out.set(p, off); off += p.length; }
    return out;
  }

  function mqttPktConnect(clientId, keepaliveSec){
    const proto = mqttEncStr('MQTT');
    const cid = mqttEncStr(clientId);
    const vh = new Uint8Array([
      ...proto,
      4, // protocol level 4 (MQTT 3.1.1)
      2, // clean session
      (keepaliveSec >> 8) & 255,
      keepaliveSec & 255
    ]);
    const body = mqttJoinBytes([vh, cid]);
    return mqttJoinBytes([new Uint8Array([0x10, ...mqttEncodeLen(body.length)]), body]);
  }

  function mqttPktSubscribe(pktId, topics){
    const parts = [new Uint8Array([(pktId >> 8) & 255, pktId & 255])];
    for(const t of topics){
      parts.push(mqttEncStr(t));
      parts.push(new Uint8Array([0])); // QoS 0
    }
    const body = mqttJoinBytes(parts);
    return mqttJoinBytes([new Uint8Array([0x82, ...mqttEncodeLen(body.length)]), body]);
  }

  function mqttPktPublish(topic, text){
    const t = mqttEncStr(topic);
    const pl = ENC.encode(text);
    const remLen = t.length + pl.length;
    const hdr = new Uint8Array([0x30, ...mqttEncodeLen(remLen)]);
    return mqttJoinBytes([hdr, t, pl]);
  }

  const MQTT_PINGREQ = new Uint8Array([0xC0, 0x00]);
  const MQTT_DISCONNECT = new Uint8Array([0xE0, 0x00]);

  function mqttParseBuffer(buf){
    const pkts = [];
    let off = 0;
    while(off < buf.length){
      if(off + 2 > buf.length) break;
      const hdr = buf[off];
      const type = hdr >> 4;
      let mult = 1, val = 0, i = off + 1, done = false;
      while(i < buf.length){
        const b = buf[i++];
        val += (b & 127) * mult;
        if((b & 128) === 0){ done = true; break; }
        mult *= 128;
        if(mult > 2097152) return { pkts, rest: new Uint8Array(0) };
      }
      if(!done || i + val > buf.length) break;
      pkts.push({ hdr, type, payload: buf.subarray(i, i + val) });
      off = i + val;
    }
    return { pkts, rest: buf.slice(off) };
  }

  function createMqttClient(brokerUrl, topics, opts = {}){
    const keepaliveSec = 25;
    let ws = null;
    let closed = false;
    let connected = false;
    let everConnected = false;
    let initialFailed = false;
    let pktId = 1;
    let expectedSubId = 0;
    let acc = new Uint8Array(0);
    let pingTimer = null;
    let pongDeadline = null;
    let connectGuard = null;
    let reconnectTimer = null;
    let retryDelay = 700;

    function clearSocketTimers(){
      clearInterval(pingTimer); pingTimer = null;
      clearTimeout(pongDeadline); pongDeadline = null;
      clearTimeout(connectGuard); connectGuard = null;
    }

    function detachSocket(sock){
      if(!sock) return;
      sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
      try{ sock.close(); }catch(e){}
    }

    function reportInitialFail(err){
      if(initialFailed || everConnected || closed) return;
      initialFailed = true;
      if(opts.onInitialFail) opts.onInitialFail(err);
    }

    function forceReconnect(){
      if(closed) return;
      clearSocketTimers();
      connected = false;
      const old = ws;
      ws = null;
      detachSocket(old);
      scheduleReconnect(300);
    }

    function scheduleReconnect(delay){
      if(closed || reconnectTimer) return;
      if(!everConnected && opts.noInitialRetry) return;
      const d = typeof delay === 'number' ? delay : retryDelay;
      retryDelay = Math.min(4500, Math.round(retryDelay * 1.5));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if(!closed) openSocket();
      }, d);
    }

    function sendPing(expectPongMs){
      if(!ws || ws.readyState !== 1 || !connected) return;
      try{
        ws.send(MQTT_PINGREQ);
        clearTimeout(pongDeadline);
        pongDeadline = setTimeout(() => {
          // Zombie WebSocket (very common on mobile Safari after app-switching)
          if(!closed) forceReconnect();
        }, expectPongMs || 6000);
      }catch(e){
        forceReconnect();
      }
    }

    function failHandshake(sock, err){
      if(ws !== sock) return;
      clearSocketTimers();
      connected = false;
      ws = null;
      detachSocket(sock);
      if(!everConnected) reportInitialFail(err);
      else scheduleReconnect();
    }

    function openSocket(){
      if(closed) return;
      clearSocketTimers();
      connected = false;
      expectedSubId = 0;
      acc = new Uint8Array(0);
      if(ws){
        const prev = ws;
        ws = null;
        detachSocket(prev);
      }

      let sock;
      try{
        sock = new WebSocket(brokerUrl, ['mqtt']);
        sock.binaryType = 'arraybuffer';
      }catch(e){
        if(!everConnected) reportInitialFail(e);
        else scheduleReconnect();
        return;
      }
      ws = sock;

      // Guard stays active through TCP + CONNACK + SUBSCRIBE + SUBACK
      connectGuard = setTimeout(() => {
        if(!connected && ws === sock){
          failHandshake(sock, new Error('Broker timeout'));
        }
      }, everConnected ? 7000 : (opts.connectTimeoutMs || 6000));

      sock.onopen = () => {
        if(closed || ws !== sock){ detachSocket(sock); return; }
        const cid = randId('gtc_', 12);
        try{ sock.send(mqttPktConnect(cid, keepaliveSec)); }
        catch(e){ failHandshake(sock, e); }
      };

      sock.onmessage = ev => {
        if(closed || ws !== sock) return;
        const data = ev.data;
        let chunk;
        if(data instanceof ArrayBuffer) chunk = new Uint8Array(data);
        else if(ArrayBuffer.isView(data)) chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        else return;

        const merged = acc.length ? mqttJoinBytes([acc, chunk]) : chunk;
        const { pkts, rest } = mqttParseBuffer(merged);
        acc = rest;

        for(const p of pkts){
          if(ws !== sock || closed) return;
          if(p.type === 2){ // CONNACK
            if(p.payload.length < 2 || p.payload[1] !== 0){
              failHandshake(sock, new Error('Broker rejected connection'));
              return;
            }
            expectedSubId = (pktId = (pktId % 65535) + 1);
            try{ sock.send(mqttPktSubscribe(expectedSubId, topics)); }
            catch(e){ failHandshake(sock, e); return; }
          } else if(p.type === 9){ // SUBACK
            const ackId = p.payload.length >= 2 ? ((p.payload[0] << 8) | p.payload[1]) : 0;
            const codes = p.payload.subarray(2);
            const subOk = ackId === expectedSubId && codes.length === topics.length && !codes.some(c => c === 0x80);
            if(!subOk){
              failHandshake(sock, new Error('Subscription rejected'));
              return;
            }
            clearTimeout(connectGuard); connectGuard = null;
            const wasEver = everConnected;
            connected = true;
            everConnected = true;
            retryDelay = 700;
            clearInterval(pingTimer);
            pingTimer = setInterval(() => sendPing(6000), 18000);
            if(!wasEver){
              if(opts.onReady) opts.onReady();
            } else {
              if(opts.onReconnect) opts.onReconnect();
            }
          } else if(p.type === 13){ // PINGRESP
            clearTimeout(pongDeadline); pongDeadline = null;
          } else if(p.type === 3){ // PUBLISH
            clearTimeout(pongDeadline); pongDeadline = null;
            const pl = p.payload;
            if(pl.length < 2) continue;
            const tlen = (pl[0] << 8) | pl[1];
            const qos = (p.hdr >> 1) & 3;
            const bodyOff = 2 + tlen + (qos > 0 ? 2 : 0);
            if(bodyOff > pl.length) continue;
            const topic = DEC.decode(pl.subarray(2, 2 + tlen));
            const text = DEC.decode(pl.subarray(bodyOff));
            if(opts.onMessage) opts.onMessage(topic, text);
          }
        }
      };

      sock.onerror = () => {
        if(ws !== sock) return;
        if(!everConnected){
          failHandshake(sock, new Error('WebSocket error'));
        }
      };

      sock.onclose = () => {
        if(ws !== sock) return;
        clearSocketTimers();
        const wasConnected = connected;
        connected = false;
        ws = null;
        if(closed) return;
        if(!everConnected){
          reportInitialFail(new Error('Broker closed'));
        } else {
          if(wasConnected && opts.onDrop) opts.onDrop();
          scheduleReconnect();
        }
      };
    }

    // Mobile foreground / network-recovery hooks
    const onVisible = () => {
      if(closed || (HAS_DOC && document.hidden)) return;
      if(!ws){
        clearTimeout(reconnectTimer); reconnectTimer = null;
        retryDelay = 700;
        openSocket();
      } else if(ws.readyState === 1 && connected){
        // Verify socket isn't a dead iOS Safari ghost connection
        sendPing(3000);
      } else if(ws.readyState > 1){
        clearTimeout(reconnectTimer); reconnectTimer = null;
        retryDelay = 700;
        openSocket();
      }
      // If ws.readyState === 0 (CONNECTING) or awaiting CONNACK/SUBACK, let connectGuard manage it
    };
    const onOnline = () => {
      if(closed) return;
      if(!ws || ws.readyState > 1){
        clearTimeout(reconnectTimer); reconnectTimer = null;
        retryDelay = 700;
        openSocket();
      }
    };

    if(HAS_DOC) document.addEventListener('visibilitychange', onVisible);
    if(HAS_WIN){
      window.addEventListener('online', onOnline);
      window.addEventListener('pageshow', onVisible);
    }

    // Defer startup so callers always hold the returned handle before onInitialFail can fire
    defer(() => { if(!closed) openSocket(); });

    return {
      isConnected(){ return connected && ws && ws.readyState === 1; },
      publish(topic, obj){
        if(closed || !connected || !ws || ws.readyState !== 1) return false;
        try{
          ws.send(mqttPktPublish(topic, JSON.stringify(obj)));
          return true;
        }catch(e){
          return false;
        }
      },
      close(){
        if(closed) return;
        closed = true;
        clearSocketTimers();
        clearTimeout(reconnectTimer); reconnectTimer = null;
        if(HAS_DOC) document.removeEventListener('visibilitychange', onVisible);
        if(HAS_WIN){
          window.removeEventListener('online', onOnline);
          window.removeEventListener('pageshow', onVisible);
        }
        const cur = ws;
        ws = null;
        connected = false;
        try{
          if(cur && cur.readyState === 1) cur.send(MQTT_DISCONNECT);
        }catch(e){}
        detachSocket(cur);
      }
    };
  }

  /* ---- MQTT-over-WSS Host & Guest Rooms ---- */
  function createMqttHost(code, cb){
    return new Promise((resolve, reject) => {
      let bIdx = 0;

      function tryNextBroker(){
        if(bIdx >= MQTT_BROKERS.length){
          const err = new Error('Could not reach relay servers.');
          err.code = 'MQTT_UNREACHABLE';
          reject(err);
          return;
        }
        const broker = MQTT_BROKERS[bIdx++];
        const peerId = 'host-' + code;
        const sid = randId('s', 8);
        const topicHost = TOPIC_PREFIX + code + '/h';
        const topicAll = TOPIC_PREFIX + code + '/a';
        const topicGuest = pid => TOPIC_PREFIX + code + '/g/' + pid;
        const peers = new Map(); // peerId -> { lastSeen }
        let settled = false;
        let closed = false;
        let hbTimer = null;
        let wakeLock = null;
        let onPageUnload = null;
        let onVisResume = null;

        function cleanupListeners(){
          clearInterval(hbTimer); hbTimer = null;
          if(wakeLock){ wakeLock.stop(); wakeLock = null; }
          if(HAS_WIN && onPageUnload){ window.removeEventListener('beforeunload', onPageUnload); onPageUnload = null; }
          if(HAS_DOC && onVisResume){ document.removeEventListener('visibilitychange', onVisResume); onVisResume = null; }
        }

        const client = createMqttClient(broker.url, [topicHost], {
          connectTimeoutMs: 6000,
          noInitialRetry: true,
          onInitialFail(){
            if(settled) return;
            client.close();
            tryNextBroker();
          },
          onReady(){
            if(settled) return;
            settled = true;
            wakeLock = createWakeLock();
            wakeLock.start();

            // Refresh peer liveness timestamps immediately upon foreground resume
            // so suspended mobile timers cannot falsely prune healthy guests
            onVisResume = () => {
              if(!closed && HAS_DOC && !document.hidden){
                const now = Date.now();
                for(const info of peers.values()) info.lastSeen = now;
              }
            };
            if(HAS_DOC) document.addEventListener('visibilitychange', onVisResume);

            hbTimer = setInterval(() => {
              if(closed) return;
              const now = Date.now();
              client.publish(topicAll, { from: peerId, sid, sys: 'ping', ts: now });
              // Prune peers silent for > 65s (generous for mobile backgrounding)
              if(!HAS_DOC || !document.hidden){
                for(const [pid, info] of peers.entries()){
                  if(now - info.lastSeen > 65000){
                    peers.delete(pid);
                    if(cb.onPeerLeave) cb.onPeerLeave(pid);
                  }
                }
              }
            }, 12000);

            onPageUnload = () => {
              if(!closed){
                try{ client.publish(topicAll, { from: peerId, sid, sys: 'close', reason: 'Host closed the room' }); }catch(e){}
              }
            };
            if(HAS_WIN) window.addEventListener('beforeunload', onPageUnload);

            resolve({
              role: 'host',
              transport: 'mqtt',
              broker: broker.id,
              code,
              peerId,
              send(to, payload){
                if(closed || !peers.has(to)) return false;
                return client.publish(topicGuest(to), { from: peerId, sid, sys: 'data', payload });
              },
              broadcast(payload, exceptPeerId){
                if(closed) return false;
                const env = { from: peerId, sid, sys: 'data', payload };
                if(exceptPeerId) env.except = exceptPeerId;
                return client.publish(topicAll, env);
              },
              kick(to){
                if(closed) return;
                peers.delete(to);
                client.publish(topicGuest(to), { from: peerId, sid, sys: 'close', reason: 'Removed from room by host.' });
              },
              close(){
                if(closed) return;
                closed = true;
                cleanupListeners();
                try{ client.publish(topicAll, { from: peerId, sid, sys: 'close', reason: 'Host closed the room' }); }catch(e){}
                peers.clear();
                setTimeout(() => client.close(), 60);
              }
            });
          },
          onReconnect(){
            // Refresh lastSeen timestamps after host returns from background
            const now = Date.now();
            for(const info of peers.values()) info.lastSeen = now;
            client.publish(topicAll, { from: peerId, sid, sys: 'ping', ts: now });
            if(cb.onReconnect) cb.onReconnect();
          },
          onMessage(_topic, text){
            if(closed) return;
            let env;
            try{ env = JSON.parse(text); }catch(e){ return; }
            if(!env || typeof env !== 'object' || !env.from || env.from === peerId) return;
            // Ignore traffic explicitly addressed to a different host session
            if(env.sid && env.sid !== sid) return;
            const pid = String(env.from);
            const now = Date.now();

            if(env.sys === 'connect'){
              const isNew = !peers.has(pid);
              peers.set(pid, { lastSeen: now });
              client.publish(topicGuest(pid), { from: peerId, sid, sys: 'open' });
              if(isNew && cb.onPeerJoin) cb.onPeerJoin(pid);
              return;
            }
            if(env.sys === 'ping'){
              if(peers.has(pid)) peers.get(pid).lastSeen = now;
              client.publish(topicGuest(pid), { from: peerId, sid, sys: 'pong', ts: env.ts });
              return;
            }
            if(env.sys === 'pong'){
              if(peers.has(pid)) peers.get(pid).lastSeen = now;
              return;
            }
            if(env.sys === 'disconnect'){
              if(peers.delete(pid) && cb.onPeerLeave) cb.onPeerLeave(pid);
              return;
            }
            if(env.sys === 'data'){
              if(!peers.has(pid)){
                peers.set(pid, { lastSeen: now });
                if(cb.onPeerJoin) cb.onPeerJoin(pid);
              } else {
                peers.get(pid).lastSeen = now;
              }
              if(cb.onMessage) cb.onMessage(pid, env.payload);
            }
          }
        });
      }

      tryNextBroker();
    });
  }

  function joinMqttRoom(code, cb){
    return new Promise((resolve, reject) => {
      const peerId = randId('g-', 9);
      const topicHost = TOPIC_PREFIX + code + '/h';
      const topicAll = TOPIC_PREFIX + code + '/a';
      const topicMe = TOPIC_PREFIX + code + '/g/' + peerId;

      let settled = false;
      let failedBrokers = 0;
      const attempts = [];

      const overallTimeout = setTimeout(() => {
        if(settled) return;
        settled = true;
        attempts.forEach(a => a.cleanup());
        const err = new Error('Room ' + code + ' not found or host is unreachable.');
        err.code = 'MQTT_NOT_FOUND';
        reject(err);
      }, 11500);

      MQTT_BROKERS.forEach(broker => {
        let retryTimer = null;
        let hbTimer = null;
        let hostSid = null;
        let lastHostSeen = Date.now();
        let closed = false;
        let isWinner = false;
        let wakeLock = null;
        let onPageUnload = null;
        let onVisResume = null;

        const attempt = {
          cleanup(){
            if(closed) return;
            closed = true;
            clearInterval(retryTimer); retryTimer = null;
            clearInterval(hbTimer); hbTimer = null;
            if(wakeLock){ wakeLock.stop(); wakeLock = null; }
            if(HAS_WIN && onPageUnload){ window.removeEventListener('beforeunload', onPageUnload); onPageUnload = null; }
            if(HAS_DOC && onVisResume){ document.removeEventListener('visibilitychange', onVisResume); onVisResume = null; }
            client.close();
          }
        };

        const client = createMqttClient(broker.url, [topicAll, topicMe], {
          connectTimeoutMs: 6000,
          noInitialRetry: true,
          onInitialFail(){
            if(settled) return;
            failedBrokers++;
            attempt.cleanup();
            if(failedBrokers >= MQTT_BROKERS.length){
              settled = true;
              clearTimeout(overallTimeout);
              const err = new Error('Could not reach relay servers.');
              err.code = 'MQTT_UNREACHABLE';
              reject(err);
            }
          },
          onReady(){
            if(settled && !isWinner){ attempt.cleanup(); return; }
            const sendConnect = () => {
              if(!closed && !isWinner) client.publish(topicHost, { from: peerId, sys: 'connect' });
            };
            sendConnect();
            retryTimer = setInterval(sendConnect, 1200);
          },
          onReconnect(){
            if(!isWinner || closed) return;
            lastHostSeen = Date.now();
            client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'connect' });
            if(cb.onReconnect) cb.onReconnect();
          },
          onMessage(_topic, text){
            if(closed) return;
            let env;
            try{ env = JSON.parse(text); }catch(e){ return; }
            if(!env || typeof env !== 'object') return;
            if(env.except && env.except === peerId) return;

            if(env.sys === 'open' && !isWinner){
              if(settled){ attempt.cleanup(); return; }
              settled = true;
              isWinner = true;
              hostSid = typeof env.sid === 'string' && env.sid ? env.sid : null;
              lastHostSeen = Date.now();
              clearTimeout(overallTimeout);
              clearInterval(retryTimer); retryTimer = null;
              // Close losing broker attempts
              attempts.forEach(a => { if(a !== attempt) a.cleanup(); });
              wakeLock = createWakeLock();
              wakeLock.start();

              // Reset host liveness timer upon foreground resume so suspended mobile tabs
              // get a full recovery window before any timeout check runs
              onVisResume = () => {
                if(!closed && HAS_DOC && !document.hidden) lastHostSeen = Date.now();
              };
              if(HAS_DOC) document.addEventListener('visibilitychange', onVisResume);

              hbTimer = setInterval(() => {
                if(closed) return;
                const now = Date.now();
                client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'ping', ts: now });
                if(HAS_DOC && document.hidden){
                  lastHostSeen = now;
                  return;
                }
                if(now - lastHostSeen > 55000){
                  attempt.cleanup();
                  if(cb.onDisconnect) cb.onDisconnect('Lost connection to host');
                }
              }, 12000);

              onPageUnload = () => {
                if(!closed){
                  try{ client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'disconnect' }); }catch(e){}
                }
              };
              if(HAS_WIN) window.addEventListener('beforeunload', onPageUnload);

              resolve({
                role: 'guest',
                transport: 'mqtt',
                broker: broker.id,
                code,
                peerId,
                send(payload){
                  if(closed) return false;
                  return client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'data', payload });
                },
                close(){
                  if(closed) return;
                  try{ client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'disconnect' }); }catch(e){}
                  closed = true;
                  clearInterval(hbTimer); hbTimer = null;
                  if(wakeLock){ wakeLock.stop(); wakeLock = null; }
                  if(HAS_WIN && onPageUnload){ window.removeEventListener('beforeunload', onPageUnload); onPageUnload = null; }
                  if(HAS_DOC && onVisResume){ document.removeEventListener('visibilitychange', onVisResume); onVisResume = null; }
                  setTimeout(() => client.close(), 60);
                }
              });
              return;
            }

            if(!isWinner) return;
            // Strict host session validation (reject missing or mismatched sid)
            if(hostSid && env.sid !== hostSid) return;
            lastHostSeen = Date.now();

            if(env.sys === 'ping'){
              client.publish(topicHost, { from: peerId, sid: hostSid, sys: 'pong', ts: env.ts });
              return;
            }
            if(env.sys === 'pong' || env.sys === 'open') return;
            if(env.sys === 'close'){
              const reason = env.reason || 'Host closed the room';
              attempt.cleanup();
              if(cb.onDisconnect) cb.onDisconnect(reason);
              return;
            }
            if(env.sys === 'data'){
              if(cb.onMessage) cb.onMessage(env.payload);
            }
          }
        });

        attempts.push(attempt);
      });
    });
  }

  /* ---- Local BroadcastChannel transport for offline multi-tab testing ---- */
  function createLocalHost(code, cb){
    const ch = new BroadcastChannel(PEER_PREFIX + code);
    const peerId = 'host-' + code;
    const peers = new Set();
    ch.onmessage = e => {
      const env = e.data;
      if(!env || env.to !== peerId) return;
      if(env.sys === 'connect'){
        peers.add(env.from);
        ch.postMessage({ from: peerId, to: env.from, sys: 'open' });
        if(cb.onPeerJoin) cb.onPeerJoin(env.from);
      } else if(env.sys === 'disconnect'){
        if(peers.delete(env.from) && cb.onPeerLeave) cb.onPeerLeave(env.from);
      } else if(env.sys === 'data'){
        if(cb.onMessage) cb.onMessage(env.from, env.payload);
      }
    };
    return Promise.resolve({
      role: 'host',
      transport: 'local',
      code,
      peerId,
      send(to, payload){
        if(!peers.has(to)) return false;
        ch.postMessage({ from: peerId, to, sys: 'data', payload });
        return true;
      },
      broadcast(payload, except){
        for(const p of peers){
          if(p !== except) ch.postMessage({ from: peerId, to: p, sys: 'data', payload });
        }
        return true;
      },
      kick(to){
        if(peers.delete(to)) ch.postMessage({ from: peerId, to, sys: 'close' });
      },
      close(){
        for(const p of peers) ch.postMessage({ from: peerId, to: p, sys: 'close' });
        peers.clear();
        ch.close();
      }
    });
  }

  function joinLocalRoom(code, cb){
    return new Promise((resolve, reject) => {
      const ch = new BroadcastChannel(PEER_PREFIX + code);
      const hostId = 'host-' + code;
      const peerId = randId('guest-', 7);
      let opened = false;
      const timer = setTimeout(() => {
        if(!opened){ ch.close(); reject(new Error('Room not found.')); }
      }, 4000);
      ch.onmessage = e => {
        const env = e.data;
        if(!env || env.to !== peerId) return;
        if(env.sys === 'open' && !opened){
          opened = true;
          clearTimeout(timer);
          resolve({
            role: 'guest',
            transport: 'local',
            code,
            peerId,
            send(payload){ ch.postMessage({ from: peerId, to: hostId, sys: 'data', payload }); return true; },
            close(){
              ch.postMessage({ from: peerId, to: hostId, sys: 'disconnect' });
              ch.close();
            }
          });
        } else if(env.sys === 'close'){
          ch.close();
          if(cb.onDisconnect) cb.onDisconnect('Host closed the room');
        } else if(env.sys === 'data'){
          if(cb.onMessage) cb.onMessage(env.payload);
        }
      };
      ch.postMessage({ from: peerId, to: hostId, sys: 'connect' });
    });
  }

  /* ---- Fallback WebRTC P2P transport via PeerJS (port 443 signaling) ---- */
  let peerLoadPromise = null;
  function loadPeerJS(){
    if(global.Peer) return Promise.resolve(global.Peer);
    if(peerLoadPromise) return peerLoadPromise;
    peerLoadPromise = new Promise((resolve, reject) => {
      if(!HAS_DOC){ reject(new Error('PeerJS unavailable')); return; }
      let idx = 0;
      function tryNext(){
        if(idx >= PEERJS_URLS.length){
          peerLoadPromise = null;
          reject(new Error('Could not load multiplayer library. Check your internet connection.'));
          return;
        }
        const url = PEERJS_URLS[idx++];
        const s = document.createElement('script');
        s.src = url;
        s.async = true;
        const timer = setTimeout(() => {
          s.onload = s.onerror = null;
          s.remove();
          tryNext();
        }, 9000);
        s.onload = () => {
          clearTimeout(timer);
          if(global.Peer) resolve(global.Peer);
          else tryNext();
        };
        s.onerror = () => {
          clearTimeout(timer);
          s.remove();
          tryNext();
        };
        document.head.appendChild(s);
      }
      tryNext();
    });
    return peerLoadPromise;
  }

  async function createPeerJSRoom(code, cb, forcedCode){
    const PeerCtor = await loadPeerJS();
    let attempts = 0;

    async function attempt(roomCode){
      return new Promise((resolve, reject) => {
        const peer = new PeerCtor(PEER_PREFIX + roomCode, { config: ICE_CONFIG, debug: 0 });
        const conns = new Map();
        let wakeLock = null;
        let ready = false;
        let closed = false;
        let hbTimer = null;

        const openTimeout = setTimeout(() => {
          if(!ready){
            cleanupSignaling();
            try{ peer.destroy(); }catch(e){}
            reject(new Error('Could not reach signaling server. Please try again.'));
          }
        }, 12000);

        const tryReconnect = () => {
          if(!closed && !peer.destroyed && peer.disconnected){
            try{ peer.reconnect(); }catch(e){}
          }
        };
        const onVis = () => { if(HAS_DOC && !document.hidden) tryReconnect(); };
        if(HAS_DOC) document.addEventListener('visibilitychange', onVis);
        if(HAS_WIN) window.addEventListener('online', tryReconnect);

        function cleanupSignaling(){
          if(HAS_DOC) document.removeEventListener('visibilitychange', onVis);
          if(HAS_WIN) window.removeEventListener('online', tryReconnect);
        }

        peer.on('open', id => {
          // Guard against duplicate 'open' events after signaling reconnects
          if(ready){
            if(cb.onReconnect) cb.onReconnect();
            return;
          }
          ready = true;
          clearTimeout(openTimeout);
          wakeLock = createWakeLock();
          wakeLock.start();
          clearInterval(hbTimer);
          hbTimer = setInterval(() => {
            for(const conn of conns.values()){
              if(conn.open){
                try{ conn.send({ t: 'ping', ts: Date.now() }); }catch(e){}
              }
            }
          }, 12000);

          resolve({
            role: 'host',
            transport: 'peerjs',
            code: roomCode,
            peerId: id,
            send(peerId, msg){
              const c = conns.get(peerId);
              if(c && c.open){
                try{ c.send(msg); return true; }catch(e){}
              }
              return false;
            },
            broadcast(msg, exceptPeerId){
              let any = false;
              for(const [pid, c] of conns.entries()){
                if(pid !== exceptPeerId && c.open){
                  try{ c.send(msg); any = true; }catch(e){}
                }
              }
              return any;
            },
            kick(peerId){
              const c = conns.get(peerId);
              if(c){
                conns.delete(peerId);
                try{ c.close(); }catch(e){}
              }
            },
            close(){
              closed = true;
              clearInterval(hbTimer); hbTimer = null;
              if(wakeLock){ wakeLock.stop(); wakeLock = null; }
              cleanupSignaling();
              for(const c of conns.values()){
                try{ c.close(); }catch(e){}
              }
              conns.clear();
              try{ peer.destroy(); }catch(e){}
            }
          });
        });

        peer.on('connection', conn => {
          if(closed){ try{ conn.close(); }catch(e){} return; }
          const pid = conn.peer;
          let joined = false;
          const register = () => {
            conns.set(pid, conn);
            if(!joined){
              joined = true;
              if(cb.onPeerJoin) cb.onPeerJoin(pid);
            }
          };
          if(conn.open) register();
          conn.on('open', register);
          conn.on('data', msg => {
            if(!conns.has(pid)) register();
            if(!msg || typeof msg !== 'object') return;
            if(msg.t === 'ping'){ try{ conn.send({ t: 'pong', ts: msg.ts }); }catch(e){} return; }
            if(msg.t === 'pong') return;
            if(cb.onMessage) cb.onMessage(pid, msg);
          });
          const drop = () => {
            if(conns.delete(pid) && !closed && cb.onPeerLeave){
              cb.onPeerLeave(pid);
            }
          };
          conn.on('close', drop);
          conn.on('error', drop);
        });

        peer.on('error', err => {
          clearTimeout(openTimeout);
          if(!ready){
            cleanupSignaling();
            try{ peer.destroy(); }catch(e){}
            reject(err);
          } else if(cb.onError){
            cb.onError(err);
          }
        });

        peer.on('disconnected', tryReconnect);
      });
    }

    let curCode = code;
    while(attempts < 3){
      attempts++;
      try{
        return await attempt(curCode);
      }catch(err){
        if(err && err.type === 'unavailable-id' && !forcedCode && attempts < 3){
          curCode = genCode(5);
          continue;
        }
        throw new Error(err && err.message ? err.message : 'Failed to create room.');
      }
    }
  }

  async function joinPeerJSRoom(code, cb, timeoutMs = 12000){
    const PeerCtor = await loadPeerJS();
    return new Promise((resolve, reject) => {
      const peer = new PeerCtor({ config: ICE_CONFIG, debug: 0 });
      let wakeLock = null;
      let conn = null;
      let ready = false;
      let closed = false;
      let hbTimer = null;

      const fail = msg => {
        clearTimeout(timeout);
        clearInterval(hbTimer); hbTimer = null;
        if(wakeLock){ wakeLock.stop(); wakeLock = null; }
        if(!ready){
          closed = true;
          try{ peer.destroy(); }catch(e){}
          reject(new Error(msg));
        }
      };

      const timeout = setTimeout(() => {
        fail('Room ' + code + ' not found or host is unreachable.');
      }, timeoutMs);

      peer.on('open', myId => {
        if(ready || closed) return;
        conn = peer.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
        conn.on('open', () => {
          ready = true;
          clearTimeout(timeout);
          wakeLock = createWakeLock();
          wakeLock.start();
          hbTimer = setInterval(() => {
            if(conn && conn.open){
              try{ conn.send({ t: 'ping', ts: Date.now() }); }catch(e){}
            }
          }, 12000);

          resolve({
            role: 'guest',
            transport: 'peerjs',
            code,
            peerId: myId,
            send(msg){
              if(conn && conn.open){
                try{ conn.send(msg); return true; }catch(e){}
              }
              return false;
            },
            close(){
              closed = true;
              clearInterval(hbTimer); hbTimer = null;
              if(wakeLock){ wakeLock.stop(); wakeLock = null; }
              try{ if(conn) conn.close(); }catch(e){}
              try{ peer.destroy(); }catch(e){}
            }
          });
        });

        conn.on('data', msg => {
          if(!msg || typeof msg !== 'object') return;
          if(msg.t === 'ping'){ try{ conn.send({ t: 'pong', ts: msg.ts }); }catch(e){} return; }
          if(msg.t === 'pong') return;
          if(cb.onMessage) cb.onMessage(msg);
        });

        const drop = reason => {
          clearInterval(hbTimer); hbTimer = null;
          if(wakeLock){ wakeLock.stop(); wakeLock = null; }
          if(!ready){
            fail('Could not connect to room ' + code + '.');
          } else if(!closed){
            closed = true;
            try{ peer.destroy(); }catch(e){}
            if(cb.onDisconnect) cb.onDisconnect(reason || 'Disconnected from host');
          }
        };
        conn.on('close', () => drop('Host closed the room'));
        conn.on('error', () => drop('Connection lost'));
      });

      peer.on('error', err => {
        if(!ready){
          if(err && err.type === 'peer-unavailable') fail('Room ' + code + ' not found.');
          else fail((err && err.message) || 'Connection error.');
        } else if(cb.onError){
          cb.onError(err);
        }
      });
    });
  }

  /* ---- Public Entrypoints ---- */
  async function createRoom(cb = {}, forcedCode = null){
    const code = forcedCode ? cleanCode(forcedCode) : genCode(5);
    if(isLocalTest()) return createLocalHost(code, cb);
    if(forcePeerJS()) return createPeerJSRoom(code, cb, forcedCode);

    try{
      return await createMqttHost(code, cb);
    }catch(err){
      if(err && err.code === 'MQTT_UNREACHABLE'){
        return createPeerJSRoom(code, cb, forcedCode);
      }
      throw err;
    }
  }

  async function joinRoom(rawCode, cb = {}){
    const code = cleanCode(rawCode);
    if(code.length < 4) throw new Error('Enter a valid room code.');
    if(isLocalTest()) return joinLocalRoom(code, cb);
    if(forcePeerJS()) return joinPeerJSRoom(code, cb);

    try{
      return await joinMqttRoom(code, cb);
    }catch(err){
      if(err && (err.code === 'MQTT_UNREACHABLE' || err.code === 'MQTT_NOT_FOUND') && HAS_DOC){
        try{
          return await joinPeerJSRoom(code, cb, err.code === 'MQTT_NOT_FOUND' ? 6500 : 12000);
        }catch(peerErr){
          throw new Error(err.code === 'MQTT_NOT_FOUND' ? err.message : (peerErr.message || err.message));
        }
      }
      throw err;
    }
  }

  const Net = { genCode, cleanCode, createRoom, joinRoom, isLocalTest, getTransportLabel };
  if(typeof module !== 'undefined' && module.exports) module.exports = Net;
  else global.Net = Net;
})(typeof window !== 'undefined' ? window : globalThis);
