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
