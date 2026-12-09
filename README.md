# EuSouDuquePego3

Jogo de blefe para jogar com os amigos, cada um no seu celular (2 a 15 jogadores). Feito em JavaScript puro para rodar no **GitHub Pages**, sem servidor próprio.

> **Aviso:** Projeto de fã, gratuito e não oficial, inspirado em um jogo de cartas de blefe. Não tem afiliação com os detentores da marca Coup nem com suas editoras. Se você gosta, compre o jogo original! As regras de jogos não são protegidas por direito autoral; toda a arte e os textos deste projeto são próprios.

## Como funciona

- Um jogador cria a sala e vira o **anfitrião**: o navegador dele guarda o estado oficial da partida e aplica as regras.
- Os outros entram com o código da sala (ou pelo link de convite) e se conectam direto ao anfitrião via WebRTC, usando [PeerJS](https://peerjs.com/). O servidor público do PeerJS só serve para "apresentar" os navegadores; as jogadas não passam por ele.
- Cada convidado recebe apenas a sua visão do jogo (as cartas dos outros não são enviadas).
- Se um convidado recarregar a página, ele volta sozinho para o mesmo lugar. Se fechar a aba ou o navegador, ao abrir o jogo de novo aparece **Voltar para a partida**. Se o anfitrião recarregar, pode usar **Retomar sala** e a partida continua.
- Quem tenta entrar com a partida em andamento (outro celular, outro navegador) fica aguardando: o anfitrião escolhe **colocar no lugar de um jogador** (quem caiu aparece destacado) ou **recusar**.
- O botão voltar do celular/navegador não tira ninguém da partida: ele pede confirmação. Sair e expulsar ficam no menu ⚙️.
- Trocar de app ou apagar a tela não derruba ninguém: ao voltar, o celular pede o estado atual ao anfitrião. Durante a partida o jogo pede para a tela ficar acesa.
- O jogo nunca joga nem tira ninguém sozinho. Se a mesa fica esperando alguém que caiu, depois de 30 s o anfitrião recebe um aviso e decide: **Esperar mais** (o aviso volta depois de mais 30 s), **Tirar da partida** (a pessoa perde as cartas e o jogo segue) ou **Só desta vez, jogar por ela** (passa, Renda, revela a primeira carta…). Para alguém conectado mas parado, o mesmo aviso aparece depois de 45 s. O tempo conta a partir de quando a mesa começou a esperar, então conexão oscilando não reinicia a contagem. Quem sai pelo menu (ou é expulso) perde as cartas e a partida segue sem essa pessoa.
- Extorquir: leva 2 moedas, ou 1 se o alvo só tiver 1. Quem está sem moedas não pode ser alvo.
- O PeerJS recusa mensagens a partir de 16300 bytes. Por isso toda mensagem acima de 15000 bytes é quebrada em pedaços (medidos em bytes, contando acentos e emojis), e cada convidado recebe só as jogadas novas do histórico (o celular vai juntando o resto). Se um envio falha ou o canal está entupido, o estado mais novo é reenviado no segundo seguinte, sem buraco no histórico. `tests/net.test.mjs` joga partidas inteiras de 8 e 15 jogadores conferindo esse limite.
- Reações: o botão 💬 abre frases prontas ou um texto curto (até 40 letras). Aparecem por alguns segundos na tela de todos, com o nome de quem mandou, e não entram no histórico. Há um intervalo mínimo de 1,5 s entre reações da mesma pessoa.

### Mesmo Wi-Fi não conecta?

Muitos roteadores não deixam dois aparelhos da mesma rede se ligarem direto pelo endereço público (sem *hairpin NAT*) ou isolam os aparelhos entre si. Aí a ligação precisa passar por um servidor TURN. O jogo já usa os servidores TURN públicos do PeerJS, mas eles podem ficar lentos. Soluções:

- Na hora: um dos dois usa os dados móveis.
- Definitivo: crie um TURN grátis (por exemplo, Metered ou Cloudflare) e defina as credenciais antes de carregar `js/net.js` no `index.html`:

```html
<script>
  window.JOGO_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:SEU_SERVIDOR:3478', 'turns:SEU_SERVIDOR:443?transport=tcp'], username: 'USUARIO', credential: 'SENHA' },
  ];
</script>
```

> O anfitrião tem o estado completo no navegador dele, então tecnicamente poderia espiar as cartas. É o preço de não ter servidor: jogue com quem você confia.

## Estrutura

| Arquivo | O que faz |
|---|---|
| `js/engine.js` | Motor de regras puro (sem DOM, sem rede). Exposto como `window.JogoEngine`. |
| `js/net.js` | Sessões de anfitrião e convidado com PeerJS. |
| `js/cards.js` | Visual das cartas (arte própria em SVG) e textos de referência. |
| `js/app.js` | Interface. |
| `tests/engine.test.mjs` | Testes das regras (`npm test`, precisa de Node 18+). |

## Rodar localmente

Basta abrir o `index.html` no navegador (precisa de internet para a conexão entre jogadores). Para testar sozinho, abra várias abas: cada aba conta como um jogador.

## Publicar no GitHub Pages

Settings → Pages → *Deploy from a branch* → branch `master`, pasta `/ (root)`.

## Regras implementadas

- 5 personagens (Duque, Assassino, Capitão, Embaixador, Condessa), 2 cartas e 2 moedas por jogador.
- Cópias de cada carta: 3 (até 6 jogadores), 4 (7–8) ou 5 (9–10).
- Modo Festa (regra da casa, até 15 jogadores): 6 cópias com 11–12 e 7 com 13–15.
- Modo **Inquisidor** (escolhido na sala, vale com Clássico ou Festa): o Inquisidor entra no lugar do Embaixador.
  - **Trocar:** compra 1 carta do baralho e escolhe com quais fica, devolvendo 1.
  - **Examinar:** o alvo escolhe uma carta e mostra só para o Inquisidor, que decide se o alvo fica com ela ou a devolve ao baralho e compra outra.
  - Bloqueia Extorsão (junto com o Capitão). As duas ações podem ser contestadas, não bloqueadas.
- 2 jogadores: quem começa recebe só 1 moeda (regra oficial).
- Ações: Renda, Ajuda Externa, Golpe de Estado (7), Taxar, Assassinar (3), Extorquir, Trocar.
- Com 10+ moedas o Golpe de Estado é obrigatório.
- Contestação de ações e de bloqueios por qualquer jogador; quem prova ter a carta a devolve ao baralho, embaralha e compra outra (regra oficial).
- O alvo de Assassinar/Extorquir pode bloquear já na hora de duvidar. O bloqueio fica em segredo e só entra se ninguém derrubar a ação antes (a ordem oficial continua valendo).
- Bloqueios: Duque bloqueia Ajuda Externa (qualquer jogador); Condessa bloqueia Assassinato; Capitão ou Embaixador bloqueiam Extorsão (só o alvo).
- Assassinato contestado com sucesso devolve as 3 moedas; assassinato bloqueado não devolve.
- Perda dupla de influência (ex.: Condessa falsa contestada + assassinato) funciona.
- Tempo opcional para responder: quem não responde passa automaticamente.
