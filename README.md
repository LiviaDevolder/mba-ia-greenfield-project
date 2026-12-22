# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.png)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padrao.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (para rodar os testes E2E do Playwright no host)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais e tokens de autenticação.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (FFmpeg) — processamento de vídeos *(Fase 03: implementado)*.
- **Object Storage** (S3/MinIO) — arquivos de vídeo e thumbnails *(Fase 03: implementado)*.
- **Message Queue** — fila de processamento de vídeos *(Fase 03: implementado)*.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + PostgreSQL + Mailpit)

```bash
cd nestjs-project

# Sobe API, banco, Mailpit, MinIO, Redis e o video-worker
docker compose up -d

# Instala dependências (apenas na primeira vez)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (veja .env.example)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end). Testes de integração/e2e rodam com `--runInBand`.

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base** e **Fase 02 — Autenticação** estão concluídas (backend + frontend).

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

## 🛠️ Estrutura do Projeto

```
green-field-ia-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   └── phase-02-auth-frontend/      # Auth (frontend)
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   └── database/                    # data-source, migrations e seeds
│   ├── test/                            # Testes e2e
│   ├── compose.yaml                     # Docker Compose (API + PostgreSQL + Mailpit + MinIO + Redis + worker)
│   └── Dockerfile.dev
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── CLAUDE.md                            # Instruções para IA
├── FC Tube.fig                          # Design system do projeto (Figma)
├── whiteboard.png                       # Quadro branco do projeto
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Backend implementado (ver seção abaixo) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars) |
| Banco de Dados | PostgreSQL 17 |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |

---

## Fase 03 — Upload e Processamento de Vídeos

Implementação da Fase 03 do `docs/project-plan.md` no backend (`nestjs-project/`): upload de vídeos de até 10 GiB direto para o storage, processamento assíncrono em fila com um worker FFmpeg, thumbnail, URL única, streaming com `Range` e download. A interface de vídeo (frontend) está fora do escopo desta fase.

### O que foi entregue

- **Artefatos do workflow** (formato da Fase 02): `docs/decisions/technical-decisions-phase-03-videos.md` (8 decisões, incluindo a fila), e em `docs/phases/phase-03-videos/`: `context.md`, `validation.md` (`status: clean`), `library-refs.md`, `phase-03-videos.md` (12 SIs, Data Model, API Contracts, Authorization Matrix, Error Catalog, Events/Messages, Dependency Map, Deliverables) e `progress.md`.
- **Backend:** módulos `videos/`, `storage/` e `worker/`, migration `CreateVideos`, domínio de erros e endpoints documentados em `nestjs-project/CLAUDE.md` (seção "Videos (Phase 03)") e em `nestjs-project/openapi.json`.
- **Infra no Compose:** `minio` (S3), `redis` (fila BullMQ) e `video-worker` (container separado com FFmpeg), junto com `nestjs-api`, `db` e `mailpit`.
- **Fluxo:** `POST /videos` cria o rascunho e abre um multipart upload → o cliente envia cada parte direto ao MinIO por URL pré-assinada (a API não recebe os bytes) → `POST /videos/:publicId/upload/complete` → job BullMQ → worker extrai duração/metadados (`ffprobe`) e gera a thumbnail (`ffmpeg`) → `ready`. Ciclo: `draft → processing → ready | error`, com 3 tentativas e backoff exponencial.

### Como rodar

```bash
cd nestjs-project
cp .env.example .env                                  # .env não é versionado
export COMPOSE_PROJECT_NAME=streamtube-fase03         # opcional: nome próprio do projeto Compose
docker compose up -d --build
docker compose exec nestjs-api npm install            # o video-worker espera o node_modules existir
docker compose exec nestjs-api npm run migration:run
docker compose exec -d nestjs-api npm run start:dev   # API em http://localhost:3000
./scripts/smoke-video-flow.sh                         # fluxo completo contra a stack (no host: bash, curl, python3)
```

Definition of Done (dentro do container):

```bash
docker compose exec nestjs-api npm test -- --runInBand --forceExit
docker compose exec nestjs-api npm run test:e2e -- --forceExit
docker compose exec nestjs-api npx tsc --noEmit
docker compose exec nestjs-api npm run lint
```

### Ponto de atenção do endpoint do storage

A URL pré-assinada fica atrelada ao host usado para assiná-la. Por isso há dois endpoints: `S3_ENDPOINT=http://minio:9000` (nome do serviço, usado pelos containers) e `S3_PUBLIC_ENDPOINT=http://localhost:9000` (usado só para assinar as URLs de upload que o cliente, fora do Docker, vai chamar).

### Problemas encontrados no repositório base (e como foram tratados)

- A imagem oficial `minio/minio` não resolvia nos registries; o Compose usa o fork `pgsty/minio` (mesma API S3).
- `@nestjs/bullmq@12` é ESM-only e o projeto é CommonJS/Jest → fixado em `^11`.
- `.env.example` tinha `MAIL_FROM` com `<...>` sem aspas, o que quebra o `docker compose`; passou a ser só o endereço.
- `npm run lint` já falhava na base (testes das Fases 01/02 com regras `no-unsafe-*`); as regras "unsafe any" foram desligadas só para arquivos de teste e os achados reais em código de produção foram corrigidos.
- `npm run test:e2e` não rodava em série apesar de o `CLAUDE.md` exigir; com duas suítes usando o banco elas se corrompiam, então o script ganhou `--runInBand`.
- O teste de migrations dropava tabelas em paralelo (deadlock com a nova FK) e não removia tipos enum; corrigido.
- O Jest não encerra sozinho ao final (handles abertos, anterior a esta fase); execuções sem supervisão usam `--forceExit`.
- O branch `dev` do repositório base estava defasado em relação à `main`; o trabalho saiu de um `dev` local alinhado à `main`, na branch `feature/phase-03-videos`.

### Limitações conhecidas

- O limite de 10 GiB é validado por testes de limite/contagem de partes e por um upload real de 1 GiB em 11 partes; **não** houve upload real de 10 GiB.
- Não há reconciliador para a janela entre "marcar `processing`" e "enfileirar" (há reversão compensatória para `draft` em caso de falha do enqueue), nem limpeza de multipart uploads abandonados, nem endpoint de reprocessamento para vídeos em `error`.
- Streaming/download/thumbnail são públicos para vídeos `ready` (acesso pelo `publicId`, não adivinhável); regras de visibilidade ficam para a Fase 04.
- O `context7` (MCP exigido pelo `CLAUDE.md`) não estava disponível na execução; as notas de bibliotecas em `library-refs.md` foram conferidas nos tipos instalados e na documentação oficial.

### Como foi conduzida

A fase foi executada com Claude Code (modelo Sonnet 5.5). As skills do projeto têm `disable-model-invocation`, então os procedimentos de `research`, `plan-context`, `plan-validate`, `plan-resolve`, `plan-build` e `implement` foram seguidos manualmente a partir dos `SKILL.md`, sem invocá-las como slash commands nem usar os sub-agents de leitura. As decisões em `technical-decisions-phase-03-videos.md` registram "recomendação adotada" porque foram tomadas durante essa execução assistida, e podem ser revistas.

### Resultado da verificação

Executada em 2026-12-22 num **clone limpo** da branch `feature/phase-03-videos` (pasta temporária, `.env` copiado de `.env.example`, `docker compose up -d --build` do zero, `npm install` e `migration:run` dentro do container):

| Verificação | Resultado |
|---|---|
| `npx tsc --noEmit` | exit 0 |
| `npm run lint` | exit 0 |
| `npm test -- --runInBand --forceExit` | 30 suítes / 179 testes passando |
| `npm run test:e2e -- --forceExit` | 5 suítes / 72 testes passando |
| `scripts/smoke-video-flow.sh` (MP4 de 4 s) | OK: `draft → processing → ready`, streaming 206, download e thumbnail |

Estes números foram obtidos novamente após as correções da revisão independente (URL de parte com `ContentLength` assinado, `-protocol_whitelist` no FFmpeg, `HEAD` sem corpo, `Content-Range` no 416, redação de URLs em `error_message`). O smoke foi executado antes dessas correções e não foi repetido depois.

Os testes de integração usam MinIO, Redis, PostgreSQL e FFmpeg reais do Compose (bucket e fila com sufixo `-test`).

Verificação manual adicional no ambiente de desenvolvimento (não repetida no clone): arquivo real de 1 GiB (Matroska 1080p, 254 s) enviado em 11 partes de 100 MiB, processado pelo worker e baixado byte a byte idêntico; a memória da API variou de ~511 MiB para ~595 MiB durante o fluxo. O limite de 10 GiB **não** foi exercitado com 10 GiB reais.
