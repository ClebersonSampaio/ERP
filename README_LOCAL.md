# ERP local (Windows)

Pré-requisitos: Docker Desktop aberto e Node.js 20 ou mais novo instalados.
1. Na primeira vez, dê dois cliques em `instalar-local.bat` e aguarde terminar.
2. Depois, dê dois cliques em `rodar-local.bat` (nas próximas vezes, só este).
3. O navegador abre em http://localhost:3000; deixe as janelas ERP API e ERP Web abertas.
Primeiro acesso: ainda não há usuário; crie o admin uma vez com `db:seed-admin` (ver `apps/api/README.md`).
Para parar: feche as janelas ERP API e ERP Web (Ctrl+C); o banco continua no Docker.
Para parar o banco também: no Docker Desktop, pare `erp_prod_postgres` e `erp_prod_redis`.
