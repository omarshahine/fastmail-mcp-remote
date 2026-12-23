# CLI Usage

The CLI (`cli/`) is a token-efficient alternative to MCP tools. It calls the same remote Worker but formats responses as compact text. Linked from `AGENTS.md`.

`cli/bin.sh` runs the package-local `tsx`, so install the root dependencies first (it exits with "package-local tsx runtime is not installed" otherwise):

```bash
# Setup
npm ci                                  # from the repository root, once
alias fastmail="/path/to/fastmail-mcp-remote/cli/bin.sh"
fastmail auth --url https://your-worker.example.com --team yourteam
fastmail auth --headless --url https://your-worker.example.com  # SSH / no-browser
fastmail permissions                    # Shows the access levels and tool categories of this connection
fastmail auth status                    # Shows user, server, token expiry
fastmail auth logout                    # Remove cached credentials

# Common commands
fastmail inbox                          # Recent inbox emails
fastmail email <id>                     # Read email
fastmail email search "query"           # Search
fastmail email reply <id> --body "..."  # Reply
fastmail contacts                       # List contacts
fastmail calendars                      # List calendars
```

Config stored at `~/.config/fastmail-cli/config.json` (Bearer token, 30-day TTL).
Skill file at `cli/skill.md` teaches Claude the full command surface.
