"use strict";
/* ================= Zero-Backend WebRTC P2P Room Transport =================
 * Uses PeerJS (star topology: Host is authoritative, Guests connect to Host).
 * Compatible with static hosting (Netlify). Also supports ?localtest=1 via
 * BroadcastChannel for deterministic offline multi-tab testing.
 */
(function(global){
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const PEER_PREFIX = 'gtc-mp-';
  const PEERJS_URLS = [
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js',
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js'
  ];
  const ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' }
    ]
  };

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

  let peerLoadPromise = null;
  function loadPeerJS(){
    if(global.Peer) return Promise.resolve(global.Peer);
    if(peerLoadPromise) return peerLoadPromise;
    peerLoadPromise = new Promise((resolve, reject) => {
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

  function isLocalTest(){
    try{
      return typeof location !== 'undefined' && new URLSearchParams(location.search).get('localtest') === '1' && typeof BroadcastChannel !== 'undefined';
    }catch(e){return false;}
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
      code,
      peerId,
      send(to, payload){
        if(!peers.has(to)) return;
        ch.postMessage({ from: peerId, to, sys: 'data', payload });
      },
      broadcast(payload, except){
        for(const p of peers){
          if(p !== except) ch.postMessage({ from: peerId, to: p, sys: 'data', payload });
        }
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
      const peerId = 'guest-' + Math.random().toString(36).slice(2, 9);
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
            code,
            peerId,
            send(payload){ ch.postMessage({ from: peerId, to: hostId, sys: 'data', payload }); },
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

  /* ---- Real WebRTC P2P transport via PeerJS ---- */
  async function createRoom(cb = {}, forcedCode = null){
    const code = forcedCode ? cleanCode(forcedCode) : genCode(5);
    if(isLocalTest()) return createLocalHost(code, cb);

    const PeerCtor = await loadPeerJS();
    let attempts = 0;

    async function attempt(roomCode){
      return new Promise((resolve, reject) => {
        const peer = new PeerCtor(PEER_PREFIX + roomCode, { config: ICE_CONFIG, debug: 0 });
        const conns = new Map();
        let ready = false;
        let closed = false;
        let hbTimer = null;

        const openTimeout = setTimeout(() => {
          if(!ready){
            try{ peer.destroy(); }catch(e){}
            reject(new Error('Could not reach signaling server. Please try again.'));
          }
        }, 12000);

        peer.on('open', id => {
          ready = true;
          clearTimeout(openTimeout);
          hbTimer = setInterval(() => {
            for(const conn of conns.values()){
              if(conn.open){
                try{ conn.send({ t: 'ping', ts: Date.now() }); }catch(e){}
              }
            }
          }, 12000);

          const handle = {
            role: 'host',
            code: roomCode,
            peerId: id,
            send(peerId, msg){
              const c = conns.get(peerId);
              if(c && c.open){
                try{ c.send(msg); }catch(e){}
              }
            },
            broadcast(msg, exceptPeerId){
              for(const [pid, c] of conns.entries()){
                if(pid !== exceptPeerId && c.open){
                  try{ c.send(msg); }catch(e){}
                }
              }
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
              clearInterval(hbTimer);
              for(const c of conns.values()){
                try{ c.close(); }catch(e){}
              }
              conns.clear();
              try{ peer.destroy(); }catch(e){}
            }
          };
          resolve(handle);
        });

        peer.on('connection', conn => {
          if(closed){ try{ conn.close(); }catch(e){} return; }
          const pid = conn.peer;
          conn.on('open', () => {
            conns.set(pid, conn);
            if(cb.onPeerJoin) cb.onPeerJoin(pid);
          });
          conn.on('data', msg => {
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
            try{ peer.destroy(); }catch(e){}
            reject(err);
          } else if(cb.onError){
            cb.onError(err);
          }
        });

        peer.on('disconnected', () => {
          if(!closed && !peer.destroyed){
            try{ peer.reconnect(); }catch(e){}
          }
        });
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

  async function joinRoom(rawCode, cb = {}){
    const code = cleanCode(rawCode);
    if(code.length < 4) throw new Error('Enter a valid room code.');
    if(isLocalTest()) return joinLocalRoom(code, cb);

    const PeerCtor = await loadPeerJS();
    return new Promise((resolve, reject) => {
      const peer = new PeerCtor({ config: ICE_CONFIG, debug: 0 });
      let conn = null;
      let ready = false;
      let closed = false;
      let hbTimer = null;

      const fail = msg => {
        clearTimeout(timeout);
        clearInterval(hbTimer);
        if(!ready){
          closed = true;
          try{ peer.destroy(); }catch(e){}
          reject(new Error(msg));
        }
      };

      const timeout = setTimeout(() => {
        fail('Room not found or host is unreachable.');
      }, 13000);

      peer.on('open', myId => {
        conn = peer.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
        conn.on('open', () => {
          ready = true;
          clearTimeout(timeout);
          hbTimer = setInterval(() => {
            if(conn && conn.open){
              try{ conn.send({ t: 'ping', ts: Date.now() }); }catch(e){}
            }
          }, 12000);

          resolve({
            role: 'guest',
            code,
            peerId: myId,
            send(msg){
              if(conn && conn.open){
                try{ conn.send(msg); }catch(e){}
              }
            },
            close(){
              closed = true;
              clearInterval(hbTimer);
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
          clearInterval(hbTimer);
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

  const Net = { genCode, cleanCode, createRoom, joinRoom, isLocalTest };
  if(typeof module !== 'undefined' && module.exports) module.exports = Net;
  else global.Net = Net;
})(typeof window !== 'undefined' ? window : globalThis);
