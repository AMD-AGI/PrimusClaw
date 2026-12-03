<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# Transcripts captured from Claude Code

Each `.jsonl` file is a stretch of a conversation transcript written by a real Claude Code in a tmux pane (2.1.334, and 2.1.335 where the table says), with the
words, the working directory, the session, the request and the message ids replaced and the attachments cut down to their type:
the lines keep the fields, their order and their `uuid` / `parentUuid` links as Claude Code wrote them. The prompts are
`prompt one`, `prompt two` and the answers `answer one`, `answer two`; `, edited` is the same prompt after the person changed it.

| File | What was done in the terminal |
|---|---|
| `esc-before-output-first-prompt.jsonl` | The first prompt of a conversation, Esc at once (Claude Code puts the text back into the box), edited and sent again. |
| `esc-before-output-later-turn.jsonl` | The same after an answered turn. |
| `esc-before-output-first-prompt-with-hooks.jsonl` | The first prompt again (2.1.335), with hooks installed: the prompt sent in its place is written under the last attachment of the first one, not with its parent. |
| `esc-before-output-twice.jsonl` | Esc at once twice in a row, then the third prompt is sent. |
| `esc-after-output.jsonl` | Esc after part of the answer was written (Claude Code keeps the prompt on the screen and writes `[Request interrupted by user]`), then a new prompt. |
| `esc-with-queued-prompt.jsonl` | A second prompt typed while the first ran, then Esc: the first is interrupted and the queued one runs. |
| `normal-turns.jsonl` | Two prompts, each answered. |
| `rewind-over-answered-turn.jsonl` | The terminal's own rewind (Esc twice, "Restore conversation") over an answered turn, then the prompt sent again (2.1.335). |
