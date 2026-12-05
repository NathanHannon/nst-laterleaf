import { Injectable, Logger } from '@nestjs/common';
import {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    ListObjectsV2Command,
    DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import crypto from 'crypto';
import type { Readable } from 'stream';

/**
 * Cloudflare R2 audio upload/retrieval service backed by AWS SDK v3.
 */
@Injectable()
export class StorageService {
    private readonly logger = new Logger(StorageService.name);
    private s3: S3Client;
    private publicUrl: string;

    constructor() {
        if (
            !process.env.CF_ACCOUNT_ID ||
            !process.env.CF_R2_BUCKET_NAME ||
            !process.env.CF_R2_ACCESS_KEY_ID ||
            !process.env.CF_R2_SECRET_ACCESS_KEY ||
            !process.env.CF_PUBLIC_URL
        ) {
            throw new Error('Cloudflare R2 environment variables are not configured.');
        }

        this.s3 = new S3Client({
            region: 'auto',
            endpoint: `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
            credentials: {
                accessKeyId: process.env.CF_R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.CF_R2_SECRET_ACCESS_KEY,
            },
            forcePathStyle: false,
        });

        this.publicUrl = process.env.CF_PUBLIC_URL;
    }

    private formatBytes(bytes: number): string {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    /**
     * Uploads audio buffer to Cloudflare R2 and returns the public URL
     */
    async uploadAudio(
        articleId: string,
        audioBuffer: Buffer,
        userId: string,
        type: 'podcast' | 'single',
        options?: {
            format?: string;
            mimeType?: string;
            voice?: string;
            speed?: number;
        },
    ): Promise<string> {
        const { format = 'mp3', mimeType = 'audio/mpeg' } = options || {};

        let key: string;
        if (type === 'single') {
            const voice = options?.voice || 'Puck';
            const speed = options?.speed || 1.0;
            key = `tts/${userId}/${articleId}_${voice}_${speed}.${format}`;
        } else {
            const hash = crypto.createHash('md5').update(audioBuffer).digest('hex').substring(0, 8);
            key = `podcasts/${userId}/${articleId}_podcast-${hash}.${format}`;
        }

        console.log(`📤 Uploading ${type} audio (${format}) to R2:`);
        console.log(`   📁 Key: ${key}`);
        console.log(`   📄 MIME type: ${mimeType}`);
        console.log(`   📦 Size: ${this.formatBytes(audioBuffer.length)}`);

        try {
            await this.s3.send(
                new PutObjectCommand({
                    Bucket: process.env.CF_R2_BUCKET_NAME!,
                    Key: key,
                    Body: audioBuffer,
                    ContentType: mimeType,
                    ACL: 'public-read',
                }),
            );

            const fileUrl = `${this.publicUrl}/${key}`;
            this.logger.log(`Uploaded ${type} audio (${this.formatBytes(audioBuffer.length)}): ${key}`);
            return fileUrl;
        } catch (error) {
            this.logger.error('Failed to upload audio to R2', error as Error);
            throw new Error('Audio upload failed');
        }
    }

    /**
     * Retrieves a readable stream for an object from R2 given its public URL or key.
     */
    async getAudioStream(location: string): Promise<NodeJS.ReadableStream> {
        let key = location;

        if (location.startsWith(this.publicUrl)) {
            key = location.replace(this.publicUrl + '/', '');
        }
        key = key.replace(/^\/+/, '');

        this.logger.log(`Streaming audio from R2: ${key}`);

        const response = await this.s3.send(
            new GetObjectCommand({
                Bucket: process.env.CF_R2_BUCKET_NAME!,
                Key: key,
            }),
        );

        if (!response.Body) {
            throw new Error(`Empty body returned from R2 for key: ${key}`);
        }
        return response.Body as Readable;
    }

    /**
     * @deprecated Use uploadAudio instead
     */
    async uploadPodcastAudio(
        articleId: string,
        audioBuffer: Buffer,
        userId: string,
        options?: {
            format?: string;
            mimeType?: string;
        },
    ): Promise<string> {
        return this.uploadAudio(articleId, audioBuffer, userId, 'podcast', options);
    }

    /**
     * Checks if audio already exists for this article/user combination.
     * Returns public URL if found, null otherwise.
     */
    async checkAudioExists(
        articleId: string,
        userId: string,
        type: 'podcast' | 'single',
        options?: {
            voice?: string;
            speed?: number;
        },
    ): Promise<string | null> {
        try {
            let prefix: string;
            if (type === 'single') {
                const voice = options?.voice || 'Puck';
                const speed = options?.speed || 1.0;
                prefix = `tts/${userId}/${articleId}_${voice}_${speed}`;
            } else {
                prefix = `podcasts/${userId}/${articleId}_podcast-`;
            }

            const legacyPrefix = `podcasts/${userId}/${articleId}-`;

            const objects = await this.s3.send(
                new ListObjectsV2Command({
                    Bucket: process.env.CF_R2_BUCKET_NAME!,
                    Prefix: prefix,
                    MaxKeys: 1,
                }),
            );

            if (objects.Contents && objects.Contents.length > 0) {
                const key = objects.Contents[0].Key!;
                const fileUrl = `${this.publicUrl}/${key}`;
                this.logger.log(`Found existing ${type} audio in R2: ${key}`);
                return fileUrl;
            }

            if (type === 'podcast') {
                const legacyObjects = await this.s3.send(
                    new ListObjectsV2Command({
                        Bucket: process.env.CF_R2_BUCKET_NAME!,
                        Prefix: legacyPrefix,
                        MaxKeys: 1,
                    }),
                );

                if (legacyObjects.Contents && legacyObjects.Contents.length > 0) {
                    const key = legacyObjects.Contents[0].Key!;
                    const fileUrl = `${this.publicUrl}/${key}`;
                    this.logger.log(`Found existing legacy podcast audio in R2: ${key}`);
                    return fileUrl;
                }
            }

            return null;
        } catch (error) {
            this.logger.error(`Failed to check existing ${type} audio in R2`, error as Error);
            return null;
        }
    }

    /**
     * Checks if podcast audio already exists for this article/user combination
     * Returns public URL if found, null otherwise
     * @deprecated Use checkAudioExists instead
     */
    async checkPodcastExists(articleId: string, userId: string): Promise<string | null> {
        return this.checkAudioExists(articleId, userId, 'podcast');
    }

    /**
     * Uploads a private user file (e.g. PDF) to Cloudflare R2 and returns the R2 object key.
     */
    async uploadPrivateFile(
        userId: string,
        fileBuffer: Buffer,
        extension: string,
        mimeType: string,
        folder = 'pdfs',
    ): Promise<string> {
        const sanitizedExt = extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
        const key = `${folder}/${userId}/${crypto.randomUUID()}.${sanitizedExt}`;

        try {
            await this.s3.send(
                new PutObjectCommand({
                    Bucket: process.env.CF_R2_BUCKET_NAME!,
                    Key: key,
                    Body: fileBuffer,
                    ContentType: mimeType,
                }),
            );

            this.logger.log(`Uploaded private ${folder} object (${this.formatBytes(fileBuffer.length)}): ${key}`);
            return key;
        } catch (error) {
            this.logger.error(`Failed to upload private ${folder} file to R2`, error as Error);
            throw new Error('File upload to storage failed');
        }
    }

    /**
     * Deletes an object from R2 storage by its key.
     */
    async deleteObjectByKey(key: string): Promise<void> {
        try {
            await this.s3.send(
                new DeleteObjectCommand({
                    Bucket: process.env.CF_R2_BUCKET_NAME!,
                    Key: key,
                }),
            );
            this.logger.log(`Deleted R2 object: ${key}`);
        } catch (error) {
            this.logger.warn(`Failed to delete R2 object ${key}: ${error instanceof Error ? error.message : error}`);
        }
    }

    /**
     * Deletes podcast audio from R2 storage
     */
    async deletePodcastAudio(audioUrl: string): Promise<void> {
        try {
            const url = new URL(audioUrl);
            const key = url.pathname.substring(1);

            await this.s3.send(
                new DeleteObjectCommand({
                    Bucket: process.env.CF_R2_BUCKET_NAME!,
                    Key: key,
                }),
            );

            this.logger.log(`Deleted R2 object: ${key}`);
        } catch (error) {
            this.logger.error('Failed to delete audio from R2', error as Error);
            throw new Error('Audio deletion failed');
        }
    }
}
