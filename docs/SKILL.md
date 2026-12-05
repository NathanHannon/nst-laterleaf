---
name: laterleaf
description: Search, read, highlight, and save articles, PDFs, notes, and collections in the user's LaterLeaf library via MCP.
---

# LaterLeaf MCP Skill

Use the `laterleaf` MCP server to interact with the user's personal LaterLeaf reading library (web articles, uploaded PDFs, saved notes, highlights, and collections).

## Connection

- **Transport:** Streamable HTTP (remote MCP)
- **Endpoint:** `https://api.laterleaf.com/api/v1/mcp` *(or the URL shown in the user's LaterLeaf Settings)*
- **Auth:** `Authorization: Bearer ll_mcp_<userId>.<secret>` *(generated in LaterLeaf → Settings → Connect to AI)*

```json
{
  "mcpServers": {
    "laterleaf": {
      "url": "https://api.laterleaf.com/api/v1/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_LATERLEAF_MCP_TOKEN>"
      }
    }
  }
}
```

## Available Tools

| Tool | Purpose |
| :--- | :--- |
| `search_library` | Semantic pgvector search across web articles, PDFs, and notes. Use this first when looking for a topic or concept. |
| `list_library` | Browse saved items with filters (`status`, `bookmarkedOnly`, `includeArchived`, `sourceType`, `maxReadingMinutes`, `limit`). |
| `get_article` | Fetch full metadata, AI summary, highlights, and clean text (up to 25,000 chars) for an item by ID. |
| `list_highlights` | Retrieve the user's saved highlights and margin notes, optionally filtered by keyword. |
| `list_collections` | List all collections, or pass `collectionId` to inspect the articles inside a specific collection. |
| `save_note` | Save a structured text or Markdown note (up to 64 KB) directly into LaterLeaf with automatic semantic indexing. |
| `synthesize_collection` | **[Pro]** Synthesize up to 12 articles in a collection into a structured Markdown research brief. |
| `generate_podcast_overview` | **[Pro]** Generate (or return the cached audio URL for) a multi-speaker AI podcast overview of any saved article or PDF. |
| `generate_morning_briefing` | **[Pro]** Generate a personal Morning Briefing audio episode from the user's newest unread articles. |

## Guidelines

1. **Search before fetching full text:** Call `search_library` or `list_library` first to find relevant IDs, then call `get_article` only on the top matches.
2. **Use highlights for personal context:** Call `list_highlights` when the user asks what *they* noted, quoted, or underlined on a topic.
3. **Always cite sources:** Include the article/document title and original URL (when available) when answering from the user's library.
4. **Keep saved notes clean:** When using `save_note`, give it a concise descriptive title and clean Markdown structure.
5. **Protect credentials:** Never echo, log, or commit the user's `ll_mcp_...` Bearer token.
