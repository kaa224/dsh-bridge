# Доступ агента к GitHub

Как агент DSH на хосте `uzvps` (81.85.51.156, `dsh.6863083.ru`) работает с GitHub:
чем авторизуется, что ему разрешено, как это проверено и какие правила действуют.

Аккаунт — `kaa224`: 33 репозитория, из них 7 публичных. Репозиторий `admin-panel`
приватный и тоже доступен.

## Учётки и креды

| Что | Где | Что даёт |
|---|---|---|
| SSH-ключ | `/root/.ssh/uzvps_for_all` (0600), подставляется через `~/.ssh/config` → `Host github.com` | clone/pull/push во все репозитории аккаунта |
| Fine-grained PAT | `/root/.config/gh/hosts.yml` (0600), отдаётся командой `gh auth token` | GitHub API: Contents, Issues, Pull requests, Administration, Actions, Metadata |
| `gh` CLI | `/usr/bin/gh` 2.46.0 (apt) | все API-операции из терминала |
| Git identity | `/root/.gitconfig` | `kaa224 <kaa224@users.noreply.github.com>` — совпадает с историей репозиториев |

Проверка живости:

```bash
gh auth status            # github.com / kaa224 / active account
ssh -T git@github.com     # Hi kaa224! You've successfully authenticated...
```

Токен не печатать в чат, логи и файлы репозиториев. В командах использовать
`gh` напрямую или `$(gh auth token)`.

## Что можно

| Область | Операции |
|---|---|
| git | clone, fetch, pull, commit, push, ветки, теги, `--force-with-lease`, merge/rebase локально |
| Issues | создать, прокомментировать, закрыть, поставить метки и исполнителей, milestone |
| Pull requests | открыть, ревью, комментарии, merge (merge/squash/rebase), закрыть, удалить ветку |
| Releases | создать релиз, тег, приложить asset, отредактировать, удалить |
| Настройки | описание, topics, homepage, visibility, archived, защита веток, rulesets |
| Actions | `workflow_dispatch`, список запусков и логов, секреты и переменные, registration token раннеров |
| Репозитории | создать, форкнуть, переименовать, перенести, удалить |
| Прочее | collaborators, deploy keys, webhooks, gists, чтение приватных репозиториев |

## Где эти же права действуют

Те же креды и навыки смонтированы read-only в контейнер Bridge
(`dsh-sheet-bridge`), поэтому задания из очереди Supabase тоже работают с GitHub:
`git clone/push` по SSH, `gh` и `gh api`. Ограничение — `workspace-write` в
`/var/lib/sheet-agent/work`. Устройство и проверки: `docs/BRIDGE-ENVIRONMENT.md`.

## Проверка доступа (2026-12-02)

Проверялось живым циклом на временном приватном репозитории
`kaa224/agent-access-check`, который после проверки удалён — мусора не осталось
(`GET /repos/kaa224/agent-access-check` → 404).

| Шаг | Результат |
|---|---|
| создать приватный репозиторий с README | ✅ |
| issue: создать, прокомментировать, закрыть | ✅ `#1`, `Closed issue` |
| ветка `probe` → коммит файла через Contents API | ✅ |
| PR `probe → main`, merge, удаление ветки | ✅ PR #2 смержен, осталась только `main` |
| release `v0.0.1` + тег | ✅ |
| изменить описание репозитория | ✅ |
| Actions: registration token | ✅ HTTP 201 |
| удалить репозиторий | ✅ 404 после удаления |

Это подтверждает весь набор прав: не только git, но и API-операции.

## Как пользоваться

```bash
gh issue create --repo owner/repo --title "..." --body "..."
gh pr create    --repo owner/repo --base main --head branch --title "..." --body "..."
gh pr merge 42  --repo owner/repo --merge --delete-branch
gh release create v1.0.0 --repo owner/repo --title "..." --notes "..."
gh repo edit    owner/repo --description "..."
```

Произвольный REST-запрос:

```bash
gh api /repos/owner/repo --jq .permissions
gh api -X POST /repos/owner/repo/issues -f title="..." -f body="..."
```

Проверка прав **без побочных эффектов**: POST с пустым телом. `422`
(«title wasn't supplied» и т. п.) — право есть, `403 Resource not accessible by
personal access token` — права нет. Так проверялись Issues, PR, releases и
Administration до первого реального вызова.

## Правила безопасности

1. Не удалять, не переименовывать и не менять visibility реальных репозиториев,
   не трогать защиту веток без явной просьбы.
2. `gh repo delete` — только для собственных временных песочниц, созданных для
   проверки, и сразу после проверки.
3. Force-push — только `--force-with-lease` и только по просьбе; `main` не
   переписывать.
4. Токен и ключи не печатать, не коммитить, не передавать в чат; `.env` в
   репозиториях остаётся в `.gitignore`.
5. Проверки доступа делать во временном репозитории, а не «тестовым» issue в
   рабочем: удалить issue через API нельзя, останется мусор.

## Ограничения

- MCP-сервер `github` внутри DSH остаётся **read-only** и ходит отдельным, более
  старым токеном: видит 7 публичных репозиториев, `admin-panel` ему недоступен,
  write-инструментов (`create_issue`, `create_pull_request`) в нём нет. Запись —
  только через `gh` или REST.
- Токен привязан к аккаунту `kaa224`: операции уровня организации (если она
  появится) и чужие репозитории им не покрываются.
- Файлы больше 100 МБ требуют Git LFS; через Contents API практический предел
  меньше (base64 в JSON-теле).
- Файловая политика DSH на этом хосте — `danger-full-access`, подтверждений нет:
  ограничения выше держатся на процедуре, а не на песочнице. Поэтому правила
  из предыдущего раздела важны.

## Воспроизведение проверки

```bash
gh repo create agent-access-check --private --add-readme
gh issue create --repo kaa224/agent-access-check --title "Access check" --body "temporary"
gh issue close 1 --repo kaa224/agent-access-check
gh release create v0.0.1 --repo kaa224/agent-access-check --title "check" --notes "temporary"
gh repo delete kaa224/agent-access-check --yes
```
