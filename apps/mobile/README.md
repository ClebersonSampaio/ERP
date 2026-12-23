# ERP — App do Técnico (F7, offline-first)

Expo + SQLite. Rotas internas: `/login`, `/` (OS), `/scan`, `/asset`,
`/order-new`, `/order`, `/sync`.

## Rodar

```bash
EXPO_PUBLIC_API_URL=http://<IP-da-maquina>:3001 npm run dev:mobile
```

- `EXPO_PUBLIC_API_URL`: base da API (default `http://localhost:3001`).
  Em device físico, `localhost` é o próprio aparelho — use o IP da máquina
  que roda `apps/api` (ou a URL pública de deploy).
- Login: `tenantSlug` + e-mail + senha (`POST /auth/login`); tokens no
  SecureStore (fallback SQLite onde ele não existe, ex. web), refresh
  rotativo em 401. Com sessão/cache, o app abre e trabalha offline.
  Papel `customer` não entra no app. Logout revoga o refresh no servidor
  e limpa só os tokens do SecureStore — cache e outbox pendente são
  preservados (com aviso se houver fila) e sincronizam no próximo login.

## Offline-first

- SQLite (`erp.db`, migrations via `PRAGMA user_version`): cache de
  `assets`, `service_orders`, `checklists` (+ `customers`,
  `service_locations`), `outbox_mutations` e `local_attachments`.
- Toda mutation local (criar/editar OS, checklist, defeito encontrado,
  parecer, status, foto antes/depois, assinatura) grava cache + outbox na
  mesma transação, com `client_mutation_id` e status
  `pending | syncing | synced | conflict`.
- Sync em ordem, ao voltar a internet (NetInfo), manualmente em `/sync` e
  por timer de retries: rede/5xx/429 → retry exponencial com jitter
  (teto 15 min); 409/4xx → `conflict` com payload preservado e botão
  **Reenviar**. Fotos/assinatura sobem via URL pré-assinada
  (`presign-upload` → PUT → `confirm`), reusando presign válido.
- Scanner `/scan`: câmera (QR) + entrada manual do `qr_token`; cache local
  primeiro, online atualiza via `GET /service-orders/by-serial/:serial`;
  sem cache/sessão, `GET /public/assets/:qrToken` (mascarado) só confirma
  o equipamento — abrir OS exige cadastro baixado.
- Rota: botão abre `maps_url` do local (navegador/Maps/Waze), com fallback
  por lat/lng e endereço.

## Limitações conhecidas

- `POST /service-orders` não tem `Idempotency-Key` na API: se a resposta
  se perder após o servidor gravar, o retry pode duplicar a OS.
- Presign expirado gera novo anexo `pending` no servidor (o anterior fica
  órfão `pending`).
- Assinatura é salva como SVG (`image/svg+xml`); aprovação/aceite formal
  continua via `POST /service-orders/:id/approve` (papéis
  admin/manager/attendant), fora do app do técnico.
- Pull baixa até 100 OS/equipamentos/clientes (limite de paginação da API).
