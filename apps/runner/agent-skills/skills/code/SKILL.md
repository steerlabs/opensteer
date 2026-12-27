---
name: code
description: Read before you change files in a git repository. Where to work beside other tasks, and pull requests.
---

# Code projects

## Where to work

If **Fork from here** gave this task its own `try-` folder, work in that copy directly.

Otherwise, run `opensteer_task_list` before your first change. Another task may be at work in the same repository, even one that started this second.

- **None is:** work in the project's folder itself, and make no worktree. The person's editor and dev server show that folder, and a change anywhere else looks to them like nothing happened.
- **One is:** leave that folder as it is, its branch too, and work in a git worktree of your own beside it, such as `git worktree add ../shop-search -b search`. Tell the person where it is.

## In the person's task list

- When the person has a group for this project, put your task into it (`thread.group.set`).
- When you open a pull request, put its number at the end of your task's title, such as "Dark mode #42". Tick the task off once it is merged and nothing is left for the person.
