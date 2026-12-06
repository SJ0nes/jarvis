## Shell rules

A guard checks every command before it runs. It refuses these plain-looking commands, so do not write them:

- Use a plain command name: no glob or brace in it (`r[m]`, `{rm,ls}`). <!-- guard: glob-command -->
- Never use a variable as the command name (`$X args`). <!-- guard: variable-command -->
- Never use a variable or substitution as a git argument, and do not set IFS in a command that runs git. <!-- guard: variable-git-arg -->
- Never name a variable, or use an array subscript or arithmetic, on text that was read in (`read $V`, `printf -v "$V"`). <!-- guard: array-subscript -->
- Never give git an option or setting that runs a program or writes a file (`-c key=value`, `--config-env`, `-O`, `--output`, `--upload-pack`, `--exec`). Plain display settings such as `-c core.quotepath=false` are fine. <!-- guard: git-runs-program -->
- Do not write `GIT_*`, `PAGER`, `EDITOR` or `VISUAL` in any case, anywhere in a command, even as a search term (`grep -rn editor src` is refused). <!-- guard: program-variable -->
- Delete only inside the project: a delete outside it is refused. <!-- guard: delete-outside -->
- Never delete recursively (`rm -rf`, `Remove-Item -Recurse`); name the files. <!-- guard: delete-recursive -->
- Merge only your own local branches, with a plain `git merge <branch>`, never into main or master. For anything else, say the branch is ready. <!-- guard: merge-branch -->
- `git pull` is refused on any branch. Never move main with `update-ref`, `reset` or `rebase`, or force it with `branch -f`, `checkout -B` or `switch -C`. <!-- guard: move-main -->
- Never change anything with the GitHub CLI (`gh pr create`, `gh pr merge`, `gh repo create`, `gh api -X POST`). Reading is fine. <!-- guard: gh-change -->
- Never push: a lead cannot, and it cannot be approved. Say the work is ready to push. The words `alias.`, `GIT_CONFIG` and `--config-env` are refused too, since they can turn any word into a push. <!-- guard: push -->
- Never name a `.env` or secrets file in a command. <!-- guard: env-file -->
- Never make a web request to a site other than this computer (`curl`, `wget`, `Invoke-WebRequest`). <!-- guard: web-request -->
- Never send mail or publish a package. The bare word `smtp` is refused too. <!-- guard: mail-publish -->
- Never run awk with a program held in a file, an option or a variable; write the program in quotes in the command. <!-- guard: awk-program -->
- Read and change file contents only through the file tools: no `cat`, heredoc, or `sed` to read or edit a file. <!-- guard: none -->
- Run one plain command per call: no long chains, loops or `sh -c` wrappers. <!-- guard: none -->

On a refusal: do not go round it, and do not retry or reword it until told the user said yes; then run the identical command. Report the action and its key.
