import { Injectable, Logger } from '@nestjs/common';
import Parser from 'rss-parser';
import { safeFetch } from '../common/safe-url';
import { ContentExtractionService } from '../content-extraction/content-extraction.service';
import { CuratedFeedsService } from './curated-feeds.service';
import { isNonArticleFeedItem } from './feed-item-filter';

export interface FeedItem {
    title: string;
    link: string;
    sourceName: string;
    feedId: string;
    contentHtml?: string;
    description?: string;
    author?: string;
    imageUrl?: string;
}

/**
 * parses all active admin-curated RSS feeds, used to populate the
 * `CuratedArticle` table for the public Discover page.
 */
@Injectable()
export class CuratedFeedFetchingService {
    private readonly logger = new Logger(CuratedFeedFetchingService.name);
    private readonly parser: Parser;

    constructor(
        private readonly curatedFeedsService: CuratedFeedsService,
        private readonly contentExtractionService: ContentExtractionService,
    ) {
        this.parser = new Parser({
            timeout: 15000,
            headers: {
                'User-Agent': 'LaterLeaf/1.0 (+https://laterleaf.com)',
                Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
            },
            customFields: {
                item: [['content:encoded', 'contentEncoded']],
            },
        });
    }

    /**
     * Fetches and parses all active curated RSS feeds from the database.
     * @returns A flattened array of all articles from all feeds.
     */
    async fetchAllFeeds(): Promise<FeedItem[]> {
        this.logger.log('Starting to fetch all curated feeds from database...');
        const allItems: FeedItem[] = [];

        const feeds = await this.curatedFeedsService.findActive();
        this.logger.log(`Found ${feeds.length} active curated feeds in the database.`);

        for (const feedConfig of feeds) {
            try {
                const response = await safeFetch(feedConfig.url, {
                    headers: {
                        'User-Agent': 'LaterLeaf/1.0 (+https://laterleaf.com)',
                        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
                    },
                    timeoutMs: 15000,
                });
                if (!response.ok) {
                    throw new Error(`HTTP Error ${response.status}: ${response.statusText}`);
                }
                let xmlText = await response.text();
                const firstAngleBracket = xmlText.indexOf('<');
                if (firstAngleBracket > 0) {
                    xmlText = xmlText.slice(firstAngleBracket);
                }
                const feed = await this.parser.parseString(xmlText);
                this.logger.log(`Fetched ${feed.items.length} items from ${feedConfig.name}`);

                let skippedNonArticles = 0;
                feed.items.forEach((item) => {
                    if (item.title && item.link) {
                        if (isNonArticleFeedItem(item)) {
                            skippedNonArticles++;
                            return;
                        }
                        const rawContent = (item as { contentEncoded?: string }).contentEncoded || item.content;
                        const { cleanHtml, imageUrl } = this.contentExtractionService.processFeedHtml(rawContent);

                        let finalImageUrl = imageUrl;
                        if (
                            !finalImageUrl &&
                            item.enclosure?.url &&
                            item.enclosure.type?.startsWith('image/')
                        ) {
                            finalImageUrl = item.enclosure.url;
                        }

                        allItems.push({
                            title: item.title,
                            link: item.link,
                            sourceName: feedConfig.name,
                            feedId: feedConfig.id ?? '',
                            contentHtml: cleanHtml,
                            description: item.contentSnippet || item.summary,
                            author: item.creator,
                            imageUrl: finalImageUrl,
                        });
                    }
                });
                if (skippedNonArticles > 0) {
                    this.logger.log(
                        `Skipped ${skippedNonArticles} non-article (podcast/audio/video) items from ${feedConfig.name}`,
                    );
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.error(`Failed to fetch or parse feed: ${feedConfig.name} (${feedConfig.url}) - ${message}`);
            }
        }

        this.logger.log(`Finished fetching. Found ${allItems.length} total items.`);
        return allItems;
    }
}
