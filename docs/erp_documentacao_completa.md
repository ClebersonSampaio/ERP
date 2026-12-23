# Documentação ERP v2.1 (OS + QR Code + PDV + Mobile + Portal)

## Escopo
- Multi-tenant com RLS no PostgreSQL, RBAC e trilha de auditoria imutável.
- Clientes + Locais de Atendimento (com rota/mapa) + Equipamentos (número de série único por tenant, QR Code opaco).
- OS com autopreenchimento por cliente/série, checklist, fotos antes/depois, assinatura/aceite, garantia/retorno, comissão e Kanban.
- PDV completo e editável (abertura, suprimento, sangria, fechamento, vendas com Idempotency-Key) + Contas a Pagar/Receber.
- App técnico offline-first (Expo + SQLite + fila outbox) e atualização via GitHub Actions / GHCR / EAS Update.
