import { Module } from '@nestjs/common';
import { McpController } from './mcp.controller';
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
    controllers: [McpController],
    providers: [McpService],
})
export class McpModule {}
