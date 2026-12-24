# Claude and ChatGPT

Whatever an assistant reads leaves your network and goes to that provider. The archive itself stays put.

Assistants can search and read. They can draft if you allow it. They can never confirm a send.

## Claude Desktop or Claude Code (nothing public)

Create a token under Settings with `read` (add `send:draft` if wanted). Clone this repo on the Mac, `npm ci`, then add:

```json
{
  "mcpServers": {
    "messages": {
      "command": "npm",
      "args": ["--prefix", "/path/to/messages", "run", "-s", "mcp"],
      "env": {
        "MESSAGES_URL": "http://<nas>:8787",
        "MESSAGES_TOKEN": "msg_…",
        "MESSAGES_ALLOW_DRAFTS": "false"
      }
    }
  }
}
```

## Claude.ai and ChatGPT (needs a public HTTPS address)

1. In Cloudflare Zero Trust, create a tunnel with a public hostname (say `messages-mcp.marknotton.uk`) pointing to `http://mcp:8789`. Don't put Cloudflare Access in front: the assistants can't log into it, and the server has its own OAuth.
2. Set `CF_TUNNEL_TOKEN` and `MCP_PUBLIC_URL=https://messages-mcp.marknotton.uk` in `.env`.
3. `docker compose --profile remote up -d`
4. Add a custom connector with `https://messages-mcp.marknotton.uk/mcp` and leave client ID and secret empty. ChatGPT needs developer mode.
5. On the consent page enter the admin password and choose whether it may draft.

Disconnect any app under Settings. `docker compose --profile remote down` removes public access (then `docker compose up -d`).

Check it: `curl -i -X POST https://…/mcp` should give `401` with a `WWW-Authenticate` header. If a connector fails once, remove it completely and add it again.

The sign-in design follows the one in the Notes app (dynamic registration, PKCE, one-hour access tokens, rotating refresh tokens). It has not been tried against the real Claude.ai or ChatGPT yet.
