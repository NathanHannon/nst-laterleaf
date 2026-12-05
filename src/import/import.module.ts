import { Module } from '@nestjs/common';
import { ImportController } from './import.controller';
import { UsersModule } from '../users/users.module';
import { ArticlesModule } from '../articles/articles.module';
import { ContentExtractionModule } from '../content-extraction/content-extraction.module';
import { RateLimitModule } from '../common/rate-limit/rate-limit.module';

@Module({
    imports: [
        UsersModule,
        ArticlesModule,
        ContentExtractionModule,
        RateLimitModule,
    ],
    controllers: [ImportController],
})
export class ImportModule { }
