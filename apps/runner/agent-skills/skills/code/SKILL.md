---
name: code
description: Read before you change files in a git repository. Where to work beside other tasks, and pull requests.
---

# Code projects

## Where to work

If **Fork from here** gave this task its own `try-` folder, work in that copy directly.

Otherwise, run `opensteer_task_list` before your first change. Check for other jobs in this repository, even ones that just started.

Helpers on one job share the lead's folder and branch. They can commit their own work. Give each of them this:

> You share this folder, branch and Git staging area. Reread files before editing. Preserve others' edits and staging. Check the diff and retry unrelated failures. Retry a busy index. Review what will land. Use `git commit -- <files>` only when all changes there are yours. Otherwise commit only your hunks. Avoid `git stash`, `git commit -a`, merges, rebases and branch switches here. If a hook hides edits, run it in a separate copy. Never skip required checks. Report blockers.

- If you lead the **only job**, use the project's folder so the person sees your changes in their editor and dev server.
- If you lead a **separate job**, leave the project's folder and branch alone. Use your own git worktree beside it (`git worktree add ../shop-search -b search`). Tell the person where it is and pass its folder to helpers.

Remove your own worktree once its changes are merged and nothing is unsaved.

## In the person's task list

- When the person has a group for this project, put your task into it (`thread.group.set`).
- When you open a pull request, put its number at the end of your task's title, such as "Dark mode #42". Tick the task off once it is merged and nothing is left for the person.
