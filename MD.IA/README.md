Identidade visual da MD.IA: tema escuro azul-marinho com dourado metálico, tom premium e médico. Interfaces em coluna estreita, pensadas para o celular, com texto direto e informal. O motivo gráfico é um traçado de ECG (batimento cardíaco).

## Fundamentos de conteúdo

- Escreva em português do Brasil, falando com a pessoa por "você" e no imperativo curto: "Preencha os dados", "Toque na etapa", "Siga pelo botão dourado".
- Tom de conversa de colega, não corporativo. Aceita "pra" e perguntas diretas.
- Dê ênfase a palavras-chave em CAIXA-ALTA e negrito dentro da frase, com `strong` em `ink`. Use no máximo duas por parágrafo.
- Rótulos pequenos acima de títulos vão em caixa-alta espaçada (`eyebrow`, `label`).
- Sem emoji. Símbolos de controle ficam em texto: "−", "+1".
- Títulos descrevem a ação ou o bloco, sem ponto final.

## Fundamentos visuais

- **Fundo:** `bg` com um brilho radial azul no topo, `radial-gradient(1100px 520px at 50% -160px, glow-blue, transparent 60%)`. Cards em `surface` ou no gradiente de painel, `linear-gradient(180deg, panel-top, panel-bottom)`.
- **Dourado é o único acento de ação.** O botão principal usa o gradiente `ouro` (`linear-gradient(135deg, #F7E3A6 0%, #E2C27C 28%, #B8923F 55%, #D9B868 78%, #F3DC9E 100%)`) com texto `on-gold`. Cada tela tem um botão dourado: é a ação que a pessoa deve tocar.
- **Ações secundárias** são fantasma: transparentes, borda `line` de 1px, texto `ink-2`.
- **Texto:** títulos em `ink-heading` (H1 em `ink-strong`), corpo em `ink`, apoio em `ink-2` e `ink-3`. Eyebrows em `gold-deep`; rótulo de callout em `gold`.
- **Cores semânticas:** `ok` (verde) e `no` (vermelho) sempre com fundo `-soft` e borda `-line`, e sempre acompanhadas de palavra ou ícone. Destaque secundário usa `purple` sobre `obj-soft`. Blocos de mensagem estilo WhatsApp usam `wa`.
- **Tipografia:** `Segoe UI`, com Arial e sans-serif como reserva. Não há webfont. H1 56px/700 com tracking −1,12px; H2 32px/600; H3 18px/700; corpo 16px/25,6px.
- **Raios:** 8px em botões (o mais frequente), 10px em campos, 12px em etapas e contadores, 14px em cards, 16px em painéis grandes, 999px em pills, 50% em números de passo.
- **Sombra:** só `shadow-card` (`0 12px 30px rgba(0,0,0,.35)`).
- **Bordas:** `line` em 1px. Em destaque, o fio dourado translúcido `fio`.
- **Layout:** coluna única de até `wrap-compact` (760px), cards empilhados, três passos lado a lado em tela larga.
- **Foco:** anel sólido de 2px em `gold-deep` com 2px de afastamento (escolha do sistema; a fonte não define). Contraste ≥ 3:1 sobre `bg` e `surface`.

## Motivo: ECG

Uma linha fina de batimento cardíaco corta o topo da página, em `fio`. O componente `Ecg` traz o desenho (viewBox `0 0 1200 120`, `preserveAspectRatio="none"`). Use uma vez por tela, como divisor de topo. Cor do traço adotada (`fio`), pois a original não foi medida.

## Iconografia e logo

- Não há biblioteca de ícones. A interface usa texto e símbolos ("−", "+1") e SVG pontual.
- O logo é um "M" azul (`blue`). O arquivo do logo não foi copiado nesta extração: não redesenhe a marca. Enquanto não houver o arquivo, componha o nome em `Segoe UI` 14px/600 em `ink`.

## Componentes

`Button`, `Card`, `Step`, `Callout`, `Eyebrow`, `Ecg`, todos em `components/bundle.css`. Carregue `tokens.css` e depois `bundle.css`. Em cada um, o README e o preview mostram o uso.

## O que não foi medido

Altura mínima do botão dourado (usada 44px), padding interno dos cards (usado `space-4`) e cor do traço do ECG. Confirme com o arquivo-fonte antes de tratar esses três como exatos.
