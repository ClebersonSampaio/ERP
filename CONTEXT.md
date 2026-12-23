# CONTEXT.md — ERP OS + PDV (v2.1)

- Monorepo: `apps/api` (NestJS + TS), `apps/web` (Next.js + Tailwind), `apps/mobile` (Expo + SQLite offline-first), `packages/shared`.
- Banco: PostgreSQL 16 (RLS por `tenant_id`, transações em estoque/caixa) + Redis 7 + S3 (URLs pré-assinadas).
- Auth: JWT curto (15m) + refresh rotativo + RBAC (`admin`, `manager`, `attendant`, `technician`, `customer`).
- Regras: valores em centavos (`*_cents`), comissão em bps, auditoria em `audit_logs`, estoque via `stock_movements`.
- Clientes, locais de atendimento (`maps_url`), equipamentos (`serial_number` único por tenant = 1 cliente, `qr_token`).
- OS com busca reversa por série, checklist, fotos antes/depois, assinatura/aceite, garantia/retorno e Kanban.
- PDV editável e auditado (`cash_registers`, `cash_movements`, `sales` com `Idempotency-Key`), financeiro e deploy via GitHub.
