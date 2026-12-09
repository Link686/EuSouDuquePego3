import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import engine from '../js/engine.js';

// Ambiente mínimo de navegador para carregar js/net.js no Node.
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const memory = new Map();
globalThis.window = globalThis;
globalThis.JogoEngine = engine;
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
};
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
await import('../js/net.js');
const { sendMsg, receivePart, HostSession } = globalThis.JogoNet;

// Limite real do PeerJS (canal JSON): recusa a partir de 16300 bytes.
const PEERJS_LIMIT = 16300;
const enc = new TextEncoder();
const bytes = (o) => enc.encode(JSON.stringify(o)).length;

// Conexão falsa que se comporta como a do PeerJS: guarda o que foi enviado
// e acusa qualquer pacote grande demais.
function fakeConn() {
  return {
    open: true,
    sent: [],
    tooBig: [],
    dataChannel: { bufferedAmount: 0 },
    bufferSize: 0,
    send(o) {
      const size = bytes(o);
      if (size >= PEERJS_LIMIT) this.tooBig.push(size);
      this.sent.push(JSON.parse(JSON.stringify(o)));
    },
  };
}

// Recebe tudo o que chegou numa conexão falsa, como o outro lado faria.
function drain(conn, store) {
  const out = [];
  for (const raw of conn.sent.splice(0)) {
    const m = receivePart(store, raw);
    if (m) out.push(m);
  }
  return out;
}

const nasty = [
  'a'.repeat(200000),
  '"\\'.repeat(60000),
  'ação émoção çãõ '.repeat(20000),
  '😂🎭👑🗡️🤥'.repeat(15000),
  '中文字符测试'.repeat(20000),
  'x😂'.repeat(40000) + '\ud83d', // termina com metade de um emoji
  '😂'.repeat(30000),
  Array.from({ length: 50000 }, (_, i) => String.fromCharCode(i % 2 ? 0xd83d : 0x41)).join(''), // metades soltas
];

test('nenhum pacote passa do limite do PeerJS e a mensagem chega igual', () => {
  for (const text of nasty) {
    const conn = fakeConn();
    const obj = { t: 'state', view: { log: [{ n: 1, text }] }, extra: text.slice(0, 999) };
    assert.equal(sendMsg(conn, obj), true);
    assert.deepEqual(conn.tooBig, []);
    for (const p of conn.sent) assert.ok(bytes(p) < 15100, `pacote com ${bytes(p)} bytes`);
    const got = drain(conn, new Map());
    assert.equal(got.length, 1);
    assert.deepEqual(got[0], JSON.parse(JSON.stringify(obj)));
  }
});

test('mensagens pequenas vão inteiras, sem quebrar', () => {
  const conn = fakeConn();
  sendMsg(conn, { t: 'ping' });
  assert.deepEqual(conn.sent, [{ t: 'ping' }]);
});

test('pedaços órfãos e mensagens cortadas no meio não confundem a próxima', () => {
  const a = fakeConn();
  sendMsg(a, { t: 'state', s: 'A'.repeat(40000) });
  const partsA = a.sent.splice(0);
  const b = fakeConn();
  sendMsg(b, { t: 'state', s: 'B'.repeat(40000) });
  const store = new Map();
  // Chega só metade de A (a conexão caiu), depois B inteira.
  for (const p of partsA.slice(0, 2)) assert.equal(receivePart(store, p), null);
  const got = drain(b, store);
  assert.equal(got.length, 1);
  assert.equal(got[0].s, 'B'.repeat(40000));
  // Pedaço do meio sem o começo é ignorado.
  assert.equal(receivePart(new Map(), partsA[1]), null);
  // Pedaço com números inválidos é ignorado.
  assert.equal(receivePart(new Map(), { t: 'part', id: 1, i: 5, n: 2, s: 'x' }), null);
});

test('canal entupido: o envio é adiado e nada se perde', () => {
  const conn = fakeConn();
  conn.dataChannel.bufferedAmount = 5_000_000;
  assert.equal(sendMsg(conn, { t: 'ping' }), false);
  assert.equal(conn.sent.length, 0);
  conn.dataChannel.bufferedAmount = 0;
  assert.equal(sendMsg(conn, { t: 'ping' }), true);
});

// ---------- partida inteira pela rede ----------

let seed = 12345;
const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

// Jogador "aleatório": escolhe qualquer jogada válida.
function randomIntent(view) {
  const o = view.options;
  if (o.actions) {
    const a = pick(o.actions.filter((x) => x.enabled));
    return { type: 'action', action: a.id, target: a.needsTarget ? pick(a.targets) : undefined };
  }
  if (o.respond) {
    const choices = [{ type: 'pass' }, { type: 'pass' }, { type: 'pass' }];
    if (o.respond.canChallenge) choices.push({ type: 'challenge' });
    for (const card of o.respond.blockCards) choices.push({ type: 'block', card });
    return pick(choices);
  }
  if (o.reveal) return { type: 'reveal', cardIndex: pick(o.reveal) };
  if (o.exchange) {
    const idx = o.exchange.options.map((_, i) => i).sort(() => rnd() - 0.5);
    return { type: 'exchange', keep: idx.slice(0, o.exchange.keep) };
  }
  if (o.examineShow) return { type: 'examineShow', cardIndex: pick(o.examineShow) };
  if (o.examineDecide) return { type: 'examineDecide', swap: rnd() < 0.5 };
  return null;
}

function playFullGame({ players, mode, variant }) {
  memory.clear();
  const host = new HostSession({ name: 'Anfitrião 👑 com nome', onUpdate() {}, onStatus() {} });
  host.settings.mode = mode;
  host.settings.variant = variant;
  const conns = new Map();
  const stores = new Map();
  const logs = new Map();
  for (let i = 1; i < players; i++) {
    const id = 'p' + i;
    host.players.push({ id, name: `Jogador ${i} 😂🎭👑🗡️“x”`.slice(0, 20), token: 't' + i });
    const c = fakeConn();
    host.conns.set(id, c);
    conns.set(id, c);
    stores.set(id, new Map());
    logs.set(id, []);
  }
  host.nextId = players;
  assert.equal(host.startGame(), null);

  let biggest = 0;
  let steps = 0;
  while (host.game.phase !== 'gameOver' && steps++ < 5000) {
    const g = host.game;
    const who = g.players.map((p) => p.id).find((id) => engine.defaultIntent(g, id));
    const intent = randomIntent(engine.getView(g, who));
    assert.ok(intent, `sem jogada para ${who} na fase ${g.phase}`);
    const err = who === 'p0' ? host.send({ ...intent, step: g.step }) : host.handleIntent(who, { ...intent, step: g.step }, conns.get(who));
    assert.equal(err ?? null, null, err);
    // Cada convidado recebe e junta o histórico; nada pode passar do limite.
    for (const [id, c] of conns) {
      assert.deepEqual(c.tooBig, [], `pacote grande demais para ${id}`);
      for (const p of c.sent) biggest = Math.max(biggest, bytes(p));
      for (const m of drain(c, stores.get(id))) {
        if (m.t !== 'state' || !m.view) continue;
        const log = logs.get(id);
        for (const e of m.view.log) {
          if (log.length) assert.equal(e.n, log[log.length - 1].n + 1, `histórico fora de ordem para ${id}`);
          log.push(e);
        }
      }
    }
  }
  assert.equal(host.game.phase, 'gameOver', 'a partida tem que chegar ao fim');
  // Todo convidado termina com o histórico completo desde que entrou.
  for (const [id, log] of logs) {
    assert.equal(log[log.length - 1].n, host.game.log.length, `histórico incompleto para ${id}`);
  }
  return { biggest, steps, logSize: host.game.log.length };
}

test('partidas completas de 15 jogadores: nenhum pacote passa do limite', () => {
  for (const variant of ['classico', 'inquisidor']) {
    for (let k = 0; k < 3; k++) {
      const r = playFullGame({ players: 15, mode: 'festa', variant });
      assert.ok(r.biggest < PEERJS_LIMIT, `maior pacote: ${r.biggest}`);
    }
  }
});

test('partidas de 8 jogadores do começo ao fim', () => {
  for (let k = 0; k < 5; k++) playFullGame({ players: 8, mode: 'classico', variant: k % 2 ? 'inquisidor' : 'classico' });
});

test('reações: chegam a todos, com nome, sem entrar no histórico', () => {
  memory.clear();
  const shown = [];
  const host = new HostSession({ name: 'Ana', onUpdate() {}, onStatus() {}, onReaction: (m) => shown.push(m) });
  host.players.push({ id: 'p1', name: 'Bia', token: 'b' }, { id: 'p2', name: 'Caio', token: 'c', left: true });
  const c1 = fakeConn();
  host.conns.set('p1', c1);
  host.startGame();
  const logBefore = host.game.log.length;
  c1.sent.length = 0;
  const { REACTIONS } = globalThis.JogoNet;

  assert.equal(host.react('p1', { preset: 2 }), null);
  assert.deepEqual(shown.map((m) => [m.name, m.text]), [['Bia', REACTIONS[2]]]);
  assert.deepEqual(c1.sent.map((m) => m.text), [REACTIONS[2]]);
  // Rápido demais: recusada.
  assert.ok(host.react('p1', { preset: 0 }));
  // Outra pessoa pode reagir na hora; texto digitado é limpo e cortado.
  assert.equal(host.react('p0', { text: '  muito\n\nbom   ' + 'x'.repeat(80) }), null);
  assert.equal(shown[1].text, ('muito bom ' + 'x'.repeat(80)).slice(0, 40));
  // Texto vazio, preset inexistente sem texto, e quem saiu da partida: recusados.
  host.lastReaction.clear();
  assert.ok(host.react('p0', { text: '   ' }));
  assert.ok(host.react('p0', { preset: 999 }));
  assert.ok(host.react('p2', { preset: 0 }));
  assert.ok(host.react('ninguem', { preset: 0 }));
  // Nada disso vai para o histórico da partida.
  assert.equal(host.game.log.length, logBefore);
  clearInterval(host.tickTimer);
});

test('se um envio falha, as jogadas perdidas vão no próximo, sem buraco no histórico', () => {
  memory.clear();
  const host = new HostSession({ name: 'Ana', onUpdate() {}, onStatus() {} });
  host.players.push({ id: 'p1', name: 'Bia', token: 'b' }, { id: 'p2', name: 'Caio', token: 'c' });
  const c1 = fakeConn();
  const c2 = fakeConn();
  host.conns.set('p1', c1);
  host.conns.set('p2', c2);
  host.startGame();
  const store = new Map();
  const seen = [];
  const take = () => { for (const m of drain(c1, store)) if (m.t === 'state') seen.push(...m.view.log.map((e) => e.n)); };
  take();
  // Canal da Bia entupido durante algumas jogadas.
  c1.dataChannel.bufferedAmount = 5_000_000;
  for (let k = 0; k < 4; k++) {
    const g = host.game;
    const who = g.players.map((p) => p.id).find((id) => engine.defaultIntent(g, id));
    host.handleIntent(who, engine.defaultIntent(g, who), null);
  }
  assert.equal(c1.sent.length, 0);
  assert.equal(c1.needSync, true);
  c1.dataChannel.bufferedAmount = 0;
  host.lastTick = Date.now();
  host.tick();
  take();
  assert.equal(c1.needSync, false);
  for (let i = 1; i < seen.length; i++) assert.equal(seen[i], seen[i - 1] + 1);
  assert.equal(seen[seen.length - 1], host.game.log.length);
  clearInterval(host.tickTimer);
});

test('quem caiu: o jogo NUNCA joga nem tira ninguém sozinho; o anfitrião decide', () => {
  memory.clear();
  const host = new HostSession({ name: 'Ana', onUpdate() {}, onStatus() {} });
  host.players.push({ id: 'p1', name: 'Bia', token: 'b' }, { id: 'p2', name: 'Caio', token: 'c' });
  host.startGame();
  clearInterval(host.tickTimer);
  const g = host.game;
  g.turn = g.players.findIndex((p) => p.id === 'p1'); // vez da Bia
  const step = g.step;
  const now = Date.now();
  // Bia caiu há 2 minutos, e a mesa espera por ela há 2 minutos.
  host.stepAt = now - 120000;
  host.awayAt.set('p1', now - 120000);
  for (let k = 0; k < 50; k++) host.autoplayTick(now + k * 1000);
  assert.equal(g.step, step, 'a mesa não pode andar sozinha');
  assert.equal(host.game.players.find((p) => p.id === 'p1').left, undefined);
  assert.deepEqual(host.needDecision(now).map((w) => [w.id, w.dropped]), [['p1', true]]);

  // "Esperar mais": some o aviso e volta depois de 30 s.
  host.keepWaiting('p1');
  const t = Date.now();
  assert.deepEqual(host.needDecision(t), []);
  assert.deepEqual(host.needDecision(t + 29000), []);
  assert.deepEqual(host.needDecision(t + 31000).map((w) => w.id), ['p1']);
  assert.equal(g.step, step);

  // "Tirar da partida": perde as cartas e a vez passa.
  assert.equal(host.dropPlayer('p1'), true);
  assert.equal(host.game.players.find((p) => p.id === 'p1').left, true);
  assert.notEqual(engine.currentPlayer(host.game).id, 'p1');
  assert.match(host.game.log.at(-1).text, /Bia caiu e o anfitrião tirou da partida/);
  assert.equal(host.dropPlayer('p1'), false);
  assert.equal(host.dropPlayer('p0'), false, 'o anfitrião não tira a si mesmo');
});

test('conectado mas parado: aviso só depois de 45 s, e "jogar por" funciona', () => {
  memory.clear();
  const host = new HostSession({ name: 'Ana', onUpdate() {}, onStatus() {} });
  host.players.push({ id: 'p1', name: 'Bia', token: 'b' }, { id: 'p2', name: 'Caio', token: 'c' });
  host.startGame();
  clearInterval(host.tickTimer);
  const g = host.game;
  g.turn = g.players.findIndex((p) => p.id === 'p2');
  const now = Date.now();
  host.stepAt = now - 40000;
  host.awayAt.clear();
  assert.deepEqual(host.needDecision(now), []);
  host.stepAt = now - 46000;
  assert.deepEqual(host.needDecision(now).map((w) => [w.id, w.dropped]), [['p2', false]]);
  // Uma queda rápida (menos de 5 s) não conta como "caiu".
  host.awayAt.set('p2', now - 2000);
  assert.equal(host.needDecision(now)[0].dropped, false);
  assert.equal(host.forcePlay('p2'), true);
  assert.notEqual(engine.currentPlayer(host.game).id, 'p2');
});

test('o aviso de decisão não reinicia quando a conexão oscila', () => {
  memory.clear();
  const host = new HostSession({ name: 'Ana', onUpdate() {}, onStatus() {} });
  host.players.push({ id: 'p1', name: 'Bia', token: 'b' }, { id: 'p2', name: 'Caio', token: 'c' });
  host.startGame();
  clearInterval(host.tickTimer);
  host.game.turn = host.game.players.findIndex((p) => p.id === 'p1');
  const now = Date.now();
  host.stepAt = now - 31000;
  // Caiu de novo há 10 s (depois de ter voltado): o prazo conta da mesa, não da queda.
  host.awayAt.set('p1', now - 10000);
  assert.deepEqual(host.needDecision(now).map((w) => w.id), ['p1']);
});
