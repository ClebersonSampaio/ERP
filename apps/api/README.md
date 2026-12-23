# ERP — API (NestJS + PostgreSQL/RLS)

## Seed do admin inicial (F9)

Idempotente: cria tenant + admin (e filial opcional) se não existirem;
rodar de novo não duplica nem troca a senha.

```bash
npm run build -w @erp/api
DATABASE_URL=postgres://... \
SEED_TENANT_SLUG=minha-empresa \
SEED_TENANT_NAME="Minha Empresa" \
SEED_ADMIN_EMAIL=admin@minha-empresa.com \
SEED_ADMIN_PASSWORD='<senha forte, 12+ caracteres>' \
npm run db:seed-admin -w @erp/api
```

- Obrigatórias: `DATABASE_URL`, `SEED_TENANT_SLUG`, `SEED_ADMIN_EMAIL`,
  `SEED_ADMIN_PASSWORD` (≥12, sem default — não há senha hardcoded).
- Opcionais: `SEED_TENANT_NAME`, `SEED_ADMIN_NAME`,
  `SEED_BRANCH_CODE` + `SEED_BRANCH_NAME`,
  `SEED_ADMIN_RESET_PASSWORD=true` (troca a senha do admin existente e
  revoga as sessões dele).

## Auth / usuários (F9)

- `POST /auth/login` `{tenantSlug, email, password, branchId?}`,
  `POST /auth/refresh`, `POST /auth/logout` (públicas).
- `GET /auth/me` — usuário + papéis + `permissions` (matriz em
  `src/auth/permissions.ts`, espelhando os `@Roles` dos controllers).
- `/users` (só `admin`): `GET` (filtros `search`, `role`, `isActive`),
  `GET /:id`, `POST`, `PATCH /:id` (nome/e-mail/`isActive`/`role`+`branchId`),
  `PATCH /:id/role`, `POST /:id/activate|deactivate|reset-password`,
  `DELETE /:id` (= inativar). E-mail único por tenant; `password_hash`
  nunca é devolvido; reset/troca de papel/inativação revogam refresh
  tokens; o último admin ativo do tenant não pode ser inativado/rebaixado.
- Senhas: scrypt com salt (`src/auth/password.ts`, sem dependência nova).

## Área do cliente logada (F10)

- Vínculo: admin cria/edita o usuário com papel `customer` + `customerId`
  (`POST/PATCH /users`, tela `/users`); sem vínculo, `/portal/me/*`
  responde 403 `customer_not_linked`. Trocar p/ papel interno limpa o
  vínculo; mudar o vínculo revoga refresh tokens.
- Auth do portal (rate limit por IP/e-mail, envs `PORTAL_AUTH_*`):
  `POST /portal/auth/login` `{tenantSlug, email, password}` (só papel
  customer; staff recebe 403 `not_customer`), `POST /portal/auth/refresh`,
  `POST /portal/auth/logout` — mesmo JWT 15m + refresh rotativo da F1.
- Magic link: `POST /portal/auth/magic-link` `{tenantSlug, email}`
  responde 202 genérico sempre (anti-enumeração) e cria token curto de
  uso único (só o hash no banco, TTL `PORTAL_MAGIC_LINK_TTL_MINUTES`,
  default 15). O token cru nunca volta na resposta nem vai p/ log:
  a entrega é um POST p/ `PORTAL_MAGIC_LINK_WEBHOOK_URL` (header
  `x-webhook-secret` se `PORTAL_MAGIC_LINK_WEBHOOK_SECRET` definido) com
  `{email, tenantSlug, token, expiresAt, magicLinkUrl?}` — plugar o
  provedor de e-mail/WhatsApp nesse webhook; `PORTAL_WEB_URL` monta o
  `magicLinkUrl` (`/portal/login?magicToken=...`). Sem webhook, o link
  não é entregue (login por senha continua). Consumo:
  `POST /portal/auth/magic-link/consume` `{token}`.
- Dados (só `customer`, filtrados pelo `customer_id` do banco + RLS
  restritiva `app.customer_id` da migration 0007; recurso alheio = 404):
  `GET /portal/me`, `/portal/me/dashboard`, `/portal/me/assets`,
  `/portal/me/locations`, `/portal/me/service-orders[/:id]` (itens,
  laudo, checklist, anexos), `.../attachments/:attachmentId/download-url`,
  `POST /portal/me/service-orders/:id/approve` (aceite + assinatura
  opcional, canal `portal_login`, repetição 409) e
  `GET /portal/me/financial-entries` (só `receivable` do cliente).
- O portal público por QR (`/public/assets/:qrToken`, F8) continua sem
  login e mascarado.
