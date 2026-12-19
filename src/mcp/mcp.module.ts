import { Module } from '@nestjs/common';
import { McpController } from './mcp.controller';
import { McpOAuthMetadataController } from './mcp-oauth-metadata.controller';
import { McpOAuthService } from './mcp-oauth.service';
import { McpService } from './mcp.service';
import { UsersModule } from '../users/users.module';
import { ArticlesModule } from '../articles/articles.module';
import { CollectionsModule } from '../collections/collections.module';
import { GenaiModule } from '../genai/genai.module';
import { StorageModule } from '../storage/storage.module';
import { JobQueueModule } from '../jobs/job-queue.module';
import { RateLimitModule } from '../common/rate-limit/rate-limit.module';

@Module({
    imports: [
        UsersModule,
        ArticlesModule,
        CollectionsModule,
        GenaiModule,
        StorageModule,
        JobQueueModule,
        RateLimitModule,
    ],
    controllers: [McpController, McpOAuthMetadataController],
    providers: [McpService, McpOAuthService],
})
export class McpModule {}
