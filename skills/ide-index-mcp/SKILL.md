---
name: ide-index-mcp
description: Usage guide for mcp__intellij-index__* tools (JetBrains semantic navigation, find usages, hierarchies, rename/move/safe-delete refactors, diagnostics). Load before first using those tools in a session.
---

# IntelliJ Index MCP

Semantic code intelligence from the open JetBrains IDE. Use it for **semantic** questions (usages, definitions, hierarchies, refactors); `rg`/Read stay fine for plain text and reading files. The project must be open in the IDE.

## Exposed tools

| Need | Tool |
|---|---|
| Usages of a symbol | `ide_find_references` |
| Definition | `ide_find_definition` |
| Callers / callees | `ide_call_hierarchy` (`direction: "callers" \| "callees"`) |
| Inheritance | `ide_type_hierarchy`, `ide_find_implementations`, `ide_find_super_methods` |
| Find class / file | `ide_find_class` (classes only, CamelCase abbrev OK), `ide_find_file` |
| Text search with IDE scope | `ide_search_text` (plain substring; regex needs `"regex": true`) |
| Rename / move / delete | `ide_refactor_rename`, `ide_move_file`, `ide_refactor_safe_delete` (Java/Kotlin) |
| Errors in a file | `ide_diagnostics` (`file` or small `files` batch; `maxProblems` bounds output) |
| Build / tests | `ide_build_project`, `ide_run_tests` |
| Index & project state | `ide_index_status`, `ide_project_status`, `ide_sync_files`, `ide_create_module` |

Other tools in the docs (`ide_read_file`, `ide_open_project`, `ide_symbol_info`, `ide_file_structure`, …) are disabled in this IDE; don't call them. If one is truly needed, ask the user to enable it in Settings → Tools → Index MCP Server → Exposed Tools.

## Rules

1. **Positions are 1-based**; the column must land on the symbol name (for `a.b()`, on `b`).
2. **Project paths are relative** to the project root. Pass library paths / `jar://` URLs back unchanged.
3. **Reuse `symbolId`** from search results via `target: {symbolId}` instead of re-specifying positions. Rediscover on `SYMBOL_ID_EXPIRED`.
4. **Preview refactors**: call rename / safe-delete with `dryRun: true`, check `canApply`, conflicts and `affectedFiles`, then apply.
5. **Scope narrowly**: `scope` (`project_files` default, `project_production_files`, `project_test_files`, `project_and_libraries`) and `paths` globs (`!` excludes) on search/reference tools — cheaper than filtering results yourself.
6. **After editing files with Edit/Write**, if results look stale or missing, call `ide_sync_files` (optionally with `paths`) and retry.
7. **Dumb mode / "index not ready"** is transient: poll `ide_index_status` until `isDumbMode: false`, then retry the same call. Treat a symbol as missing only after that.
8. `project_path` (absolute) only when several projects are open.

## Parameter details

`references/tools-reference.md` (~80 KB) covers every tool. Don't read it whole: `rg -n -A 40 '^#+ .*ide_<tool>' references/tools-reference.md` for the one you need.
