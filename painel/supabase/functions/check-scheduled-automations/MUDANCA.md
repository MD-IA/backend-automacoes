# check-scheduled-automations

Única mudança: no corpo do `supabase.functions.invoke('execute-webhook', { body: { ... } })`, acrescente

```ts
origem: 'agendamento',
```

Assim o hub registra a execução como "Agendamento" (o botão Executar do painel chega como "Manual").
O resto da função fica igual.
