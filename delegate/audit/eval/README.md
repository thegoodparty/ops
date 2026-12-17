# Audit corpus scoring

Scores one tool's findings against a planted-bug corpus. The corpus is a directory with `cases/<id>/expected.json` and `controls/<id>/expected.json`.

`expected.json` is `{ id, kind: "bug" | "control" | "cross-file", cwe?, path, line, description, paths?, logic? }`. A cross-file case lists its other locations in `paths: [{ path, line }]`. `logic: true` marks logic bugs.

Each tool's adapter writes `{ tool, costUsd?, wallTimeMs?, refusals?, findings: [{ path, line, endLine?, title, description?, severity?, cwe? }] }`.

    npm run audit:score -- --corpus <dir> --findings <file> --out <file> [--window N]

A finding hits a case when the path matches and its line range is within `--window` lines (default 10) of the case line or any `paths` entry. Each finding matches the nearest case or control only. Findings on a control are false positives. Findings that match nothing are `unknown` for a human to judge and are not counted as false positives.

The result has `recall`, `logicRecall`, `perCase`, `falsePositives`, `fpPer10Findings`, `unknown`, `refusals`, `costUsd`, `wallTimeMs`. Recall is null when the corpus has no matching cases. Limitation: a cross-file hit does not check that the description names the missing check.
