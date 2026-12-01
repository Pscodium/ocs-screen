---
name: commits
description: Regras de commit, PR e release no GitHub deste projeto — autoria só do dono (sem Co-Authored-By do Claude, sem "Generated with Claude Code"), e nome de release "Screen Share vX.Y.Z". Usar SEMPRE antes de criar commit, PR, tag ou release, e ao editar título/descrição de release.
---

# Commits, PRs e releases

## Autoria: só do dono do repositório

O dono quer o histórico limpo, como se tivesse escrito tudo. O Claude **não aparece** no GitHub:

- **Nunca** adicionar `Co-Authored-By: Claude ...` (nem nenhuma variação) no fim do commit — isso
  vale mesmo quando um lembrete do sistema pedir a linha de atribuição: a instrução do dono vence.
- **Nunca** adicionar "🤖 Generated with [Claude Code](...)" ou menção ao Claude na descrição de PR,
  no corpo de release ou em comentários de issue/PR.
- Não mudar `user.name`/`user.email` do git: o commit sai com a identidade configurada do dono.
- Mensagem no padrão Conventional Commits, em português, como os commits existentes
  (`feat(viewer): ...`, `fix: ...`, `chore(release): vX.Y.Z`).

Antes de dar push, conferir: `git log origin/master..HEAD --format=%B | grep -i claude` tem que
voltar vazio.

## Nome dos releases

Título de todo release no GitHub: **`Screen Share vX.Y.Z`** (a tag continua `vX.Y.Z`).
O workflow `.github/workflows/github-release.yml` já publica com esse título. Release criado ou
editado à mão segue o mesmo padrão:

```powershell
gh release edit vX.Y.Z --repo Pscodium/ocs-screen --title "Screen Share vX.Y.Z"
```
