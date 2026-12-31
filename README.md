# faxina-agentes

A Claude Code skill that shows what AI coding agents leave on your disk, and cleans it up only after you choose the items and confirm in a Mac window.

[English](#english) · [Português](#português) · [Español](#español)

## English

Claude Code, Codex and Cursor leave things behind: git worktrees, `node_modules`, `.next`, package caches and old conversations. *Faxina* is Portuguese for a thorough house cleaning.

The hard part is telling leftovers from work that exists nowhere else. This skill keeps anything it is not sure about and tells you why.

### What it does with each thing

| Item | What happens |
|---|---|
| Git worktrees | To the Trash, only if the work is already on the default branch of your git server |
| `node_modules` | **Deleted for good** if a lockfile tracked by git, in the same folder, lists every top-level package. Otherwise, to the Trash |
| `.next` | **Deleted for good** if there is a `package.json` beside it. Otherwise, to the Trash |
| Caches of pip, npm, pnpm and uv | **Deleted for good**, through each tool's own command |
| Claude Code conversations from the terminal | To the Trash, only the ones you pick |
| Claude desktop app and Codex conversations | Size only. Delete them in the app or with `codex delete` |
| Other apps' data, databases, running processes | Never cleaned |

### What it never offers

- A worktree with uncommitted or untracked files, a merge or rebase left halfway, or commits that are not on the server.
- A worktree with files git ignores that may be unique, such as `.env` or `dist`.
- Anything open in a running program, or a worktree touched in the last 24 hours.
- Anything it could not read or check.
- Anything in a project whose own git settings can run programs. The skill warns you and leaves that project alone.

### How a cleanup goes

1. It scans, without changing your files.
2. It lists what can go, with size and destination.
3. You choose the items, up to 10 at a time.
4. A Mac window lists them again. Cancel is the default, and no answer means no.
5. It checks everything once more, then cleans and tells you what stayed and why.

Items sent to the Trash can be put back with `restore`, until you empty the Trash. Items deleted for good come back only when you reinstall or rebuild.

### Requirements

- **To clean:** macOS 15 or later.
- **To scan only:** written for Windows and Linux too, but not tested there.
- Node.js 20+ and git 2.36+. No packages to install.

The scripts' output and the confirmation window are in Portuguese. Claude explains them in your language.

### Install

```bash
git clone https://github.com/jasonmello/faxina-agentes.git ~/.claude/skills/faxina-agentes
```

Start a new Claude Code session, then type `/faxina-agentes` or say "my disk is full". To update: `git -C ~/.claude/skills/faxina-agentes pull`.

### Privacy

The scripts have no telemetry and send your files nowhere. Their only network use is asking your git server which commits it has. Plans and the cleanup history stay in `~/.local/state/faxina-agentes`. Claude does read the scripts' output, which includes folder names, branch names and sizes, as with any command it runs.

### Limits you should know

- This is new. It has automated tests, including a round trip through the real Trash, but little real-world use. Start with one small item and keep a backup.
- If you edited a package by hand inside `node_modules`, the skill does not notice, and the edit is lost.
- Removing a conversation leaves copies of edited files and your prompt history elsewhere in `~/.claude`. Do not use this to erase sensitive data.
- The confirmation protects against mistakes, not against a malicious program that already controls your account.

The rules and the reasons behind them are in [DESIGN.md](DESIGN.md).

### Tests

```bash
node --test tests/*.test.mjs
```

### License

[Apache 2.0](LICENSE). You may use, change and share it, including commercially. If you share it or something built from it, keep the license and the [NOTICE](NOTICE) file that credits Jason Mello, and say what you changed.

The idea came from [a post by @Anderodev](https://x.com/Anderodev/status/2138340659710791971) and its replies.

## Português

Uma skill do Claude Code que mostra o que os agentes de IA deixam no seu disco (worktrees do git, `node_modules`, `.next`, caches e conversas antigas) e só limpa depois que você escolhe os itens e confirma numa janela do Mac.

Ela não oferece trabalho sem commit nem commits que não estão no servidor. Worktrees e conversas vão para a Lixeira e podem voltar. `node_modules`, `.next` e caches que dá para baixar ou gerar de novo são **apagados de vez**. A limpeza exige macOS 15 ou mais novo; no Windows e no Linux ela só varre, e isso ainda não foi testado.

Para instalar, use o comando [acima](#install), abra uma sessão nova e digite `/faxina-agentes`. A licença é a Apache 2.0: pode usar, mudar e compartilhar, mas quem redistribuir precisa manter o arquivo [NOTICE](NOTICE), com o crédito a Jason Mello.

## Español

Una skill de Claude Code que muestra lo que los agentes de IA dejan en tu disco (worktrees de git, `node_modules`, `.next`, cachés y conversaciones antiguas) y solo limpia después de que eliges los elementos y confirmas en una ventana del Mac.

No ofrece trabajo sin commit ni commits que no están en el servidor. Los worktrees y las conversaciones van a la Papelera y se pueden recuperar. `node_modules`, `.next` y las cachés que se pueden descargar o generar de nuevo se **borran definitivamente**. La limpieza requiere macOS 15 o posterior; en Windows y Linux solo analiza, y eso aún no se ha probado. La ventana de confirmación está en portugués.

Para instalarla, usa el comando de [arriba](#install), abre una sesión nueva y escribe `/faxina-agentes`. La licencia es Apache 2.0: puedes usarla, modificarla y compartirla, pero quien la redistribuya debe conservar el archivo [NOTICE](NOTICE), con el crédito a Jason Mello.
