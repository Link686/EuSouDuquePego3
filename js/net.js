(function () {
'use strict';
// Rede peer-to-peer com PeerJS (WebRTC). O anfitrião guarda o estado oficial;
// os convidados só enviam jogadas e recebem a visão filtrada deles.
// O servidor público do PeerJS é usado apenas para "apresentar" os navegadores.

const { createGame, applyIntent, getView, forfeit, defaultIntent, RESPONSE_PHASES, MODES, MIN_PLAYERS } = window.JogoEngine;

const PREFIX = 'eusouduquepego3-v1-';
const HOST_SAVE_KEY = 'esdp3.host';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HOST_ID = 'p0';
const CLIENT_SAVE_KEY = 'esdp3.client';
const TOKEN_KEY = 'esdp3.token.';
const SAVE_TTL = 12 * 3600 * 1000;
// Mesa parada esperando alguém que caiu: depois desse tempo o ANFITRIÃO decide
// (esperar mais, tirar da partida ou jogar só desta vez). Nada acontece sozinho.
// Conta a partir de quando a mesa começou a esperar (ou do último "esperar mais"):
// conexão que oscila não reinicia o relógio.
const AWAY_GRACE_MS = 30000;
const MIN_AWAY_MS = 5000; // precisa estar fora há pelo menos isso para contar como "caiu"
// Alguém conectado mas parado há esse tempo: o anfitrião também pode decidir.
const HOST_FORCE_MS = 45000;
// Batimento. Ele NÃO derruba ninguém: só serve para mostrar quem está sem sinal
// (app em segundo plano, tela bloqueada) e para o convidado perceber que caiu.
const PING_MS = 4000;
const STALE_MS = 25000; // anfitrião: sem notícias há esse tempo = "sem sinal"
const SILENCE_MS = 12000; // convidado com a tela aberta: sem notícias = refaz a ligação
const ATTEMPT_MS = 10000;
// O PeerJS recusa mensagens JSON a partir de 16300 bytes ("Message too big").
// Tudo que passa de MAX_BYTES é quebrado em pedaços, e cada pedaço é conferido
// em bytes (acentos e emojis ocupam mais de 1 byte).
const MAX_BYTES = 15000;
const CHUNK_CHARS = 4000; // até 3 bytes por caractere: no máximo ~12000 bytes
// Canal entupido (celular em segundo plano sem ler): não empilha mais estados;
// o estado mais novo vai quando o canal esvaziar.
const MAX_BUFFERED = 1000000;
// Histórico: cada convidado recebe só as jogadas novas desde a última mensagem
// e vai guardando em ordem. Aparelho que acabou de (re)conectar recebe só as
// últimas LOG_FIRST, para não mandar a partida inteira de uma vez.
const LOG_FIRST = 10;
const LOG_MAX_DELTA = 30;
const DEVICE_KEY = 'esdp3.device';

// Reações rápidas: aparecem na tela de todos e não entram no histórico.
const REACTIONS = [
  '🗣️ Falaro',
  '🤔 Acho que to entendendo',
  '👑 Duque de novo?',
  '🤥 Mente mais, tá pouco',
  '😎 Meu nome é Ari e não to nem ai',
  '😇 Dessa vez vou deixar passar',
  '😂 KKKKKKK',
  '😱 Eita!',
  '🙏 Juro que é verdade',
  '😤 Vou me vingar',
  '🍿 Só assistindo',
  '👏 Jogou muito',
];
const REACTION_MAX_CHARS = 40;
const REACTION_COOLDOWN_MS = 1500;

// Texto digitado: uma linha só, sem espaços sobrando, no máximo 40 caracteres
// (conta emoji como 1, sem cortar no meio).
function cleanReaction(text) {
  let flat = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    // Caracteres de controle e separadores de linha viram espaço.
    flat += code < 32 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : ch;
  }
  flat = flat.replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, REACTION_MAX_CHARS).join('').trim();
}

// Servidores para atravessar redes (NAT). Dois aparelhos no mesmo Wi-Fi muitas
// vezes não conseguem se ligar direto (roteador sem "hairpin" ou com isolamento
// entre aparelhos); aí a conexão precisa passar por um servidor TURN.
// Dá para trocar por um TURN seu (ex.: plano grátis da Metered ou Cloudflare)
// definindo window.JOGO_ICE_SERVERS antes de carregar este arquivo.
const ICE_SERVERS = window.JOGO_ICE_SERVERS || [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  {
    urls: [
      'turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478',
      'turn:eu-0.turn.peerjs.com:3478?transport=tcp', 'turn:us-0.turn.peerjs.com:3478?transport=tcp',
    ],
    username: 'peerjs', credential: 'peerjsp',
  },
];
const PEER_OPTIONS = { debug: 1, config: { iceServers: ICE_SERVERS, iceCandidatePoolSize: 2 } };

function randomCode(len = 5) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

const cryptoRng = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

function safeStorage(kind) {
  try { return window[kind]; } catch { return null; }
}

function loadSavedHost() {
  try { return JSON.parse(safeStorage('localStorage')?.getItem(HOST_SAVE_KEY) || 'null'); } catch { return null; }
}

function clearSavedHost() {
  try { safeStorage('localStorage')?.removeItem(HOST_SAVE_KEY); } catch { /* ignora */ }
}

// Convidado: lembra em qual sala estava (sobrevive a fechar a aba ou o navegador).
function loadSavedClient() {
  try {
    const v = JSON.parse(safeStorage('localStorage')?.getItem(CLIENT_SAVE_KEY) || 'null');
    if (!v || Date.now() - (v.at || 0) > SAVE_TTL) return null;
    return v;
  } catch { return null; }
}

function saveClient(code, name) {
  try { safeStorage('localStorage')?.setItem(CLIENT_SAVE_KEY, JSON.stringify({ code, name, at: Date.now() })); } catch { /* ignora */ }
}

function clearSavedClient() {
  try { safeStorage('localStorage')?.removeItem(CLIENT_SAVE_KEY); } catch { /* ignora */ }
}

const encoder = new TextEncoder();
const byteLen = (str) => encoder.encode(str).length;

// Quebra um texto em pedaços que, já embrulhados na mensagem, cabem no limite.
function splitForWire(str) {
  const parts = [];
  let at = 0;
  while (at < str.length) {
    let size = CHUNK_CHARS;
    let piece = str.slice(at, at + size);
    while (size > 64 && byteLen(JSON.stringify({ t: 'part', id: 999999999, i: 99999, n: 99999, s: piece })) > MAX_BYTES) {
      size = Math.floor(size / 2);
      piece = str.slice(at, at + size);
    }
    parts.push(piece);
    at += piece.length;
  }
  return parts;
}

// Envia qualquer objeto, quebrando em pedaços se for grande demais.
// Retorna false se não deu para enviar agora (quem chama decide se reenvia).
let partSeq = 0;
function sendMsg(conn, obj) {
  if (!conn || !conn.open) return false;
  try {
    const dc = conn.dataChannel;
    if ((dc && dc.bufferedAmount > MAX_BUFFERED) || conn.bufferSize > 200) return false;
    const str = JSON.stringify(obj);
    if (byteLen(str) <= MAX_BYTES) { conn.send(obj); return true; }
    const id = ++partSeq;
    const parts = splitForWire(str);
    parts.forEach((piece, i) => conn.send({ t: 'part', id, i, n: parts.length, s: piece }));
    return true;
  } catch (e) {
    console.warn('Falha ao enviar', e);
    return false;
  }
}

// Junta pedaços recebidos. Retorna a mensagem completa, ou null se ainda faltam partes.
// O canal entrega em ordem: a parte 0 sempre abre uma mensagem nova, e quando uma
// mensagem fica completa, qualquer outra pela metade é resto velho.
function receivePart(store, msg) {
  if (msg.t !== 'part') return msg;
  if (!Number.isInteger(msg.n) || msg.n < 1 || !Number.isInteger(msg.i) || msg.i < 0 || msg.i >= msg.n) return null;
  let buf = store.get(msg.id);
  if (msg.i === 0 || !buf || buf.n !== msg.n) {
    if (msg.i !== 0) return null; // pedaço órfão (começo se perdeu)
    buf = { n: msg.n, parts: [], got: 0 };
    store.set(msg.id, buf);
  }
  if (buf.parts[msg.i] === undefined) { buf.parts[msg.i] = String(msg.s ?? ''); buf.got++; }
  if (buf.got < buf.n) return null;
  store.clear();
  try { return JSON.parse(buf.parts.join('')); } catch { return null; }
}

// Identificador deste aparelho/navegador (sorteado uma vez e guardado).
// Navegadores não dão acesso a um ID do celular de verdade; isto é o mais
// próximo: vale enquanto não limparem os dados do site neste navegador.
function deviceId() {
  const ls = safeStorage('localStorage');
  let id = null;
  try { id = ls?.getItem(DEVICE_KEY); } catch { /* ignora */ }
  if (!id) {
    id = randomToken();
    try { ls?.setItem(DEVICE_KEY, id); } catch { /* ignora */ }
  }
  return id;
}

const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

function peerErrorMessage(err) {
  switch (err?.type) {
    case 'peer-unavailable': return 'Sala não encontrada. Confira o código.';
    case 'unavailable-id': return 'Esse código de sala já está em uso.';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed': return 'Sem conexão com o servidor de pareamento. Verifique a internet.';
    case 'browser-incompatible': return 'Este navegador não suporta WebRTC.';
    default: return err?.message || 'Erro de conexão.';
  }
}

// ======================================================================
// ANFITRIÃO
// ======================================================================

class HostSession {
  constructor({ name, saved = null, onUpdate, onStatus, onReaction }) {
    this.role = 'host';
    this.onUpdate = onUpdate;
    this.onStatus = onStatus;
    this.onReaction = onReaction;
    this.conns = new Map(); // playerId -> DataConnection
    this.awayAt = new Map(); // playerId -> desde quando está sem sinal
    this.requests = new Map(); // pedidos para entrar com a partida em andamento
    this.reqSeq = 1;
    this.lastReaction = new Map(); // playerId -> quando reagiu por último
    this.reactionSeq = 0;
    this.timer = null;
    this.deadline = null;
    this.closed = false;
    this.peerFails = 0;

    if (saved) {
      this.code = saved.code;
      this.players = saved.players;
      this.game = saved.game;
      this.settings = { variant: 'classico', ...saved.settings };
      this.nextId = saved.nextId;
      this.gameId = saved.gameId || (this.game ? randomToken() : null);
      this.claimed = true; // sala já existia: o código nunca muda
    } else {
      this.code = randomCode();
      this.players = [{ id: HOST_ID, name, token: null }];
      this.game = null;
      this.settings = { responseSeconds: 0, mode: 'classico', variant: 'classico' };
      this.nextId = 1;
      this.gameId = null;
      this.claimed = false;
    }
    this.playerId = HOST_ID;
    const now = Date.now();
    for (const p of this.players) if (p.id !== HOST_ID) this.awayAt.set(p.id, now);
    this.stepSeen = null;
    this.stepAt = now;
    this.snoozedAt = new Map(); // playerId -> quando o anfitrião escolheu "esperar mais"
    this.decideSeen = '';
    this.lastTick = now;
  }

  start() {
    this.status('conectando');
    this.openPeer();
    this.tickTimer = setInterval(() => this.tick(), 1000);
    this.onVisible = () => { if (isVisible()) this.tick(); };
    document.addEventListener('visibilitychange', this.onVisible);
  }

  // ---------- servidor de pareamento (para novos jogadores acharem a sala) ----------

  openPeer() {
    if (this.closed) return;
    const peer = new window.Peer(PREFIX + this.code, PEER_OPTIONS);
    this.peer = peer;
    peer.on('open', () => {
      if (this.peer !== peer) return;
      this.peerFails = 0;
      this.claimed = true;
      this.status('online');
      this.publish();
    });
    peer.on('connection', (conn) => this.attach(conn));
    peer.on('disconnected', () => {
      if (this.peer !== peer || this.closed) return;
      // As partidas em andamento continuam (ligação direta); só novos jogadores
      // não conseguem achar a sala até reconectar.
      this.status('reconectando');
      this.scheduleRepair();
    });
    peer.on('error', (err) => {
      if (this.peer !== peer || this.closed) return;
      if (err.type === 'peer-unavailable') return;
      if (err.type === 'unavailable-id') {
        if (!this.claimed && !this.game && this.players.length === 1) {
          // Sala nova com código repetido: sorteia outro.
          peer.destroy();
          this.code = randomCode();
          return this.openPeer();
        }
        // É a nossa sala: o servidor ainda segura o código por alguns segundos.
        this.status('reconectando');
        return this.scheduleRepair(3000);
      }
      this.status('reconectando', peerErrorMessage(err));
      this.scheduleRepair();
    });
  }

  scheduleRepair(delay) {
    if (this.closed || this.repairTimer) return;
    const wait = delay ?? Math.min(15000, 1500 * 2 ** Math.min(this.peerFails, 4));
    this.peerFails++;
    this.repairTimer = setTimeout(() => {
      this.repairTimer = null;
      if (this.closed) return;
      const p = this.peer;
      if (!p || p.destroyed) return this.openPeer();
      if (p.disconnected) {
        try { p.reconnect(); } catch { try { p.destroy(); } catch { /* ignora */ } this.openPeer(); }
      }
    }, wait);
  }

  // ---------- conexões com os convidados ----------

  attach(conn) {
    conn.lastSeen = Date.now();
    conn.parts = new Map();
    conn.on('open', () => {
      conn.lastSeen = Date.now();
      // O estado da ligação WebRTC diz se ela caiu de verdade.
      const pc = conn.peerConnection;
      pc?.addEventListener('iceconnectionstatechange', () => {
        const st = pc.iceConnectionState;
        if (st === 'failed' || st === 'closed') {
          this.onClose(conn);
          try { conn.close(); } catch { /* ignora */ }
          return;
        }
        const weak = st === 'disconnected';
        if (conn.weak !== weak) {
          conn.weak = weak;
          if (!weak) conn.lastSeen = Date.now();
          if (conn.playerId) this.publish();
        }
      });
    });
    conn.on('data', (raw) => {
      conn.lastSeen = Date.now();
      const msg = raw && typeof raw === 'object' ? receivePart(conn.parts, raw) : null;
      if (msg) this.onMessage(conn, msg);
    });
    conn.on('close', () => this.onClose(conn));
    // Um erro numa mensagem não significa que a pessoa caiu: só registra.
    conn.on('error', (err) => console.warn('Erro na conexão', conn.playerId, err?.type || err));
  }

  onClose(conn) {
    if (conn.reqId) {
      this.requests.delete(conn.reqId);
      conn.reqId = null;
      this.publish();
    }
    if (conn.playerId && this.conns.get(conn.playerId) === conn) {
      this.conns.delete(conn.playerId);
      this.publish();
    }
  }

  isConnected(id) {
    if (id === HOST_ID) return true;
    const c = this.conns.get(id);
    return !!(c && c.open && !c.weak && Date.now() - (c.lastSeen || 0) < STALE_MS);
  }

  onMessage(conn, msg) {
    if (msg.t === 'hello') return this.onHello(conn, msg);
    if (msg.t === 'pong') return;
    if (!conn.playerId) return;
    if (msg.t === 'intent') this.handleIntent(conn.playerId, msg.intent, conn);
    if (msg.t === 'leave') this.removePlayer(conn.playerId, false);
    if (msg.t === 'sync') this.sendState(conn.playerId, conn);
    if (msg.t === 'react') this.react(conn.playerId, msg);
  }

  // Reação de alguém (ou do próprio anfitrião): confere e mostra para todos.
  // Devolve um texto de erro, ou null se foi enviada.
  react(playerId, { preset, text } = {}) {
    const p = this.players.find((x) => x.id === playerId);
    if (!p || p.left) return 'Você não está na sala.';
    const now = Date.now();
    if (now - (this.lastReaction.get(playerId) || 0) < REACTION_COOLDOWN_MS) return 'Calma! Espere um instante para reagir de novo.';
    const body = Number.isInteger(preset) && REACTIONS[preset] ? REACTIONS[preset] : cleanReaction(text);
    if (!body) return 'Escreva alguma coisa.';
    this.lastReaction.set(playerId, now);
    const msg = { t: 'reaction', id: ++this.reactionSeq, from: playerId, name: p.name, text: body };
    for (const c of this.conns.values()) sendMsg(c, msg);
    this.onReaction?.(msg);
    return null;
  }

  onHello(conn, { name, token, device }) {
    name = String(name || '').trim().slice(0, 20) || 'Jogador';
    token = String(token || '');
    device = String(device || '').slice(0, 64);
    conn.device = device;
    let p = this.players.find((x) => x.token && x.token === token);
    // Mesmo aparelho (mesmo se digitou outro nome ou perdeu o crachá): volta sozinho
    // para o lugar dele, desde que esse lugar esteja vago (pessoa desconectada).
    if (!p && device) {
      p = this.players.find((x) => x.id !== HOST_ID && x.device === device && !x.left && !this.isConnected(x.id)) || null;
      if (p) p.token = token;
    }
    if (p?.left && this.game) return this.reject(conn, 'Você saiu desta partida. Espere ela acabar para entrar de novo.');

    if (!p && this.game) {
      // Partida em andamento e aparelho desconhecido: o anfitrião decide.
      for (const [id, r] of this.requests) {
        if (r.token === token) { this.requests.delete(id); if (r.conn !== conn) try { r.conn.close(); } catch { /* ignora */ } }
      }
      const req = { id: 'r' + this.reqSeq++, name, token, device, conn, at: Date.now() };
      this.requests.set(req.id, req);
      conn.reqId = req.id;
      sendMsg(conn, { t: 'waiting', message: 'A partida já começou. Esperando o anfitrião deixar você entrar…' });
      this.publish();
      return;
    }

    if (!p) {
      // Na sala de espera: quem voltou com o mesmo nome reocupa o lugar vago.
      const key = name.toLowerCase();
      p = this.players.find((x) => x.id !== HOST_ID && !this.conns.has(x.id) && x.name.toLowerCase() === key) || null;
      if (p) p.token = token;
    }
    if (!p) {
      if (this.players.length >= this.maxPlayers()) return this.reject(conn, `A sala está cheia (máximo de ${this.maxPlayers()} no modo ${MODES[this.settings.mode].name}).`);
      p = { id: 'p' + this.nextId++, name: this.uniqueName(name), token, device };
      this.players.push(p);
    } else if (!this.game) {
      p.name = this.uniqueName(name, p.id);
    }
    this.bind(conn, p);
  }

  bind(conn, p, replacedMessage = null) {
    const old = this.conns.get(p.id);
    if (old && old !== conn) {
      old.playerId = null;
      if (replacedMessage) sendMsg(old, { t: 'rejected', message: replacedMessage });
      setTimeout(() => { try { old.close(); } catch { /* ignora */ } }, replacedMessage ? 400 : 0);
    }
    conn.playerId = p.id;
    conn.reqId = null;
    conn.lastSeen = Date.now();
    conn.logSent = null; // conexão nova: histórico recomeça pelas últimas jogadas
    if (conn.device) p.device = conn.device;
    this.conns.set(p.id, conn);
    sendMsg(conn, { t: 'welcome', playerId: p.id, code: this.code });
    this.publish();
  }

  // Pedido de entrada durante a partida: colocar no lugar de alguém, ou recusar.
  acceptRequest(reqId, playerId) {
    const r = this.requests.get(reqId);
    const p = this.players.find((x) => x.id === playerId);
    if (!r || !p || p.id === HOST_ID || p.left) return 'Esse lugar não está disponível.';
    if (!r.conn.open) { this.requests.delete(reqId); this.publish(); return 'A pessoa desistiu de entrar.'; }
    this.requests.delete(reqId);
    p.token = r.token;
    if (r.device) p.device = r.device;
    this.awayAt.delete(p.id);
    this.bind(r.conn, p, 'Outro aparelho entrou no seu lugar nesta partida.');
    return null;
  }

  denyRequest(reqId) {
    const r = this.requests.get(reqId);
    if (!r) return;
    this.requests.delete(reqId);
    r.conn.reqId = null;
    this.reject(r.conn, 'O anfitrião não deixou você entrar nesta partida.');
    this.publish();
  }

  uniqueName(name, selfId = null) {
    let final = name;
    let i = 2;
    while (this.players.some((p) => p.id !== selfId && p.name.toLowerCase() === final.toLowerCase())) final = `${name} ${i++}`;
    return final;
  }

  reject(conn, message) {
    sendMsg(conn, { t: 'rejected', message });
    setTimeout(() => { try { conn.close(); } catch { /* ignora */ } }, 500);
  }

  // Sair por conta própria (kicked = false) ou ser expulso pelo anfitrião.
  // Durante a partida o jogador perde as cartas e o jogo segue sem ele.
  removePlayer(id, kicked = true, dropped = false) {
    if (id === HOST_ID) return;
    const p = this.players.find((x) => x.id === id);
    if (!p) return;
    if (this.game) {
      forfeit(this.game, id, { kicked, dropped });
      p.left = true;
    } else {
      this.players = this.players.filter((x) => x.id !== id);
    }
    const c = this.conns.get(id);
    if (c) {
      c.playerId = null;
      if (kicked) sendMsg(c, { t: 'rejected', message: 'O anfitrião removeu você da sala.' });
      setTimeout(() => { try { c.close(); } catch { /* ignora */ } }, 300);
    }
    this.conns.delete(id);
    this.awayAt.delete(id);
    this.publish();
  }

  // ---------- relógio do anfitrião ----------

  tick() {
    if (this.closed) return;
    const now = Date.now();
    // O próprio celular do anfitrião ficou parado (tela apagada / outro app):
    // não pune ninguém pelo tempo em que ele mesmo não estava ouvindo.
    const gap = now - this.lastTick;
    this.lastTick = now;
    if (gap > 5000) {
      for (const c of this.conns.values()) c.lastSeen = now;
      this.stepAt += gap;
      for (const [id, t] of this.awayAt) this.awayAt.set(id, t + gap);
      for (const [id, t] of this.snoozedAt) this.snoozedAt.set(id, t + gap);
    }

    // Servidor de pareamento caiu sem avisar: conserta.
    if (this.peer && (this.peer.destroyed || this.peer.disconnected)) this.scheduleRepair();

    // Pings (mantêm a ligação viva e mostram quem está sem sinal).
    let changed = false;
    for (const p of this.players) {
      if (p.id === HOST_ID) continue;
      const c = this.conns.get(p.id);
      if (c && c.open && now - (c.lastPing || 0) >= PING_MS) { c.lastPing = now; sendMsg(c, { t: 'ping' }); }
      const on = this.isConnected(p.id);
      if (on && this.awayAt.has(p.id)) { this.awayAt.delete(p.id); changed = true; }
      if (!on && !this.awayAt.has(p.id)) { this.awayAt.set(p.id, now); changed = true; }
    }
    for (const r of this.requests.values()) {
      if (r.conn.open && now - (r.conn.lastPing || 0) >= PING_MS) { r.conn.lastPing = now; sendMsg(r.conn, { t: 'ping' }); }
    }
    if (changed) this.publish();
    // Estado que não saiu (canal cheio ou erro): manda o mais novo agora.
    else for (const [id, c] of this.conns) if (c.needSync && c.open) this.sendState(id, c);
    this.autoplayTick(now);
  }

  // Quem a mesa está esperando agora (fora o anfitrião).
  waitingOn() {
    const g = this.game;
    if (!g || g.phase === 'gameOver') return [];
    return g.players.filter((p) => p.id !== HOST_ID && defaultIntent(g, p.id)).map((p) => p.id);
  }

  // Para cada pessoa que a mesa espera: caiu? e a partir de quando o anfitrião
  // pode decidir (decideAt). Nunca joga sozinho: só informa o anfitrião.
  waitingInfo(now = Date.now()) {
    return this.waitingOn().map((id) => {
      const away = this.awayAt.get(id);
      const dropped = away !== undefined && now - away >= MIN_AWAY_MS;
      const since = Math.max(this.stepAt, this.snoozedAt.get(id) || 0);
      return { id, dropped, decideAt: since + (dropped ? AWAY_GRACE_MS : HOST_FORCE_MS) };
    });
  }

  // Quem já passou do tempo e espera decisão do anfitrião.
  needDecision(now = Date.now()) {
    return this.waitingInfo(now).filter((w) => now >= w.decideAt);
  }

  // Avisa a tela do anfitrião quando alguém novo passa a precisar de decisão.
  autoplayTick(now = Date.now()) {
    const key = this.needDecision(now).map((w) => `${w.id}:${w.dropped}`).join(',');
    if (key !== this.decideSeen) { this.decideSeen = key; this.publish(); }
  }

  // Anfitrião escolheu "esperar mais": conta o tempo de novo para essa pessoa.
  keepWaiting(id) {
    this.snoozedAt.set(id, Date.now());
    this.decideSeen = '';
    this.publish();
  }

  // Anfitrião escolheu tirar da partida quem caiu: perde as cartas e a mesa segue.
  dropPlayer(id) {
    const p = this.players.find((x) => x.id === id);
    if (!p || p.left || id === HOST_ID) return false;
    this.removePlayer(id, true, true);
    return true;
  }

  // Joga por alguém (automático ou pelo botão do anfitrião).
  forcePlay(id) {
    const g = this.game;
    if (!g) return false;
    const intent = defaultIntent(g, id);
    if (!intent) return false;
    const res = applyIntent(g, id, intent, { rng: cryptoRng });
    if (res.ok) this.publish();
    return res.ok;
  }

  maxPlayers() {
    return (MODES[this.settings.mode] || MODES.classico).max;
  }

  setSettings(patch) {
    if (this.game) return;
    Object.assign(this.settings, patch);
    this.publish();
  }

  startGame() {
    if (this.players.length > this.maxPlayers()) return `O modo ${MODES[this.settings.mode].name} aceita até ${this.maxPlayers()} jogadores. Troque para o modo Festa.`;
    if (this.players.length < MIN_PLAYERS) return `São necessários pelo menos ${MIN_PLAYERS} jogadores.`;
    this.game = createGame(this.players.map(({ id, name }) => ({ id, name })), { rng: cryptoRng, variant: this.settings.variant });
    this.gameId = randomToken();
    this.publish();
    return null;
  }

  backToLobby() {
    this.game = null;
    this.gameId = null;
    // Quem saiu da sala durante a partida não volta automaticamente para o lobby.
    this.players = this.players.filter((p) => p.id === HOST_ID || (this.conns.has(p.id) && !p.left));
    for (const p of this.players) delete p.left;
    for (const r of [...this.requests.keys()]) {
      const req = this.requests.get(r);
      this.requests.delete(r);
      this.onHello(req.conn, { name: req.name, token: req.token, device: req.device });
    }
    this.publish();
  }

  // Jogada do próprio anfitrião (sem passar pela rede).
  send(intent) {
    return this.handleIntent(HOST_ID, intent, null);
  }

  handleIntent(playerId, intent, conn) {
    if (!this.game) return 'Nenhuma partida em andamento.';
    const res = applyIntent(this.game, playerId, intent, { rng: cryptoRng });
    if (!res.ok) {
      if (conn) sendMsg(conn, { t: 'error', message: res.error });
      return res.error;
    }
    this.publish();
    return null;
  }

  // Passa automaticamente quem não respondeu a tempo.
  armTimer() {
    const g = this.game;
    const secs = this.settings.responseSeconds;
    if (!secs || !g || !RESPONSE_PHASES.includes(g.phase)) {
      clearTimeout(this.timer); this.timer = null; this.timerKey = null; this.deadline = null;
      return;
    }
    // Uma nova janela de resposta (fase mudou) reinicia o relógio. Um "passar" no meio não.
    const windowKey = g.step;
    if (this.timerKey === windowKey) return;
    clearTimeout(this.timer);
    this.timerKey = windowKey;
    this.deadline = Date.now() + secs * 1000;
    this.timer = setTimeout(() => {
      this.timer = null;
      const st = this.game;
      if (!st || !RESPONSE_PHASES.includes(st.phase)) return;
      const phase = st.phase;
      const waiting = st.pending.responders.filter((id) => !st.pending.passed.includes(id));
      for (const id of waiting) {
        if (st.phase !== phase) break;
        applyIntent(this.game, id, { type: 'pass' }, { rng: cryptoRng });
      }
      this.timerKey = null;
      this.publish();
    }, secs * 1000);
  }

  lobbyInfo() {
    return {
      code: this.code,
      hostId: HOST_ID,
      settings: { ...this.settings },
      players: this.players.map((p) => ({
        id: p.id, name: p.name, left: !!p.left,
        connected: this.isConnected(p.id),
      })),
      awayGraceMs: AWAY_GRACE_MS,
      inGame: !!this.game,
    };
  }

  // Monta o estado de um convidado com só as jogadas novas do histórico.
  // logTo diz até onde o histórico foi incluído; só conta como enviado se a
  // mensagem sair de verdade (senão essas jogadas vão na próxima).
  stateFor(id, lobby, msLeft, conn) {
    let view = null;
    let logTo = conn.logSent ?? null;
    if (this.game) {
      const log = this.game.log; // a jogada n fica na posição n - 1
      if (conn.logGame !== this.gameId) { conn.logGame = this.gameId; conn.logSent = null; }
      const from = conn.logSent == null ? Math.max(0, log.length - LOG_FIRST) : Math.max(conn.logSent, log.length - LOG_MAX_DELTA);
      view = getView(this.game, id, 1);
      view.log = log.slice(from);
      logTo = log.length;
    }
    return { msg: { t: 'state', lobby, gameId: this.gameId, view, msLeft }, logTo };
  }

  deliverState(id, conn, lobby, msLeft) {
    const { msg, logTo } = this.stateFor(id, lobby, msLeft, conn);
    if (sendMsg(conn, msg)) {
      conn.logSent = logTo;
      conn.needSync = false;
      return true;
    }
    conn.needSync = true;
    return false;
  }

  // Voltou do segundo plano (ou o último envio falhou): manda o estado atual.
  sendState(id, conn) {
    const msLeft = this.deadline ? Math.max(0, this.deadline - Date.now()) : null;
    return this.deliverState(id, conn, this.lobbyInfo(), msLeft);
  }

  publish() {
    if (this.game && this.game.step !== this.stepSeen) {
      this.stepSeen = this.game.step;
      this.stepAt = Date.now();
      this.snoozedAt.clear();
      this.decideSeen = '';
    }
    this.armTimer();
    const lobby = this.lobbyInfo();
    const msLeft = this.deadline ? Math.max(0, this.deadline - Date.now()) : null;
    for (const [id, conn] of this.conns) if (conn.open) this.deliverState(id, conn, lobby, msLeft);
    this.onUpdate?.({
      lobby, gameId: this.gameId, view: this.game ? getView(this.game, HOST_ID) : null, msLeft,
      host: {
        requests: [...this.requests.values()].map((r) => ({ id: r.id, name: r.name, at: r.at })),
        // [{ id, dropped, decideAt }]: quem a mesa espera e quando o anfitrião pode decidir.
        waiting: this.waitingInfo(),
      },
    });
    this.save();
  }

  save() {
    try {
      safeStorage('localStorage')?.setItem(HOST_SAVE_KEY, JSON.stringify({
        code: this.code, players: this.players, game: this.game, settings: this.settings, nextId: this.nextId,
        gameId: this.gameId, savedAt: Date.now(),
      }));
    } catch { /* armazenamento indisponível: segue sem salvar */ }
  }

  status(state, message = null) {
    this.onStatus?.({ state, message });
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.repairTimer);
    clearInterval(this.tickTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
    for (const c of this.conns.values()) sendMsg(c, { t: 'rejected', message: 'O anfitrião encerrou a sala.' });
    for (const r of this.requests.values()) sendMsg(r.conn, { t: 'rejected', message: 'O anfitrião encerrou a sala.' });
    clearSavedHost();
    setTimeout(() => this.peer?.destroy(), 300);
  }
}

// ======================================================================
// CONVIDADO
// ======================================================================

class ClientSession {
  constructor({ code, name, rejoin = false, onUpdate, onStatus, onError, onRejected, onReaction }) {
    this.role = 'client';
    this.code = code.toUpperCase();
    this.name = name;
    this.rejoin = rejoin; // voltando para uma sala onde já estava: insiste mais
    this.onUpdate = onUpdate;
    this.onStatus = onStatus;
    this.onError = onError;
    this.onRejected = onRejected;
    this.onReaction = onReaction;
    this.lastReactAt = 0;
    this.playerId = null;
    this.everConnected = false;
    this.linked = false; // ligação aceita pelo anfitrião (ou aguardando aprovação)
    this.closed = false;
    this.parts = new Map();
    this.lastSeen = 0;
    this.resumedAt = 0;
    this.lastAttempt = 0;
    this.attempts = 0;
    // O "crachá" fica no localStorage: mesmo fechando a aba, dá para voltar ao mesmo lugar.
    // Separado por nome: várias abas no mesmo navegador (para testar) não viram a mesma pessoa.
    const key = TOKEN_KEY + this.code + '.' + this.name.toLowerCase();
    this.tokenKey = key;
    const ls = safeStorage('localStorage');
    this.token = ls?.getItem(key) || randomToken();
    this.device = deviceId();
    try { ls?.setItem(key, this.token); } catch { /* ignora */ }
  }

  start() {
    this.status('conectando');
    this.makePeer();
    this.tickTimer = setInterval(() => this.tick(), 2000);
    // Voltou para o app: pede o estado atual na hora (e reconecta se precisar).
    this.onVisible = () => {
      if (!isVisible() || this.closed) return;
      this.resumedAt = Date.now();
      if (this.conn?.open && this.linked) sendMsg(this.conn, { t: 'sync' });
      else { this.lastAttempt = 0; this.tick(); }
    };
    document.addEventListener('visibilitychange', this.onVisible);
  }

  makePeer() {
    if (this.closed) return;
    try { this.peer?.destroy(); } catch { /* ignora */ }
    this.lastAttempt = Date.now();
    const peer = new window.Peer(PEER_OPTIONS);
    this.peer = peer;
    peer.on('open', () => { if (this.peer === peer) this.connect(); });
    peer.on('error', (err) => {
      if (this.peer !== peer || this.closed) return;
      if (err.type === 'peer-unavailable') {
        if (!this.everConnected && !this.rejoin) {
          this.closed = true;
          clearInterval(this.tickTimer);
          this.status('erro', peerErrorMessage(err));
        } else {
          this.status('reconectando', 'Procurando a sala… O anfitrião precisa estar com o jogo aberto.');
        }
        return;
      }
      this.status('reconectando', peerErrorMessage(err));
    });
  }

  // Tenta (de novo) até conseguir. Chamado pelo relógio a cada 2s.
  tick() {
    if (this.closed) return;
    const now = Date.now();
    const conn = this.conn;
    if (conn && conn.open && this.linked) {
      // Só desconfia do silêncio com a tela aberta: em segundo plano o celular
      // pausa tudo, e isso não pode derrubar ninguém.
      if (isVisible() && now - Math.max(this.lastSeen, this.resumedAt) > SILENCE_MS) this.dropConn();
      return;
    }
    if (now - this.lastAttempt < ATTEMPT_MS) return;
    this.lastAttempt = now;
    const p = this.peer;
    if (!p || p.destroyed) return this.makePeer();
    if (p.disconnected) {
      try { p.reconnect(); } catch { this.makePeer(); }
      return;
    }
    if (p.open) this.connect();
  }

  connect() {
    if (this.closed) return;
    this.lastAttempt = Date.now();
    this.attempts++;
    if (!this.everConnected && this.attempts >= 3) {
      this.status('lento', 'A conexão está demorando. Se vocês estão no mesmo Wi-Fi, tente desligar o Wi-Fi de um dos celulares e usar os dados móveis.');
    }
    const prev = this.conn;
    if (prev && !prev.open) try { prev.close(); } catch { /* ignora */ }
    const conn = this.peer.connect(PREFIX + this.code, { reliable: true, serialization: 'json' });
    this.conn = conn;
    this.linked = false;
    this.parts = new Map();
    conn.on('open', () => {
      if (this.conn !== conn) return;
      this.lastSeen = Date.now();
      sendMsg(conn, { t: 'hello', name: this.name, token: this.token, device: this.device });
    });
    conn.on('data', (raw) => {
      if (this.conn !== conn) return;
      this.lastSeen = Date.now();
      const msg = raw && typeof raw === 'object' ? receivePart(this.parts, raw) : null;
      if (msg) this.onMessage(msg);
    });
    conn.on('close', () => { if (this.conn === conn) this.dropConn(); });
    conn.on('error', (err) => console.warn('Erro na conexão', err?.type || err));
  }

  dropConn() {
    const c = this.conn;
    this.conn = null;
    this.linked = false;
    try { c?.close(); } catch { /* ignora */ }
    if (this.closed) return;
    this.status('reconectando');
    this.lastAttempt = Date.now() - ATTEMPT_MS + 1500; // tenta de novo logo
  }

  onMessage(msg) {
    switch (msg.t) {
      case 'welcome':
        this.everConnected = true;
        this.linked = true;
        this.attempts = 0;
        this.playerId = msg.playerId;
        this.status('online');
        break;
      case 'waiting':
        this.linked = true;
        this.status('aguardando', msg.message);
        break;
      case 'ping':
        sendMsg(this.conn, { t: 'pong' });
        break;
      case 'state':
        this.onUpdate?.({ lobby: msg.lobby, gameId: msg.gameId, view: msg.view, msLeft: msg.msLeft });
        break;
      case 'error':
        this.onError?.(msg.message);
        break;
      case 'reaction':
        this.onReaction?.(msg);
        break;
      case 'rejected':
        this.stop();
        this.onRejected?.(msg.message);
        break;
    }
  }

  send(intent) {
    if (!this.conn?.open || !this.linked) return 'Sem conexão com o anfitrião. Reconectando…';
    sendMsg(this.conn, { t: 'intent', intent });
    return null;
  }

  react({ preset, text } = {}) {
    if (!this.conn?.open || !this.linked || !this.playerId) return 'Sem conexão com o anfitrião.';
    const now = Date.now();
    if (now - this.lastReactAt < REACTION_COOLDOWN_MS) return 'Calma! Espere um instante para reagir de novo.';
    const body = Number.isInteger(preset) ? null : cleanReaction(text);
    if (!Number.isInteger(preset) && !body) return 'Escreva alguma coisa.';
    this.lastReactAt = now;
    sendMsg(this.conn, Number.isInteger(preset) ? { t: 'react', preset } : { t: 'react', text: body });
    return null;
  }

  stop() {
    this.closed = true;
    clearInterval(this.tickTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
    setTimeout(() => this.peer?.destroy(), 300);
  }

  leave() {
    sendMsg(this.conn, { t: 'leave' });
    try { safeStorage('localStorage')?.removeItem(this.tokenKey); } catch { /* ignora */ }
    this.stop();
  }

  status(state, message = null) {
    this.onStatus?.({ state, message });
  }
}

window.JogoNet = {
  HOST_ID, randomCode, loadSavedHost, clearSavedHost, loadSavedClient, saveClient, clearSavedClient,
  HostSession, ClientSession, sendMsg, receivePart, splitForWire, MAX_BYTES,
  REACTIONS, REACTION_MAX_CHARS, cleanReaction,
};
})();
