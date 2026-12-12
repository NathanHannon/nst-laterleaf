import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UsersModule } from '../users/users.module';
import { CollectionsModule } from '../collections/collections.module';
import { ArticlesModule } from '../articles/articles.module';
import { TagsModule } from '../tags/tags.module';
import { ContentExtractionModule } from '../content-extraction/content-extraction.module';
import { UserArticle } from '../articles/entities/user-article.entity';
import { WorkosWebhookController } from './workos-webhook.controller';
import { RevenuecatWebhookController } from './revenuecat-webhook.controller';
import { NewsletterWebhookController } from './newsletter-webhook.controller';

@Module({
    imports: [
        TypeOrmModule.forFeature([UserArticle]),
        UsersModule,
        CollectionsModule,
        ArticlesModule,
        TagsModule,
        ContentExtractionModule,
    ],
    controllers: [
        WorkosWebhookController,
        RevenuecatWebhookController,
        NewsletterWebhookController,
    ],
})
export class WebhooksModule { }
