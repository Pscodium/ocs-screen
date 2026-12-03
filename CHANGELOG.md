# Changelog

## 1.10.0 — 2026-12-03

### Novidades
- **Clipe sem transmissão.** Nova opção em Clipes: grava o monitor principal só com o app aberto, sem precisar transmitir. Vem desligada. Ao iniciar uma transmissão, o clipe passa a ser o dela, e volta para o monitor principal ao encerrar.
- **Modo leve.** Nova opção em Configuração que desliga o preview ao vivo das telas e janelas no seletor e mostra só uma print. O app parado praticamente não usa CPU.
- **Aviso de clipe novo.** A aba Clipes mostra quantos clipes novos foram salvos fora da transmissão, com a marca "Novo" em cada um.

### Melhorias
- **Menos memória com clipes.** O vídeo guardado para o clipe agora fica num arquivo temporário de tamanho fixo, em vez da memória. Com 60s em qualidade Máxima, o app usa cerca de 200 MB a menos de RAM. O arquivo é apagado ao fechar o app.
- **Interface mais fluida durante a transmissão.** A captura e o envio do vídeo rodam separados da interface: arrastar a janela e o card ao vivo não engasga mais com a transmissão no ar.
- **Menos CPU com o app parado.** O seletor não refaz mais a print das telas a cada poucos segundos, só quando os monitores mudam. Janelas novas continuam aparecendo na lista em cerca de 1 segundo.

### Correções
- **Fechar o app ou encerrar a transmissão não trava mais.** Corrigido um fechamento inesperado que podia acontecer nesses momentos.

## 1.9.2 — 2026-12-02

### Novidades
- **Clipes direto do card da transmissão.** Ao salvar um clipe durante a live, aparece um marcador no card com a quantidade de clipes salvos nesta transmissão. Clique nele para ver esses clipes e abrir o editor sem precisar encerrar a transmissão.

### Melhorias
- **Som de clipe salvo só no atalho.** Salvar um corte no editor não toca mais o som de confirmação.

## 1.9.1 — 2026-12-02

### Novidades
- **Editor de clipes.** Clique num clipe na aba Clipes para assistir, cortar o trecho que quiser com as alças da linha do tempo e salvar como um clipe novo. O original fica intacto e o corte sai na mesma qualidade, sem perda.
- **Qualidade do clipe.** Escolha entre Padrão, Alta e Máxima nas configurações dos clipes. Alta e Máxima deixam o vídeo bem mais nítido em movimento e em texto, com arquivos maiores.
- **Redução de ruído no microfone.** Tira ventilador, teclado e chiado de fundo da sua voz no clipe. Vem ligada e pode ser desligada nas configurações.

### Melhorias
- **Clipes com o nome do jogo ou app.** Os clipes agora são salvos como "Nome do app - data" (por exemplo, "Rocket League - 2026-12-02 14-03-11").

## 1.9.0 — 2026-12-01

### Novidades
- **Clipes dos últimos segundos (experimental).** Com um atalho, salva os últimos 15, 30 ou 60 segundos da transmissão num vídeo MP4 em Vídeos\OCS Screen, com o som do PC (incluindo a call do Discord) e o seu microfone. Isso fica só no clipe: os espectadores continuam ouvindo o mesmo de antes. Vem desligado; ative em Clipes (experimental) nas configurações. Em PCs mais fracos ou com jogo pesado pode custar alguns FPS.
- **Atalho do clipe configurável.** Escolha a combinação de teclas que preferir. Um som curto confirma quando o clipe é salvo.
- **Aba Clipes.** Para quem ativou os clipes: mostra os clipes salvos com miniatura, e dá pra abrir, achar na pasta ou mandar pra lixeira.

### Melhorias
- **Botão de atualização mais discreto.** Na barra superior agora fica só o ícone; o texto aparece só quando tem versão nova.

## 1.8.0 — 2026-12-01

### Novidades
- **Botão de atualização na barra superior.** Quando sai versão nova, ele fica verde com o número da versão — e continua lá mesmo se você fechar o aviso. Clique pra ver e instalar.
- **Verificar atualizações quando quiser.** Sem versão nova, o mesmo botão checa na hora e avisa se você já está na mais recente. Funciona tanto no app baixado pelo site quanto no da Microsoft Store.

## 1.7.0 — 2026-12-01

### Novidades
- **Reações dos espectadores.** Quem assiste pelo navegador pode mandar ❤️ 😂 🔥 👏 😮 👍 — elas sobem na tela de todo mundo e também aparecem no widget de quem transmite.
- **Veja quem está assistindo.** O widget mostra os apelidos de quem está na sala, e os espectadores também veem a lista.
- **Ping e desenho na sua tela.** Quem assiste pode clicar no vídeo pra dar um ping ou arrastar pra desenhar, e aparece na sua tela com o apelido da pessoa. No widget você escolhe entre liberado, limitado (1 ping a cada 3s) ou bloqueado — bloquear também desliga as reações.
- **Quem transmite pelo navegador também vê reações e quem está assistindo.** Ping e desenho aparecem só quando quem transmite usa o app (precisam desenhar na tela dele).
- **Apelido do espectador.** Reações e lista de quem assiste pedem um apelido (aparece com cadeado até a pessoa colocar). O apelido fica lembrado no navegador pras próximas transmissões.

### Melhorias
- **"Voltar a transmitir" com um clique.** Depois de encerrar, o app mostra a última transmissão e um botão que reabre no mesmo link, com a mesma tela/janela e as mesmas configurações.
- **Espectador volta sozinho quando você transmite de novo.** Se você encerrar e abrir a transmissão de novo no mesmo link, quem estava assistindo reconecta sozinho em poucos segundos, sem precisar apertar F5.
- **Prévia das telas ao vivo.** No seletor, as telas agora mostram o que está acontecendo nelas em tempo real, igual às janelas, em vez de uma foto que atualizava de tempos em tempos.
- **Botão "Transmitir" em todos os cards.** O botão azul aparece em toda tela e janela ao passar o mouse; antes ele sumia em algumas janelas.
- **Barra lateral mais organizada.** O áudio da transmissão ganhou um menu próprio, separado do Avançado; o resumo da qualidade virou uma linha só; títulos mais visíveis; menus recolhíveis com visual novo, agrupados no rodapé, e ao abrir um deles a barra rola sozinha até o fim.
- **Widget ao vivo reorganizado.** O tempo no ar foi pro lado do nome da sala e o botão Encerrar não fica mais colado na borda.
- **Sem barra de rolagem ao abrir o app.** A janela ficou um pouco mais alta e os espaçamentos mais enxutos.

## 1.6.0 — 2026-11-25

### Novidades
- **Atualizar pela Microsoft Store ficou a um clique.** Quando sair versão nova, o próprio app avisa e o botão "Atualizar" baixa e instala pela Store, com barra de progresso, sem você precisar abrir a Store e procurar o app. No fim o app fecha e abre sozinho já atualizado.

### Melhorias
- **O app avisa de versão nova mesmo aberto há dias.** A checagem agora roda de hora em hora (nunca no meio de uma transmissão), não só ao abrir o app.
- **Diagnóstico melhor de conexão com espectadores de longe.** Quando um espectador não consegue conectar, o app registra se havia caminho pelo servidor de retransmissão, pra gente achar e corrigir problemas de rede mais rápido.

## 1.5.3 — 2026-11-09

### Melhorias
- **Transmissão travada não fica mais "ao vivo" pra sempre.** Se a placa de vídeo parar de entregar imagem por cerca de um minuto e meio enquanto alguém tenta assistir, a transmissão é encerrada e o app avisa o motivo, em vez de continuar mostrando "ao vivo" sem ninguém conseguir ver nada. Transmissão aberta sem espectadores, ou com a tela parada, nunca é encerrada por isso.

## 1.5.2 — 2026-11-09

### Correções
- **Transmissão em placas AMD, de novo.** A correção da 1.5.1 não bastou: em algumas placas AMD o espectador ainda via só o primeiro quadro. O app agora conversa com o encoder da placa do jeito que ela espera.
- **Recuperação automática que funciona de verdade.** Se o encoder da placa de vídeo parar de entregar imagem, o app troca sozinho pro encoder por CPU em poucos segundos, em vez de ficar tentando a placa travada. A transmissão continua, só um pouco mais pesada pro computador.

## 1.5.1 — 2026-11-09

### Correções
- **Transmissão travada em placas AMD (e Intel).** Em alguns PCs com placa de vídeo AMD, o espectador via só o primeiro quadro e depois a imagem congelava, com o aviso "reiniciando o encoder". O encoder de vídeo da placa agora recebe os quadros direito e a transmissão segue normal.

## 1.5.0 — 2026-11-08

### Novidades
- **Seu nome no aviso do Discord.** Nova seção "Configuração" com um apelido e a opção "Mostrar meu nome no aviso do Discord" (desligada por padrão). Ligada, a mensagem que o bot manda pros inscritos diz quem começou a transmissão. O botão "Usar do Discord" preenche o apelido com o nome da sua conta do Discord aberta no PC.

## 1.4.1 — 2026-11-08

### Novidades
- **Sua transmissão aparece no Discord.** Enquanto você transmite, seu perfil mostra "Jogando OCS Screen · Transmitindo tela", quantas pessoas estão assistindo e um botão "Assistir transmissão" que abre o link pra quem clicar. Funciona com o Discord desktop aberto no mesmo PC.

## 1.4.0 — 2026-11-08

### Novidades
- **Relatórios de erro automáticos.** Se o app fechar por um erro, ele envia um relatório técnico
  pra gente identificar e corrigir o problema mais rápido. Dá pra desligar a qualquer momento no
  menu do ícone da bandeja, em "Enviar relatórios de erro".

## 1.3.0 — 2026-11-07

### Novidades
- **Menu da bandeja completo.** Com a transmissão no ar, o ícone da bandeja mostra quantas pessoas
  estão assistindo e permite copiar o link, voltar ao card ou encerrar a transmissão sem abrir o app.
- **Minimizar manda pra bandeja.** Minimizar o card da transmissão esconde o app na bandeja e a
  transmissão continua; um aviso mostra onde ele foi parar.
- **Seu nome do Windows como nome da sala.** Uma opção ao lado de "Nome da sala" usa o nome do seu
  perfil do Windows no link. Fica desligada até você ligar, e o app lembra a escolha.

### Melhorias
- **Logo na bandeja.** O ícone do app voltou a aparecer na bandeja do Windows.
- **Versão visível.** A versão instalada aparece ao lado do nome do app, no topo da janela.

## 1.2.0 — 2026-11-07

### Novidades
- **Aviso de atualização também na Microsoft Store.** Quem instalou pela Store agora é avisado
  quando sai versão nova, com a lista de mudanças e um botão que abre a Store pra atualizar.
- **Atualização obrigatória.** Quando uma versão antiga deixar de ser suportada, o app avisa e
  pede pra atualizar antes de transmitir, em vez de falhar sem explicação.

### Melhorias
- **Janela de atualização maior.** A lista de novidades ficou mais fácil de ler e mostra de qual
  versão pra qual você está atualizando.

### Correções
- **Sua transmissão ficou mais protegida.** Só quem criou a sala consegue encerrá-la ou transmitir
  nela; antes, outra pessoa com o link podia derrubar ou assumir a transmissão.
- **Links abertos pelo app vão sempre pro navegador.** O app não abre mais outros tipos de link
  que poderiam iniciar programas do computador.

## 1.1.1 — 2026-11-06

### Correções
- **Botão "Assistir" voltou pra dentro do card.** Na aba "Ao vivo agora", o botão podia ficar
  cortado pra fora do card quando a transmissão tinha várias informações; agora quebra a linha.

## 1.1.0 — 2026-11-05

### Novidades
- **Recuperação automática quando o vídeo trava.** Se alguém entra na sua transmissão e o vídeo
  não chega até a pessoa porque o encoder da placa de vídeo parou de responder, o app tenta sozinho:
  reinicia o encoder, troca pro encoder alternativo da placa e, em último caso, usa o processador.
  Na maioria dos casos a transmissão volta sem você precisar encerrar.
- **Aviso no painel ao vivo.** Quando um espectador está conectado mas sem receber vídeo, o painel
  mostra um aviso amarelo explicando o que está acontecendo (e o que fazer, se não resolver sozinho).
- **Origem nas transmissões ao vivo.** A aba "Ao vivo agora" mostra se cada transmissão vem do
  app ou do navegador.

### Melhorias
- **Espectadores reconectam sozinhos.** Se a sua conexão cair e voltar, quem está assistindo
  continua na transmissão sem precisar recarregar a página.
- **Mensagem de erro mais clara pra quem assiste.** Quando o vídeo não chega por um problema do
  lado de quem transmite, o espectador vê isso, em vez de achar que o navegador dele não é suportado.
- **Diagnóstico de falhas.** Quando uma transmissão falha, o app envia um relatório técnico curto
  (sem nenhum conteúdo da tela) que ajuda a encontrar a causa de problemas que só acontecem com
  algumas pessoas.

## 1.0.15 — 2026-11-01

### Novidades
- **App redesenhado, abre direto no compartilhamento.** Acabou a tela inicial: o app já abre com as
  configurações de qualidade e sala de um lado e as telas/janelas do outro — um clique e a
  transmissão começa. Visual igual ao do site.
- **Aba "Ao vivo agora".** As transmissões públicas aparecem em cards com quem está ao vivo, há
  quanto tempo, resolução/FPS e número de espectadores. Clicar abre a transmissão numa janela do app.
- **Preview da sua transmissão.** O botão de olho no painel ao vivo mostra uma miniatura do que está
  saindo, sem pesar na transmissão. "Ampliar" abre em tela maior, do jeito que o espectador vê.
- **Painel ao vivo com mais informações.** Tempo no ar, espectadores, resolução, FPS, bitrate e
  codec sempre visíveis, além de avisos de sala com senha/privada e de áudio ligado.

### Melhorias
- **Seletor de telas mais leve.** As miniaturas carregam mais rápido e o app não fica atualizando
  nada em segundo plano quando você está em outra aba ou com ele minimizado.

### Correções
- **Transmissão podia cair pro modo compatível ao iniciar** se a lista de telas estivesse
  atualizando bem na hora do clique. Agora a lista pausa enquanto a transmissão começa.

### Observações
- A partir desta versão o app também está na **Microsoft Store** com o nome **OCS Screen**.

## 1.0.13 — 2026-10-17

### Melhorias
- **Espectadores sem suporte a HEVC/AV1 não derrubam mais os outros.** Antes, quando entrava
  alguém que não conseguia decodificar o codec da transmissão, todo mundo reconectava e a live
  inteira caía pra H.264. Agora só esse espectador recebe uma versão em H.264, e quem já estava
  assistindo continua no codec original, sem interrupção.
- **A transmissão sobrevive a um reinício do driver de vídeo.** Quando a GPU reinicia por
  sobrecarga (comum jogando algo pesado), o app reconecta a captura sozinho em poucos segundos,
  em vez de encerrar a live. Os espectadores continuam conectados. Durante a reconexão aparece um
  aviso no painel da transmissão.
- **Qualidade volta mais rápido depois de oscilação de rede.** Depois de uma queda de conexão, a
  qualidade sobe de volta ao máximo em cerca de 15 segundos (antes levava uns 45).

### Correções
- **PC mais fraco caía pra 15 FPS quando outro espectador entrava.** Um notebook simples que
  assistia a 60 FPS sozinho passava pra qualidade baixa assim que um PC mais forte abria a mesma
  live, e ficava preso nela. Agora a qualidade só baixa depois de problema contínuo de alguns
  segundos, e volta pra alta sozinha quando a conexão estabiliza.

### Observações
- Se a GPU reiniciar e o app não conseguir reconectar em cerca de 10 segundos, a transmissão
  ainda é encerrada, como antes.
- Se a GPU não suportar mais um encoder simultâneo, o app volta ao comportamento antigo:
  a transmissão inteira passa pra H.264.
