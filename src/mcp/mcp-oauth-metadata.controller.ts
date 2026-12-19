import {
    Controller,
    Get,
    NotFoundException,
    Req,
    Res,
    VERSION_NEUTRAL,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { McpOAuthService } from './mcp-oauth.service';

/**
 * Exposes RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server
 * Metadata at the root `/.well-known/*` paths (excluded from the `/api/v1` prefix)
 * so standard OAuth 2.1 MCP clients (Gemini, Claude, ChatGPT, Cursor, etc.) can
 * automatically discover WorkOS AuthKit as the Authorization Server.
 */
@Controller({ path: '.well-known', version: VERSION_NEUTRAL })
export class McpOAuthMetadataController {
    constructor(private readonly mcpOAuthService: McpOAuthService) {}

    private buildPublicOrigin(req: Request): string {
        const publicApiBase = process.env.PUBLIC_API_URL?.replace(/\/+$/, '');
        if (publicApiBase) {
            return publicApiBase;
        }
        const proto =
            (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() ||
            req.protocol ||
            'http';
        const host =
            (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() ||
            req.get('host') ||
            'localhost:3000';
        return `${proto}://${host}`;
    }

    private sendProtectedResourceMetadata(req: Request, res: Response): void {
        const endpointUrl = `${this.buildPublicOrigin(req)}/api/v1/mcp`;
        const metadata = this.mcpOAuthService.buildProtectedResourceMetadata(endpointUrl);

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(200).json(metadata);
    }

    @Get('oauth-protected-resource')
    getProtectedResourceMetadataRoot(@Req() req: Request, @Res() res: Response): void {
        this.sendProtectedResourceMetadata(req, res);
    }

    @Get('oauth-protected-resource/api/v1/mcp')
    getProtectedResourceMetadataForMcp(@Req() req: Request, @Res() res: Response): void {
        this.sendProtectedResourceMetadata(req, res);
    }

    @Get('oauth-authorization-server')
    async getAuthorizationServerMetadata(@Res() res: Response): Promise<void> {
        const metadata = await this.mcpOAuthService.getAuthorizationServerMetadata();
        if (!metadata) {
            throw new NotFoundException('OAuth Authorization Server metadata is not configured.');
        }

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(200).json(metadata);
    }
}
