import {
    Controller,
    Delete,
    Get,
    Headers,
    HttpCode,
    HttpStatus,
    Post,
    Req,
    Res,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { RateLimitService } from '../common/rate-limit/rate-limit.service';
import { McpService } from './mcp.service';
import {
    generateMcpToken,
    parseMcpToken,
    verifyMcpTokenHash,
} from './mcp-token.utils';

@Controller('mcp')
export class McpController {
    constructor(
        private readonly mcpService: McpService,
        private readonly usersService: UsersService,
        private readonly rateLimitService: RateLimitService,
    ) {}

    private buildEndpointUrl(req: Request): string {
        const publicApiBase = process.env.PUBLIC_API_URL?.replace(/\/+$/, '');
        if (publicApiBase) {
            return `${publicApiBase}/api/v1/mcp`;
        }
        const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'http';
        const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
        return `${proto}://${host}/api/v1/mcp`;
    }

    @Get('skill.md')
    getSkillMarkdown(@Req() req: Request, @Res() res: Response): void {
        const endpointUrl = this.buildEndpointUrl(req);
        const markdown = [
            '---',
            'name: laterleaf',
            'description: Search, read, highlight, and save articles, PDFs, notes, and collections in the user\'s LaterLeaf library via MCP.',
            '---',
            '',
            '# LaterLeaf MCP Skill',
            '',
            'Use the `laterleaf` MCP server to work with the user\'s personal LaterLeaf reading library (web articles, uploaded PDFs, saved notes, highlights, and collections).',
            '',
            '## Connection',
            '',
            `- **Transport:** Streamable HTTP (remote MCP)`,
            `- **Endpoint:** \`${endpointUrl}\``,
            '- **Auth:** `Authorization: Bearer ll_mcp_<userId>.<secret>` (generated in LaterLeaf → Settings → Connect to AI)',
            '',
            '## Available Tools',
            '',
            '| Tool | Purpose |',
            '| :--- | :--- |',
            '| `search_library` | Semantic pgvector search across web articles, PDFs, and notes (use this first when looking for a topic). |',
            '| `list_library` | Browse saved items with filters (`status`, `bookmarkedOnly`, `sourceType`, `maxReadingMinutes`, `limit`). |',
            '| `get_article` | Fetch full metadata, AI summary, highlights, and clean text (up to 25,000 chars) by item ID. |',
            '| `list_highlights` | Retrieve the user\'s saved highlights and margin notes, optionally filtered by keyword. |',
            '| `list_collections` | List collections or pass `collectionId` to inspect the articles inside a collection. |',
            '| `save_note` | Save a structured text or Markdown note (up to 64 KB) directly to LaterLeaf with automatic semantic indexing. |',
            '| `synthesize_collection` | **[Pro]** Synthesize up to 12 articles in a collection into a structured Markdown research brief. |',
            '| `generate_podcast_overview` | **[Pro]** Generate (or return the cached MP3 URL for) a multi-speaker AI podcast overview of any saved article or PDF. |',
            '| `generate_morning_briefing` | **[Pro]** Generate a personal Morning Briefing audio episode from the user\'s newest unread articles. |',
            '',
            '## Best Practices',
            '',
            '1. **Search before fetching full text:** Call `search_library` or `list_library` first to find relevant IDs, then call `get_article` only on the top matches.',
            '2. **Prefer highlights when synthesizing:** Call `list_highlights` when the user asks what *they* noted or quoted on a topic.',
            '3. **Always cite sources:** Include the article/document title and original URL (when present) when answering from the user\'s library.',
            '4. **Respect privacy:** Never log, echo, or commit the user\'s `ll_mcp_...` Bearer token.',
            '',
        ].join('\n');

        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.status(200).send(markdown);
    }

    @Get('status')
    @UseGuards(ClerkAuthGuard)
    async getStatus(
        @CurrentUser() currentUser: ClerkUserProfile,
        @Req() req: Request,
    ): Promise<{ configured: boolean; endpointUrl: string }> {
        const user = await this.usersService.findByClerkIdOrThrow(currentUser.clerkId);
        const withHash = await this.usersService.findByIdWithMcpTokenHash(user.id);
        return {
            configured: Boolean(withHash?.mcpTokenHash),
            endpointUrl: this.buildEndpointUrl(req),
        };
    }

    @Post('token')
    @UseGuards(ClerkAuthGuard)
    async rotateToken(
        @CurrentUser() currentUser: ClerkUserProfile,
        @Req() req: Request,
    ): Promise<{ token: string; endpointUrl: string }> {
        const user = await this.usersService.findByClerkIdOrThrow(currentUser.clerkId);
        const { token, hash } = generateMcpToken(user.id);
        await this.usersService.setMcpTokenHash(user.id, hash);
        return {
            token,
            endpointUrl: this.buildEndpointUrl(req),
        };
    }

    @Delete('token')
    @UseGuards(ClerkAuthGuard)
    @HttpCode(HttpStatus.NO_CONTENT)
    async revokeToken(@CurrentUser() currentUser: ClerkUserProfile): Promise<void> {
        const user = await this.usersService.findByClerkIdOrThrow(currentUser.clerkId);
        await this.usersService.setMcpTokenHash(user.id, null);
    }

    /**
     * Stateless Streamable HTTP MCP endpoint.
     * Clients authenticate with `Authorization: Bearer ll_mcp_<userId>.<secret>`.
     */
    @Post()
    async handleMcpPost(
        @Headers('authorization') authHeader: string | undefined,
        @Req() req: Request,
        @Res() res: Response,
    ): Promise<void> {
        const rawToken = authHeader?.startsWith('Bearer ')
            ? authHeader.slice('Bearer '.length).trim()
            : '';
        const parsed = parseMcpToken(rawToken);
        if (!parsed) {
            throw new UnauthorizedException('Invalid or missing MCP Bearer token.');
        }

        const user = await this.usersService.findByIdWithMcpTokenHash(parsed.userId);
        if (!user || !verifyMcpTokenHash(rawToken, user.mcpTokenHash)) {
            throw new UnauthorizedException('Invalid or revoked MCP Bearer token.');
        }

        await this.rateLimitService.enforce(user.id, 'mcp', [
            { limit: 60, windowSeconds: 60, label: '60 per minute' },
            { limit: 600, windowSeconds: 3600, label: '600 per hour' },
        ]);

        const server = this.mcpService.createServerForUser(user);
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
        });

        res.on('close', () => {
            void transport.close();
            void server.close();
        });

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    }
}
