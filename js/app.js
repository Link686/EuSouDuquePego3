(function () {
'use strict';
// Interface. Re-renderiza a tela a cada mudança de estado.
const { ACTIONS, VARIANTS, cardTypesFor, MIN_PLAYERS, MODES, MUST_COUP_AT } = window.JogoEngine;
const {
  HostSession, ClientSession, HOST_ID, loadSavedHost, clearSavedHost, loadSavedClient, saveClient, clearSavedClient,
  REACTIONS, REACTION_MAX_CHARS,
} = window.JogoNet;
const { CHARS, face, back } = window.JogoCards;

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const $sheet = document.getElementById('sheet');
const $modal = document.getElementById('modal');
const $notice = document.getElementById('notice');
const $reactions = document.getElementById('reactions');
const $reactbar = document.getElementById('reactbar');

const ui = {
  session: null,
  lobby: null,
  view: null,
  status: { state: 'offline', message: null },
  deadline: null,
  modal: null,
  sheet: null,
  deltas: {},
  busy: false,
  lastLogN: null,
  exchangeSel: [],
  exchangeOpen: false,
  peek: null,
  lastSeq: -1,
};

// ---------- utilidades ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignora */ } },
};

let toastTimer;
function toast(msg, ok = false) {
  $toast.textContent = msg;
  $toast.classList.toggle('ok', ok);
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.hidden = true; }, 3500);
}

// Personagens da partida atual (ou do modo escolhido na sala).
const activeTypes = () => ui.view?.cardTypes ?? cardTypesFor(ui.lobby?.settings.variant);
const blockersOf = (action) => ACTIONS[action].blockedBy.filter((t) => activeTypes().includes(t));

const nameOf = (id) => ui.view?.players.find((p) => p.id === id)?.name ?? ui.lobby?.players.find((p) => p.id === id)?.name ?? '?';
const charName = (t) => CHARS[t]?.name ?? t;
const coin = (n) => `<span class="coinpill"><i class="coin"></i>${n}</span>`;

// ---------- sessões ----------

function callbacks() {
  return {
    onUpdate({ lobby, view, msLeft, gameId, host }) {
      ui.lobby = lobby;
      ui.host = host || null;
      const fresh = mergeLog(view, gameId);
      const stepChanged = !view || view.step !== ui.view?.step;
      if (stepChanged) {
        ui.exchangeSel = [];
        ui.exchangeOpen = false;
        if (ui.modal && !ui.modal.persistent) { closeModal(); if (view) toast('A situação mudou na mesa.'); }
      }
      ui.busy = false;
      ui.lobbyAt = Date.now();
      if (view && ui.session?.role === 'client' && !document.hidden) saveClient(ui.session.code, ui.session.name);
      cardSwapNotice(view, fresh);
      notifyEvents(view, fresh);
      ui.deltas = {};
      if (view && ui.view) {
        for (const p of view.players) {
          const old = ui.view.players.find((x) => x.id === p.id);
          if (old && old.coins !== p.coins) ui.deltas[p.id] = p.coins - old.coins;
        }
      }
      ui.view = view;
      ui.lastSeq = view?.seq ?? -1;
      ui.deadline = msLeft != null ? Date.now() + msLeft : null;
      render();
      if (ui.sheet === 'history') refreshHistory();
      if (ui.sheet === 'settings') openSettings();
      if (stepChanged && myTask(view)) attention();
      keepAwake(!!view && view.phase !== 'gameOver');
    },
    onStatus(st) {
      ui.status = st;
      if (st.state === 'erro' && st.message) toast(st.message);
      render();
    },
    onError(msg) {
      ui.busy = false;
      toast(msg);
      render();
    },
    onRejected(msg) {
      toast(msg);
      clearSavedClient();
      closeModal(true);
      if (ui.sheet) closeRules();
      resetToHome();
    },
    onReaction(msg) {
      showReaction(msg);
    },
  };
}

// O anfitrião manda só as jogadas novas; aqui elas são guardadas em ordem.
// Retorna as que chegaram agora (null na primeira mensagem de uma partida,
// para não repetir cenas antigas ao entrar ou reconectar).
function mergeLog(view, gameId) {
  if (!view) { ui.logs = []; ui.logGame = null; return null; }
  const first = gameId !== ui.logGame || !ui.logs;
  if (first) { ui.logs = []; ui.logGame = gameId; }
  const last = ui.logs.length ? ui.logs[ui.logs.length - 1].n : 0;
  const fresh = view.log.filter((e) => e.n > last);
  ui.logs.push(...fresh);
  if (ui.logs.length > 400) ui.logs.splice(0, ui.logs.length - 400);
  return first ? null : fresh;
}

// Mantém a tela acesa durante a partida (o celular não bloqueia enquanto espera).
let wakeLock = null;
let wantAwake = false;
async function keepAwake(on) {
  wantAwake = on;
  try {
    if (on && !wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* sem suporte ou recusado: segue normal */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wantAwake) keepAwake(true); });

function hostGame(saved = null) {
  const name = readName();
  if (!name && !saved) return;
  ui.session = new HostSession({ name, saved, ...callbacks() });
  ui.session.start();
  setUrlCode(ui.session.code);
  armBackGuard();
  ui.session.publish();
}

function joinGame(code, name, rejoin = false) {
  code = (code || '').trim().toUpperCase();
  if (code.length < 4) return toast('Digite o código da sala.');
  if (!name) return;
  ui.session = new ClientSession({ code, name, rejoin, ...callbacks() });
  saveClient(code, name);
  try { sessionStorage.setItem('esdp3.tab', JSON.stringify({ code, name })); } catch { /* ignora */ }
  ui.session.start();
  setUrlCode(code);
  armBackGuard();
  render();
}

function resetToHome() {
  ui.session = null;
  ui.lobby = null;
  ui.view = null;
  ui.host = null;
  keepAwake(false);
  ui.status = { state: 'offline', message: null };
  setUrlCode(null);
  try { history.replaceState(null, '', location.href); } catch { /* ignora */ }
  render();
}

// Sair de verdade (sem perguntar). Use askLeave() para pedir confirmação.
function leaveNow() {
  if (!ui.session) return;
  if (ui.session.role === 'host') ui.session.close();
  else { ui.session.leave(); clearSavedClient(); try { sessionStorage.removeItem('esdp3.tab'); } catch { /* ignora */ } }
  closeModal(true);
  if (ui.sheet) closeRules();
  resetToHome();
}

function askLeave() {
  if (!ui.session) return;
  const host = ui.session.role === 'host';
  const playing = ui.view && ui.view.phase !== 'gameOver';
  if (!ui.lobby) return leaveNow(); // ainda conectando: nada a perder
  ask({
    title: host ? 'Encerrar a sala?' : playing ? 'Sair da partida?' : 'Sair da sala?',
    body: host
      ? `<p>A sala fecha para <b>todos</b> os jogadores${playing ? ' e a partida em andamento acaba' : ''}.</p>`
      : playing
        ? '<p class="warn">⚠️ Se sair, você <b>perde suas cartas</b> e não volta mais para esta partida. A mesa continua sem você.</p><p class="muted small">Caiu a internet ou fechou sem querer? Não precisa sair: é só abrir o link de novo que você volta para o seu lugar.</p>'
        : '<p>Você sai da sala. Dá para entrar de novo com o código enquanto a partida não começar.</p>',
    confirm: host ? 'Encerrar sala' : 'Sair',
    cancel: 'Continuar jogando',
    danger: true,
    onYes: leaveNow,
  });
}

function setUrlCode(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('sala', code); else url.searchParams.delete('sala');
  history.replaceState(history.state, '', url);
}

// ---------- proteção contra sair sem querer ----------
// O botão "voltar" do celular/navegador cai numa entrada extra do histórico:
// em vez de sair, abrimos a confirmação.

function armBackGuard() {
  if (!ui.session || history.state?.esdpGuard) return;
  try { history.pushState({ esdpGuard: true }, '', location.href); } catch { /* ignora */ }
}

window.addEventListener('popstate', () => {
  if (!ui.session) return;
  armBackGuard();
  // Voltar fecha o que estiver aberto em cima da mesa; só depois pergunta se quer sair.
  if (reactOpen) return setReactOpen(false);
  if (ui.modal) return closeModal(true);
  if (ui.sheet) return closeRules();
  if (noticeState.open) return showNextNotice();
  askLeave();
});

// Em alguns celulares a entrada extra só "pega" depois de um toque na página.
document.addEventListener('pointerdown', armBackGuard, { capture: true });

window.addEventListener('beforeunload', (e) => {
  if (!ui.session || !ui.lobby) return;
  if (ui.session.role !== 'host' && !(ui.view && ui.view.phase !== 'gameOver')) return;
  e.preventDefault();
  e.returnValue = '';
});

function readName() {
  const el = document.getElementById('name');
  const name = (el?.value || '').trim().slice(0, 20);
  if (!name) { toast('Digite seu nome.'); el?.focus(); return null; }
  store.set('esdp3.name', name);
  return name;
}

// Envia a jogada junto com o "step" que eu estava vendo: se a mesa mudou
// enquanto isso, o anfitrião recusa em vez de aplicar na fase errada.
function send(intent) {
  if (!ui.session || ui.busy) return;
  if (intent.step === undefined) intent = { ...intent, step: ui.view?.step };
  ui.busy = true;
  const err = ui.session.send(intent);
  if (err) { ui.busy = false; toast(err); }
  render();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Alternativa para navegadores sem acesso à área de transferência.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

function shareLink() {
  const url = new URL(location.href);
  url.searchParams.set('sala', ui.lobby.code);
  return url.toString();
}

// ---------- reações ----------
// Botão flutuante + lista. Fica fora do #app para que as atualizações da mesa
// não apaguem o que a pessoa está digitando.

const REACTION_SHOW_MS = 4500;
const REACTION_MAX_VISIBLE = 4;
let reactOpen = false;

function buildReactBar() {
  $reactbar.innerHTML = `
    <div class="react-panel" id="reactPanel" hidden>
      <div class="react-grid">
        ${REACTIONS.map((r, i) => `<button type="button" class="react-pick" data-react="${i}">${esc(r)}</button>`).join('')}
      </div>
      <form class="react-form" id="reactForm" autocomplete="off">
        <input id="reactText" type="text" maxlength="${REACTION_MAX_CHARS}" enterkeyhint="send"
          placeholder="Ou escreva (até ${REACTION_MAX_CHARS} letras)" aria-label="Escrever reação">
        <button type="submit" class="primary">Enviar</button>
      </form>
    </div>
    <button type="button" class="react-fab" id="reactFab" aria-label="Reações" aria-expanded="false">💬</button>`;
}
buildReactBar();
const $reactPanel = document.getElementById('reactPanel');
const $reactFab = document.getElementById('reactFab');
const $reactText = document.getElementById('reactText');

function setReactOpen(open) {
  reactOpen = open;
  $reactPanel.hidden = !open;
  $reactFab.setAttribute('aria-expanded', String(open));
  $reactFab.classList.toggle('on', open);
  if (!open) { $reactText.value = ''; $reactText.blur(); }
}

// Mostra o botão só quando há uma sala (sala de espera ou partida).
function syncReactBar() {
  const show = !!(ui.session && ui.lobby);
  $reactbar.hidden = !show;
  if (!show && reactOpen) setReactOpen(false);
  if (!show) $reactions.replaceChildren();
}

function sendReaction(payload) {
  const s = ui.session;
  if (!s) return;
  const err = s.role === 'host' ? s.react(HOST_ID, payload) : s.react(payload);
  if (err) { toast(err); return; }
  setReactOpen(false);
}

function showReaction({ from, name, text }) {
  if (!ui.session || !ui.lobby) return;
  while ($reactions.children.length >= REACTION_MAX_VISIBLE) $reactions.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'react-bubble' + (from === ui.session.playerId ? ' mine' : '');
  const who = document.createElement('b');
  who.textContent = from === ui.session.playerId ? 'Você' : name;
  const body = document.createElement('span');
  body.textContent = text;
  el.append(who, body);
  $reactions.append(el);
  setTimeout(() => el.classList.add('out'), REACTION_SHOW_MS);
  setTimeout(() => el.remove(), REACTION_SHOW_MS + 400);
}

$reactFab.addEventListener('click', () => {
  setReactOpen(!reactOpen);
});
$reactPanel.addEventListener('click', (e) => {
  const pick = e.target.closest('[data-react]');
  if (pick) sendReaction({ preset: Number(pick.dataset.react) });
});
document.getElementById('reactForm').addEventListener('submit', (e) => {
  e.preventDefault();
  sendReaction({ text: $reactText.value });
});
// Toque fora da lista fecha.
document.addEventListener('pointerdown', (e) => {
  if (reactOpen && !$reactbar.contains(e.target)) setReactOpen(false);
});

// ---------- telas ----------

function render() {
  document.body.classList.toggle('in-game', !!(ui.session && ui.lobby && ui.view));
  syncReactBar();
  if (!ui.view) document.title = 'EuSouDuquePego3';
  if (!ui.session) return renderHome();
  if (!ui.lobby) return renderConnecting();
  if (!ui.view) return renderLobby();
  return renderGame();
}

function rulesButton(label = 'Cartas e regras') {
  return `<button class="ghost rules-btn" data-do="rules" aria-label="Ver cartas e regras">📖 ${label}</button>`;
}

function renderConnecting() {
  const st = ui.status;
  $app.innerHTML = `
    <h1 class="logo" aria-label="EuSouDuquePego3"><span>EuSou</span><span class="logo-duque">Duque</span><span>Pego<b>3</b></span></h1>
    <div class="panel stack">
      ${st.state === 'aguardando' ? `<h2>⏳ Quase lá</h2><p>${esc(st.message)}</p>
        <p class="muted small">O anfitrião pode colocar você no lugar de um jogador que caiu.</p>`
        : `<p>${st.state === 'erro' ? esc(st.message) : 'Conectando à sala…'}</p>
      ${(st.state === 'lento' || st.state === 'reconectando') && st.message ? `<p class="muted small">${esc(st.message)}</p>` : ''}`}
      <button class="block" data-do="leaveNow">${st.state === 'aguardando' ? 'Desistir' : 'Voltar'}</button>
    </div>`;
}

function renderHome() {
  const params = new URLSearchParams(location.search);
  const code = params.get('sala') || '';
  const saved = loadSavedHost();
  const savedClient = (() => { const c = loadSavedClient(); return c && c.code !== saved?.code ? c : null; })();
  const name = store.get('esdp3.name') || '';
  $app.innerHTML = `
    <div class="hero">
      <div class="hero-cards">${['assassino', 'duque', 'condessa'].map((t) => face(t, { size: 'sm', detail: false })).join('')}</div>
      <h1 class="logo" aria-label="EuSouDuquePego3"><span>EuSou</span><span class="logo-duque">Duque</span><span>Pego<b>3</b></span></h1>
      <p class="muted">Blefe, intriga e influência. De 2 a 15 jogadores, cada um no seu celular.</p>
      ${rulesButton()}
    </div>
    ${savedClient ? `
    <div class="panel stack urgent">
      <h2>Voltar para a partida</h2>
      <p class="muted small">Você estava na sala <b>${esc(savedClient.code)}</b> como <b>${esc(savedClient.name)}</b>.</p>
      <button class="primary block" data-do="rejoin">Voltar para a sala ${esc(savedClient.code)}</button>
      <button class="ghost block small" data-do="forgetClient">Não quero voltar</button>
    </div>` : ''}
    <div class="panel stack">
      <div>
        <label for="name">Seu nome</label>
        <input id="name" maxlength="20" autocomplete="nickname" value="${esc(name)}" placeholder="Como os outros vão te ver">
      </div>
    </div>
    <div class="panel stack">
      <h2>Entrar em uma sala</h2>
      <input id="code" class="code" maxlength="6" placeholder="CÓDIGO" value="${esc(code)}" autocomplete="off">
      <button class="primary block" data-do="join">Entrar</button>
    </div>
    <div class="panel stack">
      <h2>Ser o anfitrião</h2>
      <p class="muted small">Seu navegador controla a partida. Mantenha esta aba aberta até o fim do jogo.</p>
      <button class="block ${code ? '' : 'primary'}" data-do="host">Criar sala</button>
      ${saved ? `
        <button class="block" data-do="resume">Retomar sala ${esc(saved.code)}${saved.game ? ' (partida em andamento)' : ''}</button>
        <button class="ghost block small" data-do="forget">Descartar sala salva</button>` : ''}
    </div>
    <p class="disclaimer">Projeto de fã, gratuito e não oficial, inspirado em um jogo de cartas de blefe. Não tem afiliação com os detentores da marca Coup nem com suas editoras. Se você gosta, compre o jogo original!</p>`;
  if (code) document.getElementById(name ? 'code' : 'name').focus();
}

function renderLobby() {
  const l = ui.lobby;
  const isHost = ui.session.role === 'host';
  const mode = MODES[l.settings.mode] || MODES.classico;
  const tooMany = l.players.length > mode.max;
  const enough = l.players.length >= MIN_PLAYERS && !tooMany;
  $app.innerHTML = `
    ${topbar()}
    <div class="panel stack">
      <p class="muted small center">Código da sala</p>
      <div class="big-code">${esc(l.code)}</div>
      <p class="muted small center">Mande o link no grupo para o pessoal entrar:</p>
      <div class="share-row">
        <button class="primary" data-do="copyLink">📋 Copiar link da sala</button>
        <button class="whatsapp" data-do="whatsapp">WhatsApp</button>
        <button data-do="share">Compartilhar…</button>
      </div>
      <div class="linkbox">${esc(shareLink())}</div>
      ${location.protocol === 'file:' ? '<p class="muted small">⚠️ Você abriu o jogo direto do arquivo, então este link só funciona neste computador. Depois de publicar no GitHub Pages, o link funciona para todos.</p>' : ''}
      <p class="muted small">📶 Alguém não consegue entrar estando no mesmo Wi-Fi? Peça para essa pessoa usar os dados móveis (alguns roteadores bloqueiam a ligação entre aparelhos).</p>
    </div>
    <div class="panel">
      <h2>Jogadores (${l.players.length}/${mode.max})</h2>
      <ul class="list">
        ${l.players.map((p) => `
          <li>
            ${avatar(p.id, p.name)}
            <span class="dot ${p.connected ? '' : 'off'}"></span>
            <span class="grow">${esc(p.name)}${p.id === l.hostId ? ' <span class="muted small">(anfitrião)</span>' : ''}${p.id === ui.session.playerId ? ' <span class="muted small">(você)</span>' : ''}</span>
            ${isHost && p.id !== HOST_ID ? `<button class="ghost small" data-do="kick" data-id="${p.id}">Expulsar</button>` : ''}
          </li>`).join('')}
      </ul>
    </div>
    ${isHost ? `
      <div class="panel stack">
        <div>
          <label for="mode">Modo de jogo</label>
          <select id="mode" data-change="mode">
            <option value="classico" ${l.settings.mode !== 'festa' ? 'selected' : ''}>Clássico · 2 a 10 jogadores</option>
            <option value="festa" ${l.settings.mode === 'festa' ? 'selected' : ''}>Festa · até 15 jogadores</option>
          </select>
          <p class="muted small" style="margin-top:6px">${l.settings.mode === 'festa'
            ? 'Regra da casa: com 11–12 jogadores há 6 cópias de cada carta, com 13–15 há 7. Com tanta gente, vale ligar o tempo para responder.'
            : 'Regras oficiais: 3 cópias de cada carta (4 com 7–8 jogadores, 5 com 9–10).'}</p>
        </div>
        <div>
          <label for="variant">Personagens</label>
          <select id="variant" data-change="variant">
            <option value="classico" ${l.settings.variant !== 'inquisidor' ? 'selected' : ''}>Clássico · com Embaixador</option>
            <option value="inquisidor" ${l.settings.variant === 'inquisidor' ? 'selected' : ''}>Inquisidor · no lugar do Embaixador</option>
          </select>
          <p class="muted small" style="margin-top:6px">${l.settings.variant === 'inquisidor'
            ? '🔍 O Inquisidor troca 1 carta com o baralho ou examina uma carta de outro jogador (e pode mandá-lo trocar). Também bloqueia Extorsão.'
            : 'O Embaixador compra 2 cartas do baralho e escolhe com quais fica. Também bloqueia Extorsão.'}</p>
        </div>
        <div>
          <label for="timer">Tempo para responder (duvidar/bloquear)</label>
          <select id="timer" data-change="timer">
            ${[[0, 'Sem limite'], [10, '10 segundos'], [15, '15 segundos'], [20, '20 segundos'], [30, '30 segundos']]
              .map(([v, t]) => `<option value="${v}" ${l.settings.responseSeconds === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <p class="muted small" style="margin-top:6px">Quem não responder a tempo deixa passar automaticamente.</p>
        </div>
        <button class="primary block" data-do="start" ${enough ? '' : 'disabled'}>
          ${enough ? 'Começar partida' : tooMany ? `Muitos jogadores para o modo ${mode.name}` : `Aguardando jogadores (mín. ${MIN_PLAYERS})`}
        </button>
      </div>` : `
      <div class="panel"><p class="muted">Aguardando o anfitrião começar a partida…</p>
      <p class="muted small">Modo ${mode.name}${l.settings.variant === 'inquisidor' ? ' · com Inquisidor 🔍' : ''}</p>
      ${l.settings.responseSeconds ? `<p class="muted small">Tempo para responder: ${l.settings.responseSeconds}s</p>` : ''}</div>`}`;
}

function topbar() {
  const st = ui.status.state;
  const label = { online: 'Conectado', conectando: 'Conectando…', reconectando: 'Reconectando…', lento: 'Conexão lenta…', aguardando: 'Aguardando…', erro: 'Erro de conexão', offline: 'Offline' }[st] || st;
  return `<div class="topbar">
    <span>Sala <b>${esc(ui.lobby.code)}</b>${ui.view ? ` · Turno ${ui.view.turnNumber}` : ''}
      <span class="dot ${st === 'online' ? '' : 'off'}" title="${label}"></span></span>
    <span class="topbar-btns">
      ${ui.view ? '<button class="ghost rules-btn" data-do="history" aria-label="Histórico da partida">📜 Histórico</button>' : ''}
      ${rulesButton('Cartas')}
      <button class="ghost rules-btn icon-btn" data-do="settings" aria-label="Configurações e sair">⚙️</button>
    </span>
  </div>`;
}

// ---------- partida ----------

const art = (t) => CHARS[t].article;
const claimText = (t) => `Sou ${art(t)} ${CHARS[t].name}`;

// O que EU preciso fazer agora (null = nada).
function myTask(v) {
  if (!v || v.phase === 'gameOver') return null;
  const o = v.options;
  const pd = v.pending;
  if (o.actions) return 'Sua vez! Escolha uma ação';
  if (o.reveal) return 'Escolha uma carta para perder';
  if (o.exchange) return 'Escolha com quais cartas ficar';
  if (o.examineShow) return `${nameOf(pd.actor)} (Inquisidor) quer ver uma carta sua`;
  if (o.examineDecide) return `Decida: ${nameOf(o.examineDecide.target)} fica com a carta ou troca?`;
  if (o.respond) {
    if (v.phase === 'challengeAction' && o.respond.early) return `Você é o alvo! ${nameOf(pd.actor)} diz: “${claimText(ACTIONS[pd.action].claim)}”`;
    if (v.phase === 'challengeAction') return `${nameOf(pd.actor)} diz: “${claimText(ACTIONS[pd.action].claim)}”. Você acredita?`;
    if (v.phase === 'challengeBlock') return `${nameOf(pd.blocker)} bloqueou. Você acredita?`;
    if (v.phase === 'block') return pd.target === v.you ? 'Você é o alvo! Vai bloquear?' : 'Quer bloquear?';
  }
  return null;
}

// Texto + carta declarada, para todos saberem o que está acontecendo.
function situation(v) {
  const pd = v.pending;
  const action = pd ? ACTIONS[pd.action] : null;
  const actor = pd ? `<b>${esc(nameOf(pd.actor))}</b>` : '';
  const target = pd?.target ? ` em <b>${esc(nameOf(pd.target))}</b>` : '';
  const waitIds = [...(pd?.waitingFor || []), ...(pd?.loser ? [pd.loser] : []), ...(v.phase === 'exchange' || v.phase === 'examineDecide' ? [pd.actor] : []), ...(v.phase === 'examineChoose' ? [pd.target] : []), ...(v.phase === 'action' ? [v.turn] : [])];
  const away = waitIds.filter((id) => id !== v.you && !connected(id));
  const awayNote = away.length ? `<p class="muted small">📴 ${away.map((id) => esc(nameOf(id))).join(', ')} caiu. A mesa espera voltar${ui.session.role === 'host'
    ? `; se demorar mais de ${Math.round((ui.lobby?.awayGraceMs ?? 30000) / 1000)}s, você decide se espera ou tira da partida`
    : ', e o anfitrião decide se espera ou tira da partida'}.</p>` : '';
  const waiting = (pd?.waitingFor?.length ? `<p class="muted small">Aguardando: ${pd.waitingFor.map((id) => esc(id === v.you ? 'você' : nameOf(id))).join(', ')}</p>` : '') + awayNote;
  const claimLine = (who, type, what) => `${who} diz: <span class="claim">“${claimText(type)}”</span> ${what}`;

  switch (v.phase) {
    case 'action':
      return { card: null, html: `<p>${v.turn === v.you ? '<b>Sua vez</b> de' : `Vez de <b>${esc(nameOf(v.turn))}</b>`} escolher uma ação.</p>${awayNote}` };
    case 'challengeAction':
      return {
        card: action.claim,
        html: `<p>${claimLine(actor, action.claim, `e quer <b>${action.name}</b>${target}.`)}</p><p class="muted small">Alguém duvida?</p>${pd.myPreBlock ? `<p class="early-note">🛡 Você já declarou bloqueio com ${art(pd.myPreBlock)} ${charName(pd.myPreBlock)}. Ele entra sozinho se a ação seguir.</p>` : ''}${waiting}`,
      };
    case 'block':
      return {
        card: action.claim,
        html: `<p>${actor} vai usar <b>${action.name}</b>${target}.</p>
          <p class="muted small">${blockersOf(pd.action).map(charName).join(' ou ')} pode bloquear${action.anyoneCanBlock ? ' (qualquer jogador)' : ''}.</p>${waiting}`,
      };
    case 'challengeBlock':
      return {
        card: pd.blockClaim,
        html: `<p>${claimLine(`<b>${esc(nameOf(pd.blocker))}</b>`, pd.blockClaim, `e bloqueia <b>${action.name}</b> de ${actor}.`)}</p><p class="muted small">Alguém duvida do bloqueio?</p>${waiting}`,
      };
    case 'loseInfluence':
      return { card: null, html: `<p><b>${esc(nameOf(pd.loser))}</b> vai perder uma influência (${esc(pd.lossReason)}).</p>${awayNote}` };
    case 'exchange':
      return { card: action.claim, html: `<p>${actor} está escolhendo cartas com ${art(action.claim)} ${charName(action.claim)}.</p>${awayNote}` };
    case 'examineChoose':
      return { card: 'inquisidor', html: `<p><b>${esc(nameOf(pd.target))}</b> está escolhendo qual carta mostrar para ${actor} (Inquisidor).</p>${awayNote}` };
    case 'examineDecide':
      return { card: 'inquisidor', html: `<p>${actor} está vendo, em segredo, uma carta de <b>${esc(nameOf(pd.target))}</b> e decide se ela fica ou é trocada.</p>${awayNote}` };
    case 'gameOver':
      return { card: null, html: `<p>🏆 <b>${esc(nameOf(v.winner))}</b> venceu a partida!</p>` };
  }
  return { card: null, html: '' };
}

// Próximo jogador vivo depois de quem está na vez.
function nextPlayerId(v) {
  const i = v.players.findIndex((p) => p.id === v.turn);
  for (let k = 1; k < v.players.length; k++) {
    const p = v.players[(i + k) % v.players.length];
    if (p.alive) return p.id;
  }
  return null;
}

// Cor fixa por jogador (ajuda a reconhecer cada um em mesas grandes).
const PLAYER_COLORS = ['#e2bd6b', '#6aa9e0', '#e07a6a', '#7bc98f', '#b48be0', '#e0a35a', '#5fc6c0', '#e086b8', '#a8b85c', '#9aa3b5'];
function playerColor(id) {
  const list = ui.view?.players ?? ui.lobby?.players ?? [];
  const i = Math.max(0, list.findIndex((p) => p.id === id));
  return PLAYER_COLORS[i % PLAYER_COLORS.length];
}
const avatar = (id, name) => `<span class="avatar" style="--pc:${playerColor(id)}">${esc((name || '?').trim().charAt(0).toUpperCase())}</span>`;

function seat(v, p, nextId) {
  const pd = v.pending;
  const isMe = p.id === v.you;
  const live = v.phase !== 'gameOver';
  let tag = '';
  if (p.left) tag = 'saiu';
  else if (!p.alive) tag = 'eliminado';
  else if (!connected(p.id)) tag = 'desconectado';
  else if (live && p.id === v.turn) tag = 'na vez';
  else if (pd?.waitingFor?.includes(p.id) || pd?.loser === p.id
    || (v.phase === 'examineChoose' && pd.target === p.id) || (v.phase === 'examineDecide' && pd.actor === p.id)) tag = 'pensando…';
  else if (live && p.id === nextId) tag = 'próximo';
  const targeted = live && pd?.target === p.id && v.phase !== 'action';
  const delta = ui.deltas[p.id];
  const shown = isMe ? `${p.name} (você)` : p.name;
  return `<div class="seat ${live && p.id === v.turn ? 'turn' : ''} ${p.alive ? '' : 'out'} ${isMe ? 'me' : ''} ${targeted ? 'targeted' : ''}" style="--pc:${playerColor(p.id)}">
    <div class="seat-name ${shown.length > 11 ? 'long' : ''}" title="${esc(shown)}">${esc(shown)}</div>
    <span class="seat-coins">${coin(p.coins)}${deltaHtml(delta)}</span>
    <div class="seat-cards">${p.cards.map((c) => (c.revealed ? face(c.type, { size: 'xs', dead: true }) : back('xs'))).join('')}</div>
    ${targeted ? '<span class="seat-target" title="Alvo">🎯</span>' : ''}
    ${tag ? `<div class="seat-tag tag-${tag.replace(/[^a-z]/g, '')}">${tag}</div>` : ''}
  </div>`;
}

const deltaHtml = (d) => (d ? `<span class="delta ${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d)}</span>` : '');

// Carta da minha mão: virada para baixo, aparece só enquanto segura.
function myCard(c, i) {
  if (c.revealed) return `<div class="handcard">${face(c.type, { size: 'md', dead: true })}</div>`;
  return `<div class="handcard flip ${ui.peek === i ? 'peek' : ''}" data-peek="${i}" tabindex="0" aria-label="Sua carta ${i + 1}. Segure para ver.">
    <div class="flip-inner">
      <div class="flip-side flip-back">${back('md')}</div>
      <div class="flip-side flip-front">${face(c.type, { size: 'md' })}</div>
    </div>
  </div>`;
}

// Minha mão flutuando na parte de baixo da tela, em leque.
function floatingHand(v, me) {
  const n = me.cards.length;
  return `<div class="myhand" aria-label="Suas cartas">
    <div class="fan">
      ${me.cards.map((c, i) => `<div class="fan-card ${ui.peek === i ? 'up' : ''}" style="--i:${i};--n:${n}">${myCard(c, i)}</div>`).join('')}
    </div>
    <div class="myhand-plate">
      ${avatar(me.id, me.name)}<b>${esc(me.name)}</b><span class="plate-coins">${coin(me.coins)}${deltaHtml(ui.deltas[me.id])}</span>
      <span class="muted small">${me.alive ? '· segure para espiar' : '· eliminado'}</span>
    </div>
  </div>`;
}

function renderGame() {
  const v = ui.view;
  const me = v.players.find((p) => p.id === v.you);
  const sit = situation(v);
  const task = myTask(v);
  const showTimer = ui.deadline && v.pending?.waitingFor?.length;
  const nextId = nextPlayerId(v);
  const crowd = v.players.length > 6 ? 'crowd' : '';
  document.title = task ? '⚡ Sua vez · EuSouDuquePego3' : 'EuSouDuquePego3';

  $app.innerHTML = `
    ${topbar()}
    ${task ? `<button class="callout" data-do="gotoTask">
        <span class="callout-icon">⚡</span><span class="grow">${esc(task)}</span>
        ${showTimer ? '<span class="timer" data-timer></span>' : '<span aria-hidden="true">↓</span>'}
      </button>` : ''}
    ${connectionStrip()}
    ${hostPanel(v)}

    <div class="table-head">
      <span class="muted small">Ordem dos turnos →</span>
      <span class="muted small">Baralho: ${v.deckCount} cartas</span>
    </div>
    <div class="table ${crowd}">
      ${v.players.map((p) => seat(v, p, nextId)).join('')}
    </div>

    <div class="panel banner ${sit.card ? 'with-card' : ''}">
      ${sit.card ? face(sit.card, { size: 'xs' }) : ''}
      <div class="grow">${sit.html}${showTimer && !task ? '<p class="small">Tempo: <span class="timer" data-timer></span></p>' : ''}</div>
    </div>

    ${promptPanel(v, me)}
    ${floatingHand(v, me)}`;
  tickTimer();
}

// Aviso quando o MEU aparelho perdeu a ligação com o anfitrião.
function connectionStrip() {
  const st = ui.status.state;
  if (ui.session.role === 'host' || st === 'online') return '';
  return `<div class="netstrip">📡 Reconectando com o anfitrião… Pode esperar aqui, você volta para o mesmo lugar.</div>`;
}

// Só para o anfitrião: pedidos de entrada e "jogar por alguém" travado.
let hostRenderTimer;
function hostPanel(v) {
  const h = ui.host;
  if (ui.session.role !== 'host' || !h) return '';
  let html = '';
  const seats = v.players.filter((p) => p.id !== HOST_ID && !p.left);
  for (const r of h.requests) {
    html += `<div class="panel stack urgent hostreq">
      <h2>📥 ${esc(r.name)} quer entrar</h2>
      <p class="muted small">A partida já começou. Se for alguém que caiu e trocou de celular/navegador, coloque no lugar dessa pessoa. Quem estiver no lugar agora perde a ligação.</p>
      <div class="seat-picks">${seats.map((p) => `
        <button class="${connected(p.id) ? '' : 'primary'}" data-do="reqAccept" data-req="${r.id}" data-id="${p.id}">
          No lugar de ${esc(p.name)}<span class="small">${connected(p.id) ? ' · conectado' : ' · caiu'}${p.alive ? '' : ' · eliminado'}</span>
        </button>`).join('')}</div>
      <button class="ghost block" data-do="reqDeny" data-req="${r.id}">Recusar</button>
    </div>`;
  }
  // Mesa parada esperando alguém: passado o tempo, o anfitrião decide.
  // O jogo nunca joga nem tira ninguém sozinho.
  clearTimeout(hostRenderTimer);
  if (v.phase !== 'gameOver' && h.waiting?.length) {
    const now = Date.now();
    const ready = h.waiting.filter((w) => now >= w.decideAt);
    const next = Math.min(...h.waiting.filter((w) => now < w.decideAt).map((w) => w.decideAt));
    if (Number.isFinite(next)) hostRenderTimer = setTimeout(() => { if (ui.view && ui.session?.role === 'host') render(); }, next - now + 200);
    for (const w of ready) {
      const n = esc(nameOf(w.id));
      html += `<div class="panel stack urgent hostdecide">
        <h2>${w.dropped ? `📴 ${n} caiu` : `⏱ ${n} não está jogando`}</h2>
        <p class="small">${w.dropped
          ? `A mesa está esperando ${n} voltar. Você decide: esperar mais um pouco ou tirar da partida para o jogo continuar.`
          : `A mesa está esperando ${n} há um tempo. Se a pessoa travou, você pode jogar por ela desta vez ou tirar da partida.`}</p>
        <div class="seat-picks">
          <button class="primary" data-do="keepWaiting" data-id="${w.id}">⏳ Esperar mais</button>
          <button class="danger" data-do="dropPlayer" data-id="${w.id}">🚪 Tirar da partida</button>
        </div>
        <button class="ghost block small" data-do="forcePlay" data-id="${w.id}">⏩ Só desta vez, jogar por ${n}</button>
      </div>`;
    }
    notifyDecisions(ready.map((w) => w.id));
  } else notifyDecisions([]);
  return html;
}

// Avisa (uma vez) quando aparece alguém novo esperando decisão do anfitrião.
let decisionsSeen = '';
function notifyDecisions(ids) {
  const key = ids.join(',');
  if (key === decisionsSeen) return;
  const fresh = ids.filter((id) => !decisionsSeen.split(',').includes(id));
  decisionsSeen = key;
  if (!fresh.length) return;
  toast(`A mesa precisa da sua decisão sobre ${fresh.map(nameOf).join(', ')}.`, true);
  try { navigator.vibrate?.([120, 80, 120]); } catch { /* ignora */ }
}

function connected(id) {
  return ui.lobby?.players.find((p) => p.id === id)?.connected ?? true;
}

const GENERAL = {
  renda: { gain: '+1', note: '+1 · ninguém bloqueia' },
  ajuda: { gain: '+2', note: '+2 · o Duque bloqueia' },
  golpe: { gain: '−7', note: 'paga 7 · sem defesa' },
};

const ACTION_SHORT = { trocarInq: 'troca 1 carta', examinar: 'espia 1 carta' };

// Toda ação vira uma carta: as livres (de todos) e as de personagem (blefáveis).
function actionCard(a, me) {
  const type = a.claim || a.id;
  const forced = a.id === 'golpe' && me.coins >= MUST_COUP_AT;
  const sub = forced ? 'obrigatório!' : a.reason ? esc(a.reason) : a.claim ? (ACTION_SHORT[a.id] || CHARS[a.claim].short) : GENERAL[a.id].note;
  return `<button class="cardbtn ${forced ? 'forced' : ''}" data-do="act" data-id="${a.id}" ${a.enabled ? '' : 'disabled'}>
    ${face(type, { size: 'sm', detail: false })}
    <span class="cardbtn-label">${a.name}</span>
    <span class="cardbtn-sub">${sub}</span>
  </button>`;
}

// Painel com o que EU posso fazer agora.
function promptPanel(v, me) {
  const o = v.options;
  const busy = ui.busy ? 'busy' : '';

  if (v.phase === 'gameOver') {
    return `<div class="panel stack center">
      <h2>${v.winner === me.id ? 'Você venceu! 🎉' : `${esc(nameOf(v.winner))} venceu.`}</h2>
      ${ui.session.role === 'host' ? '<button class="primary block" data-do="lobby">Nova partida com a mesma sala</button>' : '<p class="muted">Aguardando o anfitrião iniciar outra partida…</p>'}
    </div>`;
  }

  if (o.actions) {
    const chars = o.actions.filter((a) => a.claim);
    const general = o.actions.filter((a) => !a.claim);
    return `<div class="panel urgent ${busy}" id="task">
      <h2>Sua vez</h2>
      <div class="action-group">
        <div class="group-head"><b>Ações livres</b><span>qualquer um usa · ninguém pode duvidar</span></div>
        <div class="char-actions">${general.map((a) => actionCard(a, me)).join('')}</div>
      </div>
      <div class="action-group">
        <div class="group-head"><b>Ações de personagem</b><span>diga quem você é · pode ser blefe!</span></div>
        <div class="char-actions">${chars.map((a) => actionCard(a, me)).join('')}</div>
      </div>
    </div>`;
  }

  if (o.respond) {
    const pd = v.pending;
    const blockCards = o.respond.blockCards;
    const early = o.respond.early;
    const claim = v.phase === 'challengeAction' ? ACTIONS[pd.action].claim : null;
    const passLabel = v.phase === 'block' ? 'Não bloquear'
      : v.phase === 'challengeBlock' ? 'Aceitar o bloqueio'
      : early ? 'Não duvido (decido o bloqueio depois)' : 'Deixar passar';
    return `<div class="panel stack urgent ${busy}" id="task">
      <h2>${early || (v.phase === 'block' && pd.target === me.id) ? 'Você é o alvo!' : v.phase === 'block' ? 'Quer bloquear?' : 'Você acredita?'}</h2>
      ${early ? `<p class="muted small">${esc(nameOf(pd.actor))} diz ser ${art(claim)} ${charName(claim)} e quer <b>${ACTIONS[pd.action].name}</b> você. Escolha uma opção:</p>` : ''}
      ${o.respond.canChallenge ? `<button class="danger block big" data-do="challenge">Duvido!${early ? ` <span class="small">(não é ${art(claim)} ${charName(claim)})</span>` : ''}</button>` : ''}
      ${blockCards.length ? `
        <p class="muted small">${early ? 'Ou bloqueie direto dizendo ser:' : 'Bloquear dizendo ser:'}</p>
        <div class="char-actions">${blockCards.map((c) => `
          <button class="cardbtn" data-do="block" data-card="${c}">
            ${face(c, { size: 'sm', detail: false })}
            <span class="cardbtn-label">Bloquear</span>
          </button>`).join('')}</div>
        ${early ? '<p class="muted small">Pela regra, os outros ainda podem duvidar da ação primeiro. Se ninguém derrubar a ação, seu bloqueio entra sozinho.</p>' : ''}` : ''}
      <button class="block" data-do="pass">${passLabel}</button>
    </div>`;
  }

  if (o.reveal) {
    return `<div class="panel stack urgent ${busy}" id="task">
      <h2>Você perde uma influência</h2>
      <p class="muted small">Escolha qual carta revelar. Segure para espiar.</p>
      <div class="hand">${o.reveal.map((i) => `
        <div class="pick">${myCard(me.cards[i], i)}<button class="danger block" data-do="reveal" data-index="${i}">Revelar esta</button></div>`).join('')}</div>
    </div>`;
  }

  if (o.examineShow) {
    const who = esc(nameOf(v.pending.actor));
    return `<div class="panel stack urgent ${busy}" id="task">
      <h2>🔍 O Inquisidor quer ver uma carta</h2>
      <p class="muted small">Escolha qual carta mostrar. Só ${who} vai ver. Depois ${who} decide se você fica com ela ou troca por outra do baralho. Segure para espiar.</p>
      <div class="hand">${o.examineShow.map((i) => `
        <div class="pick">${myCard(me.cards[i], i)}<button class="primary block" data-do="exshow" data-index="${i}">Mostrar esta</button></div>`).join('')}</div>
    </div>`;
  }

  if (o.examineDecide) {
    const who = esc(nameOf(o.examineDecide.target));
    if (!ui.exchangeOpen) {
      return `<div class="panel stack urgent" id="task">
        <h2>🔍 ${who} mostrou uma carta</h2>
        <p class="muted small">Só você pode ver. Proteja a tela antes de abrir.</p>
        <button class="primary block" data-do="exopen">Ver carta</button>
      </div>`;
    }
    return `<div class="panel stack urgent ${busy}" id="task">
      <h2>Carta de ${who}</h2>
      <div class="examined">${face(o.examineDecide.card, { size: 'sm' })}</div>
      <p class="muted small">Se mandar trocar, ${who} devolve esta carta ao baralho, embaralha e compra outra (que você não vê).</p>
      <button class="primary block" data-do="exdecide" data-swap="1">Mandar trocar</button>
      <button class="block" data-do="exdecide" data-swap="0">Deixar ficar com ela</button>
    </div>`;
  }

  if (o.exchange) {
    const { options, keep } = o.exchange;
    const drawn = options.length - keep;
    const who = o.exchange.action === 'trocarInq' ? 'Inquisidor' : 'Embaixador';
    if (!ui.exchangeOpen) {
      return `<div class="panel stack urgent" id="task">
        <h2>${who}: troca de carta${drawn > 1 ? 's' : ''}</h2>
        <p class="muted small">Você comprou ${drawn === 1 ? '1 carta' : `${drawn} cartas`}. Proteja a tela antes de abrir.</p>
        <button class="primary block" data-do="exopen">Ver cartas</button>
      </div>`;
    }
    const n = ui.exchangeSel.length;
    return `<div class="panel stack urgent ${busy}" id="task">
      <h2>Fique com ${keep} carta${keep > 1 ? 's' : ''}</h2>
      <div class="exchange">${options.map((t, i) => `
        <button class="cardpick ${ui.exchangeSel.includes(i) ? 'selected' : ''}" data-do="exsel" data-index="${i}" aria-pressed="${ui.exchangeSel.includes(i)}">
          ${face(t, { size: 'sm' })}
        </button>`).join('')}</div>
      <button class="primary block" data-do="exconfirm" ${n === keep ? '' : 'disabled'}>Confirmar (${n}/${keep})</button>
    </div>`;
  }

  return '';
}

let timerInterval;
function tickTimer() {
  clearInterval(timerInterval);
  const els = document.querySelectorAll('[data-timer]');
  if (!els.length || !ui.deadline) return;
  const update = () => {
    const left = Math.max(0, Math.ceil((ui.deadline - Date.now()) / 1000));
    els.forEach((el) => { el.textContent = `${left}s`; el.classList.toggle('low', left <= 5); });
  };
  update();
  timerInterval = setInterval(update, 250);
}

// Chama atenção quando surge algo para eu fazer.
function attention() {
  try { navigator.vibrate?.([120, 60, 120]); } catch { /* ignora */ }
  const el = document.getElementById('task');
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.top > window.innerHeight * 0.6) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- confirmação de jogadas ----------

const ACTION_INFO = {
  renda: { what: () => 'Você pega 1 moeda do tesouro.', note: () => 'Ninguém pode bloquear nem duvidar.' },
  ajuda: { what: () => 'Você pega 2 moedas do tesouro.', note: () => 'Qualquer jogador pode dizer que é o Duque e bloquear.' },
  golpe: { what: (t) => `Você paga 7 moedas e ${t} perde uma influência.`, note: () => 'Ninguém pode bloquear nem duvidar.' },
  taxar: { what: () => 'Você diz que é o Duque e pega 3 moedas do tesouro.', note: () => 'Ninguém pode bloquear, mas podem duvidar.' },
  assassinar: { what: (t) => `Você diz que é o Assassino, paga 3 moedas e ${t} perde uma influência.`, note: (t) => `${cap(t)} pode bloquear dizendo ser a Condessa (aí as 3 moedas não voltam).` },
  extorquir: { what: (t) => `Você diz que é o Capitão e pega até 2 moedas ${t === 'o alvo' ? 'do alvo' : `de ${t}`}.`, note: (t) => `${cap(t)} pode bloquear dizendo ser ${blockersOf('extorquir').map((c) => `${art(c)} ${charName(c)}`).join(' ou ')}.` },
  trocar: { what: () => 'Você diz que é o Embaixador, compra 2 cartas do baralho, escolhe com quais fica e devolve 2.', note: () => 'Ninguém pode bloquear, mas podem duvidar.' },
  trocarInq: { what: () => 'Você diz que é o Inquisidor, compra 1 carta do baralho e pode trocá-la por uma das suas.', note: () => 'Ninguém pode bloquear, mas podem duvidar.' },
  examinar: { what: (t) => `Você diz que é o Inquisidor: ${t} te mostra uma carta (só você vê) e você decide se ${t} fica com ela ou troca por outra do baralho.`, note: () => 'Ninguém pode bloquear, mas podem duvidar.' },
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function openModal(m) {
  ui.modal = { ...m, step: ui.view?.step };
  renderModal();
}

// Pergunta genérica de confirmação (não fecha quando a mesa muda).
function ask({ title, body, confirm = 'Confirmar', cancel = 'Cancelar', danger = false, onYes }) {
  ui.modal = { kind: 'confirm', persistent: true, title, body, confirm, cancel, danger, onYes };
  renderModal();
}

function closeModal(force = false) {
  if (!ui.modal) return;
  if (ui.modal.persistent && !force) return;
  ui.modal = null;
  $modal.hidden = true;
  $modal.innerHTML = '';
}

function renderModal() {
  const m = ui.modal;
  if (!m) return closeModal();
  const v = ui.view;
  const pd = v.pending;
  let cardHtml = '';
  let title = '';
  let subtitle = '';
  let body = '';
  let extra = '';
  let confirm = 'Confirmar';
  let ready = true;
  let danger = false;
  let cancel = 'Cancelar';

  if (m.kind === 'confirm') {
    title = m.title;
    body = m.body;
    confirm = m.confirm;
    cancel = m.cancel;
    danger = m.danger;
  }

  if (m.kind === 'action') {
    const a = v.options.actions.find((x) => x.id === m.id);
    const def = ACTIONS[m.id];
    const tName = m.target ? nameOf(m.target) : 'o alvo';
    const info = ACTION_INFO[m.id];
    if (def.claim) {
      cardHtml = face(def.claim, { size: 'sm', detail: false });
      title = claimText(def.claim);
      subtitle = `${def.name}${def.cost ? ` · paga ${def.cost}` : ''}`;
    } else {
      cardHtml = face(m.id, { size: 'sm', detail: false });
      title = def.name;
      subtitle = `Ação livre${def.cost ? ` · paga ${def.cost}` : ''}`;
    }
    body = `<p>${esc(info.what(tName))}</p><p class="muted">${esc(info.note(tName))}</p>`;
    if (def.claim) {
      body += `<p class="warn">⚠️ Se alguém duvidar e você não tiver ${art(def.claim)} ${charName(def.claim)}, você perde uma influência${m.id === 'assassinar' ? ' (e as 3 moedas voltam)' : ''}.</p>
        <p class="good">✅ Se tiver, quem duvidou é que perde.</p>`;
    }
    if (def.needsTarget) {
      ready = !!m.target;
      extra = `<p class="muted small">Escolha o alvo:</p>
        <div class="targets">${a.targets.map((id) => {
          const t = v.players.find((p) => p.id === id);
          const inf = t.cards.filter((c) => !c.revealed).length;
          return `<button class="target ${m.target === id ? 'selected' : ''}" data-do="modalTarget" data-id="${id}" aria-pressed="${m.target === id}">
            <b>${esc(t.name)}</b><span class="small muted">${coin(t.coins)} · ${inf} carta${inf > 1 ? 's' : ''}</span>
          </button>`;
        }).join('')}</div>`;
      if (m.id === 'extorquir') extra += '<p class="muted small">Leva 2 moedas (ou 1, se o alvo só tiver 1). Quem está sem moedas não aparece.</p>';
    }
    confirm = def.claim ? `${claimText(def.claim)}!` : `Confirmar ${def.name}`;
  }

  if (m.kind === 'block') {
    const def = ACTIONS[pd.action];
    cardHtml = face(m.card, { size: 'sm', detail: false });
    title = claimText(m.card);
    subtitle = `Bloquear ${def.name}`;
    body = `<p>Você bloqueia ${def.name} de <b>${esc(nameOf(pd.actor))}</b>.</p>
      ${v.phase === 'challengeAction' ? `<p class="muted">Você não duvida ${art(ACTIONS[pd.action].claim) === 'a' ? 'da' : 'do'} ${charName(ACTIONS[pd.action].claim)}. Se ninguém duvidar, o bloqueio é anunciado e aí podem duvidar de você.</p>` : ''}
      <p class="warn">⚠️ Se alguém duvidar e você não tiver ${art(m.card)} ${charName(m.card)}, você perde uma influência${pd.action === 'assassinar' ? ' pelo blefe <b>e ainda sofre o assassinato: perde as duas!</b>' : ' e a ação acontece mesmo assim.'}</p>
      <p class="good">✅ Se tiver, quem duvidou é que perde.</p>`;
    confirm = `${claimText(m.card)}!`;
  }

  if (m.kind === 'challenge') {
    const isBlock = v.phase === 'challengeBlock';
    const claimant = isBlock ? pd.blocker : pd.actor;
    const claim = isBlock ? pd.blockClaim : ACTIONS[pd.action].claim;
    const who = esc(nameOf(claimant));
    cardHtml = face(claim, { size: 'sm', detail: false });
    title = 'Duvido!';
    subtitle = `${nameOf(claimant)} tem ${art(claim)} ${charName(claim)}?`;
    body = `<p class="good">✅ Se ${who} <b>não</b> tiver: ${who} perde uma influência e ${isBlock ? 'o bloqueio falha' : 'a ação falha'}.</p>
      <p class="warn">⚠️ Se ${who} tiver: <b>você</b> perde uma influência${!isBlock && pd.action === 'assassinar' && pd.target === v.you ? ' e ainda sofre o assassinato (pode perder as duas!)' : ''}.</p>`;
    confirm = 'Duvido!';
    danger = true;
  }

  if (m.kind === 'reveal') {
    const c = v.players.find((p) => p.id === v.you).cards[m.index];
    cardHtml = face(c.type, { size: 'sm', detail: false });
    title = `Perder ${art(c.type)} ${charName(c.type)}?`;
    body = '<p>A carta fica virada para cima, todos vão ver, e você perde essa influência.</p>';
    confirm = 'Revelar esta carta';
    danger = true;
  }

  $modal.innerHTML = `
    <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-main">
        ${cardHtml ? `<div class="modal-card">${cardHtml}</div>` : ''}
        <div class="grow">
          <h2 id="modal-title">${esc(title)}</h2>
          ${subtitle ? `<p class="muted small">${esc(subtitle)}</p>` : ''}
        </div>
      </div>
      <div class="modal-body">${body}</div>
      ${extra}
      <div class="modal-actions">
        <button data-do="modalCancel">${esc(cancel)}</button>
        <button class="${danger ? 'danger' : 'primary'}" data-do="modalConfirm" ${ready ? '' : 'disabled'}>${esc(confirm)}</button>
      </div>
    </div>`;
  $modal.hidden = false;
}

function confirmModal() {
  const m = ui.modal;
  if (!m) return;
  if (m.kind === 'confirm') { closeModal(true); m.onYes?.(); return; }
  let intent;
  if (m.kind === 'action') intent = { type: 'action', action: m.id, target: m.target || undefined };
  if (m.kind === 'block') intent = { type: 'block', card: m.card };
  if (m.kind === 'challenge') intent = { type: 'challenge' };
  if (m.kind === 'reveal') intent = { type: 'reveal', cardIndex: m.index };
  const step = m.step;
  closeModal();
  send({ ...intent, step });
}

// ---------- notificações de eventos ----------

// Escolha "aleatória" mas igual para todos: depende só do número do evento.
const pickFor = (e, arr) => arr[(e.n * 7 + e.kind.length) % arr.length];

const JOKES = {
  bluff: [
    'O nariz cresceu! 🤥 Pinóquio mandou um abraço.',
    'Pego no flagra! 🚨 A cara de pau não foi suficiente.',
    'Mentira tem perna curta… 🦵✂️',
    'Hoje não, ator de novela! 🎭📺',
    'Blefou, se deu mal. 😬 Fica pra próxima.',
  ],
  wrongChallenge: [
    'Duvidou e quebrou a cara. 🤡',
    'Plot twist: era verdade! 😎🃏',
    'Desconfiança custa caro! 💸',
    'Quem duvida, paga. 🧾😬',
    'Sinceridade raríssima nesta corte. 😇✨',
  ],
  assassinated: ['🗡️ Nada pessoal… só negócios.', '🔪 Silencioso e eficiente.', '☠️ Alguém chame a guarda!', '🌹 Que descanse em paz.'],
  coup: ['💥 Sem conversa e sem bloqueio.', '🪖 Democracia? Nunca ouvi falar.', '🏛️ Troca de governo à força.'],
  blocked: ['🛡️ Hoje não!', '🙅 Aqui não, meu bem.', '🧱 Bateu na parede.', '✋ Pode parar aí mesmo.'],
  win: ['👑 Domínio absoluto da corte!', '🏆 Manipulou todo mundo com classe.', '🥇 Ninguém confia em mais ninguém. Missão cumprida.'],
  stolen: ['🏴‍☠️ Assalto em plena corte!', '💰 O cofrinho foi saqueado.', '🦝 Mão leve!'],
  eliminated: ['Fora do jogo! 🪦 Pode ir fazendo a pipoca. 🍿', 'F no chat. 😵🫡', 'Saiu da corte pela porta dos fundos. 🚪🏃'],
};

// Monta a cena de cada evento. Todos os jogadores veem exatamente a mesma.
function spotlightFor(e, v) {
  const d = e.data || {};
  const nm = (id) => v.players.find((p) => p.id === id)?.name ?? '?';
  const cardOf = (t) => `${art(t)} ${charName(t)}`;

  if (e.kind === 'lost') {
    const who = nm(d.who);
    const by = d.by ? nm(d.by) : '';
    const base = { cause: d.cause || 'lost', dead: d.lostCard, tone: 'bad' };
    const lostLine = `${who} perdeu ${cardOf(d.lostCard)}${d.eliminated ? ' e está fora do jogo! 🪦' : '.'}`;
    switch (d.cause) {
      case 'bluff':
        return { ...base, stamp: 'MENTIRA!', title: `${who} blefou!`, sub: `Não tinha ${cardOf(d.card)}. ${by} desmascarou.`, lostLine, joke: pickFor(e, JOKES.bluff) };
      case 'wrongChallenge':
        return { ...base, stamp: 'ERROU!', title: `${who} duvidou errado!`, sub: `${by} tinha ${cardOf(d.card)} mesmo.`, lostLine, joke: pickFor(e, JOKES.wrongChallenge) };
      case 'assassinated':
        return { ...base, stamp: 'ASSASSINADO', title: `${by} assassinou ${who}!`, sub: '', lostLine, joke: pickFor(e, JOKES.assassinated) };
      case 'coup':
        return { ...base, stamp: 'GOLPE!', title: `Golpe de Estado em ${who}!`, sub: `${by} pagou 7 moedas.`, lostLine, joke: pickFor(e, JOKES.coup) };
      default:
        return { ...base, stamp: 'PERDEU', title: `${who} perdeu uma influência`, sub: '', lostLine, joke: d.eliminated ? pickFor(e, JOKES.eliminated) : '' };
    }
  }
  if (e.kind === 'blocked') {
    return {
      cause: 'blocked', tone: 'good', alive: d.card, stamp: 'BLOQUEADO',
      title: `${nm(d.blocker)} bloqueou!`,
      sub: `${ACTIONS[d.action].name} de ${nm(d.actor)} não passou. ${nm(d.blocker)} disse ser ${cardOf(d.card)}.`,
      joke: pickFor(e, JOKES.blocked),
    };
  }
  if (e.kind === 'left') {
    return {
      cause: 'left', tone: 'bad', stamp: d.kicked ? 'EXPULSO' : 'SAIU', short: true,
      title: d.kicked ? `${nm(d.who)} foi expulso(a) pelo anfitrião` : `${nm(d.who)} saiu da partida`,
      sub: 'As cartas foram reveladas e a mesa segue sem essa pessoa.', joke: '',
    };
  }
  if (e.kind === 'win') {
    return { cause: 'win', tone: 'gold', stamp: 'VITÓRIA', title: `${nm(d.who)} venceu a partida!`, sub: '', joke: pickFor(e, JOKES.win) };
  }
  if (e.kind === 'stolen' && d.amount) {
    return {
      cause: 'stolen', tone: 'bad', alive: 'capitao', stamp: `−${d.amount}`, amount: d.amount, short: true,
      title: `${nm(d.actor)} extorquiu ${nm(d.target)}!`,
      sub: `Levou ${d.amount} moeda${d.amount > 1 ? 's' : ''}.`, joke: pickFor(e, JOKES.stolen),
    };
  }
  return null;
}

// Efeitos visuais por tipo de evento.
function fxHtml(n) {
  switch (n.cause) {
    case 'assassinated':
      return `<div class="fx fx-dagger"><svg viewBox="0 0 100 100" fill="currentColor">${'<path d="M50 6 L59 58 L41 58 Z"/><rect x="26" y="58" width="48" height="7" rx="3"/><rect x="46" y="65" width="8" height="17"/><circle cx="50" cy="88" r="6"/>'}</svg></div>
        <div class="fx fx-slash"></div><div class="fx fx-flash"></div>`;
    case 'coup':
      return '<div class="fx fx-boom"></div><div class="fx fx-emoji fx-boom-emoji">💥</div><div class="fx fx-flash"></div>';
    case 'bluff':
      return '<div class="fx fx-emoji fx-liar">🤥</div><div class="fx fx-emoji fx-mask">🎭</div>';
    case 'wrongChallenge':
      return '<div class="fx fx-emoji fx-clown">🤡</div><div class="fx fx-emoji fx-q q1">❓</div><div class="fx fx-emoji fx-q q2">❓</div>';
    case 'blocked':
      return '<div class="fx fx-emoji fx-arrow">🗡️</div><div class="fx fx-emoji fx-shield">🛡️</div>';
    case 'win': {
      const colors = ['#e2bd6b', '#8ef0aa', '#6aa9e0', '#e07a6a', '#b48be0', '#fff3c4'];
      const bits = Array.from({ length: 26 }, (_, i) => {
        const x = (i * 37) % 100;
        const delay = ((i * 13) % 10) / 10;
        const rot = (i * 53) % 360;
        return `<i style="left:${x}%;background:${colors[i % colors.length]};animation-delay:${0.3 + delay}s;--r:${rot}deg"></i>`;
      }).join('');
      return `<div class="fx fx-crown">👑</div><div class="fx fx-confetti">${bits}</div>`;
    }
    case 'stolen':
      return `<div class="fx fx-coins">${Array.from({ length: Math.min(n.amount, 2) * 2 }, (_, i) => `<span class="coin c${i}"></span>`).join('')}</div>`;
  }
  return '';
}

function stageHtml(n) {
  let card = '';
  if (n.dead) {
    card = `<div class="spot-card dead-flip"><div class="dead-inner">
      <div class="flip-side flip-back">${back('md')}</div>
      <div class="flip-side flip-front">${face(n.dead, { size: 'md' })}<div class="dead-x"></div></div>
    </div></div>`;
  } else if (n.alive) {
    card = `<div class="spot-card">${face(n.alive, { size: 'md' })}</div>`;
  }
  return `<div class="spot-stage">${card}${fxHtml(n)}<div class="spot-stamp">${esc(n.stamp)}</div></div>`;
}

const NOTICE_MS = 9000;
const notices = [];
const noticeState = { timer: null, remaining: 0, startedAt: 0, paused: false, open: false };

function notifyEvents(view, fresh) {
  if (!view) {
    // Voltou para a sala: descarta cenas pendentes da partida anterior.
    notices.length = 0;
    if (noticeState.open) showNextNotice();
    return;
  }
  for (const e of (fresh || []).filter((x) => x.kind)) {
    const n = spotlightFor(e, view);
    if (n) notices.push(n);
  }
  // Não deixa acumular demais: mantém só as cenas mais recentes.
  if (notices.length > 5) notices.splice(0, notices.length - 5);
  if (!noticeState.open && notices.length) showNextNotice();
}

function showNextNotice() {
  clearTimeout(noticeState.timer);
  const n = notices.shift();
  if (!n) {
    noticeState.open = false;
    $notice.hidden = true;
    $notice.innerHTML = '';
    return;
  }
  // Com fila, cada cena dura menos para não ficar atrasada em relação à mesa.
  const base = n.short ? 5000 : NOTICE_MS;
  noticeState.remaining = notices.length >= 3 ? 4000 : notices.length >= 1 ? Math.min(base, 6500) : base;
  $notice.innerHTML = `
    <div class="spot-backdrop" data-do="noticeClose"></div>
    <div class="spot cause-${n.cause} tone-${n.tone}" data-do="noticeToggle" role="alert">
      <button class="notice-x" data-do="noticeClose" aria-label="Fechar">✕</button>
      ${stageHtml(n)}
      <div class="spot-title">${esc(n.title)}</div>
      ${n.sub ? `<div class="spot-sub">${esc(n.sub)}</div>` : ''}
      ${n.lostLine ? `<div class="spot-lost">${esc(n.lostLine)}</div>` : ''}
      ${n.joke ? `<div class="spot-joke">${esc(n.joke)}</div>` : ''}
      <div class="notice-hint"></div>
      <div class="notice-bar"></div>
    </div>`;
  $notice.querySelector('.notice-bar').style.animationDuration = `${noticeState.remaining}ms`;
  $notice.hidden = false;
  noticeState.open = true;
  noticeState.paused = false;
  runNotice();
}

function runNotice() {
  noticeState.startedAt = Date.now();
  noticeState.timer = setTimeout(showNextNotice, noticeState.remaining);
  $notice.querySelector('.spot')?.classList.remove('paused');
  const hint = $notice.querySelector('.notice-hint');
  if (hint) hint.textContent = `Toque para pausar · fora para fechar${notices.length ? ` · mais ${notices.length}` : ''}`;
}

// Toque: congela. Toque de novo: volta a contar (e fecha quando acabar).
function toggleNotice() {
  if (!noticeState.open) return;
  if (noticeState.paused) {
    noticeState.paused = false;
    runNotice();
    return;
  }
  clearTimeout(noticeState.timer);
  noticeState.remaining = Math.max(800, noticeState.remaining - (Date.now() - noticeState.startedAt));
  noticeState.paused = true;
  $notice.querySelector('.spot')?.classList.add('paused');
  const hint = $notice.querySelector('.notice-hint');
  if (hint) hint.textContent = '⏸ Pausado · toque para continuar';
}

// ---------- referência: cartas e regras ----------

function refChar(t) {
  const c = CHARS[t];
  const actionId = Object.keys(ACTIONS).find((k) => ACTIONS[k].claim === t);
  const counters = actionId ? blockersOf(actionId).map(charName) : [];
  return `<div class="ref-char">
    ${face(t, { size: 'sm', detail: false })}
    <div>
      <h4>${c.name}</h4>
      ${c.action ? `<p><b>${c.action}:</b> ${c.text}</p>` : '<p class="muted">Não tem ação própria.</p>'}
      ${c.blocks ? `<p class="ref-block">🛡 ${c.blocks}.</p>` : ''}
      ${actionId ? `<p class="muted small">${counters.length ? `Sua ação pode ser bloqueada por ${counters.join(' ou ')}.` : 'Sua ação não pode ser bloqueada, só duvidada.'}</p>` : ''}
    </div>
  </div>`;
}

function openRules() {
  ui.sheet = 'rules';
  const rows = (items) => items.map(([a, b, c]) => `<div class="ref-row"><div><b>${a}</b></div><div>${b}</div>${c !== undefined ? `<div class="muted">${c}</div>` : ''}</div>`).join('');
  $sheet.innerHTML = `
    <div class="sheet-inner" role="dialog" aria-modal="true" aria-labelledby="rules-title">
      <header class="sheet-head">
        <h2 id="rules-title">Cartas e regras</h2>
        <button data-do="closeRules" aria-label="Fechar">✕</button>
      </header>

      <section>
        <h3>Objetivo</h3>
        <p>Ser o último com influência. Cada carta virada para baixo é uma <b>influência</b>. Perdeu as duas, está fora.</p>
      </section>

      <section>
        <h3>Personagens</h3>
        <p class="muted">Há 3 cópias de cada (4 com 7–8 jogadores, 5 com 9–10; no modo Festa, 6 com 11–12 e 7 com 13–15). Você pode usar a ação de qualquer personagem, mesmo sem ter a carta. É o blefe!</p>
        <div class="ref-chars">${activeTypes().map(refChar).join('')}</div>
        ${activeTypes().includes('inquisidor') ? '' : `
        <p class="muted small" style="margin-top:10px">🔍 <b>Modo Inquisidor</b> (escolha na sala): o Inquisidor entra no lugar do Embaixador.</p>
        <div class="ref-chars">${refChar('inquisidor')}</div>`}
      </section>

      <section>
        <h3>Ações livres</h3>
        <p class="muted">Qualquer um usa, não precisa de personagem e ninguém pode duvidar.</p>
        <div class="ref-table">${rows([
          ['Renda', '+1 moeda.', 'Não pode ser bloqueada.'],
          ['Ajuda Externa', '+2 moedas.', 'O Duque bloqueia.'],
          ['Golpe de Estado', 'Paga 7: o alvo perde uma influência.', `Não pode ser bloqueado. Com ${MUST_COUP_AT}+ moedas é obrigatório.`],
        ])}</div>
      </section>

      <section>
        <h3>Quem bloqueia o quê</h3>
        <div class="ref-table">${rows([
          ['Ajuda Externa', 'Duque', 'Qualquer jogador pode bloquear.'],
          ['Assassinar', 'Condessa', 'Só o alvo.'],
          ['Extorquir', blockersOf('extorquir').map(charName).join(' ou '), 'Só o alvo.'],
          [`Taxar, Trocar${activeTypes().includes('inquisidor') ? ', Examinar' : ''}, Renda, Golpe`, 'Ninguém', ''],
        ])}</div>
        <p class="muted small">Bloquear também é dizer que tem uma carta, então também dá para blefar e duvidar.</p>
      </section>

      <section>
        <h3>Duvidar</h3>
        <ul>
          <li>Quando alguém diz ser um personagem (para agir ou bloquear), qualquer jogador pode dizer <b>“Duvido!”</b>.</li>
          <li><b>Tinha a carta:</b> mostra, devolve ao baralho, embaralha e compra outra (a carta mostrada não fica com você, para não ficar “marcada”). Quem duvidou perde uma influência.</li>
          <li><b>Era blefe:</b> quem blefou perde uma influência e a ação (ou o bloqueio) falha.</li>
          <li>Assassino desmascarado recebe as 3 moedas de volta. Assassinato bloqueado pela Condessa não devolve.</li>
          <li>Dá para perder 2 influências no mesmo turno. Ex.: duvidar do Assassino, errar e ainda ser assassinado.</li>
          <li>Se você é o alvo do Assassino ou do Capitão, pode bloquear logo de cara (sem duvidar). Os outros ainda podem duvidar da ação antes; se ninguém derrubar, seu bloqueio entra.</li>
        </ul>
      </section>

      <section>
        <h3>Ordem de um turno</h3>
        <ol>
          <li>Quem está na vez escolhe uma ação.</li>
          <li>Se a ação é de personagem, todos podem duvidar.</li>
          <li>Se a ação pode ser bloqueada, quem pode decide se bloqueia.</li>
          <li>Se houve bloqueio, todos podem duvidar do bloqueio.</li>
          <li>A ação acontece (ou não) e passa a vez.</li>
        </ol>
      </section>

      <section>
        <h3>Detalhes</h3>
        <ul>
          <li>Todos começam com 2 cartas e 2 moedas.</li>
          <li>Com 2 jogadores, quem começa recebe só 1 moeda.</li>
          <li>Extorquir de quem tem 1 moeda leva só 1.</li>
          <li>Cartas perdidas ficam viradas para cima na mesa.</li>
        </ul>
      </section>
      <button class="primary block" data-do="closeRules">Entendi</button>
      <p class="disclaimer">Projeto de fã, gratuito e não oficial, inspirado em um jogo de cartas de blefe. Não tem afiliação com os detentores da marca Coup nem com suas editoras. Se você gosta, compre o jogo original!</p>
    </div>`;
  $sheet.hidden = false;
  document.body.classList.add('noscroll');
  $sheet.querySelector('.sheet-inner').scrollTop = 0;
}

function closeRules() {
  ui.sheet = null;
  $sheet.hidden = true;
  $sheet.innerHTML = '';
  document.body.classList.remove('noscroll');
}

// ---------- configurações (sair, expulsar) ----------

function openSettings() {
  if (!ui.session || !ui.lobby) return;
  ui.sheet = 'settings';
  const l = ui.lobby;
  const isHost = ui.session.role === 'host';
  const playing = ui.view && ui.view.phase !== 'gameOver';
  const vp = (id) => ui.view?.players.find((p) => p.id === id);
  const keep = $sheet.querySelector('.sheet-inner')?.scrollTop ?? 0;
  $sheet.innerHTML = `
    <div class="sheet-inner" role="dialog" aria-modal="true" aria-labelledby="set-title">
      <header class="sheet-head">
        <h2 id="set-title">Configurações</h2>
        <button data-do="closeRules" aria-label="Fechar">✕</button>
      </header>
      <section>
        <h3>Sala ${esc(l.code)}</h3>
        <p class="muted small">Modo ${esc((MODES[l.settings.mode] || MODES.classico).name)} · ${esc((VARIANTS[l.settings.variant] || VARIANTS.classico).name)}${l.settings.responseSeconds ? ` · ${l.settings.responseSeconds}s para responder` : ''}</p>
        <button class="block" data-do="copyLink">📋 Copiar link da sala</button>
      </section>
      <section>
        <h3>Jogadores</h3>
        <ul class="list settings-list">
          ${l.players.map((p) => {
            const g = vp(p.id);
            const status = p.left ? 'saiu' : g && !g.alive ? 'eliminado' : p.connected ? 'conectado' : 'desconectado';
            return `<li>
              ${avatar(p.id, p.name)}
              <span class="grow">${esc(p.name)}${p.id === l.hostId ? ' <span class="muted small">(anfitrião)</span>' : ''}${p.id === ui.session.playerId ? ' <span class="muted small">(você)</span>' : ''}
                <br><span class="muted small"><span class="dot ${p.connected && !p.left ? '' : 'off'}"></span> ${status}</span></span>
              ${isHost && p.id !== HOST_ID && !p.left ? `<button class="ghost small" data-do="kick" data-id="${p.id}">Expulsar</button>` : ''}
            </li>`;
          }).join('')}
        </ul>
        ${isHost ? '<p class="muted small" style="margin-top:8px">Expulsar no meio da partida revela as cartas da pessoa e o jogo continua normalmente para os outros. Quem só caiu da internet volta sozinho; se demorar mais de 30s, a jogada dela é feita automaticamente.</p>' : ''}
      </section>
      <section class="settings-danger">
        <button class="danger block" data-do="leave">${isHost ? 'Encerrar sala' : playing ? 'Sair da partida' : 'Sair da sala'}</button>
      </section>
    </div>`;
  $sheet.hidden = false;
  document.body.classList.add('noscroll');
  $sheet.querySelector('.sheet-inner').scrollTop = keep;
}

function askKick(id) {
  if (ui.session?.role !== 'host') return;
  const playing = ui.view && ui.view.phase !== 'gameOver';
  ask({
    title: `Expulsar ${nameOf(id)}?`,
    body: playing
      ? '<p>As cartas dessa pessoa são reveladas e ela sai da partida. O jogo continua para todos os outros a partir de onde está.</p>'
      : '<p>Essa pessoa sai da sala.</p>',
    confirm: 'Expulsar',
    danger: true,
    onYes: () => ui.session?.removePlayer(id, true),
  });
}

// Quando provo que tinha a carta, ela volta ao baralho e recebo outra: aviso qual veio.
function cardSwapNotice(view, fresh) {
  const old = ui.view;
  if (!view || !old || !fresh?.length) return;
  const examined = fresh.find((e) => e.kind === 'examineSwap' && e.data?.target === view.you);
  if (examined) {
    const before = old.players.find((p) => p.id === view.you)?.cards[examined.data.index]?.type;
    const got = view.players.find((p) => p.id === view.you)?.cards[examined.data.index]?.type;
    if (before && got) toast(`O Inquisidor mandou trocar: ${art(before)} ${charName(before)} voltou ao baralho e você comprou ${before === got ? `outr${art(got)} ${charName(got)} (veio igual!)` : `${art(got)} ${charName(got)}`}.`, true);
  }
  const proved = fresh.find((e) => e.kind === 'challengeLost' && e.data?.claimant === view.you);
  if (!proved) return;
  const before = old.players.find((p) => p.id === view.you)?.cards ?? [];
  const after = view.players.find((p) => p.id === view.you)?.cards ?? [];
  const i = after.findIndex((c, k) => !c.revealed && before[k] && before[k].type === proved.data.card && c.type !== before[k].type);
  const got = i >= 0 ? after[i].type : proved.data.card;
  toast(`Você provou ${art(proved.data.card)} ${charName(proved.data.card)}: ela voltou ao baralho e você comprou ${art(got)} ${charName(got)}.`, true);
}

// ---------- histórico ----------

function historyHtml() {
  const log = ui.logs ?? [];
  let html = '';
  let turn = null;
  for (const e of [...log].reverse()) {
    if (e.turn !== turn) { turn = e.turn; html += `<div class="hist-turn">Turno ${turn}</div>`; }
    html += `<p class="${e.kind ? `ev ev-${e.kind}` : ''}">${esc(e.text)}</p>`;
  }
  return html || '<p class="muted">Nada ainda.</p>';
}

function openHistory() {
  ui.sheet = 'history';
  $sheet.innerHTML = `
    <div class="sheet-inner" role="dialog" aria-modal="true" aria-labelledby="hist-title">
      <header class="sheet-head">
        <h2 id="hist-title">Histórico da partida</h2>
        <button data-do="closeRules" aria-label="Fechar">✕</button>
      </header>
      <div class="history" id="history">${historyHtml()}</div>
    </div>`;
  $sheet.hidden = false;
  document.body.classList.add('noscroll');
}

function refreshHistory() {
  const el = document.getElementById('history');
  if (el) el.innerHTML = historyHtml();
}

// ---------- espiar cartas (segurar) ----------

function setPeek(i) {
  if (ui.peek === i) return;
  ui.peek = i;
  document.querySelectorAll('[data-peek]').forEach((el) => {
    const on = Number(el.dataset.peek) === i;
    el.classList.toggle('peek', on);
    el.closest('.fan-card')?.classList.toggle('up', on);
  });
}

document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('[data-peek]');
  if (el) setPeek(Number(el.dataset.peek));
});
['pointerup', 'pointercancel', 'blur'].forEach((ev) => window.addEventListener(ev, () => setPeek(null)));
document.addEventListener('visibilitychange', () => setPeek(null));
document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-peek]')) e.preventDefault(); });
document.addEventListener('keydown', (e) => {
  if ((e.key === ' ' || e.key === 'Enter') && e.target.matches?.('[data-peek]')) { e.preventDefault(); setPeek(Number(e.target.dataset.peek)); }
  if (e.key === 'Escape') { if (reactOpen) setReactOpen(false); else if (!$modal.hidden) closeModal(true); else if (!$sheet.hidden) closeRules(); }
});
document.addEventListener('keyup', (e) => { if (e.target.matches?.('[data-peek]')) setPeek(null); });

// ---------- cliques ----------

document.addEventListener('click', async (e) => {
  if (e.target === $sheet) return closeRules();
  if (e.target === $modal) return closeModal(true);
  const btn = e.target.closest('[data-do]');
  if (!btn || btn.disabled) return;
  const { do: what, id, card, index } = btn.dataset;

  switch (what) {
    case 'rules': return openRules();
    case 'closeRules': return closeRules();
    case 'host': return hostGame();
    case 'resume': {
      const saved = loadSavedHost();
      if (saved) hostGame(saved);
      return;
    }
    case 'forget': clearSavedHost(); return render();
    case 'join': {
      const name = readName();
      if (name) joinGame(document.getElementById('code').value, name);
      return;
    }
    case 'leave': return askLeave();
    case 'leaveNow': return leaveNow();
    case 'settings': return openSettings();
    case 'kick': return askKick(id);
    case 'rejoin': {
      const c = loadSavedClient();
      if (c) { store.set('esdp3.name', c.name); joinGame(c.code, c.name, true); }
      return;
    }
    case 'forgetClient': clearSavedClient(); return render();
    case 'reqAccept': {
      const name = ui.host?.requests.find((r) => r.id === btn.dataset.req)?.name ?? '?';
      const reqId = btn.dataset.req;
      return ask({
        title: `Colocar ${name} no lugar de ${nameOf(id)}?`,
        body: `<p>${esc(name)} passa a jogar com as cartas e moedas de <b>${esc(nameOf(id))}</b>.${connected(id) ? ' O aparelho que está nesse lugar agora será desligado da partida.' : ''}</p>`,
        confirm: 'Colocar no lugar',
        onYes: () => { const err = ui.session?.acceptRequest(reqId, id); if (err) toast(err); },
      });
    }
    case 'reqDeny': return ui.session?.denyRequest(btn.dataset.req);
    case 'forcePlay': return ask({
      title: `Jogar por ${nameOf(id)} só desta vez?`,
      body: '<p>O jogo faz a jogada mais simples por essa pessoa: passa (não duvida, não bloqueia), pega Renda na vez dela, revela a primeira carta ou mantém as cartas na troca. Ela continua na partida.</p>',
      confirm: 'Jogar por ela',
      onYes: () => { if (!ui.session?.forcePlay(id)) toast('A mesa já andou.'); },
    });
    case 'keepWaiting': return ui.session?.keepWaiting(id);
    case 'dropPlayer': return ask({
      title: `Tirar ${nameOf(id)} da partida?`,
      body: `<p><b>${esc(nameOf(id))}</b> perde as cartas e sai desta partida, e o jogo continua sem essa pessoa. Ela não poderá voltar até a próxima partida.</p>`,
      confirm: 'Tirar da partida',
      onYes: () => { if (!ui.session?.dropPlayer(id)) toast('Essa pessoa já não está na partida.'); },
    });
    case 'start': {
      const err = ui.session.startGame();
      if (err) toast(err);
      return;
    }
    case 'lobby': return ui.session.backToLobby();
    case 'copyLink': {
      const ok = await copyText(shareLink());
      toast(ok ? 'Link copiado! Agora é só colar no grupo. 📋' : 'Não consegui copiar. Segure o link para copiar.', ok);
      return;
    }
    case 'whatsapp': {
      const text = `Bora jogar EuSouDuquePego3! 🃏 Entra na minha sala (código ${ui.lobby.code}): ${shareLink()}`;
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
      return;
    }
    case 'share': {
      const url = shareLink();
      if (navigator.share) {
        try { await navigator.share({ title: 'EuSouDuquePego3', text: `Bora jogar EuSouDuquePego3! Entra na minha sala: ${ui.lobby.code}`, url }); } catch { /* cancelado */ }
      } else {
        try { await navigator.clipboard.writeText(url); toast('Link copiado!', true); } catch { window.prompt('Copie o link:', url); }
      }
      return;
    }
    case 'act': {
      const a = ui.view.options.actions?.find((x) => x.id === id);
      if (!a) return;
      return openModal({ kind: 'action', id, target: a.targets.length === 1 ? a.targets[0] : null });
    }
    case 'modalTarget': ui.modal.target = id; return renderModal();
    case 'modalCancel': return closeModal(true);
    case 'modalConfirm': return confirmModal();
    case 'noticeClose': return showNextNotice();
    case 'noticeToggle': return toggleNotice();
    case 'history': return openHistory();
    case 'gotoTask': return document.getElementById('task')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    case 'pass': return send({ type: 'pass' });
    case 'challenge': return openModal({ kind: 'challenge' });
    case 'block': return openModal({ kind: 'block', card });
    case 'reveal': return openModal({ kind: 'reveal', index: Number(index) });
    case 'exopen': ui.exchangeOpen = true; return render();
    case 'exsel': {
      const i = Number(index);
      const keep = ui.view.options.exchange.keep;
      if (ui.exchangeSel.includes(i)) ui.exchangeSel = ui.exchangeSel.filter((x) => x !== i);
      else if (ui.exchangeSel.length < keep) ui.exchangeSel.push(i);
      else if (keep === 1) ui.exchangeSel = [i];
      return render();
    }
    case 'exconfirm': return send({ type: 'exchange', keep: ui.exchangeSel });
    case 'exshow': return send({ type: 'examineShow', cardIndex: Number(index) });
    case 'exdecide': return send({ type: 'examineDecide', swap: btn.dataset.swap === '1' });
  }
});

$app.addEventListener('change', (e) => {
  if (e.target.dataset.change === 'mode') ui.session.setSettings({ mode: e.target.value });
  if (e.target.dataset.change === 'variant') ui.session.setSettings({ variant: e.target.value });
  if (e.target.dataset.change === 'timer') ui.session.setSettings({ responseSeconds: Number(e.target.value) });
});

$app.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'code') document.querySelector('[data-do="join"]')?.click();
});

// ---------- início ----------

if (!window.Peer) {
  $app.innerHTML = '<div class="panel"><p>Não foi possível carregar a biblioteca de conexão (PeerJS). Verifique a internet e recarregue.</p></div>';
} else {
  // Convidado que recarregou ou fechou a aba volta automaticamente para a sala.
  // Recarregou esta mesma aba: entra direto. Aba nova: mostra o botão "Voltar para a partida".
  let tab = null;
  try { tab = JSON.parse(sessionStorage.getItem('esdp3.tab') || 'null'); } catch { /* ignora */ }
  const urlCode = new URLSearchParams(location.search).get('sala');
  if (tab?.code && tab?.name && (!urlCode || urlCode.toUpperCase() === tab.code)) joinGame(tab.code, tab.name, true);
  else render();
}
})();
