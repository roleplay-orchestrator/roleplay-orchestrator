# Roleplay Orchestrator

Движок для долгих ролевых историй с ИИ: каждый персонаж знает только то, что видел; правда о мире хранится в данных (журнал событий), а не в «памяти» модели; совместим с карточками RisuAI, CCv3 и CCv2.

- План проекта: [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)
- Как именно строим: [docs/ROADMAP.md](docs/ROADMAP.md)
- Журнал работ: docs/PROGRESS.md

## Быстрый старт (разработка)

```bash
npm install
npx @blockrun/clawrouter        # бесплатный OpenAI-совместимый прокси на :8402 (в отдельном терминале)
cp .env.example .env
git config core.hooksPath .githooks   # сканер секретов перед каждым коммитом
npm test
```

Лицензия: GPL-3.0 (см. [ADR-0001](docs/adr/0001-license.md)).
