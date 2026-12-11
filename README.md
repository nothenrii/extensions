# Extensions

Sources for Omnia Reader. The app installs `index.min.json` by URL:

```text
https://raw.githubusercontent.com/nothenrii/extensions/main/index.min.json
```

- `sources/<id>.json`: one readable file per source. Edit these.
- `index.min.json`: generated. Don't edit by hand.

Add or update sources with `/omnia-create-source` in Claude Code, or with the
source tool described in omniaReader's `docs/AUTHORING-SOURCES.md`.
